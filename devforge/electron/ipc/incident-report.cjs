'use strict';

const path = require('path');
const os = require('os');
const fs = require('fs');
const { restartEvents } = require('./azure-restarts.cjs');
const { cleanGaReport } = require('./google-analytics.cjs');
const { REPORTS_DIR, msToSGT, reportFilename, assignIncidentNumber, sgt, sgtTime, durFormat } = require('./incident-report/format.cjs');
const { topFrames, detectBursts, baselinePeriods } = require('./incident-report/kql.cjs');
const { buildInstanceHealth, meanOf, computeAnomalyScore, computeDowntime, collectIncident } = require('./incident-report/collect.cjs');
const { anomalyEpisodesSection, baselineSection, siteSnatSection, siteSnatReport, buildTimelineSection, generateMarkdown } = require('./incident-report/markdown.cjs');
const { stripModelNarration, businessReportSpec, buildRcaPrompt, AI_REMARKS_SYSTEM_PROMPT, rcaCommand, runClaudeRCA, buildAiRemarksPrompt, rcaReportMarkdown } = require('./incident-report/rca.cjs');

// The incident report lives in ./incident-report/: format (SGT + file names),
// kql (App Insights queries), collect (fetch + analysis), markdown (report
// sections) and rca (Claude RCA). This file registers the IPC handlers and
// keeps the module's public surface.

// ── IPC handler ───────────────────────────────────────────────────────────────

