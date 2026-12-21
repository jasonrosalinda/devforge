'use strict';

// Incident report: App Insights KQL queries, burst detection and the baseline fetch.

// Exception bucket classifiers, shared with the app health check so both
// features agree on what a socket failure is.
const {
  SOCKET_MATCH,
  TIMEOUT_MATCH,
  TIMEOUT_ONLY_MATCH,
  OOM_ONLY_MATCH,
  BUCKET_EXPR,
  TIMEOUT_RESULT_CODES,
} = require('../exception-buckets.cjs');
// The one 5xx definition every count in the app uses, so a burst here matches the page.
const azureMetrics = require('../azure-metrics.cjs');
const { _RC_5XX_EXPR: RC_5XX_EXPR } = azureMetrics;
const { withoutLoadTest } = require('../ai-query.cjs');

// ── App Insights KQL ──────────────────────────────────────────────────────────

async function runKQL(appId, aiToken, timespan, query) {
  try {
    const res = await fetch(`https://api.applicationinsights.io/v1/apps/${appId}/query`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: withoutLoadTest(query), timespan }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data.error) return null;
    return data.tables?.[0]?.rows ?? null;
  } catch { return null; }
}

// Same call, but keeps column names so multi-statement joins can be read by
// name instead of by index — adding a column no longer shifts every field.
async function runKQLNamed(appId, aiToken, timespan, query) {
  try {
    const res = await fetch(`https://api.applicationinsights.io/v1/apps/${appId}/query`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: withoutLoadTest(query), timespan }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data.error) return null;
    const table = data.tables?.[0];
    if (!table?.rows?.length) return null;
    return { cols: (table.columns ?? []).map(c => c.name), rows: table.rows };
  } catch { return null; }
}

/** Pure. "Where it was thrown": the first few stack frames, application frames before framework ones. */
function topFrames(parsedStack, n = 3) {
  let frames;
  try { frames = JSON.parse(parsedStack); } catch { return ''; }
  if (!Array.isArray(frames)) return '';
  const name = (f) => `${f.method ?? '?'}${f.fileName ? ` (${String(f.fileName).split(/[\\/]/).pop()}${f.line ? ':' + f.line : ''})` : ''}`;
  const isFramework = (f) => /^(System|Microsoft)\./.test(String(f.method ?? ''));
  const app = frames.filter(f => !isFramework(f));
  return (app.length ? app : frames).slice(0, n).map(name).join(' ← ');
}

async function fetchExceptionAnalysis(appId, aiToken, timespan) {
  // itemCount, not count(): App Insights samples, and count() under-reports what the page shows.
  const rows = await runKQL(appId, aiToken, timespan, `
exceptions
| summarize count=sum(itemCount), firstOccurrence=min(timestamp), lastOccurrence=max(timestamp),
    sampleInnerMsg=any(innermostMessage), sampleOpName=any(operation_Name), sampleInnerType=any(innermostType),
    sampleStack=any(tostring(details[0].parsedStack))
    by type, outerMessage
| order by count desc
| take 20`);
  if (!rows) return null;
  return rows.map(([type, outerMessage, count, firstOccurrence, lastOccurrence, sampleInnerMsg, sampleOpName, sampleInnerType, sampleStack]) => ({
    type: String(type ?? '(unknown)'),
    outerMessage: String(outerMessage ?? ''),
    count: Number(count) || 0,
    firstOccurrence: String(firstOccurrence ?? ''),
    lastOccurrence: String(lastOccurrence ?? ''),
    sampleInnerMsg: String(sampleInnerMsg ?? ''),
    sampleOpName: String(sampleOpName ?? ''),
    sampleInnerType: String(sampleInnerType ?? ''),
    thrownAt: topFrames(sampleStack),
  }));
}

/** The busiest 5-minute buckets of exceptions, oldest first, so a spike can be lined up with downtime. */
async function fetchExceptionPeaks(appId, aiToken, timespan) {
  const rows = await runKQL(appId, aiToken, timespan,
    `exceptions | summarize n=sum(itemCount) by bin(timestamp, 5m) | top 5 by n desc`);
  if (!rows) return null;
  return rows.map(([t, n]) => ({ t: String(t ?? ''), count: Number(n) || 0 })).sort((a, b) => (a.t < b.t ? -1 : 1));
}

