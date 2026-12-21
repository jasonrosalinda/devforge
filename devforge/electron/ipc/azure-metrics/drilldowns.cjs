'use strict';

// On-demand App Insights drill-downs: endpoint detail, 5xx records, status breakdown, downstream failures.

const { BOT_UA_PRED, CLIENT_UA_EXPR, NAME_CLEAN_EXPR, RC_4XX_EXPR, RC_5XX_EXPR } = require('./common.cjs');
const { withoutLoadTest } = require('../ai-query.cjs');

/**
 * The downstream calls made by one endpoint, ranked by the time they cost it.
 *
 * Ranked by total time (calls x average), not by the worst single call: a 38ms query run
 * 750 times costs the endpoint more than one 2s outlier, and it is the row worth acting on.
 *
 * `count()` rather than `sum(itemCount)`, matching the app-wide Dependencies row — under
 * adaptive sampling both undercount equally, but this way a per-endpoint figure can never
 * exceed the app-wide total it is a part of, which is the confusing failure.
 */
/** How many of an endpoint's calls get a timeline. The rest still list, just unplottable. */
const TIMELINE_DEPS = 8;

/**
 * Bucket width for a dependency timeline, sized so any window yields ~120 buckets.
 *
 * Mirrors the request timelines' `topUrlBin` rather than reusing it — that one is computed
 * inside getRequestInsights, and this runs in its own handler.
 */
function depTimelineBin(range, customStart, customEnd) {
  const msMap = { '30m': 30*60e3, '1h': 3600e3, '6h': 6*3600e3, '12h': 12*3600e3, '1d': 24*3600e3, '3d': 72*3600e3, '7d': 168*3600e3, '30d': 720*3600e3 };
  const spanMs = customStart && customEnd ? new Date(customEnd) - new Date(customStart) : (msMap[range] || msMap['1d']);
  const spanMins = spanMs / 60000;
  return spanMins <= 120   ? '1m'
       : spanMins <= 600   ? '5m'
       : spanMins <= 1800  ? '15m'
       : spanMins <= 7200  ? '1h'
       : spanMins <= 43200 ? '6h'
       : '1d';
}

