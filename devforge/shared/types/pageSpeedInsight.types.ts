export interface PageSpeedMetrics {
    displayValue: string;
    numericValue: number;
    numericUnit: string;
}

export interface PageSpeedErrorResponse {
    code: number;
    message: string | string[];
}

export interface AuditDetailsHeading {
    key: string;
    valueType?: string;
    label?: string;
}

export interface AuditDetails {
    type: string;
    headings?: AuditDetailsHeading[];
    // Lighthouse mostly returns an array here, but some detail types (e.g. `checklist`)
    // return an object map instead — so every reader must narrow before iterating.
    items?: Record<string, unknown>[] | Record<string, unknown>;
    overallSavingsMs?: number;
    // Set when `items` was capped at parse time; `itemCount` is the pre-cap length,
    // so a before/after diff can still say "40 of 214 requests shown".
    itemsTruncated?: boolean;
    itemCount?: number;
}

// A Lighthouse audit that PASSED (score >= 0.9) on this run, recorded WITHOUT `details`
// so a before/after diff can report "this was fixed" instead of the audit silently
// vanishing from `opportunities`. ~90 bytes each.
export interface PageSpeedPassedAudit {
    auditKey: string;
    title: string;
    score: number;
    displayValue?: string | undefined;
    metricSavings?: Record<string, number> | undefined;
}

export interface PageSpeedOpportunity {
    type: 'opportunity' | 'diagnostic';
    auditKey?: string;
    title: string;
    description?: string | undefined;
    displayValue?: string | undefined;
    score: number | null;
    scoreDisplayMode?: string | undefined;
    details?: AuditDetails;
    metricSavings?: Record<string, number>;
}

export interface PageSpeedInsightResult {
    url: string;
    speedIndex: PageSpeedMetrics;
    largestContentfulPaint: PageSpeedMetrics;
    cumulativeLayoutShift: PageSpeedMetrics;
    totalBlockingTime: PageSpeedMetrics;
    firstContentfulPaint: PageSpeedMetrics;
    runWarnings?: string | string[];
    errorResponse?: PageSpeedErrorResponse;
    runHistory?: PageSpeedInsightResult[];
    opportunities?: PageSpeedOpportunity[] | undefined;
    passedAudits?: PageSpeedPassedAudit[] | undefined;
    interactive?: PageSpeedMetrics | undefined;
    performanceScore?: number | undefined;
    lighthouseVersion?: string | undefined;
    fetchTime?: string | undefined;
    testEnvironment?: PageSpeedTestEnvironment | undefined;
    /** CrUX real-user data PSI returned with the run. `null` = PSI had none for this URL or
     *  its origin (too little traffic); `undefined` = result saved before field data was read. */
    fieldData?: PageSpeedFieldData | null | undefined;
}

export type CruxCategory = 'FAST' | 'AVERAGE' | 'SLOW';
export type CruxMetricKey = 'LCP' | 'INP' | 'CLS' | 'FCP' | 'TTFB';

/** One CrUX metric: the 75th percentile over the last 28 days, and its good / poor shares (0–1). */
export interface PageSpeedFieldMetric {
    /** ms, except CLS, which is the unitless score (CrUX's ×100 integer already divided). */
    p75: number;
    category: CruxCategory;
    good: number;
    poor: number;
}

export interface PageSpeedFieldData {
    /** 'url' = this page's own data; 'origin' = the whole site's, used when the page has too little traffic. */
    scope: 'url' | 'origin';
    overall?: CruxCategory | undefined;
    metrics: Partial<Record<CruxMetricKey, PageSpeedFieldMetric>>;
}

/** CrUX block of the PSI v5 response (`loadingExperience` / `originLoadingExperience`). */
export interface PageSpeedLoadingExperience {
    metrics?: Record<string, {
        percentile?: number;
        category?: string;
        distributions?: { min?: number; max?: number; proportion?: number }[];
    }>;
    overall_category?: string;
    origin_fallback?: boolean;
}

/** Throttling and emulation Lighthouse actually applied on the PSI host for one run. */
export interface PageSpeedTestEnvironment {
    rttMs?: number | undefined;
    throughputKbps?: number | undefined;
    /** Scaled by PSI to the host's benchmark, so it varies between runs. */
    cpuSlowdownMultiplier?: number | undefined;
    /** "Unthrottled CPU/Memory Power" in the PSI report. */
    benchmarkIndex?: number | undefined;
    screenWidth?: number | undefined;
    screenHeight?: number | undefined;
    deviceScaleFactor?: number | undefined;
}

export type PageSpeedStrategy = "mobile" | "desktop";

export interface PageSpeedConfiguration {
    apiKey: string;
    strategy: PageSpeedStrategy;
    runs: number;
    aggregation: "average" | "median";
    /** Audit each URL once first and discard it, so a cold CDN/server cache can't skew run #1. */
    warmUpRun: boolean;
    urls: string[];
    comparisonMode: boolean;
    /** Which side of a comparison the table draws. One enum rather than two booleans:
     *  hiding BOTH runs leaves nothing to read, so it must not be representable. */
    comparisonColumns: "both" | "before" | "after";
    beforeLabel: string;
    afterLabel: string;
    improvementThreshold: number;
    showImprovement: boolean;
    showSI: boolean;
    showLCP: boolean;
    showCLS: boolean;
    showTBT: boolean;
    showFCP: boolean;
    showWarnings: boolean;
}

export interface UsePageSpeedInsightHooks {
    audit: (url: string, signal?: AbortSignal, runs?: number, warmUp?: boolean) => Promise<PageSpeedInsightResult>;
}

export interface PageSpeedApiResponse {
    loadingExperience?: PageSpeedLoadingExperience;
    originLoadingExperience?: PageSpeedLoadingExperience;
    lighthouseResult?: {
        audits?: Record<string, {
            displayValue?: string;
            numericValue?: number;
            numericUnit?: string;
            score?: number | null;
            title?: string;
            description?: string;
            scoreDisplayMode?: string;
            details?: AuditDetails;
            metricSavings?: Record<string, number>;
        }>;
        runWarnings?: string;
        timing?: {
            total: number;
        };
        lighthouseVersion?: string;
        fetchTime?: string;
        categories?: {
            performance?: { score?: number };
        };
        // The v5 API currently trims configSettings to form factor/locale; throttling and
        // screenEmulation are read in case it returns them, with presets filling the gap.
        configSettings?: {
            throttling?: { rttMs?: number; throughputKbps?: number; cpuSlowdownMultiplier?: number };
            screenEmulation?: { width?: number; height?: number; deviceScaleFactor?: number };
        };
        environment?: {
            benchmarkIndex?: number;
        };
    };
}

export interface PageSpeedAuditDisplay {
    SI: boolean;
    LCP: boolean;
    CLS: boolean;
    TBT: boolean;
    FCP: boolean;
    singleResult: boolean;
    before: boolean;
    after: boolean;
    improvement: boolean;
}

export type PageSpeedInsightResultMessage = {
    isError: boolean;
    message: string;
};
