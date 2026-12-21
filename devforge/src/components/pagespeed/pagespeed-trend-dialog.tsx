import { useMemo, useState } from 'react';
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { INSTANCE_PALETTE, UI } from '@/lib/chart-colors';
import { buildTrend, type PageSpeedHistorySnapshot, type TrendMetric } from '@/lib/pagespeed-history';
import { formatMs } from '@shared/utils/formatingHelper';
import type { PageSpeedStrategy } from '@shared/types/pageSpeedInsight.types';

const METRICS: { key: TrendMetric; label: string }[] = [
    { key: 'performanceScore', label: 'Performance score' },
    { key: 'speedIndex', label: 'Speed Index (SI)' },
    { key: 'largestContentfulPaint', label: 'Largest Contentful Paint (LCP)' },
    { key: 'cumulativeLayoutShift', label: 'Cumulative Layout Shift (CLS)' },
    { key: 'totalBlockingTime', label: 'Total Blocking Time (TBT)' },
    { key: 'firstContentfulPaint', label: 'First Contentful Paint (FCP)' },
];

const formatValue = (metric: TrendMetric, v: number): string =>
    metric === 'performanceScore' ? String(Math.round(v))
        : metric === 'cumulativeLayoutShift' ? v.toFixed(3)
            : formatMs(v);

const tooltipProps = {
    contentStyle: { background: UI.surface, border: `1px solid ${UI.border}`, borderRadius: 6, fontSize: 12 },
    labelStyle: { color: UI.textMuted },
};

interface PageSpeedTrendDialogProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    entries: PageSpeedHistorySnapshot[];
}

/** One metric for one URL + strategy across the saved History snapshots, oldest to newest. */
export function PageSpeedTrendDialog({ open, onOpenChange, entries }: PageSpeedTrendDialogProps) {
    // Newest snapshot first, so the default URL is the one audited most recently.
    const urls = useMemo(() => [...new Set(entries.flatMap(e => e.config.urls))], [entries]);
    const [pickedUrl, setUrl] = useState('');
    const [strategy, setStrategy] = useState<PageSpeedStrategy>('mobile');
    const [metric, setMetric] = useState<TrendMetric>('largestContentfulPaint');
    const url = urls.includes(pickedUrl) ? pickedUrl : (urls[0] ?? '');

    const rows = useMemo(() => buildTrend(entries, url, strategy, metric).map(p => ({
        x: new Date(p.savedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
            + (p.side ? ` · ${p.side}` : ''),
        value: p.value,
    })), [entries, url, strategy, metric]);

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="max-w-3xl">
                <DialogHeader>
                    <DialogTitle>Trend</DialogTitle>
                    <DialogDescription>
                        One metric across your saved History, oldest to newest. Comparison snapshots add a Before and an After point.
                        {' '}{metric === 'performanceScore' ? 'Higher is better.' : 'Lower is better.'}
                    </DialogDescription>
                </DialogHeader>
                <div className="flex flex-wrap gap-2">
                    <Select value={url} onValueChange={setUrl}>
                        <SelectTrigger className="h-8 min-w-0 flex-1" aria-label="URL"><SelectValue placeholder="Pick a URL" /></SelectTrigger>
                        <SelectContent>{urls.map(u => <SelectItem key={u} value={u}>{u}</SelectItem>)}</SelectContent>
                    </Select>
                    <Select value={strategy} onValueChange={v => setStrategy(v as PageSpeedStrategy)}>
                        <SelectTrigger className="h-8 w-[120px]" aria-label="Strategy"><SelectValue /></SelectTrigger>
                        <SelectContent>
                            <SelectItem value="mobile">Mobile</SelectItem>
                            <SelectItem value="desktop">Desktop</SelectItem>
                        </SelectContent>
                    </Select>
                    <Select value={metric} onValueChange={v => setMetric(v as TrendMetric)}>
                        <SelectTrigger className="h-8 w-[260px]" aria-label="Metric"><SelectValue /></SelectTrigger>
                        <SelectContent>{METRICS.map(m => <SelectItem key={m.key} value={m.key}>{m.label}</SelectItem>)}</SelectContent>
                    </Select>
                </div>
                {rows.length < 2 ? (
                    <p className="py-10 text-center text-sm text-muted-foreground">
                        {rows.length === 0 ? 'No saved result has this metric for this URL and strategy.' : 'Only one saved result has this metric. Save another run to see a trend.'}
                    </p>
                ) : (
                    <ResponsiveContainer width="100%" height={300} debounce={100}>
                        <LineChart data={rows} margin={{ top: 8, right: 16, bottom: 0, left: 0 }}>
                            <CartesianGrid stroke={UI.border} strokeDasharray="3 3" vertical={false} />
                            <XAxis dataKey="x" tick={{ fill: UI.textMuted, fontSize: 10 }} minTickGap={24} />
                            <YAxis tick={{ fill: UI.textMuted, fontSize: 10 }} width={56} tickFormatter={(v: number) => formatValue(metric, v)}
                                domain={metric === 'performanceScore' ? [0, 100] : [0, 'auto']} />
                            <Tooltip {...tooltipProps} formatter={(v: unknown) => [typeof v === 'number' ? formatValue(metric, v) : String(v), METRICS.find(m => m.key === metric)!.label]} />
                            <Line type="linear" dataKey="value" stroke={INSTANCE_PALETTE[0]!} strokeWidth={2} dot={{ r: 3 }} isAnimationActive={false} />
                        </LineChart>
                    </ResponsiveContainer>
                )}
            </DialogContent>
        </Dialog>
    );
}
