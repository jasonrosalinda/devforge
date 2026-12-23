import type { AzureAppEntry, GoogleServiceAccount, GoogleSettings } from '@/types/settings.types';
import type { GaReport, GaReportRequest } from '@shared/types/googleAnalytics.types';

export type ServiceAccountInfo =
  | { ok: true; clientEmail: string; projectId: string }
  | { ok: false; error: string };

/** Check a pasted key before it is saved. Main checks it again before signing with it. */
export function describeServiceAccount(json: string): ServiceAccountInfo {
  let sa: Record<string, unknown> | null;
  try {
    sa = JSON.parse(json) as Record<string, unknown> | null;
  } catch {
    return { ok: false, error: 'Not valid JSON. Paste the whole key file.' };
  }
  if (!sa || sa.type !== 'service_account' || typeof sa.client_email !== 'string'
      || typeof sa.private_key !== 'string' || !sa.private_key.includes('PRIVATE KEY')) {
    return { ok: false, error: 'Not a service account key. It needs "type": "service_account", client_email and private_key.' };
  }
  return { ok: true, clientEmail: sa.client_email, projectId: typeof sa.project_id === 'string' ? sa.project_id : '' };
}

export type GaTarget = Omit<GaReportRequest, 'startMs' | 'endMs' | 'bucketMinutes'>;

/** What a GA report needs for this app, or null when GA is not fully set up for it. */
export function gaTarget(app: AzureAppEntry | undefined, google: GoogleSettings | undefined): GaTarget | null {
  const sa = app?.ga4ServiceAccountId ? google?.serviceAccounts.find(s => s.id === app.ga4ServiceAccountId) : undefined;
  if (!sa?.propertyId) return null;
  const filtered = !!(app?.ga4FilterDimension && app.ga4FilterValue);
  return {
    serviceAccountJson: sa.json, propertyId: sa.propertyId, pageLoadMetric: sa.pageLoadMetric,
    filterDimension: filtered ? app?.ga4FilterDimension : undefined, filterValue: filtered ? app?.ga4FilterValue : undefined,
  };
}

type LegacyGaApp = AzureAppEntry & { ga4PropertyId?: string; ga4PageLoadMetric?: string; ga4HostName?: string };

/**
 * Moves the old per-app property and metric onto the app's service account, and the old hostname
 * filter into the dimension filter. An app whose property or metric differs from what its account
 * already has gets its own copy of the account, so no app changes which data it reads. Pure.
 */
export function migrateGaSettings(apps: AzureAppEntry[], google: GoogleSettings): { apps: AzureAppEntry[]; google: GoogleSettings } {
  const accounts: GoogleServiceAccount[] = google.serviceAccounts.map(a => ({ ...a }));
  const out = (apps as LegacyGaApp[]).map(legacy => {
    const { ga4PropertyId, ga4PageLoadMetric, ga4HostName, ...app } = legacy;
    if (ga4HostName && !app.ga4FilterDimension) { app.ga4FilterDimension = 'hostName'; app.ga4FilterValue = ga4HostName; }
    const sa = accounts.find(a => a.id === app.ga4ServiceAccountId);
    if (!sa || (!ga4PropertyId && !ga4PageLoadMetric)) return app;
    const fits = (!ga4PropertyId || !sa.propertyId || sa.propertyId === ga4PropertyId)
      && (!ga4PageLoadMetric || !sa.pageLoadMetric || sa.pageLoadMetric === ga4PageLoadMetric);
    const target: GoogleServiceAccount = fits ? sa : { ...sa, id: crypto.randomUUID(), label: `${sa.label} (${app.platformName || app.name})` };
    if (!fits) { accounts.push(target); app.ga4ServiceAccountId = target.id; }
    if (ga4PropertyId) target.propertyId = ga4PropertyId;
    if (ga4PageLoadMetric) target.pageLoadMetric = ga4PageLoadMetric;
    return app;
  });
  return { apps: out, google: { ...google, serviceAccounts: accounts } };
}

const RECENT_MS = 6 * 3600_000;
const STEP_MS = 30 * 60_000;

/**
 * A window ending in the last 6 h ends on the half hour below. GA has not processed those
 * minutes yet anyway, and it keeps the request (and main's 30-minute cache key) the same
 * across Health Check's auto reloads, so they cost no GA quota.
 */
export function gaWindowEnd(startMs: number, endMs: number, nowMs = Date.now()): number {
  if (endMs < nowMs - RECENT_MS) return endMs;
  const rounded = Math.floor(endMs / STEP_MS) * STEP_MS;
  return rounded > startMs ? rounded : endMs;
}

/**
 * Rows for GaChart: views per bucket, with page load on the bucket its load bucket starts at
 * (null elsewhere). An hourly load bucket that starts before the window lands on its first row.
 */
export function gaChartRows(report: GaReport): Array<{ t: string; views: number; loadMs: number | null }> {
  const first = report.buckets[0]?.atMs ?? 0;
  const load = new Map(report.hasLoad ? report.loadBuckets.filter(b => b.avgMs != null).map(b => [Math.max(b.atMs, first), b.avgMs]) : []);
  return report.buckets.map(b => ({ t: new Date(b.atMs).toISOString(), views: b.views, loadMs: load.get(b.atMs) ?? null }));
}

/** "5-minute" / "1-hour" for a bucket size in minutes. */
export function grainLabel(minutes: number): string {
  return minutes >= 60 ? `${minutes / 60}-hour` : `${minutes}-minute`;
}
