'use strict';

// App Insights app-id lookup and the per-instance / availability series read from App Insights.

const { cachedLookup } = require('./cache.cjs');
const { RC_5XX_EXPR, buildTimespan, isoGranToKql } = require('./common.cjs');
const { withoutLoadTest } = require('../ai-query.cjs');
// Downtime detection and socket metric names live in azure-signals.cjs so the
// incident report detects outages with the same rules — see that file.
const { extractDowntimeIntervals } = require('../azure-signals.cjs');

async function getAvailabilityFromAppInsights(appId, credential, range, granularity, customStart, customEnd) {
  try {
    const aiToken = await credential.getToken('https://api.applicationinsights.io/.default');
    const { startTime, endTime } = buildTimespan(range, customStart, customEnd);
    const granMins = granularity === 'PT5M' ? 5 : granularity === 'PT15M' ? 15 : granularity === 'PT1H' ? 60 : 5;
    // Chart series: same granularity as main metrics for consistent x-axis
    const chartQuery = `requests | summarize total=count(), errors=countif(toint(resultCode) >= 500) by bin(timestamp,${granMins}m) | extend average=iif(total>0, todouble(total-errors)/todouble(total)*100.0, 100.0) | project timeStamp=timestamp, average | order by timeStamp asc`;
    // Interval detection: 1-min resolution for accurate timestamps
    const intervalQuery = `requests | summarize total=count(), errors=countif(toint(resultCode) >= 500) by bin(timestamp,1m) | where total > 0 | extend average=iif(todouble(errors)/todouble(total)*100>=50, 0.0, 100.0) | project timeStamp=timestamp, average | order by timeStamp asc`;
    const timespan = `${startTime.toISOString()}/${endTime.toISOString()}`;
    const [chartRes, intervalRes] = await Promise.all([
      fetch(`https://api.applicationinsights.io/v1/apps/${appId}/query`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${aiToken.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: withoutLoadTest(chartQuery), timespan }),
      }),
      fetch(`https://api.applicationinsights.io/v1/apps/${appId}/query`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${aiToken.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: withoutLoadTest(intervalQuery), timespan }),
      }),
    ]);
    if (!chartRes.ok) return null;
    const chartData = await chartRes.json();
    const chartRows = chartData.tables?.[0]?.rows || [];
    if (!chartRows.length) return null;
    const chartSeries = chartRows.map(([ts, avg]) => ({ timeStamp: new Date(ts), average: Number(avg) }));

    let downtimeIntervals = [];
    if (intervalRes.ok) {
      const intervalData = await intervalRes.json();
      const intervalRows = intervalData.tables?.[0]?.rows || [];
      if (intervalRows.length) {
        const intervalSeries = intervalRows.map(([ts, avg]) => ({ timeStamp: new Date(ts), average: Number(avg) }));
        downtimeIntervals = extractDowntimeIntervals(intervalSeries);
      }
    }
    return { chartSeries, downtimeIntervals };
  } catch { return null; }
}

/**
 * App Insights: 5xx requests per instance per minute.
 * Returns flat array {t, instance, count} — 1-min resolution.
 * Used as high-fidelity replacement for Azure Monitor Http5xx series, so it counts what
 * Http5xx counts — RC_5XX_EXPR — not `success == false`, which also takes in every 4xx
 * and made a site with only 404s read as a 5xx spike (and an unhealthy instance).
 */
async function getFailedRequestsByInstance(appId, credential, range, customStart, customEnd) {
  try {
    const aiToken = await credential.getToken('https://api.applicationinsights.io/.default');
    const { startTime, endTime } = buildTimespan(range, customStart, customEnd);
    const timespan = `${startTime.toISOString()}/${endTime.toISOString()}`;
    const query = `requests
| extend rc=toint(resultCode)
| summarize total=count(), failedCount=countif(${RC_5XX_EXPR}) by cloud_RoleInstance, cloud_RoleName, bin(timestamp, 1m)
| extend healthPct=iif(total>0, round(todouble(total-failedCount)/todouble(total)*100.0, 1), 100.0)
| project timestamp, cloud_RoleInstance, cloud_RoleName, total, failedCount, healthPct
| order by timestamp asc`;
    const res = await fetch(`https://api.applicationinsights.io/v1/apps/${appId}/query`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aiToken.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: withoutLoadTest(query), timespan }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const rows = data.tables?.[0]?.rows || [];
    // rows: [timestamp, cloud_RoleInstance, cloud_RoleName, total, failedCount, healthPct]
    return rows.map(([ts, instance, roleName, total, failedCount, healthPct]) => ({
      t:          new Date(ts).toISOString(),
      instance:   instance ?? 'unknown',
      roleName:   roleName ?? null,
      count:      Number(failedCount) || 0,
      totalCount: Number(total) || 0,
      healthPct:  Math.round(Number(healthPct) * 10) / 10,
    }));
  } catch { return null; }
}

