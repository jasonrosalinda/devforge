const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {

    // Settings in <userData>/devforge.db, secrets DPAPI-encrypted (electron/ipc/settings-store.cjs).
    settings: {
        load: () => ipcRenderer.invoke('settings:load'),
        save: (settings) => ipcRenderer.invoke('settings:save', settings),
        migrate: (settings) => ipcRenderer.invoke('settings:migrate', settings),
    },

    azureMetrics: {
        checkCredential: (opts) => ipcRenderer.invoke('azure-metrics:check-credential', opts),
        fetch: (opts) => ipcRenderer.invoke('azure-metrics:fetch', opts),
        fetchAppDetails: (opts) => ipcRenderer.invoke('azure-metrics:fetch-app-details', opts),
        fetchMonitor: (opts) => ipcRenderer.invoke('azure-metrics:fetch-monitor', opts),
        fetchDetectors: (opts) => ipcRenderer.invoke('azure-metrics:fetch-detectors', opts),
        fetchSnat: (opts) => ipcRenderer.invoke('azure-metrics:fetch-snat', opts),
        fetchRestarts: (opts) => ipcRenderer.invoke('azure-metrics:fetch-restarts', opts),
        fetchReleases: (opts) => ipcRenderer.invoke('azure-metrics:fetch-releases', opts),
        fetchDownstream: (opts) => ipcRenderer.invoke('azure-metrics:fetch-downstream', opts),
        fetchCrashes: (opts) => ipcRenderer.invoke('azure-metrics:fetch-crashes', opts),
        fetchEndpointDetail: (opts) => ipcRenderer.invoke('azure-metrics:fetch-endpoint-detail', opts),
        fetchFiveXxRequests: (opts) => ipcRenderer.invoke('azure-metrics:fetch-5xx-requests', opts),
        fetchStatusBreakdown: (opts) => ipcRenderer.invoke('azure-metrics:fetch-status-breakdown', opts),
        onPartial: (cb) => {
            const fn = (_e, data) => cb(data);
            ipcRenderer.on('azure-metrics:partial', fn);
            return () => ipcRenderer.removeListener('azure-metrics:partial', fn);
        },
        onTiming: (cb) => {
            const fn = (_e, data) => cb(data);
            ipcRenderer.on('azure-metrics:timing', fn);
            return () => ipcRenderer.removeListener('azure-metrics:timing', fn);
        },
    },

    // devforge:// links: the one that launched the app (taken once), then any later ones.
    deepLink: {
        take: () => ipcRenderer.invoke('deep-link:take'),
        onOpen: (cb) => {
            const fn = (_e, url) => cb(url);
            ipcRenderer.on('deep-link:open', fn);
            return () => ipcRenderer.removeListener('deep-link:open', fn);
        },
    },

    serviceKpi: {
        fetch: (opts) => ipcRenderer.invoke('azure-kpi:fetch', opts),
    },

    azureConfig: {
        slots: (opts) => ipcRenderer.invoke('azure-config:slots', opts),
        diff: (opts) => ipcRenderer.invoke('azure-config:diff', opts),
    },

    certs: {
        check: (opts) => ipcRenderer.invoke('certs:check', opts),
    },

    googleAnalytics: {
        test: (opts) => ipcRenderer.invoke('google-analytics:test', opts),
        report: (opts) => ipcRenderer.invoke('google-analytics:report', opts),
    },

    toolbox: {
        fetchText: (opts) => ipcRenderer.invoke('toolbox:fetch-text', opts),
    },

    telemetry: {
        ask: (opts) => ipcRenderer.invoke('telemetry:ask', opts),
        run: (opts) => ipcRenderer.invoke('telemetry:run', opts),
        runMonitor: (opts) => ipcRenderer.invoke('telemetry:run-monitor', opts),
        cancel: () => ipcRenderer.invoke('telemetry:cancel'),
        onProgress: (cb) => {
            const fn = (_e, data) => cb(data);
            ipcRenderer.on('telemetry:progress', fn);
            return () => ipcRenderer.removeListener('telemetry:progress', fn);
        },
    },

    appInvestigation: {
        pickRepo: () => ipcRenderer.invoke('app-investigation:pick-repo'),
        interpret: (payload) => ipcRenderer.invoke('app-investigation:interpret', payload),
        run: (payload) => ipcRenderer.invoke('app-investigation:run', payload),
        deployedRef: (payload) => ipcRenderer.invoke('app-investigation:deployed-ref', payload),
        cancel: () => ipcRenderer.invoke('app-investigation:cancel'),
        openCitation: (payload) => ipcRenderer.invoke('app-investigation:open-citation', payload),
        historyLoad: () => ipcRenderer.invoke('app-investigation:history-load'),
        historySave: (entries) => ipcRenderer.invoke('app-investigation:history-save', entries),
        onChunk: (cb) => {
            const fn = (_e, data) => cb(data);
            ipcRenderer.on('app-investigation:chunk', fn);
            return () => ipcRenderer.removeListener('app-investigation:chunk', fn);
        },
        onProgress: (cb) => {
            const fn = (_e, data) => cb(data);
            ipcRenderer.on('app-investigation:progress', fn);
            return () => ipcRenderer.removeListener('app-investigation:progress', fn);
        },
    },

    incidentReport: {
        generate: (opts) => ipcRenderer.invoke('incident-report:generate', opts),
        fetchData: (opts) => ipcRenderer.invoke('incident-report:fetchData', opts),
        rca: (opts) => ipcRenderer.invoke('incident-report:rca', opts),
        aiRemarks: (opts) => ipcRenderer.invoke('incident-report:ai-remarks', opts),
        saveRca: (opts) => ipcRenderer.invoke('incident-report:saveRca', opts),
        exportRcaPdf: (opts) => ipcRenderer.invoke('incident-report:exportRcaPdf', opts),
        exportRcaDoc: (opts) => ipcRenderer.invoke('incident-report:exportRcaDoc', opts),
        onRcaChunk: (cb) => {
            const fn = (_e, data) => cb(data);
            ipcRenderer.on('incident-report:rca-chunk', fn);
            return () => ipcRenderer.removeListener('incident-report:rca-chunk', fn);
        },
        onRcaProgress: (cb) => {
            const fn = (_e, data) => cb(data);
            ipcRenderer.on('incident-report:rca-progress', fn);
            return () => ipcRenderer.removeListener('incident-report:rca-progress', fn);
        },
    },

    pagespeedInsight: {
        // Saved analyses (History), kept in a JSON file in userData.
        historyRead: () => ipcRenderer.invoke('pagespeed-insight:history-read'),
        historyWrite: (payload) => ipcRenderer.invoke('pagespeed-insight:history-write', payload),
        generate: (payload) => ipcRenderer.invoke('pagespeed-insight:generate', payload),
        analyze: (payload) => ipcRenderer.invoke('pagespeed-insight:analyze', payload),
        onAnalyzeChunk: (cb) => {
            const fn = (_e, data) => cb(data);
            ipcRenderer.on('pagespeed-insight:analyze-chunk', fn);
            return () => ipcRenderer.removeListener('pagespeed-insight:analyze-chunk', fn);
        },
        // Full Assessment: locate a repository, check it, then investigate it read-only.
        pickRepo: () => ipcRenderer.invoke('pagespeed-insight:pick-repo'),
        validateRepo: (payload) => ipcRenderer.invoke('pagespeed-insight:validate-repo', payload),
        analyzeAttribution: (payload) => ipcRenderer.invoke('pagespeed-insight:analyze-attribution', payload),
        cancelAttribution: () => ipcRenderer.invoke('pagespeed-insight:analyze-attribution-cancel'),
        onAttributionChunk: (cb) => {
            const fn = (_e, data) => cb(data);
            ipcRenderer.on('pagespeed-insight:attribution-chunk', fn);
            return () => ipcRenderer.removeListener('pagespeed-insight:attribution-chunk', fn);
        },
        onAttributionProgress: (cb) => {
            const fn = (_e, data) => cb(data);
            ipcRenderer.on('pagespeed-insight:attribution-progress', fn);
            return () => ipcRenderer.removeListener('pagespeed-insight:attribution-progress', fn);
        },
    },

    commands: {
        sync: (opts) => ipcRenderer.invoke('commands:sync', opts),
    },

    unusedAssets: {
        gitBranch: (opts) => ipcRenderer.invoke('unused-assets:git-branch', opts),
        review: (opts) => ipcRenderer.invoke('unused-assets:review', opts),
        cancelReview: () => ipcRenderer.invoke('unused-assets:review-cancel'),
        onReviewProgress: (cb) => {
            const fn = (_e, data) => cb(data);
            ipcRenderer.on('unused-assets:review-progress', fn);
            return () => ipcRenderer.removeListener('unused-assets:review-progress', fn);
        },
    },

    ipapi: {
        lookup: (opts) => ipcRenderer.invoke('ipapi:lookup', opts),
    },

    claudeUsage: {
        fetch: () => ipcRenderer.invoke('claude-usage:fetch'),
    },

    backgroundMonitor: {
        setEnabled: (enabled) => ipcRenderer.invoke('monitor:set-enabled', enabled),
        alert: (opts) => ipcRenderer.invoke('monitor:alert', opts),
        onCheckNow: (cb) => {
            const fn = () => cb();
            ipcRenderer.on('monitor:check-now', fn);
            return () => ipcRenderer.removeListener('monitor:check-now', fn);
        },
        onOpenPage: (cb) => {
            const fn = (_e, target, appKey) => cb(target, appKey);
            ipcRenderer.on('monitor:open-page', fn);
            return () => ipcRenderer.removeListener('monitor:open-page', fn);
        },
    },

    confluence: {
        fetchRunbook: (opts) => ipcRenderer.invoke('confluence:fetchRunbook', opts),
        fetchImages: (opts) => ipcRenderer.invoke('confluence:fetchImages', opts),
        login: (opts) => ipcRenderer.invoke('confluence:login', opts),
        authStatus: (opts) => ipcRenderer.invoke('confluence:authStatus', opts),
        tokenStatus: (opts) => ipcRenderer.invoke('confluence:tokenStatus', opts),
        logout: () => ipcRenderer.invoke('confluence:logout'),
        saveSummary: (opts) => ipcRenderer.invoke('confluence:saveSummary', opts),
        getPage: (opts) => ipcRenderer.invoke('confluence:getPage', opts),
        updatePage: (opts) => ipcRenderer.invoke('confluence:updatePage', opts),
        createPage: (opts) => ipcRenderer.invoke('confluence:createPage', opts),
        searchUsers: (opts) => ipcRenderer.invoke('confluence:searchUsers', opts),
        lookupUsers: (opts) => ipcRenderer.invoke('confluence:lookupUsers', opts),
        uploadAttachment: (opts) => ipcRenderer.invoke('confluence:uploadAttachment', opts),
        fetchAttachment: (opts) => ipcRenderer.invoke('confluence:fetchAttachment', opts),
    },

    windowChrome: {
        setTitlebarTheme: (theme) => ipcRenderer.invoke('window:set-titlebar-theme', theme),
    },

    update: {
        onAvailable:  (cb) => { const fn = (_e, d) => cb(d); ipcRenderer.on('update:available',  fn); return () => ipcRenderer.removeListener('update:available',  fn); },
        onProgress:   (cb) => { const fn = (_e, d) => cb(d); ipcRenderer.on('update:progress',   fn); return () => ipcRenderer.removeListener('update:progress',   fn); },
        onDownloaded: (cb) => { const fn = (_e, d) => cb(d); ipcRenderer.on('update:downloaded', fn); return () => ipcRenderer.removeListener('update:downloaded', fn); },
        onError:      (cb) => { const fn = (_e, d) => cb(d); ipcRenderer.on('update:error',      fn); return () => ipcRenderer.removeListener('update:error',      fn); },
        install: () => ipcRenderer.invoke('update:install'),
    },

});
