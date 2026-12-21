// Checks shown in Review & save. They are warnings only: nothing here blocks a save.

import { colIndex, effectiveCell, type EditDoc } from '@/lib/runbook-model';
import { picsOf } from '@/lib/runbook-cells';
import { rowSchedule } from '@/lib/runbook-schedule';
import { cellText } from '@/lib/runbook-storage';

export interface LintWarning {
  section: string;
  row: number | null; // 1-based, as in the review diff; null for the whole section
  message: string;
}

/** Rows with no PIC, a row starting before the row above it ends, an empty Rollback section and unreadable durations. */
export function lintRunbook(doc: EditDoc): LintWarning[] {
  const out: LintWarning[] = [];
  for (const s of doc.sections) {
    if (!s.editable) continue;
    const section = s.heading;
    const times = rowSchedule(s);
    const act = colIndex(s, 'activity');
    const pic = colIndex(s, 'pics');
    const hasActivity = (r: number) => act >= 0 && !!cellText(effectiveCell(s, r, act).inner);

    if (/rollback/i.test(section) && !s.rows.some((_, r) => hasActivity(r))) {
      out.push({ section, row: null, message: 'The rollback section has no steps.' });
    }
    let prev = -1;
    s.rows.forEach((_, r) => {
      const t = times[r]!;
      t.issues.forEach(message => out.push({ section, row: r + 1, message }));
      if (pic >= 0 && hasActivity(r) && !picsOf(effectiveCell(s, r, pic).inner).length) {
        out.push({ section, row: r + 1, message: 'No PIC.' });
      }
      if (t.startAbs === null) return;
      // Rows starting at the same time (or sharing a merged Time) are parallel on purpose.
      const p = prev >= 0 ? times[prev]! : null;
      if (p && p.startAbs !== null && p.endAbs !== null && t.startAbs > p.startAbs && t.startAbs < p.endAbs) {
        out.push({ section, row: r + 1, message: `Starts at ${t.startLabel}, before row ${prev + 1} ends (${p.endLabel}).` });
      }
      prev = r;
    });
  }
  return out;
}
