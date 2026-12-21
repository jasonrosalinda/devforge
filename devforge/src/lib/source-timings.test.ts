import { describe, expect, it } from 'vitest';
import { applyTiming, formatSourceTimings } from './source-timings';

const win = { start: '2026-12-21T02:00:00.000Z', end: '2026-12-21T04:00:00.000Z' };
const ev = (over = {}) => ({ appKey: 'MEDU', customStart: win.start, customEnd: win.end, source: 'Metrics', ms: 1200, cached: false, ...over });

describe('applyTiming', () => {
  it('collects each source per app for the window on screen', () => {
    let t = applyTiming({}, ev(), win);
    t = applyTiming(t, ev({ source: 'App Insights', ms: 4200 }), win);
    t = applyTiming(t, ev({ appKey: 'MSP', source: 'Releases', ms: 3, cached: true }), win);
    expect(t).toEqual({
      MEDU: { Metrics: { ms: 1200, cached: false }, 'App Insights': { ms: 4200, cached: false } },
      MSP: { Releases: { ms: 3, cached: true } },
    });
  });

  it('ignores another window (a Release Verdict or Investigation fetch) and bad events', () => {
    const prev = {};
    expect(applyTiming(prev, ev({ customStart: '2026-12-20T00:00:00.000Z' }), win)).toBe(prev);
    expect(applyTiming(prev, ev({ ms: Number.NaN }), win)).toBe(prev);
    expect(applyTiming(prev, ev({ source: '' }), win)).toBe(prev);
  });

  it('a later timing for the same source replaces the earlier one', () => {
    const t = applyTiming(applyTiming({}, ev(), win), ev({ ms: 50, cached: true }), win);
    expect(t.MEDU?.Metrics).toEqual({ ms: 50, cached: true });
  });
});

describe('formatSourceTimings', () => {
  it('lists slowest first, cached sources last and marked', () => {
    expect(formatSourceTimings({
      Metrics: { ms: 1100, cached: false },
      Releases: { ms: 2, cached: true },
      'App Insights': { ms: 4230, cached: false },
      UptimeRobot: { ms: 340, cached: false },
    })).toBe('App Insights 4.2s · Metrics 1.1s · UptimeRobot 340ms · Releases cached');
  });
  it('is empty with nothing measured', () => {
    expect(formatSourceTimings(undefined)).toBe('');
    expect(formatSourceTimings({})).toBe('');
  });
});
