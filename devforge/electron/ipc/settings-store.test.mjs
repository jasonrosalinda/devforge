import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { createStore, openDb, MIGRATED_KEY } = require('./settings-store.cjs').__test__;

// Stand-in for safeStorage: reversible, and never the plain text.
const fakeCrypto = (over = {}) => ({
    available: () => true,
    encrypt: (s) => Buffer.from(`enc:${Buffer.from(s, 'utf8').toString('base64')}`, 'utf8'),
    decrypt: (b) => {
        const t = Buffer.from(b).toString('utf8');
        if (!t.startsWith('enc:')) throw new Error('not ours');
        return Buffer.from(t.slice(4), 'base64').toString('utf8');
    },
    ...over,
});

const SETTINGS = {
    azure: { subscriptionId: 'sub-1', apps: [{ name: 'prdmeduapp', resourceGroup: 'rg', type: 'appservice' }] },
    apiKeys: { pagespeedApiKey: 'AIza-SECRET', uptimeRobotApiKey: 'ur-SECRET' },
    atlassian: { confluenceBaseUrl: 'https://x.atlassian.net', email: 'a@b.c', apiToken: 'ATL-SECRET' },
    backgroundMonitor: { enabled: true, apps: [] },
    google: { serviceAccounts: [{ id: '1', label: 'ga', key: 'PRIVATE-KEY-SECRET' }] },
};

const fresh = (crypto = fakeCrypto()) => {
    const db = openDb(':memory:');
    return { db, store: createStore(db, crypto, () => '2026-12-22T00:00:00.000Z') };
};
const rows = (db) => Object.fromEntries(db.prepare('SELECT section, value, encrypted FROM settings').all()
    .map(r => [r.section, { text: Buffer.from(r.value).toString('utf8'), encrypted: r.encrypted }]));
const marker = (db) => db.prepare('SELECT value FROM meta WHERE key = ?').get(MIGRATED_KEY);

describe('settings store', () => {
    it('is empty and not migrated on a new DB', () => {
        const { store } = fresh();
        expect(store.load()).toEqual({ success: true, settings: null, lost: [], migrated: false });
    });

    it('round-trips a save and marks the DB as the source from then on', () => {
        const { db, store } = fresh();
        expect(store.save(SETTINGS)).toEqual({ success: true });
        expect(store.load()).toEqual({ success: true, settings: SETTINGS, lost: [], migrated: true });
        expect(marker(db)).toBeTruthy();
    });

    it('encrypts only the secret sections', () => {
        const { db, store } = fresh();
        store.save(SETTINGS);
        const r = rows(db);
        for (const k of ['apiKeys', 'atlassian', 'google']) {
            expect(r[k].encrypted).toBe(1);
            expect(r[k].text).not.toContain('SECRET');
        }
        expect(r.azure).toEqual({ text: JSON.stringify(SETTINGS.azure), encrypted: 0 });
        expect(r.backgroundMonitor.encrypted).toBe(0);
    });

    it('refuses to save when encryption is unavailable, writing nothing', () => {
        const { db, store } = fresh(fakeCrypto({ available: () => false }));
        expect(store.save(SETTINGS).success).toBe(false);
        expect(rows(db)).toEqual({});
        expect(marker(db)).toBeUndefined();
    });

    it('refuses settings with a section missing', () => {
        const { store } = fresh();
        const { google: _g, ...partial } = SETTINGS;
        expect(store.save(partial)).toEqual({ success: false, error: 'Settings are missing: google.' });
        expect(store.save(null).success).toBe(false);
    });

    it('keeps the previous rows when a save fails part-way', () => {
        const { db, store } = fresh();
        store.save(SETTINGS);
        const failing = createStore(db, fakeCrypto({ encrypt: (s) => { if (s.includes('PRIVATE')) throw new Error('boom'); return fakeCrypto().encrypt(s); } }));
        const changed = { ...SETTINGS, azure: { ...SETTINGS.azure, subscriptionId: 'sub-2' } };
        expect(failing.save(changed)).toEqual({ success: false, error: 'boom' });
        expect(store.load().settings).toEqual(SETTINGS);
    });

    it('names a section it cannot decrypt and still loads the rest', () => {
        const { db, store } = fresh();
        store.save(SETTINGS);
        db.prepare('UPDATE settings SET value = ? WHERE section = ?').run(Buffer.from('garbage'), 'atlassian');
        const r = store.load();
        expect(r.lost).toEqual(['atlassian']);
        expect(r.settings.apiKeys).toEqual(SETTINGS.apiKeys);
        expect(r.settings.atlassian).toBeUndefined();
    });
});

describe('settings migration', () => {
    it('imports every section and sets the marker', () => {
        const { db, store } = fresh();
        expect(store.migrate(SETTINGS)).toEqual({ success: true, already: false });
        expect(store.load()).toEqual({ success: true, settings: SETTINGS, lost: [], migrated: true });
        expect(marker(db)).toEqual({ value: '2026-12-22T00:00:00.000Z' });
    });

    it('runs once: a second migrate writes nothing', () => {
        const { store } = fresh();
        store.migrate(SETTINGS);
        const older = { ...SETTINGS, apiKeys: { pagespeedApiKey: 'old', uptimeRobotApiKey: 'old' } };
        expect(store.migrate(older)).toEqual({ success: true, already: true });
        expect(store.load().settings).toEqual(SETTINGS);
    });

    it('never imports after a save already put settings in the DB', () => {
        const { store } = fresh();
        store.save(SETTINGS);
        expect(store.migrate({ ...SETTINGS, azure: { subscriptionId: 'stale', apps: [] } })).toEqual({ success: true, already: true });
        expect(store.load().settings.azure).toEqual(SETTINGS.azure);
    });

    it('rolls back everything when a section does not read back the same', () => {
        // Decrypt returns different JSON for google: verification must catch it.
        const crypto = fakeCrypto();
        const lying = { ...crypto, decrypt: (b) => { const t = crypto.decrypt(b); return t.includes('PRIVATE') ? '{"serviceAccounts":[]}' : t; } };
        const { db, store } = fresh(lying);
        const r = store.migrate(SETTINGS);
        expect(r.success).toBe(false);
        expect(r.error).toContain('google');
        expect(rows(db)).toEqual({});
        expect(marker(db)).toBeUndefined();
    });

    it('fails without writing when encryption is unavailable', () => {
        const { db, store } = fresh(fakeCrypto({ available: () => false }));
        expect(store.migrate(SETTINGS).success).toBe(false);
        expect(rows(db)).toEqual({});
        expect(marker(db)).toBeUndefined();
    });
});
