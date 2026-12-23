'use strict';

// Google Analytics 4 (Data API v1beta): real-user page views and page-load time as
// evidence for App Investigation, RCA, App Health Check and Service Scorecard.
//
// GA4 has no built-in page-load metric. The page-load figure is a custom event metric
// the site sends (Settings → Azure → app → Google Analytics → Page-load metric). Its sum
// and its event count come back per bucket, so an average over any bucket is exact.
//
// Auth is a service-account key pasted in Settings → Google. Main keeps no settings, so
// the renderer sends the key with each call. The key never leaves this module: it is not
// logged, not cached in clear (tokens are keyed by a hash), and not echoed in errors.

const crypto = require('crypto');
const trace = require('./trace.cjs');

const SCOPE = 'https://www.googleapis.com/auth/analytics.readonly';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DATA_API = 'https://analyticsdata.googleapis.com/v1beta';

const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const REPORT_CACHE_MS = 30 * 60 * 1000;
/** GA processes intraday data 2–6 h+ behind (standard properties); anything newer may still grow. */
const LAG_MS = 6 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
/** Windows up to this long get minute rows (≤ ~7.2k with padding); longer ones get hourly rows. */
const MINUTE_SPAN_MAX_MS = 3 * DAY_MS;
const MAX_SPAN_MS = 400 * DAY_MS;
/** A bucket with fewer page-load samples than this never counts as a peak (one slow view is not a spike). */
const MIN_SAMPLES = 10;
/** Same "poor" line as the App Insights Page Load block (PAGE_LOAD_POOR_MS). */
const POOR_MS = 4000;
const MAX_ROWS = 100000;
const PAGE_CANDIDATES = 50;
const MAX_PAGES = 10;
const MAX_BUCKETS = 150;
const DISPLAY_GRAINS = [1, 5, 15, 60, 360, 1440];

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const clip = (s, n) => String(s ?? '').slice(0, n);
const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// ── Service account + token ──────────────────────────────────────────────────

/** The parts of a pasted key that matter. Throws a message safe to show (never the key). */
function parseServiceAccount(json) {
  let sa;
  try { sa = typeof json === 'string' ? JSON.parse(json) : json; } catch { sa = null; }
  if (!sa || sa.type !== 'service_account' || typeof sa.client_email !== 'string'
      || typeof sa.private_key !== 'string' || !sa.private_key.includes('PRIVATE KEY')) {
    throw new Error('Not a Google service account key. Paste the whole JSON key file (it has "type": "service_account", client_email and private_key).');
  }
  return { clientEmail: sa.client_email, privateKey: sa.private_key, projectId: typeof sa.project_id === 'string' ? sa.project_id : '' };
}

/** RS256 JWT for the OAuth jwt-bearer grant, read-only Analytics scope, valid one hour. */
function signJwt(sa, nowSec) {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(JSON.stringify({ iss: sa.clientEmail, scope: SCOPE, aud: TOKEN_URL, iat: nowSec, exp: nowSec + 3600 }));
  let signature;
  try {
    signature = crypto.createSign('RSA-SHA256').update(`${header}.${claims}`).sign(sa.privateKey);
  } catch {
    throw new Error('The service account private key could not be read. Paste the JSON key again.');
  }
  return `${header}.${claims}.${b64url(signature)}`;
}

/**
 * Access tokens per key, kept until 5 minutes before expiry. Concurrent callers share one
 * request; a failure is not kept, so a fixed key or clock works on the next call.
 */
function createTokenSource({ fetchFn = (...a) => fetch(...a), now = Date.now } = {}) {
  const tokens = new Map();
  return function getToken(sa) {
    // A rotated key for the same account must not reuse the old key's token.
    const key = `${sa.clientEmail}#${crypto.createHash('sha256').update(sa.privateKey).digest('hex').slice(0, 16)}`;
    const hit = tokens.get(key);
    if (hit && (hit.pending || hit.expiresAt - now() > TOKEN_REFRESH_MARGIN_MS)) return hit.promise;
    const entry = { pending: true, expiresAt: 0 };
    entry.promise = (async () => {
      const res = await fetchFn(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: signJwt(sa, Math.floor(now() / 1000)) }).toString(),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || typeof body.access_token !== 'string') {
        const why = clip(body.error_description || body.error || `HTTP ${res.status}`, 200);
        throw new Error(`Google rejected the service account key (${why}). The key may be deleted or disabled, or this PC's clock is off.`);
      }
      entry.expiresAt = now() + (Number(body.expires_in) || 3600) * 1000;
      return body.access_token;
    })();
    tokens.set(key, entry);
    entry.promise.then(() => { entry.pending = false; }, () => { if (tokens.get(key) === entry) tokens.delete(key); });
    return entry.promise;
  };
}

