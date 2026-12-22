const path = require('path');
const { app, BrowserWindow, shell, ipcMain, Menu } = require('electron');

const isDev = !app.isPackaged;

// DEVFORGE_TRACE=1 logs every fetch / IPC / token timing; must wrap ipcMain before any handler registers.
require('./ipc/trace.cjs').install();

Menu.setApplicationMenu(null);

// Windows attributes the monitor's toasts to this id. Matches
// appId in electron-builder.json5.
if (process.platform === 'win32') app.setAppUserModelId('com.devforge.app');

const backgroundMonitor = require('./ipc/background-monitor.cjs');

// The app header doubles as the title bar (tabs sit in it, like a browser).
// Windows still draws the real min/max/close buttons as an overlay; these match
// the header's --tabbar / --muted-foreground tokens in src/index.css.
// --header-height (3.25rem = 52px) minus 1px so the header's border-b stays visible under the buttons.
const TITLEBAR_HEIGHT = 51;
const TITLEBAR_THEMES = {
    dark: { color: '#080c14', symbolColor: '#9dabbe' },
    light: { color: '#edeff2', symbolColor: '#5a687c' },
};
const useCustomTitlebar = process.platform === 'win32';

// One instance only: a second launch (e.g. while devForge sits in the tray) quits
// itself and surfaces the running window instead.
let primaryWindow = null;
const deepLink = require('./ipc/deep-link.cjs');
if (!app.requestSingleInstanceLock()) {
    app.quit();
} else {
    // A clicked devforge:// link arrives here when devForge is already running.
    app.on('second-instance', (_e, argv) => {
        if (!primaryWindow) return;
        backgroundMonitor.showMain(primaryWindow);
        deepLink.deliver(primaryWindow, argv);
    });
    deepLink.install(app, ipcMain);
}

function createWindow() {
    const mainWindow = new BrowserWindow({
        width: 1400,
        height: 900,
        minWidth: 900,
        minHeight: 600,
        title: 'devForge',
        icon: path.join(__dirname, '../public/icon.ico'),
        webPreferences: {
            preload: path.join(__dirname, 'preload.cjs'),
            contextIsolation: true,
            nodeIntegration: false,
        },
        ...(useCustomTitlebar
            ? { titleBarStyle: 'hidden', titleBarOverlay: { ...TITLEBAR_THEMES.dark, height: TITLEBAR_HEIGHT } }
            : { titleBarStyle: 'default' }),
        backgroundColor: '#09090b',
        autoHideMenuBar: true,
        show: false,
    });

    mainWindow.once('ready-to-show', () => mainWindow.show());

    // A load that fails never paints, so ready-to-show never fires and the app sat invisible
    // with only DevTools open (seen when Chromium's network service crashed mid-load).
    // Retry the load a few times, and show the window regardless after a while.
    let shownOnce = false;
    let retries = 0;
    mainWindow.once('show', () => { shownOnce = true; });
    mainWindow.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
        // -3 is ERR_ABORTED: another navigation replaced this one, nothing failed.
        if (!isMainFrame || code === -3 || mainWindow.isDestroyed()) return;
        console.error(`❌ Window failed to load ${url}: ${desc} (${code})${retries < 3 ? ', retrying' : ''}`);
        if (retries++ < 3) setTimeout(() => { if (!mainWindow.isDestroyed()) mainWindow.loadURL(url); }, 1000 * retries);
        else mainWindow.show();
    });
    setTimeout(() => { if (!shownOnce && !mainWindow.isDestroyed()) mainWindow.show(); }, 15000);

    // Renderer reports the resolved theme so the native window buttons follow it.
    ipcMain.removeHandler('window:set-titlebar-theme');
    ipcMain.handle('window:set-titlebar-theme', (_e, theme) => {
        const colors = TITLEBAR_THEMES[theme];
        if (!useCustomTitlebar || !colors || mainWindow.isDestroyed()) return;
        mainWindow.setTitleBarOverlay({ ...colors, height: TITLEBAR_HEIGHT });
    });

    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        shell.openExternal(url);
        return { action: 'deny' };
    });

    if (isDev) {
        const VITE_DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL || 'http://localhost:5173';
        mainWindow.loadURL(VITE_DEV_SERVER_URL);
        mainWindow.webContents.openDevTools();
    } else {
        const appPath = app.getAppPath();
        const indexPath = path.join(appPath, 'dist', 'index.html');
        console.log('Loading:', indexPath);
        mainWindow.loadFile(indexPath);
    }

    return mainWindow;
}

