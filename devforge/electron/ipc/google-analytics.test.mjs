import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';
import crypto from 'crypto';

const require = createRequire(import.meta.url);
const ga = require('./google-analytics.cjs');

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });
const KEY_JSON = JSON.stringify({ type: 'service_account', project_id: 'proj-1', client_email: 'ga-reader@proj-1.iam.gserviceaccount.com', private_key: PEM });
const SA = ga.parseServiceAccount(KEY_JSON);

const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const decode = (part) => JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString());

const SGT = 'Asia/Singapore';
const at = (iso) => Date.parse(iso);

describe('parseServiceAccount', () => {
  it('reads a service account key', () => {
    expect(SA).toEqual({ clientEmail: 'ga-reader@proj-1.iam.gserviceaccount.com', privateKey: PEM, projectId: 'proj-1' });
  });

  it.each([
    ['not json', '{oops'],
    ['wrong type', JSON.stringify({ type: 'authorized_user', client_email: 'a', private_key: PEM })],
    ['no key', JSON.stringify({ type: 'service_account', client_email: 'a' })],
  ])('rejects %s without echoing the input', (_name, input) => {
    expect(() => ga.parseServiceAccount(input)).toThrow(/Not a Google service account key/);
    try { ga.parseServiceAccount(input); } catch (e) { expect(e.message).not.toContain('PRIVATE KEY'); }
  });
});

describe('signJwt', () => {
  it('signs a read-only Analytics assertion the public key verifies', () => {
    const jwt = ga.signJwt(SA, 1_700_000_000);
    const [h, c, s] = jwt.split('.');
    expect(decode(h)).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(decode(c)).toEqual({
      iss: SA.clientEmail, scope: 'https://www.googleapis.com/auth/analytics.readonly',
      aud: 'https://oauth2.googleapis.com/token', iat: 1_700_000_000, exp: 1_700_003_600,
    });
    const sig = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    expect(crypto.createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, sig)).toBe(true);
  });

  it('reports an unreadable key without leaking it', () => {
    expect(() => ga.signJwt({ ...SA, privateKey: '-----BEGIN PRIVATE KEY-----\nnope\n-----END PRIVATE KEY-----' }, 1))
      .toThrow('The service account private key could not be read. Paste the JSON key again.');
  });
});

describe('createTokenSource', () => {
  it('reuses a token until 5 minutes before expiry, then refreshes', async () => {
    let t = 1_000_000;
    const fetchFn = vi.fn(async () => json({ access_token: `tok-${fetchFn.mock.calls.length}`, expires_in: 3600 }));
    const getToken = ga.createTokenSource({ fetchFn, now: () => t });
    expect(await getToken(SA)).toBe('tok-1');
    t += 50 * 60 * 1000;
    expect(await getToken(SA)).toBe('tok-1');
    t += 6 * 60 * 1000;
    expect(await getToken(SA)).toBe('tok-2');
    expect(fetchFn).toHaveBeenCalledTimes(2);
    const body = new URLSearchParams(fetchFn.mock.calls[0][1].body);
    expect(body.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
  });

  it('does not keep a failure, and explains it', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(json({ error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }, 400))
      .mockResolvedValueOnce(json({ access_token: 'ok', expires_in: 3600 }));
    const getToken = ga.createTokenSource({ fetchFn });
    await expect(getToken(SA)).rejects.toThrow('Google rejected the service account key (Invalid JWT Signature.)');
    expect(await getToken(SA)).toBe('ok');
  });
});

describe('time', () => {
  it('converts GA property-local times to epoch ms', () => {
    expect(ga.gaTimeToMs('202611121405', SGT)).toBe(at('2026-11-12T06:05:00Z'));
    expect(ga.gaTimeToMs('2026111214', SGT)).toBe(at('2026-11-12T06:00:00Z'));
    // New York: EST in January, EDT after the 8 March 2026 change.
    expect(ga.gaTimeToMs('202601151200', 'America/New_York')).toBe(at('2026-01-15T17:00:00Z'));
    expect(ga.gaTimeToMs('202603091200', 'America/New_York')).toBe(at('2026-03-09T16:00:00Z'));
    expect(ga.gaTimeToMs('garbage', SGT)).toBeNaN();
  });

  it('gives the property-local date', () => {
    expect(ga.localDate(at('2026-11-11T16:30:00Z'), SGT)).toBe('2026-11-12');
    expect(ga.localDate(at('2026-11-11T15:59:00Z'), SGT)).toBe('2026-11-11');
  });
});