async function fetchEndpointLatency(appId, aiToken, timespan) {
  const rows = await runKQL(appId, aiToken, timespan, `
requests
| extend nameClean=iif(name has "?", substring(name, 0, indexof(name, "?")), name)
| summarize count=count(), avgMs=avg(duration), p50=percentile(duration,50),
    p95=percentile(duration,95), p99=percentile(duration,99), maxMs=max(duration),
    failCount=countif(success==false)
    by nameClean
| extend failRate=round(todouble(failCount)/count*100, 2)
| order by p99 desc
| take 20`);
  if (!rows) return null;
  return rows.map(([name, count, avgMs, p50, p95, p99, maxMs, failCount, failRate]) => ({
    name: String(name ?? ''),
    count: Number(count) || 0,
    avgMs: Math.round(Number(avgMs) || 0),
    p50: Math.round(Number(p50) || 0),
    p95: Math.round(Number(p95) || 0),
    p99: Math.round(Number(p99) || 0),
    maxMs: Math.round(Number(maxMs) || 0),
    failCount: Number(failCount) || 0,
    failRate: Number(failRate) || 0,
  }));
}

async function fetchSqlDependencyDeep(appId, aiToken, timespan) {
  const rows = await runKQL(appId, aiToken, timespan, `
dependencies
| where type has_any ("SQL", "sqlclient", "Microsoft.Data.SqlClient", "System.Data.SqlClient", "mysql", "postgresql")
| extend nameClean=iif(name has "?", substring(name, 0, indexof(name, "?")), name)
| summarize callCount=count(), failCount=countif(success==false),
    avgMs=avg(duration), p95=percentile(duration,95), p99=percentile(duration,99),
    timeoutCount=countif(duration > 30000)
    by nameClean, target
| extend failRate=round(todouble(failCount)/callCount*100, 2)
| order by p99 desc
| take 15`);
  if (!rows) return null;
  return rows.map(([name, target, callCount, failCount, avgMs, p95, p99, timeoutCount, failRate]) => ({
    name: String(name ?? ''),
    target: String(target ?? ''),
    callCount: Number(callCount) || 0,
    failCount: Number(failCount) || 0,
    avgMs: Math.round(Number(avgMs) || 0),
    p95: Math.round(Number(p95) || 0),
    p99: Math.round(Number(p99) || 0),
    timeoutCount: Number(timeoutCount) || 0,
    failRate: Number(failRate) || 0,
  }));
}

async function fetchDeploymentEvents(appId, aiToken, timespan) {
  const rows = await runKQL(appId, aiToken, timespan, `
traces
| where message has_any ("deploy","restart","swap","slot","Application started","Application is shutting down","Starting","Stopping")
| order by timestamp asc
| project timestamp, message, severityLevel, cloud_RoleInstance
| take 50`);
  if (!rows) return null;
  return rows.map(([timestamp, message, severityLevel, instance]) => ({
    timestamp: String(timestamp ?? ''),
    message: String(message ?? ''),
    severityLevel: Number(severityLevel) || 0,
    instance: String(instance ?? ''),
  }));
}

// Socket-layer and application-timeout indicators in one pass, tagged by bucket
// so the report can score and present them separately. The previous filter also
// matched bare "timed out" and every HttpRequestException, which inflated the
// SNAT signal with ordinary downstream errors.
async function fetchSnatIndicators(appId, aiToken, timespan) {
  const rows = await runKQL(appId, aiToken, timespan, `
exceptions
| where ${SOCKET_MATCH} or ${TIMEOUT_MATCH}
| extend bucket = ${BUCKET_EXPR}
| summarize count=count() by bucket, outerMessage, bin(timestamp, 5m)
| order by timestamp asc`);
  if (!rows) return null;
  return rows.map(([bucket, outerMessage, timestamp, count]) => ({
    bucket: bucket === 'socket' ? 'socket' : 'timeout',
    outerMessage: String(outerMessage ?? ''),
    timestamp: String(timestamp ?? ''),
    count: Number(count) || 0,
  }));
}

