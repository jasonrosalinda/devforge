/** One raw GA row at the data grain (1 minute, or 1 hour for windows over 3 days), zero-filled. loadSum is in ms. */
export interface GaPoint {
    atMs: number;
    views: number;
    loadSum: number;
    loadCount: number;
}

/** A display bucket. avgMs = Σ loadSum ÷ Σ loadCount; null when the bucket has no page-load samples. */
export interface GaBucket {
    atMs: number;
    views: number;
    samples: number;
    avgMs: number | null;
}

export interface GaPage {
    path: string;
    views: number;
    samples: number;
    avgMs: number | null;
}

export interface GaSummary {
    grainMinutes: number;
    /** Median bucket page load; buckets with < 10 samples are left out. */
    medianMs: number | null;
    peak: { atMs: number; avgMs: number; samples: number; ratio: number | null } | null;
    /** Buckets (≥ 10 samples) at or above the 4000 ms "poor" line. */
    poorCount: number;
    views: {
        total: number;
        median: number | null;
        peak: { atMs: number; views: number } | null;
        low: { atMs: number; views: number } | null;
    };
}

export interface GaReport {
    propertyId: string;
    hostName?: string | undefined;
    /** 'customEvent:<param>' when a page-load metric is set. */
    metric?: string | undefined;
    /** The property's IANA timezone; GA's dates and hours are in it. */
    timeZone: string;
    startMs: number;
    endMs: number;
    dataGrainMinutes: 1 | 60;
    hasLoad: boolean;
    /** Set when the metric had no unit in GA and the unit was inferred. */
    unitNote?: string | undefined;
    series: GaPoint[];
    buckets: GaBucket[];
    summary: GaSummary;
    totals: { views: number; samples: number; avgMs: number | null };
    /** Slowest pages (≥ 10 samples) over whole property-local days; busiest when there is no load metric. */
    pages: GaPage[];
    pagesDates: { start: string; end: string };
    /** GA withheld some low-count rows. */
    thresholded: boolean;
    /** Some pages were grouped into "(other)". */
    otherRow: boolean;
    /** Data from here on may still be incomplete (GA processes intraday data hours behind). */
    lagFromMs: number | null;
}

export interface GaReportRequest {
    serviceAccountJson: string;
    propertyId: string;
    hostName?: string | undefined;
    pageLoadMetric?: string | undefined;
    startMs: number;
    endMs: number;
    /** Display bucket size; omitted = auto (≤ 150 buckets). */
    bucketMinutes?: number | undefined;
}

export interface GaCustomMetric {
    apiName: string;
    displayName: string;
    /** TYPE_SECONDS, TYPE_MILLISECONDS, TYPE_STANDARD … */
    type: string;
}

export type GaTestResult =
    | {
        ok: true; clientEmail: string; timeZone: string; viewsYesterday: number; customMetrics: GaCustomMetric[];
        /** The property's Data API tokens left, shared with every dashboard on it. */
        quota: { dayRemaining: number | null; hourRemaining: number | null } | null;
    }
    | { ok: false; error: string };

export type GaReportResult = { ok: true; report: GaReport } | { ok: false; error: string };

export interface IGoogleAnalyticsAPI {
    test(opts: { serviceAccountJson: string; propertyId: string }): Promise<GaTestResult>;
    report(opts: GaReportRequest): Promise<GaReportResult>;
}
