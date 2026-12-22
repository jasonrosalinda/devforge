// Settings live in <userData>/devforge.db, read and written only here (node:sqlite is built
// into Electron's Node, so there is no native module to rebuild). Sections that hold secrets
// are encrypted with safeStorage (DPAPI on Windows, tied to the Windows user); the rest stays
// readable JSON. The renderer and the monitor worker reach it over IPC.

const path = require('path');

const SECTIONS = ['azure', 'apiKeys', 'atlassian', 'backgroundMonitor', 'google'];
// API keys, the Atlassian token, and the Google service-account private keys.
const SECRET = new Set(['apiKeys', 'atlassian', 'google']);
// Set once the settings are in the DB (verified migration, or any save). From then on the
// old localStorage copy is never imported again.
const MIGRATED_KEY = 'localstorage_migrated_at';

function openDb(file) {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(file);
    db.exec(`
        CREATE TABLE IF NOT EXISTS settings (section TEXT PRIMARY KEY, value BLOB NOT NULL, encrypted INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    return db;
}

function createStore(db, crypto, now = () => new Date().toISOString()) {
    const migrated = () => !!db.prepare('SELECT 1 FROM meta WHERE key = ?').get(MIGRATED_KEY);
    const mark = () => db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run(MIGRATED_KEY, now());

    // A row that cannot be decrypted or parsed is named in `lost`, never swapped for defaults:
    // the next save would otherwise overwrite it without anyone noticing.
    function readRows() {
        const rows = db.prepare('SELECT section, value, encrypted FROM settings').all();
        const settings = {};
        const lost = [];
        for (const r of rows) {
            if (!SECTIONS.includes(r.section)) continue;
            try {
                const buf = Buffer.from(r.value);
                settings[r.section] = JSON.parse(r.encrypted ? crypto.decrypt(buf) : buf.toString('utf8'));
            } catch {
                lost.push(r.section);
            }
        }
        return { settings: rows.length ? settings : null, lost };
    }

    function writeRows(s) {
        const up = db.prepare(`INSERT INTO settings (section, value, encrypted) VALUES (?, ?, ?)
            ON CONFLICT(section) DO UPDATE SET value = excluded.value, encrypted = excluded.encrypted`);
        for (const k of SECTIONS) {
            const json = JSON.stringify(s[k]);
            if (SECRET.has(k)) up.run(k, crypto.encrypt(json), 1);
            else up.run(k, Buffer.from(json, 'utf8'), 0);
        }
    }

    function refusal(s) {
        if (!s || typeof s !== 'object') return 'Settings must be an object.';
        const missing = SECTIONS.filter(k => !s[k] || typeof s[k] !== 'object');
        if (missing.length) return `Settings are missing: ${missing.join(', ')}.`;
        // Never fall back to plain text for the secrets.
        if (!crypto.available()) return 'Windows encryption (DPAPI) is not available, so the API keys and tokens cannot be stored safely.';
        return null;
    }

    function inTransaction(fn) {
        db.exec('BEGIN IMMEDIATE');
        try {
            const out = fn();
            db.exec('COMMIT');
            return out;
        } catch (err) {
            db.exec('ROLLBACK');
            throw err;
        }
    }

    return {
        load() {
            try {
                return { success: true, ...readRows(), migrated: migrated() };
            } catch (err) {
                return { success: false, error: err.message };
            }
        },

        save(s) {
            const bad = refusal(s);
            if (bad) return { success: false, error: bad };
            try {
                inTransaction(() => { writeRows(s); mark(); });
                return { success: true };
            } catch (err) {
                return { success: false, error: err.message };
            }
        },

        // One-time import of the old localStorage settings. Counts as done only when every
        // section reads back equal to what was sent; otherwise nothing is kept and the
        // renderer leaves its copy in place to retry on the next start.
        migrate(s) {
            try {
                return inTransaction(() => {
                    if (migrated()) return { success: true, already: true };
                    const bad = refusal(s);
                    if (bad) throw new Error(bad);
                    writeRows(s);
                    const { settings, lost } = readRows();
                    const wrong = SECTIONS.filter(k => lost.includes(k) || JSON.stringify(settings?.[k]) !== JSON.stringify(s[k]));
                    if (wrong.length) throw new Error(`verification failed for ${wrong.join(', ')}`);
                    mark();
                    return { success: true, already: false };
                });
            } catch (err) {
                return { success: false, error: err.message };
            }
        },
    };
}

module.exports = function registerSettingsStore(deps = {}) {
    const { ipcMain, app, safeStorage } = require('electron');
    const db = openDb(deps.dbPath ?? path.join(app.getPath('userData'), 'devforge.db'));
    const crypto = deps.crypto ?? {
        available: () => safeStorage.isEncryptionAvailable(),
        encrypt: (text) => safeStorage.encryptString(text),
        decrypt: (buf) => safeStorage.decryptString(buf),
    };
    const store = createStore(db, crypto);
    ipcMain.handle('settings:load', () => store.load());
    ipcMain.handle('settings:save', (_e, s) => store.save(s));
    ipcMain.handle('settings:migrate', (_e, s) => store.migrate(s));
};

module.exports.__test__ = { createStore, openDb, SECTIONS, SECRET, MIGRATED_KEY };
