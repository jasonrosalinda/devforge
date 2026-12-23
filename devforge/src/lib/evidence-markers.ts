// The investigation's "Evidences" bullets as numbered marks on the App Health Check charts:
// a bullet that names a moment ("**20:00–20:15 SGT · API:** …") gets a number, and the same
// number is drawn on every chart at that time — the charts become the picture of the list.
// The values on the charts are the telemetry; only the times come from the report, and a
// time outside the window is not drawn.

import type { InvestigationCategory, InvestigationTarget } from '@shared/types/app-investigation.types';

export interface EvidenceMarker {
  n: number;
  atMs: number;
  /** End of a range ("20:00–20:15"); absent for a single moment. */
  endMs?: number | undefined;
  label: string;
}

/** The section heading; "Azure Evidence" is what reports saved before the rename use. */
export const EVIDENCE_HEADING = /^## (?:Evidences|Azure Evidence)[ \t]*$/m;

const CIRCLED = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳';
export const circled = (n: number): string => (n >= 1 && n <= 20 ? CIRCLED[n - 1]! : `(${n})`);

const SGT_MS = 8 * 3600_000;
const DAY_MS = 24 * 3600_000;
// A bullet opening with its time, bold or not: "- **20:00–20:15 SGT · API:** …", "- 19:03 SGT: …".
const TIMED = /^- (\*\*)?(\d{1,2}):(\d{2})(?:\s*[–-]\s*(\d{1,2}):(\d{2}))?\s*SGT\b/;

export interface EvidenceImage { src: string; alt: string }

/**
 * The findings with the chart pictures, one per chart, right under the Evidences heading and
 * after an optional caption line (for the exports); unchanged without any. Pure.
 */
export function withEvidenceImages(markdown: string, images: EvidenceImage[], caption = ''): string {
  const head = images.length ? EVIDENCE_HEADING.exec(markdown) : null;
  if (!head) return markdown;
  const cut = head.index + head[0].length;
  const block = [
    ...(caption.trim() ? [`_${caption.trim()}_`] : []),
    ...images.map(i => `![${i.alt.replace(/[[\]\n]/g, ' ')}](${i.src})`),
  ].join('\n\n');
  return `${markdown.slice(0, cut)}\n\n${block}\n${markdown.slice(cut)}`;
}

/** Where the Evidences section's body runs, up to the next heading; null without one. Pure. */
function evidenceSpan(markdown: string): { from: number; to: number } | null {
  const head = EVIDENCE_HEADING.exec(markdown);
  if (!head) return null;
  const from = head.index + head[0].length;
  const next = markdown.slice(from).search(/^#{1,2} /m);
  return { from, to: next < 0 ? markdown.length : from + next };
}

/** The charts under Evidences, each one a block that can be shown or folded away. */
export type EvidenceChart = 'timeline' | 'resources' | 'workers' | 'fe' | 'api' | 'pageLoad' | 'ga';

/** What each category is about, whatever the report says. `site` is the request chart of the target. */
const CATEGORY_CHARTS: Record<InvestigationCategory, Array<EvidenceChart | 'site'>> = {
  downtime: ['timeline', 'site'],
  errors: ['site'],
  exceptions: ['site'],
  latency: ['site', 'pageLoad'],
  resource: ['resources', 'workers'],
  restart: ['timeline', 'resources', 'workers'],
  deployment: ['timeline', 'site'],
  dependency: ['site'],
  other: [],
};

/** Words in the Evidences that make a chart part of the picture. */
const MENTIONS: Array<[EvidenceChart | 'requests', RegExp]> = [
  ['timeline', /\b(restart(s|ed)?|crash(es|ed)?|releases?|deploy(s|ed|ment)?|downtime|outages?|uptime ?robot|unavailable|went down)\b/i],
  ['resources', /\b(cpu|memory|ram|dtu|database|db|sql|threads?|gc|garbage|leak|oom)\b/i],
  ['workers', /\b(workers?|instances?|scal(e|ed|ing)|scale-?(in|out))\b/i],
  ['requests', /\b([45]xx|[45]\d\d|errors?|exceptions?|fail(ed|ures?)?|latency|p9[59]|response times?|slow(er|ness)?|time ?outs?|throughput|requests?|dependenc(y|ies)|downstream)\b/i],
  ['pageLoad', /\b(page ?loads?|page ?views?|browser|render(ing)?|lcp|load times?)\b/i],
  ['ga', /\b(google analytics|ga4?|real users?)\b/i],
];

/**
 * The charts worth showing for this investigation: its category's own, plus any the
 * Evidences mention ("API" or "FE" picks the side of a request mention). Null when nothing
 * matches, meaning show them all rather than an empty block. Pure.
 */
export function relevantCharts(
  markdown: string, category: InvestigationCategory, target: InvestigationTarget,
): ReadonlySet<EvidenceChart> | null {
  const span = evidenceSpan(markdown);
  const text = span ? markdown.slice(span.from, span.to) : '';
  const site: EvidenceChart = target === 'api' ? 'api' : 'fe';
  const out = new Set<EvidenceChart>(CATEGORY_CHARTS[category].map(c => (c === 'site' ? site : c)));
  for (const [chart, re] of MENTIONS) {
    if (!re.test(text)) continue;
    if (chart !== 'requests') { out.add(chart); continue; }
    const api = /\bapi\b/i.test(text);
    const fe = /\b(fe|frontend|front-end)\b/i.test(text);
    if (api) out.add('api');
    if (fe || !api) out.add('fe');
  }
  return out.size ? out : null;
}

/** "20:00" SGT on whichever day puts it inside the window (a window can cross midnight). Pure. */
function clockToMs(h: number, m: number, window: { startMs: number; endMs: number }): number | null {
  if (h > 23 || m > 59) return null;
  const startDay = Math.floor((window.startMs + SGT_MS) / DAY_MS) * DAY_MS - SGT_MS;
  for (let d = 0; startDay + d * DAY_MS <= window.endMs; d++) {
    const ms = startDay + d * DAY_MS + (h * 60 + m) * 60_000;
    if (ms >= window.startMs && ms <= window.endMs) return ms;
  }
  return null;
}

/** First words of a bullet, without its time and markdown, for a chart tooltip. Pure. */
function labelOf(line: string): string {
  return line.replace(TIMED, '').replace(/\*\*|`/g, '').replace(/^[\s·:–-]+/, '').trim().slice(0, 80);
}

/**
 * The findings with each timed Evidences bullet numbered, and the markers to draw. Pure.
 * Only the Evidences section is touched; bullets without a time keep no number.
 */
export function numberEvidence(markdown: string, window: { startMs: number; endMs: number }): { markdown: string; markers: EvidenceMarker[] } {
  const span = evidenceSpan(markdown);
  if (!span) return { markdown, markers: [] };
  const { from, to } = span;
  const markers: EvidenceMarker[] = [];
  const section = markdown.slice(from, to).split('\n').map(line => {
    const m = TIMED.exec(line);
    if (!m) return line;
    const atMs = clockToMs(Number(m[2]), Number(m[3]), window);
    if (atMs == null) return line;
    let endMs = m[4] != null ? clockToMs(Number(m[4]), Number(m[5]), window) : null;
    if (endMs != null && endMs < atMs) endMs = null;
    const n = markers.length + 1;
    markers.push({ n, atMs, ...(endMs != null && endMs > atMs ? { endMs } : {}), label: labelOf(line) });
    return `- ${circled(n)} ${line.slice(2)}`;
  }).join('\n');
  return { markdown: markdown.slice(0, from) + section + markdown.slice(to), markers };
}
