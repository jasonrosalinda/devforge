'use strict';

// The azure-metrics:* IPC handlers.

const { _lookupCache, getCached, setCached } = require('./cache.cjs');
const { buildTimespan, getCustomGranularity, getGranularity, getToken } = require('./common.cjs');
const { resolveSiteAppId } = require('./app-insights.cjs');
const { getPlanInfo } = require('./monitor-metrics.cjs');
const { fetchDownstreamFailures, fetchEndpointDetail, fetchFiveXxRequests, fetchStatusBreakdown } = require('./drilldowns.cjs');
const { fetchAppMetrics } = require('./app-metrics.cjs');
const { fetchMonitorMetrics } = require('./monitor-fetch.cjs');
const { DETECTOR_QUERIES, fetchAppDetailsData, makeRunQuery } = require('./app-details.cjs');

// SNAT port charts come from the App Service detector API — see azure-snat.cjs.
const { fetchSnatCharts } = require('../azure-snat.cjs');

// Restart events — same detector plumbing, but per site rather than per plan.
const { fetchRestartCharts } = require('../azure-restarts.cjs');
const { fetchAppReleases, siteResourceId: resourceId } = require('../azure-releases.cjs');
// Application Crashes detector — a crash-count timeline plus captured stack traces.
const { fetchCrashData } = require('../azure-crashmonitoring.cjs');

// Token caching lives in azure-credential.cjs, shared by every Azure module.
const { sharedCredential, resetCredential, ARM_SCOPE } = require('../azure-credential.cjs');

// ─── IPC handler ─────────────────────────────────────────────────────────────

