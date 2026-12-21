'use strict';

// Incident report: markdown section builders and generateMarkdown.

// Exception bucket classifiers, shared with the app health check so both
// features agree on what a socket failure is.
const {
  TIMEOUT_RESULT_CODES,
} = require('../exception-buckets.cjs');
const { restartSummary, restartEvents } = require('../azure-restarts.cjs');
const { crashTotals } = require('../azure-crashmonitoring.cjs');
const { snatSummary } = require('../azure-snat.cjs');
const { gaMarkdown } = require('../google-analytics.cjs');
const { msToSGT, msFormat, sgt, sgtTime, durFormat } = require('./format.cjs');
const { BURST_RATE, BURST_MIN_REQUESTS, MAX_BURSTS } = require('./kql.cjs');
const { meanOf, minOf, computeDowntime } = require('./collect.cjs');

/** Markdown for the exception table and its peak buckets; the same for both sites. Pure. */
function exceptionsSection(list, peaks) {
  if (!list || list.length === 0) return `_No exceptions detected._\n\n`;
  let md = mdTable(
    ['Exception Type', 'Inner Type', 'Message', 'Inner Msg', 'Operation', 'Thrown at', 'Count', 'First Seen (SGT)', 'Last Seen (SGT)'],
    list.slice(0, 15).map(e => [
      '`' + e.type + '`',
      e.sampleInnerType ? '`' + e.sampleInnerType + '`' : '—',
      (e.outerMessage || '').slice(0, 80),
      (e.sampleInnerMsg || '').slice(0, 80),
      (e.sampleOpName || '—').slice(0, 60),
      e.thrownAt || '—',
      e.count, sgt(e.firstOccurrence), sgt(e.lastOccurrence),
    ])
  );
  md += '\n';
  if (peaks?.length) md += `Busiest 5-minute buckets: ${peaks.map(p => `${sgt(p.t)} (${p.count})`).join(', ')}.\n\n`;
  return md;
}

/** Markdown for the 5xx bursts; '' when they could not be fetched. Pure. */
function fiveXxBurstsSection(bursts, heading) {
  if (!bursts) return '';
  let md = `${heading}\n\n`;
  if (!bursts.length) {
    return md + `_No 5xx burst: 5xx stayed at or below ${BURST_RATE * 100}% of requests in every 5-minute bucket with at least ${BURST_MIN_REQUESTS} requests (the same rule as App Health Check's Incident Timeline)._\n\n`;
  }
  md += `_A burst is a run of 5-minute buckets where 5xx is above ${BURST_RATE * 100}% of at least ${BURST_MIN_REQUESTS} requests (the same rule as App Health Check's Incident Timeline). A burst can start before downtime, and that is often the first sign of the cause. Only the worst ${MAX_BURSTS} get the drilldown._\n\n`;
  md += mdTable(['Start (SGT)', 'End (SGT)', 'Peak 5xx %', '5xx', 'Requests'],
    bursts.map(b => [sgt(b.start), sgt(b.end), (b.peak * 100).toFixed(1) + '%', b.failed.toLocaleString(), b.total.toLocaleString()]));
  md += '\n';
  for (const b of bursts) {
    md += `**${sgt(b.start)} → ${sgt(b.end)}**\n\n`;
    md += b.endpoints?.length
      ? mdTable(['5xx endpoint', 'Status', 'Count'], b.endpoints.map(e => ['`' + e.name + '`', e.code, e.count]))
      : '_No 5xx endpoints returned._\n';
    md += '\n';
    md += b.deps?.length
      ? `Downstream calls that failed in the same window (by the operation that made them):\n\n` +
        mdTable(['Operation', 'Type', 'Target', 'Failed'], b.deps.map(d => ['`' + d.op + '`', d.type, d.target, d.failed]))
      : '_No failed downstream calls in this window._\n';
    md += '\n';
  }
  return md;
}

// ── Anomaly episodes ──────────────────────────────────────────────────────────

/** Markdown for the correlated anomaly episodes (App Health Check's detector); '' when not computed. Pure. */
function anomalyEpisodesSection(episodes) {
  if (!Array.isArray(episodes)) return '';
  let md = `## Anomaly Episodes\n\n_The same correlated detector as App Health Check's Anomaly Detection row: each metric against its own trend for this window (CPU, memory, DB, FE/API 4xx and 5xx rates), joined per 5-minute bucket. Critical = both sites erroring, or errors with CPU/DB pressure; Warning = one site erroring, or two pressure signals. CPU-only blips are left out._\n\n`;
  if (!episodes.length) return md + `No Warning or Critical episode in this window.\n\n`;
  md += mdTable(['Start (SGT)', 'End (SGT)', 'Severity', 'Buckets', 'Metrics (peak)', 'Likely type'], episodes.map(e => [
    sgt(e.startT), sgt(e.endT), e.peakSeverity, e.bucketCount,
    e.metricsInvolved.map(n => `${n} ${Number(e.peakValues[n] ?? 0).toFixed(1)}%`).join(', '),
    e.incidentType || null,
  ]));
  return md + '\n';
}

/** "×3.2" against a baseline value; "new" when the baseline had none. Pure. */
function ratioText(now, base) {
  if (now == null || base == null) return '';
  if (base === 0) return now > 0 ? ' (new)' : '';
  const r = now / base;
  return r >= 0.95 && r <= 1.05 ? ' (same)' : ` (now ×${r >= 10 ? Math.round(r) : r.toFixed(1)})`;
}

/** Markdown comparing this window with the same clock time earlier; '' without a baseline. Pure. */
function baselineSection(rows, heading = '## Compared With Normal') {
  if (!rows || rows.length < 2) return '';
  const [now, ...base] = rows;
  const pct = (r) => (r.requests > 0 ? ` (${((r.fiveXx / r.requests) * 100).toFixed(2)}%)` : '');
  const num = (v) => (v == null ? '—' : Number(v).toLocaleString());
  const cell = (r, v, nowV, fmt = num) => `${fmt(v)}${r === now ? '' : ratioText(nowV, v)}`;
  const line = (name, get, fmt) => `| ${name} | ${rows.map(r => cell(r, get(r), get(now), fmt)).join(' | ')} |`;
  return [
    `${heading}\n`,
    '_The same clock time earlier, so the daily traffic shape cancels out. "now ×N" is this window against that one. A baseline period can hold its own incident or an older release; check before calling a change abnormal._\n',
    `| Metric | ${rows.map(r => `${r.label} (${sgt(r.startMs)})`).join(' | ')} |`,
    `|---|${rows.map(() => '---').join('|')}|`,
    line('Requests', r => r.requests),
    `| 5xx | ${rows.map(r => `${num(r.fiveXx)}${pct(r)}${r === now ? '' : ratioText(now.fiveXx, r.fiveXx)}`).join(' | ')} |`,
    line('P95 response', r => r.p95, (v) => (v == null ? '—' : msFormat(v))),
    line('Exceptions', r => r.exceptions),
    line('Failed dependency calls', r => r.depFailed),
    '',
  ].join('\n') + '\n';
}

// ── Restarts & crashes ────────────────────────────────────────────────────────
// The same App Service detectors App Health Check shows. "The process died, and why"
// is the one thing availability and 5xx cannot say: Kudu kill, App Crash or Platform Healing.

const MAX_EVENT_ROWS = 20;

/** Markdown for one site's restarts and crashes; '' when the site has none to report on. Pure. */
function siteEventsSection(ev, label) {
  if (!ev) return '';
  let md = `### ${label}\n\n`;
  const r = ev.restarts;
  if (!r) {
    md += `**Restarts:** _no restart detector for this site, so restarts are unknown (not "none")._\n\n`;
  } else {
    // Chart first, else the detector's written findings: on real sites the chart is empty
    // and the events are only in the prose, so reading the chart alone said "none".
    const { total, byCause } = restartSummary(r);
    if (!total && !r.insights?.length) {
      md += `**Restarts:** none in the window.\n\n`;
    } else {
      md += `**Restarts:** ${total || 'see the detector findings below'}\n\n`;
      if (total) md += mdTable(['Cause', 'Count'], byCause.map(c => [c.cause, c.count])) + '\n';
      const events = restartEvents(r);
      if (events.length) {
        md += mdTable(['Time (SGT)', 'Cause', 'Instance', 'Count'],
          events.slice(0, MAX_EVENT_ROWS).map(e => [e.t ? sgt(e.t) : 'time not published', e.cause, e.instance ?? null, e.count])) + '\n';
      }
    }
    for (const f of (r.insights ?? []).slice(0, 5)) {
      // The detector's "Additional Information" item is generic advice, not a finding.
      const items = (f.items ?? []).filter(i => !/additional information/i.test(i.name)).slice(0, 5);
      md += `- ${f.message}${items.length ? ': ' + items.map(i => `${i.name} ${i.text}`.trim()).join('; ') : ''}\n`;
    }
    if (r.insights?.length) md += '\n';
  }
  const c = ev.crashes;
  if (!c) {
    md += `**Crashes:** _no crash detector for this site, so crashes are unknown (not "none")._\n\n`;
  } else {
    const total = crashTotals(c.charts).total;
    if (!total && !c.events?.length) {
      md += `**Crashes:** none in the window.\n\n`;
    } else {
      md += `**Crashes:** ${total}. ${c.events?.length ?? 0} with a captured stack trace.\n\n`;
      if (c.events?.length) {
        md += mdTable(['Time (SGT)', 'Exit code', 'Category', 'Exception', 'Top frames'],
          c.events.slice(0, 10).map(e => [
            sgt(e.t), e.exitCode, e.category, e.exceptionType ? '`' + e.exceptionType + '`' : null,
            String(e.stackTrace ?? '').split('\n').filter(Boolean).slice(0, 3).join(' ← '),
          ])) + '\n';
      }
    }
  }
  return md;
}