async function fetchFailedDeps(appId, aiToken, timespan) {
  const rows = await runKQL(appId, aiToken, timespan, `
dependencies
| extend nameClean=iif(name has "?", substring(name, 0, indexof(name, "?")), name)
| where success == false
| summarize failCount=count(), p95=percentile(duration, 95), p99=percentile(duration, 99), avgDuration=avg(duration) by nameClean, type, target
| join kind=leftouter (dependencies | extend nameClean=iif(name has "?", substring(name, 0, indexof(name, "?")), name) | summarize totalCount=count() by nameClean, type, target) on nameClean, type, target
| project name=nameClean, type, target, totalCount=coalesce(totalCount, failCount), failCount, avgDuration, p95, p99
| order by failCount desc
| take 30`);
  if (!rows) return null;
  return rows.map(([name, depType, target, totalCount, failCount, avgDuration, p95, p99]) => ({
    name: String(name ?? '(unknown)'),
    type: String(depType ?? '(unknown)'),
    target: String(target ?? ''),
    totalCount: Number(totalCount) || 0,
    failCount: Number(failCount) || 0,
    avgDuration: Math.round(Number(avgDuration) || 0),
    p95: Math.round(Number(p95) || 0),
    p99: Math.round(Number(p99) || 0),
  }));
}

async function fetchTrafficInsight(appId, aiToken, timespan) {
  const result = await runKQLNamed(appId, aiToken, timespan, `
let deps=dependencies|summarize TotalDeps=count(),FailedDeps=countif(success==false),DepFailRate=round(todouble(countif(success==false))/count()*100,2),DepP95=percentile(duration,95),DepP99=percentile(duration,99);
let reqs=requests|summarize TotalReqs=count(),FailedReqs=countif(success==false),ReqFailRate=round(todouble(countif(success==false))/count()*100,2),ReqP95=percentile(duration,95),ReqP99=percentile(duration,99);
let ex=exceptions|summarize SocketLayerExceptions=sumif(itemCount,${SOCKET_MATCH}),TimeoutExceptions=sumif(itemCount,${TIMEOUT_ONLY_MATCH}),OomExceptions=sumif(itemCount,${OOM_ONLY_MATCH}),TotalExceptions=sum(itemCount);
let usr=requests|extend dimIp=tostring(customDimensions["Client IP Address"])|extend rawIp=iff(isnotempty(dimIp) and dimIp !in ("::1","::","0.0.0.0"), dimIp, client_IP)|summarize UniqueUsers=dcount(rawIp);
let bots=requests|extend ua=tostring(customDimensions["User-Agent"])|where ua contains "bot" or ua contains "crawl" or ua contains "spider"|summarize BotRequests=count();
deps|extend JK=1|join kind=inner(reqs|extend JK=1) on JK|join kind=inner(ex|extend JK=1) on JK|join kind=inner(usr|extend JK=1) on JK|join kind=inner(bots|extend JK=1) on JK|project-away JK,JK1,JK2,JK3,JK4`);
  if (!result) return null;
  const { cols, rows } = result;
  const row = rows[0];
  const num = (name) => { const i = cols.indexOf(name); return i >= 0 ? Number(row[i]) || 0 : 0; };
  return {
    totalDeps: num('TotalDeps'),
    failedDeps: num('FailedDeps'),
    depFailRate: num('DepFailRate'),
    depP95: Math.round(num('DepP95')),
    depP99: Math.round(num('DepP99')),
    totalReqs: num('TotalReqs'),
    failedReqs: num('FailedReqs'),
    reqFailRate: num('ReqFailRate'),
    reqP95: Math.round(num('ReqP95')),
    reqP99: Math.round(num('ReqP99')),
    socketLayerExceptions: num('SocketLayerExceptions'),
    timeoutExceptions: num('TimeoutExceptions'),
    oomExceptions: num('OomExceptions'),
    totalExceptions: num('TotalExceptions'),
    uniqueUsers: num('UniqueUsers'),
    botRequests: num('BotRequests'),
  };
}

