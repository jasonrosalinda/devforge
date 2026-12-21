// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { FEEDBACK_CAP, feedbackStats, isFalseAlarm, mergeSeen, toggleFalseAlarm, updateFeedback } from './anomaly-feedback';

const ep = (startT: string, metricsInvolved: string[], peak = 90) => ({
  startT, metricsInvolved, peakValues: Object.fromEntries(metricsInvolved.map(m => [m, peak])),
});
const A = ep('2026-12-21T02:00:00.000Z', ['CPU', 'Memory']);
const B = ep('2026-12-21T03:00:00.000Z', ['CPU', 'FE 5xx']);

describe('anomaly feedback', () => {
  it('records each episode once per app and keeps its mark when seen again', () => {
    let s = mergeSeen([], 'MEDU', [A, B]);
    s = toggleFalseAlarm(s, 'MEDU', A);
    s = mergeSeen(s, 'MEDU', [ep(A.startT, ['CPU', 'Memory', 'DB CPU'], 95)]);
    expect(s).toHaveLength(2);
    expect(isFalseAlarm(s, 'MEDU', A.startT)).toBe(true);
    expect(s[0]?.signals).toEqual(['CPU', 'Memory', 'DB CPU']);
    expect(s[0]?.values.CPU).toBe(95);
  });

  it('returns the same array when nothing changed, so the store does not rewrite', () => {
    const s = mergeSeen([], 'MEDU', [A]);
    expect(mergeSeen(s, 'MEDU', [A])).toBe(s);
  });

  it('keeps apps apart and toggles back off', () => {
    let s = mergeSeen([], 'MEDU', [A]);
    s = toggleFalseAlarm(s, 'MSP', A);
    expect(s).toHaveLength(2);
    expect(isFalseAlarm(s, 'MEDU', A.startT)).toBe(false);
    expect(isFalseAlarm(toggleFalseAlarm(s, 'MSP', A), 'MSP', A.startT)).toBe(false);
  });

  it('counts per signal: seen against marked false alarm', () => {
    const s = toggleFalseAlarm(mergeSeen([], 'MEDU', [A, B]), 'MEDU', A);
    expect(feedbackStats(s)).toEqual([
      { signal: 'CPU', seen: 2, falseAlarms: 1 },
      { signal: 'FE 5xx', seen: 1, falseAlarms: 0 },
      { signal: 'Memory', seen: 1, falseAlarms: 1 },
    ]);
  });

  it('drops the oldest beyond the cap', () => {
    const many = Array.from({ length: FEEDBACK_CAP + 5 }, (_, i) => ep(new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(), ['CPU']));
    const s = mergeSeen([], 'MEDU', many);
    expect(s).toHaveLength(FEEDBACK_CAP);
    expect(s[0]?.start).toBe(many[5]?.startT);
  });

  it('persists to localStorage', () => {
    updateFeedback(s => toggleFalseAlarm(s, 'MEDU', A));
    const stored = JSON.parse(localStorage.getItem('devforge.anomalyFeedback') ?? '[]');
    expect(isFalseAlarm(stored, 'MEDU', A.startT)).toBe(true);
  });
});
