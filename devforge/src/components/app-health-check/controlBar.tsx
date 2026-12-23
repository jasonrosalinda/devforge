import { useMemo, useEffect } from 'react';
import { RefreshCw, Repeat } from 'lucide-react';
import { GRANULARITIES, fieldLabelStyle, inputStyle, nowDt, toggleStyle } from './styles';
import { Button } from '@/components/ui/button';
import { Hint } from '@/components/ui/hint';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

type Props = {
  notConfigured: boolean;
  effectiveSelected: string[];
  allAppKeys: string[];
  /** App key → platform name, for the picker. */
  appLabels?: Record<string, string>;
  onSelectedChange: (keys: string[]) => void;
  startDt: string;
  setStartDt: (v: string) => void;
  endDt: string;
  setEndDt: (v: string) => void;
  granularity: string;
  setGranularity: (v: string) => void;
  /** Re-fetch up to now once per interval; the end time is then driven, not picked. */
  autoReload: boolean;
  setAutoReload: (v: boolean) => void;
  loading: boolean;
  fetchDisabled: boolean;
  onFetch: () => void;
  credStatus: 'checking' | 'ok' | 'error';
  credError: string | null;
  /** Page-level controls (incident mode, compare with, copy link), after Auto reload. */
  children?: React.ReactNode;
};

export function ControlBar(props: Props) {
  const {
    notConfigured, effectiveSelected, allAppKeys, appLabels, onSelectedChange,
    startDt, setStartDt, endDt, setEndDt,
    granularity, setGranularity,
    autoReload, setAutoReload,
    loading, fetchDisabled, onFetch,
    credStatus, credError, children,
  } = props;

  const spanHours = useMemo(() => {
    if (!startDt || !endDt) return 0;
    return (new Date(endDt).getTime() - new Date(startDt).getTime()) / 3_600_000;
  }, [startDt, endDt]);

  // Auto-coarsen granularity if span grows past current option's max
  useEffect(() => {
    const currentGranOpt = GRANULARITIES.find(g => g.value === granularity);
    if (currentGranOpt && spanHours > currentGranOpt.maxSpanHours) {
      const coarser = GRANULARITIES.find(g => spanHours <= g.maxSpanHours);
      if (coarser) setGranularity(coarser.value);
    }
  }, [spanHours, granularity, setGranularity]);

  return (
    // Groups wrap as whole units; Refresh stays pinned right.
    <div style={{ display: 'flex', alignItems: 'center', gap: 16, rowGap: 10, flexWrap: 'wrap' }}>
      {!notConfigured && (
        // One app at a time. A tray alert, Home or a link can still open several; the
        // trigger then reads "N apps" until one is picked.
        <Select value={effectiveSelected.length === 1 ? effectiveSelected[0] ?? '' : ''} onValueChange={k => onSelectedChange([k])}>
          <Hint label="Choose which app service to chart">
            <SelectTrigger aria-label="App" className="h-8 min-w-[120px] w-auto gap-2 text-sm px-3">
              <SelectValue placeholder={`${effectiveSelected.length} apps`} />
            </SelectTrigger>
          </Hint>
          <SelectContent>
            {allAppKeys.map(k => <SelectItem key={k} value={k} className="text-sm">{appLabels?.[k] || k}</SelectItem>)}
          </SelectContent>
        </Select>
      )}

      <div style={group}>
        <span style={fieldLabelStyle}>From</span>
        <input
          type="datetime-local"
          aria-label="From"
          value={startDt}
          onChange={e => setStartDt(e.target.value)}
          style={inputStyle}
        />
        <span style={fieldLabelStyle}>to</span>
        <input
          type="datetime-local"
          aria-label="To"
          value={endDt}
          onChange={e => setEndDt(e.target.value)}
          disabled={autoReload}
          title={autoReload ? 'Auto reload is on — the end time follows the current time' : undefined}
          style={{ ...inputStyle, ...(autoReload ? { opacity: 0.5, cursor: 'not-allowed' } : {}) }}
        />
        <Hint label="Set the end time to now. Telemetry lags a few minutes, so the last bucket may be thin or empty.">
        <button
          onClick={() => setEndDt(nowDt())}
          disabled={autoReload}
          style={{ ...toggleStyle(false), ...(autoReload ? { cursor: 'not-allowed', opacity: 0.4 } : {}) }}
        >
          Now
        </button>
        </Hint>
      </div>

      <div style={group}>
          <span style={fieldLabelStyle}>Interval</span>
          <Select value={granularity} onValueChange={setGranularity}>
            <Hint label="Metric bucket size. Finer intervals are greyed out when the range is too long for them.">
              <SelectTrigger aria-label="Interval" className="h-8 w-[72px] text-xs px-2">
                <SelectValue />
              </SelectTrigger>
            </Hint>
            <SelectContent>
              {GRANULARITIES.map(g => {
                const disabled = spanHours > g.maxSpanHours;
                return (
                  <SelectItem key={g.value} value={g.value} disabled={disabled} className="text-xs">
                    {g.label}{disabled && <span className="text-muted-foreground"> · over {g.maxSpanHours}h</span>}
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>
      </div>

      <div style={group}>
        <Hint label={autoReload
          ? `Auto reload on — fetches up to now every ${GRANULARITIES.find(g => g.value === granularity)?.label ?? 'interval'}. Click to stop.`
          : 'Fetch up to now once per interval, with the end time following the current time'}>
        <button onClick={() => setAutoReload(!autoReload)} aria-pressed={autoReload} style={toggleStyle(autoReload)}>
          <Repeat size={12} /> Auto reload
        </button>
        </Hint>

        {children}
      </div>

      <Hint className="ml-auto" label={loading ? 'Fetching metrics from Azure Monitor…' : 'Fetch metrics for the selected apps and time range'}>
        <Button size="sm" onClick={onFetch} disabled={fetchDisabled}>
          <RefreshCw className={loading ? 'animate-spin' : undefined} /> {loading ? 'Fetching…' : 'Refresh'}
        </Button>
      </Hint>
    </div>
  );
}

const group: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 6 };
