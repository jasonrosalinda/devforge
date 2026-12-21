import { describe, it, expect } from 'vitest';
import { parseFieldData, parseToPageSpeedInsightResult } from './pageSpeedAuditParser';

// Lighthouse's `checklist` detail type (and friends) hand back `items` as an
// object map, not an array. Capping must not assume an array — a throw here
// kills the whole run, not just the one audit.
describe('parseToPageSpeedInsightResult details capping', () => {
    const objectItems: Record<string, unknown> = {};
    for (let i = 0; i < 50; i++) objectItems[`check-${i}`] = { label: `Check ${i}`, value: true };

    it('survives non-array details.items', () => {
        const audits = {
            'some-insight': {
                title: 'Some insight',
                score: 0,
                scoreDisplayMode: 'metricSavings',
                details: { type: 'checklist', items: objectItems as never },
            },
        };

        const result = parseToPageSpeedInsightResult('https://example.com', audits);

        const audit = result.opportunities?.find(o => o.auditKey === 'some-insight');
        expect(audit).toBeDefined();
        expect(audit?.details?.items).toBe(objectItems);
        expect(audit?.details?.itemsTruncated).toBeUndefined();
    });

    it('still caps array details.items', () => {
        const items = Array.from({ length: 50 }, (_, i) => ({ transferSize: i }));
        const audits = {
            'network-requests': {
                title: 'Network requests',
                score: null,
                scoreDisplayMode: 'informative',
                details: { type: 'table', items },
            },
        };

        const result = parseToPageSpeedInsightResult('https://example.com', audits);
        const audit = result.opportunities?.find(o => o.auditKey === 'network-requests');

        expect(audit?.details?.items).toHaveLength(40);
        expect(audit?.details?.itemsTruncated).toBe(true);
        expect(audit?.details?.itemCount).toBe(50);
    });
});

describe('parseFieldData', () => {
    const dist = (good: number, poor: number) => [{ proportion: good }, { proportion: 1 - good - poor }, { proportion: poor }];
    const page = {
        overall_category: 'AVERAGE',
        metrics: {
            LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2600, category: 'AVERAGE', distributions: dist(0.7, 0.1) },
            INTERACTION_TO_NEXT_PAINT: { percentile: 180, category: 'FAST', distributions: dist(0.8, 0.05) },
            CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 5, category: 'FAST', distributions: dist(0.9, 0.02) },
            FIRST_INPUT_DELAY_MS: { percentile: 10, category: 'FAST' },
            NONE_METRIC: { percentile: 1, category: 'NONE' },
        },
    };

    it('reads the page data, CLS divided by 100, and drops FID', () => {
        const fd = parseFieldData(page, undefined)!;
        expect(fd.scope).toBe('url');
        expect(fd.overall).toBe('AVERAGE');
        expect(fd.metrics.LCP).toEqual({ p75: 2600, category: 'AVERAGE', good: 0.7, poor: 0.1 });
        expect(fd.metrics.INP?.p75).toBe(180);
        expect(fd.metrics.CLS?.p75).toBe(0.05);
        expect(Object.keys(fd.metrics).sort()).toEqual(['CLS', 'INP', 'LCP']);
    });

    it('falls back to the origin when the page has no data', () => {
        expect(parseFieldData({ metrics: {} }, page)?.scope).toBe('origin');
        expect(parseFieldData(undefined, page)?.scope).toBe('origin');
    });

    it('marks origin data PSI returned in place of the page as origin', () => {
        expect(parseFieldData({ ...page, origin_fallback: true }, undefined)?.scope).toBe('origin');
    });

    it('is null when PSI has no usable field data', () => {
        expect(parseFieldData(undefined, undefined)).toBeNull();
        expect(parseFieldData({ metrics: { X: { percentile: 1, category: 'NONE' } } }, undefined)).toBeNull();
    });
});
