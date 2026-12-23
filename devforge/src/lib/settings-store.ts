import type { AppSettings } from '@/types/settings.types';
import { migrateGaSettings } from '@/lib/google-analytics';

const STORAGE_KEY = 'devforge_settings_v1';
const PASSPHRASE = 'devforge-settings-aes-v1';
const SALT = 'devforge-pbkdf2-salt-v1';

export const DEFAULT_SETTINGS: AppSettings = {
  azure: {
    subscriptionId: '',
    apps: [],
  },
  apiKeys: {
    pagespeedApiKey: '',
    uptimeRobotApiKey: '',
  },
  atlassian: {
    confluenceBaseUrl: '',
    email: '',
    apiToken: '',
  },
  backgroundMonitor: {
    enabled: false,
    apps: [],
  },
  google: {
    serviceAccounts: [],
  },
};

async function deriveKey(): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw', enc.encode(PASSPHRASE), 'PBKDF2', false, ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: enc.encode(SALT), iterations: 100_000, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function encrypt(plaintext: string): Promise<string> {
  const key = await deriveKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(plaintext);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
  const combined = new Uint8Array(12 + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(ciphertext), 12);
  return btoa(String.fromCharCode(...combined));
}

async function decrypt(encoded: string): Promise<string> {
  const key = await deriveKey();
  const combined = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
  const iv = combined.slice(0, 12);
  const ciphertext = combined.slice(12);
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
  return new TextDecoder().decode(plaintext);
}

function withDefaults(parsed: Partial<AppSettings>): AppSettings {
  const azure = { ...DEFAULT_SETTINGS.azure, ...parsed.azure };
  const ga = migrateGaSettings(azure.apps, { ...DEFAULT_SETTINGS.google, ...parsed.google });
  return {
    azure: { ...azure, apps: ga.apps },
    apiKeys: { ...DEFAULT_SETTINGS.apiKeys, ...parsed.apiKeys },
    atlassian: { ...DEFAULT_SETTINGS.atlassian, ...parsed.atlassian },
    backgroundMonitor: { ...DEFAULT_SETTINGS.backgroundMonitor, ...parsed.backgroundMonitor },
    google: ga.google,
  };
}

// shortcut: the localStorage copy (hard-coded key, so obfuscation only) is kept for the browser
// build and the one-time migration into the desktop DB; drop the desktop part once every install has migrated.
async function readLegacy(): Promise<AppSettings | null> {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (!raw) return null;
  return withDefaults(JSON.parse(await decrypt(raw)) as Partial<AppSettings>);
}

async function loadLegacyOrDefaults(): Promise<AppSettings> {
  try { return (await readLegacy()) ?? DEFAULT_SETTINGS; } catch { return DEFAULT_SETTINGS; }
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface LoadedSettings {
  settings: AppSettings;
  /** Something the user should know: a failed migration, or sections that could not be decrypted. */
  notice?: string;
}

/**
 * Desktop: settings come from the local DB (secrets DPAPI-encrypted by main). The first start
 * after the update moves the old localStorage copy over once, and deletes it only after main
 * has verified every section. If that fails, the old copy is used and kept for the next start.
 */
export async function loadSettingsWithNotice(): Promise<LoadedSettings> {
  const api = typeof window === 'undefined' ? undefined : window.electronAPI?.settings;
  if (!api) return { settings: await loadLegacyOrDefaults() };

  let r: Awaited<ReturnType<typeof api.load>>;
  try {
    r = await api.load();
  } catch (e) {
    r = { success: false, error: errText(e) };
  }
  if (!r.success) {
    return { settings: await loadLegacyOrDefaults(), notice: `The settings database could not be read (${r.error}). Using the previous local copy.` };
  }

  const fromDb = (): LoadedSettings => ({
    settings: withDefaults((r.success && r.settings ? r.settings : {}) as Partial<AppSettings>),
    ...(r.success && r.lost.length ? { notice: `Could not decrypt ${r.lost.join(', ')} on this Windows account. Re-enter them in Settings.` } : {}),
  });

  // Already in the DB: an old copy left behind is never imported, only removed.
  if (r.migrated) {
    localStorage.removeItem(STORAGE_KEY);
    return fromDb();
  }

  let legacy: AppSettings | null;
  try {
    legacy = await readLegacy();
  } catch {
    // Unreadable old copy: leave it be rather than migrate defaults over it.
    return { ...fromDb(), notice: 'The previous settings could not be read, so they were not moved to the local database.' };
  }
  if (!legacy) return fromDb();

  let m: Awaited<ReturnType<typeof api.migrate>>;
  try {
    m = await api.migrate(legacy);
  } catch (e) {
    m = { success: false, error: errText(e) };
  }
  if (!m.success) {
    return { settings: legacy, notice: `Settings could not be moved to the local database: ${m.error ?? 'unknown error'}. Will retry next start.` };
  }
  localStorage.removeItem(STORAGE_KEY);
  if (!m.already) return { settings: legacy };
  // Another window migrated first: what is in the DB wins.
  return loadSettingsWithNotice();
}

export async function loadSettings(): Promise<AppSettings> {
  return (await loadSettingsWithNotice()).settings;
}

export async function saveSettings(settings: AppSettings): Promise<void> {
  const api = typeof window === 'undefined' ? undefined : window.electronAPI?.settings;
  if (api) {
    const r = await api.save(settings);
    if (!r.success) throw new Error(r.error ?? 'Settings could not be saved.');
    return;
  }
  localStorage.setItem(STORAGE_KEY, await encrypt(JSON.stringify(settings)));
}
