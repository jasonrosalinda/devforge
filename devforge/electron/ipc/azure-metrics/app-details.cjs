'use strict';

// On-demand app details (request insights, page views, sockets) and the detector KQL catalogue.

const { DEFAULT_SLO_MS, getCustomGranularity, getGranularity, getToken } = require('./common.cjs');
const { findAppInsightsAppId } = require('./app-insights.cjs');
const { getRequestInsights } = require('./request-insights.cjs');
const { getSocketMetrics } = require('./app-metrics.cjs');
const { withoutLoadTest } = require('../ai-query.cjs');
const { siteResourceId: resourceId } = require('../azure-releases.cjs');

const { getPageViewInsights } = require('../azure-pageviews.cjs');

// ─── On-demand detail fetch ───────────────────────────────────────────────────

/**
 * A batch runner for one App Insights app over the card's window: one HTTP call,
 * one rows array (or { error }) per statement. Same timespan rules as getRequestInsights.
 */
async function aiBatchRunner(appId, credential, range, customStart, customEnd) {
  const msMap = { '30m': 30*60e3, '1h': 3600e3, '6h': 6*3600e3, '12h': 12*3600e3, '1d': 24*3600e3, '3d': 72*3600e3, '7d': 168*3600e3, '30d': 720*3600e3 };
  const spanMs = customStart && customEnd ? new Date(customEnd) - new Date(customStart) : (msMap[range] || msMap['1d']);
  const timespanMap = { '30m':'PT30M','1h':'PT1H','6h':'PT6H','12h':'PT12H','1d':'P1D','3d':'P3D','7d':'P7D','30d':'P30D' };
  const timespan = customStart && customEnd
    ? `${new Date(customStart).toISOString()}/${new Date(customEnd).toISOString()}`
    : (timespanMap[range] || 'P1D');
  const token = (await credential.getToken('https://api.applicationinsights.io/.default')).token;
  const endpoint = `https://api.applicationinsights.io/v1/apps/${appId}/query`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  async function runBatch(queries) {
    try {
      const res = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ query: withoutLoadTest(queries.join(';\n')), timespan }) });
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        return queries.map(() => ({ error: `${res.status}: ${txt}` }));
      }
      const data = await res.json();
      if (data.error) return queries.map(() => ({ error: data.error.message || JSON.stringify(data.error) }));
      return (data.tables || []).map(t => t?.rows || []);
    } catch (e) {
      return queries.map(() => ({ error: e.message }));
    }
  }

  return { runBatch, spanMins: spanMs / 60000 };
}

async function fetchAppDetailsData(app, subscriptionId, credential, range, customStart, customEnd) {
  const isAppService = app.type === 'appservice';
  const token = await getToken(credential);

  const aiAppId = app.appInsightsAppId ||
    (isAppService ? await findAppInsightsAppId(token, subscriptionId, app.resourceGroup, app.name).catch(() => null) : null);

  let apiAiAppId = null;
  const apiIsContainerAppEarly = (app.apiType || 'appservice') === 'containerapp';
  if (app.apiName) {
    apiAiAppId = app.apiInsightsAppId ||
      (!apiIsContainerAppEarly && isAppService ? await findAppInsightsAppId(token, subscriptionId, app.resourceGroup, app.apiName).catch(() => null) : null);
  }

  // Platform socket/TCP counters — independent of App Insights, so fetched even
  // when the app has no AI component wired up.
  const { MetricsQueryClient } = require('@azure/monitor-query');
  const metricsClient = new MetricsQueryClient(credential);
  const gran = (customStart && customEnd) ? getCustomGranularity(customStart, customEnd) : getGranularity(range);
  const [socketMetrics, apiSocketMetrics] = await Promise.all([
    isAppService
      ? getSocketMetrics(metricsClient, token, resourceId(subscriptionId, app), range, gran, customStart, customEnd).catch(() => null)
      : Promise.resolve(null),
    (app.apiName && !apiIsContainerAppEarly)
      ? getSocketMetrics(metricsClient, token, resourceId(subscriptionId, { type: 'appservice', resourceGroup: app.resourceGroup, name: app.apiName }), range, gran, customStart, customEnd).catch(() => null)
      : Promise.resolve(null),
  ]);




  if (!aiAppId) return { requestInsights: null, apiRequestInsights: null, pageViews: null, socketMetrics, apiSocketMetrics };

  // Page views are browser telemetry, so only the frontend's App Insights has them.
  const [requestInsights, apiRequestInsights, pageViews] = await Promise.all([
    getRequestInsights(aiAppId, credential, range, customStart, customEnd, false, app.sloMs || DEFAULT_SLO_MS).catch(() => null),
    apiAiAppId ? getRequestInsights(apiAiAppId, credential, range, customStart, customEnd, false, app.sloMs || DEFAULT_SLO_MS).catch(() => null) : Promise.resolve(null),
    aiBatchRunner(aiAppId, credential, range, customStart, customEnd)
      .then(({ runBatch, spanMins }) => getPageViewInsights(runBatch, spanMins))
      .catch((e) => ({ error: e.message || String(e) })),
  ]);

  return { requestInsights, apiRequestInsights, pageViews, socketMetrics, apiSocketMetrics };


}

