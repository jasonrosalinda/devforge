import { describe, expect, it } from 'vitest';
import { asFieldData, fieldDataSummary, formatFieldValue } from './pageSpeedFieldData';

describe('formatFieldValue', () => {
    it('formats CLS, ms and s', () => {
        expect(formatFieldValue('CLS', 0.05)).toBe('0.05');
        expect(formatFieldValue('INP', 180)).toBe('180 ms');
        expect(formatFieldValue('LCP', 2600)).toBe('2.6 s');
    });
});

describe('fieldDataSummary', () => {
    it('is empty for results saved before field data existed', () => {
        expect(fieldDataSummary(undefined)).toBe('');
    });
    it('says when CrUX has no data', () => {
        expect(fieldDataSummary(null)).toMatch(/none/);
    });
    it('lists each metric with its rating and shares', () => {
        const s = fieldDataSummary({ scope: 'origin', metrics: { INP: { p75: 250, category: 'AVERAGE', good: 0.6, poor: 0.1 } } });
        expect(s).toMatch(/whole site/);
        expect(s).toContain('- INP: p75 250 ms (needs improvement; 60% good, 10% poor)');
    });
});

describe('asFieldData', () => {
    const good = { scope: 'url', overall: 'FAST', metrics: { INP: { p75: 120, category: 'FAST', good: 0.9, poor: 0.01 } } };
    it('keeps valid data and null', () => {
        expect(asFieldData(good)).toEqual(good);
        expect(asFieldData(null)).toBeNull();
    });
    it('drops malformed data from an imported file instead of throwing', () => {
        expect(asFieldData({})).toBeUndefined();
        expect(asFieldData('x')).toBeUndefined();
        expect(asFieldData({ metrics: { INP: { p75: '120', category: 'FAST', good: 1, poor: 0 } } })).toBeUndefined();
        expect(asFieldData({ metrics: { LCP: { p75: 1, category: 'NONE', good: 1, poor: 0 } } })).toBeUndefined();
        expect(fieldDataSummary({ metrics: 5 })).toBe('');
    });
});
