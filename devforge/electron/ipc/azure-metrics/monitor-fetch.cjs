'use strict';

// fetchMonitorMetrics: the lean fetch the background monitor runs.

const { cachedLookup } = require('./cache.cjs');
const { RC_5XX_EXPR, buildTimespan, sqlDbResourceId, summarize } = require('./common.cjs');
const { findAppInsightsAppId, getFailedRequestsByInstance, resolveSiteAppId } = require('./app-insights.cjs');
const { getPlanInfo, queryMetric, sumFailedByMinute, toCountSeries } = require('./monitor-metrics.cjs');
const { fetchAppMetrics } = require('./app-metrics.cjs');
const { withoutLoadTest } = require('../ai-query.cjs');
const { siteResourceId: resourceId } = require('../azure-releases.cjs');

// ─── Background monitor fetch ─────────────────────────────────────────────────


/** One query for several metrics of one resource → each metric's data points by name. */
async function queryMetricsByName(client, resId, names, timespan, granularity, aggregations) {
  const result = await client.queryResource(resId, names, { timespan, granularity, aggregations });
  const out = {};
  for (const name of names) {
    const metric = result.metrics.find(m => m.name === name);
    out[name] = metric?.timeseries?.[0]?.data || [];
  }
  return out;
}

/**
 * Only what the background monitor's alerts read (src/monitor/healthAlerts.ts):
 * CPU and memory for status and anomalies, DB CPU and memory, and requests + 5xx for
 * the 5xx rule. Each resource's metrics come back from one batched query, so an App
 * Service costs 3-4 calls a check instead of the 20-35 `fetchAppMetrics` makes for
 * the page. The series are built with the same helpers the page uses, so an alert
 * and the page agree on the numbers. Container Apps take the full fetch.
 */
/** Requests and 5xx per minute from one App Insights app — any hosting type, and the same
 *  5xx definition as every other count (RC_5XX_EXPR). Sample-weighted by itemCount. */
async function getSite5xxSeries(appId, credential, customStart, customEnd) {
  const aiToken = (await credential.getToken('https://api.applicationinsights.io/.default')).token;
  const query = `requests | extend rc=toint(resultCode) ` +
    `| summarize total=sum(itemCount), failed=sumif(itemCount, ${RC_5XX_EXPR}) by bin(timestamp, 1m) | order by timestamp asc`;
  const res = await fetch(`https://api.applicationinsights.io/v1/apps/${appId}/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${aiToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: withoutLoadTest(query), timespan: `${new Date(customStart).toISOString()}/${new Date(customEnd).toISOString()}` }),
  });
  if (!res.ok) throw new Error(`App Insights ${res.status}`);
  const rows = (await res.json()).tables?.[0]?.rows ?? [];
  return {
    requests: rows.map(([t, total]) => ({ t: new Date(t).toISOString(), count: Number(total) || 0 })),
    failed: rows.map(([t, , failed]) => ({ t: new Date(t).toISOString(), count: Number(failed) || 0 })),
  };
}

/**
 * The API site's requests and 5xx per minute, so Home can pin a 5xx spike on FE or API.
 * App Insights first — it works for a Container App API too, which has no Http5xx
 * metric — then Azure Monitor's Http5xx for an App Service API without App Insights.
 */
async function fetchApiSiteSeries(client, token, credential, app, subscriptionId, customStart, customEnd) {
  const none = { apiRequestsSeries: null, apiFailedRequestsSeries: null };
  if (!app.apiName) return none;
  const apiAiId = await cachedLookup(
    `ai:api:${subscriptionId}/${app.resourceGroup}/${app.apiName}`,
    () => resolveSiteAppId(app, 'api', token, subscriptionId),
    { keepNull: true },
  ).catch(() => null);
  if (apiAiId) {
    const s = await getSite5xxSeries(apiAiId, credential, customStart, customEnd).catch(() => null);
    if (s) return { apiRequestsSeries: s.requests, apiFailedRequestsSeries: s.failed };
  }
  if ((app.apiType || 'appservice') !== 'appservice') return none;
  const apiResId = resourceId(subscriptionId, { type: 'appservice', resourceGroup: app.resourceGroup, name: app.apiName });
  const data = await queryMetricsByName(client, apiResId, ['Requests', 'Http5xx'], buildTimespan('custom', customStart, customEnd), 'PT1M', ['Total']).catch(() => null);
  return data ? { apiRequestsSeries: toCountSeries(data.Requests), apiFailedRequestsSeries: toCountSeries(data.Http5xx) } : none;
}

async function fetchMonitorMetrics(client, token, credential, app, subscriptionId, customStart, customEnd) {
  const gran = 'PT1M';
  if (app.type !== 'appservice') {
    const [m, api] = await Promise.all([
      fetchAppMetrics(client, token, credential, app, subscriptionId, 'custom', customStart, customEnd, gran),
      fetchApiSiteSeries(client, token, credential, app, subscriptionId, customStart, customEnd),
    ]);
    return { ...m, ...api };
  }
  const resId = resourceId(subscriptionId, app);
  const hasDb = !!(app.dbName && app.dbServerName);
  const timespan = buildTimespan('custom', customStart, customEnd);

  const [plan, aiAppId] = await Promise.all([
    cachedLookup(`plan:${resId}`, () => getPlanInfo(token, resId).catch(() => null)),
    app.appInsightsAppId
      || cachedLookup(`ai:${resId}`, () => findAppInsightsAppId(token, subscriptionId, app.resourceGroup, app.name), { keepNull: true }),
  ]);
  const metricsResId = plan?.farmId || resId;

  const [planData, siteData, dbData, aiFailedByInstance, apiSeries] = await Promise.all([
    // No catch: without CPU there is nothing to check, so this fails the check.
    queryMetricsByName(client, metricsResId, ['CpuPercentage', 'MemoryPercentage'], timespan, gran, ['Average', 'Maximum']),
    queryMetricsByName(client, resId, ['Requests', 'Http5xx'], timespan, gran, ['Total']).catch(() => null),
    hasDb
      ? queryMetricsByName(client, sqlDbResourceId(subscriptionId, app), ['cpu_percent', 'sql_instance_memory_percent'], timespan, gran, ['Average', 'Maximum']).catch(() => null)
      : Promise.resolve(null),
    aiAppId ? getFailedRequestsByInstance(aiAppId, credential, 'custom', customStart, customEnd).catch(() => null) : Promise.resolve(null),
    fetchApiSiteSeries(client, token, credential, app, subscriptionId, customStart, customEnd),
  ]);

  let memory = summarize(planData.MemoryPercentage);
  let memUnit = '%';
  if (!memory.series.length) {
    memory = await queryMetric(client, resId, 'MemoryWorkingSet', 'custom', gran, customStart, customEnd, 1024 * 1024);
    memUnit = 'MB';
  }

  return {
    label: app.name,
    type: app.type,
    cpu: summarize(planData.CpuPercentage),
    memory,
    cpuUnit: '%',
    memUnit,
    dbCpu: dbData ? summarize(dbData.cpu_percent) : null,
    dbMemory: dbData ? summarize(dbData.sql_instance_memory_percent) : null,
    plan,
    requestsSeries: siteData ? toCountSeries(siteData.Requests) : null,
    failedRequestsSeries: sumFailedByMinute(aiFailedByInstance, siteData ? toCountSeries(siteData.Http5xx) : null),
    ...apiSeries,
    appInsightsConfigured: !!aiAppId,
  };
}

module.exports = {
  fetchMonitorMetrics,
};
