'use strict';

// Constants and pure helpers shared by the azure-metrics modules.

// Latency objective used when an app sets none. Mirrors DEFAULT_SLO_MS in
// src/types/settings.types.ts — the main process cannot import the TS module.
const DEFAULT_SLO_MS = 1000;

// ─── Granularity / Duration maps ─────────────────────────────────────────────

const GRANULARITY_MAP = {
  '30m': 'PT5M',
  '1h':  'PT5M',
  '6h':  'PT15M',
  '12h': 'PT15M',
  '1d':  'PT15M',
  '3d':  'PT1H',
  '7d':  'PT1H',
  '30d': 'PT6H',
};

const DURATION_MAP = {
  '30m': 'PT30M',
  '1h':  'PT1H',
  '6h':  'PT6H',
  '12h': 'PT12H',
  '1d':  'P1D',
  '3d':  'P3D',
  '7d':  'P7D',
  '30d': 'P30D',
};

// ─── Pure Helpers (exported for testing) ─────────────────────────────────────

function getGranularity(range) {
  return GRANULARITY_MAP[range] || 'PT1H';
}

function summarize(data) {
  if (!data || data.length === 0) return { avg: 0, max: 0, p99: 0, series: [] };
  const series = data.map(d => ({
    t: d.timeStamp instanceof Date ? d.timeStamp.toISOString() : String(d.timeStamp),
    v: d.average ?? 0,
    m: d.maximum ?? 0,
  }));
  const avg = series.reduce((s, p) => s + p.v, 0) / series.length;
  const max = Math.max(...series.map(p => p.m));
  const sorted = [...series.map(p => p.v)].sort((a, b) => a - b);
  const p99 = sorted.length ? sorted[Math.ceil(sorted.length * 0.99) - 1] : 0;
  return {
    avg: Math.round(avg * 10) / 10,
    max: Math.round(max * 10) / 10,
    p99: Math.round(p99 * 100) / 100,
    series,
  };
}

function sqlDbResourceId(subscriptionId, app) {
  return `/subscriptions/${subscriptionId}/resourceGroups/${app.resourceGroup}` +
    `/providers/Microsoft.Sql/servers/${app.dbServerName}/databases/${app.dbName}`;
}

// Fetches the real hostnames (default + custom domains) bound to an App Service or Container App,
// so dependency `target` classification can match the app's actual domain, not just its Azure resource name.

// ─── Azure SDK helpers ────────────────────────────────────────────────────────

async function getToken(credential) {
  const tokenResp = await credential.getToken('https://management.azure.com/.default');
  return tokenResp.token;
}

function buildTimespan(range, customStart, customEnd) {
  if (customStart && customEnd) {
    return { startTime: new Date(customStart), endTime: new Date(customEnd) };
  }
  const endTime = new Date();
  const ms = {
    '30m': 30 * 60_000,
    '1h':   1 * 3_600_000,
    '6h':   6 * 3_600_000,
    '12h': 12 * 3_600_000,
    '1d':  24 * 3_600_000,
    '3d':  72 * 3_600_000,
    '7d': 168 * 3_600_000,
    '30d': 720 * 3_600_000,
  };
  const startTime = new Date(endTime.getTime() - (ms[range] || ms['1d']));
  return { startTime, endTime };
}

function isoGranToKql(gran) {
  const m = gran.match(/P(?:T)?(\d+)([MHD])/i);
  if (!m) return '5m';
  const unit = { M: 'm', H: 'h', D: 'd' }[m[2].toUpperCase()] ?? 'm';
  return `${m[1]}${unit}`;
}

function getCustomGranularity(customStart, customEnd) {
  const spanHours = (new Date(customEnd) - new Date(customStart)) / 3_600_000;
  if (spanHours <= 2)   return 'PT1M';
  if (spanHours <= 4)   return 'PT5M';
  if (spanHours <= 48)  return 'PT15M';
  if (spanHours <= 336) return 'PT1H';
  return 'PT6H';
}

/** Query string stripped, so '/order?id=1' and '/order?id=2' are one endpoint. */
const NAME_CLEAN_EXPR = `extend nameClean=iif(name has "?", substring(name, 0, indexof(name, "?")), name)`;

// The status-class predicates as bare boolean expressions, so a `where` filter and a
// `countif` aggregate can never disagree on what counts as a 4xx or a 5xx. A 5xx includes
// failures with no usable result code: a request killed mid-flight reports success == false
// with an empty code, and dropping those undercounts every outage.
const RC_4XX_EXPR = `rc >= 400 and rc < 500`;
const RC_5XX_EXPR = `rc >= 500 or (success == false and (isempty(resultCode) or rc == 0 or isnull(rc)))`;

// Where the caller's user agent lives. App Insights spells the header three ways
// depending on SDK version and falls back to its own parsed `client_Browser`, so all
// four are tried in order. Last resort is a "<client_Type>, <client_OS>" label (e.g.
// "PC, Windows 10"): the server SDK often records neither header nor browser, and without
// this every such client shows "(unknown)". BOT_UA_PRED only matches it if Azure's own
// client_Type says "bot", so a labelled row is not otherwise mistaken for one.
const CLIENT_UA_EXPR =
  `extend ua=coalesce(tostring(customDimensions["User-Agent"]), tostring(customDimensions["user-agent"]), tostring(customDimensions["http.user_agent"]), client_Browser, trim(@"[ ,]+", strcat(client_Type, ", ", client_OS)))`;
// An automated client, by its user agent. One definition, so the bot list and the
// 4xx/5xx breakdown's bot share agree on what a bot is. A bot posing as a browser
// passes as human here.
const BOT_UA_PRED =
  `isnotempty(ua) and (ua contains "bot" or ua contains "crawl" or ua contains "spider" or ua contains "facebookexternalhit" or ua contains "Scrapy" or ua contains "python-requests" or ua contains "Go-http" or ua contains "curl" or ua contains "wget" or ua contains "HeadlessChrome" or ua contains "PhantomJS")`;

module.exports = {
  BOT_UA_PRED,
  CLIENT_UA_EXPR,
  DEFAULT_SLO_MS,
  NAME_CLEAN_EXPR,
  RC_4XX_EXPR,
  RC_5XX_EXPR,
  buildTimespan,
  getCustomGranularity,
  getGranularity,
  getToken,
  isoGranToKql,
  sqlDbResourceId,
  summarize,
};