const handler = (_mainWindow) => {
  const { ipcMain } = require('electron');
  const { MetricsQueryClient } = require('@azure/monitor-query');

  // One credential (shared with every Azure module, see azure-credential.cjs) and one
  // metrics client for every handler below, so tokens are reused across fetches. The
  // client is rebuilt only when a Re-check has reset the credential.
  let shared = null;
  const sharedAzure = () => {
    const cred = sharedCredential();
    if (shared?.cred !== cred) shared = { cred, client: new MetricsQueryClient(cred) };
    return shared;
  };

  // The sidebar badge polls this every 5 minutes: through the shared caching credential
  // a valid token answers instantly, with no `az` process. Only a user's Re-check passes
  // `reset`, which drops the cached tokens and lookups so a fresh `az login` (or another
  // account) takes effect at once.
  ipcMain.handle('azure-metrics:check-credential', async (_event, opts) => {
    if (opts?.reset) {
      resetCredential();
      _lookupCache.clear();
    }
    const withTimeout = (promise, ms) =>
      Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), ms)),
      ]);

    try {
      await withTimeout(sharedAzure().cred.getToken(ARM_SCOPE), 10_000);
      return { ok: true };
    } catch (err) {
      if (err?.message === 'timed out') {
        return { ok: false, error: 'Azure credential check timed out. Run `az login` in your terminal, then click Re-check.' };
      }
      // ChainedTokenCredential reports every credential it tried; the Azure CLI one comes first and says what to do.
      return { ok: false, error: err?.errors?.[0]?.message || err?.message || String(err) };
    }
  });

  // How long one data source took for one card, pushed beside the result so no result
  // shape changes for the other callers. The page keeps only its own window's timings.
  const startTimer = (event, appKey, customStart, customEnd, source) => {
    const t0 = Date.now();
    return (cached) => {
      try {
        if (!event.sender.isDestroyed()) event.sender.send('azure-metrics:timing', { appKey, customStart, customEnd, source, ms: Date.now() - t0, cached: !!cached });
      } catch { /* window gone */ }
    };
  };

  ipcMain.handle('azure-metrics:fetch', async (_event, { appKeys, range, config, customStart, customEnd, granularity, silent }) => {
    // `silent`: a side fetch (the Release Verdict) must not stream partials —
    // useAzureMetrics applies every partial to the Health Check cards it is showing.
    const sendPartial = (key, result) => { if (!silent) _event.sender.send('azure-metrics:partial', { key, result }); };
    if (!config?.subscriptionId || !config?.apps?.length) {
      return { _error: 'No Azure configuration. Open Settings and configure your subscription and apps.' };
    }

    const { cred, client } = sharedAzure();
    const token = await getToken(cred);

    const appsMap = Object.fromEntries(config.apps.map(a => [a.name, a]));

    const results = {};
    await Promise.all(
      appKeys.map(async (key) => {
        const timed = silent ? () => {} : startTimer(_event, key, customStart, customEnd, 'Metrics');
        const cacheKey = `${key}:${customStart ?? range}:${customEnd ?? ''}:${granularity ?? ''}`;
        const cached = getCached(cacheKey);
        if (cached) {
          results[key] = cached;
          sendPartial(key, cached);
          timed(true);
          return;
        }

        const app = appsMap[key];
        if (!app) {
          const errorResult = {
            label: key,
            type: 'appservice',
            cpu: { avg: 0, max: 0, series: [] },
            memory: { avg: 0, max: 0, series: [] },
            cpuUnit: '%',
            memUnit: '%',
            error: `App "${key}" not found in configuration.`,
          };
          results[key] = errorResult;
          sendPartial(key, errorResult);
          return;
        }
        try {
          const result = await fetchAppMetrics(client, token, cred, app, config.subscriptionId, range, customStart, customEnd, granularity);
          setCached(cacheKey, result);
          results[key] = result;
          sendPartial(key, result);
          timed(false);
        } catch (err) {
          const errorResult = {
            label: app.name,
            type: app.type || 'appservice',
            cpu: { avg: 0, max: 0, series: [] },
            memory: { avg: 0, max: 0, series: [] },
            cpuUnit: '%',
            memUnit: '%',
            error: err.message || String(err),
          };
          results[key] = errorResult;
          sendPartial(key, errorResult);
        }
      })
    );
    return results;
  });

  // The background monitor's check: fetchMonitorMetrics per app, no partial events
  // and no result cache (the window moves every minute, so nothing would be reused).
  // An app that fails comes back as { error }, like azure-metrics:fetch.
  ipcMain.handle('azure-metrics:fetch-monitor', async (_event, { appKeys, config, customStart, customEnd }) => {
    if (!config?.subscriptionId || !config?.apps?.length) return { _error: 'No Azure configuration.' };
    const { cred, client } = sharedAzure();
    const token = await getToken(cred);
    const results = {};
    await Promise.all(appKeys.map(async (key) => {
      const app = config.apps.find(a => a.name === key);
      if (!app) { results[key] = { error: `App "${key}" not found in configuration.` }; return; }
      try {
        results[key] = await fetchMonitorMetrics(client, token, cred, app, config.subscriptionId, customStart, customEnd);
      } catch (err) {
        results[key] = { error: err.message || String(err) };
      }
    }));
    return results;
  });

  ipcMain.handle('azure-metrics:fetch-app-details', async (_event, { appKey, range, config, customStart, customEnd }) => {
    if (!config?.subscriptionId || !config?.apps?.length) return { error: 'No config' };
    const timed = startTimer(_event, appKey, customStart, customEnd, 'App Insights');
    const cacheKey = `${appKey}:details:${customStart ?? range}:${customEnd ?? ''}`;
    const cached = getCached(cacheKey);
    if (cached) { timed(true); return cached; }
    const app = config.apps.find(a => a.name === appKey);
    if (!app) return { error: `App "${appKey}" not found` };
    try {
      const { cred } = sharedAzure();
      const result = await fetchAppDetailsData(app, config.subscriptionId, cred, range, customStart, customEnd);
      setCached(cacheKey, result);
      timed(false);
      return result;
    } catch (err) {
      return { error: err.message || String(err) };
    }
  });

  /**
   * One endpoint's downstream calls.
   *
   * Its own handler, fetched per endpoint on selection, rather than a top-8-for-every-
   * endpoint query inside the details batch. Three reasons:
   *
   *  - The details response is cached, so folding this in meant a card fetched before the
   *    feature existed served a payload with no dependency data and no way to ask for it.
   *  - Inside runBatch a rejected query comes back as an error object, which the parse
   *    turned into an empty list — a KQL failure was indistinguishable from "this endpoint
   *    called nothing". Here the error travels to the UI and is shown.
   *  - Only one endpoint is ever on screen, so fetching sixty endpoints' calls to render
   *    one was most of the work wasted.
   *
   * Attribution is by `operation_Name`, the request that made the call, cleaned exactly
   * like request `name` so a query string cannot split one endpoint in two. A dependency
   * raised outside a request (startup, a background job) has no operation_Name and is
   * therefore absent rather than attributed to an arbitrary endpoint.
   */
  ipcMain.handle('azure-metrics:fetch-endpoint-detail', async (_event, { appKey, endpoint, site, config, range, customStart, customEnd }) => {
    if (!config?.subscriptionId || !config?.apps?.length) return { series: null, deps: null, error: 'No config' };
    if (!endpoint) return { series: null, deps: null, error: 'No endpoint' };
    const app = config.apps.find(a => a.name === appKey);
    if (!app) return { series: null, deps: null, error: `App "${appKey}" not found` };

    const cacheKey = `${appKey}:epdeps:${site}:${endpoint}:${customStart ?? range}:${customEnd ?? ''}`;
    const cached = getCached(cacheKey);
    if (cached) return cached;

    try {
      const { cred } = sharedAzure();
      const token = await getToken(cred);
      const appId = await resolveSiteAppId(app, site, token, config.subscriptionId);
      if (!appId) return { series: null, deps: null, error: 'No App Insights resource for this site' };

      const result = await fetchEndpointDetail(appId, cred, endpoint, range, customStart, customEnd);
      // Only a real answer is cached. Caching an error would pin a transient failure for
      // the whole TTL and make the retry look broken.
      if (Array.isArray(result.deps)) setCached(cacheKey, result);
      return result;
    } catch (err) {
      return { series: null, deps: null, error: err.message || String(err) };
    }
  });

  // The 5xx records behind a burst on the Incident Timeline. Not cached: it is opened
  // on demand for one window, and a retry after a transient failure must really retry.
  // Resolves one site's App Insights app id, then runs `run(appId, cred)`. Any failure
  // comes back as `{ ...empty, error }` so the renderer always gets its usual shape.
  async function withSiteAppId({ appKey, site, config }, empty, run) {
    if (!config?.subscriptionId || !config?.apps?.length) return { ...empty, error: 'No Azure configuration' };
    const app = config.apps.find(a => a.name === appKey);
    if (!app) return { ...empty, error: `App "${appKey}" not found` };
    if (site === 'api' && !app.apiName) return { ...empty, error: 'This app has no API configured' };
    try {
      const { cred } = sharedAzure();
      const token = await getToken(cred);
      const appId = await resolveSiteAppId(app, site, token, config.subscriptionId);
      if (!appId) return { ...empty, error: 'No App Insights resource for this site — add its Application ID in Settings → Services' };
      return await run(appId, cred);
    } catch (err) {
      return { ...empty, error: err.message || String(err) };
    }
  }

  ipcMain.handle('azure-metrics:fetch-5xx-requests', (_event, opts) =>
    withSiteAppId(opts, { rows: [], total: 0 }, (appId, cred) => fetchFiveXxRequests(appId, cred, opts.startIso, opts.endIso)));

  // Failing downstream calls by target and result code. Not cached: asked for on demand.
  ipcMain.handle('azure-metrics:fetch-downstream', (_event, opts) =>
    withSiteAppId(opts, { rows: [] }, (appId, cred) => fetchDownstreamFailures(appId, cred, opts.startIso, opts.endIso)));

  // The codes and endpoints behind an active 4xx/5xx remark. Not cached, for the same reason.
  ipcMain.handle('azure-metrics:fetch-status-breakdown', (_event, opts) =>
    withSiteAppId(opts, { rows: [] }, (appId, cred) =>
      fetchStatusBreakdown(appId, cred, opts.cls === '4xx' ? '4xx' : '5xx', opts.startIso, opts.endIso)));

  // SNAT port allocations come from App Service Diagnostics, not Azure Monitor, so
  // they have their own handler rather than riding along with fetch-app-details:
  // the detector round trip is slow and the section is only loaded when expanded.
  ipcMain.handle('azure-metrics:fetch-snat', async (_event, { appKey, range, config, customStart, customEnd, granularity }) => {
    if (!config?.subscriptionId || !config?.apps?.length) return { fe: { charts: null, error: 'No config' }, api: null, shared: false };
    const app = config.apps.find(a => a.name === appKey);
    if (!app) return { fe: { charts: null, error: `App "${appKey}" not found` }, api: null, shared: false };

    // The grain is part of the key: the same window at 1m and at 15m are different
    // answers, and the finer one must not be served from a coarser cached fetch.
    const gran = granularity || ((customStart && customEnd) ? getCustomGranularity(customStart, customEnd) : getGranularity(range));
    const timed = startTimer(_event, appKey, customStart, customEnd, 'SNAT detector');
    const cacheKey = `${appKey}:snat:${customStart ?? range}:${customEnd ?? ''}:${gran}`;
    const cached = getCached(cacheKey);
    if (cached) { timed(true); return cached; }

    try {
      const { cred } = sharedAzure();
      const token = await getToken(cred);
      const { startTime, endTime } = buildTimespan(range, customStart, customEnd);
      const startIso = startTime.toISOString();
      const endIso = endTime.toISOString();

      // Container Apps do not run on an App Service plan, so there is no detector
      // for them — the site is skipped rather than reported as an error.
      const forSite = async (siteApp, isAppService) => {
        if (!isAppService) return { charts: null };
        try {
          const parsed = await fetchSnatCharts(token, resourceId(config.subscriptionId, siteApp), startIso, endIso, gran);
          // requestedGrain travels with the data so the UI can say when the detector
          // served a coarser bucket than the interval the user picked.
          return { charts: parsed?.charts ?? null, detector: parsed?.detector ?? null, grainMs: parsed?.grainMs ?? null, requestedGrain: gran };
        } catch (err) {
          return { charts: null, error: err.message || String(err) };
        }
      };

      // Ports are allocated per worker instance on the plan, so a shared plan means
      // both detectors return the same numbers — the API call is skipped and the
      // card shows one section instead of two identical ones.
      const apiIsAppService = !!app.apiName && (app.apiType || 'appservice') === 'appservice';
      const apiSite = { type: 'appservice', resourceGroup: app.resourceGroup, name: app.apiName };
      const shared = apiIsAppService && await (async () => {
        const [fePlan, apiPlan] = await Promise.all([
          getPlanInfo(token, resourceId(config.subscriptionId, app)).catch(() => null),
          getPlanInfo(token, resourceId(config.subscriptionId, apiSite)).catch(() => null),
        ]);
        return !!(fePlan?.farmId && apiPlan?.farmId &&
          fePlan.farmId.toLowerCase() === apiPlan.farmId.toLowerCase());
      })();

      const [fe, api] = await Promise.all([
        forSite(app, (app.type || 'appservice') === 'appservice'),
        apiIsAppService && !shared ? forSite(apiSite, true) : Promise.resolve(null),
      ]);

      const result = { fe, api, shared };
      // Only a result with charts is worth keeping. Caching an empty one pins a
      // transient detector failure to the card for the whole TTL, and re-running
      // the fetch is the obvious thing a user does when the section looks wrong.
      if (fe?.charts?.length) setCached(cacheKey, result);
      timed(false);
      return result;
    } catch (err) {
      return { fe: { charts: null, error: err.message || String(err) }, api: null, shared: false };
    }
  });

  // Restart events are per site: a frontend restarting while its API stays up is
  // the distinction worth seeing, so unlike SNAT this is never collapsed into one.
  ipcMain.handle('azure-metrics:fetch-restarts', async (_event, { appKey, range, config, customStart, customEnd, granularity }) => {
    if (!config?.subscriptionId || !config?.apps?.length) return { fe: null, api: null };
    const app = config.apps.find(a => a.name === appKey);
    if (!app) return { fe: null, api: null };

    const gran = granularity || ((customStart && customEnd) ? getCustomGranularity(customStart, customEnd) : getGranularity(range));
    const timed = startTimer(_event, appKey, customStart, customEnd, 'Restarts detector');
    const cacheKey = `${appKey}:restarts:${customStart ?? range}:${customEnd ?? ''}:${gran}`;
    const cached = getCached(cacheKey);
    if (cached) { timed(true); return cached; }

    try {
      const { cred } = sharedAzure();
      const token = await getToken(cred);
      const { startTime, endTime } = buildTimespan(range, customStart, customEnd);
      const startIso = startTime.toISOString();
      const endIso = endTime.toISOString();

      const forSite = async (siteApp, isAppService) => {
        if (!isAppService) return null;
        try {
          return await fetchRestartCharts(token, resourceId(config.subscriptionId, siteApp), startIso, endIso, gran);
        } catch { return null; }
      };

      const apiIsAppService = !!app.apiName && (app.apiType || 'appservice') === 'appservice';
      const [fe, api] = await Promise.all([
        forSite(app, (app.type || 'appservice') === 'appservice'),
        apiIsAppService
          ? forSite({ type: 'appservice', resourceGroup: app.resourceGroup, name: app.apiName }, true)
          : Promise.resolve(null),
      ]);

      const result = { fe, api };
      // Same reasoning as the SNAT cache: pinning a transient detector failure for
      // the whole TTL makes a re-fetch look broken.
      if (fe?.charts?.length || api?.charts?.length) setCached(cacheKey, result);
      timed(false);
      return result;
    } catch (err) {
      return { fe: null, api: null, error: err.message || String(err) };
    }
  });

  // Releases are per site too: the FE and the API ship on their own schedules, and a
  // chart marker has to say which one went out. Not granularity-bound, so the cache
  // key leaves it out.
  ipcMain.handle('azure-metrics:fetch-releases', async (_event, { appKey, range, config, customStart, customEnd }) => {
    if (!config?.subscriptionId || !config?.apps?.length) return { fe: null, api: null };
    const app = config.apps.find(a => a.name === appKey);
    if (!app) return { fe: null, api: null };

    const timed = startTimer(_event, appKey, customStart, customEnd, 'Releases');
    const cacheKey = `${appKey}:releases:${customStart ?? range}:${customEnd ?? ''}`;
    const cached = getCached(cacheKey);
    if (cached) { timed(true); return cached; }

    try {
      const { cred } = sharedAzure();
      const token = await getToken(cred);
      const { startTime, endTime } = buildTimespan(range, customStart, customEnd);
      const result = await fetchAppReleases(token, {
        subscriptionId: config.subscriptionId, app, startIso: startTime.toISOString(), endIso: endTime.toISOString(),
      });
      const { fe, api } = result;
      const anyOk = (r) => r && Object.values(r.sources).includes('ok');
      if (anyOk(fe) || anyOk(api)) setCached(cacheKey, result);
      timed(false);
      return result;
    } catch (err) {
      return { fe: null, api: null, error: err.message || String(err) };
    }
  });

  // Crash monitoring, like restarts, is queried per site — a frontend crashing
  // while its API stays up is the distinction worth seeing. Loaded on expand
  // rather than eagerly: Restarts already gives the headline "App Crash ×N" for
  // free, so this is a deep-dive a reader opens deliberately.
  ipcMain.handle('azure-metrics:fetch-crashes', async (_event, { appKey, range, config, customStart, customEnd, granularity }) => {
    if (!config?.subscriptionId || !config?.apps?.length) return { fe: null, api: null };
    const app = config.apps.find(a => a.name === appKey);
    if (!app) return { fe: null, api: null };

    const gran = granularity || ((customStart && customEnd) ? getCustomGranularity(customStart, customEnd) : getGranularity(range));
    const timed = startTimer(_event, appKey, customStart, customEnd, 'Crash detector');
    const cacheKey = `${appKey}:crashes:${customStart ?? range}:${customEnd ?? ''}:${gran}`;
    const cached = getCached(cacheKey);
    if (cached) { timed(true); return cached; }

    try {
      const { cred } = sharedAzure();
      const token = await getToken(cred);
      const { startTime, endTime } = buildTimespan(range, customStart, customEnd);
      const startIso = startTime.toISOString();
      const endIso = endTime.toISOString();

      const forSite = async (siteApp, isAppService) => {
        if (!isAppService) return null;
        try {
          return await fetchCrashData(token, resourceId(config.subscriptionId, siteApp), startIso, endIso, gran);
        } catch { return null; }
      };

      const apiIsAppService = !!app.apiName && (app.apiType || 'appservice') === 'appservice';
      const [fe, api] = await Promise.all([
        forSite(app, (app.type || 'appservice') === 'appservice'),
        apiIsAppService
          ? forSite({ type: 'appservice', resourceGroup: app.resourceGroup, name: app.apiName }, true)
          : Promise.resolve(null),
      ]);

      const result = { fe, api };
      // Same reasoning as the restart/SNAT caches: pinning a transient detector
      // failure for the whole TTL makes a re-fetch look broken. A resolved answer
      // with zero crashes is real and cacheable — only a totally absent result
      // (detector not published) is worth leaving uncached for a retry.
      if (fe || api) setCached(cacheKey, result);
      timed(false);
      return result;
    } catch (err) {
      return { fe: null, api: null, error: err.message || String(err) };
    }
  });

  ipcMain.handle('azure-metrics:fetch-detectors', async (_event, { appInsightsAppId, startIso, endIso }) => {
    if (!appInsightsAppId) return { categories: [], error: 'No App Insights App ID' };
    let token;
    try {
      const { cred } = sharedAzure();
      token = (await cred.getToken('https://api.applicationinsights.io/.default')).token;
    } catch (e) { return { categories: [], error: `Token error: ${e.message}` }; }

    const timespan = `${startIso}/${endIso}`;
    const between = `timestamp between (datetime(${startIso}) .. datetime(${endIso}))`;
    const runQuery = makeRunQuery(appInsightsAppId, token, timespan);
    const sub = (kql) => kql
      .replace(/\{BETWEEN\}/g, between)
      .replace(/\{START\}/g, `datetime(${startIso})`)
      .replace(/\{END\}/g,   `datetime(${endIso})`);

    const categories = await Promise.all(
      DETECTOR_QUERIES.map(async (cat) => ({
        id: cat.id, label: cat.label, color: cat.color,
        queries: await Promise.all(cat.queries.map(async (q) => {
          const raw = await runQuery(sub(q.kql));
          return { name: q.name, result: raw.error ? { columns: [], rows: [], error: raw.error } : { columns: raw.columns ?? [], rows: raw.rows ?? [] } };
        })),
      }))
    );
    return { categories };
  });
};

module.exports = handler;
