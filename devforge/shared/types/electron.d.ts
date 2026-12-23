import type { IAzureAPI } from './azureCapture.types';
import type { IAzureMetricsAPI } from './azureMetrics.types';
import type { ITelemetryAPI } from './telemetry.types';
import type { IAppInvestigationAPI } from './app-investigation.types';
import type { IServiceKpiAPI } from './serviceKpi.types';
import type { IAzureConfigAPI } from './azureConfig.types';
import type { ICertsAPI } from './certs.types';
import type { GaReport, IGoogleAnalyticsAPI } from './googleAnalytics.types';

export type ReportKind = 'rca' | 'investigation';

/**
 * Shared shape for the three incident-report entry points (generate / fetchData /
 * rca) — all built by one `buildIncidentPayload` in azureAppCard, so they take the
 * same options. Optional fields degrade the report to an explicit "not configured"
 * section rather than failing.
 */
/** Where a background-monitor click lands. */
export type MonitorOpenTarget = 'health-check' | 'telemetry' | 'pagespeed';

export interface IncidentPayload {
    startMs: number;
    endMs: number;
    subscriptionId: string;
    resourceGroup?: string | undefined;
    appName: string;
    appType?: string | undefined;
    appInsightsAppId?: string | undefined;
    apiName?: string | undefined;
    apiInsightsAppId?: string | undefined;
    apiType?: string | undefined;
    /** Server-side database metrics (Category 15). */
    dbName?: string | undefined;
    dbServerName?: string | undefined;
    /** Edge / network-path diagnostics (Category 13). */
    logAnalyticsWorkspaceId?: string | undefined;
    appGatewayResourceId?: string | undefined;
    frontDoorResourceId?: string | undefined;
    loadBalancerResourceId?: string | undefined;
    uptimeRobotIncidents?: unknown[] | undefined;
    /** Google Analytics real-user report for the window; undefined when not configured or not loaded. */
    gaReport?: GaReport | undefined;
    /** App Investigation: the anomaly episodes its charts show, used instead of the report's own. */
    episodes?: unknown[] | undefined;
}

// A label ("v3.14.1") resolved against the audited site's repository. When it does
// not resolve, `candidates` carries near-miss tags for the manual override.
export interface GitRefResolution {
    label: string;
    resolved: boolean;
    ref?: string;
    sha?: string;
    short?: string;
    describe?: string;
    date?: string;
    reason?: string;
    candidates?: string[];
}

export interface AttributionWarning {
    code: string;
    message: string;
}

export interface RepoValidation {
    success: boolean;
    code?: string;
    error?: string;
    root?: string;
    branch?: string | null;
    remote?: string | null;
    dirtyFiles?: number;
    before?: GitRefResolution;
    after?: GitRefResolution;
    warnings?: AttributionWarning[];
}

export interface AttributionProgress {
    phase: 'start' | 'init' | 'tool' | 'denied';
    tool?: string;
    detail?: string;
}

export interface AttributionResult {
    success: boolean;
    code?: string;
    error?: string;
    analysis?: string;
    before?: GitRefResolution;
    after?: GitRefResolution;
    meta?: {
        costUsd?: number;
        tokens?: {
            input: number;
            output: number;
            cacheRead: number;
            cacheCreation: number;
            total: number;
        };
        numTurns?: number;
        durationMs?: number;
        repoRoot?: string;
        before?: GitRefResolution;
        after?: GitRefResolution;
        commitCount?: number;
        filesChanged?: number;
        deniedTools?: string[];
        warnings?: AttributionWarning[];
    };
}

export interface ConfluenceCreds {
    baseUrl: string;
    email: string;
    apiToken: string;
}

export interface IElectronAPI {
    /** App settings in <userData>/devforge.db; secret sections DPAPI-encrypted (electron/ipc/settings-store.cjs). */
    settings: {
        /** `settings` is null while the DB is empty; `lost` names sections that could not be decrypted;
         *  `migrated` is true once the old localStorage copy must never be imported again. */
        load(): Promise<
            | { success: true; settings: Record<string, unknown> | null; lost: string[]; migrated: boolean }
            | { success: false; error: string }
        >;
        save(settings: object): Promise<{ success: boolean; error?: string }>;
        /** One-time import of the localStorage settings, verified before it is marked done. */
        migrate(settings: object): Promise<{ success: boolean; already?: boolean; error?: string }>;
    };

    // Azure Chart Capture  (existing — Puppeteer)
    azure: IAzureAPI;

