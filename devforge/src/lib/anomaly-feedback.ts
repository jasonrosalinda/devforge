// "False alarm" marks on Anomaly Detection episodes, kept on this machine so the detector's
// thresholds (CPU_SENSITIVITY and the rest) can be tuned against evidence. Nothing here
// changes a threshold. Every Warning/Critical episode a card shows is recorded as seen, so
// a signal's false-alarm count can be read against how often it fired.
import { useSyncExternalStore } from 'react';

export interface AnomalyFeedbackEntry {
  app: string;
  /** Episode start (ISO). With the app, its identity. */
  start: string;
  signals: string[];
  /** Each signal's peak during the episode. */
  values: Record<string, number>;
  falseAlarm: boolean;
}

export interface EpisodeLike { startT: string; metricsInvolved: string[]; peakValues: Record<string, number> }

const KEY = 'devforge.anomalyFeedback';
/** Oldest dropped beyond this, so the store cannot grow without bound. */
export const FEEDBACK_CAP = 2000;

const same = (e: AnomalyFeedbackEntry, app: string, start: string) => e.app === app && e.start === start;

/** Records episodes as seen; an episode seen again keeps its mark and takes the latest signals. Pure. */
export function mergeSeen(entries: AnomalyFeedbackEntry[], app: string, episodes: readonly EpisodeLike[]): AnomalyFeedbackEntry[] {
  let out = entries;
  for (const ep of episodes) {
    const i = out.findIndex(e => same(e, app, ep.startT));
    const next = { app, start: ep.startT, signals: [...ep.metricsInvolved], values: { ...ep.peakValues }, falseAlarm: i >= 0 ? out[i]!.falseAlarm : false };
    if (i >= 0 && JSON.stringify(out[i]) === JSON.stringify(next)) continue;
    out = i >= 0 ? out.map((e, j) => (j === i ? next : e)) : [...out, next];
  }
  return out.length > FEEDBACK_CAP ? out.slice(out.length - FEEDBACK_CAP) : out;
}

/** Flips one episode's false-alarm mark, recording it first if it was never seen. Pure. */
export function toggleFalseAlarm(entries: AnomalyFeedbackEntry[], app: string, ep: EpisodeLike): AnomalyFeedbackEntry[] {
  const seen = mergeSeen(entries, app, [ep]);
  return seen.map(e => (same(e, app, ep.startT) ? { ...e, falseAlarm: !e.falseAlarm } : e));
}

export function isFalseAlarm(entries: readonly AnomalyFeedbackEntry[], app: string, start: string): boolean {
  return entries.some(e => same(e, app, start) && e.falseAlarm);
}

/** Per signal, across every app: episodes it was part of, and how many were marked false alarms. */
export function feedbackStats(entries: readonly AnomalyFeedbackEntry[]): Array<{ signal: string; seen: number; falseAlarms: number }> {
  const by = new Map<string, { seen: number; falseAlarms: number }>();
  for (const e of entries) {
    for (const s of e.signals) {
      const cur = by.get(s) ?? { seen: 0, falseAlarms: 0 };
      cur.seen++;
      if (e.falseAlarm) cur.falseAlarms++;
      by.set(s, cur);
    }
  }
  return [...by].map(([signal, c]) => ({ signal, ...c })).sort((a, b) => b.seen - a.seen || a.signal.localeCompare(b.signal));
}

// ── Store: localStorage, shared by every card on the page ─────────────────────

function load(): AnomalyFeedbackEntry[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter(e => e && typeof e.app === 'string' && typeof e.start === 'string' && Array.isArray(e.signals)) : [];
  } catch { return []; }
}

let snapshot: AnomalyFeedbackEntry[] | null = null;
const listeners = new Set<() => void>();
const get = () => (snapshot ??= load());

export function updateFeedback(fn: (entries: AnomalyFeedbackEntry[]) => AnomalyFeedbackEntry[]): void {
  const next = fn(get());
  if (next === snapshot) return;
  snapshot = next;
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* storage full or unavailable: kept for this session */ }
  listeners.forEach(l => l());
}

export function useAnomalyFeedback(): AnomalyFeedbackEntry[] {
  return useSyncExternalStore(cb => { listeners.add(cb); return () => { listeners.delete(cb); }; }, get);
}
