import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Share2, ChevronDown, ChevronRight, Sparkles, SlidersHorizontal, Loader2, SearchCode } from 'lucide-react';
import { buildExceptionInvestigationRequest, buildInvestigationRequest, requestInvestigation } from '@/lib/investigation-request';
import { marked } from 'marked';
import { Hint } from '@/components/ui/hint';
import { toast } from 'sonner';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuCheckboxItem } from '@/components/ui/dropdown-menu';
import type { AppMetrics, SocketInsights, TimeoutInsights, OomInsights, SocketCounters, RestartResult, CrashResult, ReleaseResult, ExceptionLocationSeries, ExceptionSiteRow } from '@shared/types/azureMetrics.types';
import type { AzureSettings } from '@/types/settings.types';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { CombinedChart, MetricLegend, InstanceHealthChart, CHART_COLORS, INSTANCE_PALETTE, WorkerCountChart } from './azureMetricChart';
import { activeRemarkList, breakdownTarget, buildRemarks, collectRemarks, formatStatusBreakdown, nowRemarkItems, nowRemarkText } from './azureAppRemarks';
import { buildRemarkStory, type StoryTone } from './remarkStory';
import { RemarkStoryView } from './remarkStoryView';
import { SnatPortsRows, snatSummary } from './snatPortSection';
import { AnomalyDetectionRow } from './anomalySection';
import { RestartRows, restartTotals } from './restartSection';
import { CrashMonitoringRows, crashTotals } from './crashMonitoringSection';
import { headerVitals } from './headerVitals';
import { workerCounts } from './workerCount';
import { DownstreamFailures } from './downstreamFailures';
import { buildSiteTeamsCopy, instanceColors, snatColors, uptimeColors, type SiteCopySection } from './siteTeamsCopy';
import { IncidentTimeline, buildTimelineLanes } from './incidentTimeline';
import { ReleaseVerdictDialog, type ReleaseVerdictTarget } from './releaseVerdictDialog';
import { FiveXxRequestsDialog, type FiveXxTarget } from './fiveXxRequestsDialog';
import { ReleaseMarkersContext, LastReleaseLabel, SiteReleaseLabel, type ReleaseMarkerSet } from './releaseMarkers';
import { PerformanceRows } from './performanceSection';
import { perfSummary, hasPerfData } from './performance';
import { cardStatus, type Status } from './status';
import { UserRows } from './userSection';
import { PageLoadRows } from './pageLoadSection';
import { GaRows } from './gaSection';
import { summarizeInstances } from './instanceStatus';
import { ExceptionLocationChart } from './exceptionLocationChart';
import { ExceptionSiteTable } from './exceptionSiteTable';
import { SkeletonBlock, ListSkeletonRow } from './loadingSkeleton';
import type { EndpointDepsState } from '@/hooks/useAzureMetrics';
import { useCopyElementAsImage, loadHtml2Canvas } from '@/hooks/useCopyElementAsImage';
import { useUptimeRobotMonitor } from '@/hooks/useUptimeRobotMonitor';
import { useIpReputation } from '@/hooks/useIpReputation';
import { isIpAddress } from './users';
import { UI, PERF_COLORS, resolveCssColor } from '@/lib/chart-colors';
import { HEALTH_BLOCKS, type HealthBlockKey } from './healthBlocks';
import { formatSourceTimings, type SourceTiming } from '@/lib/source-timings';
import type { CardBaseline } from '@/lib/health-check-baseline';


// ─── Exception tabs: Unclassified / Timeout / Socket / OOM ───────────────────

// Three mutually exclusive buckets — see SOCKET_MATCH / TIMEOUT_ONLY_MATCH /
// GENERIC_MATCH in electron/ipc/azure-metrics/request-insights.cjs. Counts sum to the row total.
const EXC_TABS = [
  // 'generic' is the internal key, matching GENERIC_MATCH / errorTypesGeneric in
  // the query layer; the label says what it means to a reader.
  // Literal hex: these four are one categorical scale shown as tabs and as chart
  // series, so all four hues have to stay mutually distinct and theme-stable.
  { key: 'generic', label: 'Unclassified', color: '#f85149' },
  { key: 'timeout', label: 'Timeout', color: '#d29922' },
  { key: 'socket',  label: 'Socket',  color: '#06b6d4' },
  { key: 'oom',     label: 'OOM',     color: '#a371f7' },
] as const;
type ExcTab = typeof EXC_TABS[number]['key'];

const SOCKET_ACCENT  = '#06b6d4';
const TIMEOUT_ACCENT = '#d29922';   // pairs with EXC_TABS' timeout hue

export const getMeaningfulFrame = (raw: string) => {
  try {
    const frames = JSON.parse(raw) as Array<{ assembly?: string; fileName?: string; line?: number; method?: string }>;
    return frames.find(f => {
      const asm = f.assembly ?? '';
      return asm && !asm.startsWith('System.') && !asm.startsWith('Microsoft.') && !asm.startsWith('mscorlib') && !asm.startsWith('netstandard');
    }) ?? frames[0] ?? null;
  } catch { return null; }
};

/** Exact per-bucket counts. `insight` carries them for the whole window, so the
 *  total is not truncated the way `errorCount` (top 10 types only) is, and the
 *  three tab counts always sum to the total shown on the row. */
function excBucketCounts(ri: {
  insight?: { socketLayerExceptions: number; timeoutExceptions: number; oomExceptions: number; genericExceptions: number; totalExceptions: number } | null
  errorTypesGeneric?: Array<{ count: number; trueCount?: number }> | null
  errorTypes?: Array<{ count: number; trueCount?: number }> | null
  errorCount?: number | null
} | null | undefined): Record<ExcTab, number | null> & { total: number; breakdown: string } {
  const ins = ri?.insight;
  if (ins && ins.totalExceptions > 0) {
    return {
      generic: ins.genericExceptions,
      timeout: ins.timeoutExceptions,
      socket:  ins.socketLayerExceptions,
      oom:     ins.oomExceptions,
      total:   ins.totalExceptions,
      breakdown: `${ins.totalExceptions.toLocaleString()} exceptions = ${ins.genericExceptions.toLocaleString()} unclassified + ${ins.timeoutExceptions.toLocaleString()} timeout + ${ins.socketLayerExceptions.toLocaleString()} socket + ${ins.oomExceptions.toLocaleString()} OOM`,
    };
  }
  // Pre-split cache: only the truncated type lists are available.
  const list = ri?.errorTypesGeneric ?? ri?.errorTypes ?? [];
  const generic = list.reduce((s, t) => s + (t.trueCount ?? t.count), 0);
  const total = ri?.errorCount ?? generic;
  return { generic, timeout: null, socket: null, oom: null, total, breakdown: 'Bucket breakdown unavailable — refresh to load it.' };
}

/** The throw-site chart as a table row, sitting between the tab strip and the
 *  tab's own content. Filtering by bucket happens here so one payload — every
 *  bucket's sites in one list — serves all four tabs without a refetch. */
function ExcLocationChartRow({ sites, bucket, bin, topN, error, syncId }: {
  sites: ExceptionLocationSeries[] | null | undefined;
  bucket: ExcTab;
  bin?: string | null | undefined;
  topN?: number | null | undefined;
  error?: string | null | undefined;
  syncId?: string | undefined;
}) {
  const forBucket = (sites ?? []).filter(s => s.bucket === bucket);
  // A failed query says so instead of rendering nothing — an absent chart would
  // otherwise read as "this bucket has no exceptions", which the tab count next
  // to it plainly contradicts.
  if (!forBucket.length) {
    if (!error) return null;
    return (
      <tr>
        <td colSpan={4} style={{ paddingLeft: 20, paddingTop: 2, paddingBottom: 2, fontSize: 9, color: UI.warning }}>
          Throw-site chart unavailable: {error}
        </td>
      </tr>
    );
  }
  return (
    <tr>
      <td colSpan={4} style={{ paddingTop: 0, paddingBottom: 0 }}>
        <ExceptionLocationChart sites={forBucket} bin={bin} topN={topN} syncId={syncId} color={EXC_TABS.find(t => t.key === bucket)?.color} />
      </td>
    </tr>
  );
}

function ExcTabRow({ value, onChange, counts }: {
  value: ExcTab;
  onChange: (v: ExcTab) => void;
  counts: Record<ExcTab, number | null>;
}) {
  return (
    <tr style={{ borderTop: '1px solid rgba(255,255,255,0.04)' }}>
      <td colSpan={4} style={{ paddingLeft: 20, paddingTop: 4, paddingBottom: 4 }}>
        <div className="flex gap-0.5 flex-wrap">
          {EXC_TABS.map(t => {
            const cnt = counts[t.key];
            const active = value === t.key;
            return (
              <button
                key={t.key}
                onClick={e => { e.stopPropagation(); onChange(t.key); }}
                style={{
                  background: active ? `${t.color}22` : 'none',
                  border: `1px solid ${active ? `${t.color}66` : 'transparent'}`,
                  color: active ? t.color : 'var(--muted-foreground)',
                  borderRadius: 4, padding: '1px 6px', fontSize: 9,
                  cursor: 'pointer', fontWeight: active ? 600 : 400,
                }}
              >
                {t.label}{cnt != null ? <span style={{ opacity: 0.7 }}> ({cnt.toLocaleString()})</span> : null}
              </button>
            );
          })}
        </div>
      </td>
    </tr>
  );
}

/** TimeWait vs Established ratio is the definitive "sockets are not pooled" signal. */
function socketMetricVerdict(counters: SocketCounters | null | undefined) {
  const sm = counters?.metrics;
  if (!sm?.length) return null;
  const pick = (n: string) => sm.find(m => m.name === n) ?? null;
  const est = pick('SocketOutboundEstablished') ?? pick('TcpEstablished');
  const tw  = pick('SocketOutboundTimeWait')    ?? pick('TcpTimeWait');
  if (!est || !tw) return null;
  if (est.avg <= 0 && tw.avg <= 0) return null;
  const ratio = est.avg > 0 ? tw.avg / est.avg : Infinity;
  if (ratio >= 2)   return { ratio, color: UI.error, text: 'TimeWait ≫ Established — outbound sockets are closed and re-opened per call, not pooled. Root cause is client lifetime (new HttpClient/connection per request), not load.' };
  if (ratio >= 0.5) return { ratio, color: UI.warning, text: 'Elevated TimeWait against Established — partial socket reuse. Connection churn is consuming SNAT ports faster than they are released.' };
  return { ratio, color: UI.success, text: 'TimeWait low against Established — outbound sockets are being reused. No pooling defect visible in the counters.' };
}

const SOCKET_METRIC_HELP: Record<string, string> = {
  SocketOutboundAll:         'All outbound sockets from this site. Sustained growth against a flat request rate means sockets are leaking.',
  SocketOutboundEstablished: 'Outbound sockets in ESTABLISHED state — connections actively in use.',
  SocketOutboundTimeWait:    'Outbound sockets in TIME_WAIT — closed but still holding their SNAT port (~4 min on Azure). High values here exhaust ports.',
  TcpEstablished:            'TCP connections in ESTABLISHED state.',
  TcpTimeWait:               'TCP connections in TIME_WAIT — port still reserved after close.',
  TcpCloseWait:             'TCP connections in CLOSE_WAIT — remote closed, local app never did. Indicates undisposed clients/streams.',
  TcpSynSent:                'TCP connections stuck in SYN_SENT — handshake never completed. Spikes here mean the port budget or the destination is refusing.',
};

function SocketSection({ label, title, children }: { label: string; title?: string | undefined; children: React.ReactNode }) {
  return (
    <tr style={{ borderTop: '1px solid rgba(255,255,255,0.03)', fontSize: 9 }}>
      <td colSpan={4} style={{ paddingLeft: 24, paddingTop: 4, paddingBottom: 4 }}>
        {label !== '' && <div style={{ color: UI.textDim, fontWeight: 600, marginBottom: 3 }} title={title}>{label}</div>}
        {children}
      </td>
    </tr>
  );
}

function MiniBar({ pct, color }: { pct: number; color: string }) {
  return (
    <span style={{ display: 'inline-block', width: 46, height: 4, background: 'rgba(255,255,255,0.06)', borderRadius: 2, flexShrink: 0 }}>
      <span style={{ display: 'block', width: `${Math.max(2, Math.min(100, pct))}%`, height: '100%', background: color, borderRadius: 2 }} />
    </span>
  );
}

/** Durations in the largest unit that keeps the number readable, so a 19,464ms P99
 *  reads as 19.5s and a 2,128,617ms Cloudflare timeout as 35.5m rather than a wall
 *  of digits. Input is always milliseconds. */