describe('requests', () => {
  const base = { startMs: at('2026-11-10T00:00:00Z'), endMs: at('2026-11-10T06:00:00Z'), hostName: '', pageLoadMetric: 'page_load_time' };

  it('asks for minute views, and the load sum and count hourly over the same dates', () => {
    const req = ga.seriesRequest(base, at('2026-11-12T00:00:00Z'));
    expect(req.dimensions).toEqual([{ name: 'dateHourMinute' }]);
    expect(req.metrics.map(m => m.name)).toEqual(['screenPageViews']);
    expect(req.dateRanges).toEqual([{ startDate: '2026-11-09', endDate: '2026-11-11' }]);
    expect(req.dimensionFilter).toBeUndefined();
    expect(req.returnPropertyQuota).toBe(true);
    const load = ga.loadRequest(req, base.pageLoadMetric);
    expect(load.dimensions).toEqual([{ name: 'dateHour' }]);
    expect(load.metrics.map(m => m.name)).toEqual(['customEvent:page_load_time', 'countCustomEvent:page_load_time']);
    expect(load.dateRanges).toEqual(req.dateRanges);
  });

  it('switches to hourly rows past 3 days, caps the end at today, and filters by the app\'s dimension', () => {
    const req = ga.seriesRequest({ ...base, endMs: base.startMs + 4 * 86_400_000, filterDimension: 'customEvent:SITE_SECTION', filterValue: 'MIMS_EDUCATION', pageLoadMetric: '' }, base.startMs + 4.5 * 86_400_000);
    expect(req.dimensions).toEqual([{ name: 'dateHour' }]);
    expect(req.metrics).toEqual([{ name: 'screenPageViews' }]);
    expect(req.dateRanges[0].endDate).toBe('today');
    expect(req.dimensionFilter.filter).toEqual({ fieldName: 'customEvent:SITE_SECTION', stringFilter: { matchType: 'EXACT', value: 'MIMS_EDUCATION', caseSensitive: false } });
  });

  it('asks for pages over exactly the local dates the window touches', () => {
    // 00:30–01:30 SGT on 12 Nov is still 11 Nov in UTC.
    const w = { ...base, startMs: at('2026-11-11T16:30:00Z'), endMs: at('2026-11-11T17:30:00Z') };
    expect(ga.pagesRequest(w, SGT).dateRanges).toEqual([{ startDate: '2026-11-12', endDate: '2026-11-12' }]);
    // A window ending exactly at local midnight does not touch the next day.
    const w2 = { ...base, startMs: at('2026-11-11T10:00:00Z'), endMs: at('2026-11-11T16:00:00Z') };
    expect(ga.pagesRequest(w2, SGT).dateRanges).toEqual([{ startDate: '2026-11-11', endDate: '2026-11-11' }]);
  });

  it('accepts the metric with or without its customEvent: prefix', () => {
    expect(ga.metricParam('customEvent:page_load_time')).toBe('page_load_time');
    expect(ga.metricParam(' page_load_time ')).toBe('page_load_time');
    expect(ga.metricParam(undefined)).toBe('');
  });
});

