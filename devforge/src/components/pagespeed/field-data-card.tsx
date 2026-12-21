import { Circle, Square, Triangle } from 'lucide-react';
import type { CruxCategory, CruxMetricKey, PageSpeedFieldData } from '@shared/types/pageSpeedInsight.types';
import { Hint } from '@/components/ui/hint';
import { asFieldData, formatFieldValue } from '@/lib/pageSpeedFieldData';

const ORDER: [CruxMetricKey, string][] = [
    ['LCP', 'Largest Contentful Paint: when the main content showed'],
    ['INP', 'Interaction to Next Paint: how fast the page reacted to clicks, taps and keys'],
    ['CLS', 'Cumulative Layout Shift: how much the layout jumped'],
    ['FCP', 'First Contentful Paint: when anything first showed'],
    ['TTFB', 'Time to First Byte: how fast the server answered'],
];

const LABEL: Record<CruxCategory, string> = { FAST: 'Good', AVERAGE: 'Needs improvement', SLOW: 'Poor' };

// Same shapes as the Lighthouse score icons elsewhere on the page, so colour is never the only signal.
function CategoryIcon({ category }: { category: CruxCategory }) {
    if (category === 'SLOW') return <Triangle className="h-3 w-3 fill-red-500 text-error shrink-0" aria-hidden />;
    if (category === 'AVERAGE') return <Square className="h-3 w-3 fill-orange-500 text-warning shrink-0" aria-hidden />;
    return <Circle className="h-3 w-3 fill-green-500 text-success shrink-0" aria-hidden />;
}

/**
 * Real-user (CrUX) p75 over the last 28 days, as PSI returned it with the audit. It is a
 * rolling window, so it does not move with a deploy for weeks: context, not a before/after.
 */
export function FieldDataCard({ fieldData: stored }: { fieldData: PageSpeedFieldData | null | undefined }) {
    const fieldData = asFieldData(stored); // may come from an imported or edited file
    if (fieldData === undefined) return null; // saved before field data was read, or malformed
    return (
        <div className="mb-3 rounded-md border border-border bg-background p-3">
            <Hint label="Chrome UX Report: the 75th percentile of what real Chrome visitors experienced over the last 28 days. A rolling window, so a deploy shows here only weeks later. INP can only be measured on real users, never in a Lighthouse run.">
                <p className="text-xs font-medium text-muted-foreground mb-1.5">
                    Real users (CrUX, last 28 days, p75)
                    {fieldData?.scope === 'origin' && ' · whole site: this page has too little traffic for its own data'}
                </p>
            </Hint>
            {!fieldData ? (
                <p className="text-xs text-muted-foreground">No real-user data: CrUX has too little traffic for this page and its site.</p>
            ) : (
                <div className="flex flex-wrap gap-x-5 gap-y-1.5">
                    {ORDER.map(([key, desc]) => {
                        const m = fieldData.metrics[key];
                        if (!m) return null;
                        const value = formatFieldValue(key, m.p75);
                        return (
                            <Hint key={key} label={`${desc}. p75 ${value} (${LABEL[m.category]}). ${Math.round(m.good * 100)}% of visits good, ${Math.round(m.poor * 100)}% poor.`}>
                                <span className="flex items-center gap-1.5 text-xs">
                                    <CategoryIcon category={m.category} />
                                    <span className="font-medium">{key}</span>
                                    <span className="tabular-nums">{value}</span>
                                    <span className="sr-only">{LABEL[m.category]}</span>
                                    {/* good / needs improvement / poor shares */}
                                    <span className="flex h-1.5 w-12 overflow-hidden rounded-full bg-orange-500/70" aria-hidden>
                                        <span className="bg-green-500" style={{ width: `${m.good * 100}%` }} />
                                        <span className="ml-auto bg-red-500" style={{ width: `${m.poor * 100}%` }} />
                                    </span>
                                </span>
                            </Hint>
                        );
                    })}
                </div>
            )}
        </div>
    );
}
