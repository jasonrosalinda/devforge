import type { InvestigationInterpretation, InvestigationMeta } from '@shared/types/app-investigation.types';

/**
 * Finished App Investigation reports, newest first, in a JSON file in userData (main keeps it).
 * It used to be localStorage, but 100 full reports (~15–20 KB each) would crowd the quota every
 * page shares; the old list is moved over once, on first load.
 *
 * Only the report and what is needed to read it back are kept — not the Azure
 * telemetry report, which is large and is re-collected if an RCA is generated from a
 * restored entry. Nothing here is secret: the agent is told never to print one.
 */

const LEGACY_KEY = 'app-investigation:history';
export const MAX_ENTRIES = 100;

export interface InvestigationHistoryEntry {
    id: string;
    at: number;
    query: string;
    interpretation: InvestigationInterpretation;
    report: string;
    meta: Pick<InvestigationMeta, 'repoRoot' | 'branch' | 'head' | 'durationMs' | 'warnings' | 'otherRepoRoot' | 'otherTarget'>;
}

/** A stored entry's meta in the shape the page renders (no per-run token or tool detail). */
export const metaOf = (entry: InvestigationHistoryEntry): InvestigationMeta => ({ ...entry.meta, deniedTools: [] });

const isEntry = (e: any): e is InvestigationHistoryEntry => !!e && typeof e.id === 'string' && typeof e.report === 'string' && !!e.interpretation;

/** The pre-file list in localStorage, [] when none or unreadable. */
export function loadLegacyHistory(): InvestigationHistoryEntry[] {
    try {
        const parsed = JSON.parse(localStorage.getItem(LEGACY_KEY) ?? '[]');
        return Array.isArray(parsed) ? parsed.filter(isEntry) : [];
    } catch {
        return [];
    }
}

/** Writes the whole list. Returns an error message, or undefined when saved. */
export async function persistInvestigations(entries: InvestigationHistoryEntry[]): Promise<string | undefined> {
    try {
        const res = await window.electronAPI.appInvestigation.historySave(entries);
        return res.success ? undefined : `Could not save Recent investigations: ${res.error ?? 'unknown error'}.`;
    } catch (e: any) {
        return `Could not save Recent investigations: ${e?.message ?? e}.`;
    }
}

/**
 * The stored list. With no file yet, the old localStorage list is written to the file and
 * cleared only once that write succeeded, so nothing is lost. Throws when main cannot read.
 */
export async function loadInvestigationHistory(): Promise<{ entries: InvestigationHistoryEntry[]; error?: string | undefined }> {
    const res = await window.electronAPI.appInvestigation.historyLoad();
    if (!res.success) throw new Error(res.error ?? 'Could not read Recent investigations.');
    if (res.entries) return { entries: res.entries.filter(isEntry) };
    const legacy = loadLegacyHistory().slice(0, MAX_ENTRIES);
    if (!legacy.length) return { entries: [] };
    const error = await persistInvestigations(legacy);
    if (!error) try { localStorage.removeItem(LEGACY_KEY); } catch { /* moved; the stale copy is ignored from now on */ }
    return { entries: legacy, error };
}

/** The list with an entry at the top (replacing the same id), trimmed to MAX_ENTRIES. Pure. */
export const withInvestigation = (entries: InvestigationHistoryEntry[], entry: InvestigationHistoryEntry): InvestigationHistoryEntry[] =>
    [entry, ...entries.filter(e => e.id !== entry.id)].slice(0, MAX_ENTRIES);

export const withoutInvestigation = (entries: InvestigationHistoryEntry[], id: string): InvestigationHistoryEntry[] =>
    entries.filter(e => e.id !== id);

const sectionOf = (report: string, heading: string) =>
    new RegExp(`^## ${heading}[^\\n]*\\n([\\s\\S]*?)(?=^#{1,2} |(?![\\s\\S]))`, 'm').exec(report)?.[1] ?? '';
// The commit shapes the citation check verifies: 7–12 or 40 hex with a letter, in backticks.
const CITED_SHA = /`(?=[0-9a-f]*[a-f])([0-9a-f]{7,12}|[0-9a-f]{40})`/g;
const HEX = /^[0-9a-f]{4,40}$/;

/**
 * Entries matching every word of `query` (case-insensitive) in the app (key or label), the
 * description, the question, Summary or Root Cause, or that cite a commit starting with it.
 * A full SHA also finds a report that cites its short form. Pure.
 */
export function searchInvestigations(
    entries: InvestigationHistoryEntry[], query: string, labelOf: (appKey: string) => string = k => k,
): InvestigationHistoryEntry[] {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return entries;
    return entries.filter(e => {
        const text = [e.interpretation.appKey, labelOf(e.interpretation.appKey), e.query, e.interpretation.question,
            sectionOf(e.report, 'Summary'), sectionOf(e.report, 'Root Cause')].join('\n').toLowerCase();
        const shas = [...e.report.matchAll(CITED_SHA)].map(m => m[1]!);
        return terms.every(t => text.includes(t) || (HEX.test(t) && shas.some(s => s.startsWith(t) || t.startsWith(s))));
    });
}

export const MAX_EARLIER = 3;
const EARLIER_REPORT_CHARS = 20000;

/**
 * Past investigations of the same app for the agent, newest first, so a recurring cause is
 * called recurring. An entry whose window overlaps this one is left out: a re-run of the
 * same incident would otherwise anchor on its own earlier conclusion. Pure.
 */
export function earlierInvestigations(
    entries: InvestigationHistoryEntry[], appKey: string, window: { startMs: number; endMs: number },
): Array<{ startMs: number; endMs: number; question: string; report: string }> {
    return entries
        .filter(e => e.interpretation?.appKey === appKey
            && (e.interpretation.endMs <= window.startMs || e.interpretation.startMs >= window.endMs)
            // Reports from before 11 Nov 2026 were written without Restarts, SNAT and the fixed
            // detector, and some concluded "not captured": they are not fed back as context.
            && /^## Evidences\b/m.test(e.report))
        .slice(0, MAX_EARLIER)
        .map(e => ({
            startMs: e.interpretation.startMs, endMs: e.interpretation.endMs,
            question: e.interpretation.question, report: e.report.slice(0, EARLIER_REPORT_CHARS),
        }));
}