app.whenReady().then(() => {
    // The losing instance is already quitting; don't build a window or tray for it.
    if (!app.hasSingleInstanceLock()) return;

    // Before any window: the renderer reads its settings first thing on load.
    try {
        require('./ipc/settings-store.cjs')();
        console.log('✅ settings-store handlers registered');
    } catch (err) {
        console.error('❌ Failed to load settings-store.cjs:', err);
    }

    const mainWindow = createWindow();
    primaryWindow = mainWindow;

    // Fetch the Azure tokens while the window loads, so the first page doesn't wait on `az`.
    try { require('./ipc/azure-credential.cjs').warmTokens(); } catch { /* @azure/identity missing: pages report it */ }

    try {
        require('./ipc/azure-metrics.cjs')(mainWindow);
        console.log('✅ azure-metrics handlers registered');
    } catch (err) {
        console.error('❌ Failed to load azure-metrics.cjs:', err);
    }

    try {
        require('./ipc/azure-kpi.cjs')();
        console.log('✅ azure-kpi handlers registered');
    } catch (err) {
        console.error('❌ Failed to load azure-kpi.cjs:', err);
    }

    try {
        require('./ipc/azure-config.cjs')();
        console.log('✅ azure-config handlers registered');
    } catch (err) {
        console.error('❌ Failed to load azure-config.cjs:', err);
    }

    try {
        require('./ipc/google-analytics.cjs')();
        console.log('✅ google-analytics handlers registered');
    } catch (err) {
        console.error('❌ Failed to load google-analytics.cjs:', err);
    }

    try {
        require('./ipc/cert-expiry.cjs')();
        console.log('✅ cert-expiry handlers registered');
    } catch (err) {
        console.error('❌ Failed to load cert-expiry.cjs:', err);
    }

    try {
        require('./ipc/toolbox-fetch.cjs')();
        console.log('✅ toolbox-fetch handlers registered');
    } catch (err) {
        console.error('❌ Failed to load toolbox-fetch.cjs:', err);
    }

    try {
        require('./ipc/telemetry-ask.cjs')(mainWindow);
        console.log('✅ telemetry-ask handlers registered');
    } catch (err) {
        console.error('❌ Failed to load telemetry-ask.cjs:', err);
    }

    try {
        require('./ipc/incident-report.cjs')(mainWindow);
        console.log('✅ incident-report handlers registered');
    } catch (err) {
        console.error('❌ Failed to load incident-report.cjs:', err);
    }

    try {
        require('./ipc/pagespeed-insight.cjs')(mainWindow);
        console.log('✅ pagespeed-insight handlers registered');
    } catch (err) {
        console.error('❌ Failed to load pagespeed-insight.cjs:', err);
    }

    try {
        require('./ipc/pagespeed-attribution.cjs')(mainWindow);
        console.log('✅ pagespeed-attribution handlers registered');
    } catch (err) {
        console.error('❌ Failed to load pagespeed-attribution.cjs:', err);
    }

    try {
        require('./ipc/app-investigation.cjs')(mainWindow);
        console.log('✅ app-investigation handlers registered');
    } catch (err) {
        console.error('❌ Failed to load app-investigation.cjs:', err);
    }

    try {
        require('./ipc/commands.cjs')();
        console.log('✅ commands handlers registered');
    } catch (err) {
        console.error('❌ Failed to load commands.cjs:', err);
    }

    try {
        require('./ipc/confluence.cjs')();
        console.log('✅ confluence handlers registered');
    } catch (err) {
        console.error('❌ Failed to load confluence.cjs:', err);
    }

    try {
        require('./ipc/unused-assets.cjs')(mainWindow);
        console.log('✅ unused-assets handlers registered');
    } catch (err) {
        console.error('❌ Failed to load unused-assets.cjs:', err);
    }

    try {
        require('./ipc/ipapi.cjs')();
        console.log('✅ ipapi handlers registered');
    } catch (err) {
        console.error('❌ Failed to load ipapi.cjs:', err);
    }

    try {
        require('./ipc/claude-usage.cjs')();
        console.log('✅ claude-usage handlers registered');
    } catch (err) {
        console.error('❌ Failed to load claude-usage.cjs:', err);
    }

    try {
        backgroundMonitor(mainWindow);
        console.log('✅ background-monitor handlers registered');
    } catch (err) {
        console.error('❌ Failed to load background-monitor.cjs:', err);
    }

    // ── Auto-updater ──────────────────────────────────────────────────────────
    if (!isDev) {
        const { autoUpdater } = require('electron-updater');
        const send = (channel, data) => {
            if (!mainWindow.isDestroyed()) mainWindow.webContents.send(channel, data);
        };

        autoUpdater.on('checking-for-update', () => {
            console.log('[updater] Checking for update...');
        });

        autoUpdater.on('update-available', (info) => {
            console.log(`[updater] Update available: v${info.version}`);
            send('update:available', { version: info.version });
        });

        autoUpdater.on('update-not-available', () => {
            console.log('[updater] Up to date.');
        });

        autoUpdater.on('download-progress', (progress) => {
            send('update:progress', {
                percent: Math.round(progress.percent),
                transferred: progress.transferred,
                total: progress.total,
            });
        });

        autoUpdater.on('update-downloaded', (info) => {
            console.log(`[updater] Update downloaded: v${info.version}`);
            send('update:downloaded', { version: info.version });
        });

        autoUpdater.on('error', (err) => {
            console.error('[updater] Error:', err.message);
            send('update:error', err.message);
        });

        ipcMain.handle('update:install', () => {
            autoUpdater.quitAndInstall(true, true);
        });

        autoUpdater.checkForUpdatesAndNotify();
    }

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

app.on('window-all-closed', () => {
    // The background monitor keeps devForge alive in the tray.
    if (backgroundMonitor.isEnabled()) return;
    if (process.platform !== 'darwin') app.quit();
});
