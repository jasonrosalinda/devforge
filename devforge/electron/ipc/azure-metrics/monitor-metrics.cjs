'use strict';

// Azure Monitor (metrics) and ARM reads: instances, replicas, plan, health and availability series.

const { buildTimespan, summarize } = require('./common.cjs');
const { getAvailabilityFromAppInsights } = require('./app-insights.cjs');
// Downtime detection and socket metric names live in azure-signals.cjs so the
// incident report detects outages with the same rules — see that file.
const { extractDowntimeIntervals } = require('../azure-signals.cjs');

async function queryMetric(client, resId, metricName, range, granularity, customStart, customEnd, divisor = 1) {
  const result = await client.queryResource(resId, [metricName], {
    timespan: buildTimespan(range, customStart, customEnd),
    granularity,
    aggregations: ['Average', 'Maximum'],
  });
  const data = result.metrics[0]?.timeseries?.[0]?.data || [];
  if (divisor === 1) return summarize(data);
  const scaled = data.map(d => ({
    ...d,
    average: d.average != null ? d.average / divisor : null,
    maximum: d.maximum != null ? d.maximum / divisor : null,
  }));
  return summarize(scaled);
}

async function getInstances(token, resId, range, gran, customStart, customEnd) {
  const headers = { Authorization: `Bearer ${token}` };
  const res = await fetch(`https://management.azure.com${resId}/instances?api-version=2022-03-01`, { headers });
  if (!res.ok) return [];
  const data = await res.json();

  // Build timespan string for ARM metrics query
  const { startTime, endTime } = buildTimespan(range, customStart, customEnd);
  const timespanStr = `${startTime.toISOString()}/${endTime.toISOString()}`;
  const interval = gran || 'PT5M';

  // healthPctMap: instance name → health % averaged across all buckets in the selected window
  const healthPctMap = {};
  try {
    const hcRes = await fetch(
      `https://management.azure.com${resId}/providers/microsoft.insights/metrics` +
      `?api-version=2023-10-01&metricnames=HealthCheckStatus` +
      `&timespan=${encodeURIComponent(timespanStr)}&interval=${encodeURIComponent(interval)}` +
      `&aggregation=average&$filter=Instance+eq+%27*%27`,
      { headers }
    );
    if (hcRes.ok) {
      const hd = await hcRes.json();
      const timeseries = hd?.value?.[0]?.timeseries ?? [];
      for (const ts of timeseries) {
        const key = ts.metadatavalues?.find(m => m.name?.value === 'instance')?.value?.toLowerCase() ?? '';
        if (!key) continue;
        const vals = (ts.data ?? []).map(d => d.average).filter(v => v != null);
        if (vals.length) {
          const avgHealth = vals.reduce((s, v) => s + v, 0) / vals.length;
          healthPctMap[key] = Math.round(avgHealth * 1000) / 10; // 0–100 %
        }
      }
    }
  } catch { /* ignore */ }

  const seen = new Set();
  const result = [];
  for (const i of (data.value || [])) {
    const props = i.properties ?? {};
    const machineName = props.machineName || i.name || '';
    if (!machineName || seen.has(machineName.toLowerCase())) continue;
    seen.add(machineName.toLowerCase());
    const zone = props.physicalZone || props.availabilityZone || '';
    const state = props.state || '';
    const key = (i.name?.toLowerCase() ?? '');
    const keyMachine = machineName.toLowerCase();
    const healthPct = healthPctMap[key] ?? healthPctMap[keyMachine] ?? null;
    const healthStatus = healthPct != null
      ? (healthPct >= 90 ? 'Healthy' : healthPct >= 50 ? 'Degraded' : 'Unhealthy')
      : (state === 'READY' ? 'Healthy' : state === 'STOPPED' ? 'Stopped' : 'Unknown');
    result.push({ name: machineName, zone, healthStatus, healthPct });
  }
  return result;
}

async function getReplicas(token, resId) {
  const revUrl = `https://management.azure.com${resId}/revisions?api-version=2023-05-01`;
  const revRes = await fetch(revUrl, { headers: { Authorization: `Bearer ${token}` } });
  if (!revRes.ok) return [];
  const revData = await revRes.json();
  const active = (revData.value || []).find(r => r.properties?.active) || revData.value?.[0];
  if (!active) return [];
  const repUrl = `https://management.azure.com${resId}/revisions/${active.name}/replicas?api-version=2023-05-01`;
  const repRes = await fetch(repUrl, { headers: { Authorization: `Bearer ${token}` } });
  if (!repRes.ok) return [];
  const repData = await repRes.json();
  return (repData.value || []).map(r => ({
    name: r.name || '',
    zone: '',
    healthStatus: r.properties?.runningState || 'Unknown',
    healthPct: null,
  }));
}

