import { useState, useEffect } from 'react';

export interface UptimeRobotLog {
  type: number;   // 1=down, 2=up, 98=started, 99=paused
  datetime: number; // unix seconds
  duration: number; // seconds
  reason?: { code: number; detail: string };
}

export interface UptimeRobotMonitor {
  id: number;
  friendly_name: string;
  url: string;
  status: number; // 0=paused,1=not_checked,2=up,8=seems_down,9=down
  logs: UptimeRobotLog[];
  /** Uptime % for the requested custom range ("99.94"), when one was asked for. */
  custom_uptime_ranges?: string;
}

/** One getMonitors call, logs narrowed to [rangeStart, rangeEnd]. Rejects with the
 *  API's own message on a non-ok reply. Shared by the card hook and the background
 *  monitor, which has no React. `uptimeOnly` asks UptimeRobot for the exact uptime %
 *  over the range instead of logs, which cap at 50 and can truncate a month. */
export async function fetchUptimeRobotMonitors(
  apiKey: string,
  monitorIds: string[],
  rangeStart?: string,
  rangeEnd?: string,
  uptimeOnly = false,
): Promise<UptimeRobotMonitor[]> {
  const startUnix = rangeStart ? Math.floor(new Date(rangeStart).getTime() / 1000) : undefined;
  const endUnix   = rangeEnd   ? Math.floor(new Date(rangeEnd).getTime()   / 1000) : undefined;

  const params: Record<string, string> = {
    api_key: apiKey,
    format: 'json',
    logs: uptimeOnly ? '0' : '1',
    logs_limit: '50',
    monitors: monitorIds.join('-'),
  };
  if (uptimeOnly && startUnix && endUnix) params['custom_uptime_ranges'] = `${startUnix}_${endUnix}`;
  if (startUnix) params['logs_start_time'] = String(startUnix);
  if (endUnix)   params['logs_end_time']   = String(endUnix);

  const r = await fetch('https://api.uptimerobot.com/v2/getMonitors', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  const data = await r.json();
  if (data.stat !== 'ok') throw new Error(data.error?.message ?? 'Request failed');
  const result = (data.monitors ?? []) as UptimeRobotMonitor[];
  if (startUnix || endUnix) {
    for (const mon of result) {
      mon.logs = (mon.logs ?? []).filter(l =>
        (!startUnix || l.datetime + l.duration >= startUnix) &&
        (!endUnix   || l.datetime <= endUnix)
      );
    }
  }
  return result;
}

export function useUptimeRobotMonitor(
  apiKey: string | undefined,
  monitorIds: string[] | undefined,
  rangeStart?: string,
  rangeEnd?: string,
) {
  const [monitors, setMonitors] = useState<UptimeRobotMonitor[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** How long the last fetch took, for App Health Check's per-source timings. */
  const [ms, setMs] = useState<number | null>(null);

  const idsKey = monitorIds?.join(',');

  useEffect(() => {
    if (!apiKey || !monitorIds?.length) { setMonitors([]); setError(null); setMs(null); return; }
    let cancelled = false;
    setLoading(true);
    setError(null);
    setMs(null);
    const t0 = performance.now();

    fetchUptimeRobotMonitors(apiKey, monitorIds, rangeStart, rangeEnd)
      .then(result => { if (!cancelled) { setMonitors(result); setMs(performance.now() - t0); } })
      .catch(e => { if (!cancelled) setError(e.message); })
      .finally(() => { if (!cancelled) setLoading(false); });

    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [apiKey, idsKey, rangeStart, rangeEnd]);

  return { monitors, loading, error, ms };
}