    // Azure Monitor Metrics  (new)
    azureMetrics: IAzureMetricsAPI;

    // devforge:// links (see electron/ipc/deep-link.cjs). `take` returns the link that
    // launched the app, once; `onOpen` gets the ones clicked while it runs.
    deepLink?: {
        take(): Promise<string | null>;
        onOpen(cb: (url: string) => void): () => void;
    };

    // Service Scorecard — one date range's averages, 5xx counts and cost per configured app
    serviceKpi: IServiceKpiAPI;

    // Config Diff — app setting / connection string names across two sites or slots
    azureConfig: IAzureConfigAPI;

    // Cert & Domain Expiry — TLS certificate days left per app host
    certs: ICertsAPI;

    // Google Analytics 4 — real-user page views and page-load time (service account key from Settings → Google)
    googleAnalytics: IGoogleAnalyticsAPI;

    // Toolbox — load a text file from a URL (main process, so CORS doesn't block it)
    toolbox: {
        fetchText: (opts: { url: string }) => Promise<
            | { ok: true; text: string; contentType: string; finalUrl: string }
            | { ok: false; error: string }
        >;
    };

    // Ask Telemetry — Claude-written KQL against App Insights
    telemetry: ITelemetryAPI;

    // App Investigation — read-only incident investigation across Azure + source code
    appInvestigation: IAppInvestigationAPI;

    // PageSpeed AI Insights
    pagespeedInsight: {
        // Saved analyses (History). `recoveredTo`: an unreadable file was moved there and history started empty.
        historyRead: () => Promise<{ success: boolean; entries?: unknown[]; recoveredTo?: string; error?: string }>;
        historyWrite: (payload: { entries: unknown[] }) => Promise<{ success: boolean; error?: string }>;
        generate: (payload: {
            desktop?: { results1: unknown[]; results2: unknown[]; config: unknown; auditStart: Date | null; auditEnd: Date | null } | undefined;
            mobile?:  { results1: unknown[]; results2: unknown[]; config: unknown; auditStart: Date | null; auditEnd: Date | null } | undefined;
        }) => Promise<{ success: boolean; path?: string; error?: string }>;
        analyze: (payload: { url: string; summary: string }) => Promise<{ success: boolean; analysis?: string; error?: string }>;
        onAnalyzeChunk: (cb: (data: { url?: string; chunk: string }) => void) => () => void;

        // Full Assessment — read-only investigation of the audited site's repository.
        pickRepo: () => Promise<{ success: boolean; path?: string; canceled?: boolean; error?: string }>;
        validateRepo: (payload: { repoPath: string; beforeLabel?: string; afterLabel?: string }) => Promise<RepoValidation>;
        analyzeAttribution: (payload: {
            repoPath: string;
            summary: string;
            urls?: string[];
            beforeLabel?: string;
            afterLabel?: string;
            beforeRef?: string;
            afterRef?: string;
        }) => Promise<AttributionResult>;
        cancelAttribution: () => Promise<{ success: boolean; running: boolean }>;
        onAttributionChunk: (cb: (data: { chunk: string }) => void) => () => void;
        onAttributionProgress: (cb: (data: AttributionProgress) => void) => () => void;
    };

    // Native window buttons drawn over the app header (Windows titleBarOverlay)
    windowChrome: {
        /** Retint the min/max/close overlay to the resolved app theme. */
        setTitlebarTheme(theme: "dark" | "light"): Promise<void>;
    };

    // Auto-updater
    update: {
        onAvailable:  (cb: (data: { version: string }) => void) => () => void;
        onProgress:   (cb: (data: { percent: number; transferred: number; total: number }) => void) => () => void;
        onDownloaded: (cb: (data: { version: string }) => void) => () => void;
        onError:      (cb: (message: string) => void) => () => void;
        install: () => Promise<void>;
    };

    // Claude Code commands sync
    commands: {
        sync(opts: { subscriptionId: string; apps: { name: string; resourceGroup: string; type: string; appInsightsAppId?: string; apiName?: string; apiType?: string; apiInsightsAppId?: string }[] }): Promise<{ success: boolean; error?: string }>;
    };

