import { describe, expect, it } from 'vitest';
import type { PageSpeedInsightResult, PageSpeedMetrics } from '@shared/types/pageSpeedInsight.types';
import { isPageSpeedDue, pagespeedAlertLines, pagespeedMonitorConfig, slimBaseline } from './pagespeedAlerts';

const m = (ms: number): PageSpeedMetrics => ({ numericValue: ms, displayValue: `${(ms / 1000).toFixed(1)} s`, numericUnit: 'millisecond' });
const run = (lcp: number, tbt = 100): PageSpeedInsightResult => ({
    url: 'https://example.com/', speedIndex: m(1000), largestContentfulPaint: m(lcp), cumulativeLayoutShift: m(0),
    totalBlockingTime: m(tbt), firstContentfulPaint: m(500),
});
const check = (...lcps: number[]): PageSpeedInsightResult => {
    const sorted = [...lcps].sort((a, b) => a - b);
    return { ...run(sorted[Math.floor(sorted.length / 2)]!), runHistory: lcps.map(l => run(l)) };
};

describe('pagespeedMonitorConfig', () => {
    it('fills defaults for settings saved before the feature and enforces 3+ runs and https URLs', () => {
        expect(pagespeedMonitorConfig(undefined)).toMatchObject({ enabled: false, runs: 3, everyHours: 24, strategies: ['mobile'] });
        const c = pagespeedMonitorConfig({ enabled: true, urls: [' https://a.com/ ', 'http://b.com', 'x'], runs: 1, everyHours: 0, strategies: ['desktop'] });
        expect(c.urls).toEqual(['https://a.com/']);
        expect(c.runs).toBe(3);
        expect(c.everyHours).toBe(24);
    });
});

describe('isPageSpeedDue', () => {
    const cfg = pagespeedMonitorConfig({ enabled: true, urls: ['https://a.com/'], everyHours: 6 });
    it('runs first, then once per interval, and never when off or empty', () => {
        expect(isPageSpeedDue(cfg, undefined, 0)).toBe(true);
        expect(isPageSpeedDue(cfg, 0, 6 * 3_600_000 - 1)).toBe(false);
        expect(isPageSpeedDue(cfg, 0, 6 * 3_600_000)).toBe(true);
        expect(isPageSpeedDue({ ...cfg, enabled: false }, undefined, 0)).toBe(false);
        expect(isPageSpeedDue({ ...cfg, urls: [] }, undefined, 0)).toBe(false);
    });
});

describe('pagespeedAlertLines', () => {
    it('only records on the first check', () => {
        expect(pagespeedAlertLines(undefined, check(4000, 4100, 4200))).toEqual([]);
    });
    it('alerts when every run got slower', () => {
        expect(pagespeedAlertLines(check(2000, 2100, 2200), check(3400, 3500, 3600))).toEqual(['LCP 2.1 s → 3.5 s']);
    });
    it('stays quiet on overlapping runs (noise) and on an improvement', () => {
        expect(pagespeedAlertLines(check(2000, 2600, 2300), check(2100, 2500, 2400))).toEqual([]);
        expect(pagespeedAlertLines(check(3400, 3500, 3450), check(2000, 2100, 2050))).toEqual([]);
    });
    it('still compares after the baseline is slimmed for storage', () => {
        const prev = slimBaseline({ ...check(2000, 2100, 2050), opportunities: [] });
        expect(prev.opportunities).toBeUndefined();
        expect(pagespeedAlertLines(prev, check(3400, 3500, 3450))).toHaveLength(1);
    });
});