// ── Time ─────────────────────────────────────────────────────────────────────

const formatters = new Map();

/** Offset of `timeZone` from UTC at instant `ms`, in ms (SGT → +8 h). Throws on an unknown zone. */
function tzOffsetMs(ms, timeZone) {
  let fmt = formatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    formatters.set(timeZone, fmt);
  }
  const parts = fmt.formatToParts(new Date(ms));
  const get = (t) => Number(parts.find(p => p.type === t)?.value);
  const wall = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return wall - (ms - (((ms % 1000) + 1000) % 1000));
}

/** GA's property-local 'YYYYMMDDHHMM' / 'YYYYMMDDHH' / 'YYYYMMDD' → epoch ms. NaN when malformed. */
function gaTimeToMs(s, timeZone) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?$/.exec(String(s));
  if (!m) return NaN;
  const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0));
  // Two passes settle the offset across a DST change; a wall time inside a DST gap lands an hour off.
  const first = wall - tzOffsetMs(wall, timeZone);
  return wall - tzOffsetMs(first, timeZone);
}

/** 'YYYY-MM-DD' of instant `ms` in `timeZone`. */
function localDate(ms, timeZone) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

const utcDate = (ms) => new Date(ms).toISOString().slice(0, 10);

// ── Requests ─────────────────────────────────────────────────────────────────

/** 'customEvent:page_load_time' (or the bare parameter) → its parameter name, '' when unset. */
function metricParam(metric) {
  return String(metric ?? '').trim().replace(/^(customEvent|averageCustomEvent|countCustomEvent):/, '');
}

function loadMetrics(metric) {
  const p = metricParam(metric);
  return p ? [{ name: `customEvent:${p}` }, { name: `countCustomEvent:${p}` }] : [];
}

/** Only rows whose `dimension` equals `value` (case ignored): one app's share of a shared property. */
function dimFilter(dimension, value) {
  return dimension && value ? { filter: { fieldName: dimension, stringFilter: { matchType: 'EXACT', value, caseSensitive: false } } } : undefined;
}

/**
 * Views per minute, or per hour for long windows; hourly rows also carry page-load sum + count.
 * The dates are padded a day each side because they are in the property's timezone, which may
 * not be known yet; rows are cut to the exact window afterwards.
 */
function seriesRequest({ startMs, endMs, filterDimension, filterValue, pageLoadMetric }, nowMs = Date.now()) {
  const dim = endMs - startMs <= MINUTE_SPAN_MAX_MS ? 'dateHourMinute' : 'dateHour';
  const filter = dimFilter(filterDimension, filterValue);
  return {
    dateRanges: [{ startDate: utcDate(startMs - DAY_MS), endDate: endMs + DAY_MS >= nowMs ? 'today' : utcDate(endMs + DAY_MS) }],
    dimensions: [{ name: dim }],
    metrics: [{ name: 'screenPageViews' }, ...(dim === 'dateHour' ? loadMetrics(pageLoadMetric) : [])],
    ...(filter ? { dimensionFilter: filter } : {}),
    orderBys: [{ dimension: { dimensionName: dim } }],
    limit: MAX_ROWS,
    returnPropertyQuota: true,
  };
}

/**
 * Hourly page-load sum + count for a minute-grain series; null when the series carries them.
 * GA answers a bare 400 "invalid argument" to countCustomEvent / averageCustomEvent with
 * dateHourMinute (only the sum is allowed), so per-minute page load cannot be averaged exactly.
 */
function loadRequest(seriesReq, pageLoadMetric) {
  if (seriesReq.dimensions[0].name !== 'dateHourMinute' || !metricParam(pageLoadMetric)) return null;
  return { ...seriesReq, dimensions: [{ name: 'dateHour' }], metrics: loadMetrics(pageLoadMetric), orderBys: [{ dimension: { dimensionName: 'dateHour' } }] };
}

/**
 * Busiest pages over the property-local dates the window touches. Page rows carry no time,
 * so these dates must be exact: the request needs the property's timezone first.
 */
function pagesRequest({ startMs, endMs, filterDimension, filterValue, pageLoadMetric }, timeZone) {
  const filter = dimFilter(filterDimension, filterValue);
  return {
    dateRanges: [{ startDate: localDate(startMs, timeZone), endDate: localDate(endMs - 1, timeZone) }],
    dimensions: [{ name: 'pagePath' }],
    metrics: [{ name: 'screenPageViews' }, ...loadMetrics(pageLoadMetric)],
    ...(filter ? { dimensionFilter: filter } : {}),
    orderBys: [{ metric: { metricName: 'screenPageViews' }, desc: true }],
    limit: PAGE_CANDIDATES,
    returnPropertyQuota: true,
  };
}