    // Background health monitor — tray icon plus a hidden worker window (see
    // electron/ipc/background-monitor.cjs and src/monitor/monitorMain.ts)
    backgroundMonitor: {
        /** Create (true) or tear down (false) the tray and worker. Idempotent. */
        setEnabled(enabled: boolean): Promise<void>;
        /** Raise a desktop notification. Called by the worker. `open` is where a click
         *  lands; defaults to App Health Check, on `appKey` when the alert is about one app. */
        alert(opts: { title: string; body: string; open?: MonitorOpenTarget; appKey?: string }): Promise<void>;
        /** Tray menu → Check now. Returns an unsubscribe. */
        onCheckNow(cb: () => void): () => void;
        /** An alert or tray item was clicked: open its page. Main window only.
         *  Returns an unsubscribe. */
        onOpenPage(cb: (target: MonitorOpenTarget, appKey?: string) => void): () => void;
    };

    // ipapi.is — bot/crawler/datacenter reputation lookup (proxied through main)
    ipapi: {
        lookup(opts: { ip: string }): Promise<{
            success: boolean;
            error?: string;
            isBogon?: boolean;
            isMobile?: boolean;
            isSatellite?: boolean;
            isCrawler?: boolean;
            isDatacenter?: boolean;
            isProxy?: boolean;
            isVpn?: boolean;
            isTor?: boolean;
            isAbuser?: boolean;
            crawlerName?: string | null;
            companyName?: string | null;
        }>;
    };

    // Claude Code plan usage — session / weekly limit % from the CLI's own OAuth login
    // (electron/ipc/claude-usage.cjs). Read-only; never refreshes the token.
    claudeUsage: {
        fetch(): Promise<
            | {
                success: true;
                plan: string | null;
                limits: { id: string; label: string; percent: number; resetsAt: string | null }[];
                fetchedAt: string;
            }
            | { success: false; code: 'NOT_SIGNED_IN' | 'EXPIRED' | 'HTTP_ERROR' | 'BAD_RESPONSE' | 'NETWORK'; error: string }
        >;
    };

    // Confluence runbook fetch (Release Pilot)
    confluence: {
        fetchRunbook(opts: { baseUrl: string; email: string; apiToken: string; pageUrl: string }): Promise<{
            ok: boolean;
            error?: string;
            pageId?: string;
            url?: string;
            title?: string;
            version?: number;
            author?: string;
            when?: string;
            spaceKey?: string;
            connected?: boolean;
            html?: string;
            attachments?: { filename: string; mediaType: string; isImage: boolean; dataUri: string; id?: string; fileId?: string; srcUrl?: string }[];
            attDebug?: { connected: boolean; listStatus: number; listed: number; downloaded: number; firstErr?: string };
        }>;
        fetchImages(opts: { urls: string[] }): Promise<{
            results: { url: string; ok: boolean; status: number; mediaType?: string; isImage?: boolean; dataUri?: string; error?: string; textHead?: string }[];
        }>;
        login(opts: { baseUrl: string }): Promise<{ ok: boolean; error?: string }>;
        authStatus(opts: { baseUrl: string }): Promise<{ connected: boolean }>;
        /** Validates the stored API token against /wiki/rest/api/user/current. */
        tokenStatus(opts: { baseUrl: string; email: string; apiToken: string }): Promise<{
            state: 'no-base' | 'missing' | 'valid' | 'expired' | 'forbidden' | 'error';
            status?: number;
            detail?: string;
            displayName?: string;
            accountEmail?: string;
            checkedAt?: number;
        }>;
        logout(): Promise<{ ok: boolean; error?: string }>;
        saveSummary(opts: { html: string; title?: string | undefined }): Promise<{ ok: boolean; path?: string; error?: string }>;
        // Runbook Editor — storage-format read / save / create, and people search for PICs.
        getPage(opts: ConfluenceCreds & { pageUrl: string }): Promise<{
            ok: boolean;
            error?: string;
            status?: number;
            pageId?: string;
            title?: string;
            version?: number;
            by?: string;
            when?: string;
            spaceKey?: string;
            parentId?: string;
            storage?: string;
            url?: string;
        }>;
        /** Saves as version baseVersion + 1; `conflict` when someone saved in between (never overwritten). */
        updatePage(opts: ConfluenceCreds & { pageId: string; title: string; storage: string; baseVersion: number }): Promise<{
            ok: boolean;
            version?: number;
            error?: string;
            status?: number;
            conflict?: boolean;
            latestVersion?: number;
            by?: string;
            when?: string;
        }>;
        createPage(opts: ConfluenceCreds & { spaceKey: string; parentId?: string; title: string; storage: string }): Promise<{
            ok: boolean;
            pageId?: string;
            version?: number;
            url?: string;
            error?: string;
            status?: number;
            duplicateTitle?: boolean;
        }>;
        searchUsers(opts: ConfluenceCreds & { query: string }): Promise<{
            ok: boolean;
            users?: { accountId: string; displayName: string }[];
            error?: string;
        }>;
        lookupUsers(opts: ConfluenceCreds & { accountIds: string[] }): Promise<{
            ok: boolean;
            users?: { accountId: string; displayName: string }[];
            error?: string;
        }>;
        uploadAttachment(opts: ConfluenceCreds & { pageId: string; filename: string; mediaType: string; bytes: Uint8Array }): Promise<{ ok: boolean; error?: string; status?: number }>;
        fetchAttachment(opts: ConfluenceCreds & { pageId: string; filename: string }): Promise<{ ok: boolean; dataUri?: string; error?: string; status?: number }>;
    };