describe('mapGaError', () => {
  const ctx = { clientEmail: SA.clientEmail, propertyId: '123', projectId: 'proj-1' };
  it('tells a disabled API apart from missing property access', () => {
    const disabled = { error: { code: 403, message: 'Google Analytics Data API has not been used in project 99', details: [{ reason: 'SERVICE_DISABLED', metadata: { consumer: 'projects/99' } }] } };
    expect(ga.mapGaError(403, disabled, ctx)).toMatch(/not enabled in Google Cloud project proj-1/);
    expect(ga.mapGaError(403, { error: { message: 'User does not have sufficient permissions' } }, ctx))
      .toBe(`Service account ${SA.clientEmail} has no access to GA4 property 123. In GA, open Admin → Property access management and add it as Viewer.`);
  });

  it('maps the other statuses', () => {
    expect(ga.mapGaError(400, { error: { message: 'Field customEvent:x is not valid' } }, ctx)).toMatch(/pick it again from Test connection/);
    const generic = { error: { message: 'The request contains an invalid argument.', details: [{ fieldViolations: [{ field: 'metrics[2]', description: 'bad name' }] }] } };
    expect(ga.mapGaError(400, generic, ctx)).toMatch(/invalid argument\. \(metrics\[2\]: bad name\)\. If it names/);
    expect(ga.mapGaError(429, {}, ctx)).toMatch(/quota for property 123/);
    expect(ga.mapGaError(500, { error: { message: 'boom' } }, ctx)).toBe('Google Analytics error 500: boom');
  });
});

describe('parseSeries', () => {
  const report = (dim, rows) => ({
    dimensionHeaders: [{ name: dim }],
    rows: rows.map(([d, ...m]) => ({ dimensionValues: [{ value: d }], metricValues: m.map(v => ({ value: String(v) })) })),
  });

  it('zero-fills missing minutes and cuts rows to the window', () => {
    const win = { startMs: at('2026-11-12T06:00:00Z'), endMs: at('2026-11-12T06:04:00Z') };
    const { series, dataGrainMinutes } = ga.parseSeries(report('dateHourMinute', [
      ['202611121359', 99, 0, 0],   // before the window
      ['202611121400', 10, 20, 10],
      ['202611121402', 5, 8, 4],
      ['202611121404', 7, 1, 1],    // at the window end: excluded
    ]), win, SGT, true, 'dateHourMinute');
    expect(dataGrainMinutes).toBe(1);
    expect(series).toEqual([
      { atMs: at('2026-11-12T06:00:00Z'), views: 10, loadSum: 20, loadCount: 10 },
      { atMs: at('2026-11-12T06:01:00Z'), views: 0, loadSum: 0, loadCount: 0 },
      { atMs: at('2026-11-12T06:02:00Z'), views: 5, loadSum: 8, loadCount: 4 },
      { atMs: at('2026-11-12T06:03:00Z'), views: 0, loadSum: 0, loadCount: 0 },
    ]);
  });

  it('aligns hourly rows to the property\'s local hours', () => {
    // India is UTC+5:30, so its hours start at :30 UTC.
    const win = { startMs: at('2026-11-12T00:00:00Z'), endMs: at('2026-11-12T02:00:00Z') };
    const { series } = ga.parseSeries(report('dateHour', [['2026111206', 3]]), win, 'Asia/Kolkata', false, 'dateHour');
    expect(series.map(p => new Date(p.atMs).toISOString())).toEqual(['2026-11-11T23:30:00.000Z', '2026-11-12T00:30:00.000Z', '2026-11-12T01:30:00.000Z']);
    expect(series[1].views).toBe(3);
  });

  it('takes the grain from the request when an empty response has no headers', () => {
    const win = { startMs: at('2026-10-31T16:00:00Z'), endMs: at('2026-11-30T16:00:00Z') };
    const { series, dataGrainMinutes } = ga.parseSeries({}, win, SGT, true, 'dateHour');
    expect(dataGrainMinutes).toBe(60);
    expect(series).toHaveLength(30 * 24);
    expect(series.every(p => p.views === 0)).toBe(true);
  });
});