async function fetchHighFreqIPs(appId, aiToken, timespan) {
  const rows = await runKQL(appId, aiToken, timespan, `
requests
| extend dimIp=tostring(customDimensions["Client IP Address"]), ua=tostring(customDimensions["User-Agent"])
| extend rawIp=iff(isnotempty(dimIp) and dimIp !in ("::1","::","0.0.0.0"), dimIp, iff(isnotempty(client_IP) and client_IP !in ("::1","::","0.0.0.0"), client_IP, ""))
| extend identifier=iff(isempty(rawIp), ua, rawIp)
| where isnotempty(identifier)
| summarize requestCount=count() by bin(timestamp,1m), identifier, client_CountryOrRegion, ua
| summarize totalCount=sum(requestCount), peakRpm=max(requestCount), firstSeen=min(timestamp), lastSeen=max(timestamp) by identifier, client_CountryOrRegion, ua
| where peakRpm > 5
| top 10 by totalCount desc
| project ip=identifier, country=client_CountryOrRegion, ua, count=totalCount, rpm=todouble(peakRpm), firstSeen, lastSeen`);
  if (!rows) return null;
  return rows.map(([ip, country, ua, count, rpm, firstSeen, lastSeen]) => ({
    ip: String(ip ?? ''),
    country: String(country ?? ''),
    userAgent: String(ua ?? ''),
    count: Number(count) || 0,
    rpm: Number(rpm) || 0,
    firstSeen: String(firstSeen ?? ''),
    lastSeen: String(lastSeen ?? ''),
  }));
}

async function fetchFailedUrlsByStatus(appId, aiToken, timespan) {
  const rows = await runKQL(appId, aiToken, timespan, `
requests
| extend nameClean=iif(name has "?", substring(name, 0, indexof(name, "?")), name)
| extend statusGroup=iff(toint(resultCode) >= 500, "5xx", iff(toint(resultCode) >= 400, "4xx", "other"))
| where statusGroup in ("4xx", "5xx")
| summarize count=count() by nameClean, statusGroup
| order by count desc
| take 60`);
  if (!rows) return null;
  const result = { urls4xx: [], urls5xx: [] };
  for (const [name, statusGroup, count] of rows) {
    const entry = { name: String(name ?? ''), count: Number(count) || 0 };
    if (statusGroup === '4xx') result.urls4xx.push(entry);
    else if (statusGroup === '5xx') result.urls5xx.push(entry);
  }
  return result;
}

// ── 5xx bursts ────────────────────────────────────────────────────────────────
// What App Health Check's Incident Timeline calls a "5xx burst": 5-minute buckets
// where 5xx is above 5% of requests, adjacent buckets merged into one interval.

const BURST_RATE = 0.05;
const BURST_STEP_MS = 5 * 60_000;
// A bucket this thin is noise (1 failure in 10 requests at 3am). Mirrors BURST_MIN_REQUESTS in incidentTimeline.tsx.
const BURST_MIN_REQUESTS = 20;
const MAX_BURSTS = 3;   // the worst few get the endpoint / downstream drilldown

/** Pure. rows: [timestamp, total, failed] per 5-minute bucket, any order. */
function detectBursts(rows) {
  const bad = (rows ?? [])
    .map(([t, total, failed]) => ({ start: Date.parse(t), total: Number(total) || 0, failed: Number(failed) || 0 }))
    .filter(b => !isNaN(b.start) && b.total >= BURST_MIN_REQUESTS && b.failed / b.total > BURST_RATE)
    .sort((a, b) => a.start - b.start);
  const out = [];
  for (const b of bad) {
    const last = out[out.length - 1];
    if (last && b.start <= last.end) {
      last.end = Math.max(last.end, b.start + BURST_STEP_MS);
      last.total += b.total; last.failed += b.failed;
      last.peak = Math.max(last.peak, b.failed / b.total);
    } else {
      out.push({ start: b.start, end: b.start + BURST_STEP_MS, total: b.total, failed: b.failed, peak: b.failed / b.total });
    }
  }
  return out;
}

const OP_CLEAN = `extend opClean=iif(operation_Name has "?", substring(operation_Name, 0, indexof(operation_Name, "?")), operation_Name)`;

/**
 * Bursts for one site, the worst MAX_BURSTS with their top 5xx endpoints and failing
 * downstream calls, plus the 5-minute rows [t, total, 5xx, 4xx] they came from (the
 * anomaly detector's error-rate signals, so it needs no query of its own).
 */
