'use strict';

// Incident report: SGT time formatting and report file naming, shared by the
// markdown builders and the IPC handlers.

const path = require('path');
const os = require('os');
const fs = require('fs');

const REPORTS_DIR = path.join(os.homedir(), '.claude', 'agents', 'incident-reports');

// ── Helpers ───────────────────────────────────────────────────────────────────

function msToSGT(ms) {
  const d = new Date(ms + 8 * 3600 * 1000);
  const yyyy = d.getUTCFullYear();
  const MM = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return {
    display: `${yyyy}-${MM}-${dd} ${hh}:${mm} SGT`,
    file: `${yyyy}${MM}${dd}${hh}${mm}`,
  };
}

// The prefix keeps an App Investigation report from overwriting the RCA for the same
// window. Both values arrive from the renderer, so neither may steer the path.
const REPORT_KINDS = new Set(['rca', 'investigation']);
// A file name part: no path separators or reserved characters, bounded.
const safeNamePart = (s) => String(s ?? '').replace(/[^A-Za-z0-9._ -]/g, '').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').slice(0, 60);

/**
 * `naming.incidentNumber` and `naming.suffix` turn an RCA's file name into
 * "INC-202611-004 (MIMS-CPD).pdf": the incident number from the report, then the app's
 * configured suffix. Only the RCA is named that way; without an incident number, or for the
 * investigation report, the window-based name below keeps the two from overwriting each other.
 */
function reportFilename(kind, appName, startMs, endMs, ext, naming = {}) {
  const prefix = REPORT_KINDS.has(kind) ? kind : 'rca';
  const num = prefix === 'rca' ? safeNamePart(naming?.incidentNumber) : '';
  if (num) {
    const suffix = safeNamePart(naming.suffix);
    return `${num}${suffix ? ` (${suffix})` : ''}.${ext}`;
  }
  const app = String(appName ?? '').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '') || 'app';
  return `${prefix}-${app}-${msToSGT(startMs).file}-${msToSGT(endMs).file}.${ext}`;
}

const INCIDENT_NUMBERS_FILE = path.join(REPORTS_DIR, 'incident-numbers.json');

/** Stable `INC-YYYYMM-NNN` for an incident, keyed by app + window so re-running the
 *  analysis for the same incident reuses its number instead of minting a new one.
 *  The sequence runs per calendar month of the incident's start (SGT). */
function assignIncidentNumber({ appName, startMs, endMs }) {
  const month = msToSGT(startMs).file.slice(0, 6);
  const key = `${appName}|${startMs}|${endMs}`;
  try {
    if (!fs.existsSync(REPORTS_DIR)) fs.mkdirSync(REPORTS_DIR, { recursive: true });
    const store = fs.existsSync(INCIDENT_NUMBERS_FILE)
      ? JSON.parse(fs.readFileSync(INCIDENT_NUMBERS_FILE, 'utf8'))
      : {};
    if (typeof store[key] === 'string') return store[key];
    const usedThisMonth = Object.values(store).filter(n => typeof n === 'string' && n.startsWith(`INC-${month}-`)).length;
    const number = `INC-${month}-${String(usedThisMonth + 1).padStart(3, '0')}`;
    store[key] = number;
    fs.writeFileSync(INCIDENT_NUMBERS_FILE, JSON.stringify(store, null, 2), 'utf8');
    return number;
  } catch {
    // The number is presentation, not analysis — never fail an RCA over it.
    return `INC-${month}-001`;
  }
}

function msFormat(ms) {
  if (ms == null || isNaN(ms)) return '—';
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.round(ms)}ms`;
}

// Azure ARM and App Insights both return UTC ISO strings. EVERY timestamp
// rendered into the report must go through these, because the RCA prompt tells
// the model the telemetry is already SGT — before this, most sections leaked raw
// UTC and the model dated every incident 8 hours early.
function sgt(t) {
  const ms = typeof t === 'number' ? t : Date.parse(t);
  return isNaN(ms) ? '—' : msToSGT(ms).display;
}

// "14:05" — for dense table columns where the date is already in the header.
function sgtTime(t) {
  const ms = typeof t === 'number' ? t : Date.parse(t);
  return isNaN(ms) ? '—' : msToSGT(ms).display.slice(11, 16);
}

// "2h 14m" / "45m" / "30s" — interval durations.
function durFormat(ms) {
  if (ms == null || isNaN(ms) || ms < 0) return '—';
  // Sub-minute spans stay in seconds. Rounding to minutes first would turn 30s
  // into "1m", which reads as twice the real duration.
  if (ms < 60000) return `${Math.round(ms / 1000)}s`;
  const totalMin = Math.round(ms / 60000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

module.exports = {
  REPORTS_DIR,
  msToSGT,
  reportFilename,
  assignIncidentNumber,
  msFormat,
  sgt,
  sgtTime,
  durFormat,
};
