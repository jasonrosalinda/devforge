// Release-night execution: quick status changes that stamp the actual start / end time
// (SGT, now) into the row's logbook cell as an "Actual start: 6:03 PM" line, and how far
// each row ran from its plan. Only the touched row's Status and Logbook cells change.

import { colIndex, setCell, setSameAsAbove, type EditSection } from '@/lib/runbook-model';
import { setStatus } from '@/lib/runbook-cells';
import { cellText } from '@/lib/runbook-storage';
import { formatTimeLabel, parseTimeLabel, type RowTimes } from '@/lib/runbook-schedule';

const DAY = 1440;
const SGT_MINUTES = 8 * 60;
const TIME = '(?:1[0-2]|0?[1-9]):[0-5]\\d\\s*[AaPp][Mm]';
const LABEL = { start: 'Actual start', end: 'Actual end' } as const;
export type Stamp = keyof typeof LABEL;

const ACTIONS = {
  start: { status: 'IN PROGRESS', stamp: 'start' },
  done: { status: 'DONE', stamp: 'end' },
} as const;
export type LiveAction = keyof typeof ACTIONS;

/** "6:03 PM", the current time in SGT (UTC+8, no DST). */
export const sgtNowLabel = (ms = Date.now()) => formatTimeLabel(Math.floor(ms / 60_000) + SGT_MINUTES);

/** A minute difference folded into ±12h, so a row that ran past midnight still reads right. */
const wrap = (d: number) => (((d % DAY) + DAY + DAY / 2) % DAY) - DAY / 2;

/** The actual start / end (minutes of the day) stamped in a logbook cell. */
export function actualTimes(inner: string): Record<Stamp, number | null> {
  const text = cellText(inner);
  const read = (s: Stamp) => {
    const m = text.match(new RegExp(`${LABEL[s]}:\\s*(${TIME})`, 'i'));
    return m ? parseTimeLabel(m[1]!) : null;
  };
  return { start: read('start'), end: read('end') };
}

/** Sets the "Actual start/end: h:mm AM" line, replacing an earlier one. */
export function stampActual(inner: string, which: Stamp, label: string): string {
  const re = new RegExp(`(${LABEL[which]}:\\s*)${TIME}`, 'i');
  if (re.test(inner)) return inner.replace(re, `$1${label}`);
  const line = `<p>${LABEL[which]}: ${label}</p>`;
  return /^\s*(?:<p\s*\/>|<p>\s*<\/p>)?\s*$/.test(inner) ? line : inner + line;
}

// Gives row r its own copy of column c, keeping what the rows below it show.
function ownCell(section: EditSection, r: number, c: number): EditSection {
  let s = section;
  if (s.rows[r + 1]?.cells[c]?.sameAsAbove) s = setSameAsAbove(s, r + 1, c, false);
  return s.rows[r]!.cells[c]!.sameAsAbove ? setSameAsAbove(s, r, c, false) : s;
}

/** Start: IN PROGRESS + actual start. Done: DONE + actual end. `label` is the time to stamp. */
export function markRow(section: EditSection, r: number, action: LiveAction, label: string): EditSection {
  const { status, stamp } = ACTIONS[action];
  let s = section;
  const sc = colIndex(s, 'status');
  const lc = colIndex(s, 'logbook');
  if (sc >= 0) {
    s = ownCell(s, r, sc);
    s = setCell(s, r, sc, setStatus(s.rows[r]!.cells[sc]!.inner, status));
  }
  if (lc >= 0) {
    s = ownCell(s, r, lc);
    s = setCell(s, r, lc, stampActual(s.rows[r]!.cells[lc]!.inner, stamp, label));
  }
  return s;
}

/** Row r's own stamped times (a logbook merged from above has none). */
export function rowActual(section: EditSection, r: number): Record<Stamp, number | null> {
  const lc = colIndex(section, 'logbook');
  const cell = lc >= 0 ? section.rows[r]!.cells[lc]! : null;
  return cell && !cell.sameAsAbove ? actualTimes(cell.inner) : { start: null, end: null };
}

export interface RowDrift {
  late: number | null;      // minutes this row ran late (negative: early), from its actual times
  projected: number | null; // for a row not run yet: the drift of the last run row above it
}

/** Late / early per row against its plan (start, else end), and the shift that projects onto the rows after. */
export function plannedVsActual(section: EditSection, times: RowTimes[]): RowDrift[] {
  let carry: number | null = null;
  return section.rows.map((_, r) => {
    const t = times[r]!;
    const a = rowActual(section, r);
    const late = a.start !== null && t.startAbs !== null ? wrap(a.start - t.startAbs)
      : a.end !== null && t.endAbs !== null ? wrap(a.end - t.endAbs) : null;
    if (late !== null) {
      carry = late;
      return { late, projected: null };
    }
    return { late: null, projected: t.startAbs !== null ? carry : null };
  });
}

/** "on time", "12m late", "1h 5m early". */
export function formatDrift(minutes: number): string {
  if (minutes === 0) return 'on time';
  const m = Math.abs(minutes);
  const span = m >= 60 ? `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}` : `${m}m`;
  return `${span} ${minutes > 0 ? 'late' : 'early'}`;
}

/** Health Check window for a finished row: 1h before its actual start (else end) to now. */
export function healthCheckRange(t: RowTimes, a: Record<Stamp, number | null>, now = Date.now()): { startMs: number; endMs: number } {
  const plan = a.start !== null ? t.startAbs : t.endAbs;
  const tod = a.start ?? a.end;
  const actualMs = plan !== null && tod !== null ? (plan + wrap(tod - plan) - SGT_MINUTES) * 60_000 : now;
  return { startMs: Math.min(actualMs, now) - 60 * 60_000, endMs: now };
}
