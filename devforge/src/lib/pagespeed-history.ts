import type { PageSpeedConfiguration, PageSpeedInsightResult, PageSpeedStrategy } from '@shared/types/pageSpeedInsight.types';
import { allRunsFailed, metricMeasured } from '@/lib/pageSpeedUtils';
import { isElectron } from '@/lib/environment';

const HISTORY_KEY = 'pagespeed:history';
export const MAX_ENTRIES = 50;

// Serialized audit slot. A saved run never holds `null` (loading) — `undefined`
// slots become `null` through JSON, and restore maps them back to `undefined`.
export type SerializedAuditSlot = PageSpeedInsightResult | false | null;

export interface SerializedTimes {
    start: string | null;
    end: string | null;
}

export interface StrategySnapshot {
    results1: SerializedAuditSlot[];
    results2: SerializedAuditSlot[];
    times1: SerializedTimes;
    times2: SerializedTimes;
    auditStart: string | null;
    auditEnd: string | null;
    analyses: Record<number, { status: 'running' | 'done' | 'error'; markdown: string; error: string | null }>;
}

export interface PageSpeedHistorySnapshot {
    id: string;
    savedAt: string; // ISO
    config: PageSpeedConfiguration; // stored without apiKey
    desktop: StrategySnapshot;
    mobile: StrategySnapshot;
    // Page-level Claude analysis (Desktop + Mobile combined); absent on older entries.
    pageAnalysis?: { markdown: string } | null;
    // Full Assessment — the repository investigation. Expensive to regenerate, so the
    // report is kept; the repo path deliberately is NOT, so an exported snapshot never
    // carries someone's local directory layout.
    pageDeepDive?: { markdown: string; beforeRef: string; afterRef: string } | null;
}

// Entries saved before runs/aggregation replaced runMode carry the old shape.
// Map the retired `runMode` onto the current fields so a restore never yields
// an undefined run count.
export type LegacyConfig = PageSpeedConfiguration & { runMode?: 'single' | 'average'; concurrency?: number };

export function migrateConfig(config: LegacyConfig): PageSpeedConfiguration {
    const { runMode, concurrency, ...rest } = config;
    void concurrency; // destructured only to strip the retired field
    return {
        ...rest,
        runs: rest.runs ?? (runMode === 'average' ? 3 : 1),
        aggregation: rest.aggregation ?? 'average',
        warmUpRun: rest.warmUpRun ?? false,
        comparisonColumns: rest.comparisonColumns ?? 'both',
    };
}

// `runHistory` is most of a snapshot's bytes, and most of that is `details.items`.
// Only one run contributes `opportunities` to the aggregate and to the evidence diff
// (the one whose fetchTime the aggregate kept), so every other run can shed its
// detail tables. Titles, scores and savings survive — only the per-resource rows of
// the non-representative runs are dropped.
export function slimForStorage(slot: SerializedAuditSlot): SerializedAuditSlot {
    if (!slot || typeof slot !== 'object' || !slot.runHistory?.length) return slot;
    const keepIdx = slot.runHistory.findIndex(r => r.fetchTime === slot.fetchTime);
    return {
        ...slot,
        runHistory: slot.runHistory.map((run, i) => i === keepIdx ? run : {
            ...run,
            ...(run.opportunities
                ? { opportunities: run.opportunities.map(({ details, ...rest }) => rest) }
                : {}),
        }),
    };
}

// ─── Storage ──────────────────────────────────────────────────────────────────
// History lives in a JSON file in userData (main process). It used to live in
// localStorage under HISTORY_KEY, whose ~5 MB quota is what capped it at 25.

export interface LegacyHistoryStore {
    readLocal: () => string | null;
    removeLocal: () => void;
    writeFile: (entries: PageSpeedHistorySnapshot[]) => Promise<void>;
}

/**
 * One-time move of the old localStorage history into the file. Runs only while the file is
 * empty, and drops the localStorage copy only after the file write succeeded, so a failed
 * write leaves it there for the next attempt. A write failure throws: carrying on would let
 * the next save write a file without those entries.
 */
export async function migrateLegacyHistory(
    fileEntries: PageSpeedHistorySnapshot[],
    store: LegacyHistoryStore,
): Promise<PageSpeedHistorySnapshot[]> {
    if (fileEntries.length) return fileEntries;
    let legacy: unknown;
    try { legacy = JSON.parse(store.readLocal() || '[]'); } catch { return fileEntries; }
    if (!Array.isArray(legacy) || legacy.length === 0) return fileEntries;
    const entries = (legacy as PageSpeedHistorySnapshot[]).slice(0, MAX_ENTRIES);
    await store.writeFile(entries);
    store.removeLocal();
    return entries;
}

