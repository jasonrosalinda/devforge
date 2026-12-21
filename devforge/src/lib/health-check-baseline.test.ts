import { describe, expect, it } from 'vitest';
import { alignBaseline, baselineFetchWindow, baselineWindow, bucketStepMs, maxOf, sumCount } from './health-check-baseline';

const H = 3600_000, D = 24 * H;
const iso = (ms: number) => new Date(ms).toISOString();
const t0 = Date.parse('2026-12-21T02:00:00.000Z');

describe('baselineWindow', () => {
  it('shifts the window back a day or a week', () => {
    expect(baselineWindow(t0, t0 + 2 * H, 'day')).toEqual({ startMs: t0 - D, endMs: t0 + 2 * H - D, offsetMs: D });
    expect(baselineWindow(t0, t0 + 2 * H, 'week')).toEqual({ startMs: t0 - 7 * D, endMs: t0 + 2 * H - 7 * D, offsetMs: 7 * D });
  });
  it('has no baseline when off, empty, or longer than a day', () => {
    expect(baselineWindow(t0, t0 + H, 'off')).toBeNull();
    expect(baselineWindow(t0, t0, 'day')).toBeNull();
    expect(baselineWindow(t0, t0 + D + 1, 'week')).toBeNull();
    expect(baselineWindow(t0, t0 + D, 'day')).not.toBeNull();
  });
});

describe('bucketStepMs', () => {
  it('takes the smallest gap, so a dropped empty bucket does not double the step', () => {
    const at = (min: number) => ({ t: iso(t0 + min * 60_000) });
    expect(bucketStepMs([at(0), at(10), at(15), at(20)])).toBe(5 * 60_000);
    expect(bucketStepMs([at(0)])).toBe(60_000);
  });
});

describe('alignBaseline', () => {
  // 1-minute baseline a day earlier, value = minute index.
  const base = Array.from({ length: 20 }, (_, i) => ({ t: iso(t0 - D + i * 60_000), v: i, m: i * 2, count: 1 }));

  it('reduces the baseline minutes inside each shifted chart bucket', () => {
    const times = [iso(t0), iso(t0 + 5 * 60_000), iso(t0 + 10 * 60_000)];
    expect(alignBaseline(times, base, D, 5 * 60_000, maxOf('m'))).toEqual([8, 18, 28]);
    expect(alignBaseline(times, base, D, 5 * 60_000, sumCount)).toEqual([5, 5, 5]);
  });

  it('is null where the baseline has no points', () => {
    const times = [iso(t0 - 5 * 60_000), iso(t0 + 60 * 60_000)];
    expect(alignBaseline(times, base, D, 5 * 60_000, maxOf('m'))).toEqual([null, null]);
    expect(alignBaseline<typeof base[number]>(times, null, D, 5 * 60_000, maxOf('m'))).toEqual([null, null]);
  });

  it('joins one-to-one at the same granularity', () => {
    const times = base.slice(0, 3).map(p => iso(Date.parse(p.t) + D));
    expect(alignBaseline(times, base, D, 60_000, maxOf('v'))).toEqual([0, 1, 2]);
  });
});

describe('baselineFetchWindow', () => {
    it('pads to 30-minute boundaries so a 1-minute move keeps the same fetch', () => {
        const h = 3600_000, m = 60_000;
        const a = baselineFetchWindow({ startMs: 10 * h + 7 * m, endMs: 12 * h + 7 * m });
        const b = baselineFetchWindow({ startMs: 10 * h + 8 * m, endMs: 12 * h + 8 * m });
        expect(a).toEqual(b);
        expect(a.startMs).toBeLessThanOrEqual(10 * h + 7 * m);
        expect(a.endMs).toBeGreaterThanOrEqual(12 * h + 8 * m + 29 * m);
    });
});
