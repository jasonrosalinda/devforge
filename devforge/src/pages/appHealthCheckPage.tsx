import { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import { Activity, Link2, Siren } from 'lucide-react';
import { toast } from 'sonner';
import { Hint } from '@/components/ui/hint';
import { INCIDENT_HIDDEN_BLOCKS, type HealthBlockKey } from '@/components/azure/healthBlocks';
import { buildHealthCheckLink, parseHealthCheckLink } from '@/lib/health-check-link';
import { COMPARE_LABEL, COMPARE_OPTIONS, baselineFetchWindow, baselineWindow, type CardBaseline, type CompareWith } from '@/lib/health-check-baseline';
import { useAzureMetrics, type EndpointDepsState } from '@/hooks/useAzureMetrics';
import type { AppMetrics } from '@shared/types/azureMetrics.types';
import { useSettings } from '@/context/settings-context';
import { PageHeader } from '@/components/layout/page-header';
import { AzureAppCard } from '@/components/azure/azureAppCard';
import { LazyMount } from '@/components/azure/lazyMount';
import { ControlBar } from '@/components/app-health-check/controlBar';
import { NotConfiguredBanner, StatusLegend } from '@/components/app-health-check/banners';
import { C, granularityMs, nowDt, toDatetimeLocal, todayMidnight } from '@/components/app-health-check/styles';
import { onHealthCheckReload, type HealthCheckReload } from '@/lib/health-check-reload';

/** One shared empty map, so a card with no dependency lookups yet keeps prop identity. */
const EMPTY_DEPS: Record<string, EndpointDepsState> = {};

const COMPARE_KEY = 'devforge.healthCheck.compareWith';
const loadCompare = (): CompareWith => {
  try {
    const v = localStorage.getItem(COMPARE_KEY);
    return v === 'day' || v === 'week' ? v : 'off';
  } catch { return 'off'; }
};

/** What incident mode replaced, put back when it is turned off. */
interface IncidentSnapshot { startDt: string; endDt: string; granularity: string; autoReload: boolean; hiddenBlocks: ReadonlySet<HealthBlockKey> }
const INCIDENT_SPAN_MS = 2 * 3600_000;

const toggleStyle = (on: boolean) => ({
  padding: '3px 8px', borderRadius: 5, fontSize: 11, cursor: 'pointer',
  border: `1px solid ${on ? C.btnActive : C.border}`,
  background: on ? `${C.btnActive}22` : 'none',
  color: on ? C.accent : C.textSub,
  display: 'inline-flex', alignItems: 'center', gap: 4,
});

export default function AppHealthCheckPage() {
  const { settings, loading: settingsLoading } = useSettings();
  const { timings, credStatus, credError, metrics, loading, detailsLoading, detailsLoaded, fetchMetrics, fetchAppDetails, snatLoading, fetchAppSnat, restartsLoading, restarts, fetchAppRestarts, crashesLoading, crashes, fetchAppCrashes, releasesLoading, releases, endpointDeps, fetchEndpointDeps } = useAzureMetrics();
  const allAppKeys = settings.azure.apps.map(a => a.name);
  // The picker reads by platform name; the app key stays the identity used to fetch.
  const appLabels = Object.fromEntries(
    settings.azure.apps.map(a => [a.name, a.platformName || a.resourceGroup || a.name]),
  );
  const [selectedApps, setSelectedApps] = useState<string[]>([]);
  const [startDt, setStartDt] = useState(() => toDatetimeLocal(todayMidnight()));
  const [endDt,   setEndDt]   = useState(() => nowDt());
  const [granularity, setGranularity] = useState('PT5M');
  const [autoReload, setAutoReload] = useState(false);
  const [committedStart, setCommittedStart] = useState<string | null>(null);
  const [committedEnd,   setCommittedEnd]   = useState<string | null>(null);
  // What the last fetch asked for, so Copy link matches the screen and not the pickers.
  const [committedView,  setCommittedView]  = useState<{ apps: string[]; gran: string }>({ apps: [], gran: granularity });
  // Blocks hidden on every card by incident mode or a devforge:// link, over each card's own choice.
  const [hiddenBlocks, setHiddenBlocks] = useState<ReadonlySet<HealthBlockKey>>(() => new Set());
  const [incident, setIncident] = useState<IncidentSnapshot | null>(null);
  const [compareWith, setCompareWithState] = useState<CompareWith>(loadCompare);
  const setCompareWith = (v: CompareWith) => {
    setCompareWithState(v);
    try { localStorage.setItem(COMPARE_KEY, v); } catch { /* not remembered */ }
  };
  const [baselines, setBaselines] = useState<Record<string, CardBaseline>>({});

  const effectiveSelected = selectedApps.length > 0
    ? selectedApps.filter(k => allAppKeys.includes(k))
    : allAppKeys;

  // Per-card props, memoized together.
  //
  // Every card is memoized, which only helps if its props hold their identity — an inline
  // arrow or an inline `{}` fallback would make each card re-render whenever ANY app's
  // async state landed. Rebuilt only when something a callback closes over actually
  // changes; a new time range SHOULD produce new callbacks.
  const cardProps = useMemo(() => {
    const out: Record<string, {
      metrics: AppMetrics;
      onRequestDetails: () => void;
      onRequestSnat: () => void;
      onRequestRestarts: () => void;
      onRequestCrashes: () => void;
      onRequestEndpointDeps: (site: 'fe' | 'api', endpoint: string) => void;
    }> = {};
    for (const key of effectiveSelected) {
      const appDef = settings.azure.apps.find(a => a.name === key);
      out[key] = {
        // Placeholder for a card whose metrics have not arrived. Held here so it keeps one
        // identity — built inline it was a fresh object on every render.
        metrics: {
          label: appDef?.name ?? key,
          type: appDef?.type ?? 'appservice',
          cpu: { avg: 0, max: 0, p99: 0, series: [] },
          memory: { avg: 0, max: 0, p99: 0, series: [] },
          cpuUnit: '%',
          memUnit: '%',
        },
        onRequestDetails: () => fetchAppDetails(key, 'custom', settings.azure, committedStart ?? undefined, committedEnd ?? undefined, granularity),
        onRequestSnat: () => fetchAppSnat(key, 'custom', settings.azure, committedStart ?? undefined, committedEnd ?? undefined, granularity),
        onRequestRestarts: () => fetchAppRestarts(key, 'custom', settings.azure, committedStart ?? undefined, committedEnd ?? undefined, granularity),
        onRequestCrashes: () => fetchAppCrashes(key, 'custom', settings.azure, committedStart ?? undefined, committedEnd ?? undefined, granularity),
        onRequestEndpointDeps: (site: 'fe' | 'api', endpoint: string) => fetchEndpointDeps(key, site, endpoint, 'custom', settings.azure, committedStart ?? undefined, committedEnd ?? undefined),
      };
    }
    return out;
  }, [effectiveSelected, settings.azure, committedStart, committedEnd, granularity,
      fetchAppDetails, fetchAppSnat, fetchAppRestarts, fetchAppCrashes, fetchEndpointDeps]);

  // The hook keys dependency lookups by `appKey|site|endpoint` so one flat map covers every
  // card. Each card only addresses its own, so the appKey prefix is stripped here rather
  // than every card being handed the whole map and told to filter it.
  const cardEndpointDeps = useMemo(() => {
    const out: Record<string, Record<string, EndpointDepsState>> = {};
    for (const [key, state] of Object.entries(endpointDeps)) {
      const cut = key.indexOf('|');
      if (cut < 0) continue;
      const appKey = key.slice(0, cut);
      (out[appKey] ??= {})[key.slice(cut + 1)] = state;
    }
    return out;
  }, [endpointDeps]);

  // `gran` for a caller that sets the granularity in the same render (a link, incident mode):
  // the state it just set is not in this closure yet.
  const runFetch = useCallback((start: string, end: string, gran: string = granularity) => {
    const isoStart = new Date(start).toISOString();
    const isoEnd   = new Date(end).toISOString();
    setCommittedStart(isoStart);
    setCommittedEnd(isoEnd);
    setCommittedView({ apps: effectiveSelected, gran });
    fetchMetrics(effectiveSelected, 'custom', settings.azure, isoStart, isoEnd, gran);
  }, [fetchMetrics, effectiveSelected, settings.azure, granularity]);

  const notConfigured = !settingsLoading && (!settings.azure.subscriptionId || allAppKeys.length === 0);
  const fetchDisabled = loading || credStatus !== 'ok' || effectiveSelected.length === 0 || notConfigured || !startDt || !endDt;

  // With auto reload on, the end time is always "now" at the moment of the fetch.
  // In incident mode the start moves too, so the window stays the last 2 hours.
  const fetchToNow = useCallback(() => {
    const now = Date.now();
    const end = toDatetimeLocal(new Date(now));
    const start = incident ? toDatetimeLocal(new Date(now - INCIDENT_SPAN_MS)) : startDt;
    setStartDt(start);
    setEndDt(end);
    runFetch(start, end);
  }, [runFetch, startDt, incident]);
  const handleFetch = useCallback(
    () => (autoReload ? fetchToNow() : runFetch(startDt, endDt)),
    [autoReload, fetchToNow, runFetch, startDt, endDt],
  );

  // A clicked tray alert asks for today up to now. On a freshly opened tab the request
  // waits here until the credential check and settings let a fetch through.
  // A Release Verdict or Home's Fleet Pulse asks for its own window (and apps) instead.
  const [reloadRequested, setReloadRequested] = useState<HealthCheckReload | null>(null);
  const incidentRef = useRef(incident);
  incidentRef.current = incident;
  useEffect(() => onHealthCheckReload(req => {
    if (req.appKeys?.length) setSelectedApps(req.appKeys);
    // Someone asked for a specific view: incident mode ends as its toggle would end it.
    const inc = incidentRef.current;
    if (inc) {
      setIncident(null);
      if (!req.granularity) setGranularity(inc.granularity);
      setAutoReload(inc.autoReload);
    }
    if (req.range) setAutoReload(false); // auto reload would immediately pull the end back to now
    // The page-level mask only ever comes from incident mode or a link, so any request shows
    // every block again; a link sets its own mask once it is validated.
    setHiddenBlocks(new Set());
    setReloadRequested(req);
  }), []);
  useEffect(() => {
    if (!reloadRequested) return;
    // A devforge:// link is checked here, once Settings has loaded, and becomes a plain request.
    if (reloadRequested.link) {
      if (settingsLoading) return;
      const parsed = parseHealthCheckLink(reloadRequested.link, allAppKeys);
      if (!parsed.ok) {
        toast.error(`Link not opened: ${parsed.error}`);
        setReloadRequested(null);
        return;
      }
      const { apps, fromMs, toMs, granularity: gran, hiddenBlocks: hide } = parsed.link;
      setSelectedApps(apps);
      setAutoReload(false);
      setHiddenBlocks(new Set(hide));
      setReloadRequested({ appKeys: apps, range: { startMs: fromMs, endMs: toMs }, granularity: gran });
      return;
    }
    // Waits a render after setSelectedApps, so runFetch closes over the new selection.
    if (fetchDisabled) return;
    // Keys no longer in settings are ignored, or the request would wait for them forever.
    if (reloadRequested.appKeys?.some(k => allAppKeys.includes(k) && !effectiveSelected.includes(k))) return;
    const { range, granularity: gran } = reloadRequested;
    setReloadRequested(null);
    const start = range ? toDatetimeLocal(new Date(range.startMs)) : toDatetimeLocal(todayMidnight());
    const end = range ? toDatetimeLocal(new Date(range.endMs)) : nowDt();
    setStartDt(start);
    setEndDt(end);
    if (gran) setGranularity(gran);
    runFetch(start, end, gran);
  }, [reloadRequested, fetchDisabled, runFetch, effectiveSelected, allAppKeys, settingsLoading]);

  // Refs so the timer reads the latest apps / start / credentials without being
  // restarted by them — only turning it on or changing the interval resets the clock.
  const fetchToNowRef = useRef(fetchToNow);
  fetchToNowRef.current = fetchToNow;
  const fetchDisabledRef = useRef(fetchDisabled);
  fetchDisabledRef.current = fetchDisabled;

  // One fetch as soon as it is switched on, then one per interval. A tick that lands
  // while a fetch is still running (or while fetching is otherwise blocked) is skipped
  // rather than queued, so a slow Azure call cannot stack reloads behind itself.
  useEffect(() => {
    if (!autoReload) return;
    const tick = () => { if (!fetchDisabledRef.current) fetchToNowRef.current(); };
    tick();
    const id = window.setInterval(tick, granularityMs(granularity));
    return () => window.clearInterval(id);
  }, [autoReload, granularity]);

  // Fetching would work apart from a fetch already in flight, which a new one supersedes.
  const canFetch = credStatus === 'ok' && effectiveSelected.length > 0 && !notConfigured;

  // Incident mode: the last 2 h at 1-minute buckets, Auto reload on, the after-the-fact
  // blocks hidden. Off puts back the range, interval, Auto reload and blocks it replaced.
  // Each switch fetches once itself; Auto reload's own first tick then finds that fetch in
  // flight and skips, so nothing is fetched twice.
  const toggleIncident = () => {
    if (incident) {
      const end = incident.autoReload ? nowDt() : incident.endDt;
      setIncident(null);
      setHiddenBlocks(incident.hiddenBlocks);
      setStartDt(incident.startDt);
      setEndDt(end);
      setGranularity(incident.granularity);
      setAutoReload(incident.autoReload);
      if (canFetch) runFetch(incident.startDt, end, incident.granularity);
      return;
    }
    setIncident({ startDt, endDt, granularity, autoReload, hiddenBlocks });
    const now = Date.now();
    const start = toDatetimeLocal(new Date(now - INCIDENT_SPAN_MS));
    const end = toDatetimeLocal(new Date(now));
    setHiddenBlocks(new Set([...hiddenBlocks, ...INCIDENT_HIDDEN_BLOCKS]));
    setStartDt(start);
    setEndDt(end);
    setGranularity('PT1M');
    setAutoReload(true);
    if (canFetch) runFetch(start, end, 'PT1M');
  };

  // The view on screen as a devforge:// link: what was fetched, not what the pickers hold.
  const copyLink = () => {
    if (!committedStart || !committedEnd) return;
    const url = buildHealthCheckLink({
      apps: committedView.apps, fromMs: Date.parse(committedStart), toMs: Date.parse(committedEnd),
      granularity: committedView.gran, hiddenBlocks: [...hiddenBlocks],
    });
    navigator.clipboard.writeText(url).then(
      () => toast.success('Link copied. It opens this view in devForge.'),
      () => toast.error('Could not copy the link'),
    );
  };

  // "Compare with": the same window a day or a week earlier, fetched only while it is on,
  // through the monitor's light 1-minute fetch (CPU, memory, FE/API 5xx), which never
  // touches the cards' own data.
  const compareSpanOk = !committedStart || !committedEnd || baselineWindow(Date.parse(committedStart), Date.parse(committedEnd), 'day') !== null;
  const appsKey = effectiveSelected.join(',');
  // Padded to 30-minute boundaries, so an Auto reload tick does not refetch the baseline.
  const baseWin = committedStart && committedEnd ? baselineWindow(Date.parse(committedStart), Date.parse(committedEnd), compareWith) : null;
  const baseFetch = baseWin ? baselineFetchWindow(baseWin) : null;
  const baseFetchStart = baseFetch?.startMs ?? 0;
  const baseFetchEnd = baseFetch?.endMs ?? 0;
  const baseOffset = baseWin?.offsetMs ?? 0;
  useEffect(() => {
    const api = window.electronAPI?.azureMetrics;
    if (!baseFetchEnd || compareWith === 'off' || !api || !appsKey) { setBaselines({}); return; }
    let live = true;
    const label = COMPARE_LABEL[compareWith];
    api.fetchMonitor({ appKeys: appsKey.split(','), config: settings.azure, customStart: new Date(baseFetchStart).toISOString(), customEnd: new Date(baseFetchEnd).toISOString() })
      .then(res => {
        if (!live) return;
        const out: Record<string, CardBaseline> = {};
        for (const [k, m] of Object.entries(res ?? {})) if (m?.cpu && !m.error) out[k] = { label, offsetMs: baseOffset, metrics: m };
        setBaselines(out);
      })
      .catch((err: unknown) => {
        if (!live) return;
        setBaselines({});
        toast.error(`Baseline fetch failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    return () => { live = false; };
  }, [compareWith, baseFetchStart, baseFetchEnd, baseOffset, appsKey, settings.azure]);

  return (
    <div className="flex flex-col gap-4">

      <PageHeader
        icon={Activity}
        title="App Health Check"
        subtitle="Pull Azure App Service metrics for selected apps and time range — CPU, memory, requests, and downtime detection."
      />

      {notConfigured && <NotConfiguredBanner />}

      <ControlBar
        notConfigured={notConfigured}
        effectiveSelected={effectiveSelected}
        allAppKeys={allAppKeys}
        appLabels={appLabels}
        onSelectedChange={setSelectedApps}
        startDt={startDt}
        setStartDt={setStartDt}
        endDt={endDt}
        setEndDt={setEndDt}
        granularity={granularity}
        setGranularity={setGranularity}
        autoReload={autoReload}
        setAutoReload={setAutoReload}
        loading={loading}
        fetchDisabled={fetchDisabled}
        onFetch={handleFetch}
        credStatus={credStatus}
        credError={credError}
      >
        <Hint label={incident
          ? 'Incident mode is on. Click to put back the range, interval, Auto reload and blocks you had before.'
          : 'Incident mode: last 2 hours at 1-minute buckets, Auto reload on, and Google Analytics, Users and Page Load hidden (after-the-fact blocks; GA lags 2–6 h)'}>
          <button onClick={toggleIncident} aria-pressed={!!incident} disabled={!canFetch && !incident}
            style={{ ...toggleStyle(!!incident), ...(!canFetch && !incident ? { opacity: 0.4, cursor: 'not-allowed' } : {}) }}>
            <Siren size={12} /> Incident mode
          </button>
        </Hint>

        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <span style={{ fontSize: 11, color: C.textMuted }}>Compare with:</span>
          {COMPARE_OPTIONS.map(o => (
            <Hint key={o.value} label={o.value === 'off'
              ? 'No baseline'
              : compareSpanOk
                ? `Draw the same window ${COMPARE_LABEL[o.value]} as a faint dashed line under CPU / memory and the Frontend / API 5xx`
                : 'Needs a range of 24 hours or less (the baseline is read at 1-minute buckets)'}>
              <button onClick={() => setCompareWith(o.value)} aria-pressed={compareWith === o.value} style={toggleStyle(compareWith === o.value)}>
                {o.label}
              </button>
            </Hint>
          ))}
        </div>

        {hiddenBlocks.size > 0 && !incident && (
          <Hint label="Blocks the opened link hides on every card. Click to show them again.">
            <button onClick={() => setHiddenBlocks(new Set())} style={toggleStyle(false)}>
              {hiddenBlocks.size} block{hiddenBlocks.size === 1 ? '' : 's'} hidden · Show all
            </button>
          </Hint>
        )}

        <Hint label={committedStart ? 'Copy a devforge:// link to this view (apps, range, interval, hidden blocks) to share' : 'Fetch first: the link is to the view on screen'}>
          <button onClick={copyLink} disabled={!committedStart}
            style={{ ...toggleStyle(false), ...(!committedStart ? { opacity: 0.4, cursor: 'not-allowed' } : {}) }}>
            <Link2 size={12} /> Copy link
          </button>
        </Hint>
      </ControlBar>

      {!metrics && !loading && !notConfigured && (
        <div style={{ textAlign: 'center', padding: '60px 0', color: C.textSub, fontSize: 14 }}>
          Select apps and time range, then click ↻ to fetch metrics.
        </div>
      )}

      {(metrics || loading) && (
        <div style={{ display: 'grid', gridTemplateColumns: '1fr', gap: 16 }}>
          {effectiveSelected.map(key => {
            const m = metrics?.[key];
            const appDef = settings.azure.apps.find(a => a.name === key);
            const props = cardProps[key];
            if ((!m && !loading) || !props) return null;
            return (
              // Two layers, because they solve different halves of the same problem.
              // LazyMount keeps an off-screen card out of the React tree entirely, so its
              // recharts SVG and per-chart ResizeObservers are never built. content-
              // visibility then lets the browser skip layout and paint for a card that HAS
              // been mounted but has scrolled back off; `auto` on contain-intrinsic-size
              // makes it remember the real height, so the scrollbar does not jump.
              <LazyMount key={key} minHeight={700}>
              <div style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 700px' }}>
                <AzureAppCard
                  appKey={key}
                  azureSettings={settings.azure}
                  metrics={m ?? props.metrics}
                  loading={loading}
                  detailsLoading={detailsLoading[key] ?? false}
                  detailsLoaded={detailsLoaded[key] ?? false}
                  onRequestDetails={props.onRequestDetails}
                  snatLoading={snatLoading[key] ?? false}
                  onRequestSnat={props.onRequestSnat}
                  restartsLoading={restartsLoading[key] ?? false}
                  restarts={restarts[key]?.fe ?? null}
                  apiRestarts={restarts[key]?.api ?? null}
                  crashesLoading={crashesLoading[key] ?? false}
                  crashes={crashes[key]?.fe ?? null}
                  apiCrashes={crashes[key]?.api ?? null}
                  releasesLoading={releasesLoading[key] ?? false}
                  releases={releases[key]?.fe ?? null}
                  apiReleases={releases[key]?.api ?? null}
                  endpointDeps={cardEndpointDeps[key] ?? EMPTY_DEPS}
                  onRequestEndpointDeps={props.onRequestEndpointDeps}
                  onRequestRestarts={props.onRequestRestarts}
                  onRequestCrashes={props.onRequestCrashes}
                  uptimeRobotApiKey={settings.apiKeys.uptimeRobotApiKey}
                  uptimeRobotMonitorIds={appDef?.uptimeRobotMonitorIds}
                  rangeStart={committedStart ?? undefined}
                  rangeEnd={committedEnd ?? undefined}
                  hiddenBlocks={hiddenBlocks}
                  timings={timings[key]}
                  baseline={baselines[key]}
                />
              </div>
              </LazyMount>
            );
          })}
        </div>
      )}

      <StatusLegend />

      <style>{`
        @keyframes spin {
          from { transform: rotate(0deg); }
          to   { transform: rotate(360deg); }
        }
        @keyframes sparkle-glow {
          0%, 100% { filter: drop-shadow(0 0 3px hsl(var(--warning))); opacity: 0.7; }
          50%       { filter: drop-shadow(0 0 8px hsl(var(--warning))) drop-shadow(0 0 14px hsl(var(--warning) / 0.53)); opacity: 1; }
        }
        input[type="datetime-local"]::-webkit-calendar-picker-indicator {
          filter: invert(0.6);
          cursor: pointer;
        }
      `}</style>
    </div>
  );
}