/** Markdown for one site's SNAT port detector; '' when the site was not fetched. Pure. */
function siteSnatSection(ev, label) {
  if (!ev) return '';
  const sum = snatSummary(ev.snat);
  const head = `### ${label}\n\n`;
  if (!sum) return `${head}_No SNAT detector data for this site, so port usage is unknown (not "none")._\n\n`;
  let md = head;
  if (sum.instances.length) {
    md += mdTable(['Instance', 'Peak ports used', 'Peak ports allocated'],
      sum.instances.slice(0, 8).map(i => [i.instance, i.peakUsed, i.peakAllocated || null])) + '\n';
  }
  const at = (t) => (t ? sgt(t) : null);
  const row = (name, c) => c && [name, c.total, c.peak, at(c.peakAt), at(c.firstAt)];
  md += mdTable(['Counter', 'Total', 'Peak per bucket', 'Peak at (SGT)', 'First seen (SGT)'], [
    row('Failed SNAT connections', sum.failed),
    row('Pending SNAT connections', sum.pending),
    row('New SNAT connections', sum.created),
  ].filter(Boolean)) + '\n';
  const failed = sum.failed?.total ?? 0;
  const usage = Math.max(0, ...sum.instances.filter(i => i.peakAllocated).map(i => i.peakUsed / i.peakAllocated));
  const pctText = `${Math.round(usage * 100)}% of the allocation`;
  // A failed SNAT connection is exhaustion only when the pool was nearly used up; otherwise
  // the destination refused or timed out. Saying "ports ran out" at 53% misled the agent.
  if (failed > 0 && usage >= SNAT_NEAR_FULL) {
    return md + `**${failed} failed SNAT connection${failed === 1 ? '' : 's'} with port use at ${pctText}: outbound ports were close to exhausted.** Compare the first-seen time with the 5xx bursts and downtime.\n\n`;
  }
  if (failed > 0) {
    return md + `**${failed} failed SNAT connection${failed === 1 ? '' : 's'}, but port use peaked at only ${pctText}, so this is not port exhaustion:** the destination refused or timed out those connections. Compare the first-seen time with the failing downstream calls.\n\n`;
  }
  return md + `No failed SNAT connections in the window${usage >= SNAT_NEAR_FULL ? `, but port use reached ${pctText} on an instance` : ''}.\n\n`;
}

const SNAT_NEAR_FULL = 0.8;

/** Markdown for the SNAT detector of both sites; '' when neither was fetched. */
function siteSnatReport(siteEvents) {
  // One App Service plan is one set of instances and one SNAT pool: the API's figures repeat the frontend's.
  const api = siteEvents?.sharedPlan && siteEvents?.fe
    ? (siteEvents.api ? '### API\n\nSame App Service plan as the frontend, so the same instances and SNAT pool: the figures above cover both sites. Do not add them together.\n\n' : '')
    : siteSnatSection(siteEvents?.api, 'API');
  const parts = [siteSnatSection(siteEvents?.fe, 'Frontend'), api].filter(Boolean);
  return parts.length ? `## 18. SNAT Ports (App Service detector)\n\nDirect port allocation evidence, the same charts App Health Check shows. Section 6 only infers SNAT from exception text.\n\n${parts.join('')}` : '';
}

/** Markdown for restarts and crashes of both sites; '' when neither was fetched. */
function siteEventsReport(siteEvents) {
  const parts = [siteEventsSection(siteEvents?.fe, 'Frontend'), siteEventsSection(siteEvents?.api, 'API')].filter(Boolean);
  return parts.length ? `## 17. Restarts & Crashes\n\n${parts.join('')}` : '';
}

/** Markdown for the per-endpoint 5xx / 4xx tables; '' when there is nothing to show. */
function failedUrlsSection(f) {
  let md = '';
  for (const [rows, label] of [[f?.urls5xx, '5xx'], [f?.urls4xx, '4xx']]) {
    if (!rows?.length) continue;
    md += `**${label} errors by endpoint:**\n\n`;
    md += mdTable(['Endpoint', 'Count'], rows.slice(0, 15).map(e => ['`' + e.name + '`', e.count]));
    md += '\n';
  }
  return md;
}

// ── Markdown generation ───────────────────────────────────────────────────────

function mdTable(headers, rows) {
  if (!rows || rows.length === 0) return '_No data._\n';
  const head = '| ' + headers.join(' | ') + ' |';
  const sep = '|' + headers.map(() => '---').join('|') + '|';
  const body = rows.map(r => '| ' + r.map(c => c === null || c === undefined ? '—' : String(c).replace(/\|/g, '\\|')).join(' | ') + ' |').join('\n');
  return `${head}\n${sep}\n${body}\n`;
}

// Renders socket-layer and application-timeout indicators as two separate
// tables. Used by both the frontend Category 6 section and the API section so
// the two never drift.
function bucketedIndicatorSection(snatIndicators, trafficInsight) {
  const socketRows  = (snatIndicators ?? []).filter(r => r.bucket === 'socket');
  const timeoutRows = (snatIndicators ?? []).filter(r => r.bucket === 'timeout');
  const socketEvents  = socketRows.reduce((s, r) => s + r.count, 0);
  const timeoutEvents = timeoutRows.reduce((s, r) => s + r.count, 0);
  const socketEx  = trafficInsight?.socketLayerExceptions ?? 0;
  const timeoutEx = trafficInsight?.timeoutExceptions ?? 0;

  const groupTable = (rows) => {
    const grouped = {};
    for (const r of rows) grouped[r.outerMessage] = (grouped[r.outerMessage] || 0) + r.count;
    return mdTable(
      ['Exception Message', 'Total Count'],
      Object.entries(grouped).sort((a, b) => b[1] - a[1]).map(([msg, count]) => ['`' + msg + '`', count])
    );
  };

  let md = '';
  md += `- Socket-layer exceptions (no connection established): **${socketEx}**\n`;
  md += `- Application timeouts (connected, caller gave up waiting): **${timeoutEx}**\n`;
  md += `- Socket indicator events: **${socketEvents}** · timeout indicator events: **${timeoutEvents}** (5-min buckets)\n`;
  md += '\n';

  md += `### Socket-Layer Indicators\n\n`;
  md += socketRows.length ? groupTable(socketRows) : `_No socket-layer indicators detected — SNAT port exhaustion is not supported by the exception data._\n`;
  md += '\n';

  md += `### Application Timeout Indicators\n\n`;
  md += timeoutRows.length ? groupTable(timeoutRows) : `_No application timeouts detected._\n`;
  md += '\n';

  return md;
}

// Per-code meaning, so the model reasons about WHICH timeout happened rather
// than lumping every non-200 together. Each code was verified against observed
// p95 duration — see TIMEOUT_RESULT_CODES in exception-buckets.cjs.
const RESULT_CODE_MEANING = {
  '408': 'HTTP 408 Request Timeout — the server gave up waiting for the request',
  '504': 'HTTP 504 Gateway Timeout — an upstream proxy timed out (typically ~60s)',
  '524': 'Cloudflare 524 — origin did not respond in time (typically ~100s+)',
  'Canceled': '.NET HttpClient deadline elapsed — the caller cancelled at its configured timeout',
  '-2': 'SQL Server error -2 — SqlClient command timeout (default 30s)',
};

// Dependency timeouts confirmed by result code. Shared by the frontend Category 5
// and the API section so the two cannot drift.
function dependencyTimeoutSection(dependencyTimeouts, hasAppInsights, heading = '### Dependency Timeouts (by result code)') {
  let md = `${heading}\n\n`;
  if (!hasAppInsights) return md + `_App Insights not configured._\n\n`;
  if (!dependencyTimeouts || !dependencyTimeouts.length) {
    return md + `_No dependency calls returned a timeout result code (${TIMEOUT_RESULT_CODES.replace(/"/g, '')}). Slow-but-successful calls are deliberately excluded._\n\n`;
  }
  md += mdTable(
    ['Dependency', 'Result Code', 'Type', 'Target', 'Count', 'P95', 'Max', 'First Seen (SGT)', 'Last Seen (SGT)'],
    dependencyTimeouts.map(r => [
      '`' + r.name + '`', r.resultCode, r.type, r.target, r.count,
      msFormat(r.p95), msFormat(r.maxMs), sgt(r.firstSeen), sgt(r.lastSeen),
    ])
  );
  md += '\n';
  const codes = [...new Set(dependencyTimeouts.map(r => r.resultCode))].filter(c => RESULT_CODE_MEANING[c]);
  if (codes.length) {
    md += `Result codes observed:\n`;
    for (const c of codes) md += `- \`${c}\` — ${RESULT_CODE_MEANING[c]}\n`;
    md += '\n';
  }
  return md;
}

// Direct socket/TCP evidence. Everything else in the report infers SNAT from
// exception text; these counters measure the transport itself.
function socketCounterSection(socketCounters, anomaly) {
  let md = `### Outbound Socket / TCP Counters\n\n`;
  if (!socketCounters?.metrics?.length) {
    return md + `_No socket/TCP counters reported. These are published on the App Service plan and only by Windows plans — Linux plans and Container Apps return no data. SNAT can only be inferred from exception text in that case._\n\n`;
  }
  md += `_Plan-scoped (\`${socketCounters.planName}\`) — these counters cover every site sharing the plan, not just this app._\n\n`;
  const help = {
    SocketOutboundAll: 'All outbound sockets in any state',
    SocketOutboundEstablished: 'Sockets actively carrying traffic',
    SocketOutboundTimeWait: 'Closed sockets still holding their port (SNAT pressure)',
    TcpEstablished: 'TCP connections in ESTABLISHED',
    TcpTimeWait: 'TCP connections in TIME_WAIT — high vs Established means no pooling',
    TcpCloseWait: 'Peer closed, app has not — undisposed HttpClient/streams',
    TcpSynSent: 'Handshake started, never completed — target unreachable or refusing',
  };
  md += mdTable(
    ['Counter', 'Avg', 'Max', 'What it means'],
    socketCounters.metrics.map(m => [m.name, m.avg, m.max, help[m.name] ?? '—'])
  );
  md += '\n';
  if (anomaly.socketRatio != null) {
    const r = anomaly.socketRatio;
    const verdict = r >= 5
      ? `**${r}:1 — connections are almost certainly not pooled.** Each call opens a new socket that then sits in TIME_WAIT holding its port. This is the classic SNAT exhaustion precursor; the fix is a single reused HttpClient / connection pool, not more ports.`
      : r >= 2
        ? `**${r}:1 — elevated.** More sockets are waiting to be released than are carrying traffic. Worth checking client lifetimes before load grows.`
        : `**${r}:1 — healthy.** Sockets are being reused; port pressure is not the story here.`;
    md += `TimeWait : Established ratio — ${verdict}\n\n`;
  }
  return md;
}