async function fetchFiveXxBursts(appId, aiToken, timespan) {
  const rows = await runKQL(appId, aiToken, timespan,
    `requests | extend rc=toint(resultCode) | summarize total=sum(itemCount), failed=sumif(itemCount, ${RC_5XX_EXPR}), c4=sumif(itemCount, rc >= 400 and rc < 500) by bin(timestamp, 5m)`);
  if (!rows) return null;
  const worst = detectBursts(rows).sort((a, b) => b.failed - a.failed).slice(0, MAX_BURSTS).sort((a, b) => a.start - b.start);
  const bursts = await Promise.all(worst.map(async (b) => {
    const span = `${new Date(b.start).toISOString()}/${new Date(b.end).toISOString()}`;
    const [eps, deps] = await Promise.all([
      runKQL(appId, aiToken, span,
        `requests | extend rc=toint(resultCode) | where ${RC_5XX_EXPR} ` +
        `| extend nameClean=iif(name has "?", substring(name, 0, indexof(name, "?")), name) ` +
        `| summarize count=sum(itemCount) by nameClean, code=iff(isempty(resultCode), "(none)", tostring(resultCode)) | top 8 by count desc`),
      runKQL(appId, aiToken, span,
        `dependencies | where success == false | ${OP_CLEAN} ` +
        `| summarize failed=sum(itemCount) by opClean, type, target | top 8 by failed desc`),
    ]);
    return {
      ...b,
      endpoints: (eps ?? []).map(([name, code, count]) => ({ name: String(name ?? ''), code: String(code ?? ''), count: Number(count) || 0 })),
      deps: (deps ?? []).map(([op, type, target, failed]) => ({ op: String(op ?? '') || '(no operation)', type: String(type ?? ''), target: String(target ?? ''), failed: Number(failed) || 0 })),
    };
  }));
  return { bursts, rows };
}

// ── Baseline: the same window earlier ─────────────────────────────────────────
// "5xx 3.6%" says little on its own; "3.6% against 0.02% at the same time yesterday"
// says it is the incident. Same clock time, so daily traffic shape cancels out.

const DAY_MS = 24 * 3600 * 1000;

/** This window and the same clock time a day and a week earlier, each only when it cannot overlap this one. Pure. */
function baselinePeriods(startMs, endMs) {
  const len = endMs - startMs;
  return [
    { key: 'now', label: 'This window', startMs, endMs },
    len <= DAY_MS ? { key: 'day', label: 'Day before', startMs: startMs - DAY_MS, endMs: endMs - DAY_MS } : null,
    len <= 7 * DAY_MS ? { key: 'week', label: 'Week before', startMs: startMs - 7 * DAY_MS, endMs: endMs - 7 * DAY_MS } : null,
  ].filter(Boolean);
}

/** Request, 5xx, P95, exception and failed-dependency totals per period; null without a baseline period or data. */
async function fetchBaseline(appId, aiToken, startMs, endMs) {
  const periods = baselinePeriods(startMs, endMs);
  if (periods.length < 2) return null;
  const iso = (ms) => new Date(ms).toISOString();
  const tagged = (table, filter = '') => `union ${periods.map(p =>
    `(${table} | where timestamp between (datetime(${iso(p.startMs)}) .. datetime(${iso(p.endMs)}))${filter} | extend period='${p.key}')`).join(', ')}`;
  const timespan = `${iso(Math.min(...periods.map(p => p.startMs)))}/${iso(endMs)}`;
  const [req, exc, dep] = await Promise.all([
    runKQLNamed(appId, aiToken, timespan, `${tagged('requests')} | extend rc=toint(resultCode) | summarize requests=sum(itemCount), fiveXx=sumif(itemCount, ${RC_5XX_EXPR}), p95=percentile(duration, 95) by period`),
    runKQLNamed(appId, aiToken, timespan, `${tagged('exceptions')} | summarize exceptions=sum(itemCount) by period`),
    runKQLNamed(appId, aiToken, timespan, `${tagged('dependencies', ' | where success == false')} | summarize depFailed=sum(itemCount) by period`),
  ]);
  if (!req) return null;
  const byPeriod = (res, key) => {
    const out = {};
    if (!res) return out;
    const pi = res.cols.indexOf('period'), vi = res.cols.indexOf(key);
    for (const r of res.rows) out[r[pi]] = Number(r[vi]) || 0;
    return out;
  };
  const cols = { requests: byPeriod(req, 'requests'), fiveXx: byPeriod(req, 'fiveXx'), p95: byPeriod(req, 'p95'), exceptions: byPeriod(exc, 'exceptions'), depFailed: byPeriod(dep, 'depFailed') };
  return periods.map(p => ({
    key: p.key, label: p.label, startMs: p.startMs, endMs: p.endMs,
    requests: cols.requests[p.key] ?? 0, fiveXx: cols.fiveXx[p.key] ?? 0, p95: cols.p95[p.key] ?? null,
    // A failed query is unknown, not zero.
    exceptions: exc ? (cols.exceptions[p.key] ?? 0) : null,
    depFailed: dep ? (cols.depFailed[p.key] ?? 0) : null,
  }));
}

