// @vitest-environment happy-dom
import { describe, it, expect, beforeEach } from 'vitest';
import { buildDraft, canRestore, clearDraft, draftKey, loadDraft, restoreDraft, saveDraft } from './runbook-draft';
import { colIndex, insertRow, parseRunbookStorage, serializeRunbookDoc, setCell, type EditDoc } from './runbook-model';
import { diffRunbook } from './runbook-diff';
import { RUNBOOK_STORAGE } from './runbook-storage.fixture';

const URL = 'https://x.atlassian.net/wiki/spaces/S/pages/1/Runbook';

function edited(base: EditDoc): EditDoc {
  const prod = base.sections[1]!;
  const changed = insertRow(setCell(prod, 0, colIndex(prod, 'duration'), '<p>90m</p>'), 2);
  return { ...base, sections: base.sections.map((s, i) => (i === 1 ? changed : s)) };
}

describe('runbook drafts', () => {
  beforeEach(() => localStorage.clear());

  it('round-trips through storage and restores onto a freshly loaded copy of the same version', () => {
    const base = parseRunbookStorage(RUNBOOK_STORAGE);
    const doc = edited(base);
    expect(saveDraft(draftKey(URL), buildDraft({ doc, base, title: 'T', baseVersion: 5, shots: [] }))).toBe(true);

    // Next app run: the page is loaded again and gets new row keys.
    const reloaded = parseRunbookStorage(RUNBOOK_STORAGE);
    const draft = loadDraft(draftKey(URL))!;
    expect(draft.title).toBe('T');
    const restored = restoreDraft(draft, reloaded);

    expect(serializeRunbookDoc(restored)).toBe(serializeRunbookDoc(doc));
    // The diff matches rows again: one changed duration and one added row, not every row re-added.
    expect(diffRunbook(reloaded, restored)).toEqual(diffRunbook(base, doc));
    const keys = new Set(reloaded.sections.flatMap(s => s.rows.map(r => r.key)));
    expect(keys.has(restored.sections[1]!.rows[3]!.key)).toBe(false);
  });

  it('restores only onto the version the draft started from', () => {
    const draft = buildDraft({ doc: parseRunbookStorage(RUNBOOK_STORAGE), base: null, title: 'T', baseVersion: 5, shots: [] });
    expect(canRestore(draft, 5)).toBe(true);
    expect(canRestore(draft, 6)).toBe(false);
    expect(canRestore({ ...draft, baseVersion: null }, null)).toBe(true);
  });

  it('keys a new page apart, clears, and ignores junk', () => {
    expect(draftKey(null)).toBe('runbook-editor:draft:new');
    const d = buildDraft({ doc: parseRunbookStorage(RUNBOOK_STORAGE), base: null, title: 'N', baseVersion: null, shots: ['a.png'],
      newPage: { spaceKey: 'S', parentId: '1', from: 'blank', sourcePageId: '' } });
    saveDraft(draftKey(null), d);
    expect(loadDraft(draftKey(null))?.newPage?.spaceKey).toBe('S');
    clearDraft(draftKey(null));
    expect(loadDraft(draftKey(null))).toBeNull();
    localStorage.setItem(draftKey(URL), '{not json');
    expect(loadDraft(draftKey(URL))).toBeNull();
  });

  it('keeps the five newest drafts', () => {
    const doc = parseRunbookStorage('<table><tbody><tr><th>Time</th><th>Activity</th></tr></tbody></table>');
    for (let i = 0; i < 7; i++) saveDraft(draftKey(`u${i}`), buildDraft({ doc, base: null, title: '', baseVersion: 1, shots: [], at: i }));
    const left = Object.keys(localStorage).sort();
    expect(left).toEqual(['u2', 'u3', 'u4', 'u5', 'u6'].map(u => draftKey(u)));
  });
});
