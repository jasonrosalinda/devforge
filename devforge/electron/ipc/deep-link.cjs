'use strict';

// devforge:// links ("Copy link" on App Health Check). Windows starts devForge with the
// URL as a command-line argument; when devForge already runs, the second instance quits
// and its argv arrives on 'second-instance'. Main only checks the shape and length and
// hands the URL on: the renderer validates every parameter against the configured apps.

const SCHEME = 'devforge';
const MAX_LEN = 2048;

/** The devforge:// argument, if any, from a command line. */
function findDeepLink(argv) {
  return (argv || []).find(a => typeof a === 'string' && a.length <= MAX_LEN && a.toLowerCase().startsWith(`${SCHEME}://`)) ?? null;
}

let pending = null;

/** Registers the scheme, holds a link the app was launched with, and answers `deep-link:take`. */
function install(app, ipcMain) {
  // Installed builds only: a dev run would take the per-user registration over, and a link
  // a colleague shares would then open the dev build (or nothing, with Vite stopped).
  if (app.isPackaged) app.setAsDefaultProtocolClient(SCHEME);
  pending = findDeepLink(process.argv);
  // Pulled by the renderer once it listens, so a link that launched the app is not lost
  // to a window that was still loading.
  ipcMain.handle('deep-link:take', () => { listening = true; const url = pending; pending = null; return url; });
}

// True once the renderer has asked for the held link, so it is subscribed for later ones.
let listening = false;

/** A link from a second launch: straight to the running window, or held until it listens. */
function deliver(win, argv) {
  const url = findDeepLink(argv);
  if (!url || !win || win.isDestroyed()) return;
  if (listening) win.webContents.send('deep-link:open', url);
  else pending = url;
}

module.exports = { install, deliver, findDeepLink };