export const fmtDuration = (ms: number | null | undefined): string => {
  if (ms == null || !isFinite(ms)) return '—';
  if (ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  // Trim a trailing .0 so whole values read "5m", not "5.0m".
  const n = (v: number) => v.toFixed(1).replace(/\.0$/, '');
  const s = ms / 1000;
  if (s < 60) return `${n(s)}s`;
  const m = s / 60;
  if (m < 60) return `${n(m)}m`;
  const h = m / 60;
  if (h < 24) return `${n(h)}h`;
  return `${n(h / 24)}d`;
};

/** Share of a total. Avoids rendering a real-but-tiny rate as a flat "0.0%". */
const fmtPct = (n: number, total: number) => {
  if (total <= 0) return '—';
  const p = (n / total) * 100;
  if (p === 0) return '0%';
  return p < 0.1 ? '<0.1%' : `${p.toFixed(1)}%`;
};

/** Names the layer that timed out, from the exception type. Drives the fix hint and
 *  the section heading — when every record shares one layer the heading says which,
 *  so `heading` replaces a separate layer chip rather than repeating it. */
export function timeoutLayer(type: string): { layer: string; heading: string; hint: string } {
  const t = type.toLowerCase();
  if (t.includes('sqlexception') || t.includes('win32exception')) return { layer: 'SQL',    heading: 'SQL command timeouts',   hint: 'Command timeout — tune the query or add an index. Raising CommandTimeout only moves the wall.' };
  if (t.includes('redis'))                                        return { layer: 'Redis',  heading: 'Redis timeouts',          hint: 'Redis did not answer in time — check cache CPU, large payloads, and the sync-op vs backlog split.' };
  if (t.includes('taskcanceled') || t.includes('httprequest'))    return { layer: 'HTTP',   heading: 'HTTP client timeouts',    hint: 'HttpClient.Timeout elapsed — downstream is slow. Verify the deadline is realistic before raising it.' };
  if (t.includes('operationcanceled'))                            return { layer: 'Cancel', heading: 'Cancelled operations',    hint: 'Operation cancelled on a deadline — confirm whether the token came from a timeout or a client disconnect.' };
  if (t.includes('timeoutexception'))                             return { layer: 'App',    heading: 'Application timeouts',    hint: 'Explicit timeout in application code — check the configured deadline against real downstream latency.' };
  return { layer: '—', heading: 'Application timeouts', hint: '' };
}

function renderTimeoutTab(
  ti: TimeoutInsights | null | undefined,
  fmtTime: (iso: string) => string,
): React.ReactNode {
  const summary  = ti?.summary ?? null;
  const types    = ti?.types ?? [];
  const details  = ti?.details ?? [];
  const timeline = ti?.timeline ?? [];
  const byEndpoint = ti?.byEndpoint ?? [];

  if (!ti) {
    return <tr style={{ fontSize: 9 }}><td colSpan={4} style={{ paddingLeft: 24, fontStyle: 'italic', color: 'var(--muted-foreground)', paddingBottom: 4 }}>Timeout breakdown unavailable — expand the card to load details.</td></tr>;
  }
  if ((summary?.trueCount ?? 0) === 0 && types.length === 0) {
    return <tr style={{ fontSize: 9 }}><td colSpan={4} style={{ paddingLeft: 24, color: UI.success, paddingBottom: 4 }}>No application-level timeouts in this window.</td></tr>;
  }

  const samplingX = summary && summary.records > 0 ? summary.trueCount / summary.records : 1;

  // Burst vs sustained. No longer a visible line — the headline it lived on was
  // redundant with the table — so it rides on the section label's tooltip.
  const tlNonZero  = timeline.filter(p => p.count > 0).length;
  const tlMax      = Math.max(1, ...timeline.map(p => p.count));
  const tlPeak     = timeline.find(p => p.count === tlMax) ?? null;
  const burstLabel = timeline.length > 1
    ? (tlNonZero / timeline.length <= 0.25
        ? `Burst: ${tlNonZero} of ${timeline.length} time buckets active, peak ${tlMax.toLocaleString()}${tlPeak ? ` at ${fmtTime(tlPeak.t)}` : ''}.`
        : `Sustained across ${tlNonZero} of ${timeline.length} time buckets.`)
    : null;

  // Endpoint groups. Counts and windows come from byEndpoint (exact, whole
  // window); the message/type/stack frame come from the capped detail records and
  // are simply absent for endpoints outside the 50 newest.
  const endpointGroups = (() => {
    const firstDetail = new Map<string, { d: typeof details[number]; sampled: number }>();
    for (const d of details) {
      const key = d.operation_Name || '(unknown endpoint)';
      const ex = firstDetail.get(key);
      if (ex) ex.sampled++; else firstDetail.set(key, { d, sampled: 1 });
    }
    // Fall back to the sampled grouping when byEndpoint is missing (older cache).
    const base = byEndpoint.length > 0
      ? byEndpoint.map(e => ({ endpoint: e.endpoint, count: e.trueCount, firstSeen: e.firstSeen, lastSeen: e.lastSeen }))
      : Array.from(firstDetail.entries()).map(([endpoint, { sampled }]) => ({
          endpoint, count: Math.round(sampled * samplingX), firstSeen: '', lastSeen: '',
        }));
    return base
      .map(b => ({ ...b, detail: firstDetail.get(b.endpoint)?.d ?? null }))
      .sort((a, b) => b.count - a.count);
  })();
  const hiddenEndpoints = Math.max(0, (summary?.operations ?? 0) - endpointGroups.length);

  return (
    <>
      {/* By layer only when more than one — the exception column covers the single-layer case */}
      {types.length > 1 && (
        <SocketSection label="By layer">
          {types.map((t, i) => {
            const { layer } = timeoutLayer(t.type);
            const pct = types[0]!.trueCount > 0 ? (t.trueCount / types[0]!.trueCount) * 100 : 0;
            return (
              <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 1 }}>
                <span style={{ color: TIMEOUT_ACCENT, width: 44, flexShrink: 0 }}>{layer}</span>
                <span style={{ color: UI.text, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={t.type}>{t.type}</span>
                <MiniBar pct={pct} color={TIMEOUT_ACCENT} />
                <span className="tabular-nums" style={{ color: UI.error, width: 52, textAlign: 'right', flexShrink: 0 }}>{t.trueCount.toLocaleString()}</span>
              </div>
            );
          })}
        </SocketSection>
      )}

      {/* One table: time | exception | endpoint | total. No section heading — the
             column headers carry it, and the window / sampling / burst detail lives
             on their tooltip. */}
      {endpointGroups.length > 0 && (
        <SocketSection label="">
          <div
            style={{ display: 'flex', gap: 8, color: UI.textDim, borderBottom: '1px solid rgba(255,255,255,0.06)', paddingBottom: 2, marginBottom: 3 }}
            title={[
              summary ? `${summary.trueCount.toLocaleString()} timeouts across ${summary.operations.toLocaleString()} endpoint${summary.operations === 1 ? '' : 's'}${samplingX >= 1.5 ? `, reconstructed from ${summary.records.toLocaleString()} sampled records (App Insights kept 1 in ${samplingX.toFixed(1)})` : ''}.` : null,
              burstLabel,
            ].filter(Boolean).join(' ') || undefined}
          >
            <span style={{ width: 200, flexShrink: 0 }} title="The .NET exception type, with the layer it belongs to underneath. Hover a row's exception for what to do about it.">exception</span>
            <span style={{ flex: 1, minWidth: 0 }}>endpoint</span>
            <span style={{ width: 46, textAlign: 'right', flexShrink: 0 }}>total</span>
          </div>

          {endpointGroups.map((g, j) => {
            const d = g.detail;
            const frame = d?.parsedStack ? getMeaningfulFrame(d.parsedStack) : null;
            const layerInfo = d ? timeoutLayer(d.type) : null;
            return (
              <React.Fragment key={j}>
                <div
                  style={{ display: 'flex', gap: 8, alignItems: 'flex-start',
                           paddingTop: j > 0 ? 4 : 0, borderTop: j > 0 ? '1px solid rgba(255,255,255,0.04)' : undefined }}
                >
                  {/* exception — the .NET type, with the plain-language label on the
                      line beneath. The fix hint is on hover, not a visible line: it
                      wrapped to four rows and set the height of the whole row.
                      Wraps mid-token because type names contain no spaces. */}
                  <div
                    style={{ width: 200, flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 1 }}
                    title={layerInfo?.hint || undefined}
                  >
                    <span style={{ color: TIMEOUT_ACCENT, fontWeight: 600, overflowWrap: 'anywhere' }}>{d?.type ?? '—'}</span>
                    {layerInfo?.heading && <span style={{ color: UI.textMuted }}>({layerInfo.heading})</span>}
                  </div>

                  {/* endpoint */}
                  <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      {/* Carries what used to be its own column (the first → last
                          window) and its own line (the exception message), so the
                          row stays two lines without losing either. */}
                      <span
                        style={{ color: UI.text }}
                        title={[
                          g.endpoint,
                          d?.innermostMessage || d?.outerMessage || null,
                          g.firstSeen ? `First → last timeout from this endpoint: ${fmtTime(g.firstSeen)} → ${fmtTime(g.lastSeen)}` : null,
                          burstLabel,
                          d?.assembly || null,
                        ].filter(Boolean).join('\n\n')}
                      >{g.endpoint}</span>
                      {/* Hidden when the throwing method is already the stack frame
                          printed underneath; kept when they differ, which is the
                          useful case (thrown in a retry wrapper, frame in your code). */}
                      {d?.method && d.method !== frame?.method && (
                        <span style={{ color: '#a371f7' }} title="Method that threw">{d.method}</span>
                      )}
                      {d?.handledAt && <span style={{ color: d.handledAt.toLowerCase() === 'unhandled' ? UI.error : UI.textDim }} title="handledAt">{d.handledAt}</span>}
                    </div>
                    {frame && (
                      <div style={{ color: UI.success, fontFamily: 'monospace', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title="Most meaningful stack frame">
                        {frame.method}{frame.fileName ? ` @ ${frame.fileName}${frame.line ? `:${frame.line}` : ''}` : ''}
                      </div>
                    )}
                  </div>

                  {/* total */}
                  <span
                    className="tabular-nums"
                    style={{ width: 46, textAlign: 'right', flexShrink: 0, color: UI.error, fontWeight: 600 }}
                    title={`${g.count.toLocaleString()} occurrences from this endpoint, counted over the whole window (not from the 50-record detail sample).`}
                  >{g.count.toLocaleString()}</span>
                </div>

              </React.Fragment>
            );
          })}

          {/* Only when the endpoint list is short of the true count */}
          {hiddenEndpoints > 0 && (
            <div style={{ color: UI.textDim, marginTop: 2 }}>
              Showing the {endpointGroups.length} largest of {summary!.operations} endpoints — narrow the time range to see the rest.
            </div>
          )}
        </SocketSection>
      )}

    </>
  );
}

function renderOomTab(
  oi: OomInsights | null | undefined,
): React.ReactNode {
  const summary = oi?.summary ?? null;
  const details = oi?.details ?? [];

  if (!oi) {
    return <tr style={{ fontSize: 9 }}><td colSpan={4} style={{ paddingLeft: 24, fontStyle: 'italic', color: 'var(--muted-foreground)', paddingBottom: 4 }}>OOM breakdown unavailable — expand the card to load details.</td></tr>;
  }
  if ((summary?.trueCount ?? 0) === 0) {
    return (
      <tr style={{ fontSize: 9 }}>
        <td colSpan={4} style={{ paddingLeft: 24, color: UI.success, paddingBottom: 4 }}>No out-of-memory exceptions in this window.</td>
      </tr>
    );
  }

  const samplingX  = summary && summary.records > 0 ? summary.trueCount / summary.records : 1;

  return (
    <>
      {details.length > 0 && (() => {
        // One row per endpoint, allocation sites nested beneath it. Keying on
        // operation_Name + method instead produced two rows with an identical
        // endpoint name, distinguishable only by the frame line — it read as a
        // duplicate. A single OOM incident typically hits app code AND
        // Thread.StartInternal, so multiple sites per endpoint is the norm.
        type Site = { frame: ReturnType<typeof getMeaningfulFrame>; method: string; count: number };
        const grouped = details.reduce<Map<string, { d: typeof details[number]; count: number; sites: Map<string, Site> }>>((map, d) => {
          const key = d.operation_Name || '(unknown path)';
          const g = map.get(key) ?? { d, count: 0, sites: new Map<string, Site>() };
          g.count++;
          const frame = d.parsedStack ? getMeaningfulFrame(d.parsedStack) : null;
          const siteKey = frame
            ? `${frame.method}${frame.fileName ? `@${frame.fileName}:${frame.line}` : ''}`
            : (d.method || '(unknown site)');
          const site = g.sites.get(siteKey);
          if (site) site.count++; else g.sites.set(siteKey, { frame, method: d.method, count: 1 });
          map.set(key, g);
          return map;
        }, new Map());
        return (
          <SocketSection label="">
            {/* No exception column: every row in this tab is the same type, so it
                carried no information. The Timeout tab keeps one because its rows
                span SQL, HTTP and Redis. */}
            <div style={{ display: 'flex', gap: 8, color: UI.textDim, borderBottom: '1px solid rgba(255,255,255,0.06)', paddingBottom: 2, marginBottom: 3 }}>
              <span style={{ flex: 1, minWidth: 0 }}>endpoint</span>
              <span style={{ width: 46, textAlign: 'right', flexShrink: 0 }}>total</span>
            </div>

            {Array.from(grouped.values())
              .sort((a, b) => b.count - a.count)
              .map(({ d, count, sites }, j) => {
                const weighted = Math.round(count * samplingX);
                const siteList = Array.from(sites.values()).sort((a, b) => b.count - a.count);
                return (
                  <div
                    key={j}
                    style={{ display: 'flex', gap: 8, alignItems: 'flex-start', marginBottom: 3,
                             paddingTop: j > 0 ? 4 : 0, borderTop: j > 0 ? '1px solid rgba(255,255,255,0.04)' : undefined }}
                  >
                    {/* endpoint, with one line per allocation site beneath it */}
                    <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        {/* Message and assembly ride on this tooltip — the OOM message
                            is always the same framework boilerplate, so it earned no
                            line of its own. */}
                        <span
                          style={{ color: UI.text }}
                          title={[d.operation_Name, d.innermostMessage || d.outerMessage, d.assembly].filter(Boolean).join('\n\n')}
                        >{d.operation_Name || '(unknown path)'}</span>
                        {d.handledAt && <span style={{ color: d.handledAt.toLowerCase() === 'unhandled' ? UI.error : UI.textDim }} title="handledAt">{d.handledAt}</span>}
                        {siteList.length > 1 && (
                          <span style={{ color: UI.textMuted }} title="Distinct stack frames that ran out of memory under this endpoint">
                            {siteList.length} sites
                          </span>
                        )}
                      </div>
                      {siteList.map((s, k) => (
                        <div key={k} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span
                            style={{ color: UI.success, fontFamily: 'monospace', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                            title={s.frame ? 'Most meaningful stack frame — the allocation site' : 'Method that threw'}
                          >
                            {s.frame
                              ? `${s.frame.method}${s.frame.fileName ? ` @ ${s.frame.fileName}${s.frame.line ? `:${s.frame.line}` : ''}` : ''}`
                              : (s.method || '(unknown site)')}
                          </span>
                          {siteList.length > 1 && (
                            <span className="tabular-nums" style={{ color: UI.textMuted, width: 40, textAlign: 'right', flexShrink: 0 }}>
                              {Math.round(s.count * samplingX).toLocaleString()}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>

                    {/* total — always shown, including 1: a blank cell read as missing
                        data rather than "once" */}
                    <span
                      className="tabular-nums"
                      style={{ width: 46, textAlign: 'right', flexShrink: 0, color: UI.error, fontWeight: 600 }}
                      title={samplingX >= 1.5
                        ? `${weighted.toLocaleString()} occurrences, from ${count} sampled record${count === 1 ? '' : 's'}`
                        : `${weighted.toLocaleString()} occurrence${weighted === 1 ? '' : 's'}`}
                    >{weighted.toLocaleString()}</span>
                  </div>
                );
              })}

            {/* summary.operations is an uncapped dcount; the list comes from the
                50-record detail cap. Only speak up when the two disagree. */}
            {(summary?.operations ?? 0) > grouped.size && (
              <div
                style={{ color: UI.textDim, marginTop: 2 }}
                title="Narrow the time range to see the others."
              >
                Showing {grouped.size} of {summary!.operations} endpoints — the rest fall outside the 50 newest records.
              </div>
            )}
          </SocketSection>
        );
      })()}
    </>
  );
}

function renderSocketTab(
  si: SocketInsights | null | undefined,
  counters: SocketCounters | null | undefined,
  fmtTime: (iso: string) => string,
): React.ReactNode {
  const sm = counters?.metrics ?? null;
  const summary  = si?.summary ?? null;
  const byType   = si?.byType ?? [];
  const byInst   = si?.byInstance ?? [];
  const timeline = si?.timeline ?? [];
  const targets  = si?.targets ?? [];
  const details  = si?.details ?? [];
  const verdict  = socketMetricVerdict(counters);
  const hasAny   = (summary?.records ?? 0) > 0 || byType.length > 0 || (sm?.length ?? 0) > 0;

  if (!si && !sm?.length) {
    return <tr style={{ fontSize: 9 }}><td colSpan={4} style={{ paddingLeft: 24, fontStyle: 'italic', color: 'var(--muted-foreground)', paddingBottom: 4 }}>Socket breakdown unavailable — expand the card to load details.</td></tr>;
  }
  if (!hasAny) {
    return (
      <tr style={{ fontSize: 9 }}>
        <td colSpan={4} style={{ paddingLeft: 24, color: UI.success, paddingBottom: 4 }}>No socket-layer exceptions in this window.</td>
      </tr>
    );
  }

  const instTotal   = byInst.reduce((s, i) => s + i.trueCount, 0);
  const topInst     = byInst[0] ?? null;
  const topShare    = instTotal > 0 && topInst ? (topInst.trueCount / instTotal) * 100 : 0;
  const samplingX   = summary && summary.records > 0 ? summary.trueCount / summary.records : 1;
  const tlMax       = Math.max(1, ...timeline.map(p => p.count));
  const tlPeak      = timeline.find(p => p.count === tlMax) ?? null;
  const tlNonZero   = timeline.filter(p => p.count > 0).length;
  const burst       = timeline.length > 3 && tlNonZero > 0 && (tlNonZero / timeline.length) <= 0.25;

  return (
    <>
      {/* Headline */}
      {summary && summary.records > 0 && (
        <SocketSection label="Socket exceptions">
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'baseline' }}>
            <span style={{ color: SOCKET_ACCENT, fontWeight: 700, fontSize: 11 }}>{summary.trueCount.toLocaleString()}</span>
            <span style={{ color: UI.textMuted }} title="Sum of itemCount — corrected for App Insights ingestion sampling. The raw record count is what the KQL returned.">
              {summary.records.toLocaleString()} records{samplingX >= 1.5 ? ` · sampling ×${samplingX.toFixed(1)}` : ''}
            </span>
            <span style={{ color: UI.textMuted }}>{summary.instances.toLocaleString()} instance{summary.instances === 1 ? '' : 's'}</span>
            <span style={{ color: UI.textMuted }}>{summary.operations.toLocaleString()} operation{summary.operations === 1 ? '' : 's'}</span>
            {summary.firstSeen && <span style={{ color: UI.textDim }}>{fmtTime(summary.firstSeen)} → {fmtTime(summary.lastSeen)}</span>}
          </div>
        </SocketSection>
      )}

      {/* Zero state still reached when only the plan counters have data */}
      {(summary?.records ?? 0) === 0 && (
        <tr style={{ fontSize: 9 }}>
          <td colSpan={4} style={{ paddingLeft: 24, color: UI.success, paddingTop: 4, paddingBottom: 4 }}>No socket-layer exceptions in this window.</td>
        </tr>
      )}

      {/* Timeline */}
      {timeline.length > 1 && (
        <SocketSection label={`Timeline${burst ? ' — burst' : ' — sustained'}`}>
          <div style={{ display: 'flex', alignItems: 'flex-end', gap: 1, height: 26 }}>
            {timeline.map((p, i) => (
              <span
                key={i}
                title={`${fmtTime(p.t)} — ${p.count.toLocaleString()}`}
                style={{
                  flex: 1, minWidth: 1,
                  height: `${Math.max(p.count > 0 ? 8 : 1, (p.count / tlMax) * 100)}%`,
                  background: p.count === 0 ? 'rgba(255,255,255,0.05)' : p.count >= tlMax * 0.6 ? UI.error : SOCKET_ACCENT,
                }}
              />
            ))}
          </div>
          <div style={{ color: UI.textDim, marginTop: 2 }}>
            peak {tlMax.toLocaleString()}{tlPeak ? ` @ ${fmtTime(tlPeak.t)}` : ''} · {tlNonZero}/{timeline.length} buckets active
            {burst ? ' — concentrated spike, look for a traffic or deploy event' : ' — steady across the window, points at a connection leak rather than a spike'}
          </div>
        </SocketSection>
      )}

      {/* By exception type / client library */}
      {byType.length > 0 && (
        <SocketSection label="By type &amp; library">
          {byType.map((t, i) => {
            const pct = byType[0]!.trueCount > 0 ? (t.trueCount / byType[0]!.trueCount) * 100 : 0;
            return (
              <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 1 }}>
                <span style={{ color: UI.text, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={t.exType}>{t.exType}</span>
                <span style={{ color: '#a371f7', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={`Assembly: ${t.assembly}`}>{t.assembly || '—'}</span>
                <MiniBar pct={pct} color={SOCKET_ACCENT} />
                <span className="tabular-nums" style={{ color: UI.error, width: 52, textAlign: 'right', flexShrink: 0 }}>{t.trueCount.toLocaleString()}</span>
              </div>
            );
          })}
        </SocketSection>
      )}

      {/* Per instance — SNAT ports are per worker */}
      {byInst.length > 0 && (
        <SocketSection label="By instance">
          {byInst.map((inst, i) => {
            const pct = instTotal > 0 ? (inst.trueCount / instTotal) * 100 : 0;
            return (
              <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 1 }}>
                <span style={{ color: UI.text, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={`${inst.instance}${inst.roleName ? ` · ${inst.roleName}` : ''}`}>{inst.instance}</span>
                <MiniBar pct={pct} color={pct >= 60 ? UI.error : SOCKET_ACCENT} />
                <span className="tabular-nums" style={{ color: UI.textMuted, width: 40, textAlign: 'right', flexShrink: 0 }}>{pct.toFixed(0)}%</span>
                <span className="tabular-nums" style={{ color: UI.error, width: 52, textAlign: 'right', flexShrink: 0 }}>{inst.trueCount.toLocaleString()}</span>
              </div>
            );
          })}
          {byInst.length > 1 && (
            <div style={{ color: topShare >= 60 ? UI.warning : UI.textDim, marginTop: 2 }}>
              {topShare >= 60
                ? `${topShare.toFixed(0)}% on ${topInst?.instance} — worker-local port exhaustion. Restarting or scaling out only moves the problem; the leak is per-instance.`
                : 'Spread across instances — plan-wide connection pressure rather than one bad worker.'}
            </div>
          )}
          {byInst.length === 1 && (
            <div style={{ color: UI.textDim, marginTop: 2 }}>Single instance reporting — scale out will not dilute this.</div>
          )}
        </SocketSection>
      )}

      {/* Correlated failing dependency targets */}
      {targets.length > 0 && (
        <SocketSection label="Downstream targets (correlated by operation_Id)">
          {targets.map((t, i) => (
            <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 1 }}>
              <span style={{ color: UI.text, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={t.target}>{t.target}</span>
              <span style={{ color: '#a371f7', width: 60, flexShrink: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={`Dependency type: ${t.depType}`}>{t.depType || '—'}</span>
              <span style={{ color: UI.warning, width: 34, flexShrink: 0 }} title="resultCode">{t.resultCode || '—'}</span>
              <span className="tabular-nums" style={{ color: UI.info, width: 62, textAlign: 'right', flexShrink: 0 }} title="p95 duration">{fmtDuration(t.p95)}</span>
              <span className="tabular-nums" style={{ color: UI.error, width: 52, textAlign: 'right', flexShrink: 0 }}>{t.count.toLocaleString()}</span>
            </div>
          ))}
        </SocketSection>
      )}

      {/* Platform socket / TCP counters — published on the plan, not the site */}
      {(sm?.length ?? 0) > 0 && (
        <SocketSection label={`Outbound socket / TCP counters — plan ${counters?.planName || '(unknown)'}`}>
          {sm!.map((m, i) => (
            <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 1 }}>
              <span style={{ color: UI.text, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={SOCKET_METRIC_HELP[m.name] ?? m.name}>{m.name}</span>
              <span className="tabular-nums" style={{ color: UI.textMuted, width: 70, textAlign: 'right', flexShrink: 0 }} title="Average">avg {Math.round(m.avg).toLocaleString()}</span>
              <span className="tabular-nums" style={{ color: UI.info, width: 70, textAlign: 'right', flexShrink: 0 }} title="Maximum">max {Math.round(m.max).toLocaleString()}</span>
            </div>
          ))}
          {verdict && (
            <div style={{ color: verdict.color, marginTop: 3 }}>
              TimeWait / Established = {Number.isFinite(verdict.ratio) ? verdict.ratio.toFixed(2) : '∞'} — {verdict.text}
            </div>
          )}
          <div style={{ color: UI.textDim, marginTop: 2 }}>
            Counters are published on the App Service Plan, so they cover every site sharing it — not this site alone. Azure allocates a fixed SNAT port budget per worker (128 ports per unique destination by default), and a TIME_WAIT socket holds its port for ~4 minutes, so churn — not concurrency — is what exhausts the budget.
          </div>
        </SocketSection>
      )}

      {/* Records */}
      {details.length > 0 && (() => {
        const grouped = details.reduce<Map<string, { d: typeof details[number]; count: number; weight: number }>>((map, d) => {
          const key = `${d.operation_Name || '(unknown path)'}|${d.innermostType || d.type}`;
          const ex = map.get(key);
          if (ex) { ex.count++; ex.weight += d.itemCount || 1; }
          else map.set(key, { d, count: 1, weight: d.itemCount || 1 });
          return map;
        }, new Map());
        return (
          <SocketSection label={`Records (${details.length}${details.length >= 50 ? ' shown, newest first' : ''})`}>
            {Array.from(grouped.values()).map(({ d, count, weight }, j) => {
              const frame = d.parsedStack ? getMeaningfulFrame(d.parsedStack) : null;
              return (
                <div key={j} style={{ display: 'flex', alignItems: 'flex-start', gap: 6, marginBottom: 3 }}>
                  <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <span style={{ color: UI.text }} title={d.operation_Name}>{d.operation_Name || '(unknown path)'}</span>
                      {/* Hidden when it duplicates the stack frame printed below */}
                      {d.method && d.method !== frame?.method && (
                        <span style={{ color: '#a371f7' }} title="Method that threw">{d.method}</span>
                      )}
                      {d.cloud_RoleInstance && <span style={{ color: UI.textDim }} title="Instance">@{d.cloud_RoleInstance}</span>}
                      {d.handledAt && <span style={{ color: d.handledAt.toLowerCase() === 'unhandled' ? UI.error : UI.textDim }} title="handledAt">{d.handledAt}</span>}
                    </div>
                    <div style={{ color: UI.error, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={d.innermostMessage || d.outerMessage}>
                      {d.innermostMessage || d.outerMessage || '—'}
                    </div>
                    {(d.innermostType || d.innermostMethod || d.assembly) && (
                      <div style={{ color: UI.textDim, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        {d.innermostType && <span title="Innermost type">{d.innermostType}</span>}
                        {d.assembly && <span style={{ color: '#a371f7', opacity: 0.7 }} title="Assembly">{d.assembly}</span>}
                        {d.innermostMethod && <span style={{ color: '#a371f7', opacity: 0.7 }} title="Innermost method">{d.innermostMethod}</span>}
                      </div>
                    )}
                    {frame && (
                      <div style={{ color: UI.success, fontFamily: 'monospace' }} title="Most meaningful stack frame">
                        {frame.method}{frame.fileName ? ` @ ${frame.fileName}${frame.line ? `:${frame.line}` : ''}` : ''}
                      </div>
                    )}
                  </div>
                  <span
                    className="tabular-nums"
                    style={{ width: 46, textAlign: 'right', flexShrink: 0, color: UI.error, fontWeight: 600, marginTop: 1 }}
                    title={weight > count ? `${weight.toLocaleString()} occurrences, from ${count} sampled record${count === 1 ? '' : 's'}` : `${weight.toLocaleString()} occurrence${weight === 1 ? '' : 's'}`}
                  >{weight.toLocaleString()}</span>
                </div>
              );
            })}
          </SocketSection>
        );
      })()}
    </>
  );
}

export { getStatus } from './status';
/** Instance rows as the Instances block shows them: FE and API merged by name, an
 *  instance with neither a health figure nor a series left out. Shared with Copy for
 *  Teams so the paste can never count a different set than the card. */
function deriveInstanceRows(metrics: AppMetrics, rangeEnd: string | undefined) {
  const feInstances = metrics.instances ?? [];
  const apiInstances = metrics.apiInstances ?? [];
  const feNames = new Set(feInstances.map(i => i.name.toLowerCase()));
  const apiNames = new Set(apiInstances.map(i => i.name.toLowerCase()));
  const allInstances = [
    ...feInstances.map(i => ({ ...i, role: apiNames.has(i.name.toLowerCase()) ? 'both' : 'fe' as const })),
    ...apiInstances
      .filter(i => !feNames.has(i.name.toLowerCase()))
      .map(i => ({ ...i, role: 'api' as const })),
  ];

  // Derived once and used by both the collapsed header summary and the
  // expanded chart, so the latest-health figures in the two can never
  // disagree.
  return allInstances.map((inst, i) => {
    const shortInstName = inst.name.split('_').slice(-1)[0] || inst.name;
    const apiOnly = inst.role === 'api';
    const activeSeries = apiOnly
      ? (metrics.apiInstanceHealthSeries ?? [])
      : (metrics.instanceHealthSeries ?? []);
    const seriesIdx = activeSeries.findIndex(
      s => s.name === inst.name ||
           s.name.toLowerCase() === inst.name.toLowerCase() ||
           s.name.toLowerCase().includes(shortInstName.toLowerCase()) ||
           inst.name.toLowerCase().includes(s.name.toLowerCase())
    );
    const series = seriesIdx >= 0 ? activeSeries[seriesIdx] : undefined;
    const points = series?.series ?? [];
    const vals = points.map(p => p.v);
    const apiOnlyIdx = apiOnly
      ? apiInstances.filter(a => !feNames.has(a.name.toLowerCase())).findIndex(a => a.name === inst.name)
      : -1;
    const colorIdx = apiOnly
      ? (feInstances.length + (apiOnlyIdx >= 0 ? apiOnlyIdx : i)) % INSTANCE_PALETTE.length
      : seriesIdx >= 0 ? seriesIdx % INSTANCE_PALETTE.length : i % INSTANCE_PALETTE.length;
    // API instances with no metric data still have an ARM health status.
    const statusFallback = (apiOnly && inst.healthPct === null && !vals.length)
      ? (inst.healthStatus === 'Healthy' ? 100 : inst.healthStatus === 'Degraded' ? 70 : inst.healthStatus === 'Stopped' ? 0 : null)
      : null;
    const fallbackPct = inst.healthPct ?? statusFallback;
    const avg = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : fallbackPct;
    const minVal = vals.length ? Math.min(...vals) : fallbackPct;
    // Latest = the most recent bucket in which the instance actually
    // served traffic. No-data buckets are excluded upstream, so this
    // is a real reading rather than an assumed 100%.
    const latest = vals.length ? (vals[vals.length - 1] ?? null) : fallbackPct;
    const shortName = inst.name.split('_').slice(-2).join('_') || inst.name;
    const seriesRoleName = series?.roleName ?? null;

    // Lifecycle. A point exists in the series only for buckets where
    // the instance produced traffic, so the first point ≈ when it came
    // online and the last ≈ its final activity. An instance still
    // reporting at the end of the range is shown as running to the
    // range end rather than to its last bucket, which would otherwise
    // read as though it had disappeared.
    const firstSeenIso = points.length ? (points[0]?.t ?? null) : null;
    const lastSeenIso = points.length ? (points[points.length - 1]?.t ?? null) : null;
    const fmtDt = (iso: string) => new Date(iso).toLocaleString(undefined, {
      month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    });
    const rangeEndMs = rangeEnd ? new Date(rangeEnd).getTime() : Date.now();
    const stillActive = lastSeenIso
      ? (rangeEndMs - new Date(lastSeenIso).getTime()) <= 15 * 60 * 1000
      : false;
    const lifecycle = firstSeenIso && lastSeenIso
      ? `${fmtDt(firstSeenIso)} → ${stillActive ? fmtDt(new Date(rangeEndMs).toISOString()) : fmtDt(lastSeenIso)}`
      : null;

    return {
      name: inst.name,
      label: seriesRoleName ? `${seriesRoleName}: ${shortName}` : shortName,
      shortName, seriesRoleName, avg, minVal, latest, points,
      lifecycle, stillActive, healthStatus: inst.healthStatus,
      color: INSTANCE_PALETTE[colorIdx] ?? UI.textMuted,
    };
  }).filter(r => r.avg !== null || r.points.length > 0);
}

const STATUS_COLORS: Record<Status, string> = {
  healthy:  UI.success,
  warning:  UI.warning,
  critical: 'hsl(var(--destructive))',
};

const STATUS_BORDER: Record<Status, string> = {
  healthy:  '',
  warning:  'oklch(0.5 0.15 75)',
  critical: 'hsl(var(--destructive) / 0.5)',
};

interface AzureAppCardProps {
  appKey: string;
  metrics: AppMetrics;
  loading: boolean;
  detailsLoading?: boolean;
  detailsLoaded?: boolean;
  onRequestDetails?: () => void;
  snatLoading?: boolean;
  /** The restart detector round trip is in flight. Fired with the initial load, so the
   *  row must distinguish 'not known yet' from 'no restarts'. */
  restartsLoading?: boolean;
  /** Restart detector results for this app. Passed in rather than read off `metrics`: the
   *  hook keeps them in their own map so a fast cached result cannot be dropped. */
  restarts?: RestartResult | null;
  apiRestarts?: RestartResult | null;
  /** The crash-monitoring detector round trip is in flight. Unlike restarts this is
   *  fired only on expand — see onRequestCrashes. */
  crashesLoading?: boolean;
  /** Crash-monitoring detector results for this app. Same reasoning as `restarts`:
   *  passed in rather than read off `metrics`, kept in the hook's own map. */
  crashes?: CrashResult | null;
  apiCrashes?: CrashResult | null;
  /** The release fetch is in flight — the header reads "…" rather than "none". */
  releasesLoading?: boolean;
  /** Releases for this app: a marker on every chart plus the header's last release. */
  releases?: ReleaseResult | null;
  apiReleases?: ReleaseResult | null;
  /** Per-endpoint dependency lookups for this card, keyed by `${site}|${endpoint}`. */
  endpointDeps?: Record<string, EndpointDepsState>;
  onRequestEndpointDeps?: ((site: 'fe' | 'api', endpoint: string) => void) | undefined;
  onRequestSnat?: () => void;
  onRequestRestarts?: () => void;
  onRequestCrashes?: () => void;
  azureSettings: AzureSettings;
  uptimeRobotApiKey?: string | undefined;
  uptimeRobotMonitorIds?: string[] | undefined;
  rangeStart?: string | undefined;
  rangeEnd?: string | undefined;
  /** Blocks the page hides on every card (incident mode, a devforge:// link), on top of the card's own choice. */
  hiddenBlocks?: ReadonlySet<HealthBlockKey> | undefined;
  /** How long each data source took for this card (main-process timings). */
  timings?: Record<string, SourceTiming> | undefined;
  /** "Compare with": the same window a day or a week earlier, drawn faintly under CPU / memory and 5xx. */
  baseline?: CardBaseline | null | undefined;
}


const AI_STATUS_COLORS = { healthy: UI.success, warning: UI.warning, critical: UI.error } as const;
/** Width (px) of the Copy for Teams metrics table. */
const TEAMS_COPY_WIDTH = 760;
/** Width (px) the Copy for Teams chart is rendered at. Teams ignores the width attribute
 *  and fits a pasted image into roughly 590x170, so only the aspect ratio decides how big
 *  it shows: this width over the 320px chart plus legend (~3.4:1) fills that box. */
const TEAMS_CHART_WIDTH = 1180;

/**
 * Wrapped in memo because the page holds every card's async state in one place: a restart
 * summary or a dependency lookup landing for ONE app re-rendered all of them, and each
 * card is a ~200px multi-series chart plus several tables. The page passes stable
 * callbacks and a stable `endpointDeps` slice so this actually bites.
 */
export const AzureAppCard = React.memo(AzureAppCardInner);

function AzureAppCardInner({ appKey, metrics, loading, detailsLoading = false, detailsLoaded = false, onRequestDetails, snatLoading = false, onRequestSnat, restartsLoading = false, restarts, apiRestarts, onRequestRestarts, crashesLoading = false, crashes, apiCrashes, onRequestCrashes, releasesLoading = false, releases, apiReleases, endpointDeps = {}, onRequestEndpointDeps, azureSettings, uptimeRobotApiKey, uptimeRobotMonitorIds, rangeStart, rangeEnd, hiddenBlocks, timings, baseline }: AzureAppCardProps) {
  const { elementRef: cardRef, isCopying } = useCopyElementAsImage<HTMLDivElement>({
    // No timestamp here: the hook appends its own, and Date.now() in a prop gave the
    // copy callback a new identity on every single render.
    fileNamePrefix: `azure-${appKey}`,
    backgroundColor: UI.background,
  });

  const { monitors: urMonitors, loading: urLoading, error: urError, ms: urMs } = useUptimeRobotMonitor(uptimeRobotApiKey, uptimeRobotMonitorIds, rangeStart, rangeEnd);
  // High-frequency bursts plus the (frontend) Users row's top clients. The Users row shows
  // the same reputation badges, and the hook only resolves addresses it is given — seeding
  // it from bursts alone left every top-client row permanently unbadged. API top clients
  // aren't shown any more, so they aren't looked up.
  const lookupIps = [
    ...(metrics.requestInsights?.highFreq ?? []),
    ...(metrics.apiRequestInsights?.highFreq ?? []),
  ].map(u => u.ip).concat(
    (metrics.requestInsights?.userInsights?.topIps ?? []).map(c => c.ip).filter(isIpAddress),
  );
  const ipReputations = useIpReputation(lookupIps);
  const [urExpanded, setUrExpanded] = useState(false);
  const [usersExpanded, setUsersExpanded] = useState(false);
  const [pageLoadExpanded, setPageLoadExpanded] = useState(false);
  // Every chart on this card used to share one hover group, so a spike found in the
  // Response or Instances chart lined up against CPU/memory without eyeballing the
  // x-axis. Turned off: Recharts' synced-tooltip broadcast re-renders every chart in
  // the group on each mousemove, and a card with several charts open made hovering
  // any one of them noticeably laggy. `undefined` here is what disables it — see
  // `syncProps` in azureMetricChart.tsx, which drops `syncId` entirely when falsy.
  const hoverSyncId: string | undefined = undefined;
  const [hiddenMetrics, setHiddenMetrics] = useState<Set<string>>(new Set());
  const [snatPortsExpanded, setSnatPortsExpanded] = useState(false);
  const [snatApiPortsExpanded, setSnatApiPortsExpanded] = useState(false);
  const [restartsExpanded, setRestartsExpanded] = useState(false);
  const [anomalyExpanded, setAnomalyExpanded] = useState(false);
  const [restartsAPIExpanded, setRestartsAPIExpanded] = useState(false);
  const [crashesExpanded, setCrashesExpanded] = useState(false);
  const [crashesAPIExpanded, setCrashesAPIExpanded] = useState(false);
  // Mirrors the panel's own selection so the card knows which endpoint's dependency
  // lookup to hand back down. Held here rather than lifted out of the panel entirely:
  // the panel owns the selection, this is only the echo needed to address the cache.
  const [perfFeSelected, setPerfFeSelected] = useState('');
  const [perfApiSelected, setPerfApiSelected] = useState('');
  const [perfExpanded, setPerfExpanded] = useState(false);
  // Stable identities: the panel asks for its selection from an effect keyed on the
  // callback, so an inline arrow would re-fire it on every render of the card.
  const requestFeDeps = useCallback((ep: string) => {
    setPerfFeSelected(ep);
    onRequestEndpointDeps?.('fe', ep);
  }, [onRequestEndpointDeps]);
  const requestApiDeps = useCallback((ep: string) => {
    setPerfApiSelected(ep);
    onRequestEndpointDeps?.('api', ep);
  }, [onRequestEndpointDeps]);
  const [perfAPIExpanded, setPerfAPIExpanded] = useState(false);
  const [errorsExpanded, setErrorsExpanded] = useState(false);
  const [errTab, setErrTab] = useState<ExcTab>('generic');
  const [errAPITab, setErrAPITab] = useState<ExcTab>('generic');
  const [availExpanded, setAvailExpanded] = useState(false);
  // Clicking an instance in the legend isolates its line; clicking it again (or
  // a signature change wiping out its row) goes back to all instances.
  const [selectedInstanceName, setSelectedInstanceName] = useState<string | null>(null);
  // Section-level collapse for the FE / API blocks. Open by default — side by
  // side they fit without crowding the card, and they carry the figures a card
  // is opened to read. Remarks has no collapse state: it's always shown.
  const [feSectionOpen, setFeSectionOpen] = useState(true);
  const [apiSectionOpen, setApiSectionOpen] = useState(true);
  // Whole-card collapse. Open by default — a single app should still land fully
  // expanded; this exists so a multi-app fetch can be folded down to one line each.
  const [cardCollapsed, setCardCollapsed] = useState(false);
  const [verdictTarget, setVerdictTarget] = useState<ReleaseVerdictTarget | null>(null);
  const [fiveXxTarget, setFiveXxTarget] = useState<FiveXxTarget | null>(null);
  // The card's own Blocks choice; the page's mask (incident mode, a link) hides on top of it,
  // so dropping the mask brings back exactly what the card showed before.
  const [ownBlocks, setOwnBlocks] = useState(
    () => Object.fromEntries(HEALTH_BLOCKS.map(b => [b.key, true])) as Record<HealthBlockKey, boolean>);
  const visibleBlocks = useMemo(() => (hiddenBlocks?.size
    ? Object.fromEntries(HEALTH_BLOCKS.map(b => [b.key, ownBlocks[b.key] && !hiddenBlocks.has(b.key)])) as Record<HealthBlockKey, boolean>
    : ownBlocks), [ownBlocks, hiddenBlocks]);
  const toggleBlock = (key: HealthBlockKey) =>
    setOwnBlocks(prev => ({ ...prev, [key]: !prev[key] }));
  // "Compare with", split per chart: CPU / memory, then each site's 5xx.
  // Memory only when the units agree: either side can fall back from % to working set in MB.
  const chartBaseline = useMemo(() => baseline && {
    label: baseline.label, offsetMs: baseline.offsetMs, cpu: baseline.metrics.cpu,
    memory: baseline.metrics.memUnit === metrics.memUnit ? baseline.metrics.memory : { avg: 0, max: 0, p99: 0, series: [] },
  }, [baseline, metrics.memUnit]);
  const feBaseline = useMemo(() => baseline && { label: baseline.label, offsetMs: baseline.offsetMs, failed: baseline.metrics.failedRequestsSeries }, [baseline]);
  const apiBaseline = useMemo(() => baseline && { label: baseline.label, offsetMs: baseline.offsetMs, failed: baseline.metrics.apiFailedRequestsSeries }, [baseline]);
  const [selectedErrType, setSelectedErrType] = useState<string | null>(null);
  const [errAPIExpanded, setErrAPIExpanded] = useState(false);
  const [selectedErrAPIType, setSelectedErrAPIType] = useState<string | null>(null);

  useEffect(() => {
    setUrExpanded(false);
    setErrorsExpanded(false);
    setAvailExpanded(false);
    setErrAPIExpanded(false);
    setPerfExpanded(false);
    setPerfAPIExpanded(false);
    setUsersExpanded(false);
    setPageLoadExpanded(false);
    setSnatPortsExpanded(false);
    setSnatApiPortsExpanded(false);
    setSelectedErrType(null);
    setSelectedErrAPIType(null);
    setAiRemark(null);
  }, [metrics.cpu.avg]);



  // Eagerly fetch details when the request insights are available (top dependency % needs them)
  useEffect(() => {
    if (!metrics.appInsightsConfigured || !metrics.requestInsights || metrics.requestInsights.error) return;
    if (detailsLoaded || detailsLoading) return;
    onRequestDetails?.();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [metrics.appInsightsConfigured, !!metrics.requestInsights]);

  // SNAT charts are fetched as soon as the card has metrics rather than on expand:
  // the collapsed row carries the pending and failed totals, and those have to be
  // there when the card is generated — including in an exported image, which never
  // gets a click. The hook de-duplicates, so a later expand costs nothing.
  useEffect(() => {
    if (metrics.type !== 'appservice') return;
    if (loading || metrics.snat !== undefined) return;
    onRequestSnat?.();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appKey, metrics.type, loading, metrics.snat === undefined]);

  // PT1M data fetched separately for the incidents panel — avoids dashboard-interval gaps
  const [incidentDetailMetrics, setIncidentDetailMetrics] = useState<AppMetrics | null>(null);
  const [incidentDetailLoading, setIncidentDetailLoading] = useState(false);

  const [isTeamsCopying, setIsTeamsCopying] = useState(false);

  // AI health remarks — Claude verdict over a compact metrics summary
  const [aiRemark, setAiRemark] = useState<{ status: 'healthy' | 'warning' | 'critical'; remarks: string } | null>(null);
  const [aiRemarkLoading, setAiRemarkLoading] = useState(false);

  // Remarks read the main metrics, the App Insights details (response times) and the
  // UptimeRobot logs. Built from a half-loaded card they read "No slow response" until
  // the details land and flip, so hold them until all three are in.
  const remarksReady = !loading && !detailsLoading && !urLoading;

  const generateAiRemarks = async () => {
    if (aiRemarkLoading || !remarksReady) return;
    setAiRemarkLoading(true);
    try {
      const downLogs = urMonitors.flatMap(m => (m.logs ?? []).filter(l => l.type === 1));
      const heuristic = buildRemarks(metrics, rangeStart, rangeEnd, visibleBlocks, urMonitors);
      const summary = {
        app: metrics.label || appKey,
        rangeStart: rangeStart ?? metrics.cpu.series[0]?.t ?? null,
        rangeEnd: rangeEnd ?? metrics.cpu.series.at(-1)?.t ?? null,
        cpu: { avg: metrics.cpu.avg, p99: metrics.cpu.p99, max: metrics.cpu.max, unit: '%' },
        memory: { avg: metrics.memory.avg, p99: metrics.memory.p99, max: metrics.memory.max, unit: metrics.memUnit },
        dbCpu: (metrics.dbCpu?.series?.length ?? 0) > 0 ? { avg: metrics.dbCpu!.avg, p99: metrics.dbCpu!.p99, max: metrics.dbCpu!.max, unit: '%' } : null,
        dbMemory: (metrics.dbMemory?.series?.length ?? 0) > 0 ? { avg: metrics.dbMemory!.avg, p99: metrics.dbMemory!.p99, max: metrics.dbMemory!.max, unit: '%' } : null,
        responseTimeSec: (() => {
          // Same figures the Response row shows, converted to seconds for the prompt.
          const sp = metrics.requestInsights?.responseInsights?.spread;
          return sp ? { avg: sp.avgMs / 1000, p99: sp.p99 / 1000, max: sp.maxMs / 1000 } : null;
        })(),
        availabilityPct: metrics.availability?.pct ?? null,
        requestsTotal: metrics.requests?.total ?? null,
        failedRequestsTotal: metrics.failedRequests?.total ?? null,
        uptimeRobot: urMonitors.length > 0 ? {
          incidents: downLogs.length,
          downtimeMins: Math.round(downLogs.reduce((s, l) => s + l.duration, 0) / 60),
        } : null,
        planSku: metrics.plan?.sku ?? null,
        heuristic: heuristic.text || null,
      };
      const result = await window.electronAPI.incidentReport.aiRemarks({ summary });
      if (!result.success || !result.remarks) throw new Error(result.error ?? 'AI remarks failed');
      setAiRemark({ status: result.status ?? 'warning', remarks: result.remarks });
      toast.success('AI remarks generated');
    } catch (e: any) {
      toast.error('AI remarks failed', { description: e?.message });
    } finally {
      setAiRemarkLoading(false);
    }
  };

  const copyForTeams = async () => {
    const card = cardRef.current;
    if (!card || isCopying || isTeamsCopying) return;
    setIsTeamsCopying(true);

    // A collapsed card has no chart in the DOM to screenshot. Expand and let two
    // frames pass — one to commit the re-render, one for Recharts to size and paint
    // into its new container — before querying for it. Left expanded afterwards, so
    // what was copied is what's on screen.
    if (cardCollapsed) {
      setCardCollapsed(false);
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }

    // A taller-than-on-screen chart is captured for Teams (see [data-teams-chart-tall]
    // below) so the pasted image isn't dwarfed by the metrics table underneath.
    // Resizing the live on-screen chart right before capture raced Recharts' own
    // ResizeObserver — html2canvas would sometimes grab it mid-remeasure, half-sized.
    // The tall version stays permanently mounted (off-screen, never toggled) so it's
    // always already settled by the time this runs.
    const chartEl = (card.querySelector('[data-teams-chart-tall]') as HTMLElement | null)
      ?? (card.querySelector('[data-teams-chart]') as HTMLElement | null) ?? card;

    const fmtFullSgt = (d: Date) => d.toLocaleString('en-GB', {
      timeZone: 'Asia/Singapore', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
    }) + ' SGT';
    const endRaw = rangeEnd ?? metrics.cpu.series.at(-1)?.t;
    const endLabel = endRaw ? fmtFullSgt(new Date(endRaw)) : '—';
    const appName = metrics.label || appKey;

    // The same lines the Remarks panel shows: the AI verdict when generated, else the
    // remark story. Colours are CSS vars, which mean nothing once pasted, so resolve them.
    const toneColor: Record<StoryTone, string> = { ok: UI.success, info: UI.info, warning: UI.warning, critical: UI.error };
    const remarkLines = (aiRemark
      ? [{ text: aiRemark.remarks, color: AI_STATUS_COLORS[aiRemark.status], items: [] as string[] }]
      : remarkStory.map(l => ({ text: l.text, color: toneColor[l.tone], items: l.items ?? [] })))
      .map(l => ({ ...l, color: resolveCssColor(l.color, '#333') }));

    // Metrics get their own table (Average/P99/Max are literal there); SNAT and
    // UptimeRobot are status summaries wedged into the same three columns, so they
    // read as a separate "Status" table rather than odd rows inside the metrics one.
    // `colors` (Average, P99, Max): each metric's chart line colour. Only the strong shade —
    // Teams turns pale colours white on paste (see CHART_COLORS).
    const TEAMS_CPU = CHART_COLORS.cpuMax, TEAMS_MEM = CHART_COLORS.memMax, TEAMS_DB_CPU = CHART_COLORS.dbCpuMax, TEAMS_DB_MEM = CHART_COLORS.dbMemMax;
    type CopyRow = { name: string; avg: string; p99: string; max: string; colors?: [string | undefined, string | undefined, string | undefined] };
    const rows: CopyRow[] = [];
    const statusRows: CopyRow[] = [];
    if (visibleBlocks.cpu) rows.push({
      name: 'CPU',
      avg: `${(+metrics.cpu.avg).toFixed(2)}%`, p99: `${(+metrics.cpu.p99).toFixed(2)}%`, max: `${(+metrics.cpu.max).toFixed(2)}%`,
      colors: [TEAMS_CPU, TEAMS_CPU, TEAMS_CPU],
    });
    if (visibleBlocks.memory) rows.push({
      name: 'Memory',
      avg: `${(+metrics.memory.avg).toFixed(2)}${metrics.memUnit}`, p99: `${(+metrics.memory.p99).toFixed(2)}${metrics.memUnit}`, max: `${(+metrics.memory.max).toFixed(2)}${metrics.memUnit}`,
      colors: [TEAMS_MEM, TEAMS_MEM, TEAMS_MEM],
    });
    if (visibleBlocks.database && (metrics.dbCpu?.series?.length ?? 0) > 0) rows.push({
      name: 'DB CPU',
      avg: `${(+metrics.dbCpu!.avg).toFixed(2)}%`, p99: `${(+metrics.dbCpu!.p99).toFixed(2)}%`, max: `${(+metrics.dbCpu!.max).toFixed(2)}%`,
      colors: [TEAMS_DB_CPU, TEAMS_DB_CPU, TEAMS_DB_CPU],
    });
    if (visibleBlocks.database && (metrics.dbMemory?.series?.length ?? 0) > 0) rows.push({
      name: 'DB Memory',
      avg: `${(+metrics.dbMemory!.avg).toFixed(2)}%`, p99: `${(+metrics.dbMemory!.p99).toFixed(2)}%`, max: `${(+metrics.dbMemory!.max).toFixed(2)}%`,
      colors: [TEAMS_DB_MEM, TEAMS_DB_MEM, TEAMS_DB_MEM],
    });
    // The same set and the same split the Instances row shows (summarizeInstances).
    const instanceRows = visibleBlocks.instances ? deriveInstanceRows(metrics, rangeEnd) : [];
    if (instanceRows.length) {
      const s = summarizeInstances(instanceRows);
      statusRows.push({
        name: 'Instances',
        avg: `${s.running.length.toLocaleString()} running`,
        p99: `${s.stopped.length.toLocaleString()} stopped`,
        max: `${s.total.toLocaleString()} total`,
        colors: instanceColors(s.running.length, s.stopped.length, s.total),
      });
    }
    // Mirrors the gating on the SnatPortsRows usages below: one combined row when
    // FE and API share a plan, otherwise a row per plan (API only when it has one
    // of its own — a shared or absent API already left it out of the picture).
    if (visibleBlocks.snat && metrics.type === 'appservice') {
      const snatRow = (name: string, snat: typeof metrics.snat) => {
        const { peakAllocated, peakUsed, failedTotal, pendingTotal } = snatSummary(snat);
        statusRows.push({
          name,
          avg: pendingTotal != null ? `${pendingTotal.toLocaleString()} pending` : '—',
          p99: failedTotal != null ? `${failedTotal.toLocaleString()} failed` : '—',
          max: peakAllocated != null
            ? `Peak - ${peakUsed != null ? peakUsed.toLocaleString() : '—'} / ${peakAllocated.toLocaleString()} - Allocated`
            : snat ? 'no port data' : '—',
          colors: snatColors(pendingTotal, failedTotal),
        });
      };
      if (metrics.apiSharesPlan === true) {
        snatRow('SNAT Ports', metrics.snat);
      } else {
        snatRow(metrics.apiSharesPlan === false ? 'SNAT Ports (FE)' : 'SNAT Ports', metrics.snat);
        if (metrics.apiSharesPlan === false) snatRow('SNAT Ports (API)', metrics.apiSnat);
      }
    }
    if (visibleBlocks.uptimerobot && urMonitors.length > 0) {
      const downLogs = urMonitors.flatMap(m => (m.logs ?? []).filter(l => l.type === 1));
      const totalIncidents = downLogs.length;
      const totalDownSec = downLogs.reduce((s, l) => s + l.duration, 0);
      const firstT = metrics.cpu.series[0]?.t;
      const lastT = metrics.cpu.series.at(-1)?.t;
      const spanSec = firstT && lastT ? (new Date(lastT).getTime() - new Date(firstT).getTime()) / 1000 : 0;
      const uptimePct = spanSec > 0 ? Math.round((1 - totalDownSec / spanSec) * 10000) / 100 : null;
      statusRows.push({
        name: 'UptimeRobot',
        avg: '—',
        p99: `${totalIncidents} incident${totalIncidents !== 1 ? 's' : ''}`,
        max: uptimePct != null ? `${uptimePct.toFixed(2)}% uptime` : '—',
        colors: uptimeColors(totalIncidents, uptimePct),
      });
    }

    try {
      const html2canvas = await loadHtml2Canvas();
      // html2canvas parses this string with its own CSS parser and cannot see the
      // app's custom properties: `hsl(var(--background))` reaches its hsl parser with a
      // var() token where the hue belongs and throws "Unsupported angle type". Flatten
      // the token to a literal first.
      const captureBackground = resolveCssColor(UI.background);
      const canvas: HTMLCanvasElement = await html2canvas(chartEl, {
        backgroundColor: captureBackground, scale: 2, logging: false, useForeignObject: false,
      });
      const imageBlob = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob(b => b ? resolve(b) : reject(new Error('toBlob failed')), 'image/png'),
      );
      const dataUrl = canvas.toDataURL('image/png');

      // The chart sits above the Performance row and is drawn whether or not the row is
      // expanded, so this finds it as long as the section and the block are on screen —
      // a hidden block leaves no [data-teams-perf-chart] node, and is simply left out.
      const capturePerfChart = async (tag: 'fe' | 'api') => {
        const el = card.querySelector(`[data-teams-perf-chart="${tag}"]`) as HTMLElement | null;
        if (!el) return null;
        const perfCanvas = await html2canvas(el, { backgroundColor: captureBackground, scale: 2, logging: false, useForeignObject: false });
        return perfCanvas.toDataURL('image/png');
      };
      const fePerfUrl = await capturePerfChart('fe');
      const apiPerfUrl = await capturePerfChart('api');
      const tableStyle = 'style="border-collapse:collapse;font-family:sans-serif;font-size:13px;"';
      // The chart already shows the shape over time; these are the same totals as the
      // on-screen Performance row's own summary cells, one labelled figure at a time
      // rather than packed into that row's dense "5xx (%) / 4xx (%) / total" form.

      // The figures go in whenever that side has request telemetry, with or without a
      // chart image: a capture that could not be taken (block hidden, card off screen)
      // used to take the whole block with it, so a paste silently lost the numbers too.
      const perfSides = ([
        { label: 'Frontend', url: fePerfUrl, perf: metrics.requestInsights?.performance },
        { label: 'API', url: apiPerfUrl, perf: metrics.apiRequestInsights?.performance },
      ] as const)
        .filter(s => hasPerfData(s.perf))
        .map(s => ({ label: s.label, url: s.url, f: perfSummary(s.perf) }));

      // The charts sit side by side, each under its own label, in a borderless layout
      // table (the one side-by-side layout Teams keeps on paste); the figures follow in one table.
      const perfCharts = perfSides.length
        ? `<p style="margin:0;">&nbsp;</p>` +
          `<table cellspacing="0" cellpadding="0" style="border-collapse:collapse;width:100%;"><tr>` +
          perfSides.map((s, i) =>
            `<td valign="top" style="width:${100 / perfSides.length}%;padding:0${i > 0 ? ' 0 0 8px' : ''};">` +
            `<p style="font-weight:700;margin:0;">${s.label}</p>` +
            (s.url ? `<img src="${s.url}" style="width:100%;display:block;"/>` : '') +
            `</td>`,
          ).join('') +
          `</tr></table>`
        : '';

      type PerfSummary = ReturnType<typeof perfSummary>;
      type PerfFigure = { name: string; value: (f: PerfSummary) => string; color?: (f: PerfSummary) => string | undefined };
      const perfFigures: { section: string; figures: PerfFigure[] }[] = [
        { section: 'Request', figures: [
          { name: 'total',      value: f => f.total.toLocaleString() },
          { name: 'successful', value: f => `${f.successful.toLocaleString()} (${fmtPct(f.successful, f.total)})`, color: () => PERF_COLORS.ok },
          { name: '4xx',        value: f => `${f.fourXx.toLocaleString()} (${fmtPct(f.fourXx, f.total)})`, color: f => f.fourXx > 0 ? PERF_COLORS.fourXx : undefined },
          { name: '5xx',        value: f => `${f.fiveXx.toLocaleString()} (${fmtPct(f.fiveXx, f.total)})`, color: f => f.fiveXx > 0 ? PERF_COLORS.fiveXx : undefined },
        ] },
        { section: 'Response', figures: [
          { name: 'P95 peak', value: f => fmtDuration(f.peakP95) },
          { name: 'average',  value: f => fmtDuration(f.avgMs) },
          { name: 'slowest',  value: f => fmtDuration(f.slowest) },
        ] },
      ];

      // One table, one value column per side, so Frontend and API read across a row
      // instead of being compared between two tables a chart-height apart.
      // Labelled and coloured the way the charts' own legends label them.
      // Side names head the columns once; section rows only carry their own name.
      const perfCell = (value: string, color?: string) =>
        `<td style="padding:4px 10px;${color ? `color:${color};` : ''}">${value}</td>`;
      const perfBlankCells = perfSides.map(() => `<td style="padding:4px 10px;"></td>`).join('');
      const perfTable = perfSides.length
        ? `<table border="1" cellspacing="0" ${tableStyle}>` +
          `<tr><td style="padding:4px 10px;"></td>` +
          perfSides.map(s => `<td style="padding:4px 10px;"><b>${s.label}</b></td>`).join('') +
          `</tr>` +
          perfFigures.map(({ section, figures }) =>
            `<tr><td style="padding:4px 10px;"><b>${section}</b></td>${perfBlankCells}</tr>` +
            figures.map(fig =>
              `<tr><td style="padding:4px 10px;">${fig.name}</td>` +
              perfSides.map(s => perfCell(fig.value(s.f), fig.color?.(s.f))).join('') +
              `</tr>`,
            ).join(''),
          ).join('') +
          `</table>`
        : '';

      /** The same figures for the plain-text flavour, laid out like the table. */
      const perfLines: string[] = perfSides.length
        ? [
            '',
            ['', ...perfSides.map(s => s.label)].join(' | '),
            ...perfFigures.flatMap(({ section, figures }) => [
              section,
              ...figures.map(fig => [fig.name, ...perfSides.map(s => fig.value(s.f))].join(' | ')),
            ]),
          ]
        : [];

      const valueCell = (v: string, color?: string) =>
        `<td align="right" style="padding:4px 10px;${color ? `color:${color};` : ''}">${v}</td>`;
      const toTableRows = (list: typeof rows) => list.map(r =>
        `<tr><td style="padding:4px 10px;"><b>${r.name}</b></td>` +
        valueCell(r.avg, r.colors?.[0]) + valueCell(r.p99, r.colors?.[1]) + valueCell(r.max, r.colors?.[2]) + `</tr>`,
      ).join('');
      const htmlBody =
        `<div style="display:block;font-family:sans-serif;font-size:13px;">` +
        `<p style="font-weight:700;font-size:14px;margin:0;">Health Check Status - ${endLabel}</p>` +
        `<p style="margin:0;">App Service Plan: <b>${appName}</b></p>` +
        `<p style="margin:0;">&nbsp;</p>` +
        // Teams ignores these widths (see TEAMS_CHART_WIDTH); they size it for other paste targets.
        // Keep it outside the table: an image inside a cell pastes inline and trips the
        // "paste limit exceeded" error instead of being uploaded as an image.
        `<p style="margin:0;"><img src="${dataUrl}" width="${TEAMS_COPY_WIDTH}" style="width:${TEAMS_COPY_WIDTH}px;display:block;"/></p>` +
        `<table border="1" cellspacing="0" width="${TEAMS_COPY_WIDTH}" style="border-collapse:collapse;font-family:sans-serif;font-size:13px;width:${TEAMS_COPY_WIDTH}px;">` +
        `<tr><td style="padding:4px 10px;"><b>Metrics</b></td><td align="right" style="padding:4px 10px;"><b>Average</b></td><td align="right" style="padding:4px 10px;"><b>P99</b></td><td align="right" style="padding:4px 10px;"><b>Max</b></td></tr>` +
        toTableRows(rows) +
        // One table so the status rows share the metrics columns; a blank row separates them.
        (statusRows.length
          ? `<tr><td colspan="4" style="padding:4px 10px;">&nbsp;</td></tr>` + toTableRows(statusRows)
          : '') +
        `</table>` +
        perfCharts +
        perfTable +
        `<p style="margin:0;">&nbsp;</p>` +
        `<p style="margin:0;"><b style="color:#555;">Remarks:</b></p>` +
        (remarkLines.length
          // A line's detail (the active 4xx/5xx codes) nests under it in the normal text colour.
          ? `<ul style="margin:0;padding-left:20px;">${remarkLines.map(l =>
              `<li><span style="color:${l.color};">${l.text}</span>` +
              (l.items.length ? `<ul style="margin:0;padding-left:20px;">${l.items.map(it => `<li>${it}</li>`).join('')}</ul>` : '') +
              `</li>`).join('')}</ul>`
          : `<p style="margin:0;">—</p>`) +
        `</div>`;
      const plainText = [
        `Health Check Status - ${endLabel}`,
        `App Service Plan: ${appName}`,
        '',
        'Metrics | Average | P99 | Max',
        ...rows.map(r => `${r.name} | ${r.avg} | ${r.p99} | ${r.max}`),
        ...(statusRows.length ? ['', ...statusRows.map(r => `${r.name} | ${r.avg} | ${r.p99} | ${r.max}`)] : []),
        ...perfLines,
        '',
        'Remarks:',
        ...(remarkLines.length ? remarkLines.flatMap(l => [`- ${l.text}`, ...l.items.map(it => `    - ${it}`)]) : ['—']),
      ].join('\n');

      await navigator.clipboard.write([
        new ClipboardItem({
          'image/png': imageBlob,
          'text/html': new Blob([htmlBody], { type: 'text/html' }),
          'text/plain': new Blob([plainText], { type: 'text/plain' }),
        }),
      ]);
      toast.success('Copied for Teams');
    } catch (err: any) {
      console.error('Copy for Teams failed:', err);
      toast.error('Copy for Teams failed', { description: err?.message });
    } finally {
      setIsTeamsCopying(false);
    }
  };

  // Copy for Teams for one side alone: its chart, its request and response figures,
  // and its exception, restart and crash counts. '—' marks a figure not loaded yet.
  const [siteCopying, setSiteCopying] = useState<'fe' | 'api' | null>(null);
  const copySiteForTeams = async (site: 'fe' | 'api') => {
    const card = cardRef.current;
    if (!card || siteCopying) return;
    setSiteCopying(site);
    const isFe = site === 'fe';
    const label = isFe ? 'Frontend' : 'API';
    // A collapsed card or section has no chart in the DOM; open it and let it paint.
    if (cardCollapsed || !(isFe ? feSectionOpen : apiSectionOpen)) {
      setCardCollapsed(false);
      (isFe ? setFeSectionOpen : setApiSectionOpen)(true);
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }
    try {
      const insights = isFe ? metrics.requestInsights : metrics.apiRequestInsights;
      const f = hasPerfData(insights?.performance) ? perfSummary(insights?.performance) : null;
      const hasExc = (isFe ? metrics.appInsightsConfigured : apiHasInsights) && !!insights && !insights.error;
      const excTotal = hasExc ? excBucketCounts(insights).total : null;
      const r = isFe ? restarts : apiRestarts;
      const c = isFe ? crashes : apiCrashes;
      const rt = r ? restartTotals(r) : null;
      const crashTotal = c ? crashTotals(c).total : null;
      const ok = resolveCssColor(UI.success), warn = resolveCssColor(UI.warning), bad = resolveCssColor(UI.error);

      const sections: SiteCopySection[] = [];
      if (f) sections.push(
        { section: 'Request', rows: [
          { name: 'total',      value: f.total.toLocaleString() },
          { name: 'successful', value: `${f.successful.toLocaleString()} (${fmtPct(f.successful, f.total)})`, color: PERF_COLORS.ok },
          { name: '4xx',        value: `${f.fourXx.toLocaleString()} (${fmtPct(f.fourXx, f.total)})`, color: f.fourXx > 0 ? PERF_COLORS.fourXx : undefined },
          { name: '5xx',        value: `${f.fiveXx.toLocaleString()} (${fmtPct(f.fiveXx, f.total)})`, color: f.fiveXx > 0 ? PERF_COLORS.fiveXx : undefined },
        ] },
        { section: 'Response', rows: [
          { name: 'P95 peak', value: fmtDuration(f.peakP95) },
          { name: 'average',  value: fmtDuration(f.avgMs) },
          { name: 'slowest',  value: fmtDuration(f.slowest) },
        ] },
      );
      sections.push({ section: 'Health', rows: [
        { name: 'Exceptions', value: excTotal != null ? excTotal.toLocaleString() : '—',
          color: excTotal == null ? undefined : excTotal === 0 ? ok : excTotal <= 10 ? warn : bad },
        // Restarts and crashes come from App Service Diagnostics, so other app types have none.
        ...(metrics.type === 'appservice' ? [
          { name: 'Restarts', value: rt ? `${rt.total.toLocaleString()} restart${rt.total === 1 ? '' : 's'}${rt.byCause.length ? ` (${rt.byCause.map(b => `${b.cause} ×${b.count}`).join(', ')})` : ''}` : '—',
            color: rt ? (rt.total === 0 ? ok : warn) : undefined },
          { name: 'Crashes', value: crashTotal != null ? `${crashTotal.toLocaleString()} crash${crashTotal === 1 ? '' : 'es'}` : '—',
            color: crashTotal == null ? undefined : crashTotal === 0 ? ok : bad },
        ] : []),
      ] });

      const endRaw = rangeEnd ?? metrics.cpu.series.at(-1)?.t;
      const endLabel = endRaw
        ? new Date(endRaw).toLocaleString('en-GB', { timeZone: 'Asia/Singapore', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' SGT'
        : '—';

      // The side's chart, when its Performance block is on screen to capture.
      const chartEl = card.querySelector(`[data-teams-perf-chart="${site}"]`) as HTMLElement | null;
      let imageBlob: Blob | null = null;
      let imageUrl: string | null = null;
      if (chartEl) {
        const html2canvas = await loadHtml2Canvas();
        const canvas: HTMLCanvasElement = await html2canvas(chartEl, {
          backgroundColor: resolveCssColor(UI.background), scale: 2, logging: false, useForeignObject: false,
        });
        imageBlob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
        imageUrl = canvas.toDataURL('image/png');
      }

      const { html, text } = buildSiteTeamsCopy({ title: `${label} - ${metrics.label || appKey} - ${endLabel}`, imageUrl, sections });
      await navigator.clipboard.write([
        new ClipboardItem({
          ...(imageBlob ? { 'image/png': imageBlob } : {}),
          'text/html': new Blob([html], { type: 'text/html' }),
          'text/plain': new Blob([text], { type: 'text/plain' }),
        }),
      ]);
      toast.success(`${label} copied for Teams`);
    } catch (err: any) {
      console.error('Copy for Teams failed:', err);
      toast.error('Copy for Teams failed', { description: err?.message });
    } finally {
      setSiteCopying(null);
    }
  };

  /** The Copy for Teams icon in a Frontend / API header. Stops the click from folding the section. */
  const siteCopyButton = (site: 'fe' | 'api') => {
    const label = site === 'fe' ? 'Frontend' : 'API';
    return (
      <Hint label={`Copy ${label} for Teams: chart, requests, response times, exceptions, restarts and crashes`}>
        <button
          type="button"
          aria-label={`Copy ${label} for Teams`}
          onClick={e => { e.stopPropagation(); void copySiteForTeams(site); }}
          disabled={siteCopying !== null}
          // text-primary: the same icon colour as the card's own Copy for Teams button.
          className="rounded p-0.5 text-primary hover:bg-muted disabled:opacity-50"
          data-html2canvas-ignore="true"
        >
          {siteCopying === site ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Share2 className="h-3.5 w-3.5" />}
        </button>
      </Hint>
    );
  };

  const hasUrIncidents = !urLoading && urMonitors.some(m => (m.logs ?? []).some(l => l.type === 1));
  useEffect(() => {
    if (!hasUrIncidents || !rangeStart || !rangeEnd) return;
    setIncidentDetailLoading(true);
    setIncidentDetailMetrics(null);
    window.electronAPI.azureMetrics.fetch({
      appKeys: [appKey],
      range: 'custom',
      config: azureSettings,
      customStart: rangeStart,
      customEnd: rangeEnd,
      granularity: 'PT1M',
    }).then(data => {
      const m = data[appKey];
      if (m) setIncidentDetailMetrics(m);
    }).catch(() => {}).finally(() => setIncidentDetailLoading(false));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasUrIncidents, rangeStart, rangeEnd, appKey]);

  // Memoized: a fresh object would re-render every chart reading the context on each
  // card render, which is the cost React.memo on this card exists to avoid. Above the
  // loading return, like every hook here. Keyed on the API name rather than the whole
  // settings object, which is rebuilt far more often than an app gains or loses an API.
  const releaseApiName = azureSettings?.apps?.find(a => a.name === appKey)?.apiName;
  const releaseSet = useMemo<ReleaseMarkerSet>(() => ({
    fe: releases?.events ?? [],
    api: releaseApiName ? (apiReleases?.events ?? []) : [],
    hasApi: !!releaseApiName,
  }), [releases, apiReleases, releaseApiName]);

  // Same window the cards' own downtime lookups use: the committed range, else the last 24h.
  const timelineStartMs = rangeStart ? Date.parse(rangeStart) : Date.now() - 24 * 3600 * 1000;
  const timelineEndMs = rangeEnd ? Date.parse(rangeEnd) : Date.now();
  // Skipped while both blocks that read it are hidden: it re-runs anomaly detection.
  const timelineLanes = useMemo(() => (visibleBlocks.timeline || visibleBlocks.remarks ? buildTimelineLanes({
    startMs: timelineStartMs, endMs: timelineEndMs, metrics, hasApi: !!releaseApiName,
    releases, apiReleases, restarts, apiRestarts, crashes, apiCrashes, urMonitors,
  }) : []),
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the ms values derive from rangeStart/rangeEnd
  [visibleBlocks.timeline, visibleBlocks.remarks, rangeStart, rangeEnd, metrics, releaseApiName, releases, apiReleases, restarts, apiRestarts, crashes, apiCrashes, urMonitors]);
  // What is active in the trailing bucket. Kept as remarks, not text, so an active
  // 4xx/5xx can be asked about: which codes, on which endpoints, at its peak.
  const nowRemarks = useMemo(
    () => activeRemarkList(collectRemarks(metrics, rangeEnd, urMonitors), visibleBlocks),
    [metrics, rangeEnd, urMonitors, visibleBlocks]);
  const breakdownTargets = nowRemarks.map(breakdownTarget).filter(t => t != null);
  // Keyed on the peak windows, so a refresh that leaves the peak where it was asks nothing new.
  const breakdownKey = breakdownTargets.map(t => t.key).join(',');
  const [breakdowns, setBreakdowns] = useState<Record<string, string[]>>({});
  // The settings object is rebuilt far more often than it changes, so it isn't an effect dependency.
  const settingsRef = useRef(azureSettings);
  settingsRef.current = azureSettings;
  useEffect(() => {
    const fetchBreakdown = window.electronAPI?.azureMetrics?.fetchStatusBreakdown;
    if (!breakdownKey || !fetchBreakdown) return;
    let cancelled = false;
    for (const t of breakdownTargets) {
      fetchBreakdown({ appKey, site: 'fe', cls: t.cls, config: settingsRef.current, startIso: t.startIso, endIso: t.endIso })
        // A failed lookup leaves the remark as it was: the percentage and time still stand.
        .then(res => { if (!cancelled && !res.error) setBreakdowns(b => ({ ...b, [t.key]: formatStatusBreakdown(res.rows) })); })
        .catch(() => { /* same: keep the plain remark */ });
    }
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- breakdownKey encodes breakdownTargets
  }, [breakdownKey, appKey]);

  // The remark story reads those same lanes, plus what is active in the trailing bucket.
  const remarkStory = useMemo(() => buildRemarkStory({
    lanes: timelineLanes,
    nowActive: nowRemarks.map(r => nowRemarkText(r, !!releaseApiName)),
    nowItems: nowRemarks.flatMap(r => nowRemarkItems(r, breakdowns)),
    hasApi: !!releaseApiName,
  }), [timelineLanes, nowRemarks, breakdowns, releaseApiName]);

  if (loading) {
    return (
      <Card className="overflow-hidden">
        <div className="px-4 pt-4 pb-2 flex justify-between items-center">
          <SkeletonBlock className="h-4 w-48" />
          <SkeletonBlock className="h-7 w-7 rounded" />
        </div>
        <SkeletonBlock className="h-[200px] w-full rounded-none" />
        <div className="px-4 py-3 flex gap-4">
          {[0,1,2,3].map(i => <SkeletonBlock key={i} className="h-3.5 w-20" />)}
        </div>
      </Card>
    );
  }



  const status = cardStatus(metrics);
  const borderColor = STATUS_BORDER[status];
  const statusColor = STATUS_COLORS[status];
  const downtimeIntervals = metrics.availability?.downtimeIntervals ?? [];
  const urDowntimeIntervals = urMonitors.flatMap(mon =>
    (mon.logs ?? []).filter(l => l.type === 1).map(l => ({
      start: l.datetime * 1000,
      end: (l.datetime + l.duration) * 1000,
    }))
  );


  // Map instance name → palette color matching chart line order
  const instanceColorMap = new Map<string, string>(
    (metrics.instanceHealthSeries ?? []).map((inst, i): [string, string] => [inst.name, INSTANCE_PALETTE[i % INSTANCE_PALETTE.length] ?? UI.textMuted])
  );

  const planMeta = metrics.plan
    ? [metrics.plan.sku, metrics.plan.cores > 0 ? `${metrics.plan.cores}c` : null]
        .filter(Boolean).join(' · ')
    : null;

  const typeLabel = metrics.type === 'appservice' ? 'App Service' : 'Container App';
  const appConfig = (azureSettings as any)?.apps?.find((a: any) => a.name === appKey) ?? null;
  const resourceGroup = appConfig?.resourceGroup ?? null;
  // Platform name is optional in settings — older configs have only the resource
  // group, so that stays the fallback everywhere the platform is named.
  const platformName = appConfig?.platformName || resourceGroup || metrics.label;
  const platformUrls: string[] = appConfig?.platformUrls ?? [];
  const hasApi = !!(appConfig?.apiName);
  const hasDb = !!(appConfig?.dbName);
  const feHasInsights = !!(appConfig?.appInsightsAppId);
  const apiHasInsights = !!(appConfig?.apiInsightsAppId);
  // FE and API render as a two-column pair, but only when both are actually
  // there — a lone block still gets the full card width.
  const showFeBlock  = feHasInsights && visibleBlocks.frontend;
  const showApiBlock = hasApi && visibleBlocks.api;
  // Each site's last release sits in its own section header; the card header keeps it
  // only for a site whose section is not on screen (card collapsed or block hidden).
  const feReleaseInHeader  = cardCollapsed || !showFeBlock;
  const apiReleaseInHeader = hasApi && (cardCollapsed || !showApiBlock);

  const SGT = { timeZone: 'Asia/Singapore' } as const;
  const fmtShort = (d: Date) => d.toLocaleString('en-GB', { ...SGT, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) + ' SGT';
  const fmtExcTime = (iso: string) => {
    const d = new Date(iso);
    return isNaN(d.getTime()) ? iso : d.toLocaleTimeString('en-GB', { ...SGT, hour: '2-digit', minute: '2-digit', hour12: false });
  };
  const seriesStart = metrics.cpu.series[0]?.t ? fmtShort(new Date(metrics.cpu.series[0].t)) : null;
  const seriesEnd = metrics.cpu.series.at(-1)?.t ? fmtShort(new Date(metrics.cpu.series.at(-1)!.t)) : null;
  const spanMinutes = metrics.cpu.series.length > 1
    ? (new Date(metrics.cpu.series.at(-1)!.t).getTime() - new Date(metrics.cpu.series[0]!.t).getTime()) / 60000
    : 0;


  const CAUSE_LABEL: Record<string, string> = {
    instance_crash:     'Instance Crash',
    full_outage:        'Full Outage',
    dependency_failure: 'Dependency Failure',
    outage:             'Outage',
  };
  const CAUSE_COLOR: Record<string, string> = {
    instance_crash:     UI.warning,
    full_outage:        'hsl(var(--destructive))',
    dependency_failure: '#a371f7',
    outage:             'hsl(var(--destructive))',
  };

  type ErrDetail ={ timestamp: string; type: string; outerMessage: string; method: string; assembly: string; operation_Name: string; innermostMessage: string; severityLevel: number | null; handledAt: string; cloud_RoleName: string; client_Browser: string; client_OS: string; innermostType: string; innermostMethod: string; parsedStack: string };
  const renderErrTypes = (
    // `trueCount` (sampling-corrected) is displayed when present so this list is in
    // the same unit as the tab badge and the row total; `count` is the raw fallback.
    types: Array<{ type: string; count: number; trueCount?: number }>,
    details: ErrDetail[] | null | undefined,
    selType: string | null,
    setSelType: (t: string | null) => void,
    // Server-side throw sites for the whole window. Preferred over `details`,
    // which is capped at 50 sampled records and so cannot state a real total.
    sites?: ExceptionSiteRow[] | null | undefined,
    siteTopN?: number | null | undefined,
    site: 'fe' | 'api' = 'fe',
  ): React.ReactNode => (
    types.length === 0
      ? <tr><td colSpan={4} style={{ fontSize: 10, fontStyle: 'italic', color: 'var(--muted-foreground)', paddingBottom: 4 }}>No exception type data</td></tr>
      : <>{types.map((e, i) => {
        const isSelected = selType === e.type;
        const filtered = (details ?? []).filter(d => d.type === e.type);
        const typeSites = (sites ?? []).filter(s => s.type === e.type);
        const shown = e.trueCount ?? e.count;
        return (
          <React.Fragment key={i}>
            <tr
              style={{ borderTop: '1px solid rgba(255,255,255,0.04)', fontSize: 10, cursor: (details?.length ?? 0) > 0 ? 'pointer' : 'default', background: isSelected ? 'rgba(248,81,73,0.06)' : 'transparent' }}
              onClick={e2 => { e2.stopPropagation(); setSelType(isSelected ? null : e.type); }}
              onMouseEnter={ev => { if ((details?.length ?? 0) > 0) ev.currentTarget.style.background = isSelected ? 'rgba(248,81,73,0.1)' : 'rgba(255,255,255,0.02)'; }}
              onMouseLeave={ev => { ev.currentTarget.style.background = isSelected ? 'rgba(248,81,73,0.06)' : 'transparent'; }}
            >
              <td colSpan={3} className="truncate" style={{ color: isSelected ? UI.error : 'var(--muted-foreground)', paddingLeft: 20, maxWidth: 0 }} title={e.type}>
                {(details?.length ?? 0) > 0 && (isSelected
                  ? <ChevronDown size={9} style={{ marginRight: 3, display: 'inline', verticalAlign: 'middle', flexShrink: 0 }} />
                  : <ChevronRight size={9} style={{ marginRight: 3, display: 'inline', verticalAlign: 'middle', flexShrink: 0 }} />
                )}
                {e.type}
              </td>
              <td
                className="text-right tabular-nums"
                style={{ color: shown > 10 ? UI.error : shown > 3 ? UI.warning : UI.textDim }}
                title={e.trueCount != null && e.trueCount !== e.count ? `${e.trueCount.toLocaleString()} occurrences, from ${e.count.toLocaleString()} sampled records` : undefined}
              >{shown.toLocaleString()}</td>
            </tr>
            {isSelected && filtered.length === 0 && typeSites.length === 0 && (
              <tr style={{ fontSize: 9 }}><td colSpan={4} style={{ paddingLeft: 32, fontStyle: 'italic', color: 'var(--muted-foreground)', paddingBottom: 4 }}>No detail records available</td></tr>
            )}
            {/* The site table when the query behind it ran; the old per-endpoint
                list only as the fallback for payloads cached before it existed.
                Selecting a type re-targets the chart above the tab strip instead
                of drawing a second one here — see chartSites at the call site. */}
            {isSelected && typeSites.length > 0 && (
              <tr style={{ borderTop: '1px solid rgba(255,255,255,0.03)', background: 'rgba(248,81,73,0.03)' }}>
                <td colSpan={4} style={{ paddingLeft: 32, paddingRight: 8, paddingTop: 4, paddingBottom: 6 }}>
                  <ExceptionSiteTable rows={typeSites} topN={siteTopN} />
                </td>
              </tr>
            )}
            {isSelected && (
              <tr style={{ background: 'rgba(248,81,73,0.03)' }} data-html2canvas-ignore="true">
                <td colSpan={4} style={{ paddingLeft: 32, paddingTop: 4, paddingBottom: 2 }}>
                  <Hint label="Open App Investigation on this exception: it searches the deployed code for where it is thrown and why">
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-6 gap-1 px-2 text-[10px]"
                      onClick={ev => {
                        ev.stopPropagation();
                        // Throw sites from the server-side query, else the sampled records' top frames.
                        const throwSites = typeSites.length ? typeSites : filtered.map(d => {
                          const f = d.parsedStack ? getMeaningfulFrame(d.parsedStack) : null;
                          return { method: f?.method || d.method, file: f?.fileName, lines: f?.line ? [f.line] : [], trueCount: 1 };
                        });
                        requestInvestigation(buildExceptionInvestigationRequest({
                          appKey, appLabel: platformName, site, hasApi: !!releaseApiName, type: e.type, count: shown,
                          sites: throwSites, rangeStartMs: timelineStartMs, rangeEndMs: timelineEndMs,
                        }));
                      }}
                    >
                      <SearchCode className="h-3 w-3" />
                      Investigate in code
                    </Button>
                  </Hint>
                </td>
              </tr>
            )}
            {isSelected && typeSites.length === 0 && (() => {
              const grouped = filtered.reduce<Map<string, { d: ErrDetail; count: number }>>(
                (map, d) => { const key = d.operation_Name || '(unknown path)'; const ex = map.get(key); if (ex) ex.count++; else map.set(key, { d, count: 1 }); return map; },
                new Map()
              );
              return Array.from(grouped.values()).map(({ d, count }, j) => {
                const frame = d.parsedStack ? getMeaningfulFrame(d.parsedStack) : null;
                return (
                  <tr key={j} style={{ borderTop: '1px solid rgba(255,255,255,0.03)', fontSize: 9, background: 'rgba(248,81,73,0.03)' }}>
                    <td colSpan={4} style={{ paddingLeft: 32, paddingTop: 4, paddingBottom: 4 }}>
                      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6 }}>
                        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <span style={{ color: 'var(--muted-foreground)' }} title={d.operation_Name}>{d.operation_Name || '(unknown path)'}</span>
                            {/* Same rule as the Timeout and OOM tabs: hidden when it
                                duplicates the stack frame printed underneath, shown
                                when they differ (thrown inside a library, frame in
                                your own code). */}
                            {d.method && d.method !== frame?.method && (
                              <span style={{ color: '#a371f7' }} title="Method that threw">{d.method}</span>
                            )}
                          </div>
                          {(d.innermostType || d.innermostMethod) && (
                            <div style={{ color: UI.textDim, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                              {d.innermostType && <span title="Innermost type">{d.innermostType}</span>}
                              {d.innermostMethod && <span style={{ color: '#a371f7', opacity: 0.7 }} title="Innermost method">{d.innermostMethod}</span>}
                            </div>
                          )}
                          {frame && (
                            <div style={{ color: UI.success, fontFamily: 'monospace' }} title="Most meaningful stack frame">
                              {frame.method}{frame.fileName ? ` @ ${frame.fileName}${frame.line ? `:${frame.line}` : ''}` : ''}
                            </div>
                          )}
                        </div>
                        <span
                          className="tabular-nums"
                          style={{ width: 46, textAlign: 'right', flexShrink: 0, color: UI.error, fontWeight: 600, marginTop: 1 }}
                          title={`${count.toLocaleString()} sampled record${count === 1 ? '' : 's'}`}
                        >{count.toLocaleString()}</span>
                      </div>
                    </td>
                  </tr>
                );
              });
            })()}
          </React.Fragment>
        );
      })}</>
  );

  return (
    <ReleaseMarkersContext.Provider value={releaseSet}>
    <div ref={cardRef} className="p-3">
    <Card
      className="overflow-hidden p-0 flex flex-col border-2"
      style={borderColor ? { borderColor } : undefined}
    >
      {/* Header */}
      <div className="flex items-center justify-between px-4 pt-4 pb-2 gap-2">
        <div
          className="flex items-center gap-2 flex-wrap cursor-pointer"
          onClick={() => setCardCollapsed(v => !v)}
          title={cardCollapsed ? `Expand ${platformName}` : `Collapse ${platformName}`}
        >
          <span className="relative inline-flex items-center justify-center w-3 h-3 flex-shrink-0">
            {status === 'healthy' && !isCopying && (
              <span className="absolute inline-flex w-full h-full rounded-full animate-ping opacity-60" style={{ backgroundColor: statusColor }} />
            )}
            <span className="relative inline-flex w-2.5 h-2.5 rounded-full" style={{ backgroundColor: statusColor }} />
          </span>
          <h2 className="font-bold text-base m-0">{platformName}</h2>
          {cardCollapsed
            ? <ChevronRight size={13} className="text-muted-foreground flex-shrink-0" />
            : <ChevronDown size={13} className="text-muted-foreground flex-shrink-0" />}
          <span className="text-xs text-muted-foreground">
            {typeLabel}{planMeta ? ` · ${planMeta}` : ''}
          </span>
          {(feReleaseInHeader || apiReleaseInHeader) && (
            <LastReleaseLabel
              loading={releasesLoading}
              fe={feReleaseInHeader ? releases : null}
              api={apiReleaseInHeader ? apiReleases : null}
              hasApi={hasApi}
            />
          )}
          {/* Collapsed, the header is the only thing left, so it has to carry the two
              figures that decide whether the card is worth opening. */}
          {cardCollapsed && (
            <span className="text-xs">
              <span style={{ color: CHART_COLORS.cpuMax }}>CPU {(+metrics.cpu.max).toFixed(2)}%</span>
              <span className="text-muted-foreground"> · </span>
              <span style={{ color: CHART_COLORS.memMax }}>Mem {(+metrics.memory.max).toFixed(2)}{metrics.memUnit}</span>
            </span>
          )}
          {headerVitals({
            // A shared plan has one SNAT pool: counting the API's copy too would double it (same rule as the table rows).
            snat: metrics.snat, apiSnat: metrics.apiSharesPlan === false ? metrics.apiSnat : undefined,
            restarts, apiRestarts: hasApi ? apiRestarts : undefined,
            crashes, apiCrashes: hasApi ? apiCrashes : undefined,
          }).map(v => (
            <Hint key={v.key} label={v.key === 'snat'
              ? 'Peak SNAT ports used against allocated, frontend and API; failed means outbound connections were refused'
              : `Frontend and API ${v.key} in this range, from the App Service detectors`}>
              <span className="text-[10px] font-semibold" style={{ color: v.tone === 'bad' ? UI.error : v.tone === 'warn' ? UI.warning : UI.textMuted }}>
                {v.text}
              </span>
            </Hint>
          ))}
          {([
            { tag: 'Frontend',  show: true,   ai: feHasInsights },
            { tag: 'API', show: hasApi,  ai: apiHasInsights },
            { tag: 'DB',  show: hasDb,   ai: (metrics.dbCpu?.series?.length ?? 0) > 0 || (metrics.dbMemory?.series?.length ?? 0) > 0 },
          ] as const).filter(t => t.show).map(({ tag, ai }) => (
            <span key={tag} className="text-[9px] font-bold px-1.5 py-0.5 rounded" style={{
              background: ai ? 'rgba(88,166,255,0.12)' : 'rgba(255,255,255,0.06)',
              color:      ai ? UI.info               : UI.textMuted,
              border:     `1px solid ${ai ? 'rgba(88,166,255,0.3)' : 'rgba(255,255,255,0.1)'}`,
            }}>
              {tag}
            </span>
          ))}
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          {seriesStart && seriesEnd && (
            <span className="text-[10px] text-muted-foreground">{seriesStart} → {seriesEnd}</span>
          )}
          <DropdownMenu>
            <Hint label="Choose which blocks this card shows — remarks, CPU, memory and the rest">
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="sm" className="h-7 gap-1.5 px-2.5 text-xs" data-html2canvas-ignore="true">
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  Blocks
                  <ChevronDown className="!size-3 opacity-60" />
                </Button>
              </DropdownMenuTrigger>
            </Hint>
            <DropdownMenuContent align="end" className="w-44" data-html2canvas-ignore="true">
              <DropdownMenuLabel className="text-xs">Visible blocks</DropdownMenuLabel>
              <DropdownMenuSeparator />
              {HEALTH_BLOCKS.map(({ key, label }) => (
                <DropdownMenuCheckboxItem
                  key={key}
                  className="text-xs"
                  checked={visibleBlocks[key]}
                  // Hidden for every card by incident mode or a link; turn that off to choose here.
                  disabled={hiddenBlocks?.has(key) ?? false}
                  onCheckedChange={() => toggleBlock(key)}
                >{label}</DropdownMenuCheckboxItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          {/* Blocks changes what the card shows; the button after it acts on it. */}
          <span className="h-5 w-px bg-border" aria-hidden data-html2canvas-ignore="true" />
          <Hint label="Copy for Teams — status header, chart image and metrics table in one paste">
            <Button
              variant="outline"
              size="sm"
              className="h-7 gap-1.5 px-2.5 text-xs"
              onClick={copyForTeams}
              disabled={isCopying || isTeamsCopying}
              data-html2canvas-ignore="true"
            >
              {/* Stays visible while copying: data-html2canvas-ignore already keeps it
                  out of the image, and a button that vanishes on click reads as broken. */}
              {(isCopying || isTeamsCopying)
                ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
                : <Share2 className="w-3.5 h-3.5" />}
              {(isCopying || isTeamsCopying) ? 'Copying…' : 'Copy for Teams'}
            </Button>
          </Hint>
          <Hint label={remarksReady ? 'Open App Investigation for this app, focused on the downtime or worst 5xx burst in range' : 'Waiting for the card to finish loading'}>
            <Button
              variant="outline"
              size="sm"
              className="h-7 gap-1.5 px-2.5 text-xs"
              // Waits for the UptimeRobot logs and details, or the downtime and bursts it focuses on are incomplete.
              disabled={!remarksReady}
              onClick={() => requestInvestigation(buildInvestigationRequest({
                appKey, appLabel: platformName, rangeStartMs: timelineStartMs, rangeEndMs: timelineEndMs,
                // Empty while the Timeline and Remarks blocks are both hidden; built for the click then.
                lanes: timelineLanes.length ? timelineLanes : buildTimelineLanes({
                  startMs: timelineStartMs, endMs: timelineEndMs, metrics, hasApi: !!releaseApiName,
                  releases, apiReleases, restarts, apiRestarts, crashes, apiCrashes, urMonitors,
                }),
              }))}
              data-html2canvas-ignore="true"
            >
              <SearchCode className="w-3.5 h-3.5" />
              Investigate
            </Button>
          </Hint>
        </div>
      </div>

      {/* Everything below the header. Unmounted rather than hidden when collapsed —
          hiding would keep every Recharts container alive, which is most of the cost
          of a card and the whole reason to collapse several of them. copyForTeams
          re-expands before capturing, since it reads [data-teams-chart] out of the DOM. */}
      {!cardCollapsed && (
      <>
      {/* Error */}
      {metrics.error && (
        <div className="mx-4 mb-2 px-3 py-2 rounded-md text-xs border border-destructive/30 bg-destructive/10 text-destructive">
          {metrics.error}
        </div>
      )}
      {/* Chart — edge to edge */}
      {(() => {
        // dbCpu/dbMemory follow the Database block toggle, so hiding those rows
        // hides their lines from the chart too.
        const chartProps = {
          cpu: metrics.cpu,
          memory: metrics.memory,
          dbCpu: visibleBlocks.database ? metrics.dbCpu : null,
          dbMemory: visibleBlocks.database ? metrics.dbMemory : null,
          downtimeIntervals,
          urDowntimeIntervals,
          availabilitySeries: undefined,
          instanceHealthSeries: null,
          apiInstanceHealthSeries: null,
          hiddenMetrics,
          loading: false,
          baseline: chartBaseline,
        } as const;
        // The CPU / Memory / DB figures live here rather than in the table below:
        // they belong to the lines directly above them, and clicking one drops
        // that metric out of the plot.
        const legendItems = [
          ...(visibleBlocks.cpu ? [{
            key: 'cpu', label: 'CPU',
            values: [
              { text: `${(+metrics.cpu.avg).toFixed(2)}%`, color: CHART_COLORS.cpuAvg },
              { text: `${(+metrics.cpu.p99).toFixed(2)}%`, color: CHART_COLORS.cpuMax },
              { text: `${(+metrics.cpu.max).toFixed(2)}%`, color: CHART_COLORS.cpuMax },
            ],
          }] : []),
          ...(visibleBlocks.memory ? [{
            key: 'memory', label: 'Memory',
            values: [
              { text: `${(+metrics.memory.avg).toFixed(2)}${metrics.memUnit}`, color: CHART_COLORS.memAvg },
              { text: `${(+metrics.memory.p99).toFixed(2)}${metrics.memUnit}`, color: CHART_COLORS.memMax },
              { text: `${(+metrics.memory.max).toFixed(2)}${metrics.memUnit}`, color: CHART_COLORS.memMax },
            ],
          }] : []),
          ...(visibleBlocks.database && (metrics.dbCpu?.series?.length ?? 0) > 0 ? [{
            key: 'dbCpu', label: 'DB CPU',
            values: [
              { text: `${(+metrics.dbCpu!.avg).toFixed(2)}%`, color: CHART_COLORS.dbCpuAvg },
              { text: `${(+metrics.dbCpu!.p99).toFixed(2)}%`, color: CHART_COLORS.dbCpuMax },
              { text: `${(+metrics.dbCpu!.max).toFixed(2)}%`, color: CHART_COLORS.dbCpuMax },
            ],
          }] : []),
          ...(visibleBlocks.database && (metrics.dbMemory?.series?.length ?? 0) > 0 ? [{
            key: 'dbMemory', label: 'DB Memory',
            values: [
              { text: `${(+metrics.dbMemory!.avg).toFixed(2)}%`, color: CHART_COLORS.dbMemAvg },
              { text: `${(+metrics.dbMemory!.p99).toFixed(2)}%`, color: CHART_COLORS.dbMemMax },
              { text: `${(+metrics.dbMemory!.max).toFixed(2)}%`, color: CHART_COLORS.dbMemMax },
            ],
          }] : []),
        ];
        const onLegendToggle = (key: string) => setHiddenMetrics(prev => {
          const next = new Set(prev);
          if (!next.delete(key)) next.add(key);
          return next;
        });
        return (
        <div data-teams-chart style={{ position: 'relative' }}>
          <CombinedChart {...chartProps} syncId={hoverSyncId} height={200} />
          <MetricLegend hidden={hiddenMetrics} onToggle={onLegendToggle} items={legendItems} />
          {/* Same chart, rendered taller and kept permanently mounted (never toggled)
              so copyForTeams — see [data-teams-chart-tall] there — has an
              already-settled node to grab. The on-screen 200px banner reads fine at
              its own width, but once Teams scales the pasted image down to message
              width its height shrinks well below the metrics table's; capturing this
              taller version instead keeps the two visually balanced. Resizing the
              live chart in place before capture was tried first and raced Recharts'
              own ResizeObserver, occasionally getting screenshotted half-width.
              Shifted one full width to the right and clipped by the Card's own
              overflow-hidden, rather than visibility:hidden — html2canvas paints the
              real computed visibility, so a hidden node capture came back blank. */}
          <div
            data-teams-chart-tall
            aria-hidden="true"
            style={{ position: 'absolute', top: 0, left: '100%', width: TEAMS_CHART_WIDTH, pointerEvents: 'none' }}
          >
            <CombinedChart {...chartProps} height={320} />
            <MetricLegend hidden={hiddenMetrics} onToggle={onLegendToggle} items={legendItems} />
          </div>
        </div>
        );
      })()}

      {/* Metrics + Downtime incidents */}
      <div className="px-4 pt-3 pb-3 text-xs font-medium flex flex-col gap-3">

        <div className="flex flex-col gap-2">
          <div className="rounded-md border border-border overflow-hidden">
          <table className="w-full border-collapse [&_td]:px-3 [&_td]:py-1" style={{ tableLayout: 'fixed' }}><colgroup><col style={{ width: '40%' }} /><col style={{ width: '20%' }} /><col style={{ width: '20%' }} /><col style={{ width: '20%' }} /></colgroup>
            {/* No column header: the rows left here no longer share one set of three
                figures — Instances lists per-instance health, UptimeRobot reports
                incidents and uptime — so Average / P99 / Max labelled none of them. The
                colgroup widths still line up with the FE / API blocks below. */}
            <tbody>
            {visibleBlocks.instances && (metrics.availability != null || (metrics.instances?.length ?? 0) > 0 || (metrics.apiInstances?.length ?? 0) > 0) && (() => {
              const rows = deriveInstanceRows(metrics, rangeEnd);
              const instSummary = summarizeInstances(rows);
              const hasInstances = (metrics.instances?.length ?? 0) + (metrics.apiInstances?.length ?? 0) > 0;
              const hc = (v: number | null) => v == null ? UI.textMuted : v >= 99 ? UI.success : v >= 90 ? UI.warning : 'hsl(var(--destructive))';

              return (
                <>
                  <tr
                    style={{ cursor: hasInstances ? 'pointer' : 'default' }}
                    onClick={() => hasInstances && setAvailExpanded(v => !v)}
                    onMouseEnter={e => hasInstances && (e.currentTarget.style.background = 'rgba(255,255,255,0.02)')}
                    onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
                  >
                    {/* A status split rather than every instance by name: on a plan with
                        eight workers the names filled three columns and still said less
                        than the counts. The per-instance figures are in the expanded
                        legend. Total sits in the label cell's spare width, like Users'
                        Current, so the three figure columns stay aligned with the card. */}
                    <td className="text-muted-foreground font-bold">
                      <span title="Instances: individual App Service instances (scale-out units). Each instance has its own SNAT port allocation — more instances means more total SNAT ports available. Health % is request-derived per instance: (requests − 5xx) / requests.">Instances</span>
                      {hasInstances && (availExpanded
                        ? <ChevronDown size={11} style={{ marginLeft: 3, display: 'inline', verticalAlign: 'middle' }} />
                        : <ChevronRight size={11} style={{ marginLeft: 3, display: 'inline', verticalAlign: 'middle' }} />)}
                    </td>
                    {([
                      {
                        key: 'running', label: 'Running', list: instSummary.running,
                        color: UI.success,
                        hint: 'Still serving traffic at the end of the window — hover shows each one\'s latest health',
                      },
                      {
                        key: 'stopped', label: 'Stopped', list: instSummary.stopped,
                        color: UI.textMuted,
                        hint: 'Marked Stopped, or stopped reporting before the window ended',
                      },
                    ] as const).map(({ key, label, list, color, hint }) => {
                      const count = list.length;
                      const names = list.map(r => `${r.shortName}${r.latest != null ? ` — ${r.latest.toFixed(2)}%` : ''}`).join('\n');
                      return (
                        <td
                          key={key}
                          className="text-right tabular-nums"
                          title={`${hint}${names ? `\n\n${names}` : ''}`}
                        >
                          {rows.length === 0 ? '—' : (
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: count > 0 ? color : UI.textDim }}>
                              {/* Dot plus label, so the state isn't read from colour alone. */}
                              <span style={{ width: 6, height: 6, borderRadius: '50%', background: count > 0 ? color : 'transparent', border: count > 0 ? 'none' : `1px solid ${UI.textDim}`, flexShrink: 0 }} />
                              <span style={{ color: UI.textDim }}>{label} - </span>{count}
                            </span>
                          )}
                        </td>
                      );
                    })}
                    <td className="text-right tabular-nums" title="Instances seen in this window, frontend and API merged by name">
                      {rows.length === 0 ? '—' : (
                        <><span style={{ color: UI.textDim }}>Total - </span><span style={{ color: 'hsl(var(--foreground))' }}>{instSummary.total}</span></>
                      )}
                    </td>
                  </tr>
                  {availExpanded && rows.length > 0 && (
                    <tr style={{ borderTop: '1px solid rgba(255,255,255,0.04)' }}>
                        {/* No left indent: the chart spans the full row width, and the
                            YAxis width already supplies the gutter its labels need.
                            Indenting here (as the removed per-instance rows did) just
                            left an empty strip beside the axis. */}
                        <td colSpan={4} style={{ padding: '8px 12px 10px 0' }}>
                          {(() => {
                            // Click isolates one instance's line; click it again to go
                            // back to all of them. Falls back to all instances rather
                            // than an empty chart if a stale selection from a previous
                            // range/app no longer matches any current instance.
                            const chartRows = selectedInstanceName && rows.some(r => r.name === selectedInstanceName)
                              ? rows.filter(r => r.name === selectedInstanceName)
                              : rows;
                            return (<>
                          {/* Capacity over time first: how many workers served requests in each
                              bucket, so a scale-in or a dead worker shows as a step. */}
                          <div style={{ fontSize: 10, color: UI.textDim, paddingLeft: 8 }}>Workers serving requests</div>
                          <WorkerCountChart
                            rows={workerCounts(metrics.cpu.series.map(p => p.t), metrics.instanceHealthSeries, hasApi ? metrics.apiInstanceHealthSeries : null)}
                            syncId={hoverSyncId}
                          />
                          <InstanceHealthChart
                            instances={chartRows.map(r => ({ name: r.name, label: r.label, series: r.points }))}
                            colors={chartRows.map(r => r.color)}
                            height={150}
                            syncId={hoverSyncId}
                          />
                            </>);
                          })()}
                          {/* Legend doubles as the readout the removed rows carried:
                              colour, name, role, avg, min, and lifecycle range — and as
                              the chart's filter, same as the Performance endpoint list. */}
                          <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: '8px 18px', marginTop: 8 }}>
                            {rows.map(r => {
                              const isSelected = selectedInstanceName === r.name;
                              const dimmed = selectedInstanceName != null && !isSelected;
                              return (
                              <div
                                key={r.name}
                                onClick={() => setSelectedInstanceName(v => (v === r.name ? null : r.name))}
                                style={{
                                  fontSize: 10, lineHeight: 1.4, cursor: 'pointer', opacity: dimmed ? 0.4 : 1,
                                  padding: '2px 4px', margin: '-2px -4px', borderRadius: 3,
                                  background: isSelected ? 'rgba(255,255,255,0.06)' : 'transparent',
                                }}
                                title={`${r.name} — click to ${isSelected ? 'show all instances' : 'isolate this instance'}`}
                              >
                                <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                                  <span style={{ width: 8, height: 2, background: r.color, borderRadius: 1, flexShrink: 0 }} />
                                  <span style={{ color: r.color }}>{r.shortName}</span>
                                  {r.seriesRoleName && (
                                    <span style={{ fontSize: 9, color: UI.textDim, fontWeight: 600, letterSpacing: '0.04em' }}>{r.seriesRoleName}</span>
                                  )}
                                  <span className="tabular-nums" style={{ color: hc(r.avg) }}>
                                    {r.avg != null ? `${r.avg.toFixed(2)}%` : '—'}
                                  </span>
                                  <span className="tabular-nums" style={{ color: UI.textDim }}>
                                    min {r.minVal != null ? `${r.minVal.toFixed(2)}%` : '—'}
                                  </span>
                                </div>
                                {r.lifecycle && (
                                  <div style={{ fontSize: 9, color: UI.textDim, fontWeight: 400, marginTop: 1, paddingLeft: 13 }}>
                                    {r.lifecycle}
                                    {!r.stillActive && (
                                      <span
                                        style={{ marginLeft: 4, color: UI.warning }}
                                        title="No traffic in the final buckets of the range — this instance stopped reporting before the window ended."
                                      >
                                        stopped
                                      </span>
                                    )}
                                  </div>
                                )}
                              </div>
                              );
                            })}
                          </div>
                    </td>
                  </tr>
                  )}
                </>
              );
            })()}
            {visibleBlocks.uptimerobot && urMonitors.length > 0 && (() => {
              const downLogs = urMonitors.flatMap(m => (m.logs ?? []).filter(l => l.type === 1));
              const totalIncidents = downLogs.length;
              const totalDownSec = downLogs.reduce((s, l) => s + l.duration, 0);
              const spanSec = spanMinutes * 60;
              const uptimePct = spanSec > 0 ? Math.round((1 - totalDownSec / spanSec) * 10000) / 100 : null;
              const uptimeColor = uptimePct == null ? UI.textMuted : uptimePct >= 99 ? UI.success : uptimePct >= 95 ? UI.warning : 'hsl(var(--destructive))';
              const fmtDur = (sec: number) => fmtDuration(sec * 1000);
              const incidentColor = totalIncidents === 0 ? UI.success : UI.error;
              return (
                <>
                  <tr
                    onClick={() => totalIncidents > 0 && setUrExpanded(v => !v)}
                    style={{ cursor: totalIncidents > 0 ? 'pointer' : 'default' }}
                    onMouseEnter={e => totalIncidents > 0 && (e.currentTarget.style.background = 'rgba(255,255,255,0.02)')}
                    onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
                  >
                    <td className="text-muted-foreground font-bold">
                      <span title="UptimeRobot: external uptime monitoring data. Reports incidents (periods where the endpoint was unreachable from outside Azure) and overall uptime percentage within the selected time range.">UptimeRobot</span>{totalIncidents > 0 && (urExpanded ? <ChevronDown size={11} style={{ marginLeft: 3, display: 'inline', verticalAlign: 'middle' }} /> : <ChevronRight size={11} style={{ marginLeft: 3, display: 'inline', verticalAlign: 'middle' }} />)}
                    </td>
                    <td className="text-right tabular-nums" colSpan={2} style={{ whiteSpace: 'nowrap' }}>
                      <span style={{ color: UI.textDim }}>Incidents - </span>
                      <span style={{ color: incidentColor }}>{totalIncidents}</span>
                      {totalDownSec > 0 && <span style={{ color: UI.textDim }}> · </span>}
                      {totalDownSec > 0 && <span style={{ color: incidentColor }}>{fmtDur(totalDownSec)} down</span>}
                    </td>
                    <td className="text-right tabular-nums" style={{ whiteSpace: 'nowrap' }}>
                      {uptimePct != null
                        // Trailing zeros dropped: 100%, 99.9%, 99.87%.
                        ? <><span style={{ color: UI.textDim }}>Uptime - </span><span style={{ color: uptimeColor }}>{Number(uptimePct.toFixed(2))}%</span></>
                        : '—'}
                    </td>
                  </tr>
                  {totalIncidents > 0 && urExpanded && (
                    <tr>
                      <td colSpan={4} style={{ padding: 0 }}>
                        <div style={{ borderTop: '1px solid rgba(255,255,255,0.06)' }}>
                          {(urLoading || incidentDetailLoading) && <div style={{ padding: '6px 10px', fontSize: 10, color: UI.textMuted }}>{urLoading ? 'Loading monitors…' : 'Loading incident details…'}</div>}
                          {urError && <div style={{ padding: '6px 10px', fontSize: 10, color: 'hsl(var(--destructive))' }}>{urError}</div>}
                          {!urLoading && urMonitors.length === 0 && !urError && (
                            <div style={{ padding: '6px 10px', fontSize: 10, color: UI.textMuted, fontStyle: 'italic' }}>No monitors found</div>
                          )}
                          {!urLoading && !incidentDetailLoading && (() => {
                            const muted = UI.textMuted;
                            const iMet = incidentDetailMetrics ?? metrics;
                            const cpuSeries = iMet.cpu.series;
                            const memSeries = iMet.memory.series;
                            const reqSeries = iMet.requestsSeries ?? [];
                            const failSeries: Array<{ t: string; count: number }> = (() => {
                              const m = new Map<string, number>();
                              for (const s of [...(iMet.failedRequestsSeries ?? []), ...(iMet.http4xxSeries ?? [])]) {
                                m.set(s.t, (m.get(s.t) ?? 0) + s.count);
                              }
                              return Array.from(m.entries()).map(([t, count]) => ({ t, count }));
                            })();
                            function maxInRangeUr(series: Array<{ t: string; v: number }>, start: number, end: number) {
                              const vals = series.filter(s => { const t = new Date(s.t).getTime(); return t >= start && t <= end; }).map(s => s.v);
                              return vals.length ? Math.max(...vals) : null;
                            }
                            function maxDuringUr(series: Array<{ t: string; v: number }>, ivStart: number, ivEnd: number) {
                              const strict = maxInRangeUr(series, ivStart, ivEnd);
                              if (strict !== null) return strict;
                              return maxInRangeUr(series, ivStart - 60 * 60 * 1000, ivEnd);
                            }
                            function sumInRangeUr(series: Array<{ t: string; count: number }>, start: number, end: number) {
                              return series.filter(s => { const t = new Date(s.t).getTime(); return t >= start && t <= end; }).reduce((acc, s) => acc + s.count, 0);
                            }
                            function sumDuringUr(series: Array<{ t: string; count: number }>, ivStart: number, ivEnd: number) {
                              const strict = sumInRangeUr(series, ivStart, ivEnd);
                              if (strict > 0) return strict;
                              return sumInRangeUr(series, ivStart - 60 * 60 * 1000, ivEnd);
                            }
                            function instSnapsInRange(start: number, end: number) {
                              return (iMet.instanceHealthSeries ?? []).map(inst => {
                                const pts = inst.series.filter(s => { const t = new Date(s.t).getTime(); return t >= start && t <= end; });
                                const avg = pts.length ? Math.round(pts.reduce((a, s) => a + s.v, 0) / pts.length * 10) / 10 : null;
                                const min = pts.length ? Math.min(...pts.map(s => s.v)) : null;
                                return { name: inst.name, avg, min };
                              }).filter(s => s.avg != null);
                            }
                            const rawLogs2 = urMonitors.flatMap(mon =>
                              (mon.logs ?? []).filter(l => l.type === 1).map(log => ({ log, mon }))
                            ).sort((a, b) => a.log.datetime - b.log.datetime);
                            if (rawLogs2.length === 0 && urMonitors.length > 0 && !incidentDetailLoading) {
                              return <div style={{ padding: '5px 10px', fontSize: 10, color: muted, fontStyle: 'italic' }}>No downtime recorded</div>;
                            }
                            type FlatInc2 = { ivStart: number; ivEnd: number; url: string; reason: string };
                            const flat2: FlatInc2[] = rawLogs2.map(({ log, mon }) => ({
                              ivStart: log.datetime * 1000,
                              ivEnd:   (log.datetime + log.duration) * 1000,
                              url:     mon.url || mon.friendly_name,
                              reason:  log.reason?.detail ?? '',
                            })).sort((a, b) => b.ivStart - a.ivStart);
                            const byDate2 = new Map<string, FlatInc2[]>();
                            flat2.forEach(inc => {
                              const dateKey = new Date(inc.ivStart).toLocaleDateString('en-GB', { ...SGT, day: '2-digit', month: 'short', year: 'numeric' });
                              if (!byDate2.has(dateKey)) byDate2.set(dateKey, []);
                              byDate2.get(dateKey)!.push(inc);
                            });
                            return Array.from(byDate2.entries()).map(([dateKey, incidents]) => (
                              <div key={dateKey} className="scrollable-content" style={{ maxHeight: 200, overflowY: 'auto' }}>
                                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 10 }}>
                                  <thead>
                                    <tr>
                                      <td colSpan={16} style={{ padding: '3px 10px', fontSize: 9, fontWeight: 700, color: UI.textDim, borderBottom: '1px solid rgba(255,255,255,0.04)', borderTop: '1px solid rgba(255,255,255,0.04)', letterSpacing: '0.05em', textTransform: 'uppercase' }}>{dateKey}</td>
                                    </tr>
                                    <tr style={{ color: UI.textDim, fontWeight: 700 }}>
                                      <td rowSpan={2} style={{ padding: '3px 10px', whiteSpace: 'nowrap', verticalAlign: 'bottom' }}>Time (SGT)</td>
                                      <td rowSpan={2} style={{ padding: '3px 6px', whiteSpace: 'nowrap', verticalAlign: 'bottom' }}>Dur</td>
                                      <td rowSpan={2} style={{ padding: '3px 6px', verticalAlign: 'bottom' }}>Cause</td>
                                      <td rowSpan={2} style={{ padding: '3px 6px', verticalAlign: 'bottom' }}>Monitored</td>
                                      <td colSpan={4} style={{ padding: '2px 6px', textAlign: 'center', color: UI.textDim, borderBottom: '1px solid rgba(255,255,255,0.04)' }}>Before (5min)</td>
                                      <td colSpan={4} style={{ padding: '2px 6px', textAlign: 'center', color: UI.textMuted, borderBottom: '1px solid rgba(255,255,255,0.04)', borderLeft: '1px solid rgba(255,255,255,0.06)', borderRight: '1px solid rgba(255,255,255,0.06)' }}>During</td>
                                      <td colSpan={4} style={{ padding: '2px 6px', textAlign: 'center', color: UI.textDim, borderBottom: '1px solid rgba(255,255,255,0.04)' }}>After (5min)</td>
                                    </tr>
                                    <tr style={{ color: UI.textDim, fontWeight: 700 }}>
                                      {['Instances','RPM','CPU','Mem','Instances','RPM','CPU','Mem','Instances','RPM','CPU','Mem'].map((h, i) => (
                                        <td key={i} style={{ padding: '2px 6px', textAlign: i % 4 !== 0 ? 'right' : undefined, ...(i === 4 ? { borderLeft: '1px solid rgba(255,255,255,0.06)' } : {}), ...(i === 7 ? { borderRight: '1px solid rgba(255,255,255,0.06)' } : {}) }}>{h}</td>
                                      ))}
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {incidents.map((inc, i) => {
                                      const { ivStart, ivEnd, url, reason } = inc;
                                      const reasons = reason ? [reason] : [];
                                      const logKey = `${dateKey}-${i}`;
                                      const durSecs = Math.round((ivEnd - ivStart) / 1000);
                                      const dur = durSecs >= 3600 ? `${Math.floor(durSecs/3600)}h ${Math.floor((durSecs%3600)/60)}m ${durSecs%60}s` : durSecs >= 60 ? `${Math.floor(durSecs/60)}m ${durSecs%60}s` : `${durSecs}s`;
                                      const startLabel = new Date(ivStart).toLocaleString('en-GB', { ...SGT, hour: '2-digit', minute: '2-digit', second: '2-digit' });
                                      const endLabel   = new Date(ivEnd).toLocaleString('en-GB', { ...SGT, hour: '2-digit', minute: '2-digit', second: '2-digit' });
                                      const PRE = 5 * 60 * 1000;
                                      const PRE_END = ivStart - 60 * 1000;
                                      const cpuBefore  = maxInRangeUr(cpuSeries, ivStart - PRE, PRE_END);
                                      const cpuDuring  = maxDuringUr(cpuSeries, ivStart, ivEnd) ?? iMet.cpu.avg;
                                      const cpuAfter   = maxInRangeUr(cpuSeries, ivEnd, ivEnd + PRE);
                                      const memBefore  = maxInRangeUr(memSeries, ivStart - PRE, PRE_END);
                                      const memDuring  = maxDuringUr(memSeries, ivStart, ivEnd) ?? (iMet.memUnit !== 'MB' ? iMet.memory.avg : null);
                                      const memAfter   = maxInRangeUr(memSeries, ivEnd, ivEnd + PRE);
                                      const reqBefore  = sumInRangeUr(reqSeries,  ivStart - PRE, PRE_END);
                                      const reqDuring  = sumDuringUr(reqSeries,  ivStart, ivEnd);
                                      const reqAfter   = sumInRangeUr(reqSeries,  ivEnd, ivEnd + PRE);
                                      const failDuring = sumDuringUr(failSeries, ivStart, ivEnd);
                                      const duringMin = Math.max(1, (ivEnd - ivStart) / 60000);
                                      const reqBeforeRPM = reqBefore > 0 ? Math.round(reqBefore / 4 * 10) / 10 : 0;
                                      const reqDuringRPM = reqDuring > 0 ? Math.round(reqDuring / duringMin * 10) / 10 : 0;
                                      const reqAfterRPM  = reqAfter  > 0 ? Math.round(reqAfter  / 5 * 10) / 10 : 0;
                                      const cpuColor = cpuDuring > 90 ? 'hsl(var(--destructive))' : cpuDuring > 70 ? UI.warning : muted;
                                      const memColor = memDuring == null ? muted : memDuring > 95 ? 'hsl(var(--destructive))' : memDuring > 80 ? UI.warning : muted;
                                      const urCause = (() => {
                                        if (failDuring === 0) return null;
                                        const availPts = (iMet.availability?.series ?? []).filter(s => { const t = new Date(s.t).getTime(); return t >= ivStart && t <= ivEnd; });
                                        const availAvg = availPts.length ? availPts.reduce((a, s) => a + s.v, 0) / availPts.length : null;
                                        if (availAvg !== null && availAvg >= 100) return null;
                                        const instHealthVals = (iMet.instanceHealthSeries ?? []).map(inst => {
                                          const pts = inst.series.filter(s => { const t = new Date(s.t).getTime(); return t >= ivStart && t <= ivEnd; });
                                          return pts.length ? pts.reduce((a, s) => a + s.v, 0) / pts.length : null;
                                        }).filter((v): v is number => v !== null);
                                        if (instHealthVals.length === 0) return 'outage';
                                        const total = instHealthVals.length;
                                        const affected = instHealthVals.filter(v => v < 50).length;
                                        if (affected === 0) return 'dependency_failure';
                                        if (affected < total) return 'instance_crash';
                                        return 'full_outage';
                                      })();
                                      const urCauseColor = CAUSE_COLOR[urCause ?? ''] ?? muted;
                                      const instBefore = instSnapsInRange(ivStart - PRE, PRE_END);
                                      const instDuring = instSnapsInRange(ivStart, ivEnd);
                                      const instAfter  = instSnapsInRange(ivEnd, ivEnd + PRE);
                                      return (
                                        <tr key={logKey} style={{ borderTop: '1px solid rgba(255,255,255,0.04)' }}>
                                          <td style={{ padding: '4px 10px', color: muted, whiteSpace: 'nowrap' }}>{startLabel} → {endLabel}</td>
                                          <td style={{ padding: '4px 6px', color: UI.warning, whiteSpace: 'nowrap' }}>{dur}</td>
                                          <td style={{ padding: '4px 6px', maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                            {urCause
                                              ? <span style={{ fontSize: 8, fontWeight: 700, letterSpacing: '0.04em', padding: '1px 4px', borderRadius: 3, background: `${urCauseColor}22`, border: `1px solid ${urCauseColor}55`, color: urCauseColor }}>{CAUSE_LABEL[urCause]}</span>
                                              : reasons.length > 0 ? <span style={{ color: muted }}>{reasons.join(' · ')}</span> : <span style={{ color: UI.textDim }}>—</span>}
                                          </td>
                                          <td style={{ padding: '4px 6px', maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                            <span style={{ color: UI.info }}>{url}</span>
                                          </td>
                                          <td style={{ padding: '4px 6px' }}>{instBefore.length === 0 ? <span style={{ color: UI.textDim }}>—</span> : <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>{instBefore.map((inst, ii) => { const lc = instanceColorMap.get(inst.name) ?? INSTANCE_PALETTE[ii % INSTANCE_PALETTE.length]; return <div key={ii} title={inst.name} style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 9 }}><span style={{ color: lc }}>●</span><span style={{ color: UI.textDim }}>{inst.avg}% / {inst.min}%</span></div>; })}</div>}</td>
                                          <td style={{ padding: '4px 6px', textAlign: 'right', whiteSpace: 'nowrap', color: UI.textDim }}>{reqBefore > 0 ? reqBeforeRPM : '—'}</td>
                                          <td style={{ padding: '4px 6px', textAlign: 'right', color: UI.textDim, whiteSpace: 'nowrap' }}>{cpuBefore != null ? `${cpuBefore.toFixed(1)}%` : '—'}</td>
                                          <td style={{ padding: '4px 6px', textAlign: 'right', color: UI.textDim, whiteSpace: 'nowrap' }}>{memBefore != null ? `${memBefore.toFixed(1)}%` : '—'}</td>
                                          <td style={{ padding: '4px 6px', borderLeft: '1px solid rgba(255,255,255,0.06)' }}>{instDuring.length === 0 ? <span style={{ color: UI.textDim }}>—</span> : <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>{instDuring.map((inst, ii) => { const lc = instanceColorMap.get(inst.name) ?? INSTANCE_PALETTE[ii % INSTANCE_PALETTE.length]; const hc = (inst.avg ?? 100) < 50 ? 'hsl(var(--destructive))' : (inst.avg ?? 100) < 90 ? UI.warning : UI.success; return <div key={ii} title={inst.name} style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 9 }}><span style={{ color: lc }}>●</span><span style={{ color: hc }}>{inst.avg}% / {inst.min}%</span></div>; })}</div>}</td>
                                          <td style={{ padding: '4px 6px', textAlign: 'right', whiteSpace: 'nowrap', color: muted }}>{reqDuring > 0 ? reqDuringRPM : <span style={{ color: UI.textDim }}>—</span>}</td>
                                          <td style={{ padding: '4px 6px', textAlign: 'right', color: cpuColor, whiteSpace: 'nowrap' }}>{cpuDuring.toFixed(1)}%</td>
                                          <td style={{ padding: '4px 6px', textAlign: 'right', color: memColor, whiteSpace: 'nowrap', borderRight: '1px solid rgba(255,255,255,0.06)' }}>{memDuring != null ? `${memDuring.toFixed(1)}%` : '—'}</td>
                                          <td style={{ padding: '4px 6px' }}>{instAfter.length === 0 ? <span style={{ color: UI.textDim }}>—</span> : <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>{instAfter.map((inst, ii) => { const lc = instanceColorMap.get(inst.name) ?? INSTANCE_PALETTE[ii % INSTANCE_PALETTE.length]; return <div key={ii} title={inst.name} style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 9 }}><span style={{ color: lc }}>●</span><span style={{ color: UI.textDim }}>{inst.avg}% / {inst.min}%</span></div>; })}</div>}</td>
                                          <td style={{ padding: '4px 6px', textAlign: 'right', whiteSpace: 'nowrap', color: UI.textDim }}>{reqAfter > 0 ? reqAfterRPM : '—'}</td>
                                          <td style={{ padding: '4px 6px', textAlign: 'right', color: UI.textDim, whiteSpace: 'nowrap' }}>{cpuAfter != null ? `${cpuAfter.toFixed(1)}%` : '—'}</td>
                                          <td style={{ padding: '4px 6px', textAlign: 'right', color: UI.textDim, whiteSpace: 'nowrap' }}>{memAfter != null ? `${memAfter.toFixed(1)}%` : '—'}</td>
                                        </tr>
                                      );
                                    })}
                                  </tbody>
                                </table>
                              </div>
                            ));
                          })()}
                        </div>
                      </td>
                    </tr>
                  )}
                </>
              );
            })()}
            {/* SNAT ports are allocated per worker instance on the App Service plan.
                When FE and API share that plan both sites report the same numbers, so
                the section belongs to the app as a whole and sits here; on separate
                plans each site gets its own row inside its own block instead. */}
            {visibleBlocks.snat && metrics.type === 'appservice' && metrics.apiSharesPlan === true && (
              <SnatPortsRows
                syncId={hoverSyncId}
                snat={metrics.snat}
                loading={snatLoading}
                expanded={snatPortsExpanded}
                onToggle={() => setSnatPortsExpanded(v => { if (!v) onRequestSnat?.(); return !v; })}
              />
            )}
            {/* Frontend users only: the API's callers are the frontend and other services,
                so its client figures described infrastructure, not an audience. */}
            {visibleBlocks.users && (
              <UserRows
                users={metrics.requestInsights?.userInsights}
                userAgents={metrics.requestInsights?.userAgents}
                ipReputations={ipReputations}
                expanded={usersExpanded}
                onToggle={() => setUsersExpanded(v => { if (!v && !detailsLoaded && !detailsLoading) onRequestDetails?.(); return !v; })}
                syncId={hoverSyncId}
                loading={detailsLoading && !detailsLoaded}
                error={metrics.requestInsights?.error}
                unavailableMessage={detailsLoaded && !metrics.requestInsights ? 'Requires App Insights Application ID in settings' : undefined}
              />
            )}
            {/* Browser page-load time, from the frontend's App Insights pageViews. Lazy,
                with the same details fetch as Users. */}
            {visibleBlocks.pageload && (
              <PageLoadRows
                pageViews={metrics.pageViews}
                expanded={pageLoadExpanded}
                onToggle={() => setPageLoadExpanded(v => { if (!v && !detailsLoaded && !detailsLoading) onRequestDetails?.(); return !v; })}
                syncId={hoverSyncId}
                loading={detailsLoading && !detailsLoaded}
                unavailableMessage={detailsLoaded && metrics.pageViews === null ? 'Requires App Insights Application ID in settings' : undefined}
              />
            )}
            {/* Real-user page load and views from GA4. Lazy: fetched on first expand. */}
            {visibleBlocks.ga && (
              <GaRows appKey={appKey} rangeStart={rangeStart} rangeEnd={rangeEnd} syncId={hoverSyncId} />
            )}
            {visibleBlocks.anomaly && (
              <AnomalyDetectionRow
                appKey={appKey}
                metrics={metrics}
                expanded={anomalyExpanded}
                onToggle={() => setAnomalyExpanded(v => !v)}
                detailsLoading={detailsLoading}
                detailsLoaded={detailsLoaded}
              />
            )}
            </tbody>
          </table>
          </div>

          {(showFeBlock || showApiBlock) && (
          <div className={`grid gap-2 items-start ${showFeBlock && showApiBlock ? 'grid-cols-2' : 'grid-cols-1'}`}>
          {showFeBlock && (
          <div className="rounded-md border border-border overflow-hidden min-w-0">
          <table className="w-full border-collapse [&_td]:px-3 [&_td]:py-1" style={{ tableLayout: 'fixed' }}><colgroup><col style={{ width: '40%' }} /><col style={{ width: '20%' }} /><col style={{ width: '20%' }} /><col style={{ width: '20%' }} /></colgroup>
            <thead>
              <tr
                className="text-muted-foreground font-bold"
                style={{ cursor: 'pointer' }}
                onClick={() => setFeSectionOpen(v => !v)}
                onMouseEnter={e => (e.currentTarget.style.background = 'rgba(255,255,255,0.02)')}
                onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
                title={feSectionOpen ? 'Collapse Frontend' : 'Expand Frontend'}
              >
                {/* One merged cell: the header carries only the label, so splitting it
                    across the four metric columns would just draw empty dividers. */}
                <td colSpan={4}>
                  <div className="flex items-center justify-between gap-2">
                    <span>
                      Frontend{feSectionOpen
                        ? <ChevronDown size={11} style={{ marginLeft: 3, display: 'inline', verticalAlign: 'middle' }} />
                        : <ChevronRight size={11} style={{ marginLeft: 3, display: 'inline', verticalAlign: 'middle' }} />}
                    </span>
                    <span className="flex items-center gap-2">
                      <SiteReleaseLabel loading={releasesLoading} result={releases} onClick={event => setVerdictTarget({ site: 'fe', event })} />
                      {siteCopyButton('fe')}
                    </span>
                  </div>
                </td>
              </tr>
            </thead>
            {feSectionOpen && (
            <tbody>
            {/* Latency and errors per endpoint. Gated only on the toggle, matching Users:
                both are App Insights payloads that arrive with the lazy details fetch, and
                the ARM Requests metric this used to be gated on is a different source. */}
            {visibleBlocks.performance && (
              <PerformanceRows
                perf={metrics.requestInsights?.performance}
                expanded={perfExpanded}
                onToggle={() => setPerfExpanded(v => { if (!v && !detailsLoaded && !detailsLoading) onRequestDetails?.(); return !v; })}
                fmtMs={fmtDuration}
                fmtPct={fmtPct}
                syncId={hoverSyncId}
                deps={endpointDeps[`fe|${perfFeSelected}`]}
                onRequestDeps={requestFeDeps}
                loading={detailsLoading && !detailsLoaded}
                error={metrics.requestInsights?.error}
                unavailableMessage={detailsLoaded && !metrics.requestInsights ? 'Requires App Insights Application ID in settings' : undefined}
                captureTag="fe"
                baseline={feBaseline}
              />
            )}
            {visibleBlocks.performance && metrics.appInsightsConfigured && (
              <tr data-html2canvas-ignore="true"><td colSpan={4}>
                <DownstreamFailures appKey={appKey} site="fe" config={azureSettings} startIso={new Date(timelineStartMs).toISOString()} endIso={new Date(timelineEndMs).toISOString()} collapsible />
              </td></tr>
            )}
            {visibleBlocks.exceptions && metrics.appInsightsConfigured && metrics.requestInsights && !metrics.requestInsights.error && (() => {
              const errorTypes = metrics.requestInsights.errorTypes ?? [];
              const hasDetail  = errorTypes.length > 0;
              const excCounts  = excBucketCounts(metrics.requestInsights);
              const errorCount = excCounts.total;
              if (errorCount === 0 && !hasDetail) return null;
              const errColor = errorCount === 0 ? UI.success : errorCount <= 10 ? UI.warning : UI.error;
              // Generic tab = neither socket-layer nor timeout, split server-side. Falls back
              // to the unsplit list when the split queries did not run (older cache).
              const genericTypes   = metrics.requestInsights.errorTypesGeneric ?? errorTypes;
              const genericDetails = metrics.requestInsights.errorDetailsGeneric ?? metrics.requestInsights.errorDetails ?? [];
              const socketIns      = metrics.requestInsights.socketInsights ?? null;
              const timeoutIns     = metrics.requestInsights.timeoutInsights ?? null;
              const oomIns         = metrics.requestInsights.oomInsights ?? null;
              // The Unclassified tab lists generic types, so only generic-bucket
              // sites belong under them.
              const genericSites   = (metrics.requestInsights.excSites ?? []).filter(s => s.bucket === 'generic');
              // Selecting a type below re-targets this chart to just its throw
              // sites instead of the whole bucket — joined on assembly+file/method
              // since a type isn't itself a field on the location series.
              const chartSites = errTab === 'generic' && selectedErrType
                ? (metrics.requestInsights.excLocationSeries ?? []).filter(s =>
                    s.bucket === 'generic' &&
                    genericSites.some(gs => gs.type === selectedErrType && gs.assembly === s.assembly && (gs.file || gs.method) === (s.file || s.method)),
                  )
                : metrics.requestInsights.excLocationSeries;
              return (
                <>
                  <tr
                    style={{ cursor: hasDetail ? 'pointer' : 'default' }}
                    onClick={() => { if (hasDetail) { setErrorsExpanded(v => { if (!v && !detailsLoaded && !detailsLoading) onRequestDetails?.(); return !v; }); setSelectedErrType(null); } }}
                    onMouseEnter={e => hasDetail && (e.currentTarget.style.background = 'rgba(255,255,255,0.02)')}
                    onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
                  >
                    {/* One cell across the whole row, label and total held apart by flex.
                        Exceptions reports a single figure, and any second cell — even an
                        empty one — draws its own bordered box. */}
                    <td colSpan={4}>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-muted-foreground font-bold">
                          <span title="Exceptions: unhandled application exceptions captured by App Insights, grouped by type. Split into four mutually exclusive tabs: Socket (transport failed, no connection), Timeout (connected, caller gave up waiting), OOM (out of memory), Unclassified (everything else). Counts sum to this total.">Exceptions</span>
                          {hasDetail && (errorsExpanded
                            ? <ChevronDown size={11} style={{ marginLeft: 3, display: 'inline', verticalAlign: 'middle' }} />
                            : <ChevronRight size={11} style={{ marginLeft: 3, display: 'inline', verticalAlign: 'middle' }} />
                          )}
                        </span>
                        <span className="tabular-nums" style={{ color: errColor }} title={excCounts.breakdown}>{errorCount.toLocaleString()}</span>
                      </div>
                    </td>
                  </tr>
                  {errorsExpanded && hasDetail && detailsLoading && !detailsLoaded && (
                    <ListSkeletonRow />
                  )}
                  {errorsExpanded && hasDetail && (!detailsLoading || detailsLoaded) && (
                    <>
                      <ExcTabRow value={errTab} onChange={setErrTab} counts={excCounts} />
                      <ExcLocationChartRow
                        sites={chartSites}
                        bucket={errTab}
                        bin={metrics.requestInsights.excLocationBin}
                        topN={metrics.requestInsights.excLocationTopN}
                        error={metrics.requestInsights.excLocationError}
                        syncId={hoverSyncId}
                      />
                      {errTab === 'generic'
                        ? renderErrTypes(genericTypes, genericDetails, selectedErrType, setSelectedErrType, genericSites, metrics.requestInsights.excSiteTopN, 'fe')
                        : errTab === 'timeout'
                        ? renderTimeoutTab(timeoutIns, fmtExcTime)
                        : errTab === 'oom'
                        ? renderOomTab(oomIns)
                        : renderSocketTab(socketIns, metrics.socketMetrics, fmtExcTime)}
                    </>
                  )}
                </>
              );
            })()}
            {/* Restarts sit below Exceptions: a restart explains a gap the rows above
                already showed you, and an App Crash here is often the same event the
                exception list just named — so it reads as the answer to them rather than
                as a fact on its own. The summary loads with the card; only the event
                table and the detector's written findings wait for the expand. */}
            {visibleBlocks.restarts && metrics.type === 'appservice' && (
              <RestartRows
                restarts={restarts}
                loading={restartsLoading}
                expanded={restartsExpanded}
                // Expanding re-asks only when the eager fetch left us with nothing. A
                // successful empty result is remembered by the hook's guard, so this
                // retries a failed detector call without re-fetching a site that
                // genuinely has no restart detector.
                onToggle={() => setRestartsExpanded(v => { if (!v && !restarts) onRequestRestarts?.(); return !v; })}
                syncId={hoverSyncId}
              />
            )}
            {/* Crash Monitoring sits right below Restarts: a crash here is often the
                same event Restarts just counted as "App Crash" — this is where a
                reader goes to read what actually faulted. The total loads eagerly
                with the card, same as Restarts; expanding only re-asks when the
                eager fetch left us with nothing. */}
            {visibleBlocks.crashes && metrics.type === 'appservice' && (
              <CrashMonitoringRows
                crashes={crashes}
                loading={crashesLoading}
                expanded={crashesExpanded}
                onToggle={() => setCrashesExpanded(v => { if (!v && !crashes) onRequestCrashes?.(); return !v; })}
                syncId={hoverSyncId}
              />
            )}
            {/* Only when the API is on its own plan (or there is no API) — a shared
                plan puts one section in the main table instead. */}
            {visibleBlocks.snat && metrics.type === 'appservice' && metrics.apiSharesPlan !== true && (
              <SnatPortsRows
                syncId={hoverSyncId}
                snat={metrics.snat}
                loading={snatLoading}
                expanded={snatPortsExpanded}
                onToggle={() => setSnatPortsExpanded(v => { if (!v) onRequestSnat?.(); return !v; })}
              />
            )}
            </tbody>
            )}
          </table>
          </div>
          )}

          {showApiBlock && (
          <div className="rounded-md border border-border overflow-hidden min-w-0">
          <table className="w-full border-collapse [&_td]:px-3 [&_td]:py-1" style={{ tableLayout: 'fixed' }}><colgroup><col style={{ width: '40%' }} /><col style={{ width: '20%' }} /><col style={{ width: '20%' }} /><col style={{ width: '20%' }} /></colgroup>
            <thead>
              <tr
                className="text-muted-foreground font-bold"
                style={{ cursor: 'pointer' }}
                onClick={() => setApiSectionOpen(v => !v)}
                onMouseEnter={e => (e.currentTarget.style.background = 'rgba(255,255,255,0.02)')}
                onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
                title={apiSectionOpen ? 'Collapse API' : 'Expand API'}
              >
                <td colSpan={4}>
                  <div className="flex items-center justify-between gap-2">
                    <span>
                      API{apiSectionOpen
                        ? <ChevronDown size={11} style={{ marginLeft: 3, display: 'inline', verticalAlign: 'middle' }} />
                        : <ChevronRight size={11} style={{ marginLeft: 3, display: 'inline', verticalAlign: 'middle' }} />}
                    </span>
                    <span className="flex items-center gap-2">
                      <SiteReleaseLabel loading={releasesLoading} result={apiReleases} onClick={event => setVerdictTarget({ site: 'api', event })} />
                      {siteCopyButton('api')}
                    </span>
                  </div>
                </td>
              </tr>
            </thead>
            {apiSectionOpen && (
            <tbody>
              {/* Same drill-down as the FE section — see the comment there. Per App
                  Insights resource, so the API's endpoints are its own. */}
              {visibleBlocks.performance && apiHasInsights && (
                <PerformanceRows
                  perf={metrics.apiRequestInsights?.performance}
                  expanded={perfAPIExpanded}
                  onToggle={() => setPerfAPIExpanded(v => { if (!v && !detailsLoaded && !detailsLoading) onRequestDetails?.(); return !v; })}
                  fmtMs={fmtDuration}
                  fmtPct={fmtPct}
                  syncId={hoverSyncId}
                  deps={endpointDeps[`api|${perfApiSelected}`]}
                  onRequestDeps={requestApiDeps}
                  loading={detailsLoading && !detailsLoaded}
                  error={metrics.apiRequestInsights?.error}
                  captureTag="api"
                  baseline={apiBaseline}
                />
              )}
              {visibleBlocks.performance && apiHasInsights && (
                <tr data-html2canvas-ignore="true"><td colSpan={4}>
                  <DownstreamFailures appKey={appKey} site="api" config={azureSettings} startIso={new Date(timelineStartMs).toISOString()} endIso={new Date(timelineEndMs).toISOString()} collapsible />
                </td></tr>
              )}
              {visibleBlocks.exceptions && apiHasInsights && metrics.apiRequestInsights && !metrics.apiRequestInsights.error && (() => {
                const apiErrorTypes = metrics.apiRequestInsights.errorTypes ?? [];
                const apiHasDetail  = apiErrorTypes.length > 0;
                const apiExcCounts  = excBucketCounts(metrics.apiRequestInsights);
                const apiErrorCount = apiExcCounts.total;
                const apiErrColor = apiErrorCount === 0 ? UI.success : apiErrorCount <= 10 ? UI.warning : UI.error;
                const apiGenericTypes   = metrics.apiRequestInsights.errorTypesGeneric ?? apiErrorTypes;
                const apiGenericDetails = metrics.apiRequestInsights.errorDetailsGeneric ?? metrics.apiRequestInsights.errorDetails ?? [];
                const apiSocketIns      = metrics.apiRequestInsights.socketInsights ?? null;
                const apiTimeoutIns     = metrics.apiRequestInsights.timeoutInsights ?? null;
                const apiOomIns         = metrics.apiRequestInsights.oomInsights ?? null;
                const apiGenericSites   = (metrics.apiRequestInsights.excSites ?? []).filter(s => s.bucket === 'generic');
                // See the FE block's chartSites for why.
                const apiChartSites = errAPITab === 'generic' && selectedErrAPIType
                  ? (metrics.apiRequestInsights.excLocationSeries ?? []).filter(s =>
                      s.bucket === 'generic' &&
                      apiGenericSites.some(gs => gs.type === selectedErrAPIType && gs.assembly === s.assembly && (gs.file || gs.method) === (s.file || s.method)),
                    )
                  : metrics.apiRequestInsights.excLocationSeries;
                return (
                  <>
                    <tr
                      style={{ cursor: apiHasDetail ? 'pointer' : 'default' }}
                      onClick={() => { if (apiHasDetail) { setErrAPIExpanded(v => { if (!v && !detailsLoaded && !detailsLoading) onRequestDetails?.(); return !v; }); setSelectedErrAPIType(null); } }}
                      onMouseEnter={e => apiHasDetail && (e.currentTarget.style.background = 'rgba(255,255,255,0.02)')}
                      onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
                    >
                      {/* One cell, as in the FE block above. */}
                      <td colSpan={4}>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-muted-foreground font-bold">
                            <span title="Exceptions: unhandled application exceptions captured by App Insights, grouped by type. Split into four mutually exclusive tabs: Socket (transport failed, no connection), Timeout (connected, caller gave up waiting), OOM (out of memory), Unclassified (everything else). Counts sum to this total.">Exceptions</span>
                            {apiHasDetail && (errAPIExpanded
                              ? <ChevronDown size={11} style={{ marginLeft: 3, display: 'inline', verticalAlign: 'middle' }} />
                              : <ChevronRight size={11} style={{ marginLeft: 3, display: 'inline', verticalAlign: 'middle' }} />
                            )}
                          </span>
                          <span className="tabular-nums" style={{ color: apiErrColor }} title={apiExcCounts.breakdown}>{apiErrorCount.toLocaleString()}</span>
                        </div>
                      </td>
                    </tr>
                    {errAPIExpanded && apiHasDetail && detailsLoading && !detailsLoaded && (
                      <ListSkeletonRow />
                    )}
                    {errAPIExpanded && apiHasDetail && (!detailsLoading || detailsLoaded) && (
                      <>
                        <ExcTabRow value={errAPITab} onChange={setErrAPITab} counts={apiExcCounts} />
                        <ExcLocationChartRow
                          sites={apiChartSites}
                          bucket={errAPITab}
                          bin={metrics.apiRequestInsights.excLocationBin}
                          topN={metrics.apiRequestInsights.excLocationTopN}
                          error={metrics.apiRequestInsights.excLocationError}
                          syncId={hoverSyncId}
                        />
                        {errAPITab === 'generic'
                          ? renderErrTypes(apiGenericTypes, apiGenericDetails, selectedErrAPIType, setSelectedErrAPIType, apiGenericSites, metrics.apiRequestInsights.excSiteTopN, 'api')
                          : errAPITab === 'timeout'
                          ? renderTimeoutTab(apiTimeoutIns, fmtExcTime)
                          : errAPITab === 'oom'
                          ? renderOomTab(apiOomIns)
                          : renderSocketTab(apiSocketIns, metrics.apiSocketMetrics, fmtExcTime)}
                      </>
                    )}
                  </>
                );
              })()}
              {/* Below Exceptions, as in the FE block above. */}
              {visibleBlocks.restarts && (appConfig?.apiType || 'appservice') === 'appservice' && (
                <RestartRows
                  restarts={apiRestarts}
                  loading={restartsLoading}
                  expanded={restartsAPIExpanded}
                  onToggle={() => setRestartsAPIExpanded(v => { if (!v && !apiRestarts) onRequestRestarts?.(); return !v; })}
                  syncId={hoverSyncId}
                />
              )}
              {/* Below Restarts, as in the FE block above. */}
              {visibleBlocks.crashes && (appConfig?.apiType || 'appservice') === 'appservice' && (
                <CrashMonitoringRows
                  crashes={apiCrashes}
                  loading={crashesLoading}
                  expanded={crashesAPIExpanded}
                  onToggle={() => setCrashesAPIExpanded(v => { if (!v && !apiCrashes) onRequestCrashes?.(); return !v; })}
                  syncId={hoverSyncId}
                />
              )}
              {/* Own plan only: on a shared plan these figures would repeat the
                  frontend's, and the main table carries them once instead. */}
              {visibleBlocks.snat && (appConfig?.apiType || 'appservice') === 'appservice' && metrics.apiSharesPlan === false && (
                <SnatPortsRows
                  syncId={hoverSyncId}
                  snat={metrics.apiSnat}
                  loading={snatLoading}
                  expanded={snatApiPortsExpanded}
                  onToggle={() => setSnatApiPortsExpanded(v => { if (!v) onRequestSnat?.(); return !v; })}
                />
              )}
            </tbody>
            )}
          </table>
          </div>
          )}
          </div>
          )}
        </div>


      </div>

      {visibleBlocks.timeline && (
        <div className="px-4 pb-3" data-timeline>
          <div className="rounded-md border border-border overflow-hidden">
            <div className="px-3 py-1.5 text-xs font-bold text-muted-foreground">Incident Timeline</div>
            <div className="border-t border-border px-3 py-2">
              {remarksReady
                ? <IncidentTimeline lanes={timelineLanes} startMs={timelineStartMs} endMs={timelineEndMs} onReleaseClick={(site, event) => setVerdictTarget({ site, event })} onBurstClick={(startMs, endMs, site) => setFiveXxTarget({ startMs, endMs, site })} />
                : <div className="text-xs text-muted-foreground">Waiting for all data to load…</div>}
            </div>
          </div>
        </div>
      )}

      {visibleBlocks.remarks && (
        <div className="px-4 pb-3" data-remarks>
          {/* Same bordered card as the DB / FE / API / RCA blocks: the header carries
              the "Remarks" label, so the body renders the text without its own prefix.
              Not collapsible — unlike the other sections, there's nothing to hide: the
              whole point of a remark is to be the thing you read without opening
              anything. */}
          <div className="rounded-md border border-border overflow-hidden">
            <div className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-muted-foreground">
              <span>Remarks{aiRemark ? ' (AI)' : ''}</span>
              <button
                onClick={() => generateAiRemarks()}
                disabled={aiRemarkLoading || !remarksReady}
                className="ml-auto p-0.5 rounded hover:bg-muted flex-shrink-0 disabled:opacity-50"
                title={!remarksReady ? 'Available once all data has loaded' : aiRemarkLoading ? 'Generating AI remarks…' : 'Generate AI remarks (Claude health verdict)'}
                data-html2canvas-ignore="true"
              >
                <Sparkles className={`w-3.5 h-3.5 ${aiRemarkLoading ? 'animate-pulse text-info' : 'text-primary'}`} />
              </button>
            </div>
            <div className="border-t border-border px-3 py-2">
              {aiRemark ? (
                <div className="text-xs" style={{ color: AI_STATUS_COLORS[aiRemark.status], fontWeight: 600 }}>
                  {aiRemark.remarks}
                </div>
              ) : !remarksReady ? (
                <div className="text-xs text-muted-foreground">Waiting for all data to load…</div>
              ) : (
                <RemarkStoryView
                  lines={remarkStory}
                  onAction={a => (a.kind === '5xx'
                    ? setFiveXxTarget({ startMs: a.startMs, endMs: a.endMs, site: a.site })
                    : setVerdictTarget({ site: a.site, event: a.event }))}
                />
              )}
            </div>
          </div>
        </div>
      )}

      {(() => {
        const text = formatSourceTimings(urMs != null ? { ...timings, UptimeRobot: { ms: urMs, cached: false } } : timings);
        return text && (
          // Kept out of Copy for Teams: it is about devForge's fetch, not the app.
          <Hint className="block" label="How long each data source took for this card, slowest first. A cached source was served from devForge's 2-minute cache.">
            <div className="px-4 pb-2 text-[10px] text-muted-foreground tabular-nums" data-html2canvas-ignore="true">
              Loaded: {text}
            </div>
          </Hint>
        );
      })()}

      </>
      )}

    </Card>
    </div>

    <ReleaseVerdictDialog
      target={verdictTarget}
      onClose={() => setVerdictTarget(null)}
      appKey={appKey}
      appName={platformName}
      hasApi={!!releaseApiName}
      config={azureSettings}
    />

    <FiveXxRequestsDialog
      key={fiveXxTarget ? `${fiveXxTarget.startMs}-${fiveXxTarget.site ?? 'fe'}` : 'closed'}
      target={fiveXxTarget}
      onClose={() => setFiveXxTarget(null)}
      appKey={appKey}
      appName={platformName}
      hasApi={!!releaseApiName}
      config={azureSettings}
    />

    </ReleaseMarkersContext.Provider>
  );
}