// ─── Detector KQL helpers ─────────────────────────────────────────────────────

function makeRunQuery(appId, token, timespan) {
  const endpoint = `https://api.applicationinsights.io/v1/apps/${appId}/query`;
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'x-ms-app': 'devforge',
  };
  return async function runQuery(query) {
    try {
      const res = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ query: withoutLoadTest(query), timespan }) });
      if (!res.ok) { const t = await res.text().catch(() => ''); return { error: `${res.status}: ${t}` }; }
      const data = await res.json();
      if (data.error) return { error: data.error.message || JSON.stringify(data.error) };
      const table = data.tables?.[0];
      return { columns: (table?.columns ?? []).map(c => c.name), rows: table?.rows || [] };
    } catch (e) { return { error: e.message }; }
  };
}

const DETECTOR_QUERIES = [
  { id: 'web_app_down', label: 'Web App Down', color: '#f85149', queries: [
    { name: 'Request Failure Rate',
      kql: `requests | where {BETWEEN} | summarize Total=count(), Failed=countif(success==false) by bin(timestamp,5m) | extend FailureRate=todouble(Failed)/Total*100 | order by timestamp asc` },
    { name: 'Near-Zero Traffic',
      kql: `requests | where {BETWEEN} | summarize Requests=count() by bin(timestamp,5m) | order by timestamp asc` },
  ]},
  { id: 'web_app_slow', label: 'Web App Slow', color: '#d29922', queries: [
    { name: 'Request Duration P95/P99',
      kql: `requests | where {BETWEEN} | summarize AvgDuration=avg(duration), P95=percentile(duration,95), P99=percentile(duration,99) by bin(timestamp,5m) | order by timestamp asc` },
    { name: 'Slow Dependencies',
      kql: `dependencies | where {BETWEEN} | summarize AvgDuration=avg(duration), P95=percentile(duration,95) by target | order by P95 desc | take 10` },
  ]},
  { id: 'snat', label: 'SNAT Port Exhaustion', color: '#a371f7', queries: [
    { name: 'Connection Errors',
      kql: `exceptions | where {BETWEEN} | where outerMessage has_any ("SocketException","timeout","No buffer space available","actively refused","ENOBUFS") | summarize Count=count() by outerMessage | order by Count desc` },
    { name: 'Dependency Duration Spike',
      kql: `dependencies | where {BETWEEN} | summarize Total=count(), Failed=countif(success==false), DurationP95=percentile(duration,95), DurationP99=percentile(duration,99) by target | extend FailureRate=todouble(Failed)/Total*100 | order by DurationP99 desc` },
  ]},
  { id: 'memory', label: 'Memory Analysis', color: '#58a6ff', queries: [
    { name: 'OOM Exceptions',
      kql: `exceptions | where {BETWEEN} | where outerMessage has_any ("OutOfMemory","OOM","memory") | summarize Count=count() by outerMessage` },
  ]},
  { id: 'crashes', label: 'Application Crashes', color: '#f85149', queries: [
    { name: 'Critical Exceptions',
      kql: `exceptions | where {BETWEEN} | where severityLevel >= 3 | summarize Count=count() by type, outerMessage | order by Count desc | take 10` },
    { name: 'Crash Traces',
      kql: `traces | where {BETWEEN} | where message has_any ("crash","terminated","shutdown","stopped") | project timestamp, message | order by timestamp desc | take 20` },
  ]},
  { id: 'restart', label: 'Web App Restarted', color: '#d29922', queries: [
    { name: 'Restart Detection',
      kql: `traces | where {BETWEEN} | where message has_any ("restart","restarted","Starting","Stopping") | project timestamp, message | order by timestamp desc | take 20` },
  ]},
  { id: 'http4xx', label: 'HTTP 4xx Errors', color: '#d29922', queries: [
    { name: 'Client Error Breakdown',
      kql: `requests | where {BETWEEN} | where toint(resultCode) between (400 .. 499) | summarize Count=count() by resultCode, url | order by Count desc | take 10` },
    { name: 'Top Failing Endpoints',
      kql: `requests | where {BETWEEN} | where success == false | summarize Failures=count() by name | order by Failures desc | take 10` },
  ]},
];

module.exports = {
  DETECTOR_QUERIES,
  fetchAppDetailsData,
  makeRunQuery,
};
