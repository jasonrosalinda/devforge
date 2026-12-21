import { describe, it, expect } from 'vitest';
import { buildTrend, migrateConfig, migrateLegacyHistory, MAX_ENTRIES } from './pagespeed-history';

// Snapshots on disk predate every field added since they were written, so a config
// read back has to come out complete — the results table reads these flags directly.
describe('migrateConfig', () => {
    const legacy = { urls: ['https://example.com/'], comparisonMode: true } as never;

    it('defaults the comparison columns for a snapshot saved before the setting existed', () => {
        expect(migrateConfig(legacy).comparisonColumns).toBe('both');
    });

    it('keeps an explicit choice', () => {
        expect(migrateConfig({ ...(legacy as object), comparisonColumns: 'after' } as never).comparisonColumns).toBe('after');
    });

    it('defaults the warm-up run off for a snapshot saved before the setting existed', () => {
        expect(migrateConfig(legacy).warmUpRun).toBe(false);
        expect(migrateConfig({ ...(legacy as object), warmUpRun: true } as never).warmUpRun).toBe(true);
    });

    it('still derives runs from the retired runMode', () => {
        expect(migrateConfig({ ...(legacy as object), runMode: 'average' } as never).runs).toBe(3);
        expect(migrateConfig({ ...(legacy as object), runMode: 'single' } as never).runs).toBe(1);
    });
});

// The move out of localStorage must never lose a saved analysis: the old copy goes only
// once the file holds it.
describe('migrateLegacyHistory', () => {
    const snap = (id: string) => ({ id, savedAt: '2026-01-01T00:00:00Z' }) as never;
    const store = (local: string | null, write: () => Promise<void> = async () => {}) => {
        const calls = { written: [] as unknown[], removed: 0 };
        return {
            calls,
            readLocal: () => local,
            removeLocal: () => { calls.removed++; },
            writeFile: async (entries: unknown[]) => { await write(); calls.written.push(entries); },
        };
    };

    it('copies the old history into an empty file, then drops the old copy', async () => {
        const s = store(JSON.stringify([snap('2'), snap('1')]));
        const out = await migrateLegacyHistory([], s);
        expect(out.map(e => e.id)).toEqual(['2', '1']);
        expect(s.calls.written).toHaveLength(1);
        expect(s.calls.removed).toBe(1);
    });

    it('keeps the old copy and throws when the file write fails', async () => {
        const s = store(JSON.stringify([snap('1')]), async () => { throw new Error('disk full'); });
        await expect(migrateLegacyHistory([], s)).rejects.toThrow('disk full');
        expect(s.calls.removed).toBe(0);
    });

    it('leaves a file that already has entries alone', async () => {
        const s = store(JSON.stringify([snap('old')]));
        const out = await migrateLegacyHistory([snap('new')], s);
        expect(out.map(e => e.id)).toEqual(['new']);
        expect(s.calls.written).toHaveLength(0);
        expect(s.calls.removed).toBe(0);
    });

    it('does nothing when there is no old history or it is unreadable', async () => {
        for (const local of [null, '[]', 'not json', '{"a":1}']) {
            const s = store(local);
            expect(await migrateLegacyHistory([], s)).toEqual([]);
            expect(s.calls.written).toHaveLength(0);
            expect(s.calls.removed).toBe(0);
        }
    });

    it('caps what it carries over at the history limit', async () => {
        const many = Array.from({ length: MAX_ENTRIES + 5 }, (_, i) => snap(String(i)));
        expect(await migrateLegacyHistory([], store(JSON.stringify(many)))).toHaveLength(MAX_ENTRIES);
    });
});

describe('buildTrend', () => {
    const metric = (numericValue: number) => ({ numericValue, displayValue: String(numericValue), numericUnit: 'millisecond' });
    const result = (lcp: number, score?: number) => ({
        url: 'u', speedIndex: metric(1), largestContentfulPaint: metric(lcp), cumulativeLayoutShift: metric(0),
        totalBlockingTime: metric(1), firstContentfulPaint: metric(1),
        errorResponse: { code: 0, message: '' }, ...(score === undefined ? {} : { performanceScore: score }),
    });
    const failed = { ...result(0), errorResponse: { code: 500, message: 'Failed to fetch' } };
    const side = (results1: unknown[], results2: unknown[] = []) =>
        ({ results1, results2, times1: { start: null, end: null }, times2: { start: null, end: null }, auditStart: null, auditEnd: null, analyses: {} });
    const snapshot = (savedAt: string, urls: string[], desktop: ReturnType<typeof side>, compare = false) => ({
        id: savedAt, savedAt,
        config: { urls, comparisonMode: compare, beforeLabel: 'v1', afterLabel: 'v2' },
        desktop, mobile: side([]),
    }) as never;

    it('plots oldest to newest and finds the URL wherever each snapshot listed it', () => {
        const history = [
            snapshot('2026-03-01T00:00:00Z', ['other', 'https://a/'], side([result(9), result(300)])),
            snapshot('2026-01-01T00:00:00Z', ['https://a/'], side([result(100)])),
            snapshot('2026-02-01T00:00:00Z', ['https://b/'], side([result(200)])),
        ];
        expect(buildTrend(history, 'https://a/', 'desktop', 'largestContentfulPaint').map(p => p.value)).toEqual([100, 300]);
    });

    it('gives a comparison snapshot a Before then an After point with their labels', () => {
        const history = [snapshot('2026-01-01T00:00:00Z', ['https://a/'], side([result(100)], [result(80)]), true)];
        expect(buildTrend(history, 'https://a/', 'desktop', 'largestContentfulPaint'))
            .toEqual([{ savedAt: '2026-01-01T00:00:00Z', side: 'v1', value: 100 }, { savedAt: '2026-01-01T00:00:00Z', side: 'v2', value: 80 }]);
    });

    it('skips failed, missing and unmeasured slots instead of plotting them as zero', () => {
        const history = [
            snapshot('2026-01-01T00:00:00Z', ['https://a/'], side([failed])),
            snapshot('2026-01-02T00:00:00Z', ['https://a/'], side([null])),
            snapshot('2026-01-03T00:00:00Z', ['https://a/'], side([false])),
            snapshot('2026-01-04T00:00:00Z', ['https://a/'], side([{ ...result(0), largestContentfulPaint: { numericValue: 0, displayValue: '', numericUnit: '' } }])),
        ];
        expect(buildTrend(history, 'https://a/', 'desktop', 'largestContentfulPaint')).toEqual([]);
    });

    it('plots the performance score only where it was stored', () => {
        const history = [
            snapshot('2026-01-01T00:00:00Z', ['https://a/'], side([result(1)])),
            snapshot('2026-01-02T00:00:00Z', ['https://a/'], side([result(1, 87)])),
        ];
        expect(buildTrend(history, 'https://a/', 'desktop', 'performanceScore').map(p => p.value)).toEqual([87]);
    });
});