async function getPlanInfo(token, resId) {
  const url = `https://management.azure.com${resId}?api-version=2022-03-01`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) return null;
  const data = await res.json();
  const farmId = data.properties?.serverFarmId;
  if (!farmId) return null;
  const planRes = await fetch(`https://management.azure.com${farmId}?api-version=2022-03-01`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!planRes.ok) return { farmId, sku: '', cores: 1, memoryMB: 0 };
  const plan = await planRes.json();
  return {
    farmId,
    sku: plan.sku?.name || '',
    cores: plan.sku?.capacity || 1,
    memoryMB: plan.properties?.maximumElasticWorkerCount || 0,
  };
}

async function queryCountMetrics(client, resId, metricNames, range, granularity, customStart, customEnd) {
  const ts = buildTimespan(range, customStart, customEnd);
  let total = 0;
  await Promise.all(metricNames.map(async (name) => {
    try {
      const result = await client.queryResource(resId, [name], { timespan: ts, granularity, aggregations: ['Total'] });
      const data = result.metrics[0]?.timeseries?.[0]?.data || [];
      total += data.reduce((sum, d) => sum + (d.total ?? 0), 0);
    } catch { /* ignore missing metric */ }
  }));
  return { total: Math.round(total) };
}

async function getInstanceHealthSeries(client, resId, range, granularity, customStart, customEnd) {
  const ts = buildTimespan(range, customStart, customEnd);
  try {
    const [reqRes, errRes] = await Promise.all([
      client.queryResource(resId, ['Requests'], {
        timespan: ts, granularity, aggregations: ['Total'],
        filter: "Instance ne 'N/A'",
      }),
      client.queryResource(resId, ['Http5xx'], {
        timespan: ts, granularity, aggregations: ['Total'],
        filter: "Instance ne 'N/A'",
      }),
    ]);

    const reqSeries = reqRes.metrics[0]?.timeseries || [];
    const errSeries = errRes.metrics[0]?.timeseries || [];
if (!reqSeries.length) return null;

    // Build 5xx map: instance -> timestamp -> count
    const errMap = new Map();
    for (const ts_ of errSeries) {
      const name = ts_.metadataValues?.find(m => (m.name?.value ?? m.name)?.toLowerCase() === 'instance')?.value ?? 'unknown';
      const byTime = new Map();
      for (const d of ts_.data || []) {
        const t = d.timeStamp instanceof Date ? d.timeStamp.toISOString() : String(d.timeStamp);
        byTime.set(t, d.total ?? 0);
      }
      errMap.set(name, byTime);
    }

    return reqSeries.map(ts_ => {
      const name = ts_.metadataValues?.find(m => (m.name?.value ?? m.name)?.toLowerCase() === 'instance')?.value ?? 'unknown';
      const errByTime = errMap.get(name) ?? new Map();
      // Buckets with no requests are OMITTED, not scored 100%.
      //
      // Azure returns a data point for every bucket in the timespan for each
      // instance dimension, with `total` absent where the instance served nothing —
      // including every bucket before it was created. Scoring those 100% made all
      // instances look like they existed for the whole window (so scale-out was
      // invisible and first-seen was always the range start), inflated the average
      // for short-lived instances, and — worst — let an instance that was DOWN and
      // therefore serving no traffic read as perfectly healthy.
      //
      // No requests means no request-derived health signal. A gap is the honest
      // answer; the ARM instance list still reports that the instance exists.
      const series = [];
      for (const d of ts_.data || []) {
        const total = d.total ?? 0;
        if (total <= 0) continue;
        const t = d.timeStamp instanceof Date ? d.timeStamp.toISOString() : String(d.timeStamp);
        const failed = errByTime.get(t) ?? 0;
        series.push({ t, v: Math.round((total - failed) / total * 1000) / 10 });
      }
      return { name, series };
    });
  } catch { return null; }
}

async function getInstanceProbeSeries(client, resId, range, granularity, customStart, customEnd) {
  try {
    const result = await client.queryResource(resId, ['HealthCheckStatus'], {
      timespan: buildTimespan(range, customStart, customEnd),
      granularity,
      aggregations: ['Average'],
      filter: "Instance ne 'N/A'",
    });
    const timeseries = result.metrics[0]?.timeseries || [];
    if (!timeseries.length) return null;
    return timeseries.map(ts => {
      const name = ts.metadataValues?.find(m => (m.name?.value ?? m.name)?.toLowerCase() === 'instance')?.value ?? 'unknown';
      const series = (ts.data || []).map(d => ({
        t: d.timeStamp instanceof Date ? d.timeStamp.toISOString() : String(d.timeStamp),
        v: Math.round((d.average ?? 100) * 10) / 10,
      }));
      return { name, series };
    });
  } catch { return null; }
}


