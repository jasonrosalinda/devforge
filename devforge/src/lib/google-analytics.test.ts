import { describe, expect, it } from 'vitest';
import type { AzureAppEntry, GoogleSettings } from '@/types/settings.types';
import type { GaReport } from '@shared/types/googleAnalytics.types';
import { describeServiceAccount, gaLoadSeries, gaTarget, gaWindowEnd, grainLabel } from './google-analytics';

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
  const google: GoogleSettings = { serviceAccounts: [{ id: 'sa1', label: 'Reader', json: KEY }] };
  const app: AzureAppEntry = { type: 'appservice', resourceGroup: 'rg', name: 'web', ga4ServiceAccountId: 'sa1', ga4PropertyId: '123', ga4PageLoadMetric: 'customEvent:plt' };

  it('builds the request base from the app and its picked account', () => {
    expect(gaTarget(app, google)).toEqual({ serviceAccountJson: KEY, propertyId: '123', hostName: undefined, pageLoadMetric: 'customEvent:plt' });
  });

  it('is null until the app has both an account that still exists and a property', () => {
    expect(gaTarget(undefined, google)).toBeNull();
    expect(gaTarget({ type: 'appservice', resourceGroup: 'rg', name: 'web', ga4ServiceAccountId: 'sa1' }, google)).toBeNull();
    expect(gaTarget({ ...app, ga4ServiceAccountId: 'gone' }, google)).toBeNull();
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
  it('charts only buckets that have page-load samples', () => {
    const report = { buckets: [
      { atMs: 0, views: 1, samples: 1, avgMs: 1500 },
      { atMs: 60_000, views: 0, samples: 0, avgMs: null },
    ] } as unknown as GaReport;
    expect(gaLoadSeries(report)).toEqual([{ t: '1970-01-01T00:00:00.000Z', v: 1500, m: 1500 }]);
  });

  it('labels grains', () => {
    expect(grainLabel(5)).toBe('5-minute');
    expect(grainLabel(60)).toBe('1-hour');
  });
});
