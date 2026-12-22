// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DEFAULT_SETTINGS, loadSettings, loadSettingsWithNotice, saveSettings } from './settings-store';
import type { AppSettings } from '@/types/settings.types';

const KEY = 'devforge_settings_v1';

const LEGACY: AppSettings = {
  ...DEFAULT_SETTINGS,
  azure: { subscriptionId: 'sub-legacy', apps: [] },
  apiKeys: { pagespeedApiKey: 'AIza-old', uptimeRobotApiKey: 'ur-old' },
};
const IN_DB: AppSettings = { ...DEFAULT_SETTINGS, azure: { subscriptionId: 'sub-db', apps: [] } };

type Api = NonNullable<Window['electronAPI']>['settings'];
const win = window as unknown as { electronAPI?: { settings: Partial<Api> } };

function mockApi(over: Partial<Record<keyof Api, ReturnType<typeof vi.fn>>>) {
  const api = {
    load: vi.fn().mockResolvedValue({ success: true, settings: null, lost: [], migrated: false }),
    save: vi.fn().mockResolvedValue({ success: true }),
    migrate: vi.fn().mockResolvedValue({ success: true, already: false }),
    ...over,
  };
  win.electronAPI = { settings: api as unknown as Api };
  return api;
}

// The old blob, written the way the previous release wrote it (browser path = localStorage).
async function writeLegacy() {
  delete win.electronAPI;
  await saveSettings(LEGACY);
  expect(localStorage.getItem(KEY)).toBeTruthy();
}

describe('settings store (renderer)', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => { delete win.electronAPI; });

  it('browser build keeps using localStorage', async () => {
    await writeLegacy();
    expect(await loadSettings()).toEqual(LEGACY);
  });

  it('migrates the old copy once, then deletes it', async () => {
    await writeLegacy();
    const api = mockApi({});
    const r = await loadSettingsWithNotice();
    expect(api.migrate).toHaveBeenCalledWith(LEGACY);
    expect(r).toEqual({ settings: LEGACY });
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('keeps the old copy and uses it when the migration fails', async () => {
    await writeLegacy();
    mockApi({ migrate: vi.fn().mockResolvedValue({ success: false, error: 'verification failed for google' }) });
    const r = await loadSettingsWithNotice();
    expect(r.settings).toEqual(LEGACY);
    expect(r.notice).toContain('verification failed for google');
    expect(r.notice).toContain('Will retry next start');
    expect(localStorage.getItem(KEY)).toBeTruthy();
  });

  it('keeps the old copy when the migrate call itself throws', async () => {
    await writeLegacy();
    mockApi({ migrate: vi.fn().mockRejectedValue(new Error('No handler registered')) });
    const r = await loadSettingsWithNotice();
    expect(r.settings).toEqual(LEGACY);
    expect(localStorage.getItem(KEY)).toBeTruthy();
  });

  it('uses what is in the DB when another window migrated first', async () => {
    await writeLegacy();
    const api = mockApi({
      load: vi.fn()
        .mockResolvedValueOnce({ success: true, settings: null, lost: [], migrated: false })
        .mockResolvedValueOnce({ success: true, settings: IN_DB, lost: [], migrated: true }),
      migrate: vi.fn().mockResolvedValue({ success: true, already: true }),
    });
    expect((await loadSettingsWithNotice()).settings).toEqual(IN_DB);
    expect(api.load).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('never imports once migrated, and removes a leftover old copy', async () => {
    await writeLegacy();
    const api = mockApi({ load: vi.fn().mockResolvedValue({ success: true, settings: IN_DB, lost: [], migrated: true }) });
    expect(await loadSettingsWithNotice()).toEqual({ settings: IN_DB });
    expect(api.migrate).not.toHaveBeenCalled();
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('does not migrate an old copy it cannot read', async () => {
    localStorage.setItem(KEY, 'not-a-valid-blob');
    const api = mockApi({});
    const r = await loadSettingsWithNotice();
    expect(api.migrate).not.toHaveBeenCalled();
    expect(r.settings).toEqual(DEFAULT_SETTINGS);
    expect(r.notice).toContain('could not be read');
    expect(localStorage.getItem(KEY)).toBe('not-a-valid-blob');
  });

  it('starts from defaults on a fresh install', async () => {
    const api = mockApi({});
    expect(await loadSettingsWithNotice()).toEqual({ settings: DEFAULT_SETTINGS });
    expect(api.migrate).not.toHaveBeenCalled();
  });

  it('warns about sections that could not be decrypted', async () => {
    mockApi({ load: vi.fn().mockResolvedValue({ success: true, settings: { azure: IN_DB.azure }, lost: ['apiKeys'], migrated: true }) });
    const r = await loadSettingsWithNotice();
    expect(r.settings.azure).toEqual(IN_DB.azure);
    expect(r.settings.apiKeys).toEqual(DEFAULT_SETTINGS.apiKeys);
    expect(r.notice).toContain('apiKeys');
  });

  it('falls back to the old copy when the DB cannot be read', async () => {
    await writeLegacy();
    mockApi({ load: vi.fn().mockResolvedValue({ success: false, error: 'disk I/O error' }) });
    const r = await loadSettingsWithNotice();
    expect(r.settings).toEqual(LEGACY);
    expect(r.notice).toContain('disk I/O error');
  });

  it('saves to the DB on desktop and surfaces a refusal', async () => {
    const api = mockApi({});
    await saveSettings(IN_DB);
    expect(api.save).toHaveBeenCalledWith(IN_DB);
    expect(localStorage.getItem(KEY)).toBeNull();
    api.save.mockResolvedValue({ success: false, error: 'DPAPI unavailable' });
    await expect(saveSettings(IN_DB)).rejects.toThrow('DPAPI unavailable');
  });
});
