'use strict';

// Incident report: ARM metric / Log Analytics fetches, the per-app data bundles,
// anomaly + downtime analysis and collectIncident.

// Downtime detection and socket metric names, shared with the dashboard so both
// features call the same window an outage and agree on its cause.
const {
  SOCKET_METRIC_NAMES,
  DOWNTIME_CAUSE_LABEL,
  classifyDowntimeCause,
  extractDowntimeIntervalsMultiSignal,
} = require('../azure-signals.cjs');
const azureMetrics = require('../azure-metrics.cjs');
const { fetchRestartCharts } = require('../azure-restarts.cjs');
const { fetchCrashData } = require('../azure-crashmonitoring.cjs');
const { fetchSnatCharts } = require('../azure-snat.cjs');
const { incidentEpisodes } = require('../anomaly-episodes.cjs');
const { getPageViewInsights } = require('../azure-pageviews.cjs');
const { runKQL, fetchExceptionAnalysis, fetchExceptionPeaks, fetchEndpointLatency, fetchSqlDependencyDeep, fetchDeploymentEvents, fetchSnatIndicators, fetchFailedDeps, fetchTrafficInsight, fetchHighFreqIPs, fetchFailedUrlsByStatus, fetchFiveXxBursts, fetchBaseline, fetchSlowUrls, fetchThreadPoolCounters, fetchGCCounters, fetchOomExceptions, fetchDependencyTimeouts, fetchTimeoutsByEndpoint, fetchSocketSkew, fetchUserTraffic } = require('./kql.cjs');

// ── ARM metric fetch ──────────────────────────────────────────────────────────

function metricsUrl(resId, metricName, startTime, endTime, interval, aggregations, filter) {
  const aggStr = aggregations.join(',').toLowerCase();
  const ts = `${startTime.toISOString()}/${endTime.toISOString()}`;
  return `https://management.azure.com${resId}/providers/microsoft.insights/metrics` +
    `?api-version=2023-10-01&metricnames=${encodeURIComponent(metricName)}` +
    `&timespan=${encodeURIComponent(ts)}&interval=${interval}&aggregation=${aggStr}` +
    (filter ? `&$filter=${encodeURIComponent(filter)}` : '');
}

