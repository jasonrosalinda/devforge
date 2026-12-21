// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest';
import {
  actualTimes, formatDrift, healthCheckRange, markRow, plannedVsActual, rowActual, sgtNowLabel, stampActual,
} from './runbook-live';
import { colIndex, effectiveCell, parseRunbookStorage, serializeRunbookDoc, setSameAsAbove, type EditDoc, type EditSection } from './runbook-model';
import { getStatus } from './runbook-cells';
import { rowSchedule, shiftRunbook } from './runbook-schedule';
import { RUNBOOK_STORAGE } from './runbook-storage.fixture';

const doc = () => parseRunbookStorage(RUNBOOK_STORAGE);
const withSection = (d: EditDoc, i: number, s: EditSection): EditDoc => ({ ...d, sections: d.sections.map((x, j) => (j === i ? s : x)) });

describe('stampActual / actualTimes', () => {
  it('fills an empty cell, appends after drawers and replaces an earlier stamp', () => {
    expect(stampActual('<p />', 'start', '6:03 PM')).toBe('<p>Actual start: 6:03 PM</p>');
    const drawers = '<ac:structured-macro ac:name="expand"><ac:parameter ac:name="title">6:00 PM</ac:parameter><ac:rich-text-body><p /></ac:rich-text-body></ac:structured-macro>';
    const once = stampActual(drawers, 'start', '6:03 PM');
    expect(once).toBe(`${drawers}<p>Actual start: 6:03 PM</p>`);
    const twice = stampActual(stampActual(once, 'end', '6:20 PM'), 'start', '6:05 PM');
    expect(twice).toBe(`${drawers}<p>Actual start: 6:05 PM</p><p>Actual end: 6:20 PM</p>`);
    expect(actualTimes(twice)).toEqual({ start: 18 * 60 + 5, end: 18 * 60 + 20 });
    expect(actualTimes(drawers)).toEqual({ start: null, end: null });
  });

  it('reads SGT now', () => {
    expect(sgtNowLabel(Date.UTC(2026, 9, 26, 10, 3, 59))).toBe('6:03 PM');
  });
});

describe('markRow', () => {
  it('sets the status and stamps the logbook of that row only; the rest stays byte-identical', () => {
    const d = doc();
    const prod = d.sections[1]!;
    const next = markRow(prod, 1, 'start', '6:04 PM');
    expect(getStatus(next.rows[1]!.cells[colIndex(prod, 'status')]!.inner)?.text).toBe('IN PROGRESS');
    expect(rowActual(next, 1)).toEqual({ start: 18 * 60 + 4, end: null });

    const out = serializeRunbookDoc(withSection(d, 1, next));
    // Other tables untouched, other rows of this table untouched.
    expect(out.startsWith(RUNBOOK_STORAGE.slice(0, RUNBOOK_STORAGE.indexOf('<h2 local-id="h2">')))).toBe(true);
    expect(out.endsWith(RUNBOOK_STORAGE.slice(RUNBOOK_STORAGE.indexOf('<h2>Rollback plan</h2>')))).toBe(true);
    [0, 2].forEach(r => expect(next.rows[r]).toEqual(prod.rows[r]));

    const done = markRow(next, 1, 'done', '6:09 PM');
    expect(getStatus(done.rows[1]!.cells[colIndex(prod, 'status')]!.inner)?.text).toBe('DONE');
    expect(rowActual(done, 1)).toEqual({ start: 18 * 60 + 4, end: 18 * 60 + 9 });
  });

  it('keeps what the row below shows when the logbook was merged', () => {
    const prod = doc().sections[1]!;
    const lc = colIndex(prod, 'logbook');
    const merged = setSameAsAbove(prod, 2, lc, true); // row 3 shows row 2's (empty) logbook
    const next = markRow(merged, 1, 'done', '6:09 PM');
    expect(rowActual(next, 1).end).toBe(18 * 60 + 9);
    expect(effectiveCell(next, 2, lc).inner).toBe(prod.rows[1]!.cells[lc]!.inner);
  });

  it('survives a reschedule unchanged (only check-time drawers move)', () => {
    const d = doc();
    const stamped = withSection(d, 1, markRow(d.sections[1]!, 0, 'start', '6:12 PM'));
    const moved = shiftRunbook(stamped, { section: 1, row: 0 }, '2026-10-27T19:00');
    expect(rowActual(moved.sections[1]!, 0).start).toBe(18 * 60 + 12);
  });
});

describe('plannedVsActual', () => {
  it('gives late / early per run row and projects the last drift onto the rows after', () => {
    let prod = doc().sections[1]!;
    prod = markRow(prod, 0, 'start', '6:12 PM');
    expect(plannedVsActual(prod, rowSchedule(prod))).toEqual([
      { late: 12, projected: null }, { late: null, projected: 12 }, { late: null, projected: 12 },
    ]);
    // Only an end stamp: compared with the planned end (6:03 PM).
    prod = markRow(prod, 1, 'done', '6:00 PM');
    expect(plannedVsActual(prod, rowSchedule(prod)).map(x => x.late ?? x.projected)).toEqual([12, -3, -3]);
  });

  it('reads across midnight', () => {
    const rb = markRow(doc().sections[2]!, 2, 'start', '11:50 PM'); // planned 1:40 AM
    expect(plannedVsActual(rb, rowSchedule(rb))[2]!.late).toBe(-110);
  });

  it('formats drift', () => {
    expect([0, 12, -5, 65, -120].map(formatDrift)).toEqual(['on time', '12m late', '5m early', '1h 5m late', '2h early']);
  });
});

describe('healthCheckRange', () => {
  it('runs from an hour before the actual start to now', () => {
    const prod = markRow(doc().sections[1]!, 0, 'start', '6:12 PM');
    const now = Date.UTC(2026, 9, 26, 12, 0);
    expect(healthCheckRange(rowSchedule(prod)[0]!, rowActual(prod, 0), now))
      .toEqual({ startMs: Date.UTC(2026, 9, 26, 9, 12), endMs: now });
    expect(healthCheckRange(rowSchedule(prod)[1]!, { start: null, end: null }, now)).toEqual({ startMs: now - 3_600_000, endMs: now });
  });
});