    // Incident Report
    incidentReport: {
        generate: (opts: IncidentPayload) => Promise<{ success: boolean; path?: string; error?: string }>;
        fetchData: (opts: IncidentPayload) => Promise<unknown>;
        /**
         * `investigationNotes` is the engineer's own findings (code, deploy, infra)
         * typed into the RCA dialog — passed to the model as corroborating context.
         * `format` picks the report layout: 'engineering' (the dialog's eight-section
         * report, the default) or 'business' (the card section's seven-section
         * incident report with an incident-number header).
         */
        rca: (opts: IncidentPayload & {
            investigationNotes?: string;
            format?: 'engineering' | 'business';
            /**
             * Facts the card already measured or has configured — the outage window
             * (UptimeRobot downtime), the platform's URLs, the report title. Business
             * format only; the model reproduces them instead of deriving its own.
             */
            incidentName?: string;
            incidentPeriod?: string;
            servicesAffected?: string;
            reportTitle?: string;
            /** Telemetry report already collected for this window (App Investigation) — skips the Azure pull. */
            reportMarkdown?: string;
            /** Echoed on rca-chunk / rca-progress so two runs for the same app keep their streams apart. */
            runId?: string;
        }) => Promise<{ success: boolean; rca?: string; error?: string }>;
        aiRemarks: (opts: {
            summary: unknown;
        }) => Promise<{ success: boolean; status?: 'healthy' | 'warning' | 'critical'; remarks?: string; error?: string }>;
        saveRca: (opts: {
            appName: string;
            startMs: number;
            endMs: number;
            markdown: string;
            /** File-name prefix; 'investigation' keeps App Investigation reports apart from RCAs. */
            kind?: ReportKind;
            /** With `fileSuffix`, names an RCA "INC-202611-004 (MIMS-CPD)"; without it the name is window-based. */
            incidentNumber?: string | undefined;
            fileSuffix?: string | undefined;
        }) => Promise<{ success: boolean; path?: string; error?: string }>;
        exportRcaPdf: (opts: {
            appName: string;
            startMs: number;
            endMs: number;
            html: string;
            kind?: ReportKind;
            incidentNumber?: string | undefined;
            fileSuffix?: string | undefined;
        }) => Promise<{ success: boolean; path?: string; error?: string }>;
        /** Word export — the same document written as Word-flavoured HTML with a .doc name. */
        exportRcaDoc: (opts: {
            appName: string;
            startMs: number;
            endMs: number;
            html: string;
            kind?: ReportKind;
            incidentNumber?: string | undefined;
            fileSuffix?: string | undefined;
        }) => Promise<{ success: boolean; path?: string; error?: string }>;
        onRcaChunk: (cb: (data: { appKey: string; runId?: string; chunk: string }) => void) => () => void;
        /** `reset` is set when the model falls back mid-run: clear any streamed text. */
        onRcaProgress: (cb: (data: { appKey: string; runId?: string; stage: string; reset?: boolean }) => void) => () => void;
    };

    // Unused Assets — Claude review pass
    unusedAssets: {
        gitBranch: (opts: { folderPath: string }) => Promise<{ success: boolean; branch?: string | null; error?: string }>;
        review: (opts: {
            candidates: { id: string; kind: string; name: string; file: string; line: number }[];
            evidence: Record<string, { file: string; line: number; text: string }[]>;
        }) => Promise<{
            success: boolean;
            cancelled?: boolean;
            verdicts?: { id: string; verdict: 'confirmed-unused' | 'false-positive' | 'needs-review'; reason: string }[];
            error?: string;
        }>;
        cancelReview: () => Promise<{ success: boolean; error?: string }>;
        onReviewProgress: (cb: (data: { stage: string }) => void) => () => void;
    };
}

declare global {
    interface Window {
        electronAPI: IElectronAPI;
    }
}