async function fetchSlowUrls(appId, aiToken, timespan) {
  const rows = await runKQL(appId, aiToken, timespan, `
requests
| extend nameClean=iif(name has "?", substring(name, 0, indexof(name, "?")), name)
| summarize count=count(), avgMs=avg(duration), p99Ms=percentile(duration,99), maxMs=max(duration)
    by nameClean
| where count > 5
| order by avgMs desc
| take 15`);
  if (!rows) return null;
  return rows.map(([name, count, avgMs, p99Ms, maxMs]) => ({
    name: String(name ?? ''),
    count: Number(count) || 0,
    avgMs: Math.round(Number(avgMs) || 0),
    p99Ms: Math.round(Number(p99Ms) || 0),
    maxMs: Math.round(Number(maxMs) || 0),
  }));
}

async function fetchThreadPoolCounters(appId, aiToken, timespan) {
  const rows = await runKQL(appId, aiToken, timespan, `
performanceCounters
| where name has_any ("Thread", "IO Completion", "Request Queue", "Requests Queued", "Worker Thread")
| summarize avg=round(avg(value),1), max=round(max(value),1), p99=round(percentile(value,99),1) by name
| order by name asc`);
  if (!rows || rows.length === 0) return null;
  return rows.map(([name, avg, max, p99]) => ({ name: String(name), avg: Number(avg), max: Number(max), p99: Number(p99) }));
}

async function fetchGCCounters(appId, aiToken, timespan) {
  const rows = await runKQL(appId, aiToken, timespan, `
performanceCounters
| where name has_any ("Gen 0", "Gen 1", "Gen 2", "GC Heap", "Heap", "Private Bytes", "Allocated", "Commit")
| summarize avg=round(avg(value),1), max=round(max(value),1), p99=round(percentile(value,99),1) by name
| order by name asc`);
  if (!rows || rows.length === 0) return null;
  return rows.map(([name, avg, max, p99]) => ({ name: String(name), avg: Number(avg), max: Number(max), p99: Number(p99) }));
}

// ── Bucket-specific exception detail (socket / timeout / OOM) ──────────────────

// Out-of-memory exceptions. The report previously had no OOM section at all even
// though the prompt lists "Memory pressure / GC thrash" as a candidate root cause,
// so the model had to infer it from GC counters alone.
async function fetchOomExceptions(appId, aiToken, timespan) {
  const [summaryRows, detailRows] = await Promise.all([
    runKQL(appId, aiToken, timespan, `
exceptions
| where ${OOM_ONLY_MATCH}
| summarize records=count(), trueCount=sum(itemCount), instances=dcount(cloud_RoleInstance), firstSeen=min(timestamp), lastSeen=max(timestamp)`),
    runKQL(appId, aiToken, timespan, `
exceptions
| where ${OOM_ONLY_MATCH}
| summarize count=sum(itemCount), firstSeen=min(timestamp), lastSeen=max(timestamp) by type, outerMessage, operation_Name, cloud_RoleInstance
| order by count desc
| take 15`),
  ]);
  const s = summaryRows?.[0];
  const records = Number(s?.[0]) || 0;
  if (!records) return null;
  return {
    summary: {
      records,
      trueCount: Number(s?.[1]) || 0,
      instances: Number(s?.[2]) || 0,
      firstSeen: String(s?.[3] ?? ''),
      lastSeen: String(s?.[4] ?? ''),
    },
    details: (detailRows ?? []).map(([type, outerMessage, opName, instance, count, firstSeen, lastSeen]) => ({
      type: String(type ?? ''),
      outerMessage: String(outerMessage ?? ''),
      operationName: String(opName ?? ''),
      instance: String(instance ?? ''),
      count: Number(count) || 0,
      firstSeen: String(firstSeen ?? ''),
      lastSeen: String(lastSeen ?? ''),
    })),
  };
}

