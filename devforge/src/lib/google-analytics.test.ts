import { describe, expect, it } from 'vitest';
import type { AzureAppEntry, GoogleSettings } from '@/types/settings.types';
import type { GaReport } from '@shared/types/googleAnalytics.types';
import { describeServiceAccount, gaChartRows, gaTarget, migrateGaSettings, gaWindowEnd, grainLabel } from './google-analytics';

const KEY = JSON.stringify({ type: 'service_account', project_id: 'p1', client_email: 'ga@p1.iam.gserviceaccount.com', private_key: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n' });

describe('describeServiceAccount', () => {
  it('reads the account email and project from a pasted key', () => {
    expect(describeServiceAccount(KEY)).toEqual({ ok: true, clientEmail: 'ga@p1.iam.gserviceaccount.com', projectId: 'p1' });
  });

  it('rejects bad JSON and keys that are not service accounts', () => {
    expect(describeServiceAccount('{nope')).toMatchObject({ ok: false, error: 'Not valid JSON. Paste the whole key file.' });
    expect(describeServiceAccount(JSON.stringify({ type: 'authorized_user' }))).toMatchObject({ ok: false });
    expect(describeServiceAccount('null')).toMatchObject({ ok: false });
  });
});

describe('gaTarget', () => {
  const google: GoogleSettings = { serviceAccounts: [{ id: 'sa1', label: 'Reader', json: KEY, propertyId: '123', pageLoadMetric: 'customEvent:plt' }] };
  const app: AzureAppEntry = { type: 'appservice', resourceGroup: 'rg', name: 'web', ga4ServiceAccountId: 'sa1', ga4FilterDimension: 'customEvent:SITE_SECTION', ga4FilterValue: 'MIMS_EDUCATION' };

  it('takes the property and metric from the account and the filter from the app', () => {
    expect(gaTarget(app, google)).toEqual({
      serviceAccountJson: KEY, propertyId: '123', pageLoadMetric: 'customEvent:plt', filterDimension: 'customEvent:SITE_SECTION', filterValue: 'MIMS_EDUCATION',
    });
  });

  it('sends no filter unless both name and value are set', () => {
    expect(gaTarget({ ...app, ga4FilterValue: "" }, google)).toMatchObject({ filterDimension: undefined, filterValue: undefined });
  });

  it('is null until the app has an account that still exists and has a property', () => {
    expect(gaTarget(undefined, google)).toBeNull();
    expect(gaTarget({ ...app, ga4ServiceAccountId: 'gone' }, google)).toBeNull();
    expect(gaTarget(app, { serviceAccounts: [{ id: 'sa1', label: 'Reader', json: KEY }] })).toBeNull();
  });
});

describe('migrateGaSettings', () => {
  const sa = { id: 'sa1', label: 'Reader', json: KEY };
  const legacy = (name: string, extra: Record<string, string>) => ({ type: 'appservice', resourceGroup: 'rg', name, ga4ServiceAccountId: 'sa1', ...extra }) as AzureAppEntry;

  it('moves the per-app property and metric onto the account, and the hostname into the filter', () => {
    const r = migrateGaSettings([legacy('medu', { ga4PropertyId: '245', ga4PageLoadMetric: 'customEvent:lt', ga4HostName: 'www.medu.com' })], { serviceAccounts: [sa] });
    expect(r.google.serviceAccounts).toEqual([{ ...sa, propertyId: '245', pageLoadMetric: 'customEvent:lt' }]);
    expect(r.apps[0]).toEqual({ type: 'appservice', resourceGroup: 'rg', name: 'medu', ga4ServiceAccountId: 'sa1', ga4FilterDimension: 'hostName', ga4FilterValue: 'www.medu.com' });
  });

  it('gives an app with a different property its own copy of the account', () => {
    const r = migrateGaSettings([legacy('a', { ga4PropertyId: '1' }), legacy('b', { ga4PropertyId: '2' })], { serviceAccounts: [sa] });
    expect(r.google.serviceAccounts.map(a => a.propertyId)).toEqual(['1', '2']);
    expect(r.apps[1]!.ga4ServiceAccountId).toBe(r.google.serviceAccounts[1]!.id);
    expect(r.google.serviceAccounts[1]!.json).toBe(KEY);
  });

  it('leaves migrated settings unchanged', () => {
    const done = { serviceAccounts: [{ ...sa, propertyId: '245' }] };
    const apps = [legacy('medu', {})];
    expect(migrateGaSettings(apps, done)).toEqual({ apps, google: done });
  });
});

describe('gaWindowEnd', () => {
  const now = Date.parse('2026-11-12T10:47:00Z');
  it('rounds a recent end down to the half hour so auto reloads reuse one request', () => {
    expect(gaWindowEnd(now - 86_400_000, now, now)).toBe(Date.parse('2026-11-12T10:30:00Z'));
    expect(gaWindowEnd(now - 86_400_000, now - 60_000, now)).toBe(Date.parse('2026-11-12T10:30:00Z'));
  });

  it('keeps an older end, and a window too short to round', () => {
    const old = now - 7 * 3600_000;
    expect(gaWindowEnd(old - 3600_000, old, now)).toBe(old);
    expect(gaWindowEnd(now - 10 * 60_000, now, now)).toBe(now);
  });
});

describe('chart helpers', () => {
  it('puts hourly page load on its view bucket, an early hour on the first row', () => {
    const H = 3600_000, t0 = 10 * H + 15 * 60_000;   // window starts at :15
    const view = (atMs: number) => ({ atMs, views: 5, samples: 0, avgMs: null });
    const report = {
      hasLoad: true,
      buckets: [view(t0), view(t0 + 15 * 60_000), view(11 * H), view(11 * H + 15 * 60_000)],
      loadBuckets: [{ atMs: 10 * H, views: 10, samples: 20, avgMs: 1500 }, { atMs: 11 * H, views: 10, samples: 0, avgMs: null }],
    } as unknown as GaReport;
    expect(gaChartRows(report).map(r => r.loadMs)).toEqual([1500, null, null, null]);
    expect(gaChartRows({ ...report, hasLoad: false }).every(r => r.loadMs == null)).toBe(true);
  });

  it('labels grains', () => {
    expect(grainLabel(5)).toBe('5-minute');
    expect(grainLabel(60)).toBe('1-hour');
  });
});
