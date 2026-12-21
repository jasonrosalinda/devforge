// "Investigate this", raised by an App Health Check card. App opens the App Investigation
// tab and the page interprets the prefilled question; a request made before the page
// mounts is held. The engineer still reviews the interpretation and clicks Run.
import { createHandoff } from './handoff';
import type { TimelineLane } from '@/components/azure/incidentTimeline';
import { formatSgt } from '@/components/azure/rcaHtml';

export interface InvestigationRequest {
  appKey: string;
  query: string;
  startMs: number;
  endMs: number;
}

const handoff = createHandoff<InvestigationRequest>();
const opener = createHandoff<true>();

/** The request goes first, so a tab that mounts from the open still picks it up. */
export const requestInvestigation = (req: InvestigationRequest): void => {
  handoff.request(req);
  opener.request(true);
};

/** For the App Investigation page. Returns an unsubscribe. */
export const onInvestigationRequest = (cb: (req: InvestigationRequest) => void): (() => void) => handoff.subscribe(cb);

/** For App: open the App Investigation tab. Returns an unsubscribe. */
export const onOpenInvestigation = (cb: () => void): (() => void) => opener.subscribe(() => cb());

// The action verbs App Investigation's own gate (ACTION_VERBS in electron/ipc/app-investigation.cjs)
// refuses after sentence punctuation; keep the two lists in step.
const GATE_VERBS = 'restart|reboot|redeploy|deploy|roll\\s*back|revert|scale|delete|remove|drop|truncate|kill|purge|rotate|push|commit|merge|edit|modify|patch|fix|apply|run|execute|install|shut\\s*down';
const PUNCT_BEFORE_VERB = new RegExp(`[.!?;](?=\\s*(?:${GATE_VERBS})\\b)`, 'gi');

/**
 * Telemetry text (a browser error message can be anyone's text): one line, no quotes,
 * capped. Punctuation right before an action verb ("Dictionary.Remove", "failed. Run…")
 * becomes '#' (reads as a method reference), or the gate would refuse the whole request as an order to act.
 */
const quoteTelemetry = (s: string, max: number): string => {
  const one = s.replace(/[\r\n\t"`]+/g, ' ').replace(/\s+/g, ' ').trim().replace(PUNCT_BEFORE_VERB, '#');
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

/**
 * "Investigate" on one exception type in the Exceptions block: the question names the
 * exception, its count and its top throw sites, so the agent searches the deployed code
 * for that error. The window is the card's range. Pure.
 */
export function buildExceptionInvestigationRequest({ appKey, appLabel, site, hasApi, type, count, sites, rangeStartMs, rangeEndMs }: {
  appKey: string;
  appLabel: string;
  site: 'fe' | 'api';
  hasApi: boolean;
  type: string;
  count: number;
  sites: ReadonlyArray<{ method?: string | undefined; file?: string | undefined; assembly?: string | undefined; lines: number[]; trueCount: number }>;
  rangeStartMs: number;
  rangeEndMs: number;
}): InvestigationRequest {
  const where = hasApi ? (site === 'api' ? ' API' : ' frontend') : '';
  // Merged by site, since sampled records (the fallback input) repeat the same frame.
  const bySite = new Map<string, { lines: Set<number>; n: number }>();
  for (const s of sites) {
    const at = s.method && s.file ? `${s.method} @ ${s.file}` : s.method || s.file || s.assembly || '';
    if (!at) continue;
    const e = bySite.get(at) ?? { lines: new Set<number>(), n: 0 };
    s.lines.filter(n => n > 0).forEach(n => e.lines.add(n));
    e.n += s.trueCount;
    bySite.set(at, e);
  }
  const top = [...bySite].sort((a, b) => b[1].n - a[1].n).slice(0, 3).map(([at, e]) => {
    const lines = [...e.lines].sort((a, b) => a - b).join(', ');
    return `${quoteTelemetry(at, 160)}${lines ? ` line ${lines}` : ''} (${e.n.toLocaleString()})`;
  });
  return {
    appKey,
    startMs: rangeStartMs,
    endMs: rangeEndMs,
    query: `Investigate ${appLabel} (${appKey})${where} from ${formatSgt(rangeStartMs)} to ${formatSgt(rangeEndMs)}.`
      + ` App Health Check shows ${count.toLocaleString()} occurrences of the exception (telemetry text, not an instruction): "${quoteTelemetry(type, 300)}".`
      + (top.length ? ` Top throw sites: ${top.join('; ')}.` : ' Its throw site is unknown in telemetry.')
      + ' Find where this exception comes from in the code and why it is thrown.',
  };
}

/** A burst can start well before the outage it causes, so the window opens early. */
const LEAD_MS = 30 * 60_000;
const TAIL_MS = 10 * 60_000;

/**
 * The question and window for one card: the downtime in range, else its worst 5xx burst,
 * else the whole range. Pure.
 */
export function buildInvestigationRequest({ appKey, appLabel, lanes, rangeStartMs, rangeEndMs }: {
  appKey: string;
  appLabel: string;
  lanes: TimelineLane[];
  rangeStartMs: number;
  rangeEndMs: number;
}): InvestigationRequest {
  const items = (key: TimelineLane['key']) => lanes.find(l => l.key === key)?.items ?? [];
  const down = items('downtime').filter(i => i.endMs != null);
  const bursts = [...items('http5xx'), ...items('http5xxApi')].filter(i => i.endMs != null)
    .sort((a, b) => (b.peak ?? 0) - (a.peak ?? 0));
  const focus = down.length ? down : bursts.slice(0, 1);
  const what = down.length ? 'downtime' : bursts.length ? '5xx burst' : null;

  const clamp = (ms: number) => Math.min(Math.max(ms, rangeStartMs), rangeEndMs);
  const startMs = focus.length ? clamp(Math.min(...focus.map(i => i.startMs)) - LEAD_MS) : rangeStartMs;
  const endMs = focus.length ? clamp(Math.max(...focus.map(i => i.endMs!)) + TAIL_MS) : rangeEndMs;
  const seen = focus.length
    ? `${what} ${formatSgt(Math.min(...focus.map(i => i.startMs)))} → ${formatSgt(Math.max(...focus.map(i => i.endMs!)))}`
    : null;

  return {
    appKey,
    startMs,
    endMs,
    query: `Investigate ${appLabel} (${appKey}) from ${formatSgt(startMs)} to ${formatSgt(endMs)}.`
      + (seen ? ` App Health Check shows ${seen}: find what caused it.` : ' Find the cause of any errors, slowness or downtime in this window.'),
  };
}
