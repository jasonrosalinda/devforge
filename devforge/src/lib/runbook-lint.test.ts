// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest';
import { lintRunbook } from './runbook-lint';
import { colIndex, parseRunbookStorage, setCell, type EditDoc } from './runbook-model';
import { blankRunbookStorage } from './runbook-cells';
import { RUNBOOK_STORAGE } from './runbook-storage.fixture';

const doc = () => parseRunbookStorage(RUNBOOK_STORAGE);
const edit = (d: EditDoc, s: number, r: number, kind: Parameters<typeof colIndex>[1], inner: string): EditDoc => ({
  ...d, sections: d.sections.map((sec, i) => (i === s ? setCell(sec, r, colIndex(sec, kind), inner) : sec)),
});

describe('lintRunbook', () => {
  it('finds nothing in a complete runbook (rows starting together are parallel)', () => {
    expect(lintRunbook(doc())).toEqual([]);
  });

  it('flags a row with an activity but no PIC', () => {
    expect(lintRunbook(edit(doc(), 1, 2, 'pics', '<p />'))).toEqual([
      { section: 'Prod To Do List', row: 3, message: 'No PIC.' },
    ]);
  });

  it('flags a row that starts before the row above it ends', () => {
    expect(lintRunbook(edit(doc(), 1, 1, 'time', '<p>6:30 PM</p>'))).toEqual([
      { section: 'Prod To Do List', row: 2, message: 'Starts at 6:30 PM, before row 1 ends (8:00 PM).' },
    ]);
  });

  it('reuses the unreadable-duration check', () => {
    const w = lintRunbook(edit(doc(), 0, 1, 'duration', '<p>soon</p>'));
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ section: 'Pre-Prod To Do List', row: 2 });
    expect(w[0]!.message).toMatch(/Duration "soon" is not a time span/);
  });

  it('flags a rollback section without steps, and skips PIC checks on empty rows', () => {
    expect(lintRunbook(parseRunbookStorage(blankRunbookStorage('2026-10-26')))).toEqual([
      { section: 'Rollback plan', row: null, message: 'The rollback section has no steps.' },
    ]);
  });
});
