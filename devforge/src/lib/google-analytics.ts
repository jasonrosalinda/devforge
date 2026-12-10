import type { AzureAppEntry, GoogleSettings } from '@/types/settings.types';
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
  if (!app?.ga4PropertyId || !app.ga4ServiceAccountId) return null;
  const sa = google?.serviceAccounts.find(s => s.id === app.ga4ServiceAccountId);
  if (!sa) return null;
  return { serviceAccountJson: sa.json, propertyId: app.ga4PropertyId, hostName: app.ga4HostName, pageLoadMetric: app.ga4PageLoadMetric };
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

/** Chart rows for SeriesChart: average page load per bucket (buckets without samples left out). */
export function gaLoadSeries(report: GaReport): Array<{ t: string; v: number; m: number }> {
  return report.buckets
    .filter(b => b.avgMs != null)
    .map(b => ({ t: new Date(b.atMs).toISOString(), v: b.avgMs!, m: b.avgMs! }));
}

export function gaViewsSeries(report: GaReport): Array<{ t: string; v: number; m: number }> {
  return report.buckets.map(b => ({ t: new Date(b.atMs).toISOString(), v: b.views, m: b.views }));
}

/** "5-minute" / "1-hour" for a bucket size in minutes. */
export function grainLabel(minutes: number): string {
  return minutes >= 60 ? `${minutes / 60}-hour` : `${minutes}-minute`;
}
