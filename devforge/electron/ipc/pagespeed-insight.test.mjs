import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const require = createRequire(import.meta.url);
const { _readHistoryFile: readHistoryFile, _writeHistoryFile: writeHistoryFile } = require('./pagespeed-insight.cjs');

// History is the only copy of a saved analysis, so every path through the file store
// must leave what is already on disk recoverable.
describe('PageSpeed history file', () => {
    let dir;
    let file;
    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'psi-history-'));
        file = join(dir, 'pagespeed-history.json');
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it('reads a missing or blank file as an empty history', () => {
        expect(readHistoryFile(file)).toEqual({ success: true, entries: [] });
        writeFileSync(file, '  \n');
        expect(readHistoryFile(file)).toEqual({ success: true, entries: [] });
    });

    it('round-trips what it wrote and leaves no temp file behind', () => {
        const entries = [{ id: '2' }, { id: '1' }];
        expect(writeHistoryFile(file, entries)).toEqual({ success: true });
        expect(readHistoryFile(file)).toEqual({ success: true, entries });
        expect(readdirSync(dir)).toEqual(['pagespeed-history.json']);
    });

    it('creates the folder when it does not exist yet', () => {
        const nested = join(dir, 'a', 'b', 'pagespeed-history.json');
        expect(writeHistoryFile(nested, [])).toEqual({ success: true });
        expect(existsSync(nested)).toBe(true);
    });

    it('moves an unreadable file aside instead of letting the next save overwrite it', () => {
        writeFileSync(file, '{"truncated": ');
        const res = readHistoryFile(file);
        expect(res.success).toBe(true);
        expect(res.entries).toEqual([]);
        expect(readFileSync(res.recoveredTo, 'utf8')).toBe('{"truncated": ');
        expect(existsSync(file)).toBe(false);
    });

    it('treats a JSON value that is not a list as unreadable too', () => {
        writeFileSync(file, '{"id":"1"}');
        expect(readHistoryFile(file).recoveredTo).toBeTruthy();
    });

    it('refuses to write anything but a list', () => {
        writeHistoryFile(file, [{ id: '1' }]);
        expect(writeHistoryFile(file, undefined).success).toBe(false);
        expect(readHistoryFile(file).entries).toEqual([{ id: '1' }]);
    });
});