const api = () => {
    if (!isElectron()) throw new Error('History needs the devForge desktop app.');
    return window.electronAPI.pagespeedInsight;
};

async function writeFile(entries: PageSpeedHistorySnapshot[]): Promise<void> {
    const res = await api().historyWrite({ entries });
    if (!res.success) throw new Error(res.error ?? 'History could not be saved.');
}

const legacyStore: LegacyHistoryStore = {
    readLocal: () => { try { return localStorage.getItem(HISTORY_KEY); } catch { return null; } },
    removeLocal: () => { try { localStorage.removeItem(HISTORY_KEY); } catch { /* nothing left to lose */ } },
    writeFile,
};

async function readEntries(): Promise<{ entries: PageSpeedHistorySnapshot[]; recoveredTo?: string }> {
    const res = await api().historyRead();
    if (!res.success) throw new Error(res.error ?? 'History could not be read.');
    const entries = await migrateLegacyHistory((res.entries ?? []) as PageSpeedHistorySnapshot[], legacyStore);
    return {
        entries: entries.map(s => ({ ...s, config: migrateConfig(s.config) })),
        ...(res.recoveredTo ? { recoveredTo: res.recoveredTo } : {}),
    };
}

// Every read-modify-write runs one after another, so two quick deletes can't each write
// back a list that still holds the other's entry.
let chain: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = chain.then(fn, fn);
    chain = run.catch(() => undefined);
    return run;
}

/** Throws when the file can't be read; `recoveredTo` names where an unreadable file was moved. */
export function loadHistory(): Promise<{ entries: PageSpeedHistorySnapshot[]; recoveredTo?: string }> {
    return serial(readEntries);
}

// Returns the new list plus whatever went wrong. A silently dropped save looks
// identical to a successful one, which is how a full history quietly ate runs.
export function saveSnapshot(snapshot: PageSpeedHistorySnapshot): Promise<{ entries?: PageSpeedHistorySnapshot[]; error?: string }> {
    return serial(async () => {
        try {
            const { entries } = await readEntries();
            const next = [snapshot, ...entries.filter(s => s.id !== snapshot.id)].slice(0, MAX_ENTRIES);
            await writeFile(next);
            return { entries: next };
        } catch (err) {
            return { error: err instanceof Error ? err.message : String(err) };
        }
    });
}

export function deleteSnapshot(id: string): Promise<PageSpeedHistorySnapshot[]> {
    return serial(async () => {
        const next = (await readEntries()).entries.filter(s => s.id !== id);
        await writeFile(next);
        return next;
    });
}

export function clearHistory(): Promise<void> {
    return serial(async () => {
        await writeFile([]);
        // An empty file would re-run the migration, so a leftover old copy must go too.
        legacyStore.removeLocal();
    });
}

// ─── Trend ────────────────────────────────────────────────────────────────────

export type TrendMetric = 'performanceScore' | 'speedIndex' | 'largestContentfulPaint' | 'cumulativeLayoutShift' | 'totalBlockingTime' | 'firstContentfulPaint';

export interface TrendPoint {
    savedAt: string;
    /** Comparison snapshots only: the side's label ("v3.14.0", "Before"). */
    side?: string;
    value: number;
}

function trendValue(slot: SerializedAuditSlot | undefined, metric: TrendMetric): number | null {
    // A failed run has zeroed metrics; plotted, it would read as a big improvement.
    if (!slot || allRunsFailed(slot)) return null;
    if (metric === 'performanceScore') return typeof slot.performanceScore === 'number' ? slot.performanceScore : null;
    return metricMeasured(slot[metric]) ? slot[metric].numericValue : null;
}

/**
 * One metric for one URL and strategy across saved snapshots, oldest first. A comparison
 * snapshot gives up to two points, Before then After. The URL is looked up per snapshot
 * because each one stores its results by position in its own URL list.
 */
export function buildTrend(
    snapshots: PageSpeedHistorySnapshot[],
    url: string,
    strategy: PageSpeedStrategy,
    metric: TrendMetric,
): TrendPoint[] {
    return [...snapshots]
        .sort((a, b) => a.savedAt.localeCompare(b.savedAt))
        .flatMap(s => {
            const i = s.config.urls.indexOf(url);
            if (i === -1) return [];
            const { results1, results2 } = s[strategy];
            const sides: Array<[SerializedAuditSlot | undefined, string | undefined]> = s.config.comparisonMode
                ? [[results1[i], s.config.beforeLabel || 'Before'], [results2[i], s.config.afterLabel || 'After']]
                : [[results1[i], undefined]];
            return sides.flatMap(([slot, side]) => {
                const value = trendValue(slot, metric);
                return value === null ? [] : [{ savedAt: s.savedAt, ...(side ? { side } : {}), value }];
            });
        });
}
