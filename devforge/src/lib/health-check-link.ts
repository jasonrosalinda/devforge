// devforge://health-check links: "Copy link" on App Health Check builds one, and the OS hands
// one back to devForge when it is clicked. The URL comes from outside the app, so every
// parameter is checked against what this install actually has before anything is fetched.
import { GRANULARITIES } from '@/components/app-health-check/styles';
import { HEALTH_BLOCK_KEYS, isHealthBlockKey, type HealthBlockKey } from '@/components/azure/healthBlocks';

export const HEALTH_CHECK_LINK_PREFIX = 'devforge://health-check';

export interface HealthCheckLink {
  apps: string[];
  fromMs: number;
  toMs: number;
  granularity: string;
  /** Blocks the link hides; empty when it shows them all. */
  hiddenBlocks: HealthBlockKey[];
}

/** `blocks` lists the visible blocks and is left out when none are hidden. */
export function buildHealthCheckLink(l: HealthCheckLink): string {
  const q = new URLSearchParams({
    apps: l.apps.join(','),
    from: new Date(l.fromMs).toISOString(),
    to: new Date(l.toMs).toISOString(),
    gran: l.granularity,
  });
  if (l.hiddenBlocks.length) q.set('blocks', HEALTH_BLOCK_KEYS.filter(k => !l.hiddenBlocks.includes(k)).join(','));
  return `${HEALTH_CHECK_LINK_PREFIX}?${q.toString()}`;
}

// Strict UTC ISO, as toISOString() writes it (seconds and milliseconds optional).
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/;

/**
 * The link's request, or the reason it is refused. Anything not exactly right refuses the
 * whole link rather than opening a half-understood one: an app that is not configured
 * here, a time that is not UTC ISO, an unknown granularity or block.
 */
export function parseHealthCheckLink(url: string, configuredApps: readonly string[]): { ok: true; link: HealthCheckLink } | { ok: false; error: string } {
  const fail = (error: string) => ({ ok: false as const, error });
  if (typeof url !== 'string' || url.length > 2048) return fail('Link is too long');
  // Matched by hand, not with new URL(): how Chromium splits host and path for a custom
  // scheme has changed between versions. Windows may add a slash before the query.
  const m = /^devforge:\/\/health-check\/?(?:\?(.*))?$/i.exec(url);
  if (!m) return fail('Not an App Health Check link');
  const p = new URLSearchParams(m[1] ?? '');
  const known = new Set(['apps', 'from', 'to', 'gran', 'blocks']);
  for (const k of p.keys()) if (!known.has(k)) return fail(`Unknown parameter "${k}"`);

  const apps = [...new Set((p.get('apps') ?? '').split(',').filter(Boolean))];
  if (!apps.length) return fail('No apps in the link');
  const unknownApp = apps.find(a => !configuredApps.includes(a));
  if (unknownApp) return fail(`"${unknownApp}" is not an app configured in Settings → Services`);

  const from = p.get('from') ?? '', to = p.get('to') ?? '';
  if (!ISO_UTC.test(from) || !ISO_UTC.test(to)) return fail('From and To must be UTC ISO times');
  const fromMs = Date.parse(from), toMs = Date.parse(to);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) return fail('From must be before To');

  const granularity = p.get('gran') ?? '';
  const g = GRANULARITIES.find(x => x.value === granularity);
  if (!g) return fail(`Unknown granularity "${granularity}"`);
  if ((toMs - fromMs) / 3_600_000 > g.maxSpanHours) return fail(`${g.label} buckets are not available for a range that long`);

  let hiddenBlocks: HealthBlockKey[] = [];
  const blocks = p.get('blocks');
  if (blocks) {
    const shown = blocks.split(',').filter(Boolean);
    const bad = shown.find(b => !isHealthBlockKey(b));
    if (bad) return fail(`Unknown block "${bad}"`);
    hiddenBlocks = HEALTH_BLOCK_KEYS.filter(k => !shown.includes(k));
  }
  return { ok: true, link: { apps, fromMs, toMs, granularity, hiddenBlocks } };
}
