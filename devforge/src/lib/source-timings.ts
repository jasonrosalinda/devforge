// How long each data source behind an App Health Check card took. The main process times
// every handler and pushes { appKey, window, source, ms, cached } beside the result, so no
// result shape changes; the page keeps the ones for the window it is showing.

export interface SourceTiming { ms: number; cached: boolean }
export type SourceTimings = Record<string, Record<string, SourceTiming>>;

export interface TimingEvent {
  appKey: string;
  customStart?: string | null | undefined;
  customEnd?: string | null | undefined;
  source: string;
  ms: number;
  cached: boolean;
}

/** Adds one event when it belongs to the window on screen; otherwise returns `prev` as is. */
export function applyTiming(prev: SourceTimings, e: TimingEvent, window: { start?: string | undefined; end?: string | undefined }): SourceTimings {
  if ((e.customStart ?? undefined) !== window.start || (e.customEnd ?? undefined) !== window.end) return prev;
  if (!e.appKey || !e.source || !Number.isFinite(e.ms)) return prev;
  return { ...prev, [e.appKey]: { ...prev[e.appKey], [e.source]: { ms: e.ms, cached: !!e.cached } } };
}

const fmt = (ms: number) => (ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`);

/** "App Insights 4.2s · Metrics 1.1s · Releases cached", slowest first; '' with none. */
export function formatSourceTimings(t: Record<string, SourceTiming> | undefined): string {
  return Object.entries(t ?? {})
    .sort(([, a], [, b]) => Number(a.cached) - Number(b.cached) || b.ms - a.ms)
    .map(([name, s]) => (s.cached ? `${name} cached` : `${name} ${fmt(s.ms)}`))
    .join(' · ');
}