// Dependency timeouts by REAL result code, not the 30s-duration heuristic that
// fetchSqlDependencyDeep uses. That heuristic misses Cloudflare 524, HttpClient
// "Canceled", and SQL -2, and counts any slow-but-successful call as a timeout.
async function fetchDependencyTimeouts(appId, aiToken, timespan) {
  const rows = await runKQL(appId, aiToken, timespan, `
dependencies
| where resultCode in (${TIMEOUT_RESULT_CODES})
| extend nameClean=iif(name has "?", substring(name, 0, indexof(name, "?")), name)
| summarize count=sum(itemCount), p95=percentile(duration,95), maxMs=max(duration),
            firstSeen=min(timestamp), lastSeen=max(timestamp) by nameClean, resultCode, type, target
| order by count desc
| take 15`);
  if (!rows || rows.length === 0) return null;
  return rows.map(([name, resultCode, depType, target, count, p95, maxMs, firstSeen, lastSeen]) => ({
    name: String(name ?? ''),
    resultCode: String(resultCode ?? ''),
    type: String(depType ?? ''),
    target: String(target ?? ''),
    count: Number(count) || 0,
    p95: Math.round(Number(p95) || 0),
    maxMs: Math.round(Number(maxMs) || 0),
    firstSeen: String(firstSeen ?? ''),
    lastSeen: String(lastSeen ?? ''),
  }));
}

// Which endpoints the application timeouts landed on, with exact totals. The
// Category 10 exception table is capped at 15 rows and reports a union first/last
// seen, so it cannot answer "where did this start".
async function fetchTimeoutsByEndpoint(appId, aiToken, timespan) {
  const rows = await runKQL(appId, aiToken, timespan, `
exceptions
| where ${TIMEOUT_ONLY_MATCH}
| summarize count=sum(itemCount), firstSeen=min(timestamp), lastSeen=max(timestamp) by operation_Name
| order by count desc
| take 15`);
  if (!rows || rows.length === 0) return null;
  return rows.map(([opName, count, firstSeen, lastSeen]) => ({
    operationName: String(opName || '(none)'),
    count: Number(count) || 0,
    firstSeen: String(firstSeen ?? ''),
    lastSeen: String(lastSeen ?? ''),
  }));
}

// Socket exceptions per worker, plus the operation_Id join that names which
// downstream target consumed the ports. SNAT ports are allocated per worker, so
// heavy skew localises the fault to one instance rather than the whole plan.
async function fetchSocketSkew(appId, aiToken, timespan) {
  const [instanceRows, targetRows] = await Promise.all([
    runKQL(appId, aiToken, timespan, `
exceptions
| where ${SOCKET_MATCH}
| summarize count=sum(itemCount), firstSeen=min(timestamp), lastSeen=max(timestamp) by cloud_RoleInstance
| order by count desc
| take 20`),
    runKQL(appId, aiToken, timespan, `
let socketOps = exceptions | where ${SOCKET_MATCH} | distinct operation_Id;
dependencies
| where success == false
| where operation_Id in (socketOps)
| summarize count=sum(itemCount), p95=percentile(duration,95) by target, type
| order by count desc
| take 15`),
  ]);
  const byInstance = (instanceRows ?? []).map(([instance, count, firstSeen, lastSeen]) => ({
    instance: String(instance || 'unknown'),
    count: Number(count) || 0,
    firstSeen: String(firstSeen ?? ''),
    lastSeen: String(lastSeen ?? ''),
  }));
  const targets = (targetRows ?? []).map(([target, depType, count, p95]) => ({
    target: String(target || '(unknown)'),
    type: String(depType ?? ''),
    count: Number(count) || 0,
    p95: Math.round(Number(p95) || 0),
  }));
  if (!byInstance.length && !targets.length) return null;
  return { byInstance, targets };
}

// ── User traffic & bursts ──────────────────────────────────────────────────────

