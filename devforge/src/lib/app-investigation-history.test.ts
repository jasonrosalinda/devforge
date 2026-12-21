// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    MAX_ENTRIES, earlierInvestigations, loadInvestigationHistory, loadLegacyHistory, searchInvestigations, withInvestigation, withoutInvestigation,
    type InvestigationHistoryEntry,
} from './app-investigation-history';

const entry = (id: string): InvestigationHistoryEntry => ({
    id,
    at: Number(id.replace(/\D/g, '')) || 0,
    query: `query ${id}`,
    interpretation: {
        appKey: 'prdmeduapp', target: 'app', startMs: 1, endMs: 2, windowSource: 'page', category: 'errors', symptoms: [], question: 'q',
    },
    report: '## Summary\nx',
    meta: { repoRoot: 'C:/r', branch: 'main', head: 'abc', warnings: [] },
});

describe('app-investigation-history list', () => {
    it('keeps newest first, replaces the same id and caps the list at 100', () => {
        expect(MAX_ENTRIES).toBe(100);
        let all: InvestigationHistoryEntry[] = [];
        for (let i = 0; i < MAX_ENTRIES + 5; i++) all = withInvestigation(all, entry(`e${i}`));
        expect(all).toHaveLength(MAX_ENTRIES);
        expect(all[0]!.id).toBe(`e${MAX_ENTRIES + 4}`);

        all = withInvestigation(all, { ...entry('e10'), query: 'updated' });
        expect(all[0]).toMatchObject({ id: 'e10', query: 'updated' });
        expect(all.filter(e => e.id === 'e10')).toHaveLength(1);
    });

    it('deletes by id', () => {
        expect(withoutInvestigation([entry('a'), entry('b')], 'a').map(e => e.id)).toEqual(['b']);
    });
});

describe('loadInvestigationHistory (userData file, one-time move from localStorage)', () => {
    const KEY = 'app-investigation:history';
    let file: unknown[] | null;
    let saveOk: boolean;
    const historySave = vi.fn(async (entries: unknown[]) => { if (saveOk) file = entries; return saveOk ? { success: true } : { success: false, error: 'disk full' }; });
    beforeEach(() => {
        localStorage.clear();
        file = null;
        saveOk = true;
        historySave.mockClear();
        vi.stubGlobal('electronAPI', { appInvestigation: { historyLoad: async () => ({ success: true, entries: file }), historySave } });
    });
    afterEach(() => vi.unstubAllGlobals());

    it('reads the file and ignores malformed entries, without touching localStorage', async () => {
        file = [{ id: 1 }, entry('f1')];
        localStorage.setItem(KEY, JSON.stringify([entry('old')]));
        expect((await loadInvestigationHistory()).entries.map(e => e.id)).toEqual(['f1']);
        expect(historySave).not.toHaveBeenCalled();
    });

    it('moves the old localStorage list into the file once, then clears it', async () => {
        localStorage.setItem(KEY, JSON.stringify([entry('a'), entry('b')]));
        const r = await loadInvestigationHistory();
        expect(r).toEqual({ entries: [entry('a'), entry('b')], error: undefined });
        expect(file).toEqual([entry('a'), entry('b')]);
        expect(localStorage.getItem(KEY)).toBeNull();
        expect((await loadInvestigationHistory()).entries).toHaveLength(2);
        expect(historySave).toHaveBeenCalledTimes(1);
    });

    it('keeps the localStorage list when the move fails, so nothing is lost', async () => {
        localStorage.setItem(KEY, JSON.stringify([entry('a')]));
        saveOk = false;
        const r = await loadInvestigationHistory();
        expect(r.entries.map(e => e.id)).toEqual(['a']);
        expect(r.error).toContain('disk full');
        expect(loadLegacyHistory().map(e => e.id)).toEqual(['a']);
    });

    it('starts empty with nothing to move, and survives corrupt localStorage', async () => {
        localStorage.setItem(KEY, '{not json');
        expect((await loadInvestigationHistory()).entries).toEqual([]);
        expect(historySave).not.toHaveBeenCalled();
    });

    it('throws when main cannot read the file, so the page does not overwrite it', async () => {
        vi.stubGlobal('electronAPI', { appInvestigation: { historyLoad: async () => ({ success: false, error: 'EACCES' }), historySave } });
        await expect(loadInvestigationHistory()).rejects.toThrow('EACCES');
    });
});