async function getContainerAppTimeSeries(appId, credential, range, customStart, customEnd, gran) {
  try {
    const aiToken = (await credential.getToken('https://api.applicationinsights.io/.default')).token;
    const { startTime, endTime } = buildTimespan(range, customStart, customEnd);
    const timespan = `${startTime.toISOString()}/${endTime.toISOString()}`;
    const bin = isoGranToKql(gran);
    const headers = { Authorization: `Bearer ${aiToken}`, 'Content-Type': 'application/json' };
    const endpoint = `https://api.applicationinsights.io/v1/apps/${appId}/query`;
    // Response time is no longer read from here: it comes from the per-site
    // response breakdown in getRequestInsights, which Container Apps get too.
    const queries = [
      `requests | summarize count=count() by bin(timestamp, ${bin}) | order by timestamp asc`,
      `requests | where toint(resultCode) >= 400 and toint(resultCode) < 500 | summarize count=count() by bin(timestamp, ${bin}) | order by timestamp asc`,
    ];
    const res = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ query: withoutLoadTest(queries.join(';\n')), timespan }) });
    if (!res.ok) return null;
    const data = await res.json();
    if (data.error) return null;
    const tables = data.tables || [];
    const reqRows  = tables[0]?.rows ?? [];
    const h4xRows  = tables[1]?.rows ?? [];
    const requestsSeries = reqRows.map(([t, count]) => ({ t: new Date(t).toISOString(), count: Number(count) }));
    const http4xxSeries  = h4xRows.map(([t, count]) => ({ t: new Date(t).toISOString(), count: Number(count) }));
    return { requestsSeries, http4xxSeries };
  } catch { return null; }
}

// getUserStats lived here: distinct clients per bucket, frontend only, its own HTTP
// call. It is now Group F inside getRequestInsights, which runs per App Insights
// resource — so the API gets the same figures instead of none, at no extra round trip.

/** The App Insights app id for one site of a configured app: the id from Settings, else
 *  looked up through ARM (App Service only — a Container App has no linked resource). */
async function resolveSiteAppId(app, site, token, subscriptionId) {
  const isAppService = app.type === 'appservice';
  if (site === 'api') {
    return app.apiInsightsAppId
      || ((app.apiType || 'appservice') === 'appservice' && isAppService
           ? await findAppInsightsAppId(token, subscriptionId, app.resourceGroup, app.apiName).catch(() => null)
           : null);
  }
  return app.appInsightsAppId
    || (isAppService ? await findAppInsightsAppId(token, subscriptionId, app.resourceGroup, app.name).catch(() => null) : null);
}

/**
 * The App Insights AppId linked to a site, cached for LOOKUP_TTL. The raw lookup reads the
 * app settings and then lists every App Insights component in the subscription, and it
 * used to run on every fetch. Only a found id is kept: a null can just as well be a 401 or
 * 429, and caching that would hide App Insights for the rest of the session.
 */
function findAppInsightsAppId(token, subscriptionId, resourceGroup, appName) {
  return cachedLookup(
    `aiid:${subscriptionId}/${resourceGroup}/${appName}`.toLowerCase(),
    () => lookupAppInsightsAppId(token, subscriptionId, resourceGroup, appName),
  );
}

async function lookupAppInsightsAppId(token, subscriptionId, resourceGroup, appName) {
  try {
    // 1. Try reading app settings for instrumentation key
    let ikey = null;
    try {
      const settingsRes = await fetch(
        `https://management.azure.com/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.Web/sites/${appName}/config/appsettings/list?api-version=2022-03-01`,
        { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}' }
      );
      if (settingsRes.ok) {
        const { properties = {} } = await settingsRes.json();
        ikey = properties['APPINSIGHTS_INSTRUMENTATIONKEY'];
        if (!ikey) {
          const m = (properties['APPLICATIONINSIGHTS_CONNECTION_STRING'] || '').match(/InstrumentationKey=([^;]+)/i);
          if (m) ikey = m[1];
        }
      }
    } catch { /* continue */ }

    // 2. List all App Insights in subscription
    const componentsRes = await fetch(
      `https://management.azure.com/subscriptions/${subscriptionId}/providers/microsoft.insights/components?api-version=2020-02-02`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!componentsRes.ok) return null;
    const { value = [] } = await componentsRes.json();

    // Match by instrumentation key first, then by name (prefer same resource group)
    let component = ikey
      ? value.find(c => c.properties?.InstrumentationKey?.toLowerCase() === ikey.toLowerCase())
      : null;
    if (!component) {
      const rgLower = resourceGroup.toLowerCase();
      component = value.find(c =>
        c.name?.toLowerCase() === appName.toLowerCase() &&
        c.id?.toLowerCase().includes(`/resourcegroups/${rgLower}/`)
      ) || value.find(c => c.name?.toLowerCase() === appName.toLowerCase());
    }
    return component ? component.properties.AppId : null;
  } catch { return null; }
}

module.exports = {
  findAppInsightsAppId,
  getAvailabilityFromAppInsights,
  getContainerAppTimeSeries,
  getFailedRequestsByInstance,
  resolveSiteAppId,
};
