// Shared constants + helpers for the App Health Check page.

import { UI } from '@/lib/chart-colors';

/**
 * Page palette. Was a fixed GitHub-dark ramp, which left this page as a dark
 * island once the rest of the app became theme-aware — a black legend panel on a
 * white page in light mode. Now an alias layer over the shared semantic tokens,
 * so the names stay put for the five files that use them.
 */
export const C = {
  bg:          UI.background,
  surface:     'hsl(var(--card))',
  border:      UI.border,
  text:        UI.text,
  textSub:     UI.textMuted,
  textMuted:   UI.textDim,
  accent:      UI.info,
  /** Action icons — same as every Button icon in the app. */
  primary:     'hsl(var(--primary))',
  green:       UI.success,
  yellow:      UI.warning,
  red:         UI.error,
  btnBg:       'hsl(var(--muted))',
  btnActive:   UI.info,
  warnBg:      'hsl(var(--warning) / 0.1)',
  warnBorder:  'hsl(var(--warning) / 0.35)',
  errorBg:     'hsl(var(--error) / 0.1)',
  errorBorder: 'hsl(var(--error) / 0.3)',
} as const;

export const GRANULARITIES: { label: string; value: string; maxSpanHours: number }[] = [
  { label: '1m',  value: 'PT1M',  maxSpanHours: 24 },
  { label: '5m',  value: 'PT5M',  maxSpanHours: 120 },
  { label: '15m', value: 'PT15M', maxSpanHours: 360 },
  { label: '1h',  value: 'PT1H',  maxSpanHours: 1440 },
  { label: '6h',  value: 'PT6H',  maxSpanHours: Infinity },
];

/** One bucket of an ISO-8601 granularity (PT5M, PT1H…) in ms — the auto-reload period. */
export function granularityMs(value: string): number {
  const m = /^PT(\d+)([MH])$/.exec(value);
  if (!m) return 5 * 60_000;
  return Number(m[1]) * (m[2] === 'H' ? 3_600_000 : 60_000);
}

export function todayMidnight(): Date {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

export function toDatetimeLocal(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Current local time, for the "now" button and the default end of the range.
 *
 * The picker used to be clamped five minutes back for App Insights ingestion lag.
 * That silently refused the most recent window during an incident — exactly when
 * it is wanted — so the range is unrestricted and a thin last bucket is simply
 * what a very recent end looks like.
 */
export function nowDt(): string {
  return toDatetimeLocal(new Date());
}

/** One height for every control in the bar, matching the house Button size="sm" (h-8). */
export const CONTROL_H = 32;

/** Muted field label in the control bar ("Interval", "Compare"). */
export const fieldLabelStyle: React.CSSProperties = { fontSize: 11, color: C.textMuted, whiteSpace: 'nowrap' };

/** Toggle button in the control bar (Auto reload, Incident mode); `on` paints it active. */
export const toggleStyle = (on: boolean): React.CSSProperties => ({
  height: CONTROL_H, padding: '0 10px', borderRadius: 6, fontSize: 12, cursor: 'pointer',
  border: `1px solid ${on ? C.btnActive : C.border}`,
  background: on ? `${C.btnActive}22` : 'none',
  color: on ? C.accent : C.textSub,
  display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap',
});

export const inputStyle: React.CSSProperties = {
  height: CONTROL_H,
  padding: '0 8px',
  borderRadius: 6,
  border: `1px solid ${C.border}`,
  background: C.btnBg,
  color: C.text,
  fontSize: 12,
  // Inherit the app theme's color-scheme (set on :root / .dark in index.css) so
  // the native date picker matches the chosen theme, not the OS setting.
  colorScheme: 'inherit',
};
