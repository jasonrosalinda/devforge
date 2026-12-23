import { useState } from 'react';
import type { UptimeRobotMonitor } from '@/hooks/useUptimeRobotMonitor';
import type { InvestigationTelemetry } from '@/hooks/useInvestigationTelemetry';
import type { EvidenceChart, EvidenceMarker } from '@/lib/evidence-markers';
import { circled } from '@/lib/evidence-markers';
import { CHART_COLORS } from '@/lib/chart-colors';
import { CombinedChart, MetricLegend, WorkerCountChart } from '@/components/azure/azureMetricChart';
import { workerChanges, workerCounts } from '@/components/azure/workerCount';
import { formatSgt } from '@/components/azure/rcaHtml';
import { IncidentTimeline, buildTimelineLanes } from '@/components/azure/incidentTimeline';
import { PerformanceChart } from '@/components/azure/performanceSection';
import { ReleaseMarkersContext } from '@/components/azure/releaseMarkers';
import { fmtDuration } from '@/components/azure/azureAppCard';
import { SkeletonBlock } from '@/components/azure/loadingSkeleton';
import { DownstreamFailures } from '@/components/azure/downstreamFailures';
import { PageLoadPanel } from '@/components/azure/pageLoadSection';
import { GaPanel } from '@/components/azure/gaSection';
import type { GaState } from '@/hooks/useGoogleAnalytics';

const SYNC_ID = 'investigation-evidence';
const GRAIN_LABEL: Record<string, string> = { PT1M: '1-minute', PT5M: '5-minute', PT15M: '15-minute', PT1H: 'hourly', PT6H: '6-hourly' };

/**
 * The Evidences, drawn: App Health Check's own charts for the investigation window — its
 * Incident Timeline, CPU / memory / DB chart and the Frontend and API request charts — on
 * the same data the card fetches, with each numbered Evidences bullet marked at its moment.
 */
