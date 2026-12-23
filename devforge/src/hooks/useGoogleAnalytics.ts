import { useEffect, useState } from 'react';
import type { GaReport } from '@shared/types/googleAnalytics.types';
import { gaWindowEnd, type GaTarget } from '@/lib/google-analytics';

export interface GaState {
  report: GaReport | null;
  loading: boolean;
  error: string | null;
}

const IDLE: GaState = { report: null, loading: false, error: null };

/**
 * The GA4 report for one app and window. Does nothing while `enabled` is false, the app has
 * no GA set up, or the window is missing. A recent window end is rounded down to the half
 * hour (see gaWindowEnd), so reloads do not refetch.
 */
export function useGoogleAnalytics(target: GaTarget | null, startMs: number | null, endMs: number | null, enabled = true): GaState {
  const [state, setState] = useState<GaState>(IDLE);
  const sa = target?.serviceAccountJson;
  const propertyId = target?.propertyId;
  const filterDimension = target?.filterDimension;
  const filterValue = target?.filterValue;
  const metric = target?.pageLoadMetric;
  const end = startMs != null && endMs != null ? gaWindowEnd(startMs, endMs) : null;

  useEffect(() => {
    const api = window.electronAPI?.googleAnalytics;
    if (!enabled || !api || !sa || !propertyId || startMs == null || end == null || end <= startMs) {
      setState(IDLE);
      return;
    }
    let live = true;
    // Drop the old report: a Run clicked mid-fetch must not send another window's or app's GA data.
    setState({ report: null, loading: true, error: null });
    api.report({ serviceAccountJson: sa, propertyId, filterDimension, filterValue, pageLoadMetric: metric, startMs, endMs: end })
      .then(res => {
        if (live) setState(res.ok ? { report: res.report, loading: false, error: null } : { report: null, loading: false, error: res.error });
      })
      .catch((err: unknown) => {
        if (live) setState({ report: null, loading: false, error: err instanceof Error ? err.message : String(err) });
      });
    return () => { live = false; };
  }, [enabled, sa, propertyId, filterDimension, filterValue, metric, startMs, end]);

  return state;
}