async function fetchEndpointDetail(appId, credential, endpoint, range, customStart, customEnd) {
  let aiToken;
  try {
    aiToken = (await credential.getToken('https://api.applicationinsights.io/.default')).token;
  } catch (e) {
    return { series: null, deps: null, error: `Token error: ${e.message}` };
  }

  const timespanMap = { '30m':'PT30M','1h':'PT1H','6h':'PT6H','12h':'PT12H','1d':'P1D','3d':'P3D','7d':'P7D','30d':'P30D' };
  const timespan = customStart && customEnd
    ? `${new Date(customStart).toISOString()}/${new Date(customEnd).toISOString()}`
    : (timespanMap[range] || 'P1D');

  // The endpoint is a literal, so it is escaped rather than interpolated raw — an
  // endpoint name carrying a quote would otherwise change the shape of the query.
  const runTables = async (query) => {
    const res = await fetch(`https://api.applicationinsights.io/v1/apps/${appId}/query`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: withoutLoadTest(query), timespan }),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`${res.status}: ${txt}`.slice(0, 300));
    }
    const data = await res.json();
    if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
    return (data.tables || []).map(t => t.rows ?? []);
  };
  const runQuery = async (query) => (await runTables(query))[0] ?? [];
  /** Several statements in one HTTP call — App Insights returns tables in statement order.
   *  Used only for statements that stand or fall together: a batch fails as a unit. */
  const runBatch = async (queries) => {
    const tables = await runTables(queries.join(';\n'));
    return queries.map((_, i) => tables[i] ?? []);
  };

  // A dependency is only identified by all three of type, target and name together — two
  // targets commonly serve a call of the same name, and charting them as one would merge
  // a healthy database with a failing one.
  const depKeyExpr = 'strcat(type, "|", target, "|", name)';
  const opClean = `extend opClean=iif(operation_Name has "?", substring(operation_Name, 0, indexof(operation_Name, "?")), operation_Name)`;
  const forEndpoint = `dependencies | ${opClean} | where opClean == "${kqlLit(endpoint)}"`;
  const bin = depTimelineBin(range, customStart, customEnd);

  try {
    // The endpoint's own request timeline. Fetched here, per endpoint, rather than for every
    // merged endpoint inside the details batch: the chart only ever shows one at a time, so
    // the batch version was shipping ~60 timelines to draw one — the single largest thing in
    // that payload, and it had to be parsed and held in state for every card.
    const forRequests =
      `requests | extend rc=toint(resultCode) | ${NAME_CLEAN_EXPR} ` +
      `| where nameClean == "${kqlLit(endpoint)}"`;
    const seriesKql =
      `${forRequests} ` +
      `| summarize count=count(), c4=countif(${RC_4XX_EXPR}), c5=countif(${RC_5XX_EXPR}), ` +
        `avgMs=round(avg(duration),1), p95=round(percentile(duration,95),1) by bin(timestamp, ${bin}) ` +
      `| project t=timestamp, count, c4, c5, avgMs, p95 | order by t asc`;
    // Which codes the failures actually were. The chart says an endpoint returned 36 4xx;
    // 36 × 401 is an auth change and 36 × 404 is a dead link, and the bar cannot tell them
    // apart. Grouped on the raw resultCode, with the class carried alongside so the UI
    // never has to re-derive it — a failure with no usable code is a 5xx by RC_5XX_EXPR
    // but parses to no number at all, and re-deriving in the UI would drop it.
    const codesKql =
      `${forRequests} | where ${RC_4XX_EXPR} or ${RC_5XX_EXPR} ` +
      `| extend cls=iif(${RC_4XX_EXPR}, "4xx", "5xx") ` +
      `| summarize count=count(), avgMs=round(avg(duration),1), p95=round(percentile(duration,95),1), ` +
        `lastSeen=max(timestamp) by resultCode, cls ` +
      `| project code=iif(isempty(resultCode), "(no code)", resultCode), cls, count, avgMs, p95, lastSeen ` +
      `| top 25 by count desc`;

    // One HTTP call for both — they describe the same requests. A batch fails as a unit,
    // so the fallback re-runs the timeline alone: the chart is the thing the panel cannot
    // do without, and it must not be lost to a breakdown query this workspace dislikes.
    let reqSeriesRows = [];
    let codeRows = [];
    try {
      [reqSeriesRows, codeRows] = await runBatch([seriesKql, codesKql]);
    } catch {
      reqSeriesRows = await runQuery(seriesKql);
      codeRows = [];
    }
    const series = reqSeriesRows.map(([t, count, c4, c5, avgMs, p95]) => ({
      t: String(t ?? ''),
      count: Number(count) || 0, c4: Number(c4) || 0, c5: Number(c5) || 0,
      avgMs: Number(avgMs) || 0, p95: Number(p95) || 0,
    }));
    const codes = codeRows.map(([code, cls, count, avgMs, p95, lastSeen]) => ({
      code: String(code ?? '') || '(no code)',
      cls: cls === '4xx' ? '4xx' : '5xx',
      count: Number(count) || 0, avgMs: Number(avgMs) || 0, p95: Number(p95) || 0,
      lastSeen: String(lastSeen ?? ''),
    }));

    const rows = await runQuery(
      `${forEndpoint} ` +
      `| summarize count=count(), failCount=countif(success == false), avgMs=round(avg(duration),1), ` +
        `p95=round(percentile(duration,95),1), totalMs=round(sum(duration),0) by type, target, name ` +
      `| order by totalMs desc | take 20`);

    const deps = rows.map(([type, target, name, count, failCount, avgMs, p95, totalMs]) => ({
      type: String(type ?? ''), target: String(target ?? ''), name: String(name ?? '') || '(unnamed)',
      count: Number(count) || 0, failCount: Number(failCount) || 0,
      avgMs: Number(avgMs) || 0, p95: Number(p95) || 0, totalMs: Number(totalMs) || 0,
    }));
    if (!deps.length) return { series, codes, deps, bin };

    // Timelines for the costliest calls only. The filter is built from the rows just
    // returned rather than re-ranking in KQL, so a charted line always belongs to a row
    // that exists — a second `top` could disagree with the first on a tie.
    const charted = deps.slice(0, TIMELINE_DEPS);
    const keyOf = (d) => `${d.type}|${d.target}|${d.name}`;
    const keyList = charted.map(d => `"${kqlLit(keyOf(d))}"`).join(', ');

    let seriesRows = [];
    try {
      seriesRows = await runQuery(
        `${forEndpoint} | extend depKey=${depKeyExpr} | where depKey in (${keyList}) ` +
        `| summarize count=count(), failCount=countif(success == false), avgMs=round(avg(duration),1), ` +
          `p95=round(percentile(duration,95),1) by bin(timestamp, ${bin}), depKey ` +
        `| project t=timestamp, depKey, count, failCount, avgMs, p95 | order by t asc`);
    } catch {
      // The list is the useful part and it already succeeded. A timeline failure leaves
      // rows unplottable rather than failing the whole block.
      seriesRows = [];
    }

    const byKey = new Map();
    for (const row of seriesRows) {
      if (!Array.isArray(row)) continue;
      const [t, depKey, count, failCount, avgMs, p95] = row;
      const key = String(depKey ?? '');
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push({
        t: String(t ?? ''),
        count: Number(count) || 0, failCount: Number(failCount) || 0,
        avgMs: Number(avgMs) || 0, p95: Number(p95) || 0,
      });
    }
    for (const d of deps) {
      const pts = byKey.get(keyOf(d));
      if (pts) d.series = pts.sort((a, b) => a.t.localeCompare(b.t));
    }

    return { series, codes, deps, bin };
  } catch (e) {
    return { series: null, codes: null, deps: null, error: e.message || String(e) };
  }
}