async function fetchMetric(token, resId, metricName, startTime, endTime, interval, aggregations, filter) {
  try {
    const res = await fetch(metricsUrl(resId, metricName, startTime, endTime, interval, aggregations, filter), {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return [];
    const data = await res.json();
    return data.value?.[0]?.timeseries?.[0]?.data || [];
  } catch { return []; }
}

// Same call, but returns EVERY timeseries with its dimension name instead of just
// the first. Needed for per-instance splits (`Instance ne 'N/A'`), where Azure
// returns one timeseries per worker and fetchMetric would silently keep one.
async function fetchMetricSplit(token, resId, metricName, startTime, endTime, interval, aggregations, filter) {
  try {
    const res = await fetch(metricsUrl(resId, metricName, startTime, endTime, interval, aggregations, filter), {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return null;
    const data = await res.json();
    const series = data.value?.[0]?.timeseries;
    if (!series?.length) return null;
    return series.map(ts => ({
      name: ts.metadatavalues?.find(m => (m.name?.value ?? m.name)?.toLowerCase() === 'instance')?.value ?? 'unknown',
      data: ts.data || [],
    }));
  } catch { return null; }
}

async function getPlanResId(token, resId) {
  try {
    const res = await fetch(`https://management.azure.com${resId}?api-version=2022-03-01`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data.properties?.serverFarmId || null;
  } catch { return null; }
}

// Plan SKU and worker count. Capacity context for the RCA — 85% CPU on a B1 is a
// very different finding from 85% on a P3v3.
async function fetchPlanCapacity(token, planResId) {
  if (!planResId) return null;
  try {
    const res = await fetch(`https://management.azure.com${planResId}?api-version=2022-03-01`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return null;
    const plan = await res.json();
    return {
      name: planResId.split('/').pop() || '',
      sku: plan.sku?.name || '',
      tier: plan.sku?.tier || '',
      workers: plan.sku?.capacity ?? null,
      maxWorkers: plan.properties?.maximumNumberOfWorkers ?? null,
      zoneRedundant: plan.properties?.zoneRedundant ?? null,
    };
  } catch { return null; }
}

// Outbound socket / TCP state counters — the only DIRECT SNAT evidence available.
// Everything else in the report infers exhaustion from exception text. Published
// on the PLAN, not the site: querying a site returns HTTP 400. Plan-scoped means
// these cover every site sharing the plan, which the report states explicitly.
async function fetchSocketCounters(token, planResId, startTime, endTime) {
  if (!planResId) return null;
  const results = await Promise.all(SOCKET_METRIC_NAMES.map(async (name) => {
    const data = await fetchMetric(token, planResId, name, startTime, endTime, 'PT5M', ['Average', 'Maximum']);
    if (!data.length) return null;
    const avgs = data.map(p => p.average ?? 0);
    const maxs = data.map(p => p.maximum ?? p.average ?? 0);
    const avg = avgs.reduce((s, v) => s + v, 0) / avgs.length;
    const max = Math.max(...maxs);
    if (avg === 0 && max === 0) return null;   // counter not reported on this plan (Linux)
    return { name, avg: Math.round(avg * 10) / 10, max: Math.round(max * 10) / 10 };
  }));
  const metrics = results.filter(Boolean);
  if (!metrics.length) return null;
  return { planName: planResId.split('/').pop() || '', metrics };
}

// ── Log Analytics workspace KQL (edge / network diagnostic logs) ───────────────

async function runLA(workspaceId, laToken, timespan, query) {
  try {
    const res = await fetch(`https://api.loganalytics.io/v1/workspaces/${workspaceId}/query`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${laToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, timespan }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data.error) return null;
    return data.tables?.[0]?.rows ?? null;
  } catch { return null; }
}

// Pulls App Gateway / Front Door access logs (Log Analytics) and Load Balancer
// availability/SNAT (ARM metrics) for the incident window. Each sub-result is null
// when its resource isn't configured or no rows exist. Never throws.
async function fetchEdgeDiagnostics(armToken, laToken, workspaceId, ids, startTime, endTime) {
  const timespan = `${startTime.toISOString()}/${endTime.toISOString()}`;
  const { appGatewayResourceId, frontDoorResourceId, loadBalancerResourceId } = ids;
  const configured = {
    workspace: !!workspaceId,
    agw: !!appGatewayResourceId,
    afd: !!frontDoorResourceId,
    lb: !!loadBalancerResourceId,
  };

  const canLA = !!(workspaceId && laToken);

  const agwQuery = (rid) => `union isfuzzy=true
  (AzureDiagnostics | where Category == "ApplicationGatewayAccessLog" | extend status=toint(httpStatus_d), backendMs=todouble(timeTaken_d), rid=_ResourceId),
  (AGWAccessLogs | extend status=toint(httpStatus), backendMs=todouble(timeTaken), rid=_ResourceId)
| where rid =~ "${rid}"
| summarize requests=count(), failed5xx=countif(status>=500), avgBackendMs=round(avg(backendMs),0), p99BackendMs=round(percentile(backendMs,99),0) by bin(TimeGenerated, 5m)
| project TimeGenerated, requests, failed5xx, avgBackendMs, p99BackendMs
| order by TimeGenerated asc | take 60`;

  const afdQuery = (rid) => `union isfuzzy=true
  (AzureDiagnostics | where Category in ("FrontdoorAccessLog","FrontDoorAccessLog") | extend status=toint(httpStatusCode_s), latencyMs=todouble(totalLatency_d), rid=_ResourceId),
  (FrontDoorAccessLog | extend status=toint(httpStatusCode), latencyMs=todouble(totalLatency), rid=_ResourceId)
| where rid =~ "${rid}"
| summarize requests=count(), failed5xx=countif(status>=500), p99LatencyMs=round(percentile(latencyMs,99),0) by bin(TimeGenerated, 5m)
| project TimeGenerated, requests, failed5xx, p99LatencyMs
| order by TimeGenerated asc | take 60`;

  const [agwRows, afdRows, lbDip, lbVip, lbSnat] = await Promise.all([
    canLA && appGatewayResourceId ? runLA(workspaceId, laToken, timespan, agwQuery(appGatewayResourceId)) : Promise.resolve(null),
    canLA && frontDoorResourceId ? runLA(workspaceId, laToken, timespan, afdQuery(frontDoorResourceId)) : Promise.resolve(null),
    loadBalancerResourceId ? fetchMetric(armToken, loadBalancerResourceId, 'DipAvailability', startTime, endTime, 'PT5M', ['Average']).catch(() => []) : Promise.resolve([]),
    loadBalancerResourceId ? fetchMetric(armToken, loadBalancerResourceId, 'VipAvailability', startTime, endTime, 'PT5M', ['Average']).catch(() => []) : Promise.resolve([]),
    loadBalancerResourceId ? fetchMetric(armToken, loadBalancerResourceId, 'SnatConnectionCount', startTime, endTime, 'PT5M', ['Total']).catch(() => []) : Promise.resolve([]),
  ]);

  const appGateway = Array.isArray(agwRows) && agwRows.length
    ? agwRows.map(([time, requests, failed5xx, avgBackendMs, p99BackendMs]) => ({
        time: String(time ?? ''), requests: Number(requests) || 0, failed5xx: Number(failed5xx) || 0,
        avgBackendMs: Number(avgBackendMs) || 0, p99BackendMs: Number(p99BackendMs) || 0,
      }))
    : null;

  const frontDoor = Array.isArray(afdRows) && afdRows.length
    ? afdRows.map(([time, requests, failed5xx, p99LatencyMs]) => ({
        time: String(time ?? ''), requests: Number(requests) || 0, failed5xx: Number(failed5xx) || 0,
        p99LatencyMs: Number(p99LatencyMs) || 0,
      }))
    : null;

  const minAvg = (arr) => (Array.isArray(arr) && arr.length ? Math.min(...arr.map(p => p.average ?? 100)) : null);
  const sumTotal = (arr) => (Array.isArray(arr) ? arr.reduce((s, p) => s + (p.total ?? 0), 0) : 0);
  const loadBalancer = loadBalancerResourceId
    ? { dipAvailMin: minAvg(lbDip), vipAvailMin: minAvg(lbVip), snatTotal: sumTotal(lbSnat) }
    : null;

  return { configured, appGateway, frontDoor, loadBalancer };
}

/** Restarts and crashes for one App Service site; each is null when its detector is missing or fails. */
async function fetchSiteEvents(token, siteResId, startIso, endIso) {
  const [restarts, crashes, snat] = await Promise.all([
    fetchRestartCharts(token, siteResId, startIso, endIso, 'PT5M').catch(() => null),
    fetchCrashData(token, siteResId, startIso, endIso, 'PT5M').catch(() => null),
    fetchSnatCharts(token, siteResId, startIso, endIso, 'PT5M').catch(() => null),
  ]);
  return { restarts, crashes, snat };
}

// ── Data assembly ─────────────────────────────────────────────────────────────

async function fetchAllIncidentData(token, aiToken, resId, planResId, appId, startTime, endTime, isContainerApp = false, dbResId = null) {
  const timespan = `${startTime.toISOString()}/${endTime.toISOString()}`;
  const cpuResId = planResId || resId;

  const armPromises = isContainerApp
    ? Promise.all([
        fetchMetric(token, resId, 'CpuPercentage', startTime, endTime, 'PT5M', ['Average', 'Maximum']),
        fetchMetric(token, resId, 'MemoryPercentage', startTime, endTime, 'PT5M', ['Average', 'Maximum']),
        Promise.resolve([]), // no HttpResponseTime for container apps
        fetchMetric(token, resId, 'RunningReplicas', startTime, endTime, 'PT5M', ['Average']),
        Promise.resolve([]), // no Requests ARM metric
        Promise.resolve([]), // no Http5xx ARM metric
        Promise.resolve([]), // no Http4xx ARM metric
      ])
    : Promise.all([
        fetchMetric(token, cpuResId, 'CpuPercentage', startTime, endTime, 'PT5M', ['Average', 'Maximum']),
        fetchMetric(token, cpuResId, 'MemoryPercentage', startTime, endTime, 'PT5M', ['Average', 'Maximum']),
        fetchMetric(token, resId, 'HttpResponseTime', startTime, endTime, 'PT5M', ['Average', 'Maximum']),
        fetchMetric(token, resId, 'HealthCheckStatus', startTime, endTime, 'PT5M', ['Average']),
        fetchMetric(token, resId, 'Requests', startTime, endTime, 'PT5M', ['Total']),
        fetchMetric(token, resId, 'Http5xx', startTime, endTime, 'PT5M', ['Total']),
        fetchMetric(token, resId, 'Http4xx', startTime, endTime, 'PT5M', ['Total']),
      ]);

  const kqlPromises = appId && aiToken ? Promise.all([
    fetchExceptionAnalysis(appId, aiToken, timespan),
    fetchEndpointLatency(appId, aiToken, timespan),
    fetchSqlDependencyDeep(appId, aiToken, timespan),
    fetchDeploymentEvents(appId, aiToken, timespan),
    fetchSnatIndicators(appId, aiToken, timespan),
    fetchFailedDeps(appId, aiToken, timespan),
    fetchTrafficInsight(appId, aiToken, timespan),
    fetchHighFreqIPs(appId, aiToken, timespan),
    fetchThreadPoolCounters(appId, aiToken, timespan),
    fetchGCCounters(appId, aiToken, timespan),
    fetchFailedUrlsByStatus(appId, aiToken, timespan),
    fetchSlowUrls(appId, aiToken, timespan),
    fetchOomExceptions(appId, aiToken, timespan),
    fetchDependencyTimeouts(appId, aiToken, timespan),
    fetchTimeoutsByEndpoint(appId, aiToken, timespan),
    fetchSocketSkew(appId, aiToken, timespan),
    fetchUserTraffic(appId, aiToken, timespan),
    fetchFiveXxBursts(appId, aiToken, timespan),
    fetchExceptionPeaks(appId, aiToken, timespan),
    // Browser page-load time (App Insights JS SDK), the card's Page Load block. Never throws:
    // a failed statement comes back as { error } and only the headline one fails the block.
    getPageViewInsights(
      (queries) => Promise.all(queries.map(q => runKQL(appId, aiToken, timespan, q).then(rows => rows ?? { error: 'Page view query failed' }))),
      (endTime - startTime) / 60000,
    ),
  ]) : Promise.resolve(Array(20).fill(null));

  // Infrastructure signals that need no App Insights — socket/TCP counters, plan
  // capacity, connection growth, per-instance health. These are ARM metrics and
  // stay available even when the app has no instrumentation.
  const infraPromises = Promise.all([
    isContainerApp ? Promise.resolve(null) : fetchSocketCounters(token, planResId, startTime, endTime),
    isContainerApp ? Promise.resolve(null) : fetchPlanCapacity(token, planResId),
    isContainerApp ? Promise.resolve([])   : fetchMetric(token, resId, 'AppConnections', startTime, endTime, 'PT5M', ['Average', 'Maximum']),
    isContainerApp ? Promise.resolve(null) : fetchMetricSplit(token, resId, 'Requests', startTime, endTime, 'PT5M', ['Total'], "Instance ne 'N/A'"),
    isContainerApp ? Promise.resolve(null) : fetchMetricSplit(token, resId, 'Http5xx', startTime, endTime, 'PT5M', ['Total'], "Instance ne 'N/A'"),
    isContainerApp ? Promise.resolve(null) : fetchMetricSplit(token, resId, 'HealthCheckStatus', startTime, endTime, 'PT5M', ['Average'], "Instance ne 'N/A'"),
    dbResId ? fetchMetric(token, dbResId, 'cpu_percent', startTime, endTime, 'PT5M', ['Average', 'Maximum']) : Promise.resolve([]),
    dbResId ? fetchMetric(token, dbResId, 'sql_instance_memory_percent', startTime, endTime, 'PT5M', ['Average', 'Maximum']) : Promise.resolve([]),
  ]);

  const [[cpuSeries, memSeries, rtSeries, rawAvailSeries, requestsSeries, fail5xxSeries, fail4xxSeries],
         [exceptionAnalysis, endpointLatency, sqlDeep, deploymentEvents, snatIndicators,
          failedDeps, trafficInsight, highFreqIPs, threadPoolCounters, gcCounters,
          failedUrlsByStatus, slowUrls, oomInsights, dependencyTimeouts,
          timeoutsByEndpoint, socketSkew, userTraffic, fiveXx, exceptionPeaks, pageViews],
         [socketCounters, planCapacity, connectionsSeries,
          instReqSplit, inst5xxSplit, instProbeSplit, dbCpuSeries, dbMemSeries]]
    = await Promise.all([armPromises, kqlPromises, infraPromises]);

  // Normalize Container App RunningReplicas to 0/100 availability scale
  const availSeries = isContainerApp
    ? rawAvailSeries.map(p => ({ ...p, average: (p.average ?? 0) > 0 ? 100 : 0 }))
    : rawAvailSeries;

  // Per-instance request health % — same derivation the dashboard uses, so a
  // single crashed worker is distinguishable from a whole-plan outage.
  const instanceHealthSeries = buildInstanceHealth(instReqSplit, inst5xxSplit);
  const instanceProbeSeries = (instProbeSplit ?? []).map(ts => ({
    name: ts.name,
    series: ts.data.map(d => ({ t: String(d.timeStamp), v: Math.round((d.average ?? 100) * 10) / 10 })),
  }));

  return {
    cpuSeries, memSeries, rtSeries, availSeries, requestsSeries, fail5xxSeries, fail4xxSeries,
    exceptionAnalysis, endpointLatency, sqlDeep, deploymentEvents, snatIndicators,
    failedDeps, trafficInsight, highFreqIPs, threadPoolCounters, gcCounters,
    failedUrlsByStatus, slowUrls,
    oomInsights, dependencyTimeouts, timeoutsByEndpoint, socketSkew, userTraffic, exceptionPeaks,
    fiveXxBursts: fiveXx?.bursts ?? null, fiveXxRows: fiveXx?.rows ?? null,
    socketCounters, planCapacity, connectionsSeries, dbCpuSeries, dbMemSeries,
    instanceHealthSeries, instanceProbeSeries, pageViews,
  };
}

// Request health % per worker: (requests - 5xx) / requests.
//
// Buckets with no requests are OMITTED rather than scored 100%. Azure returns a
// point for every bucket in the timespan for each instance dimension, with `total`
// absent where the instance served nothing — including before it was created. A
// no-data bucket carries no health signal, and calling it 100% would let an
// instance that was DOWN (and therefore serving no traffic) count as healthy,
// which is exactly the case classifyDowntimeCause has to detect.
function buildInstanceHealth(reqSplit, errSplit) {
  if (!reqSplit?.length) return null;
  const errByInstance = new Map(
    (errSplit ?? []).map(ts => [ts.name, new Map(ts.data.map(d => [String(d.timeStamp), d.total ?? 0]))])
  );
  return reqSplit.map(ts => {
    const errByTime = errByInstance.get(ts.name) ?? new Map();
    const series = [];
    for (const d of ts.data) {
      const total = d.total ?? 0;
      if (total <= 0) continue;
      const t = String(d.timeStamp);
      const failed = errByTime.get(t) ?? 0;
      series.push({ t, v: Math.round((total - failed) / total * 1000) / 10 });
    }
    return { name: ts.name, series };
  });
}

// ── API data fetch ────────────────────────────────────────────────────────────

// The API previously got 7 KQL queries and no ARM metrics at all — no CPU, no
// memory, no availability — while the prompt told the model to "address both
// throughout". armResId/planResId are null when the API resource can't be
// resolved, in which case the ARM half degrades to empty and the section says so.
async function fetchApiIncidentData(aiToken, appId, startTime, endTime, token = null, armResId = null, planResId = null) {
  const timespan = `${startTime.toISOString()}/${endTime.toISOString()}`;
  // No App Insights id (it is shared with the frontend): only the ARM half runs.
  const settled = !appId ? [] : await Promise.allSettled([
    fetchEndpointLatency(appId, aiToken, timespan),
    fetchExceptionAnalysis(appId, aiToken, timespan),
    fetchFailedDeps(appId, aiToken, timespan),
    fetchSqlDependencyDeep(appId, aiToken, timespan),
    fetchTrafficInsight(appId, aiToken, timespan),
    fetchHighFreqIPs(appId, aiToken, timespan),
    fetchSnatIndicators(appId, aiToken, timespan),
    fetchOomExceptions(appId, aiToken, timespan),
    fetchDependencyTimeouts(appId, aiToken, timespan),
    fetchUserTraffic(appId, aiToken, timespan),
    fetchFailedUrlsByStatus(appId, aiToken, timespan),
    fetchFiveXxBursts(appId, aiToken, timespan),
    fetchExceptionPeaks(appId, aiToken, timespan),
  ]);
  const val = (i) => settled[i]?.status === 'fulfilled' ? settled[i].value : null;

  const armResults = (token && armResId)
    ? await Promise.all([
        fetchMetric(token, planResId || armResId, 'CpuPercentage', startTime, endTime, 'PT5M', ['Average', 'Maximum']),
        fetchMetric(token, planResId || armResId, 'MemoryPercentage', startTime, endTime, 'PT5M', ['Average', 'Maximum']),
        fetchMetric(token, armResId, 'HttpResponseTime', startTime, endTime, 'PT5M', ['Average', 'Maximum']),
        fetchMetric(token, armResId, 'HealthCheckStatus', startTime, endTime, 'PT5M', ['Average']),
        fetchMetric(token, armResId, 'Requests', startTime, endTime, 'PT5M', ['Total']),
        fetchMetric(token, armResId, 'Http5xx', startTime, endTime, 'PT5M', ['Total']),
        fetchMetric(token, armResId, 'Http4xx', startTime, endTime, 'PT5M', ['Total']),
      ])
    : null;

  const reqRows = !appId ? null : await runKQL(appId, aiToken, timespan,
    `requests | summarize total=count(), failed=countif(success==false), avgMs=round(avg(duration),0), p99Ms=round(percentile(duration,99),0)`
  ).catch(() => null);

  return {
    endpointLatency: val(0),
    exceptionAnalysis: val(1),
    failedDeps: val(2),
    sqlDeep: val(3),
    trafficInsight: val(4),
    highFreqIPs: val(5),
    snatIndicators: val(6),
    oomInsights: val(7),
    dependencyTimeouts: val(8),
    userTraffic: val(9),
    failedUrlsByStatus: val(10),
    fiveXxBursts: val(11)?.bursts ?? null,
    fiveXxRows: val(11)?.rows ?? null,
    exceptionPeaks: val(12),
    reqSummary: reqRows?.[0] ?? null,
    arm: armResults ? {
      cpuSeries: armResults[0], memSeries: armResults[1], rtSeries: armResults[2],
      availSeries: armResults[3], requestsSeries: armResults[4],
      fail5xxSeries: armResults[5], fail4xxSeries: armResults[6],
    } : null,
  };
}

// ── Anomaly score ─────────────────────────────────────────────────────────────

/** Mean of the points that carry a value; null when none do. A missing point is "no data",
 *  not 0: counting it as 0 printed an API with no health-check data as "Availability 0.00%". */
function meanOf(arr, key) {
  const vals = (arr ?? []).map(p => p?.[key]).filter(Number.isFinite);
  return vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : null;
}

/** Lowest value among the points that carry one; null when none do. */
function minOf(arr, key) {
  const vals = (arr ?? []).map(p => p?.[key]).filter(Number.isFinite);
  return vals.length ? Math.min(...vals) : null;
}

function computeAnomalyScore(data) {
  const { availSeries, cpuSeries, rtSeries, fail5xxSeries, snatIndicators, sqlDeep, trafficInsight } = data;

  const avg = (arr, key) => meanOf(arr, key) ?? 0;
  const sum = (arr, key) => arr.reduce((s, p) => s + (p[key] ?? 0), 0);

  const availPct = avg(availSeries, 'average');
  const cpuAvg = avg(cpuSeries, 'average');
  // Azure publishes HttpResponseTime in SECONDS. Converting to ms here fixes two
  // long-standing bugs: the `> 5000` rule below compared seconds against a
  // millisecond threshold so it could never fire, and the anomaly table renders
  // this through msFormat, which reported a 14.2s peak as "14ms".
  const rtP99 = rtSeries.length ? Math.max(...rtSeries.map(p => p.maximum ?? p.average ?? 0)) * 1000 : 0;
  // Container Apps have no Requests/Http5xx ARM metrics (fetchAllIncidentData
  // hardcodes them empty), so an ARM-only failRate was always 0 and the 5xx rule
  // could never fire for them. Fall back to the App Insights request totals.
  const armTotal5xx = sum(fail5xxSeries, 'total');
  const armTotalReqs = data.requestsSeries.reduce((s, p) => s + (p.total ?? 0), 0);
  const usingAiRequests = armTotalReqs === 0 && (trafficInsight?.totalReqs ?? 0) > 0;
  const total5xx = usingAiRequests ? (trafficInsight.failedReqs ?? 0) : armTotal5xx;
  const totalReqs = usingAiRequests ? trafficInsight.totalReqs : armTotalReqs;
  const failRate = totalReqs > 0 ? (total5xx / totalReqs) * 100 : 0;
  // Socket-layer only. The old count also swept in bare "timed out" and every
  // HttpRequestException, so ordinary downstream errors triggered the SNAT rule.
  const snatCount = snatIndicators ? snatIndicators.filter(r => r.bucket === 'socket').reduce((s, r) => s + r.count, 0) : 0;
  const timeoutIndicatorCount = snatIndicators ? snatIndicators.filter(r => r.bucket === 'timeout').reduce((s, r) => s + r.count, 0) : 0;
  const sqlTimeouts = sqlDeep ? sqlDeep.reduce((s, r) => s + r.timeoutCount, 0) : 0;
  const socketLayerExceptions = trafficInsight?.socketLayerExceptions ?? 0;
  const timeoutExceptions = trafficInsight?.timeoutExceptions ?? 0;

  // Signals added alongside the new telemetry.
  const memAvg = avg(data.memSeries ?? [], 'average');
  const memMax = (data.memSeries?.length) ? Math.max(...data.memSeries.map(p => p.maximum ?? p.average ?? 0)) : 0;
  const oomCount = data.oomInsights?.summary?.trueCount ?? 0;
  // Result-code timeouts (408/504/524/Canceled/-2) rather than the >30s duration
  // heuristic — a slow-but-successful call is not a timeout.
  const depTimeoutCount = data.dependencyTimeouts
    ? data.dependencyTimeouts.reduce((s, r) => s + r.count, 0) : 0;
  const dbCpuAvg = avg(data.dbCpuSeries ?? [], 'average');
  const dbCpuMax = (data.dbCpuSeries?.length) ? Math.max(...data.dbCpuSeries.map(p => p.maximum ?? p.average ?? 0)) : 0;
  const dbMemAvg = avg(data.dbMemSeries ?? [], 'average');
  const dbMemMax = (data.dbMemSeries?.length) ? Math.max(...data.dbMemSeries.map(p => p.maximum ?? p.average ?? 0)) : 0;
  const userBurstCount = data.userTraffic?.bursts?.length ?? 0;
  const peakUsers = data.userTraffic?.peak?.users ?? 0;

  // TimeWait ≫ Established means connections are opened per call and never
  // reused — the definitive "not pooled" signal, and unlike exception text it
  // cannot be faked by an unrelated downstream error.
  const socketVal = (name) => data.socketCounters?.metrics?.find(m => m.name === name)?.avg ?? null;
  const tcpEstablished = socketVal('TcpEstablished') ?? socketVal('SocketOutboundEstablished');
  const tcpTimeWait = socketVal('TcpTimeWait') ?? socketVal('SocketOutboundTimeWait');
  const socketRatio = (tcpEstablished && tcpEstablished > 0 && tcpTimeWait != null)
    ? Math.round((tcpTimeWait / tcpEstablished) * 10) / 10 : null;

  let score = 0;
  if (availPct > 0 && availPct < 99) score += 30;
  if (cpuAvg > 80) score += 15;
  if (rtP99 > 5000) score += 15;
  if (failRate > 2) score += 20;
  if (snatCount > 10) score += 10;
  if (sqlTimeouts > 5) score += 10;
  if (socketLayerExceptions > 5) score += 5;
  // New rules. OOM is unconditional — the process died for lack of memory, which
  // is never incidental. The other two were previously invisible to the score.
  if (oomCount > 0) score += 15;
  if (memAvg > 85) score += 10;
  if (depTimeoutCount > 10) score += 10;

  return {
    score: Math.min(score, 100), availPct, cpuAvg, rtP99, failRate, snatCount, sqlTimeouts,
    timeoutIndicatorCount, socketLayerExceptions, timeoutExceptions,
    memAvg, memMax, oomCount, depTimeoutCount,
    dbCpuAvg, dbCpuMax, dbMemAvg, dbMemMax,
    socketRatio, tcpEstablished, tcpTimeWait,
    userBurstCount, peakUsers,
    uniqueUsers: trafficInsight?.uniqueUsers ?? 0,
    usingAiRequests, totalReqs, total5xx,
  };
}

// Downtime intervals with a cause verdict, using the same detector as the
// dashboard. The report previously reported only a count of sub-99.5% buckets,
// which gave the model no boundaries and no cause.
function computeDowntime(data) {
  const availSeries = (data.availSeries ?? []).map(p => ({ t: String(p.timeStamp), v: p.average ?? 100 }));
  if (!availSeries.length) return [];
  const fail5 = (data.fail5xxSeries ?? []).map(p => ({ t: String(p.timeStamp), count: p.total ?? 0 }));
  const fail4 = (data.fail4xxSeries ?? []).map(p => ({ t: String(p.timeStamp), count: p.total ?? 0 }));
  return extractDowntimeIntervalsMultiSignal(availSeries, fail5, fail4, data.instanceProbeSeries)
    .map(iv => {
      const cause = classifyDowntimeCause(iv, { instanceHealthSeries: data.instanceHealthSeries });
      const total = data.instanceHealthSeries?.length ?? 0;
      const affected = total ? data.instanceHealthSeries.filter(inst =>
        inst.series.some(p => {
          const t = new Date(p.t).getTime();
          return t >= iv.start && t <= iv.end && p.v < 50;
        })).length : 0;
      return { ...iv, cause, label: DOWNTIME_CAUSE_LABEL[cause] ?? cause, affected, totalInstances: total };
    });
}

async function collectIncident(opts) {
  const { sharedCredential } = require('../azure-credential.cjs');
  const { startMs, endMs, subscriptionId, resourceGroup, appName, appType, apiName, apiType,
          logAnalyticsWorkspaceId, appGatewayResourceId, frontDoorResourceId, loadBalancerResourceId,
          dbName, dbServerName } = opts;
  const isContainerApp = appType === 'containerapp';
  const cred = sharedCredential();

  const needsLaToken = !!(logAnalyticsWorkspaceId && (appGatewayResourceId || frontDoorResourceId));
  const [tokenResp, laTokenResp] = await Promise.all([
    cred.getToken('https://management.azure.com/.default'),
    needsLaToken ? cred.getToken('https://api.loganalytics.io/.default').catch(() => null) : Promise.resolve(null),
  ]);
  const token = tokenResp.token;
  const laToken = laTokenResp?.token ?? null;

  // The id from Settings, else the one linked to the site in Azure: the same lookup App Health
  // Check uses. Without it an API with no id in Settings had no telemetry here at all.
  const aiIdFor = async (configured, name, isContainer) => configured
    || ((name && !isContainer) ? await azureMetrics._findAppInsightsAppId(token, subscriptionId, resourceGroup, name).catch(() => null) : null);
  const isApiContainerApp = apiType === 'containerapp';
  const [appInsightsAppId, apiAiId] = await Promise.all([
    aiIdFor(opts.appInsightsAppId, appName, isContainerApp),
    aiIdFor(opts.apiInsightsAppId, apiName, isApiContainerApp),
  ]);
  // One shared resource would return the same rows for both sites.
  const apiSharesInsights = !!apiAiId && apiAiId === appInsightsAppId;
  const apiInsightsAppId = apiSharesInsights ? null : apiAiId;

  const aiTokenResp = (appInsightsAppId || apiInsightsAppId)
    ? await cred.getToken('https://api.applicationinsights.io/.default').catch(() => null)
    : null;
  const aiToken = aiTokenResp?.token ?? null;

  const startTime = new Date(startMs);
  const endTime = new Date(endMs);

  const appResId = isContainerApp
    ? `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.App/containerApps/${appName}`
    : `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.Web/sites/${appName}`;

  // The API lives in the same resource group as its frontend app.
  const apiResId = apiName
    ? (isApiContainerApp
        ? `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.App/containerApps/${apiName}`
        : `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.Web/sites/${apiName}`)
    : null;

  const dbResId = (dbName && dbServerName)
    ? `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.Sql/servers/${dbServerName}/databases/${dbName}`
    : null;

  const [planResId, apiPlanResId] = await Promise.all([
    isContainerApp ? Promise.resolve(null) : getPlanResId(token, appResId),
    (apiResId && !isApiContainerApp) ? getPlanResId(token, apiResId).catch(() => null) : Promise.resolve(null),
  ]);

  const edgeIds = { appGatewayResourceId, frontDoorResourceId, loadBalancerResourceId };
  const hasEdgeConfig = !!(appGatewayResourceId || frontDoorResourceId || loadBalancerResourceId);

  // Detectors exist for App Service only, never a Container App.
  const events = (resId, isContainer) => (resId && !isContainer)
    ? fetchSiteEvents(token, resId, startTime.toISOString(), endTime.toISOString()).catch(() => null)
    : Promise.resolve(null);

  const baseline = (id) => (id && aiToken)
    ? fetchBaseline(id, aiToken, startTime.getTime(), endTime.getTime()).catch(() => null)
    : Promise.resolve(null);
  const [data, apiData, edge, feEvents, apiEvents, feBaseline, apiBaseline] = await Promise.all([
    fetchAllIncidentData(token, aiToken, appResId, planResId, appInsightsAppId, startTime, endTime, isContainerApp, dbResId),
    ((apiInsightsAppId && aiToken) || apiSharesInsights)
      ? fetchApiIncidentData(aiToken, apiInsightsAppId, startTime, endTime, token, apiResId, apiPlanResId).catch(() => null)
      : Promise.resolve(null),
    hasEdgeConfig
      ? fetchEdgeDiagnostics(token, laToken, logAnalyticsWorkspaceId, edgeIds, startTime, endTime).catch(() => null)
      : Promise.resolve(null),
    events(appResId, isContainerApp),
    events(apiResId, isApiContainerApp),
    baseline(appInsightsAppId),
    baseline(apiInsightsAppId),
  ]);
  if (apiData && apiSharesInsights) apiData.sharedInsights = true;
  data.baseline = feBaseline;
  data.episodes = incidentEpisodes(data, apiData);
  if (apiData) apiData.baseline = apiBaseline;
  // ARM ids differ in casing between calls, so the plan comparison ignores case.
  data.siteEvents = { fe: feEvents, api: apiEvents, sharedPlan: !!planResId && String(planResId).toLowerCase() === String(apiPlanResId ?? '').toLowerCase() };
  data.edge = edge;
  data.hasEdgeConfig = hasEdgeConfig;
  data.hasDbConfig = !!dbResId;
  const anomaly = computeAnomalyScore(data);
  const hasAppInsights = !!(appInsightsAppId && aiToken);

  // The ids it resolved, so an investigation's follow-up queries run against the same resources.
  const aiIds = { fe: appInsightsAppId || null, api: apiInsightsAppId || (apiSharesInsights ? appInsightsAppId : null) || null };
  // aiTokenOk: false when an App Insights id resolved but its token failed, so a caller never keeps that result.
  return { data, anomaly, hasAppInsights, apiData, apiName: apiName || null, aiIds, aiTokenOk: !!aiToken };
}

module.exports = {
  buildInstanceHealth,
  meanOf,
  minOf,
  computeAnomalyScore,
  computeDowntime,
  collectIncident,
};