const handler = (_mainWindow) => {
  const { ipcMain, shell, BrowserWindow } = require('electron');

  // AI health remarks — small, fast Claude call over a compact metrics summary.
  ipcMain.handle('incident-report:ai-remarks', async (_event, { summary }) => {
    try {
      const raw = await runClaudeRCA({
        promptBody: buildAiRemarksPrompt(summary),
        directive: 'Read the JSON metrics summary on standard input and output the strict JSON health verdict exactly as specified in the input. Output JSON only.',
        systemPrompt: AI_REMARKS_SYSTEM_PROMPT,
        timeoutMs: 120000,
      });
      const cleaned = raw.replace(/```(?:json)?/g, '').trim();
      const match = cleaned.match(/\{[\s\S]*\}/);
      const parsed = JSON.parse(match ? match[0] : cleaned);
      const status = ['healthy', 'warning', 'critical'].includes(parsed.status) ? parsed.status : 'warning';
      const remarks = String(parsed.remarks ?? '').trim();
      if (!remarks) throw new Error('Model returned empty remarks.');
      return { success: true, status, remarks };
    } catch (e) {
      return { success: false, error: e.message || String(e) };
    }
  });

  ipcMain.handle('incident-report:generate', async (_event, opts) => {
    try {
      const { data, anomaly, hasAppInsights, apiData, apiName } = await collectIncident(opts);
      const { appName, resourceGroup, startMs, endMs } = opts;

      const md = generateMarkdown({
        appName, resourceGroup, startMs, endMs, data, anomaly, hasAppInsights,
        uptimeRobotIncidents: opts.uptimeRobotIncidents,
        gaReport: cleanGaReport(opts.gaReport),
        apiData, apiName,
      });

      if (!fs.existsSync(REPORTS_DIR)) fs.mkdirSync(REPORTS_DIR, { recursive: true });

      const startSGT = msToSGT(startMs);
      const endSGT = msToSGT(endMs);
      const filename = `incident-report-${appName}-${startSGT.file}-${endSGT.file}.md`;
      const filepath = path.join(REPORTS_DIR, filename);
      fs.writeFileSync(filepath, md, 'utf8');

      shell.openPath(filepath);

      return { success: true, path: filepath };
    } catch (err) {
      return { success: false, error: err.message || String(err) };
    }
  });

  ipcMain.handle('incident-report:fetchData', async (_event, opts) => {
    try {
      const { data, anomaly, hasAppInsights } = await collectIncident(opts);
      return { success: true, data, anomaly, hasAppInsights };
    } catch (err) {
      return { success: false, error: err.message || String(err) };
    }
  });

  // Collect telemetry → build report markdown → run Claude RCA, streaming chunks
  // back to the renderer as they arrive.
  ipcMain.handle('incident-report:rca', async (event, opts) => {
    // runId lets two RCAs for the same app (the card and App Investigation) keep
    // their streams apart; callers that send none behave exactly as before.
    const emit = (channel, payload) => {
      if (!event.sender.isDestroyed()) event.sender.send(channel, { appKey: opts.appName, runId: opts.runId, ...payload });
    };
    const stage = (text) => emit('incident-report:rca-progress', { stage: text });
    try {
      const reportMarkdown = await rcaReportMarkdown(opts, stage);

      // Only the business layout carries an incident number, so an engineering run
      // does not burn one from the monthly sequence.
      const format = opts.format === 'business' ? 'business' : 'engineering';
      const incidentNumber = format === 'business'
        ? assignIncidentNumber({ appName: opts.appName, startMs: opts.startMs, endMs: opts.endMs })
        : undefined;
      const promptBody = buildRcaPrompt(reportMarkdown, opts.investigationNotes, {
        incidentNumber, format,
        incidentName:     opts.incidentName,
        incidentPeriod:   opts.incidentPeriod,
        servicesAffected: opts.servicesAffected,
        reportTitle:      opts.reportTitle,
      });
      const onChunk = (chunk) => emit('incident-report:rca-chunk', { chunk });

      // Opus gives the deeper analysis on this much telemetry but is slower, so a
      // timeout degrades to Sonnet rather than returning nothing after 15 minutes.
      // App Investigation hands over a finished analysis (its report and findings), so
      // there the RCA only writes it up and Sonnet alone is enough.
      const OPUS_MS = 900000, SONNET_MS = 420000;
      const fromInvestigation = typeof opts.reportMarkdown === 'string' && opts.reportMarkdown.trim() !== '';
      let rca;
      if (fromInvestigation) {
        stage(`Running Claude root-cause analysis (Sonnet, up to ${SONNET_MS / 60000}m)`);
        rca = await runClaudeRCA({ promptBody, onChunk, model: 'sonnet', timeoutMs: SONNET_MS });
      } else try {
        stage(`Running Claude root-cause analysis (Opus, up to ${OPUS_MS / 60000}m)`);
        rca = await runClaudeRCA({ promptBody, onChunk, model: 'opus', timeoutMs: OPUS_MS });
      } catch (opusErr) {
        // A missing CLI fails identically on every model — surface it immediately
        // instead of burning a second attempt.
        if (opusErr.code === 'RCA_CLI_MISSING') throw opusErr;

        // reset clears the partial Opus output in the renderer; without it the two
        // attempts concatenate into one stitched-together half-analysis.
        emit('incident-report:rca-progress', {
          stage: `Opus attempt failed (${opusErr.message}) — retrying on Sonnet`,
          reset: true,
        });
        try {
          rca = await runClaudeRCA({ promptBody, onChunk, model: 'sonnet', timeoutMs: SONNET_MS });
        } catch (sonnetErr) {
          throw new Error(`Opus: ${opusErr.message} · Sonnet fallback: ${sonnetErr.message}`);
        }
      }

      // Streamed chunks may still show narration mid-run; the renderer replaces the
      // streamed text with this sanitised value once the run completes.
      return { success: true, rca: stripModelNarration(rca) };
    } catch (err) {
      return { success: false, error: err.message || String(err) };
    }
  });

  // Save an RCA markdown to the incident-reports folder and open it.
  ipcMain.handle('incident-report:saveRca', async (_event, { appName, startMs, endMs, markdown, kind, incidentNumber, fileSuffix }) => {
    try {
      if (!fs.existsSync(REPORTS_DIR)) fs.mkdirSync(REPORTS_DIR, { recursive: true });
      const filepath = path.join(REPORTS_DIR, reportFilename(kind, appName, startMs, endMs, 'md', { incidentNumber, suffix: fileSuffix }));
      fs.writeFileSync(filepath, markdown, 'utf8');
      shell.openPath(filepath);
      return { success: true, path: filepath };
    } catch (err) {
      return { success: false, error: err.message || String(err) };
    }
  });

  // Render the RCA to PDF via Chromium's own print pipeline. The renderer supplies
  // a complete standalone document (see rcaHtml.ts) because it already has `marked`
  // and the print stylesheet.
  ipcMain.handle('incident-report:exportRcaPdf', async (_event, { appName, startMs, endMs, html, kind, incidentNumber, fileSuffix }) => {
    let win = null;
    let tmpFile = null;
    try {
      if (!html || typeof html !== 'string') throw new Error('No HTML supplied for the PDF.');
      if (!fs.existsSync(REPORTS_DIR)) fs.mkdirSync(REPORTS_DIR, { recursive: true });

      // A temp file rather than a data: URL — a full RCA exceeds practical URL limits.
      tmpFile = path.join(os.tmpdir(), `devforge-rca-${Date.now()}-${process.pid}.html`);
      fs.writeFileSync(tmpFile, html, 'utf8');

      win = new BrowserWindow({
        show: false,
        webPreferences: {
          offscreen: true,
          javascript: false,      // static markup only — no script surface needed
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
        },
      });

      await win.loadFile(tmpFile);

      const pdf = await win.webContents.printToPDF({
        printBackground: true,
        pageSize: 'A4',
        margins: { marginType: 'custom', top: 0, bottom: 0, left: 0, right: 0 }, // @page handles margins
        generateDocumentOutline: true,
      });

      const filepath = path.join(REPORTS_DIR, reportFilename(kind, appName, startMs, endMs, 'pdf', { incidentNumber, suffix: fileSuffix }));
      fs.writeFileSync(filepath, pdf);
      shell.openPath(filepath);
      return { success: true, path: filepath };
    } catch (err) {
      return { success: false, error: err.message || String(err) };
    } finally {
      // Neither the hidden window nor the temp file may leak on the failure path.
      try { if (win && !win.isDestroyed()) win.destroy(); } catch { /* ignore */ }
      try { if (tmpFile && fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch { /* ignore */ }
    }
  });

  // Word export. Written as a Word-flavoured HTML document with a .doc extension —
  // Word opens it as an editable document, headings, tables and all. A real .docx
  // would need a zip/OOXML dependency for no gain the reader would notice.
  ipcMain.handle('incident-report:exportRcaDoc', async (_event, { appName, startMs, endMs, html, kind, incidentNumber, fileSuffix }) => {
    try {
      if (!html || typeof html !== 'string') throw new Error('No HTML supplied for the Word document.');
      if (!fs.existsSync(REPORTS_DIR)) fs.mkdirSync(REPORTS_DIR, { recursive: true });
      const filepath = path.join(REPORTS_DIR, reportFilename(kind, appName, startMs, endMs, 'doc', { incidentNumber, suffix: fileSuffix }));
      // BOM: Word reads a UTF-8 HTML document as the system codepage without it,
      // which mangles the SGT arrows and every non-ASCII character in the report.
      fs.writeFileSync(filepath, '﻿' + html, 'utf8');
      shell.openPath(filepath);
      return { success: true, path: filepath };
    } catch (err) {
      return { success: false, error: err.message || String(err) };
    }
  });
};

// Pure helpers exposed for tests — same pattern as azure-metrics.cjs. The
// timestamp formatters and the timeline/burst/downtime logic carry the report's
// correctness, so they are worth pinning without booting Electron.
handler._reportFilename = reportFilename;
handler._rcaReportMarkdown = rcaReportMarkdown;
handler._collectIncident = collectIncident;
handler._sgt = sgt;
handler._sgtTime = sgtTime;
handler._durFormat = durFormat;
handler._computeAnomalyScore = computeAnomalyScore;
handler._computeDowntime = computeDowntime;
handler._buildTimelineSection = buildTimelineSection;
handler._buildInstanceHealth = buildInstanceHealth;
handler._stripModelNarration = stripModelNarration;
handler._generateMarkdown = generateMarkdown;
handler._detectBursts = detectBursts;
handler._restartEvents = restartEvents;
handler._meanOf = meanOf;
handler._anomalyEpisodesSection = anomalyEpisodesSection;
handler._baselineSection = baselineSection;
handler._baselinePeriods = baselinePeriods;
handler._siteSnatSection = siteSnatSection;
handler._siteSnatReport = siteSnatReport;
handler._topFrames = topFrames;
handler._buildRcaPrompt = buildRcaPrompt;
handler._buildAiRemarksPrompt = buildAiRemarksPrompt;
handler._rcaCommand = rcaCommand;
handler._AI_REMARKS_SYSTEM_PROMPT = AI_REMARKS_SYSTEM_PROMPT;
handler._assignIncidentNumber = assignIncidentNumber;
// App Investigation writes its report in this same layout, so it fills the same RCA form.
handler._businessReportSpec = businessReportSpec;

module.exports = handler;