// Unique users over time, and the windows where traffic spiked. Answers "was the
// app simply overwhelmed by a surge of users" — a question the report previously
// could not address, since it only had total request counts and per-IP hot spots.
// Shared by the frontend Category 16 and the API section.
function userTrafficSection(userTraffic, hasAppInsights, heading) {
  let md = `${heading}\n\n`;
  if (!hasAppInsights) return md + `_App Insights not configured — user counts are unavailable._\n\n`;
  if (!userTraffic) return md + `_No request data, so user traffic could not be measured._\n\n`;

  const { baseline, peak, bursts, byCountry, timeline } = userTraffic;
  md += `- Unique users (5-min peak): **${peak.users.toLocaleString()}** at **${sgt(peak.atUsers)}**\n`;
  md += `- Requests (5-min peak): **${peak.requests.toLocaleString()}** at **${sgt(peak.atRequests)}**\n`;
  md += `- Typical 5-min bucket (median): **${baseline.userMedian} users**, **${baseline.reqMedian} requests** across ${baseline.buckets} buckets\n`;
  md += `- Burst windows detected: **${bursts.length}**\n\n`;
  md += `_A burst is a 5-minute bucket at 3x the median or more, with a floor of 10 users / 100 requests so a quiet app going from 1 user to 3 is not reported. The baseline is the **median**, not the mean, because a large spike drags the mean up enough to hide itself._\n\n`;

  md += `### Burst Windows\n\n`;
  if (!bursts.length) {
    md += `_No user or traffic bursts. Load stayed within 3x the median for the whole window, so a traffic surge can be ruled out as the trigger._\n\n`;
  } else {
    md += mdTable(
      ['Time (SGT)', 'Users', 'x median', 'Requests', 'x median', 'Failed', 'Fail %'],
      bursts.map(b => [
        sgt(b.timestamp), b.users, b.userFactor == null ? '—' : b.userFactor + 'x',
        b.requests.toLocaleString(), b.reqFactor == null ? '—' : b.reqFactor + 'x',
        b.failed, b.failRate.toFixed(2) + '%',
      ])
    );
    md += '\n';
    // Whether the burst actually hurt is the whole point — a clean burst means
    // the app absorbed it and the surge is not the root cause.
    const worst = bursts.reduce((a, b) => b.failRate > a.failRate ? b : a, bursts[0]);
    md += worst.failRate > 5
      ? `> Peak burst failure rate **${worst.failRate.toFixed(2)}%** at ${sgt(worst.timestamp)} — the surge coincided with elevated failures, so load is a plausible contributor.\n\n`
      : `> Failure rates stayed at or below **${worst.failRate.toFixed(2)}%** during every burst — the app absorbed the extra load, so the surge alone does not explain the incident.\n\n`;
  }

  md += `### Users by Country\n\n`;
  md += byCountry.length
    ? mdTable(['Country', 'Unique Users', 'Requests'],
        byCountry.map(c => [c.country, c.users.toLocaleString(), c.requests.toLocaleString()])) + '\n'
    : `_No country data._\n\n`;

  // Full per-bucket detail stays collapsed — the timeline table above already
  // carries the users column for correlation.
  if (timeline.length) {
    md += `<details>\n<summary>Full user traffic timeline (${timeline.length} × 5-min buckets, SGT)</summary>\n\n`;
    md += mdTable(['Time (SGT)', 'Users', 'Sessions', 'Requests', 'Failed'],
      timeline.map(p => [sgt(p.timestamp), p.users, p.sessions, p.requests, p.failed]));
    md += `\n</details>\n\n`;
  }
  return md;
}

// A per-bucket timeline the model can cite for the RCA's incident-timeline
// section. Previously that section asked for 5-minute rows while the raw series
// were stripped from the prompt, so the model had to invent them.
//
// Compaction: full 5-minute resolution inside confirmed downtime (±30 min of
// context), hourly roll-ups everywhere else. Keeps the interesting minutes exact
// without spending thousands of tokens on quiet hours.
function buildTimelineSection(data, downtimeIntervals) {
  const CONTEXT_MS = 30 * 60_000;
  const MAX_ROWS = 160;

  const at = (series, key) => {
    const m = new Map();
    for (const p of series ?? []) m.set(Date.parse(String(p.timeStamp)), p[key]);
    return m;
  };
  // Gauges are read at their per-bucket PEAK, not their average. An incident
  // timeline exists to show how hard a resource was pushed, and a 5-minute average
  // flattens the spike that caused the failure — an instance pinned at 100% for one
  // minute in five averages to a harmless-looking 40%. Falls back to the average
  // where Azure returned no maximum for a bucket.
  const peak = (series) => {
    const avg = at(series, 'average');
    const max = at(series, 'maximum');
    const m = new Map(avg);
    for (const [t, v] of max) if (v != null) m.set(t, v);
    return m;
  };
  const cpuM    = peak(data.cpuSeries);
  const memM    = peak(data.memSeries);
  const rtM     = peak(data.rtSeries);
  const availM  = at(data.availSeries, 'average');   // HealthCheckStatus is Average-only
  const reqM    = at(data.requestsSeries, 'total');
  const f5M     = at(data.fail5xxSeries, 'total');
  const f4M     = at(data.fail4xxSeries, 'total');
  // Database server compute. Comes from a different Azure resource than the app
  // metrics, so it is merged by timestamp — an absent bucket must render as a gap
  // rather than shifting later values onto the wrong row.
  const dbCpuM  = peak(data.dbCpuSeries);
  const dbMemM  = peak(data.dbMemSeries);
  const usersM  = new Map((data.userTraffic?.timeline ?? []).map(p => [Date.parse(p.timestamp), p.users]));
  const uReqM   = new Map((data.userTraffic?.timeline ?? []).map(p => [Date.parse(p.timestamp), p.requests]));
  const uFailM  = new Map((data.userTraffic?.timeline ?? []).map(p => [Date.parse(p.timestamp), p.failed]));
  const hasDb   = dbCpuM.size > 0 || dbMemM.size > 0;

  // Union of every timestamp any series reported, so a metric present only in
  // App Insights (users) or only on the database still gets a row.
  const stamps = [...new Set([
    ...cpuM.keys(), ...memM.keys(), ...availM.keys(), ...reqM.keys(),
    ...f5M.keys(), ...f4M.keys(), ...rtM.keys(), ...usersM.keys(),
    ...dbCpuM.keys(), ...dbMemM.keys(),
  ])].filter(t => !isNaN(t)).sort((a, b) => a - b);

  let md = `## Incident Timeline (deterministic)\n\n`;
  if (!stamps.length) {
    return md + `_No time-series data available for this window._\n\n`;
  }

  // Inside an interval vs merely near one: a context row can sit at 100%
  // availability, so labelling it DOWN would contradict its own numbers.
  const isDown    = (t) => downtimeIntervals.some(iv => t >= iv.start && t <= iv.end);
  // A 5xx burst earns the same 5-minute rows as downtime: it often starts before the outage
  // and an hourly rollup would flatten it.
  const hotIntervals = [...downtimeIntervals, ...(data.fiveXxBursts ?? [])];
  const inHotZone = (t) => hotIntervals.some(iv => t >= iv.start - CONTEXT_MS && t <= iv.end + CONTEXT_MS);

  const row = (t) => {
    const req   = reqM.get(t) ?? uReqM.get(t) ?? null;
    const fail5 = f5M.get(t) ?? uFailM.get(t) ?? null;
    const pc = (m) => m.get(t) != null ? m.get(t).toFixed(1) : '—';
    return [
      sgtTime(t),
      pc(cpuM),
      pc(memM),
      pc(availM),
      req != null ? Math.round(req) : '—',
      fail5 != null ? Math.round(fail5) : '—',
      f4M.get(t) != null ? Math.round(f4M.get(t)) : '—',
      usersM.get(t) != null ? usersM.get(t) : '—',
      rtM.get(t) != null ? msFormat(rtM.get(t) * 1000) : '—',
      ...(hasDb ? [pc(dbCpuM), pc(dbMemM)] : []),
      isDown(t) ? '**DOWN**' : 'context',
    ];
  };

  const hot = stamps.filter(inHotZone);
  const cold = stamps.filter(t => !inHotZone(t));

  // Roll quiet stretches up to the hour: averages for gauges, sums for counters,
  // max for users so a burst inside a quiet hour is still visible.
  const hourly = new Map();
  for (const t of cold) {
    const hourKey = Math.floor(t / 3_600_000) * 3_600_000;
    if (!hourly.has(hourKey)) hourly.set(hourKey, []);
    hourly.get(hourKey).push(t);
  }
  const agg = (ts, map, fn) => {
    const vals = ts.map(t => map.get(t)).filter(v => v != null);
    if (!vals.length) return null;
    if (fn === 'sum') return vals.reduce((s, v) => s + v, 0);
    if (fn === 'max') return Math.max(...vals);
    if (fn === 'min') return Math.min(...vals);
    return vals.reduce((s, v) => s + v, 0) / vals.length;
  };
  const bucketMs = stamps.length > 1 ? Math.min(...stamps.slice(1).map((t, i) => t - stamps[i])) : 300_000;
  // Label by the buckets actually covered, not by the whole clock hour: when part
  // of an hour was pulled out into 5-minute rows, a "10:00–11:00" label on a
  // partial sum would overlap those rows and overstate the span it measured.
  const hourlyRow = (ts) => {
    const first = ts[0], last = ts[ts.length - 1];
    const req   = agg(ts, reqM, 'sum') ?? agg(ts, uReqM, 'sum');
    const fail5 = agg(ts, f5M, 'sum') ?? agg(ts, uFailM, 'sum');
    const fmt = (v, d = 1) => v == null ? '—' : v.toFixed(d);
    return [
      `${sgtTime(first)}–${sgtTime(last + bucketMs)}`,
      // Worst case across the merged buckets, matching the per-bucket columns:
      // peak for the gauges, MIN for availability. Averaging availability here
      // would let a rollup hide an outage inside an otherwise healthy hour.
      fmt(agg(ts, cpuM, 'max')), fmt(agg(ts, memM, 'max')),
      fmt(agg(ts, availM, 'min')),
      req != null ? Math.round(req) : '—',
      fail5 != null ? Math.round(fail5) : '—',
      agg(ts, f4M, 'sum') != null ? Math.round(agg(ts, f4M, 'sum')) : '—',
      agg(ts, usersM, 'max') ?? '—',
      agg(ts, rtM, 'max') != null ? msFormat(agg(ts, rtM, 'max') * 1000) : '—',
      ...(hasDb ? [fmt(agg(ts, dbCpuM, 'max')), fmt(agg(ts, dbMemM, 'max'))] : []),
      `_rollup ${ts.length}×${Math.round(bucketMs / 60000)}m_`,
    ];
  };

  const rows = [
    ...hot.map(t => ({ t, cells: row(t) })),
    ...[...hourly.values()].map(ts => ({ t: ts[0], cells: hourlyRow(ts) })),
  ].sort((a, b) => a.t - b.t);

  const truncated = rows.length > MAX_ROWS;
  const shown = truncated ? rows.slice(0, MAX_ROWS) : rows;

  const dateSpan = `${msToSGT(stamps[0]).display.slice(0, 10)} → ${msToSGT(stamps[stamps.length - 1]).display.slice(0, 10)}`;
  md += `_Times are SGT (UTC+8), date range ${dateSpan}. **CPU, memory, response time and database columns are per-bucket PEAKS, not averages** — an average flattens the spike that caused the failure, so treat every percentage here as "how hard this was pushed at its worst in that bucket". Availability is the opposite: it is reported at its LOWEST. Rows are at full ${Math.round(bucketMs / 60000)}-minute resolution inside confirmed downtime and for 30 minutes either side: **DOWN** means the bucket falls inside a confirmed interval, \`context\` means it is adjacent to one (so a \`context\` row may legitimately read 100% availability). Quiet stretches are rolled up and marked \`_rollup NxNm_\` giving the number of buckets merged — a rollup keeps the same worst-case reading (peak gauges, minimum availability, peak users) and sums the request and error counts. Never read a rollup row as a single-bucket measurement, and note that its label spans only the buckets it actually merged._\n\n`;
  md += hasDb
    ? `_DB CPU% and DB Mem% are the database server's own peak compute, read from a different Azure resource than the app metrics and merged by timestamp — a dash means that bucket was not reported, not zero load._\n\n`
    : `_No database server columns: no database is configured for this app, so DB-side load could not be correlated against the app timeline._\n\n`;
  md += mdTable(
    [
      'Time (SGT)', 'CPU max%', 'Mem max%', 'Avail%', 'Requests', '5xx', '4xx', 'Users', 'Resp max',
      ...(hasDb ? ['DB CPU max%', 'DB Mem max%'] : []),
      'Note',
    ],
    shown.map(r => r.cells)
  );
  if (truncated) {
    md += `\n_Truncated: showing ${MAX_ROWS} of ${rows.length} rows. The omitted rows are hourly roll-ups outside confirmed downtime._\n`;
  }
  md += '\n';
  return md;
}