export function InvestigationCharts({ telemetry, loading, error, startMs, endMs, markers, hasApi, urMonitors, appKey, config, ga, relevant }: {
  telemetry: InvestigationTelemetry | null;
  loading: boolean;
  error: string | null;
  startMs: number;
  endMs: number;
  markers: EvidenceMarker[];
  hasApi: boolean;
  urMonitors: UptimeRobotMonitor[];
  appKey: string;
  config: unknown;
  /** Google Analytics for the window; null when the app has no GA set up. */
  ga: GaState | null;
  /** The charts this investigation is about (relevantCharts); the rest fold behind a button. Null shows all. */
  relevant: ReadonlySet<EvidenceChart> | null;
}) {
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [showAll, setShowAll] = useState(false);
  if (loading) {
    return (
      <div className="my-3 flex flex-col gap-2" aria-busy="true">
        <span className="text-[11px] text-muted-foreground">Loading the App Health Check charts for this window…</span>
        <SkeletonBlock className="w-full rounded-md" style={{ height: 200 }} />
      </div>
    );
  }
  if (error || !telemetry) {
    return error ? <p className="my-3 text-[11px] text-muted-foreground">Charts unavailable: {error}</p> : null;
  }
  const { metrics, releases, restarts, crashes, granularity } = telemetry;
  const lanes = buildTimelineLanes({
    startMs, endMs, metrics, hasApi,
    releases: releases?.fe, apiReleases: releases?.api,
    restarts: restarts?.fe, apiRestarts: restarts?.api,
    crashes: crashes?.fe, apiCrashes: crashes?.api,
    urMonitors,
  });
  const urDowntimeIntervals = urMonitors.flatMap(mon => (mon.logs ?? []).filter(l => l.type === 1)
    .map(l => ({ start: l.datetime * 1000, end: (l.datetime + l.duration) * 1000 })));
  const triple = (s: { avg: number; p99?: number | undefined; max: number }, unit: string, avg: string, max: string) => [
    { text: `${(+s.avg).toFixed(2)}${unit}`, color: avg },
    { text: `${(+(s.p99 ?? 0)).toFixed(2)}${unit}`, color: max },
    { text: `${(+s.max).toFixed(2)}${unit}`, color: max },
  ];
  const legend = [
    { key: 'cpu', label: 'CPU', values: triple(metrics.cpu, '%', CHART_COLORS.cpuAvg, CHART_COLORS.cpuMax) },
    { key: 'memory', label: 'Memory', values: triple(metrics.memory, metrics.memUnit ?? '%', CHART_COLORS.memAvg, CHART_COLORS.memMax) },
    ...(metrics.dbCpu?.series?.length ? [{ key: 'dbCpu', label: 'DB CPU', values: triple(metrics.dbCpu, '%', CHART_COLORS.dbCpuAvg, CHART_COLORS.dbCpuMax) }] : []),
    ...(metrics.dbMemory?.series?.length ? [{ key: 'dbMemory', label: 'DB Memory', values: triple(metrics.dbMemory, '%', CHART_COLORS.dbMemAvg, CHART_COLORS.dbMemMax) }] : []),
  ];
  const toggle = (key: string) => setHidden(prev => {
    const next = new Set(prev);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  // Capacity: a step down before a surge (a scale-in, a killed worker) is often the cause.
  const workers = workerCounts(metrics.cpu.series.map(p => p.t), metrics.instanceHealthSeries, hasApi ? metrics.apiInstanceHealthSeries : null);
  const steps = workerChanges(workers);
  const fePerf = metrics.requestInsights?.performance;
  const apiPerf = metrics.apiRequestInsights?.performance;
  const pv = metrics.pageViews && !('error' in metrics.pageViews) && metrics.pageViews.views > 0 ? metrics.pageViews : null;
  // Charts that have data, by name, so the fold can say what it holds.
  const available: Array<[EvidenceChart, string]> = [
    ['timeline', 'Incident timeline'],
    ['resources', 'CPU / memory'],
    ...(workers.some(r => r.fe != null) ? [['workers', 'Workers'] as [EvidenceChart, string]] : []),
    ...(fePerf ? [['fe', hasApi ? 'Frontend' : 'Requests'] as [EvidenceChart, string]] : []),
    ...(hasApi && apiPerf ? [['api', 'API'] as [EvidenceChart, string]] : []),
    ...(pv ? [['pageLoad', 'Page load'] as [EvidenceChart, string]] : []),
    ...(ga && (ga.report || ga.loading || ga.error) ? [['ga', 'Google Analytics'] as [EvidenceChart, string]] : []),
  ];
  // Folding only when it leaves something on screen and hides something.
  const canFold = !!relevant && available.some(([k]) => relevant.has(k)) && available.some(([k]) => !relevant.has(k));
  const fold = canFold && !showAll ? relevant : null;
  const show = (k: EvidenceChart) => available.some(([a]) => a === k) && (!fold || fold.has(k));
  const folded = fold ? available.filter(([k]) => !fold.has(k)).map(([, name]) => name) : [];
  return (
    <ReleaseMarkersContext.Provider value={{ fe: releases?.fe?.events ?? [], api: releases?.api?.events ?? [], hasApi, evidence: markers }}>
      <section aria-label="Evidence charts" className="my-3 flex flex-col gap-3 rounded-md border border-border p-3 not-prose">
        {/* data-evidence-*: the exports picture each chart on its own (see withCharts). */}
        <div className="text-[11px] text-muted-foreground" data-evidence-caption>
          App Health Check's charts for this window, {GRAIN_LABEL[granularity] ?? granularity} buckets
          {markers.length > 0 && <> · {circled(1)}{markers.length > 1 ? `–${circled(markers.length)}` : ''} mark the evidence below</>}
        </div>
        {show('timeline') && <div data-evidence-chart="Incident timeline">
          <IncidentTimeline lanes={lanes} startMs={startMs} endMs={endMs} />
        </div>}
        {show('resources') && <div data-evidence-chart="CPU, memory and database">
          <CombinedChart
            cpu={metrics.cpu} memory={metrics.memory} dbCpu={metrics.dbCpu} dbMemory={metrics.dbMemory}
            downtimeIntervals={metrics.availability?.downtimeIntervals ?? []} urDowntimeIntervals={urDowntimeIntervals}
            hiddenMetrics={hidden} syncId={SYNC_ID} height={220}
          />
          <MetricLegend items={legend} hidden={hidden} onToggle={toggle} />
        </div>}
        {show('workers') && (
          <div data-evidence-chart="Workers serving requests">
            <div className="text-xs font-bold text-muted-foreground">
              Workers serving requests
              <span className="ml-2 font-normal">
                {steps.length
                  ? steps.slice(0, 6).map(s => `${s.from} → ${s.to} at ${formatSgt(Date.parse(s.t)).slice(11, 16)}`).join(' · ') + (steps.length > 6 ? ` · +${steps.length - 6} more` : '')
                  : `steady at ${workers.find(r => r.fe != null)?.fe}`}
              </span>
            </div>
            <WorkerCountChart rows={workers} syncId={SYNC_ID} />
          </div>
        )}
        {show('fe') && fePerf && (
          <div data-evidence-chart={hasApi ? 'Frontend requests' : 'Requests'}>
            <div className="text-xs font-bold text-muted-foreground">{hasApi ? 'Frontend' : 'Requests'}</div>
            <PerformanceChart perf={fePerf} fmtMs={fmtDuration} syncId={SYNC_ID} selected={null} drillHint={false} />
            <DownstreamFailures appKey={appKey} site="fe" config={config} startIso={new Date(startMs).toISOString()} endIso={new Date(endMs).toISOString()} />
          </div>
        )}
        {show('api') && apiPerf && (
          <div data-evidence-chart="API requests">
            <div className="text-xs font-bold text-muted-foreground">API</div>
            <PerformanceChart perf={apiPerf} fmtMs={fmtDuration} syncId={SYNC_ID} selected={null} drillHint={false} />
            <DownstreamFailures appKey={appKey} site="api" config={config} startIso={new Date(startMs).toISOString()} endIso={new Date(endMs).toISOString()} />
          </div>
        )}
        {show('pageLoad') && pv && (
          <div data-evidence-chart="Page load (App Insights)">
            <div className="text-xs font-bold text-muted-foreground">Page load · App Insights</div>
            <PageLoadPanel pv={pv} syncId={SYNC_ID} />
          </div>
        )}
        {show('ga') && ga && (
          <div data-evidence-chart="Google Analytics">
            <div className="text-xs font-bold text-muted-foreground">Google Analytics · real users</div>
            {ga.report
              ? <GaPanel report={ga.report} syncId={SYNC_ID} />
              : ga.loading
                ? <SkeletonBlock className="w-full rounded-md" style={{ height: 130 }} />
                : <p className="text-[11px] text-muted-foreground">Google Analytics unavailable: {ga.error}</p>}
          </div>
        )}
        {canFold && (
          <button type="button" onClick={() => setShowAll(v => !v)} className="self-start text-[11px] text-primary hover:underline">
            {showAll ? 'Show only the charts this investigation is about' : `Show ${folded.length} more chart${folded.length === 1 ? '' : 's'}: ${folded.join(', ')}`}
          </button>
        )}
      </section>
    </ReleaseMarkersContext.Provider>
  );
}
