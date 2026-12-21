import { describe, expect, it } from 'vitest';
import { buildHealthCheckLink, parseHealthCheckLink } from './health-check-link';

const APPS = ['MEDU', 'MSP'];
const from = Date.parse('2026-12-21T02:00:00.000Z');
const to = Date.parse('2026-12-21T04:00:00.000Z');

describe('health check link', () => {
  it('round-trips apps, window, granularity and hidden blocks', () => {
    const url = buildHealthCheckLink({ apps: ['MEDU', 'MSP'], fromMs: from, toMs: to, granularity: 'PT1M', hiddenBlocks: ['ga', 'users'] });
    expect(url.startsWith('devforge://health-check?')).toBe(true);
    const res = parseHealthCheckLink(url, APPS);
    expect(res).toEqual({ ok: true, link: { apps: ['MEDU', 'MSP'], fromMs: from, toMs: to, granularity: 'PT1M', hiddenBlocks: ['users', 'ga'] } });
  });

  it('leaves blocks out when none are hidden, and reads that as all shown', () => {
    const url = buildHealthCheckLink({ apps: ['MEDU'], fromMs: from, toMs: to, granularity: 'PT5M', hiddenBlocks: [] });
    expect(url).not.toContain('blocks=');
    const res = parseHealthCheckLink(url, APPS);
    expect(res.ok && res.link.hiddenBlocks).toEqual([]);
  });

  it('accepts the slash Windows can add before the query', () => {
    const res = parseHealthCheckLink(`devforge://health-check/?apps=MEDU&from=2026-12-21T02:00:00Z&to=2026-12-21T04:00:00Z&gran=PT5M`, APPS);
    expect(res.ok).toBe(true);
  });

  const base = 'apps=MEDU&from=2026-12-21T02:00:00.000Z&to=2026-12-21T04:00:00.000Z&gran=PT5M';
  it.each([
    ['another scheme', `https://health-check?${base}`, 'Not an App Health Check link'],
    ['another page', `devforge://telemetry?${base}`, 'Not an App Health Check link'],
    ['an unconfigured app', base.replace('MEDU', 'EVIL'), 'not an app configured'],
    ['no apps', base.replace('apps=MEDU', 'apps='), 'No apps'],
    ['a local time', base.replace('02:00:00.000Z', '02:00:00'), 'UTC ISO'],
    ['a non-ISO time', base.replace('2026-12-21T02:00:00.000Z', '1734750000000'), 'UTC ISO'],
    ['from after to', base.replace('T02:', 'T05:'), 'before To'],
    ['an unknown granularity', base.replace('PT5M', 'PT2M'), 'granularity'],
    ['1m buckets over three days', base.replace('2026-12-21T04', '2026-12-24T04').replace('PT5M', 'PT1M'), 'not available'],
    ['an unknown block', `${base}&blocks=cpu,secrets`, 'Unknown block'],
    ['an unknown parameter', `${base}&exec=1`, 'Unknown parameter'],
  ])('refuses %s', (_name, query, error) => {
    const url = query.startsWith('devforge:') || query.startsWith('https:') ? query : `devforge://health-check?${query}`;
    const res = parseHealthCheckLink(url, APPS);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain(error);
  });

  it('refuses an over-long link', () => {
    expect(parseHealthCheckLink(`devforge://health-check?${base}&x=${'a'.repeat(3000)}`, APPS).ok).toBe(false);
  });
});
