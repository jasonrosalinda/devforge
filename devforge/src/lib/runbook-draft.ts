// Unsaved Release Runbook edits kept on this machine (localStorage), one draft per
// page URL plus one for a new, not yet created page. A draft is never written to
// Confluence by itself: restoring it only puts the edits back in the editor.

import { nextKey, type EditDoc } from '@/lib/runbook-model';

const PREFIX = 'runbook-editor:draft:';
const MAX_DRAFTS = 5; // an abandoned draft of a large page can be ~1 MB

/** Where a new page would be created; kept so a restored new runbook still knows. */
export interface DraftNewPage { spaceKey: string; parentId: string; from: string; sourcePageId: string }

export interface RunbookDraft {
  at: number;                  // when it was written (ms)
  baseVersion: number | null;  // page version the edits started from; null for a new page
  baseKeys: string[][];        // the loaded page's row keys per section, to match rows on restore
  title: string;
  doc: EditDoc;
  newPage?: DraftNewPage | undefined;
  // shortcut: pasted screenshots not yet uploaded are in-memory Files and are not kept; their
  // names are listed so a restore can say which to paste again. Upgrade: store them in IndexedDB.
  shots: string[];
}

/** One draft per page URL; `null` is the new, not yet created page. */
export const draftKey = (url: string | null) => `${PREFIX}${url ?? 'new'}`;

export function buildDraft(opts: {
  doc: EditDoc; base: EditDoc | null; title: string; baseVersion: number | null;
  newPage?: DraftNewPage | undefined; shots: string[]; at?: number;
}): RunbookDraft {
  return {
    at: opts.at ?? Date.now(),
    baseVersion: opts.baseVersion,
    baseKeys: opts.base?.sections.map(s => s.rows.map(r => r.key)) ?? [],
    title: opts.title,
    doc: opts.doc,
    newPage: opts.newPage,
    shots: opts.shots,
  };
}

export function loadDraft(key: string): RunbookDraft | null {
  try {
    const d = JSON.parse(localStorage.getItem(key) ?? 'null');
    return d && typeof d.at === 'number' && d.doc && Array.isArray(d.doc.sections) ? d as RunbookDraft : null;
  } catch {
    return null;
  }
}

/** Writes the draft, keeping the newest MAX_DRAFTS. False when storage is full. */
export function saveDraft(key: string, draft: RunbookDraft): boolean {
  let added: boolean;
  try {
    added = localStorage.getItem(key) === null;
    localStorage.setItem(key, JSON.stringify(draft));
  } catch {
    return false;
  }
  if (!added) return true; // prune only when a draft is added, not on every autosave
  const others = Object.keys(localStorage).filter(k => k.startsWith(PREFIX) && k !== key)
    .map(k => ({ k, at: loadDraft(k)?.at ?? 0 }))
    .sort((a, b) => b.at - a.at);
  others.slice(MAX_DRAFTS - 1).forEach(({ k }) => localStorage.removeItem(k));
  return true;
}

export function clearDraft(key: string): void {
  try { localStorage.removeItem(key); } catch { /* ignore */ }
}

/**
 * A draft can be restored only onto the version it started from. Restored onto a newer
 * version, saving it (with that newer version as the base) would overwrite someone else's save.
 */
export const canRestore = (draft: RunbookDraft, loadedVersion: number | null) => draft.baseVersion === loadedVersion;

/**
 * The draft's document for the editor. Row keys are per app run, so rows from the
 * loaded page get the matching key of `base` again (the review diff matches rows by
 * key); rows the draft added get fresh keys. Only valid when `base` is the version the
 * draft started from.
 */
export function restoreDraft(draft: RunbookDraft, base: EditDoc | null): EditDoc {
  const doc: EditDoc = structuredClone(draft.doc);
  doc.sections.forEach((s, i) => {
    const map = new Map((draft.baseKeys[i] ?? []).map((k, j) => [k, base?.sections[i]?.rows[j]?.key]));
    s.rows.forEach(row => { row.key = map.get(row.key) ?? nextKey(); });
  });
  return doc;
}