function kqlLit(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** Cap on 5xx records returned for one window — the dialog pages through these. */
const FIVE_XX_LIMIT = 1000;

/** Individual 5xx request records for one window, newest first, plus the true total —
 *  what a 5xx burst on the Incident Timeline opens. Same 5xx definition as every count
 *  on the card (RC_5XX_EXPR), so the list and the burst agree. */
async function fetchFiveXxRequests(appId, credential, startIso, endIso, limit = FIVE_XX_LIMIT) {
  const aiToken = (await credential.getToken('https://api.applicationinsights.io/.default')).token;
  const base = `requests | extend rc=toint(resultCode) | where ${RC_5XX_EXPR}`;
  const query = [
    `${base} | summarize total=sum(itemCount)`,
    `${base} | top ${limit} by timestamp desc ` +
      `| project timestamp, name, url, resultCode, duration, cloud_RoleInstance, operation_Id, itemCount`,
  ].join(';\n');
  const res = await fetch(`https://api.applicationinsights.io/v1/apps/${appId}/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${aiToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: withoutLoadTest(query), timespan: `${new Date(startIso).toISOString()}/${new Date(endIso).toISOString()}` }),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`${res.status}: ${txt}`.slice(0, 300));
  }
  const data = await res.json();
  if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
  const [totalRows = [], rows = []] = (data.tables || []).map(t => t.rows ?? []);
  const str = (v) => (v == null ? '' : String(v));
  return {
    total: Number(totalRows[0]?.[0]) || 0,
    rows: rows.map(([t, name, url, code, duration, instance, opId, itemCount]) => ({
      t: new Date(t).toISOString(),
      name: str(name),
      url: str(url),
      // A request killed mid-flight has no code but still counts as a 5xx — see RC_5XX_EXPR.
      resultCode: str(code) || '(none)',
      durationMs: Math.round(Number(duration) || 0),
      instance: str(instance),
      operationId: str(opId),
      // >1 when App Insights sampled: this one record stands for that many requests.
      itemCount: Number(itemCount) || 1,
    })),
  };
}

/** Which status codes, on which endpoints and roles, made up one class (4xx or 5xx) of
 *  failures in a window, busiest first, with how many of each came from bots. It's what
 *  a "4xx surge" or "5xx errors" remark names, so the remark can say "404 on GET /x
 *  (100% bot)", not just a percentage. Same class predicates as every count on the
 *  card. Sampling-corrected (sum of itemCount). */
async function fetchStatusBreakdown(appId, credential, cls, startIso, endIso, limit = 10) {
  const aiToken = (await credential.getToken('https://api.applicationinsights.io/.default')).token;
  const query =
    `requests | extend rc=toint(resultCode) | where ${cls === '4xx' ? RC_4XX_EXPR : RC_5XX_EXPR} | ${NAME_CLEAN_EXPR} | ${CLIENT_UA_EXPR} ` +
    `| summarize count=sum(itemCount), bots=sumif(itemCount, ${BOT_UA_PRED}) by resultCode, nameClean, cloud_RoleName | top ${limit} by count desc`;
  const res = await fetch(`https://api.applicationinsights.io/v1/apps/${appId}/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${aiToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: withoutLoadTest(query), timespan: `${new Date(startIso).toISOString()}/${new Date(endIso).toISOString()}` }),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`${res.status}: ${txt}`.slice(0, 300));
  }
  const data = await res.json();
  if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
  const rows = data.tables?.[0]?.rows ?? [];
  return {
    rows: rows.map(([code, endpoint, role, count, bots]) => ({
      code: (code == null ? '' : String(code)) || '(none)',
      endpoint: endpoint == null ? '' : String(endpoint),
      role: role == null ? '' : String(role),
      count: Number(count) || 0,
      bots: Number(bots) || 0,
    })),
  };
}

/**
 * The downstream calls that failed in a window, by target: how many calls it got, how many
 * failed and with which result codes — "ssoapi.mims.com: 4,482 of 9,000 failed, 429 ×4,482"
 * is a dependency throttling the site, which a 5xx count alone cannot say. Busiest failures
 * first. Sampling-corrected (sum of itemCount).
 */
async function fetchDownstreamFailures(appId, credential, startIso, endIso, limit = DOWNSTREAM_ROWS) {
  const aiToken = (await credential.getToken('https://api.applicationinsights.io/.default')).token;
  const query = [
    'dependencies',
    '| summarize calls=sum(itemCount), failed=sumif(itemCount, success == false) by target, type',
    '| where failed > 0',
    '| join kind=inner (dependencies | where success == false',
    "    | summarize n=sum(itemCount) by target, type, code=iff(isempty(resultCode), '(none)', tostring(resultCode))",
    "    | summarize codes=make_list(pack('code', code, 'n', n)) by target, type) on target, type",
    '| project target, type, calls, failed, codes',
    // Fetched wider than shown: blocked browser calls are dropped before the cut.
    `| top ${limit * 3} by failed desc`,
  ].join(' ');
  const res = await fetch(`https://api.applicationinsights.io/v1/apps/${appId}/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${aiToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: withoutLoadTest(query), timespan: `${new Date(startIso).toISOString()}/${new Date(endIso).toISOString()}` }),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`${res.status}: ${txt}`.slice(0, 300));
  }
  const data = await res.json();
  if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
  const all = parseDownstreamRows(data.tables?.[0]?.rows);
  const kept = all.filter(r => !browserBlocked(r));
  return { rows: kept.slice(0, limit), hiddenBrowserBlocked: all.length - kept.length };
}

const DOWNSTREAM_ROWS = 15;

/**
 * A browser-side call (Fetch/Ajax, from the JavaScript SDK) whose failures are almost all
 * status 0: the browser or an ad blocker cancelled it — Google Analytics, ad servers — so it
 * says nothing about the site's own backends. Pure; exported for tests.
 */
function browserBlocked(r) {
  if (!/^(fetch|ajax)$/i.test(r.type) || r.failed <= 0) return false;
  const zero = r.codes.filter(c => c.code === '0' || c.code === '(none)').reduce((n, c) => n + c.count, 0);
  return zero / r.failed >= 0.95;
}

/** Rows [target, type, calls, failed, codes] → objects, codes busiest first. Pure; exported for tests. */
function parseDownstreamRows(rows) {
  return (rows ?? []).map(([target, type, calls, failed, codes]) => {
    let list = codes;
    // A dynamic column arrives as JSON text.
    if (typeof list === 'string') { try { list = JSON.parse(list); } catch { list = []; } }
    return {
      target: target == null ? '' : String(target),
      type: type == null ? '' : String(type),
      calls: Number(calls) || 0,
      failed: Number(failed) || 0,
      codes: (Array.isArray(list) ? list : [])
        .map(c => ({ code: String(c?.code ?? '(none)'), count: Number(c?.n) || 0 }))
        .sort((a, b) => b.count - a.count),
    };
  });
}

module.exports = {
  browserBlocked,
  fetchDownstreamFailures,
  fetchEndpointDetail,
  fetchFiveXxRequests,
  fetchStatusBreakdown,
  parseDownstreamRows,
};
