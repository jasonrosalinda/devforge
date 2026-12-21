'use strict';

// Entry point for the app health check's Azure Monitor / App Insights fetches. The code lives in
// ./azure-metrics/; this file wires the IPC handler and keeps the exports other modules and tests use.

const { _fetchCache, _lookupCache, setCached } = require('./azure-metrics/cache.cjs');
const { RC_5XX_EXPR, getGranularity, getToken, sqlDbResourceId, summarize } = require('./azure-metrics/common.cjs');
const { findAppInsightsAppId, resolveSiteAppId } = require('./azure-metrics/app-insights.cjs');
const { getPlanInfo } = require('./azure-metrics/monitor-metrics.cjs');
const { browserBlocked, fetchDownstreamFailures, fetchFiveXxRequests, fetchStatusBreakdown, parseDownstreamRows } = require('./azure-metrics/drilldowns.cjs');
const { groupUrlSeries } = require('./azure-metrics/request-insights.cjs');
const { fetchAppMetrics } = require('./azure-metrics/app-metrics.cjs');
const { fetchMonitorMetrics } = require('./azure-metrics/monitor-fetch.cjs');
const handler = require('./azure-metrics/handlers.cjs');
const { siteResourceId: resourceId } = require('./azure-releases.cjs');

handler._getGranularity = getGranularity;
handler._summarize = summarize;
handler._groupUrlSeries = groupUrlSeries;
handler._findAppInsightsAppId = findAppInsightsAppId;
handler._setCached = setCached;
handler._cacheSize = () => _fetchCache.size;
handler._fetchMonitorMetrics = fetchMonitorMetrics;
handler._fetchAppMetrics = fetchAppMetrics;
handler._clearLookups = () => _lookupCache.clear();
handler._fetchFiveXxRequests = fetchFiveXxRequests;
handler._fetchStatusBreakdown = fetchStatusBreakdown;
// Shared with azure-kpi.cjs (Service Scorecard), so both read resources the same way.
handler._getToken = getToken;
handler._resourceId = resourceId;
handler._sqlDbResourceId = sqlDbResourceId;
handler._getPlanInfo = getPlanInfo;
handler._resolveSiteAppId = resolveSiteAppId;
handler._RC_5XX_EXPR = RC_5XX_EXPR;
handler._parseDownstreamRows = parseDownstreamRows;
handler._browserBlocked = browserBlocked;
handler._fetchDownstreamFailures = fetchDownstreamFailures;

module.exports = handler;
