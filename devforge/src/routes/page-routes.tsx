import type { Page, PageGroup } from "@/types/pages.types";
import { Activity, BookOpen, ClipboardList, Gauge, GitCompareArrows, ShieldCheck, Languages, LayoutDashboard, Rocket, ScanSearch, SearchCode, Telescope } from "lucide-react";

import HomePage from "@/pages/homePage";
import LocalizationPage from "@/pages/localizationPage";
import PageSpeedResultPage from "@/pages/pagespeedResultPage";
import UnusedAssetsPage from "@/pages/unusedAssetsPage";
import AppHealthCheckPage from "@/pages/appHealthCheckPage";
import TelemetryPage from "@/pages/telemetryPage";
import AppInvestigationPage from "@/pages/appInvestigationPage";
import ServiceKpiPage from "@/pages/serviceKpiPage";
import ConfigDiffPage from "@/pages/configDiffPage";
import CertExpiryPage from "@/pages/certExpiryPage";
import ReleasePilotPage from "@/pages/releasePilotPage";
import ReleaseRunbookPage from "@/pages/releaseRunbookPage";
import { createToolboxToolPage } from "@/pages/toolboxToolPage";
import { TOOLBOX_TOOLS } from "@/components/toolbox/toolbox-registry";

export const HOME_PAGE = "Home";
export const HEALTH_CHECK_PAGE = "App Health Check";
export const TELEMETRY_PAGE = "Ask Telemetry";
export const PAGESPEED_PAGE = "PageSpeed";
export const APP_INVESTIGATION_PAGE = "App Investigation";

/** Sidebar section order. */
export const PAGE_GROUPS: PageGroup[] = ["Monitoring", "Web quality", "Release", "Utilities"];

export const pages: Page[] = [
    {
        title: HOME_PAGE,
        url: "#",
        icon: LayoutDashboard,
        component: HomePage
    },
    {
        title: HEALTH_CHECK_PAGE,
        url: "#",
        icon: Activity,
        component: AppHealthCheckPage,
        description: "Azure App Service CPU, memory, requests and downtime",
        group: "Monitoring"
    },
    {
        title: TELEMETRY_PAGE,
        url: "#",
        icon: Telescope,
        component: TelemetryPage,
        description: "Ask about App Insights in plain English; Claude writes the KQL, devForge charts the answer",
        group: "Monitoring",
        keywords: ["kql", "app insights", "application insights", "query", "logs", "ai", "claude"]
    },
    {
        title: APP_INVESTIGATION_PAGE,
        url: "#",
        icon: SearchCode,
        component: AppInvestigationPage,
        description: "Describe an incident; Claude reads the app's Azure telemetry and source code (read-only) and reports the root cause, with an RCA",
        group: "Monitoring",
        keywords: ["incident", "rca", "root cause", "investigate", "source", "code", "claude", "azure", "outage"]
    },
    {
        title: "Service Scorecard",
        url: "#",
        icon: ClipboardList,
        component: ServiceKpiPage,
        description: "CPU, memory, DB, 5xx, uptime, page load and cloud cost per app over a date range, ready to copy into the Service KPI report",
        group: "Monitoring",
        keywords: ["scorecard", "kpi", "monthly", "report", "cpu", "memory", "cost", "uptime", "5xx", "excel"]
    },
    {
        title: "Config Diff",
        url: "#",
        icon: GitCompareArrows,
        component: ConfigDiffPage,
        description: "Compare app setting and connection string names between two App Service sites or slots before a swap",
        group: "Monitoring",
        keywords: ["slot", "swap", "app settings", "config", "configuration", "drift", "connection string", "staging", "uat"]
    },
    {
        title: "Cert & Domain Expiry",
        url: "#",
        icon: ShieldCheck,
        component: CertExpiryPage,
        description: "Days left on the TLS certificate of every host your apps answer on",
        group: "Monitoring",
        keywords: ["certificate", "cert", "ssl", "tls", "https", "expiry", "expire", "domain", "renewal"]
    },
    {
        title: PAGESPEED_PAGE,
        url: "#",
        icon: Gauge,
        component: PageSpeedResultPage,
        description: "PageSpeed Insights API audits across desktop and mobile, with branch comparison",
        group: "Web quality"
    },
    {
        title: "Unused Assets",
        url: "#",
        icon: ScanSearch,
        component: UnusedAssetsPage,
        description: "Scan a project for unused CSS classes/ids and JS functions",
        group: "Web quality"
    },
    {
        title: "Release Pilot",
        url: "#",
        icon: Rocket,
        component: ReleasePilotPage,
        description: "Load a Confluence deployment runbook with its screenshots",
        group: "Release"
    },
    {
        title: "Release Runbook",
        url: "#",
        icon: BookOpen,
        component: ReleaseRunbookPage,
        description: "Create, template and edit Confluence deployment runbooks; reschedule from one start time",
        group: "Release",
        keywords: ["confluence", "deployment", "template", "schedule", "reschedule"]
    },
    {
        title: "Translation",
        url: "#",
        icon: Languages,
        component: LocalizationPage,
        description: "Browse and edit localization keys across languages",
        group: "Utilities"
    },
    // Each Toolbox utility is its own page (own sidebar item and tab), listed under Utilities.
    ...TOOLBOX_TOOLS.map((tool): Page => ({
        title: tool.title,
        url: "#",
        icon: tool.icon,
        component: createToolboxToolPage(tool),
        description: tool.description,
        group: "Utilities",
        keywords: tool.keywords
    }))
]

export function findPage(pageTitle: string): Page | undefined {
    return pages.find((page) => page.title === pageTitle);
}

/** Title/keyword match used by the sidebar search. */
export function matchesPageSearch(page: Page, query: string): boolean {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return page.title.toLowerCase().includes(q)
        || (page.description?.toLowerCase().includes(q) ?? false)
        || (page.keywords?.some((keyword) => keyword.includes(q)) ?? false);
}

export function renderPage(pageTitle: string) {
    const page = findPage(pageTitle);
    if (!page) return null;

    const Component = page.component;
    return <Component />;
}
