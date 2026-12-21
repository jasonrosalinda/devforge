// Scheduled PageSpeed audits for the tray monitor. Pure; monitorMain runs the check.
// Each check is compared with the previous one using the page's own run verdict, so a
// metric alerts only when the runs separate (a real regression), never on run-to-run noise.
import type { PageSpeedInsightResult } from '@shared/types/pageSpeedInsight.types';
import type { PageSpeedMonitorSettings } from '@/types/settings.types';
import { metricVerdict } from '@/lib/pagespeedRunForensics';
import type { ComparableMetricKey } from '@/lib/pageSpeedUtils';

export const PAGESPEED_DEFAULTS: PageSpeedMonitorSettings = { enabled: false, urls: [], strategies: ['mobile'], runs: 3, everyHours: 24 };
/** metricVerdict needs 3 runs a side; fewer could never alert. */
export const PAGESPEED_MIN_RUNS = 3;

const WATCHED: [ComparableMetricKey, string][] = [['largestContentfulPaint', 'LCP'], ['totalBlockingTime', 'TBT']];

/** Settings with defaults filled and limits applied (stored settings may predate the feature). */
export function pagespeedMonitorConfig(raw: Partial<PageSpeedMonitorSettings> | undefined): PageSpeedMonitorSettings {
  const c = { ...PAGESPEED_DEFAULTS, ...raw };
  return {
    enabled: !!c.enabled,
    urls: (c.urls ?? []).map(u => u.trim()).filter(u => /^https:\/\/\S+$/i.test(u)),
    strategies: (c.strategies ?? []).filter(s => s === 'mobile' || s === 'desktop'),
    runs: Math.min(10, Math.max(PAGESPEED_MIN_RUNS, Math.round(c.runs) || PAGESPEED_MIN_RUNS)),
    everyHours: Math.min(168, Math.max(1, Math.round(c.everyHours) || 24)),
  };
}

export const isPageSpeedDue = (cfg: PageSpeedMonitorSettings, lastRunMs: number | undefined, nowMs: number): boolean =>
  cfg.enabled && cfg.urls.length > 0 && cfg.strategies.length > 0 &&
  (lastRunMs == null || nowMs - lastRunMs >= cfg.everyHours * 3_600_000);

export const baselineKey = (url: string, strategy: string): string => `${strategy}|${url}`;

/** What a baseline needs to keep: the per-run metric values, not the Lighthouse detail. */
export function slimBaseline(r: PageSpeedInsightResult): PageSpeedInsightResult {
  const strip = ({ opportunities: _o, passedAudits: _p, runHistory: _h, fieldData: _f, ...rest }: PageSpeedInsightResult) => rest;
  return { ...strip(r), ...(r.runHistory ? { runHistory: r.runHistory.map(strip) } : {}) };
}

/**
 * Lines for the metrics that really regressed from `prev` to `cur` ("LCP 2.1 s → 3.4 s").
 * No previous check: nothing, the first check only records.
 */
export function pagespeedAlertLines(prev: PageSpeedInsightResult | undefined, cur: PageSpeedInsightResult): string[] {
  if (!prev) return [];
  return WATCHED.flatMap(([key, label]) =>
    metricVerdict(prev, cur, key, 'median').verdict === 'regression'
      ? [`${label} ${prev[key].displayValue} → ${cur[key].displayValue}`]
      : []);
}