describe('searchInvestigations', () => {
    const report = (summary: string, root: string, extra = '') =>
        `## Summary\n${summary}\n\n## Evidences\n- pool exhausted\n\n## Code Suspects\n| a | b | \`3f9c2ab\` |\n\n## Root Cause\n${root}\n${extra}\n# RCA Report: x\nredis timeout`;
    const e = (id: string, appKey: string, question: string, rep: string, query = ''): InvestigationHistoryEntry => ({
        ...entry(id), query, report: rep, interpretation: { ...entry(id).interpretation, appKey, question },
    });
    const list = [
        e('a', 'prdmeduapp', 'Why did checkout 500?', report('SQL timeouts after the deploy.', '- **Cause:** connection leak')),
        e('b', 'prdmspapp', 'Why was login slow?', report('Slow login pages.', '- **Cause:** CPU saturation'), 'MSP login crawled at 9am'),
    ];
    const label = (k: string) => (k === 'prdmeduapp' ? 'MEDU' : 'MSP');
    const ids = (q: string) => searchInvestigations(list, q, label).map(x => x.id);

    it('returns everything for an empty query', () => expect(ids('  ')).toEqual(['a', 'b']));
    it('matches the app key or its label, case-insensitively', () => {
        expect(ids('medu')).toEqual(['a']);
        expect(ids('prdmspapp')).toEqual(['b']);
    });
    it('matches the question, the description, Summary and Root Cause', () => {
        expect(ids('checkout')).toEqual(['a']);
        expect(ids('9am')).toEqual(['b']);
        expect(ids('sql timeouts')).toEqual(['a']);
        expect(ids('saturation')).toEqual(['b']);
    });
    it('needs every word to match', () => expect(ids('medu saturation')).toEqual([]));
    it('does not match text outside those sections (Evidences, the RCA part)', () => {
        expect(ids('exhausted')).toEqual([]);
        expect(ids('redis')).toEqual([]);
    });
    it('matches a cited commit by prefix, and a full SHA finds its short form', () => {
        expect(ids('3f9c')).toEqual(['a', 'b']);
        expect(ids('3f9c2ab0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6')).toEqual(['a', 'b']);
        expect(ids('3f9d')).toEqual([]);
    });
});

describe('earlierInvestigations', () => {
    const H = 3600_000;
    const entry = (id: string, appKey: string, startMs: number, endMs: number): InvestigationHistoryEntry => ({
        id, at: endMs, query: id, report: `## Summary\n${id}\n\n## Evidences\n- x`,
        interpretation: { appKey, target: 'app', startMs, endMs, windowSource: 'page', category: 'errors', symptoms: [], question: `why ${id}` },
        meta: { repoRoot: 'r', branch: 'b', head: 'h', warnings: [] },
    });

    it('takes the newest three of the same app and leaves out any overlapping this window', () => {
        const now = { startMs: 100 * H, endMs: 102 * H };
        const list = [
            entry('rerun', 'medu', 101 * H, 103 * H),   // overlaps: a re-run of this incident
            entry('a', 'medu', 90 * H, 91 * H),
            entry('msp', 'msp', 80 * H, 81 * H),
            entry('b', 'medu', 70 * H, 71 * H),
            entry('c', 'medu', 60 * H, 61 * H),
            entry('d', 'medu', 50 * H, 51 * H),
        ];
        const out = earlierInvestigations(list, 'medu', now);
        expect(out.map(e => e.question)).toEqual(['why a', 'why b', 'why c']);
        expect(out[0]).toEqual({ startMs: 90 * H, endMs: 91 * H, question: 'why a', report: '## Summary\na\n\n## Evidences\n- x' });
    });

    it('leaves out reports from before the Evidences format, whose conclusions predate the fixes', () => {
        const old = { ...entry('old', 'medu', 10 * H, 11 * H), report: '## Summary\nRestarts not captured.\n\n## Azure Evidence\n- x' };
        expect(earlierInvestigations([old], 'medu', { startMs: 100 * H, endMs: 101 * H })).toEqual([]);
    });
});
