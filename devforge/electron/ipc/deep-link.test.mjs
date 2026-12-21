import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { findDeepLink, deliver, install } = require('./deep-link.cjs');

const URL = 'devforge://health-check?apps=MEDU&from=2026-12-21T02:00:00.000Z&to=2026-12-21T04:00:00.000Z&gran=PT5M';

describe('deep link', () => {
  it('picks the devforge:// argument out of a command line', () => {
    expect(findDeepLink(['C:\\devForge.exe', '--allow-file-access', URL])).toBe(URL);
    expect(findDeepLink(['C:\\devForge.exe'])).toBeNull();
    expect(findDeepLink(undefined)).toBeNull();
  });

  it('ignores an over-long argument', () => {
    expect(findDeepLink([`${URL}&x=${'a'.repeat(3000)}`])).toBeNull();
  });

  it('holds a link until the renderer takes it, then sends later ones straight on; registers only when packaged', async () => {
    const handlers = {};
    const app = { isPackaged: false, setAsDefaultProtocolClient: vi.fn() };
    install(app, { handle: (ch, fn) => { handlers[ch] = fn; } });
    expect(app.setAsDefaultProtocolClient).not.toHaveBeenCalled();

    const send = vi.fn();
    const win = { isDestroyed: () => false, webContents: { send } };
    deliver(win, ['devForge.exe', URL]); // renderer not listening yet
    expect(send).not.toHaveBeenCalled();
    expect(await handlers['deep-link:take']()).toBe(URL);
    expect(await handlers['deep-link:take']()).toBeNull();

    deliver(win, ['devForge.exe', URL]);
    expect(send).toHaveBeenCalledWith('deep-link:open', URL);
    deliver(win, ['devForge.exe']);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
