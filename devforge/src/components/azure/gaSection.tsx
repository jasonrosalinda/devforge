import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { GaReport } from '@shared/types/googleAnalytics.types';
import { useSettings } from '@/context/settings-context';
import { useGoogleAnalytics } from '@/hooks/useGoogleAnalytics';
import { gaLoadSeries, gaTarget, gaViewsSeries, grainLabel } from '@/lib/google-analytics';
import { UI, PERF_COLORS } from '@/lib/chart-colors';
import { SeriesChart } from './azureMetricChart';
import { CellSkeleton, PanelSkeleton } from './loadingSkeleton';
import { fmtLoad, fmtLoadAxis, loadColor, PAGE_LOAD_POOR_MS } from './pageLoadSection';
import { formatSgt } from './rcaHtml';

const VIEWS_COLOR = '#58a6ff';
const hhmm = (ms: number) => formatSgt(ms).slice(11, 16);

/** The GA charts, peak line, slowest pages and caveats. Shared by the Health Check card and App Investigation. */
export function GaPanel({ report, syncId }: { report: GaReport; syncId?: string | undefined }) {
  const { summary: s } = report;
  const load = gaLoadSeries(report);
  const views = gaViewsSeries(report);
  return (
    <div style={{ fontSize: 10, padding: '2px 8px 4px' }} className="flex flex-col gap-1.5">
      {report.lagFromMs != null && (
        <div style={{ color: UI.warning }}>
          GA data after {hhmm(report.lagFromMs)} SGT may still be incomplete — GA processes intraday data 2–6 h behind, so a drop there is not lost traffic.
        </div>
      )}
      {report.thresholded && <div style={{ color: UI.textDim }}>GA withheld some low-count rows (thresholding).</div>}
      {report.unitNote && <div style={{ color: UI.textDim }}>{report.unitNote}</div>}

      {report.hasLoad && (
        <>
          <div>
            {s.peak
              ? <>
                  Peak <span style={{ color: loadColor(s.peak.avgMs) }}>{fmtLoad(s.peak.avgMs)}</span> at {hhmm(s.peak.atMs)} SGT
                  {s.peak.ratio != null && <> — ×{s.peak.ratio} the median {fmtLoad(s.medianMs)}</>}
                  <span style={{ color: UI.textDim }}> ({s.peak.samples.toLocaleString()} samples)</span>
                  {s.poorCount > 0 && <> · {s.poorCount} bucket{s.poorCount > 1 ? 's' : ''} at or over {fmtLoad(PAGE_LOAD_POOR_MS)}</>}
                </>
              : <span style={{ color: UI.textDim }}>No bucket has 10+ page-load samples, so no peak is claimed.</span>}
          </div>
          {load.length > 1 && (
            <SeriesChart series={load} color={PERF_COLORS.line} name="GA page load" height={130} syncId={syncId}
              valueFormatter={fmtLoad} axisFormatter={fmtLoadAxis} yAxisWidth={44} />
          )}
        </>
      )}

      {views.length > 1 && (
        <SeriesChart series={views} color={VIEWS_COLOR} name="GA page views" height={90} syncId={syncId} />
      )}
      <div style={{ color: UI.textDim }}>
        {grainLabel(s.grainMinutes)} buckets · GA4 property {report.propertyId}{report.hostName ? ` · ${report.hostName}` : ''}
        {report.hasLoad ? ` · page load = ${report.metric} (all GA-tagged visitors)` : ' · no page-load metric set for this app, views only'}
        {report.timeZone !== 'Asia/Singapore' && ` · converted from ${report.timeZone}`}
      </div>

      {report.pages.length > 0 && (
        <div className="flex flex-col gap-0.5">
          <div className="flex justify-between" style={{ color: UI.textDim }}>
            <span>{report.hasLoad ? 'Slowest pages' : 'Busiest pages'} (whole day{report.pagesDates.start === report.pagesDates.end ? ` ${report.pagesDates.start}` : `s ${report.pagesDates.start} – ${report.pagesDates.end}`}){report.otherRow ? ' · some grouped into "(other)"' : ''}</span>
            <span>{report.hasLoad ? 'views · avg' : 'views'}</span>
          </div>
          {report.pages.map(p => (
            <div key={p.path} className="flex items-center justify-between gap-2 border-b border-border/30 pb-0.5 last:border-0" title={p.path}>
              <span className="truncate min-w-0 flex-1" style={{ color: 'var(--muted-foreground)' }}>{p.path}</span>
              <span className="tabular-nums flex-shrink-0">
                <span style={{ color: UI.textMuted }}>{p.views.toLocaleString()}</span>
                {report.hasLoad && <><span style={{ color: UI.textDim }}> · </span><span style={{ color: loadColor(p.avgMs) }}>{fmtLoad(p.avgMs)}</span></>}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Google Analytics row for the Health Check card: real-user page load and views from GA4.
 * Fetched the first time it is expanded, like Users and Page Load.
 */
export function GaRows({ appKey, rangeStart, rangeEnd, syncId }: {
  appKey: string;
  rangeStart?: string | undefined;
  rangeEnd?: string | undefined;
  syncId?: string | undefined;
}) {
  const { settings } = useSettings();
  const app = settings.azure.apps.find(a => a.name === appKey);
  const target = useMemo(() => gaTarget(app, settings.google), [app, settings.google]);
  const [expanded, setExpanded] = useState(false);
  const [requested, setRequested] = useState(false);
  const startMs = rangeStart ? Date.parse(rangeStart) : null;
  const endMs = rangeEnd ? Date.parse(rangeEnd) : null;
  const { report, loading, error } = useGoogleAnalytics(target, startMs, endMs, requested);
  const s = report?.summary;
  const has = !!report && report.totals.views > 0;

  const cell = (label: string, value: React.ReactNode, color: string | undefined, title: string) => (
    <td className="text-right tabular-nums" title={title}>
      {has ? <><span style={{ color: UI.textDim }}>{label} - </span><span style={{ color }}>{value}</span></> : loading ? <CellSkeleton w={44} /> : '—'}
    </td>
  );

  return (
    <>
      <tr
        style={{ cursor: 'pointer' }}
        onClick={() => { setRequested(true); setExpanded(v => !v); }}
        onMouseEnter={e => (e.currentTarget.style.background = 'rgba(255,255,255,0.02)')}
        onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
      >
        <td className="text-muted-foreground font-bold"
          title="Google Analytics: real-user page load (your GA4 custom metric) and page views, per bucket. GA data lags 2–6 h, so it is for looking back, not live alerting.">
          Google Analytics
          {expanded
            ? <ChevronDown size={11} style={{ marginLeft: 3, display: 'inline', verticalAlign: 'middle' }} />
            : <ChevronRight size={11} style={{ marginLeft: 3, display: 'inline', verticalAlign: 'middle' }} />}
        </td>
        {cell('Avg', fmtLoad(report?.totals.avgMs), loadColor(report?.totals.avgMs), 'Average page load over the window: Σ metric ÷ its event count.')}
        {cell('Peak', fmtLoad(s?.peak?.avgMs), loadColor(s?.peak?.avgMs), 'Slowest bucket with 10+ samples.')}
        {cell('Views', report?.totals.views.toLocaleString(), 'hsl(var(--foreground))', 'GA page views in this window.')}
      </tr>
      {expanded && (
        <tr>
          <td colSpan={4} style={{ paddingTop: 2, paddingBottom: 6 }}>
            {!target
              ? <span className="text-[10px] text-muted-foreground italic">Set a service account and GA4 property for this app in Settings → Services → Google Analytics.</span>
              : loading && !report
                ? <PanelSkeleton rows={3} chartHeight={130} />
                : error
                  ? <span className="text-[10px] text-destructive">{error}</span>
                  : report
                    ? <GaPanel report={report} syncId={syncId} />
                    : null}
          </td>
        </tr>
      )}
    </>
  );
}
