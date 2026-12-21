'use strict';

// fetchAppMetrics: the full per-app fetch behind the health check page.

const { buildTimespan, getCustomGranularity, getGranularity, sqlDbResourceId, summarize } = require('./common.cjs');
const { findAppInsightsAppId, getContainerAppTimeSeries, getFailedRequestsByInstance } = require('./app-insights.cjs');
const { getAvailability, getInstanceHealthSeries, getInstanceProbeSeries, getInstances, getPlanInfo, getReplicas, queryCountMetrics, queryCountSeries, queryFailedRequestsSeries, queryMetric, sumFailedByMinute } = require('./monitor-metrics.cjs');
const { getRequestInsights } = require('./request-insights.cjs');
const { siteResourceId: resourceId } = require('../azure-releases.cjs');
// Downtime detection and socket metric names live in azure-signals.cjs so the
// incident report detects outages with the same rules — see that file.
const { SOCKET_METRIC_NAMES, classifyDowntimeCause, extractDowntimeIntervalsMultiSignal } = require('../azure-signals.cjs');

// Outbound socket / TCP state counters. These are published on the App Service
// PLAN (Microsoft.Web/serverfarms), not the site — querying a site returns
// HTTP 400 "Failed to find metric configuration". Because they are plan-scoped
// they cover every site sharing the plan, which the UI states explicitly.
// Returns null when nothing reported (Container Apps, plans without the counters).
async function getSocketMetrics(client, token, siteResId, range, granularity, customStart, customEnd) {
  const plan = await getPlanInfo(token, siteResId).catch(() => null);
  if (!plan?.farmId) return null;
  const ts = buildTimespan(range, customStart, customEnd);
  const results = await Promise.all(SOCKET_METRIC_NAMES.map(async (name) => {
    try {
      const res = await client.queryResource(plan.farmId, [name], { timespan: ts, granularity, aggregations: ['Average', 'Maximum'] });
      const data = res.metrics[0]?.timeseries?.[0]?.data || [];
      if (!data.length) return null;
      const s = summarize(data);
      if (!s.series.length || s.series.every(p => p.v === 0 && p.m === 0)) return null;
      return { name, avg: s.avg, max: s.max, series: s.series.map(p => ({ t: p.t, v: p.v, m: p.m })) };
    } catch { return null; }
  }));
  const metrics = results.filter(Boolean);
  if (!metrics.length) return null;
  return { planName: plan.farmId.split('/').pop() || '', metrics };
}