function toCountSeries(data) {
  return data.map(d => ({
    t: d.timeStamp instanceof Date ? d.timeStamp.toISOString() : String(d.timeStamp),
    count: Math.round(d.total ?? 0),
  }));
}

async function queryCountSeries(client, resId, metricName, range, granularity, customStart, customEnd) {
  try {
    const ts = buildTimespan(range, customStart, customEnd);
    const result = await client.queryResource(resId, [metricName], { timespan: ts, granularity, aggregations: ['Total'] });
    return toCountSeries(result.metrics[0]?.timeseries?.[0]?.data || []);
  } catch { return null; }
}

/** App Insights per-instance failures summed per minute, preferred over Azure
 *  Monitor's Http5xx series (`fallback`) when there are any. */
function sumFailedByMinute(aiFailedByInstance, fallback) {
  if (!aiFailedByInstance || !aiFailedByInstance.length) return fallback;
  const byMinute = new Map();
  for (const row of aiFailedByInstance) {
    byMinute.set(row.t, (byMinute.get(row.t) ?? 0) + row.count);
  }
  return Array.from(byMinute.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([t, count]) => ({ t, count }));
}

async function queryFailedRequestsSeries(client, resId, range, granularity, customStart, customEnd) {
  return queryCountSeries(client, resId, 'Http5xx', range, granularity, customStart, customEnd);
}



async function getAvailabilityFromAzureMonitor(client, resId, appType, granularity, ts) {
  if (appType === 'appservice') {
    try {
      const hc = await client.queryResource(resId, ['HealthCheckStatus'], {
        timespan: ts, granularity, aggregations: ['Average'],
      });
      const data = hc.metrics[0]?.timeseries?.[0]?.data || [];
      if (data.length) return data;
    } catch {}
    try {
      const [reqRes, errRes] = await Promise.all([
        client.queryResource(resId, ['Requests'], { timespan: ts, granularity, aggregations: ['Total'] }),
        client.queryResource(resId, ['Http5xx'],  { timespan: ts, granularity, aggregations: ['Total'] }),
      ]);
      const reqData = reqRes.metrics[0]?.timeseries?.[0]?.data || [];
      const errData = errRes.metrics[0]?.timeseries?.[0]?.data || [];
      if (reqData.length) return reqData.map((r, i) => ({
        timeStamp: r.timeStamp,
        average: (r.total ?? 0) > 0 ? (1 - (errData[i]?.total ?? 0) / r.total) * 100 : 100,
      }));
    } catch {}
    return [];
  } else {
    try {
      const rr = await client.queryResource(resId, ['RunningReplicas'], {
        timespan: ts, granularity, aggregations: ['Average'],
      });
      return (rr.metrics[0]?.timeseries?.[0]?.data || []).map(d => ({
        timeStamp: d.timeStamp,
        average: (d.average ?? 0) > 0 ? 100 : 0,
      }));
    } catch { return []; }
  }
}

async function getAvailability(client, token, resId, appType, range, granularity, customStart, customEnd, aiAppId, credential) {
  const ts = buildTimespan(range, customStart, customEnd);
  const granMins = granularity === 'PT5M' ? 5 : granularity === 'PT15M' ? 15 : granularity === 'PT1H' ? 60 : 360;

  const rawSeries = await getAvailabilityFromAzureMonitor(client, resId, appType, granularity, ts);
  if (!rawSeries.length) return null;

  const settledSeries = rawSeries.length > 2 ? rawSeries.slice(0, -2) : rawSeries;
  const downPts = settledSeries.filter(d => (d.average ?? 100) < 95).length;
  const downtimeMins = downPts * granMins;
  const pct = Math.round((1 - downPts / settledSeries.length) * 1000) / 10;
  const series = rawSeries.map(d => ({
    t: d.timeStamp instanceof Date ? d.timeStamp.toISOString() : String(d.timeStamp),
    v: Math.round((d.average ?? 100) * 10) / 10,
  }));

  // Use App Insights for accurate interval timestamps when configured
  let downtimeIntervals = extractDowntimeIntervals(settledSeries);
  if (aiAppId && credential && downtimeIntervals.length) {
    const ai = await getAvailabilityFromAppInsights(aiAppId, credential, range, granularity, customStart, customEnd);
    if (ai && ai.downtimeIntervals.length) downtimeIntervals = ai.downtimeIntervals;
  }

  return { pct, downtimeMins, incidents: downtimeIntervals.length, downtimeIntervals, series };
}

module.exports = {
  getAvailability,
  getInstanceHealthSeries,
  getInstanceProbeSeries,
  getInstances,
  getPlanInfo,
  getReplicas,
  queryCountMetrics,
  queryCountSeries,
  queryFailedRequestsSeries,
  queryMetric,
  sumFailedByMinute,
  toCountSeries,
};