/** Readable cause for a failed GA call. ctx = { clientEmail, propertyId, projectId }. Pure. */
function mapGaError(status, body, ctx = {}) {
  const err = body?.error ?? {};
  const details = Array.isArray(err.details) ? err.details : [];
  const msg = clip(err.message, 300);
  if (details.some(d => d?.reason === 'SERVICE_DISABLED')) {
    const consumer = details.map(d => d?.metadata?.consumer).find(Boolean);
    const project = ctx.projectId || String(consumer ?? '').replace(/^projects\//, '') || 'the service account\'s project';
    return `The Google Analytics Data API is not enabled in Google Cloud project ${project}. Enable it (APIs & Services → Library → "Google Analytics Data API"), wait a few minutes, then retry.`;
  }
  if (status === 403) {
    return `Service account ${ctx.clientEmail || '(unknown)'} has no access to GA4 property ${ctx.propertyId || '(unknown)'}. In GA, open Admin → Property access management and add it as Viewer.`;
  }
  // A generic INVALID_ARGUMENT keeps its real cause in the details' field violations.
  const why = clip(details.flatMap(d => d?.fieldViolations ?? []).map(v => [v?.field, v?.description].filter(Boolean).join(': ')).filter(Boolean).join('; '), 300);
  if (status === 400) return `GA rejected the request: ${msg || 'bad request'}${why ? ` (${why})` : ''}. If it names the page-load metric or the app's dimension, pick it again from Test connection in Settings (the account's lists metrics, the app's lists dimensions).`;
  if (status === 401) return 'Google rejected the access token. Check the service account key and this PC\'s clock.';
  if (status === 404) return `GA4 property ${ctx.propertyId || '(unknown)'} was not found. Use the numeric Property ID from GA Admin → Property details.`;
  if (status === 429) return `GA quota for property ${ctx.propertyId || '(unknown)'} is used up for now (it is shared with every dashboard on the property). Try again later.`;
  return `Google Analytics error ${status}${msg ? `: ${msg}` : ''}`;
}

async function gaFetch(fetchFn, url, init, ctx) {
  const res = await fetchFn(url, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(mapGaError(res.status, body, ctx));
  return body;
}

function logQuota(report, propertyId) {
  const q = report?.propertyQuota;
  if (!q) return;
  trace.log(`ga4 ${propertyId} quota: day ${q.tokensPerDay?.consumed ?? '?'} used / ${q.tokensPerDay?.remaining ?? '?'} left, hour ${q.tokensPerHour?.consumed ?? '?'} used / ${q.tokensPerHour?.remaining ?? '?'} left`);
}

// ── Parsing ──────────────────────────────────────────────────────────────────

const UNIT_MS = { TYPE_MILLISECONDS: 1, TYPE_SECONDS: 1000, TYPE_MINUTES: 60000, TYPE_HOURS: 3600000 };

/** ms per unit of the page-load metric, from the response's metric header at `index`. */
function unitScale(report, index) {
  const type = report?.metricHeaders?.[index]?.type;
  return UNIT_MS[type] ? { scale: UNIT_MS[type], guessed: false } : { scale: null, guessed: true };
}

const rowNum = (row, i) => {
  const v = Number(row?.metricValues?.[i]?.value);
  return Number.isFinite(v) ? v : 0;
};

/**
 * Zero-filled buckets at the data grain, cut to the window. GA leaves out minutes with no
 * events; without the zeros a real traffic drop would vanish from the series.
 */
function parseSeries(report, { startMs, endMs }, timeZone, hasLoad, dim) {
  // The grain comes from the request: an empty response may carry no headers to read it from.
  const grainMs = (dim === 'dateHour' ? 60 : 1) * 60000;
  const byAt = new Map();
  for (const row of report?.rows ?? []) {
    const at = gaTimeToMs(row?.dimensionValues?.[0]?.value, timeZone);
    if (!Number.isFinite(at)) continue;
    byAt.set(at, { views: rowNum(row, 0), loadSum: hasLoad ? rowNum(row, 1) : 0, loadCount: hasLoad ? rowNum(row, 2) : 0 });
  }
  // Align the grid to the property's local hours (zones like +5:30 do not sit on UTC hours).
  const off = tzOffsetMs(startMs, timeZone);
  const first = Math.floor((startMs + off) / grainMs) * grainMs - off;
  const series = [];
  for (let at = first; at < endMs; at += grainMs) {
    series.push({ atMs: at, ...(byAt.get(at) ?? { views: 0, loadSum: 0, loadCount: 0 }) });
  }
  return { series, dataGrainMinutes: grainMs / 60000 };
}

/**
 * Hourly page-load rows (sum, count) added onto the minute series at each local hour's start;
 * the hour the window starts in lands on its first minute. The edge hours can include a few
 * minutes outside the window: GA has no finer exact count to cut them with. Mutates `series`.
 */
function addHourlyLoad(series, report, timeZone) {
  if (!series.length) return;
  const first = series[0].atMs;
  const index = new Map(series.map((p, i) => [p.atMs, i]));
  for (const row of report?.rows ?? []) {
    const at = gaTimeToMs(row?.dimensionValues?.[0]?.value, timeZone);
    if (!Number.isFinite(at) || at + 3600000 <= first) continue;
    const p = series[index.get(Math.max(at, first))];
    if (!p) continue;
    p.loadSum += rowNum(row, 0);
    p.loadCount += rowNum(row, 1);
  }
}

function parsePages(report, hasLoad, scale) {
  return (report?.rows ?? []).map(row => {
    const samples = hasLoad ? rowNum(row, 2) : 0;
    const sum = hasLoad ? rowNum(row, 1) * scale : 0;
    return { path: clip(row?.dimensionValues?.[0]?.value || '(not set)', 200), views: rowNum(row, 0), samples, avgMs: samples ? Math.round(sum / samples) : null };
  });
}

/** Slowest pages with enough samples to mean something; busiest pages when no load metric. */
function pickPages(pages, hasLoad) {
  if (!hasLoad) return pages.slice(0, MAX_PAGES);
  return pages.filter(p => p.samples >= MIN_SAMPLES && p.avgMs != null).sort((a, b) => b.avgMs - a.avgMs).slice(0, MAX_PAGES);
}

// ── Buckets and summary ──────────────────────────────────────────────────────

/** Smallest standard grain that keeps the window at ≤ 150 rows and is no finer than the data. */
function autoGrainMinutes(spanMs, dataGrainMinutes) {
  return DISPLAY_GRAINS.find(g => g >= dataGrainMinutes && spanMs / (g * 60000) <= MAX_BUCKETS) ?? 1440;
}

/** Sum raw rows into display buckets; average page load = Σ sum ÷ Σ count, never an average of averages. */
function bucketize(series, grainMinutes, timeZone) {
  const grainMs = grainMinutes * 60000;
  const out = new Map();
  for (const p of series) {
    const off = tzOffsetMs(p.atMs, timeZone);
    const at = Math.floor((p.atMs + off) / grainMs) * grainMs - off;
    const b = out.get(at) ?? { atMs: at, views: 0, loadSum: 0, samples: 0 };
    b.views += p.views;
    b.loadSum += p.loadSum;
    b.samples += p.loadCount;
    out.set(at, b);
  }
  return [...out.values()].sort((a, b) => a.atMs - b.atMs)
    .map(b => ({ atMs: b.atMs, views: b.views, samples: b.samples, avgMs: b.samples ? Math.round(b.loadSum / b.samples) : null }));
}

function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Peak against median, for page load (load buckets with ≥ 10 samples only) and for views. Pure. */
function summarize(buckets, grainMinutes, loadBuckets = buckets, loadGrainMinutes = grainMinutes) {
  const loaded = loadBuckets.filter(b => b.avgMs != null && b.samples >= MIN_SAMPLES);
  const medianMs = median(loaded.map(b => b.avgMs));
  const peakB = loaded.reduce((best, b) => (best && best.avgMs >= b.avgMs ? best : b), null);
  const viewsMedian = median(buckets.map(b => b.views));
  const viewsPeak = buckets.reduce((best, b) => (best && best.views >= b.views ? best : b), null);
  const viewsLow = buckets.reduce((best, b) => (best && best.views <= b.views ? best : b), null);
  return {
    grainMinutes,
    loadGrainMinutes,
    medianMs: medianMs == null ? null : Math.round(medianMs),
    peak: peakB ? { atMs: peakB.atMs, avgMs: peakB.avgMs, samples: peakB.samples, ratio: medianMs ? Math.round((peakB.avgMs / medianMs) * 10) / 10 : null } : null,
    poorCount: loaded.filter(b => b.avgMs >= POOR_MS).length,
    views: {
      total: buckets.reduce((n, b) => n + b.views, 0),
      median: viewsMedian,
      peak: viewsPeak ? { atMs: viewsPeak.atMs, views: viewsPeak.views } : null,
      low: viewsLow ? { atMs: viewsLow.atMs, views: viewsLow.views } : null,
    },
  };
}

function totals(series) {
  const views = series.reduce((n, p) => n + p.views, 0);
  const samples = series.reduce((n, p) => n + p.loadCount, 0);
  const sum = series.reduce((n, p) => n + p.loadSum, 0);
  return { views, samples, avgMs: samples ? Math.round(sum / samples) : null };
}

/**
 * The stored part of a report plus buckets, summary and totals for a display grain.
 * Called on every read, so a cached report can serve any grain.
 */
function withBuckets(base, bucketMinutes) {
  const grain = Number(bucketMinutes) >= base.dataGrainMinutes ? Number(bucketMinutes) : autoGrainMinutes(base.endMs - base.startMs, base.dataGrainMinutes);
  // Page load may be hourly under minute views (see loadRequest): its buckets are then coarser.
  const loadGrain = Math.max(grain, base.loadGrainMinutes ?? base.dataGrainMinutes);
  const all = bucketize(base.series, grain, base.timeZone);
  const loadBuckets = loadGrain === grain ? all : bucketize(base.series, loadGrain, base.timeZone);
  const buckets = loadGrain === grain ? all : all.map(b => ({ ...b, samples: 0, avgMs: null }));
  return { ...base, buckets, loadBuckets, summary: summarize(buckets, grain, loadBuckets, loadGrain), totals: totals(base.series) };
}

// ── Fetch ────────────────────────────────────────────────────────────────────

function validReq(req) {
  const propertyId = String(req?.propertyId ?? '').trim();
  const startMs = Number(req?.startMs), endMs = Number(req?.endMs);
  if (!/^\d{1,20}$/.test(propertyId)) throw new Error('GA4 Property ID must be the numeric ID from GA Admin → Property details.');
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) throw new Error('Invalid time window.');
  if (endMs - startMs > MAX_SPAN_MS) throw new Error('Window too long for Google Analytics (max 400 days).');
  return { propertyId, startMs, endMs, ...validFilter(req), pageLoadMetric: clip(metricParam(req?.pageLoadMetric), 100) };
}

/** The app's dimension filter; both parts or neither. The name is a GA API name (hostName, customEvent:SITE_SECTION). */
function validFilter(req) {
  const filterDimension = String(req?.filterDimension ?? '').trim();
  const filterValue = clip(String(req?.filterValue ?? '').trim(), 253);
  if (!filterDimension || !filterValue) return { filterDimension: '', filterValue: '' };
  // GA appends [event_name] when a parameter is registered per event, e.g. customEvent:Author[page_view].
  if (!/^[A-Za-z][\w:]{0,99}(\[\w{1,40}\])?$/.test(filterDimension)) throw new Error('Dimension name must be a GA API name such as hostName, customEvent:SITE_SECTION or customEvent:Author[page_view].');
  return { filterDimension, filterValue };
}

function createClient({ fetchFn = (...a) => fetch(...a), now = Date.now } = {}) {
  const getToken = createTokenSource({ fetchFn, now });
  const timeZones = new Map(); // propertyId → IANA zone; a property's zone rarely changes
  const cache = new Map();     // request key → { at, base }

  async function post(sa, propertyId, method, body) {
    const token = await getToken(sa);
    const ctx = { clientEmail: sa.clientEmail, propertyId, projectId: sa.projectId };
    return gaFetch(fetchFn, `${DATA_API}/properties/${propertyId}:${method}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, ctx);
  }

  /**
   * One-day report + metadata: proves access, learns the timezone, lists the custom metrics and
   * dimensions. With a filter, yesterday's views are the app's share, which proves the filter matches.
   */
  async function test({ serviceAccountJson, propertyId, ...rest }) {
    const sa = parseServiceAccount(serviceAccountJson);
    const id = String(propertyId ?? '').trim();
    if (!/^\d{1,20}$/.test(id)) throw new Error('GA4 Property ID must be the numeric ID from GA Admin → Property details.');
    const { filterDimension, filterValue } = validFilter(rest);
    const filter = dimFilter(filterDimension, filterValue);
    const token = await getToken(sa);
    const meta = await gaFetch(fetchFn, `${DATA_API}/properties/${id}/metadata`, { headers: { Authorization: `Bearer ${token}` } },
      { clientEmail: sa.clientEmail, propertyId: id, projectId: sa.projectId });
    const customMetrics = (meta?.metrics ?? [])
      .filter(m => typeof m?.apiName === 'string' && m.apiName.startsWith('customEvent:'))
      .map(m => ({ apiName: m.apiName, displayName: clip(m.uiName || m.apiName, 120), type: String(m.type ?? '') }));
    const customDimensions = (meta?.dimensions ?? [])
      .filter(d => typeof d?.apiName === 'string' && /^custom(Event|User):/.test(d.apiName))
      .map(d => ({ apiName: d.apiName, displayName: clip(d.uiName || d.apiName, 120) }));
    // Checked against metadata first: GA's own error only guesses one name, this shows what the property has.
    if (filter && !(meta?.dimensions ?? []).some(d => d?.apiName === filterDimension)) {
      const base = n => n.replace(/^custom\w+:/, '').replace(/\[\w+\]$/, '').toLowerCase();
      const close = customDimensions.filter(d => base(d.apiName) === base(filterDimension)).map(d => d.apiName);
      const names = customDimensions.map(d => d.apiName).join(', ') || 'none';
      const hint = close.length
        ? ` Did you mean ${close.join(' or ')}?`
        : ' A custom dimension appears once it is registered on this property (GA Admin → Custom definitions); new ones can take up to a day to reach the API.';
      throw new Error(clip(`Property ${id} has no dimension ${filterDimension}.${hint} Its custom dimensions: ${names}`, 900));
    }
    const report = await post(sa, id, 'runReport', {
      dateRanges: [{ startDate: 'yesterday', endDate: 'yesterday' }],
      metrics: [{ name: 'screenPageViews' }],
      ...(filter ? { dimensionFilter: filter } : {}),
      returnPropertyQuota: true,
    });
    logQuota(report, id);
    const timeZone = report?.metadata?.timeZone || '';
    if (timeZone) timeZones.set(id, timeZone);
    const q = report?.propertyQuota;
    const quota = q ? { dayRemaining: finite(q.tokensPerDay?.remaining), hourRemaining: finite(q.tokensPerHour?.remaining) } : null;
    return { clientEmail: sa.clientEmail, timeZone, viewsYesterday: rowNum(report?.rows?.[0], 0), filtered: !!filter, customMetrics, customDimensions, quota };
  }

  async function report(req) {
    const sa = parseServiceAccount(req?.serviceAccountJson);
    const r = validReq(req);
    const key = [r.propertyId, r.filterDimension, r.filterValue.toLowerCase(), r.pageLoadMetric, r.startMs, r.endMs].join('|');
    const hit = cache.get(key);
    if (hit && now() - hit.at < REPORT_CACHE_MS) return withBuckets(hit.base, req?.bucketMinutes);

    const hasLoad = !!r.pageLoadMetric;
    const seriesReq = seriesRequest(r, now());
    const loadReq = loadRequest(seriesReq, r.pageLoadMetric);
    let seriesRep, pagesRep, loadRep;
    const knownTz = timeZones.get(r.propertyId);
    if (knownTz) {
      const res = await post(sa, r.propertyId, 'batchRunReports', { requests: [seriesReq, pagesRequest(r, knownTz), ...(loadReq ? [loadReq] : [])] });
      [seriesRep, pagesRep, loadRep] = res?.reports ?? [];
    } else {
      // Page rows need exact local dates, so learn the zone from the series first.
      seriesRep = await post(sa, r.propertyId, 'runReport', seriesReq);
    }
    const timeZone = seriesRep?.metadata?.timeZone || knownTz;
    if (!timeZone) throw new Error('Google Analytics did not return the property timezone.');
    timeZones.set(r.propertyId, timeZone);
    if (!pagesRep) {
      [pagesRep, loadRep] = await Promise.all([
        post(sa, r.propertyId, 'runReport', pagesRequest(r, timeZone)),
        loadReq ? post(sa, r.propertyId, 'runReport', loadReq) : null,
      ]);
    }
    logQuota(seriesRep, r.propertyId);
    logQuota(pagesRep, r.propertyId);
    if (loadRep) logQuota(loadRep, r.propertyId);

    const unit = !hasLoad ? { scale: 1, guessed: false } : loadReq ? unitScale(loadRep, 0) : unitScale(seriesRep, 1);
    const { series: rawSeries, dataGrainMinutes } = parseSeries(seriesRep, r, timeZone, hasLoad && !loadReq, seriesReq.dimensions[0].name);
    if (loadReq) addHourlyLoad(rawSeries, loadRep, timeZone);
    // A custom metric registered as "Standard" has no unit: page loads under 100 are seconds.
    let scale = unit.scale;
    if (scale == null) {
      const samples = rawSeries.reduce((n, p) => n + p.loadCount, 0);
      scale = samples && rawSeries.reduce((n, p) => n + p.loadSum, 0) / samples < 100 ? 1000 : 1;
    }
    const series = rawSeries.map(p => ({ ...p, loadSum: Math.round(p.loadSum * scale) }));
    const pagesDates = pagesRequest(r, timeZone).dateRanges[0];
    const nowMs = now();
    const base = {
      propertyId: r.propertyId,
      filterDimension: r.filterDimension || undefined,
      filterValue: r.filterValue || undefined,
      metric: r.pageLoadMetric ? `customEvent:${r.pageLoadMetric}` : undefined,
      timeZone,
      startMs: r.startMs,
      endMs: r.endMs,
      dataGrainMinutes,
      loadGrainMinutes: loadReq ? 60 : dataGrainMinutes,
      hasLoad,
      unitNote: hasLoad && unit.guessed ? `The metric has no unit in GA; read as ${scale === 1000 ? 'seconds' : 'milliseconds'} from its size.` : undefined,
      series,
      pages: pickPages(parsePages(pagesRep, hasLoad, scale), hasLoad),
      pagesDates: { start: pagesDates.startDate, end: pagesDates.endDate },
      thresholded: !!(seriesRep?.metadata?.subjectToThresholding || pagesRep?.metadata?.subjectToThresholding),
      otherRow: !!(pagesRep?.metadata?.dataLossFromOtherRow),
      lagFromMs: r.endMs > nowMs - LAG_MS ? Math.max(r.startMs, nowMs - LAG_MS) : null,
    };
    cache.set(key, { at: nowMs, base });
    return withBuckets(base, req?.bucketMinutes);
  }

  return { test, report };
}

// ── Report re-check (renderer → main) and markdown ───────────────────────────

const MAX_SERIES = 10000;

/**
 * A report the renderer sends back for the investigation or RCA, re-checked: numbers finite,
 * sizes capped, text clipped; buckets and summary recomputed here rather than trusted.
 * undefined when none was sent, so the report never claims GA was checked when it was not. Pure.
 */
function cleanGaReport(r) {
  if (!r || typeof r !== 'object' || !Array.isArray(r.series)) return undefined;
  const startMs = finite(r.startMs), endMs = finite(r.endMs);
  const timeZone = typeof r.timeZone === 'string' && r.timeZone ? clip(r.timeZone, 64) : null;
  if (startMs == null || endMs == null || endMs <= startMs || !timeZone) return undefined;
  try { tzOffsetMs(startMs, timeZone); } catch { return undefined; }
  const dataGrainMinutes = r.dataGrainMinutes === 60 ? 60 : 1;
  const loadGrainMinutes = r.loadGrainMinutes === 60 ? 60 : dataGrainMinutes;
  const series = r.series.slice(0, MAX_SERIES).map(p => ({
    atMs: finite(p?.atMs), views: Math.max(0, finite(p?.views) ?? 0), loadSum: Math.max(0, finite(p?.loadSum) ?? 0), loadCount: Math.max(0, finite(p?.loadCount) ?? 0),
  })).filter(p => p.atMs != null);
  const pages = (Array.isArray(r.pages) ? r.pages : []).slice(0, MAX_PAGES).map(p => ({
    path: clip(p?.path, 200) || '(not set)', views: Math.max(0, finite(p?.views) ?? 0), samples: Math.max(0, finite(p?.samples) ?? 0), avgMs: finite(p?.avgMs),
  }));
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  const base = {
    propertyId: clip(r.propertyId, 20),
    filterDimension: r.filterDimension ? clip(r.filterDimension, 100) : undefined,
    filterValue: r.filterValue ? clip(r.filterValue, 253) : undefined,
    metric: r.metric ? clip(r.metric, 120) : undefined,
    timeZone, startMs, endMs, dataGrainMinutes, loadGrainMinutes,
    hasLoad: !!r.hasLoad,
    unitNote: r.unitNote ? clip(r.unitNote, 200) : undefined,
    series, pages,
    pagesDates: { start: dateRe.test(r.pagesDates?.start) ? r.pagesDates.start : '', end: dateRe.test(r.pagesDates?.end) ? r.pagesDates.end : '' },
    thresholded: !!r.thresholded,
    otherRow: !!r.otherRow,
    lagFromMs: finite(r.lagFromMs),
  };
  return withBuckets(base, undefined);
}

const fmtMs = (v) => (v == null ? '—' : `${Math.round(v).toLocaleString('en-US')} ms`);
const fmtN = (v) => (v == null ? '—' : Math.round(v).toLocaleString('en-US'));

/**
 * "## Google Analytics (real users)" for the incident / investigation report.
 * `sgt(ms)` and `mdTable(headers, rows)` come from incident-report so the section reads
 * like its neighbours. `report` is a cleanGaReport / withBuckets result.
 */
function gaMarkdown(report, { sgt, mdTable }) {
  const { summary: s, buckets, loadBuckets } = report;
  const label = (m) => (m >= 60 ? `${m / 60}-hour` : `${m}-minute`);
  const split = report.hasLoad && s.loadGrainMinutes > s.grainMinutes;
  let md = '## Google Analytics (real users)\n\n';
  md += `_GA4 property ${report.propertyId}${report.filterDimension ? ` · only ${report.filterDimension} = ${report.filterValue}` : ''} ·${label(s.grainMinutes)} buckets${split ? ` (page load in ${label(s.loadGrainMinutes)} buckets: GA gives no per-minute sample count)` : ''} · times SGT (property timezone ${report.timeZone})`;
  md += report.hasLoad ? ` · page load = Σ \`${report.metric}\` ÷ its event count, in ms._\n\n` : ' · no page-load metric set for this app, so views only._\n\n';
  if (report.lagFromMs != null) md += `> GA data after ${sgt(report.lagFromMs)} may still be incomplete (GA processes intraday data 2–6 h behind). A drop after that time is not evidence of lost traffic.\n\n`;
  if (report.thresholded) md += '> GA applied thresholding: some low-count rows may be withheld.\n\n';
  if (report.unitNote) md += `> ${report.unitNote}\n\n`;

  if (report.hasLoad) {
    if (s.peak) {
      const ratio = s.peak.ratio != null ? `×${s.peak.ratio} the median, ` : '';
      md += `**Page load:** median ${fmtMs(s.medianMs)} per bucket; peak ${fmtMs(s.peak.avgMs)} at ${sgt(s.peak.atMs)} (${ratio}${fmtN(s.peak.samples)} samples); ${s.poorCount} bucket(s) at or above ${fmtMs(POOR_MS)}.\n`;
    } else {
      md += `**Page load:** no bucket has ${MIN_SAMPLES}+ page-load samples, so no peak is claimed.\n`;
    }
  }
  const v = s.views;
  md += `**Page views:** ${fmtN(v.total)} in the window; median ${fmtN(v.median)} per bucket`;
  if (v.peak) md += `; highest ${fmtN(v.peak.views)} at ${sgt(v.peak.atMs)}`;
  if (v.low) md += `; lowest ${fmtN(v.low.views)} at ${sgt(v.low.atMs)}`;
  md += '.\n\n';

  const loadCells = (b) => [b.samples >= MIN_SAMPLES ? fmtMs(b.avgMs) : (b.avgMs == null ? '—' : `${fmtMs(b.avgMs)} (few samples)`), fmtN(b.samples)];
  const together = report.hasLoad && !split;
  md += mdTable(together ? ['Time (SGT)', 'Page views', 'Avg page load', 'Samples'] : ['Time (SGT)', 'Page views'],
    buckets.map(b => (together ? [sgt(b.atMs), fmtN(b.views), ...loadCells(b)] : [sgt(b.atMs), fmtN(b.views)])));
  md += '\n';
  if (split) {
    md += `### Page load (${label(s.loadGrainMinutes)} buckets)\n\n`;
    md += mdTable(['Time (SGT)', 'Avg page load', 'Samples'], loadBuckets.map(b => [sgt(b.atMs), ...loadCells(b)]));
    md += '\n';
  }

  if (report.pages.length) {
    const span = report.pagesDates.start === report.pagesDates.end ? report.pagesDates.start : `${report.pagesDates.start} to ${report.pagesDates.end}`;
    md += `### ${report.hasLoad ? 'Slowest pages' : 'Busiest pages'} (whole day${report.pagesDates.start === report.pagesDates.end ? '' : 's'} ${span}, property time)\n\n`;
    if (report.otherRow) md += '> Some pages were grouped into "(other)" by GA.\n\n';
    md += mdTable(report.hasLoad ? ['Page', 'Views', 'Avg page load', 'Samples'] : ['Page', 'Views'],
      report.pages.map(p => (report.hasLoad ? [p.path, fmtN(p.views), fmtMs(p.avgMs), fmtN(p.samples)] : [p.path, fmtN(p.views)])));
    md += '\n';
  }
  return md;
}

// ── IPC ──────────────────────────────────────────────────────────────────────

const handler = () => {
  const { ipcMain } = require('electron');
  const client = createClient();
  const errMessage = (err) => (err instanceof Error ? err.message : String(err));

  ipcMain.handle('google-analytics:test', async (_event, opts) => {
    try {
      return { ok: true, ...(await client.test(opts)) };
    } catch (err) {
      return { ok: false, error: errMessage(err) };
    }
  });

  ipcMain.handle('google-analytics:report', async (_event, opts) => {
    try {
      return { ok: true, report: await client.report(opts) };
    } catch (err) {
      return { ok: false, error: errMessage(err) };
    }
  });
};

module.exports = handler;
Object.assign(handler, {
  parseServiceAccount, signJwt, createTokenSource, tzOffsetMs, gaTimeToMs, localDate, metricParam,
  seriesRequest, loadRequest, addHourlyLoad, pagesRequest, mapGaError, parseSeries, autoGrainMinutes, bucketize, summarize,
  withBuckets, createClient, cleanGaReport, gaMarkdown, MIN_SAMPLES, POOR_MS,
});