// Unique users and request volume per 5-minute bucket, plus the burst windows.
// A burst is flagged against the MEDIAN rather than the mean because the mean is
// dragged up by the burst itself — with a mean baseline a single large spike
// raises the threshold enough to hide itself.
async function fetchUserTraffic(appId, aiToken, timespan) {
  const [timelineRows, topUserRows] = await Promise.all([
    runKQL(appId, aiToken, timespan, `
requests
| extend dimIp=tostring(customDimensions["Client IP Address"])
| extend rawIp=iff(isnotempty(dimIp) and dimIp !in ("::1","::","0.0.0.0"), dimIp, client_IP)
| summarize users=dcount(rawIp), sessions=dcount(session_Id), requests=sum(itemCount),
            failed=sumif(itemCount, success==false) by bin(timestamp, 5m)
| order by timestamp asc`),
    runKQL(appId, aiToken, timespan, `
requests
| extend dimIp=tostring(customDimensions["Client IP Address"])
| extend rawIp=iff(isnotempty(dimIp) and dimIp !in ("::1","::","0.0.0.0"), dimIp, client_IP)
| summarize users=dcount(rawIp), requests=sum(itemCount) by client_CountryOrRegion
| order by users desc
| take 10`),
  ]);
  if (!timelineRows || timelineRows.length === 0) return null;

  const timeline = timelineRows.map(([timestamp, users, sessions, requests, failed]) => ({
    timestamp: String(timestamp ?? ''),
    users: Number(users) || 0,
    sessions: Number(sessions) || 0,
    requests: Number(requests) || 0,
    failed: Number(failed) || 0,
  }));

  const median = (arr) => {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  };
  const userMedian = median(timeline.map(p => p.users));
  const reqMedian  = median(timeline.map(p => p.requests));

  // 3x the median AND a floor, so a quiet app going 1 user → 3 users is not a "burst".
  const USER_FACTOR = 3, REQ_FACTOR = 3, USER_FLOOR = 10, REQ_FLOOR = 100;
  const bursts = timeline
    .filter(p =>
      (userMedian > 0 && p.users >= Math.max(userMedian * USER_FACTOR, USER_FLOOR)) ||
      (reqMedian  > 0 && p.requests >= Math.max(reqMedian * REQ_FACTOR, REQ_FLOOR))
    )
    .map(p => ({
      ...p,
      userFactor: userMedian > 0 ? Math.round((p.users / userMedian) * 10) / 10 : null,
      reqFactor:  reqMedian  > 0 ? Math.round((p.requests / reqMedian) * 10) / 10 : null,
      failRate:   p.requests > 0 ? Math.round((p.failed / p.requests) * 10000) / 100 : 0,
    }));

  return {
    timeline,
    bursts,
    baseline: { userMedian, reqMedian, buckets: timeline.length },
    peak: {
      users: Math.max(...timeline.map(p => p.users)),
      requests: Math.max(...timeline.map(p => p.requests)),
      atUsers: timeline.reduce((b, p) => p.users > b.users ? p : b, timeline[0]).timestamp,
      atRequests: timeline.reduce((b, p) => p.requests > b.requests ? p : b, timeline[0]).timestamp,
    },
    totalUsers: Number(topUserRows?.reduce((s, r) => s + (Number(r[1]) || 0), 0)) || 0,
    byCountry: (topUserRows ?? []).map(([country, users, requests]) => ({
      country: String(country || '(unknown)'),
      users: Number(users) || 0,
      requests: Number(requests) || 0,
    })),
  };
}

module.exports = {
  runKQL,
  topFrames,
  fetchExceptionAnalysis,
  fetchExceptionPeaks,
  fetchEndpointLatency,
  fetchSqlDependencyDeep,
  fetchDeploymentEvents,
  fetchSnatIndicators,
  fetchFailedDeps,
  fetchTrafficInsight,
  fetchHighFreqIPs,
  fetchFailedUrlsByStatus,
  BURST_RATE,
  BURST_MIN_REQUESTS,
  MAX_BURSTS,
  detectBursts,
  fetchFiveXxBursts,
  baselinePeriods,
  fetchBaseline,
  fetchSlowUrls,
  fetchThreadPoolCounters,
  fetchGCCounters,
  fetchOomExceptions,
  fetchDependencyTimeouts,
  fetchTimeoutsByEndpoint,
  fetchSocketSkew,
  fetchUserTraffic,
};
