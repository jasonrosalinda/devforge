export interface AzureAppEntry {
  type: 'appservice' | 'containerapp';
  resourceGroup: string;
  name: string;
  /**
   * Platform name — what the service is called to a reader, e.g. "MIMS CPD".
   * Optional so settings written by an older build still load; everything that
   * displays it falls back to `resourceGroup`.
   */
  platformName?: string;
  /** Public URLs for this platform, e.g. ["https://mims-cpd.com"]. */
  platformUrls?: string[];
  /** Ends this app's RCA file names: "INC-202611-004 (MIMS-CPD).pdf". Blank leaves the incident number alone. */
  incidentSuffix?: string;
  appInsightsAppId?: string;
  uptimeRobotMonitorIds?: string[];
  // API
  apiName?: string;
  apiType?: 'appservice' | 'containerapp';
  apiInsightsAppId?: string;
  // Database
  dbName?: string;
  dbServerName?: string;   // Azure SQL logical server name (without .database.windows.net)
  /**
   * Latency objective in milliseconds. A successful response slower than this is
   * a policy failure — the error category most monitoring misses, because the
   * request returned 200. Unset falls back to DEFAULT_SLO_MS; an API and a report
   * page rarely share a target, which is why this is per app.
   */
  sloMs?: number;
  // Network / Edge diagnostics (optional) — require diagnostic settings → Log Analytics
  logAnalyticsWorkspaceId?: string;   // workspace GUID (customerId) for api.loganalytics.io
  appGatewayResourceId?: string;      // /subscriptions/.../providers/Microsoft.Network/applicationGateways/<name>
  frontDoorResourceId?: string;       // AFD (Microsoft.Cdn/profiles) or classic frontDoors resource id
  loadBalancerResourceId?: string;    // /subscriptions/.../providers/Microsoft.Network/loadBalancers/<name>
  // Source code (App Investigation reads it, never writes)
  sourcePath?: string;      // local git repository of the app, or its https://github.com URL
  apiSourcePath?: string;   // same, for the API when separate
  // Google Analytics 4 (optional) — real-user page views and page-load time
  ga4ServiceAccountId?: string;  // GoogleServiceAccount.id from Settings → Google
  ga4FilterDimension?: string;   // GA API dimension that separates this app's rows, e.g. "customEvent:SITE_SECTION" or "hostName"
  ga4FilterValue?: string;       // this app's value of it, e.g. "MIMS_EDUCATION"
}

/** Used wherever an app has no explicit `sloMs`. One second is the common
 *  web-request objective and keeps the Errors signal meaningful out of the box. */
export const DEFAULT_SLO_MS = 1000;

export interface AzureSettings {
  subscriptionId: string;
  apps: AzureAppEntry[];
}

export interface ApiKeysSettings {
  pagespeedApiKey: string;
  uptimeRobotApiKey: string;
}

export interface AtlassianSettings {
  confluenceBaseUrl: string;   // e.g. https://mims.atlassian.net
  email: string;               // atlassian account email
  apiToken: string;            // Confluence Cloud API token
}

/** The tray-resident health check. Main owns the tray and the hidden worker
 *  window; this only says whether they should exist and which apps to watch. */
export interface BackgroundMonitorSettings {
  enabled: boolean;
  /** App keys to watch. Empty = every configured app, so a new app is covered by default. */
  apps: string[];
  /** Scheduled PageSpeed audits; alerts when LCP or TBT really regressed since the last one. */
  pagespeed?: PageSpeedMonitorSettings;
}

export interface PageSpeedMonitorSettings {
  enabled: boolean;
  urls: string[];
  strategies: ('mobile' | 'desktop')[];
  /** Runs per URL and strategy, median; 3+ so a regression can be told from noise. */
  runs: number;
  everyHours: number;
}

/** A pasted service-account JSON key. Apps pick one by `id`, so the key is stored once. */
export interface GoogleServiceAccount {
  id: string;
  label: string;
  json: string;
  /** GA4 property of every app using this account (GA Admin → Property details). */
  propertyId?: string;
  /** Page-load metric (customEvent:<param>); blank = page views only. */
  pageLoadMetric?: string;
}

export interface GoogleSettings {
  serviceAccounts: GoogleServiceAccount[];
}

export interface AppSettings {
  azure: AzureSettings;
  apiKeys: ApiKeysSettings;
  atlassian: AtlassianSettings;
  backgroundMonitor: BackgroundMonitorSettings;
  google: GoogleSettings;
}