async function fetchAppMetrics(client, token, credential, app, subscriptionId, range, customStart, customEnd, granularityOverride) {
  const resId = resourceId(subscriptionId, app);
  const spanHours = (customStart && customEnd) ? (new Date(customEnd) - new Date(customStart)) / 3_600_000 : Infinity;
  const gran = spanHours <= 2
    ? 'PT1M'
    : (granularityOverride || ((customStart && customEnd) ? getCustomGranularity(customStart, customEnd) : getGranularity(range)));

  const isAppService = app.type === 'appservice';
  const hasDb = !!(app.dbName && app.dbServerName);
  const dbResId = hasDb ? sqlDbResourceId(subscriptionId, app) : null;

  // Resolve plan (needed for metricsResId) and aiAppId in parallel
  const [planResult, aiAppId] = await Promise.all([
    isAppService ? getPlanInfo(token, resId).catch(() => null) : Promise.resolve(null),
    app.appInsightsAppId
      ? Promise.resolve(app.appInsightsAppId)
      : isAppService
        ? findAppInsightsAppId(token, subscriptionId, app.resourceGroup, app.name).catch(() => null)
        : Promise.resolve(null),
  ]);

  const plan = planResult;
  const metricsResId = (isAppService && plan?.farmId) ? plan.farmId : resId;

  async function fetchMemory() {
    if (!isAppService) return { metric: await queryMetric(client, metricsResId, 'MemoryPercentage', range, gran, customStart, customEnd), unit: '%' };
    try {
      const m = await queryMetric(client, metricsResId, 'MemoryPercentage', range, gran, customStart, customEnd);
      if (m && m.series.length > 0) return { metric: m, unit: '%' };
    } catch {}
    const m = await queryMetric(client, resId, 'MemoryWorkingSet', range, gran, customStart, customEnd, 1024 * 1024);
    return { metric: m, unit: 'MB' };
  }

  const [
    cpu, { metric: memory, unit: memUnit },
    instances, availability, httpQueue, requests, failedRequests, failedRequestsSeries,
    instanceHealthSeries, instanceProbeSeries, requestInsights, http4xxSeries, requestSeries,
    aiFailedByInstance, caTimeSeries,
    dbCpu, dbMemory,
  ] = await Promise.all([
    queryMetric(client, metricsResId, 'CpuPercentage', range, gran, customStart, customEnd),
    fetchMemory(),
    isAppService ? getInstances(token, resId, range, gran, customStart, customEnd) : getReplicas(token, resId),
    getAvailability(client, token, resId, app.type, range, gran, customStart, customEnd, aiAppId, credential),
    // Queue length is the one saturation signal that is not a utilization percentage:
    // requests waiting for a worker. Published on the plan, Windows only, null elsewhere.
    isAppService ? queryMetric(client, metricsResId, 'HttpQueueLength', range, gran, customStart, customEnd).catch(() => null) : Promise.resolve(null),
    isAppService ? queryCountMetrics(client, resId, ['Requests'], range, gran, customStart, customEnd).catch(() => null) : Promise.resolve(null),
    isAppService ? queryCountMetrics(client, resId, ['Http4xx', 'Http5xx'], range, gran, customStart, customEnd).catch(() => null) : Promise.resolve(null),
    isAppService ? queryFailedRequestsSeries(client, resId, range, gran, customStart, customEnd).catch(() => null) : Promise.resolve(null),
    isAppService ? getInstanceHealthSeries(client, resId, range, gran, customStart, customEnd).catch(() => null) : Promise.resolve(null),
    isAppService ? getInstanceProbeSeries(client, resId, range, gran, customStart, customEnd).catch(() => null) : Promise.resolve(null),
    aiAppId ? getRequestInsights(aiAppId, credential, range, customStart, customEnd, true) : Promise.resolve(null),
    isAppService ? queryCountSeries(client, resId, 'Http4xx', range, gran, customStart, customEnd).catch(() => null) : Promise.resolve(null),
    isAppService ? queryCountSeries(client, resId, 'Requests', range, gran, customStart, customEnd).catch(() => null) : Promise.resolve(null),
    aiAppId ? getFailedRequestsByInstance(aiAppId, credential, range, customStart, customEnd).catch(() => null) : Promise.resolve(null),
    (!isAppService && aiAppId) ? getContainerAppTimeSeries(aiAppId, credential, range, customStart, customEnd, gran).catch(() => null) : Promise.resolve(null),
    hasDb ? queryMetric(client, dbResId, 'cpu_percent', range, gran, customStart, customEnd).catch(() => null) : Promise.resolve(null),
    hasDb ? queryMetric(client, dbResId, 'sql_instance_memory_percent', range, gran, customStart, customEnd).catch(() => null) : Promise.resolve(null),
  ]);

  const effectiveFailedSeries = sumFailedByMinute(aiFailedByInstance, failedRequestsSeries);

  // Azure Monitor Requests/Http5xx per-instance gives real request health %.
  // Falls back to App Insights KQL if Azure Monitor returns nothing, then null.
  const effectiveInstanceHealth = (() => {
    if (instanceHealthSeries && instanceHealthSeries.length) return instanceHealthSeries;
    if (aiFailedByInstance && aiFailedByInstance.length) {
      const instMap = new Map();
      const instRole = new Map();
      for (const row of aiFailedByInstance) {
        if (!instMap.has(row.instance)) instMap.set(row.instance, []);
        instMap.get(row.instance).push({ t: row.t, v: row.healthPct });
        if (row.roleName && !instRole.has(row.instance)) instRole.set(row.instance, row.roleName);
      }
      return Array.from(instMap.entries()).map(([name, series]) => ({
        name,
        roleName: instRole.get(name) ?? null,
        series,
      }));
    }
    return null;
  })();

  // Refine downtime intervals using all 3 signals with hysteresis, then classify cause
  let refinedAvailability = availability;
  if (availability && availability.series && availability.series.length) {
    const granMins = gran === 'PT5M' ? 5 : gran === 'PT15M' ? 15 : gran === 'PT1H' ? 60 : 360;
    const settledSeries = availability.series.length > 2 ? availability.series.slice(0, -2) : availability.series;
    const rawIntervals = extractDowntimeIntervalsMultiSignal(settledSeries, effectiveFailedSeries, http4xxSeries, instanceProbeSeries);
    const multiIntervals = rawIntervals
      .map(iv => ({ ...iv, cause: classifyDowntimeCause(iv, { instanceHealthSeries: effectiveInstanceHealth }) }));
    const downtimeMins = multiIntervals.reduce((sum, iv) => sum + Math.round((iv.end - iv.start) / 60_000), 0) || availability.downtimeMins;
    refinedAvailability = {
      ...availability,
      downtimeMins,
      incidents: multiIntervals.length,
      downtimeIntervals: multiIntervals,
    };
  }

  // Supplement ARM instances with any instance names only in instanceHealthSeries
  // (ARM only returns currently running VMs; Azure Monitor retains historical per-instance data)
  if (effectiveInstanceHealth && instances) {
    const knownNames = new Map(instances.map((i, idx) => [i.name.toLowerCase(), idx]));
    for (const s of effectiveInstanceHealth) {
      const n = s.name;
      if (!n || n === 'unknown') continue;
      const vals = s.series.map(p => p.v).filter(v => v != null);
      const healthPct = vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length * 10) / 10 : null;
      const existingIdx = knownNames.get(n.toLowerCase());
      if (existingIdx !== undefined) {
        if (instances[existingIdx].healthPct === null && healthPct !== null) {
          instances[existingIdx].healthPct = healthPct;
          instances[existingIdx].healthStatus = healthPct >= 90 ? 'Healthy' : healthPct >= 50 ? 'Degraded' : 'Unhealthy';
        }
      } else {
        instances.push({
          name: n,
          zone: '',
          healthStatus: healthPct != null ? (healthPct >= 90 ? 'Healthy' : healthPct >= 50 ? 'Degraded' : 'Unhealthy') : 'Unknown',
          healthPct,
        });
        knownNames.set(n.toLowerCase(), instances.length - 1);
      }
    }
  }

  // Fetch API instances + health series + App Insights if apiName configured
  let apiInstances = null;
  let apiInstanceHealthSeries = null;
  let apiRequestInsights = null;
  let apiAppInsightsConfigured = false;
  // Whether the API runs on the same App Service plan as the frontend. SNAT ports
  // are allocated per worker instance on the plan, so when it is shared both sites
  // report the same figures and the card shows them once instead of twice.
  let apiSharesPlan = null;
  if (app.apiName) {
    const apiResId = resourceId(subscriptionId, {
      type: app.apiType || 'appservice',
      resourceGroup: app.resourceGroup,
      name: app.apiName,
    });

    const apiIsContainerApp = (app.apiType || 'appservice') === 'containerapp';
    // Resolve apiAiAppId in parallel with instances + health

    const [apiInst, apiHealth, apiAiAppId] = await Promise.all([
      apiIsContainerApp ? getReplicas(token, apiResId) : getInstances(token, apiResId, range, gran, customStart, customEnd).catch(() => null),
      apiIsContainerApp ? Promise.resolve(null) : getInstanceHealthSeries(client, apiResId, range, gran, customStart, customEnd).catch(() => null),
      app.apiInsightsAppId
        ? Promise.resolve(app.apiInsightsAppId)
        : (apiIsContainerApp ? Promise.resolve(null) : findAppInsightsAppId(token, subscriptionId, app.resourceGroup, app.apiName).catch(() => null)),
    ]);
    apiInstances = apiInst;
    apiInstanceHealthSeries = apiHealth;

    if (!apiIsContainerApp && isAppService) {
      const apiPlan = await getPlanInfo(token, apiResId).catch(() => null);
      apiSharesPlan = !!(plan?.farmId && apiPlan?.farmId &&
        plan.farmId.toLowerCase() === apiPlan.farmId.toLowerCase());
    }

    // Supplement API instances with historical entries from apiInstanceHealthSeries
    if (apiInstanceHealthSeries && apiInstances) {
      const knownApi = new Map(apiInstances.map((i, idx) => [i.name.toLowerCase(), idx]));
      for (const s of apiInstanceHealthSeries) {
        const n = s.name;
        if (!n || n === 'unknown') continue;
        const vals = s.series.map(p => p.v).filter(v => v != null);
        const healthPct = vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length * 10) / 10 : null;
        const existingIdx = knownApi.get(n.toLowerCase());
        if (existingIdx !== undefined) {
          // Backfill healthPct from series data when ARM returned null (no HealthCheckStatus metric)
          if (apiInstances[existingIdx].healthPct === null && healthPct !== null) {
            apiInstances[existingIdx].healthPct = healthPct;
            apiInstances[existingIdx].healthStatus = healthPct >= 90 ? 'Healthy' : healthPct >= 50 ? 'Degraded' : 'Unhealthy';
          }
        } else {
          apiInstances.push({
            name: n, zone: '',
            healthStatus: healthPct != null ? (healthPct >= 90 ? 'Healthy' : healthPct >= 50 ? 'Degraded' : 'Unhealthy') : 'Unknown',
            healthPct,
          });
          knownApi.set(n.toLowerCase(), apiInstances.length - 1);
        }
      }
    }

    // Fetch API App Insights data
    if (apiAiAppId) {
      apiAppInsightsConfigured = true;
      const [apiRI, apiAiFBI] = await Promise.all([
        getRequestInsights(apiAiAppId, credential, range, customStart, customEnd, true).catch(() => null),
        getFailedRequestsByInstance(apiAiAppId, credential, range, customStart, customEnd).catch(() => null),
      ]);
      apiRequestInsights = apiRI;

      // Enrich apiInstanceHealthSeries with AI fallback if Azure Monitor returned nothing
      if (!apiInstanceHealthSeries?.length && apiAiFBI?.length) {
        const instMap = new Map();
        const instRole = new Map();
        for (const row of apiAiFBI) {
          if (!instMap.has(row.instance)) instMap.set(row.instance, []);
          instMap.get(row.instance).push({ t: row.t, v: row.healthPct });
          if (row.roleName && !instRole.has(row.instance)) instRole.set(row.instance, row.roleName);
        }
        apiInstanceHealthSeries = Array.from(instMap.entries()).map(([name, series]) => ({
          name, roleName: instRole.get(name) ?? null, series,
        }));
      }
    }
  }

  const caInsight = !isAppService ? (requestInsights?.insight ?? null) : null;

  return {
    label: app.name,
    type: app.type,
    cpu,
    memory,
    cpuUnit: '%',
    memUnit,
    dbCpu: dbCpu ?? null,
    dbMemory: dbMemory ?? null,
    plan,
    instances,
    apiInstances,
    availability: refinedAvailability,
    requests: isAppService ? requests : (caInsight?.totalRequests != null ? { total: caInsight.totalRequests } : null),
    failedRequests: isAppService ? failedRequests : (caInsight?.failedRequests != null ? { total: caInsight.failedRequests } : null),
    failedRequestsSeries: effectiveFailedSeries,
    http4xxSeries: isAppService ? (http4xxSeries ?? null) : (caTimeSeries?.http4xxSeries ?? null),
    requestsSeries: isAppService ? requestSeries : (caTimeSeries?.requestsSeries ?? null),
    httpQueue: httpQueue ?? null,
    instanceHealthSeries: effectiveInstanceHealth,
    apiInstanceHealthSeries: apiInstanceHealthSeries ?? null,
    instanceProbeSeries: (instanceProbeSeries && instanceProbeSeries.length) ? instanceProbeSeries : null,
    requestInsights,
    appInsightsConfigured: !!aiAppId,
    apiRequestInsights: apiRequestInsights ?? null,
    apiAppInsightsConfigured,
    apiSharesPlan,
  };
}

module.exports = {
  fetchAppMetrics,
  getSocketMetrics,
};