/**
 * "## Page Load (App Insights)": browser page-load time from the frontend's `pageViews`,
 * the same data as App Health Check's Page Load block. '' when App Insights gave none.
 */
function pageLoadMarkdown(pv) {
  if (!pv || pv.error) return '';
  const ms = (v) => (v == null ? '—' : `${Math.round(v).toLocaleString('en-US')} ms`);
  let md = '## Page Load (App Insights)\n\n';
  md += `_Browser page-load time from App Insights \`pageViews\` (JavaScript SDK; navigation start to the load event), ${pv.bin} bins._\n\n`;
  if (!pv.views) return `${md}> No page views in this window: the site may not run the App Insights JavaScript SDK.\n\n`;
  md += `**Overall:** ${pv.views.toLocaleString('en-US')} views; avg ${ms(pv.avgMs)}, p50 ${ms(pv.p50Ms)}, p95 ${ms(pv.p95Ms)}, max ${ms(pv.maxMs)}.\n`;
  const peak = pv.series.reduce((best, p) => (p.avgMs != null && (!best || p.avgMs > best.avgMs) ? p : best), null);
  if (peak) md += `**Slowest bin:** avg ${ms(peak.avgMs)} (p95 ${ms(peak.p95Ms)}, ${peak.views} views) at ${sgt(peak.t)}.\n`;
  if (pv.timings) {
    const t = pv.timings;
    md += `**Where the time goes** (average of ${t.samples.toLocaleString('en-US')} browser timings): network ${ms(t.networkMs)}, server ${ms(t.sendMs)}, download ${ms(t.receiveMs)}, browser processing ${ms(t.processingMs)}.\n`;
  }
  md += '\n';
  md += mdTable(['Time (SGT)', 'Views', 'Avg', 'P95'], pv.series.map(p => [sgt(p.t), p.views, ms(p.avgMs), ms(p.p95Ms)]));
  md += '\n';
  if (pv.pages.length) {
    md += '### Busiest operations\n\n';
    md += mdTable(['Operation', 'Views', 'Avg', 'P95'], pv.pages.map(p => [p.name, p.views, ms(p.avgMs), ms(p.p95Ms)]));
    md += '\n';
  }
  return md;
}