describe('bucketize and summarize', () => {
  const t0 = at('2026-11-12T06:00:00Z');
  const minute = (i, views, loadSum, loadCount) => ({ atMs: t0 + i * 60_000, views, loadSum, loadCount });

  it('averages page load as Σ sum ÷ Σ count, not an average of averages', () => {
    const [b] = ga.bucketize([minute(0, 1, 1000, 1), minute(1, 9, 9 * 3000, 9)], 5, SGT);
    expect(b).toEqual({ atMs: t0, views: 10, samples: 10, avgMs: 2800 });
  });

  it('never claims a peak from a bucket with fewer than 10 samples', () => {
    const buckets = [
      { atMs: t0, views: 100, samples: 50, avgMs: 1000 },
      { atMs: t0 + 300_000, views: 120, samples: 60, avgMs: 1200 },
      { atMs: t0 + 600_000, views: 2, samples: 1, avgMs: 30_000 },   // one slow view
      { atMs: t0 + 900_000, views: 110, samples: 40, avgMs: 5000 },
    ];
    const s = ga.summarize(buckets, 5);
    expect(s.medianMs).toBe(1200);
    expect(s.peak).toEqual({ atMs: t0 + 900_000, avgMs: 5000, samples: 40, ratio: 4.2 });
    expect(s.poorCount).toBe(1);
    expect(s.views).toEqual({ total: 332, median: 105, peak: { atMs: t0 + 300_000, views: 120 }, low: { atMs: t0 + 600_000, views: 2 } });
  });

  it('keeps zero-view buckets in the views median so a drop shows', () => {
    const s = ga.summarize([0, 0, 0, 100].map((v, i) => ({ atMs: t0 + i, views: v, samples: 0, avgMs: null })), 1);
    expect(s.views.median).toBe(0);
    expect(s.peak).toBeNull();
  });

  it('picks the smallest grain that keeps ≤ 150 rows', () => {
    expect(ga.autoGrainMinutes(2 * 3600_000, 1)).toBe(1);
    expect(ga.autoGrainMinutes(6 * 3600_000, 1)).toBe(5);
    expect(ga.autoGrainMinutes(24 * 3600_000, 1)).toBe(15);
    expect(ga.autoGrainMinutes(3 * 86_400_000, 1)).toBe(60);
    expect(ga.autoGrainMinutes(30 * 86_400_000, 60)).toBe(360);
  });
});

