import type { CruxMetricKey, PageSpeedFieldData } from '@shared/types/pageSpeedInsight.types';

const KEYS: CruxMetricKey[] = ['LCP', 'INP', 'CLS', 'FCP', 'TTFB'];
const RATING = { FAST: 'good', AVERAGE: 'needs improvement', SLOW: 'poor' } as const;

const CATEGORIES = new Set(['FAST', 'AVERAGE', 'SLOW']);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * Field data as stored, re-checked: it can come from an imported file or an edited History
 * file, so anything malformed is dropped instead of crashing the results table.
 * Keeps null (PSI had none) and undefined (never recorded) apart.
 */
export function asFieldData(v: unknown): PageSpeedFieldData | null | undefined {
    if (v === null) return null;
    if (!v || typeof v !== 'object') return undefined;
    const raw = v as { scope?: unknown; overall?: unknown; metrics?: unknown };
    if (!raw.metrics || typeof raw.metrics !== 'object') return undefined;
    const metrics: PageSpeedFieldData['metrics'] = {};
    for (const key of KEYS) {
        const m = (raw.metrics as Record<string, unknown>)[key] as Partial<PageSpeedFieldData['metrics'][CruxMetricKey]> | undefined;
        if (m && isNum(m.p75) && isNum(m.good) && isNum(m.poor) && CATEGORIES.has(m.category as string)) {
            metrics[key] = { p75: m.p75, category: m.category!, good: m.good, poor: m.poor };
        }
    }
    if (Object.keys(metrics).length === 0) return undefined;
    return {
        scope: raw.scope === 'url' ? 'url' : 'origin',
        metrics,
        ...(CATEGORIES.has(raw.overall as string) ? { overall: raw.overall as PageSpeedFieldData['overall'] } : {}),
    };
}

/** CrUX p75 as people read it: CLS as a score, sub-second times in ms, the rest in seconds. */
export function formatFieldValue(key: CruxMetricKey, p75: number): string {
    if (key === 'CLS') return p75.toFixed(2);
    return p75 < 1000 ? `${Math.round(p75)} ms` : `${(p75 / 1000).toFixed(1)} s`;
}

/** Field data as one block of text for the Claude analysis prompt; '' when never recorded. */
export function fieldDataSummary(stored: unknown): string {
    const fd = asFieldData(stored);
    if (fd === undefined) return '';
    if (fd === null) return 'Real-user data (CrUX): none, too little traffic for this page and its site.';
    const lines = KEYS.flatMap(k => {
        const m = fd.metrics[k];
        return m ? [`- ${k}: p75 ${formatFieldValue(k, m.p75)} (${RATING[m.category]}; ${Math.round(m.good * 100)}% good, ${Math.round(m.poor * 100)}% poor)`] : [];
    });
    return [
        `Real-user data (CrUX, last 28 days, ${fd.scope === 'url' ? 'this page' : 'whole site, page has too little traffic'}). A rolling 28-day window: it does NOT reflect a deploy from the last few weeks, so use it as context for whether real visitors are affected, never as before/after evidence:`,
        ...lines,
    ].join('\n');
}