function generateMarkdown({ appName, resourceGroup, startMs, endMs, data, anomaly, hasAppInsights, uptimeRobotIncidents, gaReport, apiData, apiName }) {
  const nowSGT = msToSGT(Date.now());
  const startSGT = msToSGT(startMs);
  const endSGT = msToSGT(endMs);

  const avg = meanOf;
  const maxV = (arr, key) => arr.length ? Math.max(...arr.map(p => p[key] ?? 0)) : null;

  const totalReqs = data.requestsSeries.reduce((s, p) => s + (p.total ?? 0), 0);
  const total5xx = data.fail5xxSeries.reduce((s, p) => s + (p.total ?? 0), 0);
  const total4xx = data.fail4xxSeries.reduce((s, p) => s + (p.total ?? 0), 0);

  const cpuAvg = avg(data.cpuSeries, 'average');
  const cpuMax = maxV(data.cpuSeries, 'maximum');
  const memAvg = avg(data.memSeries, 'average');
  const memMax = maxV(data.memSeries, 'maximum');
  const rtAvg = avg(data.rtSeries, 'average');
  const rtMax = maxV(data.rtSeries, 'maximum');
  const availAvg = avg(data.availSeries, 'average');
  const availMin = minOf(data.availSeries, 'average');
  const downPts = data.availSeries.filter(p => (p.average ?? 100) < 99.5).length;
  const downMins = downPts * 5;

  // Confirmed downtime windows with a cause verdict, from the same detector the
  // dashboard uses. Drives both the Downtime Intervals section and which parts of
  // the timeline get full 5-minute resolution.
  const downtimeIntervals = computeDowntime(data);
  const confirmedDownMins = downtimeIntervals.reduce((s, iv) => s + (iv.end - iv.start), 0) / 60000;

  // Request totals: prefer ARM, fall back to App Insights for Container Apps,
  // which publish no Requests/Http5xx ARM metrics at all.
  const usingAiReqs = totalReqs === 0 && (data.trafficInsight?.totalReqs ?? 0) > 0;
  const dispReqs = usingAiReqs ? data.trafficInsight.totalReqs : totalReqs;
  const dispFailed = usingAiReqs ? (data.trafficInsight.failedReqs ?? 0) : total5xx;

  const anomalyLabel = anomaly.score > 70 ? 'HIGH' : anomaly.score > 40 ? 'MEDIUM' : anomaly.score > 10 ? 'LOW' : 'NOMINAL';
  const pct = (v) => v == null ? '—' : v.toFixed(1) + '%';

  let md = `# Azure App Service Incident Report

> **AI Agent Instructions:** This report contains structured Azure App Service telemetry across 16 RCA categories. Use it to determine: (1) what happened, (2) why it happened, (3) which component caused it, (4) blast radius, (5) mitigation actions. Correlate signals across categories — do not rely on single metrics. Distinguish infrastructure vs. application vs. dependency vs. traffic causes. **Every timestamp in this report is SGT (UTC+8) and is labelled as such — reproduce times as SGT and never convert to UTC.**

**App**: ${appName}
**Resource Group**: ${resourceGroup}
**Analysis Period**: ${startSGT.display} → ${endSGT.display} (UTC+8)
**Generated**: ${nowSGT.display}
**App Insights**: ${hasAppInsights ? 'configured' : 'NOT configured — Categories 1, 2, 3, 4, 5, 6, 7, 8, 10, 14, 16 will show no data'}
**Database metrics**: ${data.hasDbConfig ? 'configured' : 'NOT configured — Category 15 has no server-side DB data'}
**Edge diagnostics**: ${data.hasEdgeConfig ? 'configured' : 'NOT configured — Category 13 cannot assess the edge/network path'}

---

## Anomaly Score

| Metric | Value |
|---|---|
| **Score** | **${anomaly.score} / 100 — ${anomalyLabel}** |
| Availability avg | ${anomaly.availPct ? anomaly.availPct.toFixed(2) + '%' : 'n/a'} |
| Confirmed downtime | ${downtimeIntervals.length ? `${Math.round(confirmedDownMins)}m across ${downtimeIntervals.length} interval(s)` : 'none confirmed'} |
| CPU avg | ${anomaly.cpuAvg.toFixed(1)}% |
| Memory avg / peak | ${pct(anomaly.memAvg)} / ${pct(anomaly.memMax)} |
| Response time P99 (max) | ${msFormat(anomaly.rtP99)} |
| 5xx failure rate | ${anomaly.failRate.toFixed(2)}%${anomaly.usingAiRequests ? ' (from App Insights — no ARM request metrics)' : ''} |
| Socket-layer indicators (transport failed) | ${anomaly.snatCount} |
| Application timeout indicators (connected, gave up waiting) | ${anomaly.timeoutIndicatorCount ?? 0} |
| SQL timeouts (>30s duration heuristic) | ${anomaly.sqlTimeouts} |
| Dependency timeouts (by result code) | ${anomaly.depTimeoutCount} |
| Out-of-memory exceptions | ${anomaly.oomCount} |
| TCP TimeWait : Established ratio | ${anomaly.socketRatio == null ? '— (counters unavailable)' : anomaly.socketRatio + ' : 1'} |
| Database CPU avg / peak | ${data.hasDbConfig ? `${pct(anomaly.dbCpuAvg)} / ${pct(anomaly.dbCpuMax)}` : '— (not configured)'} |
| Unique users | ${anomaly.uniqueUsers ? anomaly.uniqueUsers.toLocaleString() : '—'} |
| User/traffic burst windows | ${anomaly.userBurstCount} |

Scoring: avail<99% (+30) · CPU>80% (+15) · RT P99>5s (+15) · 5xx>2% (+20) · socket indicators>10 (+10) · SQL timeouts>5 (+10) · socket exceptions>5 (+5) · OOM>0 (+15) · memory avg>85% (+10) · dependency timeouts>10 (+10).

Socket-layer and application-timeout exceptions are counted separately and never merged: a socket exception means no connection was established (SNAT port exhaustion, connection refused, ENOBUFS, TCP handshake timeout — fix is pooling, ports, scale-out), while an application timeout means a connection succeeded and the caller gave up waiting (SQL command timeout, HttpClient.Timeout, Redis timeout — fix is query tuning or deadlines). Only the socket bucket feeds the SNAT rules above.

---

## Top-Level Summary

| Metric | Average | Peak / Min | Total |
|---|---|---|---|
| Availability | ${availAvg !== null ? availAvg.toFixed(2) + '%' : '—'} | ${availMin !== null ? availMin.toFixed(2) + '% (min)' : '—'} | downtime ${downMins}m (${downPts} × 5m intervals < 99.5%) |
| CPU | ${cpuAvg !== null ? cpuAvg.toFixed(1) + '%' : '—'} | ${cpuMax !== null ? cpuMax.toFixed(1) + '% (max)' : '—'} | — |
| Memory | ${memAvg !== null ? memAvg.toFixed(1) + '%' : '—'} | ${memMax !== null ? memMax.toFixed(1) + '% (max)' : '—'} | — |
| Response Time | ${rtAvg !== null ? rtAvg.toFixed(3) + 's' : '—'} | ${rtMax !== null ? rtMax.toFixed(3) + 's (max)' : '—'} | — |
| Requests | — | — | ${dispReqs.toLocaleString()}${usingAiReqs ? ' (App Insights)' : ''} |
| HTTP 5xx${usingAiReqs ? ' / failed' : ''} | — | — | ${dispFailed.toLocaleString()} (${dispReqs > 0 ? ((dispFailed / dispReqs) * 100).toFixed(2) + '%' : 'n/a'}) |
| HTTP 4xx | — | — | ${total4xx.toLocaleString()} (${dispReqs > 0 ? ((total4xx / dispReqs) * 100).toFixed(2) + '%' : 'n/a'}) |
| Unique users | — | ${data.userTraffic?.peak?.users ? data.userTraffic.peak.users.toLocaleString() + ' (peak 5m)' : '—'} | ${anomaly.uniqueUsers ? anomaly.uniqueUsers.toLocaleString() : '—'} |

${hasAppInsights ? baselineSection(data.baseline) : ''}---

`;

  // ── Downtime Intervals ──
  md += `## Downtime Intervals (confirmed)\n\n`;
  md += `_Strict detection: availability below 100%, 5xx present and dominant over 4xx, and a failing health probe — for 2+ consecutive buckets, closing after 3 clean ones. Cause is derived from per-instance health, so a single crashed worker is distinguished from a whole-plan outage._\n\n`;
  if (!downtimeIntervals.length) {
    md += `_No confirmed downtime intervals in this window._`;
    md += data.instanceHealthSeries?.length
      ? ` Per-instance health was available (${data.instanceHealthSeries.length} instance(s)), so this is a real negative rather than missing data.\n\n`
      : ` Note: no per-instance data was available, so the probe condition defaulted to true.\n\n`;
  } else {
    md += mdTable(
      ['Start (SGT)', 'End (SGT)', 'Duration', 'Cause', 'Instances Affected'],
      downtimeIntervals.map(iv => [
        sgt(iv.start), sgt(iv.end), durFormat(iv.end - iv.start), iv.label,
        iv.totalInstances ? `${iv.affected} / ${iv.totalInstances}` : 'unknown',
      ])
    );
    md += '\n';
  }

  // ── Deterministic Incident Timeline ──
  md += buildTimelineSection(data, downtimeIntervals);
  md += anomalyEpisodesSection(data.episodes);
  md += `---\n\n`;

  // ── Category 1: Dependency Saturation ──
  md += `## 1. Dependency Saturation\n\n`;
  if (!hasAppInsights) {
    md += `_App Insights not configured._\n\n`;
  } else if (!data.failedDeps || data.failedDeps.length === 0) {
    md += `_No failed dependencies detected._\n\n`;
  } else {
    md += mdTable(
      ['Name', 'Type', 'Target', 'Total', 'Failures', 'Avg', 'P95', 'P99'],
      data.failedDeps.slice(0, 20).map(d => [
        '`' + d.name + '`', d.type, d.target, d.totalCount, d.failCount,
        msFormat(d.avgDuration), msFormat(d.p95), msFormat(d.p99),
      ])
    );
    md += '\n';
  }

  // ── Category 2: Thread Pool & Async Saturation ──
  md += `## 2. Thread Pool & Async Saturation\n\n`;
  if (!hasAppInsights) {
    md += `_App Insights not configured._\n\n`;
  } else if (!data.threadPoolCounters || data.threadPoolCounters.length === 0) {
    md += `_No thread pool performance counters detected._\n\n`;
  } else {
    md += mdTable(
      ['Counter', 'Avg', 'P99', 'Max'],
      data.threadPoolCounters.map(c => [c.name, c.avg, c.p99, c.max])
    );
    md += '\n';
  }

  // ── Category 3: GC & Allocation Insights ──
  md += `## 3. GC & Allocation Insights\n\n`;
  if (!hasAppInsights) {
    md += `_App Insights not configured._\n\n`;
  } else if (!data.gcCounters || data.gcCounters.length === 0) {
    md += `_No GC performance counters detected._\n\n`;
  } else {
    md += mdTable(
      ['Counter', 'Avg', 'P99', 'Max'],
      data.gcCounters.map(c => [c.name, c.avg, c.p99, c.max])
    );
    md += '\n';
  }

  // ── Category 4: Request Pipeline ──
  md += `## 4. Request Pipeline Insights\n\n`;
  if (!hasAppInsights) {
    md += `_App Insights not configured._\n\n`;
  } else if (!data.endpointLatency || data.endpointLatency.length === 0) {
    md += `_No endpoint data._\n\n`;
  } else {
    md += `Top endpoints by P99 latency:\n\n`;
    md += mdTable(
      ['Endpoint', 'Count', 'Avg', 'P50', 'P95', 'P99', 'Max', 'Fail%'],
      data.endpointLatency.slice(0, 15).map(e => [
        '`' + e.name + '`', e.count,
        msFormat(e.avgMs), msFormat(e.p50), msFormat(e.p95), msFormat(e.p99), msFormat(e.maxMs),
        e.failRate.toFixed(2) + '%',
      ])
    );
    md += '\n';
    if (data.slowUrls?.length) {
      md += `**Slowest endpoints by average latency:**\n\n`;
      md += mdTable(
        ['Endpoint', 'Count', 'Avg', 'P99', 'Max'],
        data.slowUrls.slice(0, 15).map(e => [
          '`' + e.name + '`', e.count, msFormat(e.avgMs), msFormat(e.p99Ms), msFormat(e.maxMs),
        ])
      );
      md += '\n';
    }
    md += failedUrlsSection(data.failedUrlsByStatus);
  }
  // Outside the branch above: bursts come from their own queries, not from the endpoint table.
  if (hasAppInsights) md += fiveXxBurstsSection(data.fiveXxBursts, '### 5xx Bursts');

  // ── Category 5: Database Deep ──
  md += `## 5. Database Deep Insights\n\n`;
  if (!hasAppInsights) {
    md += `_App Insights not configured._\n\n`;
  } else if (!data.sqlDeep || data.sqlDeep.length === 0) {
    md += `_No SQL dependency data._\n\n`;
  } else {
    md += `_The Timeouts column is a duration heuristic (calls exceeding 30s). See the result-code table below for timeouts confirmed by the dependency's own result code._\n\n`;
    md += mdTable(
      ['Query/Proc', 'Server', 'Calls', 'Failures', 'Fail%', 'Avg', 'P95', 'P99', 'Timeouts (>30s)'],
      data.sqlDeep.slice(0, 15).map(s => [
        '`' + s.name + '`', s.target, s.callCount, s.failCount,
        s.failRate.toFixed(2) + '%', msFormat(s.avgMs), msFormat(s.p95), msFormat(s.p99), s.timeoutCount,
      ])
    );
    md += '\n';
  }

  md += dependencyTimeoutSection(data.dependencyTimeouts, hasAppInsights);

  // ── Category 6: SNAT ──
  md += `## 6. SNAT Port Exhaustion & Timeouts\n\n`;
  if (!hasAppInsights) {
    md += `_App Insights not configured — socket counters below are still available._\n\n`;
  } else {
    md += bucketedIndicatorSection(data.snatIndicators, data.trafficInsight);
  }

  // Direct transport evidence — available with or without App Insights.
  md += socketCounterSection(data.socketCounters, anomaly);

  if (hasAppInsights) {
    md += `### Socket Exceptions per Instance\n\n`;
    if (!data.socketSkew?.byInstance?.length) {
      md += `_No socket exceptions to attribute to an instance._\n\n`;
    } else {
      md += `_SNAT ports are allocated per worker, so heavy skew localises the fault to one instance rather than the plan._\n\n`;
      md += mdTable(
        ['Instance', 'Socket Exceptions', 'First Seen (SGT)', 'Last Seen (SGT)'],
        data.socketSkew.byInstance.map(r => ['`' + r.instance + '`', r.count, sgt(r.firstSeen), sgt(r.lastSeen)])
      );
      md += '\n';
    }

    md += `### Downstream Targets in Socket-Failing Operations\n\n`;
    if (!data.socketSkew?.targets?.length) {
      md += `_No failed dependencies correlated with socket exceptions._\n\n`;
    } else {
      md += `_Joined on \`operation_Id\` — these are the targets called during operations that threw socket exceptions, i.e. the likely port consumers._\n\n`;
      md += mdTable(
        ['Target', 'Type', 'Failed Calls', 'P95'],
        data.socketSkew.targets.map(r => ['`' + r.target + '`', r.type, r.count, msFormat(r.p95)])
      );
      md += '\n';
    }
  }

  // ── Category 7: Traffic Intelligence ──
  md += `## 7. Traffic Intelligence & Security\n\n`;
  if (!hasAppInsights) {
    md += `_App Insights not configured._\n\n`;
  } else {
    const ti = data.trafficInsight;
    if (ti) {
      md += `_Exception counts are sampling-corrected (\`sum(itemCount)\`), so they reflect true volume rather than ingested rows._\n\n`;
      md += `| Metric | Value |\n|---|---|\n`;
      md += `| Total requests | ${ti.totalReqs.toLocaleString()} |\n`;
      md += `| Failed requests | ${ti.failedReqs.toLocaleString()} (${ti.reqFailRate.toFixed(2)}%) |\n`;
      md += `| Request P95 / P99 | ${msFormat(ti.reqP95)} / ${msFormat(ti.reqP99)} |\n`;
      md += `| Total dependencies | ${ti.totalDeps.toLocaleString()} |\n`;
      md += `| Failed dependencies | ${ti.failedDeps.toLocaleString()} (${ti.depFailRate.toFixed(2)}%) |\n`;
      md += `| Dependency P95 / P99 | ${msFormat(ti.depP95)} / ${msFormat(ti.depP99)} |\n`;
      md += `| Unique users | ${(ti.uniqueUsers ?? 0).toLocaleString()} |\n`;
      md += `| Socket-layer exceptions | ${ti.socketLayerExceptions} |\n`;
      md += `| Application timeouts | ${ti.timeoutExceptions} |\n`;
      md += `| Out-of-memory exceptions | ${ti.oomExceptions ?? 0} |\n`;
      md += `| Total exceptions | ${(ti.totalExceptions ?? 0).toLocaleString()} |\n`;
      md += `| Bot requests | ${ti.botRequests.toLocaleString()} |\n\n`;
    }
    if (data.highFreqIPs?.length) {
      md += `**High-frequency clients (peak > 5 RPM):**\n\n`;
      md += mdTable(
        ['IP / Identifier', 'Country', 'User Agent', 'Total', 'Peak RPM', 'First Seen (SGT)', 'Last Seen (SGT)'],
        data.highFreqIPs.slice(0, 10).map(r => [
          '`' + r.ip + '`', r.country || '—', r.userAgent.slice(0, 60), r.count, r.rpm.toFixed(1),
          sgt(r.firstSeen), sgt(r.lastSeen),
        ])
      );
      md += '\n';
    }
  }

  // ── Category 8: Deployment Correlation ──
  md += `## 8. Deployment Correlation\n\n`;
  if (!hasAppInsights) {
    md += `_App Insights not configured._\n\n`;
  } else if (!data.deploymentEvents || data.deploymentEvents.length === 0) {
    md += `_No deployment/lifecycle events detected._\n\n`;
  } else {
    md += mdTable(
      ['Timestamp (SGT)', 'Instance', 'Severity', 'Message'],
      data.deploymentEvents.slice(0, 30).map(e => [
        sgt(e.timestamp),
        e.instance || '—',
        e.severityLevel,
        e.message.slice(0, 120),
      ])
    );
    md += '\n';
  }

  // ── Category 9: Availability & Reliability ──
  md += `## 9. Availability & Reliability\n\n`;
  md += `- Avg availability: **${availAvg !== null ? availAvg.toFixed(2) + '%' : '—'}**\n`;
  md += `- Min availability: **${availMin !== null ? availMin.toFixed(2) + '%' : '—'}**\n`;
  md += `- Downtime intervals (< 99.5%): **${downPts}** (${downMins} minutes)\n\n`;
  if (downPts > 0 && downPts <= 30) {
    md += `**Downtime data points:**\n\n`;
    const downPoints = data.availSeries.filter(p => (p.average ?? 100) < 99.5);
    md += mdTable(
      ['Timestamp (SGT)', 'Availability %'],
      downPoints.map(p => [sgt(p.timeStamp), (p.average ?? 0).toFixed(2) + '%'])
    );
    md += '\n';
  }

  // ── UptimeRobot Incidents ──
  if (Array.isArray(uptimeRobotIncidents)) {
    md += `## UptimeRobot Monitoring\n\n`;
    md += `_External uptime check incidents during this window._\n\n`;
    const urIncs = uptimeRobotIncidents;
    if (urIncs.length === 0) {
      md += `> No downtime detected by UptimeRobot monitors.\n\n`;
    } else {
      md += mdTable(
        ['Monitor', 'Start (SGT)', 'End (SGT)', 'Duration', 'Reason'],
        urIncs.map(i => [
          i.monitor,
          sgt(i.start),
          sgt(i.end),
          durFormat(i.duration * 1000),
          i.reason || '—',
        ])
      );
      md += '\n';
    }
  }

  // ── Real-user page load: App Insights pageViews, then Google Analytics ──
  md += pageLoadMarkdown(data.pageViews);
  if (gaReport) md += gaMarkdown(gaReport, { sgt, mdTable });

  // ── Category 10: Error Intelligence ──
  md += `## 10. Error Intelligence\n\n`;
  if (!hasAppInsights) {
    md += `_App Insights not configured._\n\n`;
  } else {
    md += exceptionsSection(data.exceptionAnalysis, data.exceptionPeaks);
  }

  // ── Category 11: Infrastructure Saturation ──
  md += `## 11. Infrastructure Saturation\n\n`;
  md += `- CPU avg / max: **${cpuAvg !== null ? cpuAvg.toFixed(1) + '%' : '—'}** / **${cpuMax !== null ? cpuMax.toFixed(1) + '%' : '—'}**\n`;
  md += `- Memory avg / max: **${memAvg !== null ? memAvg.toFixed(1) + '%' : '—'}** / **${memMax !== null ? memMax.toFixed(1) + '%' : '—'}**\n`;
  md += `- Response time avg / max: **${rtAvg !== null ? rtAvg.toFixed(3) + 's' : '—'}** / **${rtMax !== null ? rtMax.toFixed(3) + 's' : '—'}**\n\n`;

  if (cpuMax !== null && cpuMax > 80) {
    md += `**CPU peak points (>80%):**\n\n`;
    md += mdTable(
      ['Timestamp (SGT)', 'Avg %', 'Max %'],
      data.cpuSeries.filter(p => (p.maximum ?? p.average ?? 0) > 80).slice(0, 20).map(p => [
        sgt(p.timeStamp), (p.average ?? 0).toFixed(1), (p.maximum ?? 0).toFixed(1),
      ])
    );
    md += '\n';
  }
  if (memMax !== null && memMax > 80) {
    md += `**Memory peak points (>80%):**\n\n`;
    md += mdTable(
      ['Timestamp (SGT)', 'Avg %', 'Max %'],
      data.memSeries.filter(p => (p.maximum ?? p.average ?? 0) > 80).slice(0, 20).map(p => [
        sgt(p.timeStamp), (p.average ?? 0).toFixed(1), (p.maximum ?? 0).toFixed(1),
      ])
    );
    md += '\n';
  }

  // Capacity context — 85% CPU on a B1 is a different finding from 85% on a P3v3.
  md += `### Plan Capacity\n\n`;
  if (!data.planCapacity) {
    md += `_Plan details unavailable (Container App, or the plan could not be resolved)._\n\n`;
  } else {
    const p = data.planCapacity;
    md += `| Property | Value |\n|---|---|\n`;
    md += `| Plan | \`${p.name}\` |\n`;
    md += `| SKU / tier | ${p.sku || '—'}${p.tier ? ` (${p.tier})` : ''} |\n`;
    md += `| Instances (current) | ${p.workers ?? '—'} |\n`;
    md += `| Max workers | ${p.maxWorkers ?? '—'} |\n`;
    md += `| Zone redundant | ${p.zoneRedundant == null ? '—' : (p.zoneRedundant ? 'yes' : 'no')} |\n\n`;
  }

  md += `### Outbound Connections\n\n`;
  if (!data.connectionsSeries?.length) {
    md += `_No AppConnections metric data._\n\n`;
  } else {
    const cAvg = data.connectionsSeries.reduce((s, p) => s + (p.average ?? 0), 0) / data.connectionsSeries.length;
    const cMax = Math.max(...data.connectionsSeries.map(p => p.maximum ?? p.average ?? 0));
    const first = data.connectionsSeries[0]?.average ?? 0;
    const last = data.connectionsSeries[data.connectionsSeries.length - 1]?.average ?? 0;
    md += `- Connections avg / peak: **${cAvg.toFixed(0)}** / **${cMax.toFixed(0)}**\n`;
    md += `- Trend across the window: ${first.toFixed(0)} → ${last.toFixed(0)}`;
    // Monotonic growth that never comes back down is a leak, not load.
    md += (first > 0 && last > first * 1.5)
      ? ` — **growing and not recovering**, consistent with connections being leaked rather than tracking load.\n\n`
      : `.\n\n`;
  }

  md += `### Per-Instance Health\n\n`;
  if (!data.instanceHealthSeries?.length) {
    md += `_No per-instance data (single instance, Container App, or no per-instance metrics published)._\n\n`;
  } else {
    md += `_Health is request-derived: (requests − 5xx) / requests. Buckets where an instance served no requests carry no health signal and are excluded, so "First / Last active" shows when the instance was actually serving — an instance whose first active bucket is later than the others was added by a scale-out, and one that stops early was recycled or removed. Compare the active-bucket count against the others before reading its average._\n\n`;
    md += mdTable(
      ['Instance', 'Health avg %', 'Health min %', 'Active buckets', 'Buckets < 50%', 'First active (SGT)', 'Last active (SGT)'],
      data.instanceHealthSeries.map(inst => {
        const vals = inst.series.map(p => p.v);
        const iAvg = vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : null;
        return [
          '`' + inst.name + '`',
          iAvg == null ? '—' : iAvg.toFixed(1),
          vals.length ? Math.min(...vals).toFixed(1) : '—',
          vals.length,
          vals.filter(v => v < 50).length,
          inst.series.length ? sgt(inst.series[0].t) : '—',
          inst.series.length ? sgt(inst.series[inst.series.length - 1].t) : '—',
        ];
      })
    );
    md += '\n';
  }

  // ── Category 12: Live Incident Intelligence ──
  md += `## 12. Live Incident Intelligence\n\n`;
  md += `- Anomaly score: **${anomaly.score} / 100** (${anomalyLabel})\n`;
  md += `- Significant signals:\n`;
  if (anomaly.availPct > 0 && anomaly.availPct < 99) md += `  - Availability degraded below 99% (${anomaly.availPct.toFixed(2)}%)\n`;
  if (anomaly.cpuAvg > 80) md += `  - CPU avg above 80% (${anomaly.cpuAvg.toFixed(1)}%)\n`;
  if (anomaly.rtP99 > 5000) md += `  - Response time peak above 5s (${msFormat(anomaly.rtP99)})\n`;
  if (anomaly.failRate > 2) md += `  - 5xx error rate above 2% (${anomaly.failRate.toFixed(2)}%)\n`;
  if (anomaly.snatCount > 10) md += `  - Socket-layer events above threshold (${anomaly.snatCount}) — transport failing, check SNAT ports and connection pooling\n`;
  if (anomaly.sqlTimeouts > 5) md += `  - SQL timeouts above threshold (${anomaly.sqlTimeouts})\n`;
  if ((anomaly.timeoutIndicatorCount ?? 0) > 10) md += `  - Application timeouts above threshold (${anomaly.timeoutIndicatorCount}) — connections succeeded, downstream too slow. Not a port problem\n`;
  if (anomaly.oomCount > 0) md += `  - Out-of-memory exceptions present (${anomaly.oomCount}) — the process ran out of memory; see Category 14\n`;
  if (anomaly.memAvg > 85) md += `  - Memory avg above 85% (${anomaly.memAvg.toFixed(1)}%)\n`;
  if (anomaly.depTimeoutCount > 10) md += `  - Dependency timeouts by result code above threshold (${anomaly.depTimeoutCount}) — confirmed timeouts, not a duration heuristic\n`;
  if (anomaly.socketRatio != null && anomaly.socketRatio >= 5) md += `  - TCP TimeWait:Established ratio ${anomaly.socketRatio}:1 — sockets are not being pooled\n`;
  if (anomaly.dbCpuMax > 80) md += `  - Database CPU peaked above 80% (${anomaly.dbCpuMax.toFixed(1)}%) — server-side DB pressure\n`;
  if (anomaly.userBurstCount > 0) md += `  - ${anomaly.userBurstCount} user/traffic burst window(s) detected — see Category 16\n`;
  if (downtimeIntervals.length) md += `  - ${downtimeIntervals.length} confirmed downtime interval(s): ${[...new Set(downtimeIntervals.map(iv => iv.cause))].join(', ')}\n`;
  if (anomaly.score <= 10) md += `  - _No significant degradation signals._\n`;
  md += '\n';

  // ── Category 13: Network / Edge Diagnostics ──
  const edge = data.edge;
  if (!edge) {
    // Emitted even when unconfigured: the RCA prompt tells the model to consult
    // this section, and a silently missing section reads as "no edge problem".
    md += `## 13. Network / Edge Diagnostics\n\n`;
    md += `_**Not configured** — no Application Gateway, Front Door, or Load Balancer resource ID is set for this app, so the edge/network path could NOT be assessed. Treat edge failure as unassessed rather than ruled out._\n\n`;
  } else {
    md += `## 13. Network / Edge Diagnostics\n\n`;
    md += `_Edge logs require diagnostic settings routing to a Log Analytics workspace. "No rows" means either no traffic/errors in the window or logging is not enabled._\n\n`;
    if (edge.configured.agw) {
      md += `### Application Gateway\n\n`;
      if (!edge.configured.workspace) md += `_Log Analytics Workspace ID not configured — App Gateway logs unavailable._\n\n`;
      else if (!edge.appGateway) md += `_No App Gateway access-log rows for the window._\n\n`;
      else md += mdTable(['Time (SGT)', 'Requests', '5xx', 'Avg Backend', 'P99 Backend'],
        edge.appGateway.map(r => [sgtTime(r.time), r.requests, r.failed5xx, msFormat(r.avgBackendMs), msFormat(r.p99BackendMs)])) + '\n';
    }

    if (edge.configured.afd) {
      md += `### Front Door / CDN\n\n`;
      if (!edge.configured.workspace) md += `_Log Analytics Workspace ID not configured — Front Door logs unavailable._\n\n`;
      else if (!edge.frontDoor) md += `_No Front Door access-log rows for the window._\n\n`;
      else md += mdTable(['Time (SGT)', 'Requests', '5xx', 'P99 Latency'],
        edge.frontDoor.map(r => [sgtTime(r.time), r.requests, r.failed5xx, msFormat(r.p99LatencyMs)])) + '\n';
    }

    if (edge.configured.lb) {
      md += `### Load Balancer\n\n`;
      if (!edge.loadBalancer) md += `_No Load Balancer metrics for the window._\n\n`;
      else {
        const lb = edge.loadBalancer;
        md += `| Metric | Value |\n|---|---|\n`;
        md += `| Data-path availability (VIP) min | ${lb.vipAvailMin == null ? '—' : lb.vipAvailMin.toFixed(1) + '%'} |\n`;
        md += `| Backend health (DIP) min | ${lb.dipAvailMin == null ? '—' : lb.dipAvailMin.toFixed(1) + '%'} |\n`;
        md += `| SNAT connections (total) | ${lb.snatTotal.toLocaleString()} |\n\n`;
      }
    }
  }

  // ── Category 14: Memory & OOM ──
  // The report previously had no OOM section at all, even though the RCA prompt
  // lists memory pressure as a candidate root cause.
  md += `## 14. Memory & Out-of-Memory Exceptions\n\n`;
  if (!hasAppInsights) {
    md += `_App Insights not configured — OOM exceptions cannot be detected. Memory percentages in Category 11 are the only memory signal available._\n\n`;
  } else if (!data.oomInsights) {
    md += `_No out-of-memory exceptions in this window._`;
    md += (memMax !== null && memMax > 85)
      ? ` Note that memory still peaked at ${memMax.toFixed(1)}%, so pressure existed without reaching an allocation failure.\n\n`
      : `\n\n`;
  } else {
    const s = data.oomInsights.summary;
    md += `- Occurrences: **${s.trueCount}** (sampling-corrected; ${s.records} ingested rows)\n`;
    md += `- Distinct instances affected: **${s.instances}**\n`;
    md += `- First seen: **${sgt(s.firstSeen)}** · Last seen: **${sgt(s.lastSeen)}**\n`;
    md += `- Memory avg / peak over the window: **${memAvg !== null ? memAvg.toFixed(1) + '%' : '—'}** / **${memMax !== null ? memMax.toFixed(1) + '%' : '—'}**\n\n`;
    md += `_An OOM exception means an allocation actually failed. Cross-check the GC counters in Category 3: rising Gen 2 / heap size alongside these is a leak, while a flat heap with sudden OOM points at a single large allocation._\n\n`;
    if (data.oomInsights.details.length) {
      md += mdTable(
        ['Type', 'Message', 'Operation', 'Instance', 'Count', 'First Seen (SGT)', 'Last Seen (SGT)'],
        data.oomInsights.details.map(d => [
          '`' + d.type + '`', (d.outerMessage || '').slice(0, 80),
          (d.operationName || '—').slice(0, 60), '`' + (d.instance || 'unknown') + '`',
          d.count, sgt(d.firstSeen), sgt(d.lastSeen),
        ])
      );
      md += '\n';
    }
  }

  // ── Category 15: Database Server Health ──
  md += `## 15. Database Server Health\n\n`;
  if (!data.hasDbConfig) {
    md += `_**Not configured** — no database name/server is set for this app, so server-side DB compute could NOT be assessed. Any DB conclusion must rest on the app-side dependency data in Category 5 alone; do not claim the database server was healthy._\n\n`;
  } else if (!data.dbCpuSeries?.length && !data.dbMemSeries?.length) {
    md += `_Database configured but no metrics returned for the window (check the resource name and that the identity can read metrics)._\n\n`;
  } else {
    md += `| Metric | Average | Peak |\n|---|---|---|\n`;
    md += `| DB CPU | ${pct(anomaly.dbCpuAvg)} | ${pct(anomaly.dbCpuMax)} |\n`;
    md += `| DB memory | ${pct(anomaly.dbMemAvg)} | ${pct(anomaly.dbMemMax)} |\n\n`;
    // The interesting case for an RCA: app blames the DB, the DB looks fine.
    const appSideDbPressure = anomaly.sqlTimeouts > 5 || anomaly.depTimeoutCount > 10;
    if (appSideDbPressure && anomaly.dbCpuMax < 70) {
      md += `> **Divergence:** the app reports database timeouts (${anomaly.sqlTimeouts} by duration, ${anomaly.depTimeoutCount} by result code) while the database server itself peaked at only ${pct(anomaly.dbCpuMax)} CPU. The server was not starved, so look at query plans, missing indexes, blocking/locking, or connection-pool exhaustion on the app side rather than scaling the database.\n\n`;
    } else if (anomaly.dbCpuMax >= 80) {
      md += `> **Server-side pressure:** database CPU peaked at ${pct(anomaly.dbCpuMax)}. App-side timeouts are consistent with the database being the constraint.\n\n`;
    }
    if (data.dbCpuSeries?.length) {
      const dbPeaks = data.dbCpuSeries.filter(p => (p.maximum ?? p.average ?? 0) > 70).slice(0, 20);
      if (dbPeaks.length) {
        md += `**DB CPU points above 70%:**\n\n`;
        md += mdTable(['Timestamp (SGT)', 'Avg %', 'Max %'],
          dbPeaks.map(p => [sgt(p.timeStamp), (p.average ?? 0).toFixed(1), (p.maximum ?? 0).toFixed(1)]));
        md += '\n';
      }
    }
  }

  // ── Category 16: User Traffic & Bursts ──
  md += userTrafficSection(data.userTraffic, hasAppInsights, '## 16. User Traffic & Bursts');

  md += siteEventsReport(data.siteEvents);
  md += siteSnatReport(data.siteEvents);

  // ── API Section ──
  if (apiData && apiName) {
    md += `---\n\n## API: ${apiName}\n\n`;

    const apiReq = apiData.reqSummary;
    if (apiReq) {
      const [total, failed, avgMs, p99Ms] = apiReq;
      const totalN = Number(total) || 0;
      const failedN = Number(failed) || 0;
      const failRate = totalN > 0 ? ((failedN / totalN) * 100).toFixed(2) + '%' : '—';
      md += `### Summary\n\n`;
      md += `| Metric | Value |\n|---|---|\n`;
      md += `| Total Requests | ${totalN.toLocaleString()} |\n`;
      md += `| Failed Requests | ${failedN.toLocaleString()} (${failRate}) |\n`;
      md += `| Avg Response Time | ${msFormat(Number(avgMs) || 0)} |\n`;
      md += `| P99 Response Time | ${msFormat(Number(p99Ms) || 0)} |\n\n`;
    } else {
      md += `### Summary\n\n_No request data._\n\n`;
    }
    md += baselineSection(apiData.baseline, '### Compared With Normal');

    // ARM metrics for the API. Previously absent entirely, so the model was told
    // to "address both throughout" with no CPU, memory, or availability for the API.
    md += `### Infrastructure Metrics\n\n`;
    if (!apiData.arm) {
      md += `_API ARM metrics unavailable — the API resource could not be resolved in resource group \`${resourceGroup}\`. CPU, memory, and availability for the API are unknown; do not infer them from the frontend app._\n\n`;
    } else {
      const a = apiData.arm;
      const aAvg = meanOf;
      const aMax = (arr, key) => arr.length ? Math.max(...arr.map(p => p[key] ?? 0)) : null;
      const apiTotalReqs = a.requestsSeries.reduce((s, p) => s + (p.total ?? 0), 0);
      const apiTotal5xx = a.fail5xxSeries.reduce((s, p) => s + (p.total ?? 0), 0);
      const apiTotal4xx = a.fail4xxSeries.reduce((s, p) => s + (p.total ?? 0), 0);
      const apiAvailAvg = aAvg(a.availSeries, 'average');
      const apiAvailMin = minOf(a.availSeries, 'average');
      md += `| Metric | Average | Peak / Min | Total |\n|---|---|---|---|\n`;
      md += `| Availability | ${apiAvailAvg !== null ? apiAvailAvg.toFixed(2) + '%' : '—'} | ${apiAvailMin !== null ? apiAvailMin.toFixed(2) + '% (min)' : '—'} | — |\n`;
      md += `| CPU (plan) | ${pct(aAvg(a.cpuSeries, 'average'))} | ${pct(aMax(a.cpuSeries, 'maximum'))} | — |\n`;
      md += `| Memory (plan) | ${pct(aAvg(a.memSeries, 'average'))} | ${pct(aMax(a.memSeries, 'maximum'))} | — |\n`;
      md += `| Response Time | ${aAvg(a.rtSeries, 'average') !== null ? aAvg(a.rtSeries, 'average').toFixed(3) + 's' : '—'} | ${aMax(a.rtSeries, 'maximum') !== null ? aMax(a.rtSeries, 'maximum').toFixed(3) + 's (max)' : '—'} | — |\n`;
      md += `| Requests | — | — | ${apiTotalReqs.toLocaleString()} |\n`;
      md += `| HTTP 5xx | — | — | ${apiTotal5xx.toLocaleString()} (${apiTotalReqs > 0 ? ((apiTotal5xx / apiTotalReqs) * 100).toFixed(2) + '%' : 'n/a'}) |\n`;
      md += `| HTTP 4xx | — | — | ${apiTotal4xx.toLocaleString()} (${apiTotalReqs > 0 ? ((apiTotal4xx / apiTotalReqs) * 100).toFixed(2) + '%' : 'n/a'}) |\n\n`;
      md += `_If the API and the frontend share an App Service plan, the CPU and memory rows above are the same plan-level figures reported in Category 11 — compare the request and availability rows to tell the two apart._\n\n`;
    }

    if (apiData.sharedInsights) {
      md += `### Application Insights\n\n_The API reports to the same Application Insights resource as the frontend, so requests, exceptions, dependencies and SQL are not split by site. The frontend sections above already include the API's calls (see the \`cloud_RoleName\` and endpoint names). Here the API has only its own Azure metrics (above) and its restarts and crashes (Category 17)._\n\n`;
    } else {
    md += fiveXxBurstsSection(apiData.fiveXxBursts, '### 5xx Bursts');
    md += failedUrlsSection(apiData.failedUrlsByStatus);

    md += `### Top Endpoints (P99 latency)\n\n`;
    if (!apiData.endpointLatency || apiData.endpointLatency.length === 0) {
      md += `_No endpoint data._\n\n`;
    } else {
      md += mdTable(
        ['Endpoint', 'Count', 'Avg', 'P50', 'P95', 'P99', 'Max', 'Fail%'],
        apiData.endpointLatency.slice(0, 15).map(e => [
          '`' + e.name + '`', e.count,
          msFormat(e.avgMs), msFormat(e.p50), msFormat(e.p95), msFormat(e.p99), msFormat(e.maxMs),
          e.failRate.toFixed(2) + '%',
        ])
      );
      md += '\n';
    }

    md += `### Exceptions\n\n`;
    md += exceptionsSection(apiData.exceptionAnalysis, apiData.exceptionPeaks);

    md += `### Failed Dependencies\n\n`;
    if (!apiData.failedDeps || apiData.failedDeps.length === 0) {
      md += `_No failed dependencies detected._\n\n`;
    } else {
      md += mdTable(
        ['Name', 'Type', 'Target', 'Total', 'Failures', 'Avg', 'P95', 'P99'],
        apiData.failedDeps.slice(0, 20).map(d => [
          '`' + d.name + '`', d.type, d.target, d.totalCount, d.failCount,
          msFormat(d.avgDuration), msFormat(d.p95), msFormat(d.p99),
        ])
      );
      md += '\n';
    }

    md += `### Database Dependencies\n\n`;
    if (!apiData.sqlDeep || apiData.sqlDeep.length === 0) {
      md += `_No SQL dependency data._\n\n`;
    } else {
      md += mdTable(
        ['Query/Proc', 'Server', 'Calls', 'Failures', 'Fail%', 'Avg', 'P95', 'P99', 'Timeouts'],
        apiData.sqlDeep.slice(0, 15).map(s => [
          '`' + s.name + '`', s.target, s.callCount, s.failCount,
          s.failRate.toFixed(2) + '%', msFormat(s.avgMs), msFormat(s.p95), msFormat(s.p99), s.timeoutCount,
        ])
      );
      md += '\n';
    }

    md += `### Traffic Intelligence\n\n`;
    const apiTi = apiData.trafficInsight;
    if (apiTi) {
      md += `| Metric | Value |\n|---|---|\n`;
      md += `| Total requests | ${apiTi.totalReqs.toLocaleString()} |\n`;
      md += `| Failed requests | ${apiTi.failedReqs.toLocaleString()} (${apiTi.reqFailRate.toFixed(2)}%) |\n`;
      md += `| Request P95 / P99 | ${msFormat(apiTi.reqP95)} / ${msFormat(apiTi.reqP99)} |\n`;
      md += `| Total dependencies | ${apiTi.totalDeps.toLocaleString()} |\n`;
      md += `| Failed dependencies | ${apiTi.failedDeps.toLocaleString()} (${apiTi.depFailRate.toFixed(2)}%) |\n`;
      md += `| Dependency P95 / P99 | ${msFormat(apiTi.depP95)} / ${msFormat(apiTi.depP99)} |\n`;
      md += `| Socket-layer exceptions | ${apiTi.socketLayerExceptions} |\n`;
      md += `| Application timeouts | ${apiTi.timeoutExceptions} |\n`;
      md += `| Bot requests | ${apiTi.botRequests.toLocaleString()} |\n\n`;
    } else {
      md += `_No traffic data._\n\n`;
    }
    if (apiData.highFreqIPs?.length) {
      md += `**High-frequency clients (peak > 5 RPM):**\n\n`;
      md += mdTable(
        ['IP / Identifier', 'Country', 'User Agent', 'Total', 'Peak RPM', 'First Seen (SGT)', 'Last Seen (SGT)'],
        apiData.highFreqIPs.slice(0, 10).map(r => [
          '`' + r.ip + '`', r.country || '—', r.userAgent.slice(0, 60), r.count, r.rpm.toFixed(1),
          sgt(r.firstSeen), sgt(r.lastSeen),
        ])
      );
      md += '\n';
    }

    md += `### SNAT / Socket & Timeout Indicators\n\n`;
    md += bucketedIndicatorSection(apiData.snatIndicators, apiData.trafficInsight);

    md += dependencyTimeoutSection(apiData.dependencyTimeouts, true, '### Dependency Timeouts (by result code)');

    md += `### Memory & Out-of-Memory Exceptions\n\n`;
    if (!apiData.oomInsights) {
      md += `_No out-of-memory exceptions for the API in this window._\n\n`;
    } else {
      const s = apiData.oomInsights.summary;
      md += `- Occurrences: **${s.trueCount}** (${s.records} ingested rows) across **${s.instances}** instance(s)\n`;
      md += `- First seen: **${sgt(s.firstSeen)}** · Last seen: **${sgt(s.lastSeen)}**\n\n`;
      if (apiData.oomInsights.details.length) {
        md += mdTable(
          ['Type', 'Message', 'Operation', 'Instance', 'Count', 'First Seen (SGT)', 'Last Seen (SGT)'],
          apiData.oomInsights.details.map(d => [
            '`' + d.type + '`', (d.outerMessage || '').slice(0, 80),
            (d.operationName || '—').slice(0, 60), '`' + (d.instance || 'unknown') + '`',
            d.count, sgt(d.firstSeen), sgt(d.lastSeen),
          ])
        );
        md += '\n';
      }
    }

    md += userTrafficSection(apiData.userTraffic, true, '### User Traffic & Bursts');
    }
  }

  // ── Raw Time Series ──
  // Timestamps here are SGT like everywhere else in the report. This whole block
  // is stripped before the RCA prompt (see buildRcaPrompt) — it exists for the
  // downloaded report, where a human may want the underlying points.
  md += `---\n\n## Raw Time Series (for correlation analysis)\n\n`;
  md += `_All \`t\` values are SGT (UTC+8)._\n\n`;
  md += `<details>\n<summary>CPU series (${data.cpuSeries.length} points)</summary>\n\n\`\`\`json\n`;
  md += JSON.stringify(data.cpuSeries.map(p => ({ t: sgt(p.timeStamp), avg: p.average, max: p.maximum })), null, 2);
  md += `\n\`\`\`\n</details>\n\n`;

  md += `<details>\n<summary>Memory series (${data.memSeries.length} points)</summary>\n\n\`\`\`json\n`;
  md += JSON.stringify(data.memSeries.map(p => ({ t: sgt(p.timeStamp), avg: p.average, max: p.maximum })), null, 2);
  md += `\n\`\`\`\n</details>\n\n`;

  md += `<details>\n<summary>Availability series (${data.availSeries.length} points)</summary>\n\n\`\`\`json\n`;
  md += JSON.stringify(data.availSeries.map(p => ({ t: sgt(p.timeStamp), avg: p.average })), null, 2);
  md += `\n\`\`\`\n</details>\n\n`;

  md += `<details>\n<summary>Response time series (${data.rtSeries.length} points)</summary>\n\n\`\`\`json\n`;
  md += JSON.stringify(data.rtSeries.map(p => ({ t: sgt(p.timeStamp), avg: p.average, max: p.maximum })), null, 2);
  md += `\n\`\`\`\n</details>\n\n`;

  md += `<details>\n<summary>Requests + 5xx + 4xx series</summary>\n\n\`\`\`json\n`;
  md += JSON.stringify({
    requests: data.requestsSeries.map(p => ({ t: sgt(p.timeStamp), total: p.total })),
    http5xx: data.fail5xxSeries.map(p => ({ t: sgt(p.timeStamp), total: p.total })),
    http4xx: data.fail4xxSeries.map(p => ({ t: sgt(p.timeStamp), total: p.total })),
  }, null, 2);
  md += `\n\`\`\`\n</details>\n\n`;

  md += `---\n\n_Generated by DevForge · ${nowSGT.display}_\n`;

  return md;
}

module.exports = {
  anomalyEpisodesSection,
  baselineSection,
  siteSnatSection,
  siteSnatReport,
  buildTimelineSection,
  generateMarkdown,
};