describe('createClient', () => {
  const START = at('2026-11-10T06:00:00Z'), END = at('2026-11-10T06:10:00Z');
  // Minute rows carry views only; page load comes hourly (GA rejects the count per minute).
  const seriesReport = {
    dimensionHeaders: [{ name: 'dateHourMinute' }],
    metricHeaders: [{ name: 'screenPageViews', type: 'TYPE_INTEGER' }],
    rows: Array.from({ length: 10 }, (_, i) => ({ dimensionValues: [{ value: `2026111014${String(i).padStart(2, '0')}` }], metricValues: [{ value: '20' }] })),
    metadata: { timeZone: SGT },
  };
  const loadReport = {
    dimensionHeaders: [{ name: 'dateHour' }],
    metricHeaders: [{ name: 'customEvent:page_load_time', type: 'TYPE_SECONDS' }, { name: 'countCustomEvent:page_load_time', type: 'TYPE_INTEGER' }],
    rows: [
      { dimensionValues: [{ value: '2026111013' }], metricValues: [{ value: '9999' }, { value: '1' }] },   // before the window: dropped
      { dimensionValues: [{ value: '2026111014' }], metricValues: [{ value: '390' }, { value: '200' }] },  // seconds
    ],
    metadata: { timeZone: SGT },
  };
  const pick = (body) => (body.dimensions?.[0]?.name === 'pagePath' ? pagesReport : body.dimensions?.[0]?.name === 'dateHour' ? loadReport : seriesReport);
  const pagesReport = {
    rows: [
      { dimensionValues: [{ value: '/drug/abc' }], metricValues: [{ value: '150' }, { value: '300' }, { value: '100' }] },
      { dimensionValues: [{ value: '/rare' }], metricValues: [{ value: '5' }, { value: '50' }, { value: '5' }] },
      { dimensionValues: [{ value: '/home' }], metricValues: [{ value: '45' }, { value: '45' }, { value: '45' }] },
    ],
    metadata: { timeZone: SGT, subjectToThresholding: true },
  };

  function fakeFetch() {
    return vi.fn(async (url, init) => {
      if (url.includes('oauth2')) return json({ access_token: 'tok', expires_in: 3600 });
      const body = init?.body ? JSON.parse(init.body) : null;
      if (url.endsWith(':batchRunReports')) return json({ reports: body.requests.map(pick) });
      if (url.endsWith(':runReport')) {
        if (body.dimensions?.length) return json(pick(body));
        return json({ rows: [{ metricValues: [{ value: '1234' }] }], metadata: { timeZone: SGT }, propertyQuota: { tokensPerDay: { consumed: 3, remaining: 199_000 }, tokensPerHour: { consumed: 3, remaining: 39_900 } } });
      }
      if (url.endsWith('/metadata')) {
        return json({ metrics: [
          { apiName: 'screenPageViews', uiName: 'Views' },
          { apiName: 'customEvent:page_load_time', uiName: 'Page load time', type: 'TYPE_SECONDS', customDefinition: true },
        ], dimensions: [{ apiName: 'hostName', uiName: 'Hostname' }, { apiName: 'customEvent:SITE_SECTION', uiName: 'Site section' }, { apiName: 'customEvent:Author[page_view]', uiName: 'Author' }, { apiName: 'customUser:tier', uiName: 'Tier' }] });
      }
      return json({}, 404);
    });
  }

  const req = { serviceAccountJson: KEY_JSON, propertyId: '123', pageLoadMetric: 'customEvent:page_load_time', startMs: START, endMs: END };

  it('builds a report in ms, learns the timezone, then batches and caches', async () => {
    const fetchFn = fakeFetch();
    const client = ga.createClient({ fetchFn, now: () => at('2026-11-12T00:00:00Z') });
    const r = await client.report(req);
    expect(r.timeZone).toBe(SGT);
    expect(r.series).toHaveLength(10);
    expect(r.series[0]).toEqual({ atMs: START, views: 20, loadSum: 390_000, loadCount: 200 });
    expect(r.series[1]).toEqual({ atMs: START + 60_000, views: 20, loadSum: 0, loadCount: 0 });
    expect(r.totals).toEqual({ views: 200, samples: 200, avgMs: 1950 });
    expect(r.summary).toMatchObject({ grainMinutes: 1, loadGrainMinutes: 60, poorCount: 0 });
    expect(r.summary.peak).toMatchObject({ atMs: START, avgMs: 1950, samples: 200 });
    // Minute buckets carry views only; page load sits in hourly buckets.
    expect(r.buckets.every(b => b.avgMs == null)).toBe(true);
    expect(r.loadBuckets).toEqual([{ atMs: START, views: 200, samples: 200, avgMs: 1950 }]);
    // Slowest pages with ≥ 10 samples; '/rare' has 5.
    expect(r.pages).toEqual([
      { path: '/drug/abc', views: 150, samples: 100, avgMs: 3000 },
      { path: '/home', views: 45, samples: 45, avgMs: 1000 },
    ]);
    expect(r.pagesDates).toEqual({ start: '2026-11-10', end: '2026-11-10' });
    expect(r.thresholded).toBe(true);
    expect(r.lagFromMs).toBeNull();
    // Series first (timezone unknown), then pages and hourly load: three runReport calls.
    const bodies = fetchFn.mock.calls.filter(([u]) => u.endsWith(':runReport')).map(([, i]) => JSON.parse(i.body));
    expect(bodies.map(b => b.dimensions[0].name)).toEqual(['dateHourMinute', 'pagePath', 'dateHour']);
    expect(bodies[0].metrics).toEqual([{ name: 'screenPageViews' }]);
    expect(bodies[2].metrics).toEqual([{ name: 'customEvent:page_load_time' }, { name: 'countCustomEvent:page_load_time' }]);

    await client.report(req);   // cached: no new calls
    expect(fetchFn.mock.calls.filter(([u]) => !u.includes('oauth2'))).toHaveLength(3);

    await client.report({ ...req, startMs: START - 60_000 });   // new window, known zone: one batch call with all three
    const batches = fetchFn.mock.calls.filter(([u]) => u.endsWith(':batchRunReports'));
    expect(batches).toHaveLength(1);
    expect(JSON.parse(batches[0][1].body).requests).toHaveLength(3);
  });

  it('keeps page load in the series request for hourly windows, and asks no load without a metric', () => {
    const long = { ...req, endMs: START + 4 * 86_400_000 };
    const hourly = ga.seriesRequest(long, END);
    expect(hourly.metrics).toHaveLength(3);
    expect(ga.loadRequest(hourly, req.pageLoadMetric)).toBeNull();
    expect(ga.loadRequest(ga.seriesRequest(req, END), '')).toBeNull();
  });

  it('serves any display grain from one fetch', async () => {
    const client = ga.createClient({ fetchFn: fakeFetch(), now: () => at('2026-11-12T00:00:00Z') });
    const r = await client.report({ ...req, bucketMinutes: 5 });
    expect(r.buckets.map(b => b.views)).toEqual([100, 100]);
    expect(r.summary.grainMinutes).toBe(5);
    const hourly = await client.report({ ...req, bucketMinutes: 60 });
    expect(hourly.buckets).toEqual(hourly.loadBuckets);
    expect(hourly.buckets[0].avgMs).toBe(1950);
  });

  it('flags a window that ends inside GA\'s processing lag', async () => {
    const client = ga.createClient({ fetchFn: fakeFetch(), now: () => END + 3600_000 });
    const r = await client.report(req);
    expect(r.lagFromMs).toBe(START);
  });

  it('test() counts only the app\'s rows when a filter is set, and rejects a malformed dimension name', async () => {
    const fetchFn = fakeFetch();
    const r = await ga.createClient({ fetchFn }).test({ serviceAccountJson: KEY_JSON, propertyId: '123', filterDimension: 'customEvent:SITE_SECTION', filterValue: 'MIMS_EDUCATION' });
    expect(r.filtered).toBe(true);
    const body = JSON.parse(fetchFn.mock.calls.find(([u]) => u.endsWith(':runReport'))[1].body);
    expect(body.dimensionFilter.filter.fieldName).toBe('customEvent:SITE_SECTION');
    await expect(ga.createClient({ fetchFn }).test({ serviceAccountJson: KEY_JSON, propertyId: '123', filterDimension: 'SITE SECTION', filterValue: 'x' }))
      .rejects.toThrow(/GA API name/);
  });

  it('test() names the property\'s custom dimensions when the app\'s dimension is not one of them', async () => {
    const fetchFn = fakeFetch();
    await expect(ga.createClient({ fetchFn }).test({ serviceAccountJson: KEY_JSON, propertyId: '123', filterDimension: 'customEvent:SiteSections', filterValue: 'MEDU' }))
      .rejects.toThrow(/^Property 123 has no dimension customEvent:SiteSections\. A custom dimension appears .* Its custom dimensions: customEvent:SITE_SECTION, customEvent:Author\[page_view\], customUser:tier$/);
    expect(fetchFn.mock.calls.some(([u]) => u.endsWith(':runReport'))).toBe(false);
  });

  it('test() suggests the per-event name of the same parameter first, and accepts it', async () => {
    const fetchFn = fakeFetch();
    const client = ga.createClient({ fetchFn });
    await expect(client.test({ serviceAccountJson: KEY_JSON, propertyId: '123', filterDimension: 'customEvent:author', filterValue: 'x' }))
      .rejects.toThrow(/^Property 123 has no dimension customEvent:author\. Did you mean customEvent:Author\[page_view\]\? Its custom dimensions:/);
    const r = await client.test({ serviceAccountJson: KEY_JSON, propertyId: '123', filterDimension: 'customEvent:Author[page_view]', filterValue: 'x' });
    expect(r.filtered).toBe(true);
  });

  it('rejects a non-numeric property before calling Google', async () => {
    const fetchFn = fakeFetch();
    await expect(ga.createClient({ fetchFn }).report({ ...req, propertyId: 'G-ABC123' })).rejects.toThrow(/numeric ID/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('test() returns the timezone, yesterday\'s views, the custom metrics and the quota left', async () => {
    const r = await ga.createClient({ fetchFn: fakeFetch() }).test({ serviceAccountJson: KEY_JSON, propertyId: '123' });
    expect(r).toEqual({
      clientEmail: SA.clientEmail, timeZone: SGT, viewsYesterday: 1234, filtered: false,
      customMetrics: [{ apiName: 'customEvent:page_load_time', displayName: 'Page load time', type: 'TYPE_SECONDS' }],
      customDimensions: [{ apiName: 'customEvent:SITE_SECTION', displayName: 'Site section' }, { apiName: 'customEvent:Author[page_view]', displayName: 'Author' }, { apiName: 'customUser:tier', displayName: 'Tier' }],
      quota: { dayRemaining: 199_000, hourRemaining: 39_900 },
    });
  });
});

describe('cleanGaReport and gaMarkdown', () => {
  const t0 = at('2026-11-12T12:00:00Z');
  const series = Array.from({ length: 60 }, (_, i) => ({ atMs: t0 + i * 60_000, views: 10, loadSum: (i >= 30 && i < 35 ? 6000 : 1500) * 10, loadCount: 10 }));
  const sent = {
    propertyId: '123', filterDimension: 'customEvent:SITE_SECTION', filterValue: 'MIMS_EDUCATION', metric: 'customEvent:page_load_time', timeZone: SGT,
    startMs: t0, endMs: t0 + 3600_000, dataGrainMinutes: 1, hasLoad: true, series,
    pages: [{ path: '/drug/abc', views: 300, samples: 300, avgMs: 2500 }], pagesDates: { start: '2026-11-12', end: '2026-11-12' },
    thresholded: false, otherRow: true, lagFromMs: t0 + 50 * 60_000,
    summary: { peak: { avgMs: 1 } },   // renderer-sent summary is ignored and recomputed
  };
  const helpers = { sgt: (ms) => new Date(ms).toISOString().slice(11, 16), mdTable: (h, rows) => `${h.join('|')}\n${rows.map(r => r.join('|')).join('\n')}\n` };

  it('is undefined when nothing usable was sent', () => {
    expect(ga.cleanGaReport(undefined)).toBeUndefined();
    expect(ga.cleanGaReport({ ...sent, timeZone: 'Not/AZone' })).toBeUndefined();
    expect(ga.cleanGaReport({ ...sent, endMs: t0 })).toBeUndefined();
  });

  it('drops bad points and recomputes the summary', () => {
    const r = ga.cleanGaReport({ ...sent, series: [...series, { atMs: 'x', views: 5 }, { atMs: t0, views: -5, loadSum: NaN, loadCount: 0 }] });
    expect(r.series).toHaveLength(61);
    expect(r.series[60]).toEqual({ atMs: t0, views: 0, loadSum: 0, loadCount: 0 });
    expect(r.summary.grainMinutes).toBe(1);
    expect(r.summary.peak.avgMs).toBe(6000);
  });

  it('writes the section with the peak, the lag warning and the slowest pages', () => {
    const md = ga.gaMarkdown(ga.cleanGaReport(sent), helpers);
    expect(md).toContain('## Google Analytics (real users)');
    expect(md).toContain('only customEvent:SITE_SECTION = MIMS_EDUCATION');
    expect(md).toContain('peak 6,000 ms at 12:30 (×4 the median, 10 samples); 5 bucket(s) at or above 4,000 ms.');
    expect(md).toContain('GA data after 12:50 may still be incomplete');
    expect(md).toContain('### Slowest pages (whole day 2026-11-12, property time)');
    expect(md).toContain('grouped into "(other)"');
    expect(md).toContain('/drug/abc|300|2,500 ms|300');
  });

  it('writes hourly page load in its own table under minute views', () => {
    const hourly = series.map((p, i) => ({ ...p, loadSum: i ? 0 : 2000 * 600, loadCount: i ? 0 : 600 }));
    const md = ga.gaMarkdown(ga.cleanGaReport({ ...sent, series: hourly, loadGrainMinutes: 60 }), helpers);
    expect(md).toContain('1-minute buckets (page load in 1-hour buckets: GA gives no per-minute sample count)');
    expect(md).toContain('Time (SGT)|Page views\n12:00|10\n');
    expect(md).toContain('### Page load (1-hour buckets)\n\nTime (SGT)|Avg page load|Samples\n12:00|2,000 ms|600\n');
  });

  it('claims no peak when every bucket is thin', () => {
    const thin = series.map(p => ({ ...p, loadCount: 1, loadSum: 1500 }));
    const md = ga.gaMarkdown(ga.cleanGaReport({ ...sent, series: thin, lagFromMs: null }), helpers);
    expect(md).toContain('no bucket has 10+ page-load samples, so no peak is claimed');
    expect(md).toContain('1,500 ms (few samples)');
    expect(md).not.toContain('may still be incomplete');
  });
});
