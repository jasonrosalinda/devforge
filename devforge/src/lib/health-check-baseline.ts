// "Compare with": the same window a day or a week earlier, drawn faintly under the live
// lines. Same clock time, so the daily traffic shape cancels out (the rule App
// Investigation's Compared With Normal uses).

import type { AppMetrics } from '@shared/types/azureMetrics.types';

export type CompareWith = 'off' | 'day' | 'week';

/** One card's baseline: the monitor fetch for the shifted window (1-minute CPU, memory, FE/API 5xx). */
export interface CardBaseline { label: string; offsetMs: number; metrics: AppMetrics }

export const COMPARE_OPTIONS: { value: CompareWith; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'day', label: 'Yesterday' },
  { value: 'week', label: 'Last week' },
];

const DAY_MS = 24 * 3600 * 1000;
export const COMPARE_OFFSET_MS: Record<Exclude<CompareWith, 'off'>, number> = { day: DAY_MS, week: 7 * DAY_MS };
export const COMPARE_LABEL: Record<Exclude<CompareWith, 'off'>, string> = { day: 'yesterday', week: 'last week' };

/**
 * The baseline is read through the monitor's 1-minute fetch, and 1-minute data is capped at
 * 24 h on this page, so a longer range has no baseline (which also keeps "yesterday" from
 * overlapping the window itself).
 */
export const COMPARE_MAX_SPAN_MS = DAY_MS;

/** The shifted window, or null when comparing is off or the range is longer than a day. */
export function baselineWindow(startMs: number, endMs: number, compare: CompareWith): { startMs: number; endMs: number; offsetMs: number } | null {
  if (compare === 'off' || !(endMs > startMs) || endMs - startMs > COMPARE_MAX_SPAN_MS) return null;
  const offsetMs = COMPARE_OFFSET_MS[compare];
  return { startMs: startMs - offsetMs, endMs: endMs - offsetMs, offsetMs };
}

const PAD_MS = 30 * 60_000;

/**
 * The window to fetch for a baseline: the shifted window widened to 30-minute boundaries,
 * so an Auto reload that moves the window a minute keeps the same fetch (the extra points
 * fall outside every chart bucket and are ignored). The baseline is history, so it never changes.
 */
export function baselineFetchWindow(win: { startMs: number; endMs: number }): { startMs: number; endMs: number } {
  return {
    startMs: Math.floor(win.startMs / PAD_MS) * PAD_MS,
    endMs: Math.ceil(win.endMs / PAD_MS) * PAD_MS + PAD_MS,
  };
}

/** A chart's bucket width: the smallest gap, since `summarize … by bin()` drops empty buckets
 *  and the first gap can span several. One minute with fewer than two points. */
export function bucketStepMs(series: ReadonlyArray<{ t: string }>): number {
  let min = Infinity;
  for (let i = 1; i < series.length; i++) {
    const gap = Date.parse(series[i]!.t) - Date.parse(series[i - 1]!.t);
    if (gap > 0 && gap < min) min = gap;
  }
  return Number.isFinite(min) ? min : 60_000;
}

/**
 * For each chart bucket starting at `times[i]`, the baseline points that fall in
 * [t - offset, t - offset + step), reduced by `reduce` (null when none fall there). Both
 * lists ascending; the baseline is finer-grained (1 minute) than or equal to the chart.
 */
export function alignBaseline<P extends { t: string }>(
  times: readonly string[],
  points: readonly P[] | null | undefined,
  offsetMs: number,
  stepMs: number,
  reduce: (pts: P[]) => number | null,
): (number | null)[] {
  const pts = points ?? [];
  const ms = pts.map(p => Date.parse(p.t));
  let i = 0;
  return times.map(t => {
    const lo = Date.parse(t) - offsetMs, hi = lo + stepMs;
    while (i < ms.length && ms[i]! < lo) i++;
    const bucket: P[] = [];
    for (let j = i; j < ms.length && ms[j]! < hi; j++) bucket.push(pts[j]!);
    return bucket.length ? reduce(bucket) : null;
  });
}

export const maxOf = (key: 'm' | 'v') => (pts: Array<{ m?: number; v?: number }>): number | null => {
  const vals = pts.map(p => p[key]).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  return vals.length ? Math.max(...vals) : null;
};

export const sumCount = (pts: Array<{ count: number }>): number => pts.reduce((s, p) => s + (Number(p.count) || 0), 0);
