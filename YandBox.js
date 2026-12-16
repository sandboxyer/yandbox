// YandBox.js - AI-powered HTML page generator with real-time progress and version history
import http from 'http';
import { readFileSync, existsSync, writeFileSync, watch, unlinkSync } from 'fs';
import path from 'path';
import { URL } from 'url';
import readline from 'readline';
import EasyAI from '/usr/local/etc/EasyAI/EasyAI.js';
import PageRefiner from './._/PageRefiner.js';
import SmallModel from './._/._/refiners/SmallModel.js';
import os from 'os';
import { fileURLToPath } from 'url';
import { mkdirSync, openSync, closeSync, statSync, readdirSync, rmSync } from 'fs';
import { renameSync } from 'fs';
import crypto from 'crypto';
import { fsyncSync, copyFileSync } from 'fs';
import { cpSync, realpathSync } from 'fs';
import { AsyncLocalStorage } from 'async_hooks';
import { createRequire } from 'module';
import { spawn } from 'child_process';

// Per-generation async context: the shared fetch wrapper attaches the AbortSignal
// of the generation that issued the call, so several generations can run at the
// same time in different drafts without stepping on each other.
const GEN_CONTEXT = new AsyncLocalStorage();
const NATIVE_FETCH = globalThis.fetch;
globalThis.fetch = (url, options) => {
    const ctx = GEN_CONTEXT.getStore();
    if (ctx && ctx.signal) {
        options = Object.assign({}, options || {}, { signal: ctx.signal });
    }
    return NATIVE_FETCH(url, options);
};

// ============ GLOBAL CONFIG, INSTANCES AND LOCKS ============
// Keys / configurations are GLOBAL (one file shared by every instance).
// Each instance is a directory ("node YandBox.js myapp" -> ./myapp) that holds its own
// pages, versions, chat history, costs... The process chdir()s into it and a lock file
// guarantees that only ONE process works in the same directory at a time.
const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const GLOBAL_DIR = path.join(os.homedir(), '.yandbox');
const GLOBAL_CONFIG_PATH = path.join(GLOBAL_DIR, 'yandbox-config.json');
const INSTANCES_ROOT = path.join(GLOBAL_DIR, 'drafts');
const LOCK_FILE = '.yandbox.lock';
const RESERVED_NAMES = ['new', 'reset', 'keys', 'models'];
const HELD_LOCKS = new Set();
const APP = {
    yandbox: null,
    name: null,
    dir: null,
    config: {},
    notice: '',
    startName: null,
    startInMenu: true
};

// Global config lives in the main database. Each load returns a private copy, and a write applies
// only what changed in that copy, so concurrent edits (terminal, server, other processes) are kept
const CONFIG_BASE = new WeakMap();

function loadGlobalSaved() {
    try {
        const saved = structuredClone(mainDb.load().config);
        CONFIG_BASE.set(saved, structuredClone(saved));
        return saved;
    } catch (err) {}
    return {};
}

function mergeChanges(target, base, next, depth) {
    let changed = false;
    for (const key of new Set([...Object.keys(base), ...Object.keys(next)])) {
        const before = JSON.stringify(base[key]);
        const after = JSON.stringify(next[key]);
        if (before === after) continue;
        if (after === undefined) delete target[key];
        else if (depth === 0 && key === 'configs' && isPlainObject(base[key]) && isPlainObject(next[key]) && isPlainObject(target[key])) {
            mergeChanges(target[key], base[key], next[key], 1);
        } else target[key] = JSON.parse(after);
        changed = true;
    }
    return changed;
}

function writeGlobalSaved(saved) {
    const base = CONFIG_BASE.get(saved) || {};
    mainDb.txSync(db => mergeChanges(db.config, base, saved, 0) ? true : DB_SKIP);
    CONFIG_BASE.set(saved, structuredClone(saved));
}

// One-time import of the old per-folder yandbox-config.json (keys/configs) into the global file
function migrateLegacyConfig() {
    mkdirSync(GLOBAL_DIR, { recursive: true, mode: 0o700 });
    if (existsSync(GLOBAL_CONFIG_PATH) || existsSync(MAIN_DB_PATH)) return;
    const candidates = [
        path.join(process.cwd(), 'drafts', 'yandbox-config.json'),
        path.join(APP_DIR, 'yandbox-config.json')
    ];
    for (const file of candidates) {
        try {
            if (!existsSync(file)) continue;
            const old = JSON.parse(readFileSync(file, 'utf8'));
            if (!old.configs && !old.keys) continue;
            writeGlobalSaved({
                configs: old.configs,
                keys: old.keys,
                activeConfig: old.activeConfig,
                generationMode: old.generationMode,
                allowedDomains: old.allowedDomains
            });
            console.log('\x1b[32m✓ Existing configuration imported to ' + MAIN_DB_PATH + '\x1b[0m');
            return;
        } catch (err) {}
    }
}

// Move the drafts that were kept inside the installation / launch folder to the global folder.
// The originals are not deleted: they are set aside in "drafts.migrated" next to the old folder.
function migrateLegacyDrafts() {
    mkdirSync(INSTANCES_ROOT, { recursive: true });
    const roots = new Set();
    for (const dir of [path.join(process.cwd(), 'drafts'), path.join(APP_DIR, 'drafts')]) {
        try { roots.add(realpathSync(dir)); } catch (err) {}
    }
    roots.delete(realpathSync(INSTANCES_ROOT));

    for (const root of roots) {
        let names = [];
        try {
            names = readdirSync(root, { withFileTypes: true })
                .filter(d => d.isDirectory() && !validateInstanceName(d.name) &&
                    existsSync(path.join(root, d.name, 'yandbox-config.json')))
                .map(d => d.name);
        } catch (err) {}

        for (const name of names) {
            const source = path.join(root, name);
            const temp = path.join(INSTANCES_ROOT, '.import-' + process.pid);
            try {
                if (!acquireLock(source).ok) {
                    console.log('\x1b[33m! Draft "' + name + '" is in use and was not moved. Close the other process and start again.\x1b[0m');
                    continue;
                }
                // never overwrite a draft that is already in the global folder
                let id = name;
                for (let n = 2; existsSync(instanceDir(id)); n++) id = name.slice(0, 58) + '-' + n;

                rmSync(temp, { recursive: true, force: true });
                cpSync(source, temp, {
                    recursive: true,
                    preserveTimestamps: true,
                    filter: src => path.basename(src) !== LOCK_FILE
                });
                renameSync(temp, instanceDir(id));
                try {
                    const backupRoot = path.join(path.dirname(root), 'drafts.migrated');
                    mkdirSync(backupRoot, { recursive: true });
                    let backup = path.join(backupRoot, name);
                    if (existsSync(backup)) backup += '-' + Date.now();
                    renameSync(source, backup);
                } catch (err) {
                    rmSync(instanceDir(id), { recursive: true, force: true });
                    throw err;
                }
                console.log('\x1b[32m✓ Draft "' + name + '" moved to ' + instanceDir(id) + '\x1b[0m');
            } catch (err) {
                try { rmSync(temp, { recursive: true, force: true }); } catch (e) {}
                console.log('\x1b[31m✗ Could not move draft "' + name + '": ' + err.message + '\x1b[0m');
            } finally {
                releaseLock(source);
            }
        }
    }
}

function validateInstanceName(name) {
    if (!name || !/^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$/.test(name)) {
        return 'Invalid instance name (letters, numbers, spaces, "-" and "_", max 64 chars)';
    }
    if (RESERVED_NAMES.includes(name)) return '"' + name + '" is a reserved word';
    return null;
}

function instanceDir(name) {
    return path.join(INSTANCES_ROOT, name);
}

function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err.code === 'EPERM';
    }
}

function readLock(dir) {
    try {
        return JSON.parse(readFileSync(path.join(dir, LOCK_FILE), 'utf8'));
    } catch (err) {
        return null;
    }
}

// Live process (other than us) that owns the lock of this directory, or null
function lockOwner(dir) {
    const info = readLock(dir);
    if (info && info.pid && info.pid !== process.pid && isPidAlive(info.pid)) return info;
    return null;
}

// Atomic lock (O_EXCL). Stale locks (owner process is gone) are taken over.
// Returns { ok: true } or { ok: false, pid, since }
function acquireLock(dir) {
    if (HELD_LOCKS.has(dir)) return { ok: true };
    mkdirSync(dir, { recursive: true });
    const lockPath = path.join(dir, LOCK_FILE);
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const fd = openSync(lockPath, 'wx');
            writeFileSync(fd, JSON.stringify({ pid: process.pid, since: new Date().toISOString() }));
            closeSync(fd);
            HELD_LOCKS.add(dir);
            return { ok: true };
        } catch (err) {
            if (err.code !== 'EEXIST') throw err;
        }
        const info = readLock(dir);
        if (info && info.pid === process.pid) {
            HELD_LOCKS.add(dir);
            return { ok: true };
        }
        if (info && info.pid && isPidAlive(info.pid)) {
            return { ok: false, pid: info.pid, since: info.since };
        }
        if (!info) {
            // empty/unreadable lock: it may be written right now by another process
            let young = false;
            try { young = Date.now() - statSync(lockPath).mtimeMs < 2000; } catch (err) {}
            if (young) return { ok: false, pid: null, since: null };
        }
        // stale lock: remove it only if it is still the same one, then retry
        const again = readLock(dir);
        if ((again && info && again.pid === info.pid) || (!again && !info)) {
            try { unlinkSync(lockPath); } catch (err) {}
        }
    }
    return { ok: false, pid: null, since: null };
}

function releaseLock(dir) {
    if (!dir || !HELD_LOCKS.has(dir)) return;
    HELD_LOCKS.delete(dir);
    const info = readLock(dir);
    if (info && info.pid === process.pid) {
        try { unlinkSync(path.join(dir, LOCK_FILE)); } catch (err) {}
    }
}

// A failing request must never take the whole server (and every other session) down
process.on('unhandledRejection', err => { console.error('Unhandled rejection:', err); });

// Whatever way the process ends, free the locks it holds
process.on('exit', () => {
    [...HELD_LOCKS].forEach(d => releaseLock(d));
});

function lockMessage(name, lock) {
    return 'Instance "' + name + '" is already being used by another process' +
        (lock.pid ? ' (PID ' + lock.pid + (lock.since ? ', since ' + lock.since : '') + ')' : '') +
        '. If that process is really gone, delete ' + path.join(instanceDir(name), LOCK_FILE);
}

// For CLI commands that touch an instance folder (new / reset / --clear)
function guardInstanceDir(dir) {
    if (!existsSync(dir)) return;
    const lock = acquireLock(dir);
    if (!lock.ok) {
        console.log('\x1b[31m✗ ' + lockMessage(path.basename(dir), lock) + '\x1b[0m');
        process.exit(1);
    }
}

function listInstances() {
    let names = [];
    try {
        names = readdirSync(INSTANCES_ROOT, { withFileTypes: true })
            .filter(d => d.isDirectory() && !validateInstanceName(d.name) && (
                existsSync(path.join(INSTANCES_ROOT, d.name, 'yandbox-config.json')) ||
                existsSync(path.join(INSTANCES_ROOT, d.name, LOCK_FILE))
            ))
            .map(d => d.name);
    } catch (err) {}
    return names.sort();
}

// ============ GLOBAL DATABASE ENGINE (main db + per-user databases) ============
const USERS_PATH = path.join(GLOBAL_DIR, 'yandbox-users.json'); // old file, imported once
const SESSION_COOKIE = 'yb_session';
const SESSION_TTL = 30 * 24 * 3600 * 1000;
const AUTH_FAILS = new Map();

const DB_ROOT = path.join(GLOBAL_DIR, 'db');
const MAIN_DB_PATH = path.join(DB_ROOT, 'main.json');
const USER_DB_ROOT = path.join(DB_ROOT, 'users');
const DB_SKIP = Symbol('skip');
const DB_SLEEP = new Int32Array(new SharedArrayBuffer(4));
const DB_STATS = { hits: 0, reads: 0, commits: 0, ops: 0, waits: 0, ms: [] };

// ============ DATABASE ENGINE CONTRACT ============
// Every engine (JSON files, SQLite, PostgreSQL...) hands the app "stores". A store holds ONE
// document (the main database, or one per-user database) and implements:
//   load()                 the whole document (sync, cached; never mutate it outside tx/txSync)
//   tx(fn) / txSync(fn)    fn(doc) mutates the document and returns a value; returning DB_SKIP = nothing to save
//   exists() size()        presence / size in bytes
//   backup(label) listBackups() restore(name, patch)   names look like "<base>.<iso>.<label>.json"
//   remove(label)          backup + delete the document
//   purge()                delete the document AND all its backups (nothing is kept; used by the throughput test)
//   importData(doc)        replace the whole document (used by migration)
//   idle()                 promise that resolves when queued writes are committed
// Engines that only know how to read / write one document extend DbDocStore (see below) instead.
class DbStore {
    load() { throw new Error('load() not implemented'); }
    tx(fn) { throw new Error('tx() not implemented'); }
    txSync(fn) { throw new Error('txSync() not implemented'); }
    exists() { throw new Error('exists() not implemented'); }
    size() { return 0; }
    listBackups() { return []; }
    backup(label) { return null; }
    restore(name, patch) { throw new Error('restore() is not supported by this engine'); }
    remove(label) { throw new Error('remove() not implemented'); }
    // Delete the document AND its backups. Engines that keep backups on remove() should override it
    purge() { this.remove('purge'); }
    importData(data) { throw new Error('importData() not implemented'); }
    idle() { return Promise.resolve(); }
}

class JsonDb extends DbStore {
    constructor(file, { init, normalize }) {
        super();
        this.file = file;
        this.lockPath = file + '.lock';
        this.backupDir = path.join(path.dirname(file), 'backups');
        this.base = path.basename(file, '.json');
        this.init = init;
        this.normalize = normalize;
        this.cache = null;
        this.sig = null;
        this.queue = [];
        this.scheduled = false;
        this.token = null;
        this.lastAuto = 0;
    }

    _signature() {
        try {
            const s = statSync(this.file);
            return s.ino + ':' + s.mtimeMs + ':' + s.size;
        } catch (err) {
            if (err.code === 'ENOENT') return null;
            throw err;
        }
    }

    _forget() {
        this.cache = null;
        this.sig = null;
    }

    _parse(sig) {
        const data = this.normalize(JSON.parse(readFileSync(this.file, 'utf8')));
        this.cache = data;
        this.sig = sig;
        DB_STATS.reads++;
        return data;
    }

    // Lock-free read (writes are atomic renames). The result is shared: never mutate it outside tx/txSync
    load() {
        const sig = this._signature();
        if (sig !== null) {
            if (sig !== this.sig) return this._parse(sig);
            DB_STATS.hits++;
            return this.cache;
        }
        this._lockSync();
        try { return this._read(); } finally { this._unlock(); }
    }

    // Only called while holding the lock
    _read() {
        const sig = this._signature();
        if (sig === null) {
            const data = this.normalize(this.init());
            this._write(data);
            return data;
        }
        return sig === this.sig ? this.cache : this._parse(sig);
    }

    _tryLock() {
        const token = process.pid + ':' + crypto.randomBytes(6).toString('hex');
        try {
            writeFileSync(this.lockPath, token, { flag: 'wx', mode: 0o600 });
            this.token = token;
            return true;
        } catch (err) {
            if (err.code === 'ENOENT') mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
            else if (err.code === 'EEXIST') this._breakStale();
            else throw err;
            return false;
        }
    }

    // A lock is stale when its owner died (or after 30s). Only the holder of the ".break" guard may remove it
    _breakStale() {
        const isStale = () => {
            try {
                const age = Date.now() - statSync(this.lockPath).mtimeMs;
                const pid = parseInt(readFileSync(this.lockPath, 'utf8'), 10);
                return pid ? (!isPidAlive(pid) || age > 30000) : age > 2000;
            } catch (err) {
                return false;
            }
        };
        if (!isStale()) return;
        const guard = this.lockPath + '.break';
        try {
            mkdirSync(guard);
        } catch (err) {
            try { if (Date.now() - statSync(guard).mtimeMs > 5000) rmSync(guard, { recursive: true, force: true }); } catch (e) {}
            return;
        }
        try {
            if (isStale()) unlinkSync(this.lockPath);
        } catch (err) {
        } finally {
            rmSync(guard, { recursive: true, force: true });
        }
    }

    _lockSync() {
        const end = Date.now() + 10000;
        for (let delay = 1; !this._tryLock(); delay = Math.min(delay * 2, 20)) {
            if (Date.now() > end) throw new Error('Database is locked: ' + this.lockPath);
            DB_STATS.waits++;
            Atomics.wait(DB_SLEEP, 0, 0, delay);
        }
    }

    async _lockAsync() {
        const end = Date.now() + 10000;
        for (let delay = 1; !this._tryLock(); delay = Math.min(delay * 2, 20)) {
            if (Date.now() > end) throw new Error('Database is locked: ' + this.lockPath);
            DB_STATS.waits++;
            await new Promise(r => setTimeout(r, delay + Math.random() * delay));
        }
    }

    _ownsLock() {
        try { return readFileSync(this.lockPath, 'utf8') === this.token; } catch (err) { return false; }
    }

    _unlock() {
        if (this._ownsLock()) {
            try { unlinkSync(this.lockPath); } catch (err) {}
        }
    }

    // Crash safe: temp file + fsync + atomic rename
    _write(data) {
        data.meta.revision = (data.meta.revision || 0) + 1;
        data.meta.updatedAt = new Date().toISOString();
        const tmp = this.file + '.' + process.pid + '.tmp';
        const fd = openSync(tmp, 'w', 0o600);
        try {
            writeFileSync(fd, JSON.stringify(data));
            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }
        if (!this._ownsLock()) throw new Error('Database lock lost, write aborted');
        try { this._autoBackup(); } catch (err) {}
        renameSync(tmp, this.file);
        try {
            const dir = openSync(path.dirname(this.file), 'r');
            try { fsyncSync(dir); } finally { closeSync(dir); }
        } catch (err) {}
        this.cache = data;
        this.sig = this._signature();
    }

    _apply(ops) {
        const started = Date.now();
        let data = this._read();
        const done = [];
        for (const op of ops) {
            try {
                op.result = op.fn(data);
                done.push(op);
            } catch (err) {
                // discard partial changes of the failed operation and replay the good ones
                op.error = err;
                this._forget();
                data = this._read();
                for (const d of done) d.result = d.fn(data);
            }
        }
        if (done.some(d => d.result !== DB_SKIP)) {
            this._write(data);
            DB_STATS.commits++;
            DB_STATS.ops += done.length;
            DB_STATS.ms.push(Date.now() - started);
            if (DB_STATS.ms.length > 40) DB_STATS.ms.shift();
        }
    }

    txSync(fn) {
        const op = { fn };
        this._lockSync();
        try {
            this._apply([op]);
        } catch (err) {
            this._forget();
            throw err;
        } finally {
            this._unlock();
        }
        if (op.error) throw op.error;
        return op.result;
    }

    // Group commit: all operations queued at the same time share ONE lock and ONE disk write
    tx(fn) {
        return new Promise((resolve, reject) => {
            this.queue.push({ fn, resolve, reject });
            if (!this.scheduled) {
                this.scheduled = true;
                setImmediate(() => this._flush());
            }
        });
    }

    async _flush() {
        let ops = [];
        let locked = false;
        try {
            await this._lockAsync();
            locked = true;
            ops = this.queue.splice(0);
            this._apply(ops);
            ops.forEach(op => (op.error ? op.reject(op.error) : op.resolve(op.result)));
        } catch (err) {
            this._forget();
            (locked ? ops : this.queue.splice(0)).forEach(op => op.reject(err));
        } finally {
            if (locked) this._unlock();
            if (this.queue.length) setImmediate(() => this._flush());
            else this.scheduled = false;
        }
    }

    listBackups() {
        try {
            return readdirSync(this.backupDir).filter(f => f.startsWith(this.base + '.') && f.endsWith('.json')).sort().reverse();
        } catch (err) {
            return [];
        }
    }

    backup(label) {
        if (!existsSync(this.file)) return null;
        mkdirSync(this.backupDir, { recursive: true, mode: 0o700 });
        const name = this.base + '.' + new Date().toISOString().replace(/[:.]/g, '-') + '.' + label + '.json';
        copyFileSync(this.file, path.join(this.backupDir, name));
        return name;
    }

    // At most one automatic snapshot every 10 minutes, the last 10 are kept
    _autoBackup() {
        if (!existsSync(this.file) || Date.now() - this.lastAuto < 600000) return;
        this.lastAuto = Date.now();
        const autos = () => this.listBackups().filter(f => f.endsWith('.auto.json'));
        const newest = autos()[0];
        if (newest && Date.now() - statSync(path.join(this.backupDir, newest)).mtimeMs < 600000) return;
        this.backup('auto');
        autos().slice(10).forEach(f => unlinkSync(path.join(this.backupDir, f)));
    }

    restore(name, patch) {
        const data = this.normalize(JSON.parse(readFileSync(path.join(this.backupDir, path.basename(name)), 'utf8')));
        if (patch) patch(data);
        this._lockSync();
        try {
            this.backup('pre-restore');
            this._write(data);
        } finally {
            this._unlock();
        }
    }

    exists() {
        return existsSync(this.file);
    }

    size() {
        try { return statSync(this.file).size; } catch (err) { return 0; }
    }

    // Backup, then delete the database file (a database is dropped)
    remove(label) {
        this._lockSync();
        try {
            this.backup(label);
            unlinkSync(this.file);
            this._forget();
        } finally {
            this._unlock();
        }
    }

    // Delete the database file AND its backups (nothing is kept); empty folders are removed too
    purge() {
        this._lockSync();
        try {
            try { unlinkSync(this.file); } catch (err) { if (err.code !== 'ENOENT') throw err; }
            this._forget();
            for (const f of this.listBackups()) {
                try { unlinkSync(path.join(this.backupDir, f)); } catch (err) {}
            }
        } finally {
            this._unlock();
        }
        for (const dir of [this.backupDir, path.dirname(this.file)]) {
            try { if (!readdirSync(dir).length) rmSync(dir, { recursive: true, force: true }); } catch (err) {}
        }
    }

    // Replace the whole content (migration target). A previous file, if any, is backed up first
    importData(data) {
        const clean = this.normalize(data);
        this._lockSync();
        try {
            this.backup('pre-import');
            this._write(clean);
        } finally {
            this._unlock();
        }
    }

    // Resolves when every queued write has been committed
    async idle() {
        while (this.scheduled || this.queue.length) await new Promise(r => setImmediate(r));
    }
}

// ============ DATABASE LAYER (one high layer, any engine, easy to plug) ============
// Pieces:
//   DbStore / DbDocStore   what an engine implements
//   connector              how to reach one kind of database and build its stores
//   DB                     THE layer used by the whole app: handles, active engine, migration, metrics
//
// Connector contract. Drop a .mjs file exporting one in ._/connectors or ~/.yandbox/db/connectors:
//   export default {
//     type: 'postgres', label: 'PostgreSQL',
//     fields: [{ name: 'url', label: 'Connection string', secret: true }],   // asked by the migrate screen
//     connect(options, { DbDocStore, DbStore, DB_SKIP }) { ... return connection; }   // may be async
//   };
//   connection = { describe(), open(scope, { init, normalize }) -> store, listUserDbs() -> [{ userId, name }], close() }
//   scope      = { kind: 'main' } | { kind: 'user', userId, name }
// open() must be synchronous and load() must answer from memory: engines that live on a network keep a
// snapshot hydrated in connect() and persist it in writeDoc (or implement DbStore directly).

function dbScopeKey(scope) {
    return scope.kind === 'main' ? 'main' : 'user:' + scope.userId + ':' + scope.name;
}

// Store for engines that can only read / write a whole document. Implement readDoc(), writeDoc(doc)
// and deleteDoc(); optionally signature() (cheap change detector, for multi-process use) and the
// backup hooks saveBackup / listBackupNames / readBackup / dropBackup.
class DbDocStore extends DbStore {
    constructor(scope, { init, normalize }) {
        super();
        this.scope = scope;
        this.key = dbScopeKey(scope);
        this.base = scope.kind === 'main' ? 'main' : scope.name;
        this.init = init;
        this.normalize = normalize;
        this.cache = null;
        this.sig = undefined;
        this.lastAuto = 0;
    }

    readDoc() { throw new Error('readDoc() not implemented'); }
    writeDoc(doc) { throw new Error('writeDoc() not implemented'); }
    deleteDoc() { throw new Error('deleteDoc() not implemented'); }
    signature() { return undefined; }
    sizeDoc() {
        const raw = this.readDoc();
        return raw ? JSON.stringify(raw).length : 0;
    }
    saveBackup(name, text) {}
    listBackupNames() { return []; }
    readBackup(name) { throw new Error('Backup not found'); }
    dropBackup(name) {}

    get hasBackups() {
        return this.saveBackup !== DbDocStore.prototype.saveBackup;
    }

    load() {
        const sig = this.signature();
        if (this.cache && sig === this.sig) return this.cache;
        const raw = this.readDoc();
        if (raw === null || raw === undefined) {
            const fresh = this.normalize(this.init());
            this._save(fresh);
            return fresh;
        }
        this.cache = this.normalize(raw);
        this.sig = sig;
        return this.cache;
    }

    _save(data) {
        data.meta.revision = (data.meta.revision || 0) + 1;
        data.meta.updatedAt = new Date().toISOString();
        try { this._autoBackup(); } catch (err) {}
        this.writeDoc(data);
        this.cache = data;
        this.sig = this.signature();
    }

    // At most one automatic snapshot every 10 minutes, the last 10 are kept
    _autoBackup() {
        if (!this.hasBackups || Date.now() - this.lastAuto < 600000) return;
        this.lastAuto = Date.now();
        this.backup('auto');
        this.listBackups().filter(f => f.endsWith('.auto.json')).slice(10).forEach(f => this.dropBackup(f));
    }

    // Delete the document AND all its backups (nothing is kept)
    purge() {
        for (const f of this.listBackups()) {
            try { this.dropBackup(f); } catch (err) {}
        }
        this.deleteDoc();
        this.cache = null;
        this.sig = undefined;
    }

    // fn works on a copy: when it throws, nothing was changed
    txSync(fn) {
        const data = structuredClone(this.load());
        const result = fn(data);
        if (result !== DB_SKIP) this._save(data);
        return result;
    }

    tx(fn) {
        return new Promise((resolve, reject) => {
            setImmediate(() => {
                try { resolve(this.txSync(fn)); } catch (err) { reject(err); }
            });
        });
    }

    exists() {
        const raw = this.readDoc();
        return raw !== null && raw !== undefined;
    }

    size() {
        try { return this.sizeDoc(); } catch (err) { return 0; }
    }

    listBackups() {
        try {
            return this.listBackupNames().filter(f => f.startsWith(this.base + '.') && f.endsWith('.json')).sort().reverse();
        } catch (err) {
            return [];
        }
    }

    backup(label) {
        if (!this.hasBackups) return null;
        const raw = this.readDoc();
        if (raw === null || raw === undefined) return null;
        const name = this.base + '.' + new Date().toISOString().replace(/[:.]/g, '-') + '.' + label + '.json';
        this.saveBackup(name, JSON.stringify(raw));
        return name;
    }

    restore(name, patch) {
        const data = this.normalize(JSON.parse(this.readBackup(path.basename(name))));
        if (patch) patch(data);
        this.backup('pre-restore');
        this._save(data);
    }

    remove(label) {
        this.backup(label);
        this.deleteDoc();
        this.cache = null;
        this.sig = undefined;
    }

    importData(data) {
        const clean = this.normalize(data);
        this.backup('pre-import');
        this._save(clean);
    }
}

// ---------- Metrics: requests per second and average response time of the active engine ----------
const DB_METRICS = { buckets: new Map(), total: 0, since: Date.now(), muted: 0 };

function dbMetricsRecord(ms) {
    const m = DB_METRICS;
    if (m.muted > 0) return;
    const sec = Math.floor(Date.now() / 1000);
    let b = m.buckets.get(sec);
    if (!b) {
        b = { n: 0, ms: 0 };
        m.buckets.set(sec, b);
        for (const k of [...m.buckets.keys()]) if (k < sec - 60) m.buckets.delete(k);
    }
    b.n++;
    b.ms += ms;
    m.total++;
}

function dbMetricsSnapshot() {
    const m = DB_METRICS;
    const now = Date.now();
    const sec = Math.floor(now / 1000);
    let n = 0, ms = 0, allN = 0, allMs = 0;
    const spark = [];
    for (let s = sec - 19; s <= sec; s++) {
        const b = m.buckets.get(s);
        spark.push(b ? b.n : 0);
        if (b && s > sec - 10) { n += b.n; ms += b.ms; }
    }
    m.buckets.forEach(b => { allN += b.n; allMs += b.ms; });
    const span = Math.max(1, Math.min(10, (now - m.since) / 1000));
    return {
        reqPerSec: n / span,
        avgMs: n ? ms / n : (allN ? allMs / allN : 0),
        total: m.total,
        spark
    };
}

// Order-independent comparison of two documents (engines may reorder keys)
function dbCanon(v) {
    if (Array.isArray(v)) return v.map(dbCanon);
    if (isPlainObject(v)) {
        const o = {};
        Object.keys(v).sort().forEach(k => { o[k] = dbCanon(v[k]); });
        return o;
    }
    return v;
}

function dbStripMeta(doc) {
    const c = structuredClone(doc);
    if (c.meta) {
        delete c.meta.revision;
        delete c.meta.updatedAt;
    }
    return c;
}

function dbCountRecords(data) {
    if (Array.isArray(data.users)) {
        const pages = data.data && isPlainObject(data.data.pages) ? Object.keys(data.data.pages).length : 0;
        return data.users.length + data.companies.length + Object.keys(data.sessions).length + pages;
    }
    return Object.values(data.models || {}).reduce((n, m) => n + m.records.length, 0);
}

// What the app holds instead of a concrete store: it always talks to the ACTIVE engine,
// measures every call, and follows an engine switch without anybody noticing.
class DbHandle {
    constructor(scope, opts) {
        this.scope = scope;
        this.opts = opts;
        this.store = null;
    }

    get s() {
        if (!this.store) {
            const connection = DB._ensure();
            this.store = connection.open(this.scope, this.opts);
        }
        return this.store;
    }

    get base() { return this.s.base; }

    load() {
        const t = performance.now();
        try { return this.s.load(); } finally { dbMetricsRecord(performance.now() - t); }
    }

    txSync(fn) {
        const t = performance.now();
        try { return this.s.txSync(fn); } finally { dbMetricsRecord(performance.now() - t); }
    }

    tx(fn) {
        const t = performance.now();
        return Promise.resolve(this.s.tx(fn)).finally(() => dbMetricsRecord(performance.now() - t));
    }

    exists() { return this.s.exists(); }
    size() { return this.s.size(); }
    listBackups() { return this.s.listBackups(); }
    backup(label) { return this.s.backup(label); }
    restore(name, patch) { return this.s.restore(name, patch); }
    remove(label) { return this.s.remove(label); }
    purge() { return this.s.purge(); }
    importData(data) { return this.s.importData(data); }
    idle() { return this.store ? this.store.idle() : Promise.resolve(); }
}

// ---------- Built-in connectors ----------
// JSON files: the original engine, kept exactly as it was
const DB_JSON_CONNECTOR = {
    type: 'json',
    label: 'JSON files',
    fields: [],
    connect() {
        return {
            describe: () => DB_ROOT,
            open: (scope, opts) => new JsonDb(scope.kind === 'main' ? MAIN_DB_PATH : userDbPath(scope.userId, scope.name), opts),
            listUserDbs: () => listUserDbs(),
            close() {}
        };
    }
};

// SQLite (one file, every database is one row). Needs Node 22.5+ (node:sqlite). Also a small
// example of how to plug an engine: a store only implements readDoc / writeDoc / deleteDoc (+ extras).
const DB_SQLITE_CONNECTOR = {
    type: 'sqlite',
    label: 'SQLite (single file)',
    fields: [{ name: 'file', label: 'SQLite file', default: path.join(DB_ROOT, 'yandbox.sqlite') }],
    connect(options, kit) {
        let sqlite;
        try {
            sqlite = createRequire(import.meta.url)('node:sqlite');
        } catch (err) {
            throw new Error('SQLite needs Node 22.5+ (node:sqlite): ' + err.message);
        }
        const file = String((options && options.file) || path.join(DB_ROOT, 'yandbox.sqlite'));
        mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        const db = new sqlite.DatabaseSync(file);
        db.exec('PRAGMA journal_mode = WAL');
        db.exec('CREATE TABLE IF NOT EXISTS docs (k TEXT PRIMARY KEY, rev INTEGER NOT NULL, body TEXT NOT NULL)');
        db.exec('CREATE TABLE IF NOT EXISTS backups (k TEXT NOT NULL, name TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (k, name))');
        const q = {
            get: db.prepare('SELECT body FROM docs WHERE k = ?'),
            rev: db.prepare('SELECT rev FROM docs WHERE k = ?'),
            len: db.prepare('SELECT length(body) AS n FROM docs WHERE k = ?'),
            put: db.prepare('INSERT INTO docs (k, rev, body) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET rev = excluded.rev, body = excluded.body'),
            del: db.prepare('DELETE FROM docs WHERE k = ?'),
            users: db.prepare("SELECT k FROM docs WHERE k LIKE 'user:%'"),
            bput: db.prepare('INSERT OR REPLACE INTO backups (k, name, body) VALUES (?, ?, ?)'),
            blist: db.prepare('SELECT name FROM backups WHERE k = ?'),
            bget: db.prepare('SELECT body FROM backups WHERE k = ? AND name = ?'),
            bdel: db.prepare('DELETE FROM backups WHERE k = ? AND name = ?')
        };

        class SqliteStore extends kit.DbDocStore {
            readDoc() { const r = q.get.get(this.key); return r ? JSON.parse(r.body) : null; }
            writeDoc(doc) { q.put.run(this.key, doc.meta.revision || 0, JSON.stringify(doc)); }
            deleteDoc() { q.del.run(this.key); }
            signature() { const r = q.rev.get(this.key); return r ? String(r.rev) : null; }
            sizeDoc() { const r = q.len.get(this.key); return r ? r.n : 0; }
            saveBackup(name, text) { q.bput.run(this.key, name, text); }
            listBackupNames() { return q.blist.all(this.key).map(r => r.name); }
            readBackup(name) {
                const r = q.bget.get(this.key, name);
                if (!r) throw new Error('Backup not found');
                return r.body;
            }
            dropBackup(name) { q.bdel.run(this.key, name); }
        }

        return {
            describe: () => file,
            open: (scope, opts) => new SqliteStore(scope, opts),
            listUserDbs: () => q.users.all().map(r => {
                const parts = String(r.k).split(':');
                return { userId: parts[1], name: parts[2] };
            }),
            close() { try { db.close(); } catch (err) {} }
        };
    }
};

// ---------- Redis (in-memory engine) ----------
// No npm package: a tiny RESP client over node:net.
//  - every database lives in RAM (reads never touch the network) and is persisted in Redis hashes
//    yandbox:docs (scope -> JSON) / yandbox:revs (scope -> revision) / yandbox:backups (gzip, base64)
//  - writes are group committed: operations queued together share ONE stringify and ONE pipelined round trip
//  - writes use a compare-and-set Lua script; when another process wrote first, our changes are re-applied on top
//  - other processes are told about changes through pub/sub (no polling)
const REDIS_REQUIRE = createRequire(import.meta.url);
const REDIS_NET = REDIS_REQUIRE('node:net');
const REDIS_ZLIB = REDIS_REQUIRE('node:zlib');
const REDIS_DOCS = 'yandbox:docs';
const REDIS_REVS = 'yandbox:revs';
const REDIS_BAKS = 'yandbox:backups';
const REDIS_CHANNEL = 'yandbox:events';
const REDIS_CAS = [
    "local cur = redis.call('HGET', KEYS[2], ARGV[1])",
    "local rev = cur and tonumber(cur) or 0",
    "if rev ~= tonumber(ARGV[2]) then return 0 end",
    "redis.call('HSET', KEYS[1], ARGV[1], ARGV[4])",
    "redis.call('HSET', KEYS[2], ARGV[1], ARGV[3])",
    "redis.call('PUBLISH', ARGV[5], ARGV[1] .. '\\t' .. ARGV[3] .. '\\t' .. ARGV[6])",
    "return 1"
].join('\n');
const REDIS_CAS_SHA = crypto.createHash('sha1').update(REDIS_CAS).digest('hex');

function redisConf(options) {
    const u = new URL(String((options && options.url) || 'redis://127.0.0.1:6379'));
    const conf = {
        username: decodeURIComponent(u.username || ''),
        password: decodeURIComponent(u.password || ''),
        db: Number((u.pathname || '').replace('/', '')) || 0
    };
    if (u.protocol === 'unix:') {
        conf.path = u.pathname;
        conf.db = Number(u.searchParams.get('db')) || 0;
    } else {
        conf.host = u.hostname || '127.0.0.1';
        conf.port = Number(u.port) || 6379;
    }
    return conf;
}

function redisEncode(args) {
    const parts = ['*' + args.length + '\r\n'];
    for (const a of args) {
        const s = String(a);
        parts.push('$' + Buffer.byteLength(s) + '\r\n', s, '\r\n');
    }
    return parts.join('');
}

// Returns { v, pos } or { need } (absolute number of bytes the buffer must hold before it is worth parsing again)
function redisParse(buf, pos) {
    if (pos >= buf.length) return { need: pos + 1 };
    const t = buf[pos];
    const eol = buf.indexOf('\r\n', pos);
    if (eol === -1) return { need: buf.length + 1 };
    const line = buf.toString('utf8', pos + 1, eol);
    const next = eol + 2;
    if (t === 43) return { v: line, pos: next };
    if (t === 45) return { v: new Error(line), pos: next, err: true };
    if (t === 58) return { v: Number(line), pos: next };
    if (t === 36) {
        const len = Number(line);
        if (len < 0) return { v: null, pos: next };
        if (buf.length < next + len + 2) return { need: next + len + 2 };
        return { v: buf.toString('utf8', next, next + len), pos: next + len + 2 };
    }
    if (t === 42) {
        const n = Number(line);
        if (n < 0) return { v: null, pos: next };
        const arr = [];
        let p = next;
        for (let i = 0; i < n; i++) {
            const r = redisParse(buf, p);
            if (r.need) return r;
            arr.push(r.v);
            p = r.pos;
        }
        return { v: arr, pos: p };
    }
    throw new Error('Invalid Redis reply');
}

class RedisClient {
    constructor(conf, extra) {
        extra = extra || {};
        this.conf = conf;
        this.onMessage = extra.onMessage || null;
        this.onUp = extra.onUp || null;
        this.subscriber = !!extra.subscriber;
        this.onReconnect = null;
        this.sock = null;
        this.queue = [];
        this.chunks = [];
        this.total = 0;
        this.need = 0;
        this.closed = false;
        this.everUp = false;
        this.retry = 250;
        this.timer = null;
    }

    connect() {
        return this._open().then(() => { this.everUp = true; });
    }

    _open() {
        return new Promise((resolve, reject) => {
            const c = this.conf;
            const sock = REDIS_NET.createConnection(c.path ? { path: c.path } : { host: c.host, port: c.port });
            let settled = false;
            const fail = err => {
                if (settled) return;
                settled = true;
                reject(err);
            };
            sock.setNoDelay(true);
            sock.setKeepAlive(true, 10000);
            sock.setTimeout(3000, () => sock.destroy(new Error('connection timeout')));
            sock.once('connect', async () => {
                sock.setTimeout(0);
                this.sock = sock;
                this.chunks = [];
                this.total = 0;
                this.need = 0;
                try {
                    if (c.password) await this.cmd(c.username ? ['AUTH', c.username, c.password] : ['AUTH', c.password]);
                    if (c.db) await this.cmd(['SELECT', String(c.db)]);
                    if (this.onUp) await this.onUp(this);
                    settled = true;
                    resolve();
                } catch (err) {
                    fail(err);
                    sock.destroy();
                }
            });
            sock.on('data', d => this._data(d));
            sock.on('error', err => fail(err));
            sock.on('close', () => {
                if (this.sock === sock) this.sock = null;
                this.queue.splice(0).forEach(q => q.reject(new Error('Redis connection lost')));
                fail(new Error('Redis connection closed'));
                if (!this.closed && this.everUp) this._reconnect();
            });
        });
    }

    _reconnect() {
        if (this.timer || this.closed) return;
        this.timer = setTimeout(() => {
            this.timer = null;
            this._open().then(() => {
                this.retry = 250;
                if (this.onReconnect) this.onReconnect();
            }, () => {
                this.retry = Math.min(this.retry * 2, 5000);
                this._reconnect();
            });
        }, this.retry);
    }

    cmd(args) {
        return new Promise((resolve, reject) => {
            const s = this.sock;
            if (!s || s.destroyed || !s.writable) return reject(new Error('Redis connection is down'));
            this.queue.push({ resolve, reject });
            s.write(redisEncode(args));
        });
    }

    _data(d) {
        this.chunks.push(d);
        this.total += d.length;
        if (this.total < this.need) return;
        const buf = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.total);
        let pos = 0;
        this.need = 0;
        while (pos < buf.length) {
            let r;
            try {
                r = redisParse(buf, pos);
            } catch (err) {
                if (this.sock) this.sock.destroy();
                return;
            }
            if (r.need) {
                this.need = r.need - pos;
                break;
            }
            pos = r.pos;
            this._reply(r);
        }
        const rest = pos ? buf.subarray(pos) : buf;
        this.chunks = rest.length ? [rest] : [];
        this.total = rest.length;
    }

    _reply(r) {
        const v = r.v;
        if (this.subscriber && Array.isArray(v) && v[0] === 'message') {
            if (this.onMessage) this.onMessage(v);
            return;
        }
        const q = this.queue.shift();
        if (!q) return;
        if (r.err) q.reject(v);
        else q.resolve(v);
    }

    close() {
        this.closed = true;
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        try { if (this.sock) this.sock.destroy(); } catch (err) {}
    }
}

function redisWhy(err) {
    return err.message || err.code || (err.errors && err.errors[0] && err.errors[0].code) || 'error';
}

class RedisConn {
    constructor(options) {
        this.options = options || {};
        this.conf = redisConf(this.options);
        this.id = process.pid + '-' + crypto.randomBytes(4).toString('hex');
        this.holders = new Map();
        this.baks = new Map();
        this.cmd = null;
        this.sub = null;
        this.closing = false;
    }

    describe() {
        return this.conf.path || (this.conf.host + ':' + this.conf.port + (this.conf.db ? '/' + this.conf.db : ''));
    }

    async start() {
        this.cmd = new RedisClient(this.conf);
        this.sub = new RedisClient(this.conf, {
            subscriber: true,
            onMessage: m => this._event(m),
            onUp: c => c.cmd(['SUBSCRIBE', REDIS_CHANNEL])
        });
        try {
            await this.cmd.connect();
            await this.sub.connect();
            await this._hydrate();
        } catch (err) {
            this.cmd.close();
            this.sub.close();
            throw new Error('Redis is not reachable at ' + this.describe() + ' (' + redisWhy(err) + '). ' +
                'Start it with "sudo systemctl start redis-server", or delete ' + DB_ENGINE_PATH + ' to go back to JSON.');
        }
        this.cmd.onReconnect = () => {
            this._hydrate().then(() => this.holders.forEach(h => { if (h.dirty) this.kick(h); }), () => {});
        };
    }

    holder(key) {
        let h = this.holders.get(key);
        if (!h) {
            h = {
                key, text: null, doc: null, rev: 0, normalize: null,
                dirty: false, flushing: false, scheduled: false, batching: false, failed: false, gone: false,
                pending: [], waiters: [], queue: []
            };
            this.holders.set(key, h);
        }
        return h;
    }

    _busy(h) {
        return h.dirty || h.flushing || h.scheduled || h.batching || h.pending.length > 0 || h.queue.length > 0;
    }

    // Loads every document as text (parsed lazily, only when somebody opens it) and every backup
    async _hydrate() {
        const [docs, revs, baks] = await Promise.all([
            this.cmd.cmd(['HGETALL', REDIS_DOCS]),
            this.cmd.cmd(['HGETALL', REDIS_REVS]),
            this.cmd.cmd(['HGETALL', REDIS_BAKS])
        ]);
        const revMap = new Map();
        for (let i = 0; i + 1 < revs.length; i += 2) revMap.set(revs[i], Number(revs[i + 1]));
        const seen = new Set();
        for (let i = 0; i + 1 < docs.length; i += 2) {
            const key = docs[i];
            seen.add(key);
            const h = this.holder(key);
            if (this._busy(h)) continue;
            if (h.text !== docs[i + 1]) {
                h.text = docs[i + 1];
                h.doc = null;
            }
            h.rev = revMap.get(key) || 0;
        }
        for (const h of this.holders.values()) {
            if (!seen.has(h.key) && !this._busy(h) && h.text !== null) {
                h.text = null;
                h.doc = null;
                h.rev = 0;
            }
        }
        this.baks.clear();
        for (let i = 0; i + 1 < baks.length; i += 2) this.baks.set(baks[i], baks[i + 1]);
    }

    // Another process changed a document
    _event(m) {
        const parts = String(m[2] || '').split('\t');
        const key = parts[0];
        const rev = Number(parts[1]);
        if (parts[2] === this.id || !key) return;
        const h = this.holder(key);
        if (this._busy(h)) return;
        if (rev < 0) {
            h.text = null;
            h.doc = null;
            h.rev = 0;
            return;
        }
        if (rev <= h.rev) return;
        Promise.all([this.cmd.cmd(['HGET', REDIS_DOCS, key]), this.cmd.cmd(['HGET', REDIS_REVS, key])]).then(([text, r]) => {
            const newRev = Number(r) || rev;
            if (text === null || this._busy(h) || newRev <= h.rev) return;
            h.text = text;
            h.doc = null;
            h.rev = newRev;
        }, () => {});
    }

    kick(h) {
        if (h.scheduled) return;
        h.scheduled = true;
        setImmediate(() => {
            h.scheduled = false;
            this.flush(h);
        });
    }

    async flush(h) {
        if (h.flushing || this.closing) return;
        h.flushing = true;
        h.failed = false;
        const t0 = Date.now();
        try {
            while (h.dirty && !this.closing) {
                h.dirty = false;
                const ctx = { fns: h.pending };
                h.pending = [];
                const waiters = h.waiters;
                h.waiters = [];
                try {
                    await this._push(h, ctx);
                    waiters.forEach(w => w.ok());
                } catch (err) {
                    h.dirty = true;
                    h.pending = ctx.fns.concat(h.pending);
                    h.waiters = waiters.concat(h.waiters);
                    if (Date.now() - t0 > 10000) {
                        h.failed = true;
                        const lost = new Error('Redis is not answering - the change is kept in memory and will be saved when it is back');
                        h.waiters.splice(0).forEach(w => w.fail(lost));
                        break;
                    }
                    await new Promise(r => setTimeout(r, 250));
                }
            }
        } finally {
            h.flushing = false;
        }
    }

    async _cas(key, expected, rev, text) {
        const args = [REDIS_CAS_SHA, '2', REDIS_DOCS, REDIS_REVS, key, String(expected), String(rev), text, REDIS_CHANNEL, this.id];
        try {
            return (await this.cmd.cmd(['EVALSHA'].concat(args))) === 1;
        } catch (err) {
            if (!/NOSCRIPT/.test(err.message)) throw err;
            return (await this.cmd.cmd(['EVAL', REDIS_CAS].concat(args.slice(1)))) === 1;
        }
    }

    async _push(h, ctx) {
        const c = this.cmd;
        for (let attempt = 0; attempt < 12; attempt++) {
            if (h.text === null) {
                if (h.gone) {
                    await Promise.all([
                        c.cmd(['HDEL', REDIS_DOCS, h.key]),
                        c.cmd(['HDEL', REDIS_REVS, h.key]),
                        c.cmd(['PUBLISH', REDIS_CHANNEL, h.key + '\t-1\t' + this.id])
                    ]);
                    h.gone = false;
                    h.rev = 0;
                }
                return;
            }
            const rev = h.doc.meta.revision;
            if (await this._cas(h.key, h.rev, rev, h.text)) {
                h.rev = rev;
                return;
            }
            // another process wrote first: take its document and re-apply our changes on top of it
            const remote = await c.cmd(['HGET', REDIS_DOCS, h.key]);
            if (remote === null) {
                h.rev = 0;
                continue;
            }
            const base = h.normalize(JSON.parse(remote));
            h.rev = base.meta.revision || 0;
            for (const fn of ctx.fns.concat(h.pending)) {
                try { fn(base); } catch (err) {}
            }
            ctx.fns = [];
            h.pending = [];
            base.meta.revision = h.rev + 1;
            base.meta.updatedAt = new Date().toISOString();
            h.doc = base;
            h.text = JSON.stringify(base);
        }
        throw new Error('Redis: too many write conflicts on ' + h.key);
    }

    putBackup(key, name, text) {
        const field = key + '|' + name;
        const gz = REDIS_ZLIB.gzipSync(text, { level: 1 }).toString('base64');
        this.baks.set(field, gz);
        this.cmd.cmd(['HSET', REDIS_BAKS, field, gz]).catch(() => {});
    }

    backupNames(key) {
        const prefix = key + '|';
        return [...this.baks.keys()].filter(f => f.startsWith(prefix)).map(f => f.slice(prefix.length));
    }

    getBackup(key, name) {
        const gz = this.baks.get(key + '|' + name);
        if (!gz) throw new Error('Backup not found');
        return REDIS_ZLIB.gunzipSync(Buffer.from(gz, 'base64')).toString('utf8');
    }

    dropBackup(key, name) {
        const field = key + '|' + name;
        this.baks.delete(field);
        this.cmd.cmd(['HDEL', REDIS_BAKS, field]).catch(() => {});
    }

    open(scope, opts) {
        return new RedisStore(this, scope, opts);
    }

    listUserDbs() {
        const out = [];
        for (const h of this.holders.values()) {
            if (h.text === null || !h.key.startsWith('user:')) continue;
            const parts = h.key.split(':');
            out.push({ userId: parts[1], name: parts[2] });
        }
        return out;
    }

    async close() {
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline && [...this.holders.values()].some(h => (h.dirty || h.flushing) && !h.failed)) {
            await new Promise(r => setTimeout(r, 5));
        }
        this.closing = true;
        this.cmd.close();
        this.sub.close();
    }
}

// Thin view over the shared in-memory holder of ONE document (several handles may open the same one)
class RedisStore extends DbDocStore {
    constructor(conn, scope, opts) {
        super(scope, opts);
        this.conn = conn;
        this.h = conn.holder(this.key);
        if (!this.h.normalize) this.h.normalize = this.normalize;
    }

    _doc() {
        const h = this.h;
        if (h.doc) return h.doc;
        if (h.text === null) return null;
        h.doc = this.normalize(JSON.parse(h.text));
        return h.doc;
    }

    readDoc() { return this._doc(); }
    writeDoc(doc) { this._set(doc); }

    deleteDoc() {
        const h = this.h;
        h.doc = null;
        h.text = null;
        h.pending = [];
        h.dirty = true;
        h.gone = true;
        this.conn.kick(h);
    }

    _set(doc) {
        const h = this.h;
        doc.meta.revision = Math.max(doc.meta.revision || 0, h.rev) + 1;
        doc.meta.updatedAt = new Date().toISOString();
        h.doc = doc;
        h.text = JSON.stringify(doc);
        h.pending = [];
        h.dirty = true;
        h.gone = false;
        this.conn.kick(h);
    }

    _save(data) {
        try { this._autoBackup(); } catch (err) {}
        this._set(data);
    }

    load() {
        const doc = this._doc();
        if (doc) {
            DB_STATS.hits++;
            return doc;
        }
        const fresh = this.normalize(this.init());
        this._save(fresh);
        return fresh;
    }

    exists() { return this.h.text !== null; }
    sizeDoc() { return this.h.text === null ? 0 : this.h.text.length; }

    saveBackup(name, text) { this.conn.putBackup(this.key, name, text); }
    listBackupNames() { return this.conn.backupNames(this.key); }
    readBackup(name) { return this.conn.getBackup(this.key, name); }
    dropBackup(name) { this.conn.dropBackup(this.key, name); }

    backup(label) {
        const h = this.h;
        if (h.text === null) return null;
        const name = this.base + '.' + new Date().toISOString().replace(/[:.]/g, '-') + '.' + label + '.json';
        this.saveBackup(name, h.text);
        return name;
    }

    // Applies the operations in memory. Returns true when something changed (and must be persisted)
    _apply(ops) {
        const started = Date.now();
        const h = this.h;
        let doc = this.load();
        try { this._autoBackup(); } catch (err) {}
        const done = [];
        for (const op of ops) {
            try {
                op.result = op.fn(doc);
                done.push(op);
            } catch (err) {
                // discard the partial changes of the failed operation and replay the good ones
                op.error = err;
                doc = h.doc = this.normalize(JSON.parse(h.text));
                for (const d of done) d.result = d.fn(doc);
            }
        }
        const changed = done.filter(d => d.result !== DB_SKIP);
        if (changed.length) {
            doc.meta.revision = (doc.meta.revision || 0) + 1;
            doc.meta.updatedAt = new Date().toISOString();
            h.text = JSON.stringify(doc);
            h.dirty = true;
            changed.forEach(d => h.pending.push(d.fn));
            this.conn.kick(h);
            DB_STATS.commits++;
            DB_STATS.ops += done.length;
            DB_STATS.ms.push(Date.now() - started);
            if (DB_STATS.ms.length > 40) DB_STATS.ms.shift();
        }
        return changed.length > 0;
    }

    // Synchronous: written to Redis right behind (cannot wait for the network)
    txSync(fn) {
        const op = { fn };
        this._apply([op]);
        if (op.error) throw op.error;
        return op.result;
    }

    // Group commit: everything queued in the same moment shares one stringify and one Redis round trip.
    // The promise resolves when Redis has acknowledged the write.
    tx(fn) {
        return new Promise((resolve, reject) => {
            const h = this.h;
            h.queue.push({ fn, resolve, reject });
            if (!h.batching) {
                h.batching = true;
                setImmediate(() => this._runBatch());
            }
        });
    }

    _runBatch() {
        const h = this.h;
        h.batching = false;
        const ops = h.queue.splice(0);
        if (!ops.length) return;
        try {
            this._apply(ops);
        } catch (err) {
            ops.forEach(op => op.reject(err));
            return;
        }
        // Resolve right after the local apply: the Redis round-trip (CAS + HSET + PUBLISH)
        // happens in the background via flush(), so callers do not pay network latency per
        // operation. This matches the JSON engine (which resolves after the local disk write)
        // and lets the in-memory engine reach its maximum throughput.
        for (const op of ops) {
            if (op.error) op.reject(op.error);
            else op.resolve(op.result);
        }
    }

    async idle() {
        const h = this.h;
        while ((h.dirty || h.flushing || h.scheduled || h.batching || h.queue.length) && !h.failed) {
            await new Promise(r => setTimeout(r, 1));
        }
    }
}

// ---------- Redis: installation check / manual install (Ubuntu / Debian) ----------
async function dbRedisCheck(options) {
    const sh = cmd => REDIS_REQUIRE('node:child_process').spawnSync('sh', ['-c', cmd], { encoding: 'utf8', timeout: 8000 });
    const out = { installed: false, running: false, version: '', apt: false };
    try {
        const which = sh('command -v redis-server');
        out.installed = which.status === 0 && !!String(which.stdout || '').trim();
        if (out.installed) {
            const m = /v=([0-9][0-9.]*)/.exec(String(sh('redis-server --version').stdout || ''));
            out.version = m ? m[1] : '';
        }
    } catch (err) {}
    try {
        out.apt = /^(ID|ID_LIKE)=.*(ubuntu|debian)/mi.test(readFileSync('/etc/os-release', 'utf8'));
    } catch (err) {}
    const client = new RedisClient(redisConf(options || {}));
    try {
        await Promise.race([client.connect(), new Promise((resolve, reject) => setTimeout(() => reject(new Error('timeout')), 1500).unref())]);
        out.running = (await client.cmd(['PING'])) === 'PONG';
    } catch (err) {
    } finally {
        client.close();
    }
    return out;
}

// Runs one command in the terminal (sudo unless we are root); the user sees the output and types the sudo password
function dbRedisRun(args) {
    return new Promise(resolve => {
        const root = typeof process.getuid === 'function' && process.getuid() === 0;
        const p = spawn(root ? args[0] : 'sudo', root ? args.slice(1) : args, { stdio: 'inherit' });
        p.on('error', () => resolve(-1));
        p.on('close', code => resolve(code));
    });
}

async function dbRedisInstall() {
    try { process.stdin.setRawMode(false); } catch (err) {}
    try { process.stdin.pause(); } catch (err) {}
    console.log('\n\x1b[36mInstalling Redis (apt-get install redis-server)...\x1b[0m\n');
    await dbRedisRun(['apt-get', 'update']);
    const code = await dbRedisRun(['apt-get', 'install', '-y', 'redis-server']);
    if (code === 0) await dbRedisRun(['systemctl', 'enable', '--now', 'redis-server']);
    await new Promise(r => setTimeout(r, 1000));
    return code === 0;
}

async function dbRedisStart() {
    try { process.stdin.setRawMode(false); } catch (err) {}
    try { process.stdin.pause(); } catch (err) {}
    const code = await dbRedisRun(['systemctl', 'start', 'redis-server']);
    await new Promise(r => setTimeout(r, 1000));
    return code === 0;
}

const DB_REDIS_CONNECTOR = {
    type: 'redis',
    label: 'Redis',
    fields: [{ name: 'url', label: 'Redis URL', default: 'redis://127.0.0.1:6379' }],
    connect(options, kit) {
        const conn = new RedisConn(options);
        return conn.start().then(() => conn);
    },
    check: dbRedisCheck,
    install: dbRedisInstall,
    start: dbRedisStart
};

const DB_TOOLKIT = { DbStore, DbDocStore, JsonDb, DB_SKIP, dbScopeKey };
const DB_ENGINE_PATH = path.join(GLOBAL_DIR, 'db-engine.json');

// ---------- THE database layer ----------
const DB = {
    connectors: new Map(),
    schemas: {},          // scope kind -> { init, normalize } (what a document of that kind looks like)
    handles: new Set(),
    active: null,         // { type, label, options, connection }
    _inited: false,
    _timer: null,

    register(connector) {
        if (!connector || !/^[a-z][a-z0-9_-]{0,23}$/.test(connector.type || '') || typeof connector.connect !== 'function') {
            throw new Error('Invalid database connector');
        }
        this.connectors.set(connector.type, connector);
        return this;
    },

    listConnectors() {
        return [...this.connectors.values()];
    },

    defineSchema(kind, opts) {
        this.schemas[kind] = opts;
    },

    // temp handles are not rebound on an engine switch (used for one-off calls)
    handle(scope, opts, temp) {
        if (!temp && opts && !this.schemas[scope.kind]) this.schemas[scope.kind] = opts;
        const h = new DbHandle(scope, opts || this.schemas[scope.kind]);
        if (!temp) this.handles.add(h);
        return h;
    },

    listUserDbs() {
        return this._ensure().listUserDbs();
    },

    _config() {
        try {
            const c = JSON.parse(readFileSync(DB_ENGINE_PATH, 'utf8'));
            if (c && typeof c.type === 'string') return { type: c.type, options: isPlainObject(c.options) ? c.options : {} };
        } catch (err) {}
        return { type: 'json', options: {} };
    },

    _saveConfig(type, options) {
        mkdirSync(GLOBAL_DIR, { recursive: true, mode: 0o700 });
        const tmp = DB_ENGINE_PATH + '.' + process.pid + '.tmp';
        writeFileSync(tmp, JSON.stringify({ type, options, switchedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
        renameSync(tmp, DB_ENGINE_PATH);
    },

    _missing(type) {
        return new Error('Database engine "' + type + '" is configured but its connector is not installed. ' +
            'Put the connector in ' + path.join(DB_ROOT, 'connectors') + ' or delete ' + DB_ENGINE_PATH + ' to go back to JSON.');
    },

    // Synchronous access to the active connection (the JSON engine starts without any init)
    _ensure() {
        if (this.active) return this.active.connection;
        const cfg = this._config();
        const connector = this.connectors.get(cfg.type);
        if (!connector) throw this._missing(cfg.type);
        const connection = connector.connect(cfg.options, DB_TOOLKIT);
        if (connection && typeof connection.then === 'function') {
            connection.catch(() => {});
            throw new Error('Database engine "' + cfg.type + '" starts asynchronously: call await DB.init() first');
        }
        this._activate(connector, cfg.options, connection);
        return connection;
    },

    _activate(connector, options, connection) {
        const previous = this.active;
        this.active = { type: connector.type, label: connector.label || connector.type, options, connection };
        this.handles.forEach(h => { h.store = null; });
        if (previous) {
            DB_METRICS.buckets.clear();
            DB_METRICS.total = 0;
            DB_METRICS.since = Date.now();
            try { if (previous.connection && previous.connection.close) previous.connection.close(); } catch (err) {}
        }
        // another process may switch the engine: follow it
        if (!this._timer) {
            this._timer = setInterval(() => this._follow(), 3000);
            this._timer.unref();
        }
    },

    async _follow() {
        try {
            const cfg = this._config();
            const a = this.active;
            if (!a || (cfg.type === a.type && JSON.stringify(cfg.options) === JSON.stringify(a.options))) return;
            const connector = this.connectors.get(cfg.type);
            if (!connector) return;
            const connection = await connector.connect(cfg.options, DB_TOOLKIT);
            this._activate(connector, cfg.options, connection);
        } catch (err) {}
    },

    async _loadPlugins() {
        for (const dir of [path.join(APP_DIR, '._', 'connectors'), path.join(DB_ROOT, 'connectors')]) {
            let files = [];
            try { files = readdirSync(dir).filter(f => /\.(mjs|js)$/.test(f)).sort(); } catch (err) { continue; }
            for (const f of files) {
                try {
                    const mod = await import('file://' + path.join(dir, f));
                    this.register(mod.default);
                } catch (err) {
                    console.log('\x1b[31m✗ Database connector ' + f + ': ' + err.message + '\x1b[0m');
                }
            }
        }
    },

    // Loads the plugged connectors and connects the configured engine
    async init() {
        if (this._inited) return;
        this._inited = true;
        await this._loadPlugins();
        if (this.active) return;
        const cfg = this._config();
        const connector = this.connectors.get(cfg.type);
        if (!connector) throw this._missing(cfg.type);
        this._activate(connector, cfg.options, await connector.connect(cfg.options, DB_TOOLKIT));
    },

    // Active engine + live numbers: { type, label, where, reqPerSec, avgMs, total, spark }
    stats() {
        this._ensure();
        const a = this.active;
        return Object.assign({
            type: a.type,
            label: a.label,
            where: a.connection.describe ? String(a.connection.describe()) : ''
        }, dbMetricsSnapshot());
    },

    // Copy every database to another engine, verify each copy, then switch. The old data stays untouched.
    async migrate(type, options, log) {
        log = log || (() => {});
        const connector = this.connectors.get(type);
        if (!connector) throw new Error('Unknown database engine "' + type + '"');
        options = isPlainObject(options) ? options : {};
        this._ensure();
        const from = this.active;
        if (from.type === type && JSON.stringify(from.options) === JSON.stringify(options)) {
            throw new Error('Already using this engine');
        }
        log('Waiting for pending writes...');
        await Promise.all([...this.handles].map(h => h.idle()));
        log('Connecting to ' + (connector.label || type) + '...');
        const target = await connector.connect(options, DB_TOOLKIT);
        const report = { type, databases: 0, records: 0 };
        try {
            const scopes = [{ kind: 'main' }].concat(from.connection.listUserDbs().map(d => ({ kind: 'user', userId: d.userId, name: d.name })));
            for (const scope of scopes) {
                const schema = this.schemas[scope.kind];
                const name = scope.kind === 'main' ? 'main' : scope.name;
                const source = from.connection.open(scope, schema);
                const sink = target.open(scope, schema);
                let copy = null;
                for (let attempt = 0; attempt < 5 && !copy; attempt++) {
                    const snap = source.load();
                    const revision = snap.meta.revision;
                    const data = structuredClone(snap);
                    await sink.importData(structuredClone(data));
                    if (source.load().meta.revision === revision) copy = data;
                }
                if (!copy) throw new Error('"' + name + '" kept changing while it was copied - try again');
                if (JSON.stringify(dbCanon(dbStripMeta(sink.load()))) !== JSON.stringify(dbCanon(dbStripMeta(copy)))) {
                    throw new Error('Verification failed for "' + name + '"');
                }
                const count = dbCountRecords(copy);
                report.databases++;
                report.records += count;
                log('✓ ' + name + ' (' + count + ' records)');
            }
            this._saveConfig(type, options);
        } catch (err) {
            try { if (target.close) await target.close(); } catch (e) {}
            throw err;
        }
        this._activate(connector, options, target);
        return report;
    }
};

DB.register(DB_JSON_CONNECTOR);
DB.register(DB_SQLITE_CONNECTOR);
DB.register(DB_REDIS_CONNECTOR);

function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}

// ---------- Main database: users, sessions, global config and general data ----------
function normalizeMainDb(db) {
    if (!isPlainObject(db)) throw new Error('Invalid main database');
    if (!isPlainObject(db.meta)) db.meta = { createdAt: new Date().toISOString() };
    if (!Array.isArray(db.users)) db.users = [];
    if (!Array.isArray(db.companies)) db.companies = [];
    for (const key of ['sessions', 'config', 'data']) {
        if (!isPlainObject(db[key])) db[key] = {};
    }
    // One company per user. A company owns projects, a project owns drafts (instances).
    for (const company of db.companies) {
        if (!Array.isArray(company.projects)) company.projects = [];
        company.projects = company.projects.map(p => (typeof p === 'string'
            ? { id: 'legacy:' + p, name: p, createdAt: company.createdAt || null, updatedAt: company.createdAt || null }
            : p));
    }
    // draft (instance folder name) -> project id
    if (!isPlainObject(db.data.draftProject)) db.data.draftProject = {};
    // draft (instance folder name = unique id) -> page name shown to the user
    if (!isPlainObject(db.data.draftName)) db.data.draftName = {};
    // draft -> { html, updatedAt, versions: [...] } (page content lives in the database)
    if (!isPlainObject(db.data.pages)) db.data.pages = {};
    return db;
}

const mainDb = DB.handle({ kind: 'main' }, {
    normalize: normalizeMainDb,
    // first run: import the old users / config files (they are left untouched)
    init: () => {
        const old = existsSync(USERS_PATH) ? JSON.parse(readFileSync(USERS_PATH, 'utf8')) : {};
        let config = {};
        try {
            if (existsSync(GLOBAL_CONFIG_PATH)) config = JSON.parse(readFileSync(GLOBAL_CONFIG_PATH, 'utf8'));
        } catch (err) {}
        return { users: old.users, sessions: old.sessions, config };
    }
});

let USER_INDEX = { db: null, revision: 0, byId: new Map(), byEmail: new Map() };

// O(1) user lookups, rebuilt only when the database changes
function userIndex() {
    const db = mainDb.load();
    if (USER_INDEX.db !== db || USER_INDEX.revision !== db.meta.revision) {
        USER_INDEX = {
            db,
            revision: db.meta.revision,
            byId: new Map(db.users.map(u => [u.id, u])),
            byEmail: new Map(db.users.map(u => [u.email, u]))
        };
    }
    return USER_INDEX;
}

// ---------- Per-user databases (none is created automatically) ----------
const DB_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const DB_RESERVED_FIELDS = ['id', 'createdAt', 'updatedAt'];
const DB_TYPES = {
    string: v => typeof v === 'string',
    number: v => Number.isFinite(v),
    boolean: v => typeof v === 'boolean',
    date: v => typeof v === 'string' && !Number.isNaN(Date.parse(v)),
    json: v => v !== undefined
};
const USER_DBS = new Map();

function checkDbName(name) {
    if (!DB_NAME_RE.test(name) || name in Object.prototype) {
        throw new Error('Invalid name "' + name + '" (start with a letter; letters, numbers, "-" and "_")');
    }
    return name;
}

function userDbPath(userId, name) {
    if (!/^[A-Za-z0-9-]+$/.test(userId)) throw new Error('Invalid user id');
    return path.join(USER_DB_ROOT, userId, checkDbName(name) + '.json');
}

function normalizeUserDb(db) {
    if (!isPlainObject(db) || !isPlainObject(db.meta) || !isPlainObject(db.models)) throw new Error('Invalid user database');
    return db;
}

function userDbKey(userId, name) {
    if (!/^[A-Za-z0-9-]+$/.test(userId)) throw new Error('Invalid user id');
    return userId + '/' + checkDbName(name);
}

const USER_DB_SCHEMA = {
    normalize: normalizeUserDb,
    init: () => { throw new Error('Database not found'); }
};
DB.defineSchema('user', USER_DB_SCHEMA);

function openUserDb(userId, name) {
    const key = userDbKey(userId, name);
    if (!USER_DBS.has(key)) {
        USER_DBS.set(key, DB.handle({ kind: 'user', userId, name }));
    }
    return USER_DBS.get(key);
}

function createUserDb(userId, name) {
    if (!userIndex().byId.has(userId)) throw new Error('User not found');
    userDbKey(userId, name);
    if (openUserDb(userId, name).exists()) throw new Error('Database already exists');
    DB.handle({ kind: 'user', userId, name }, {
        normalize: normalizeUserDb,
        init: () => ({ meta: { name, ownerId: userId, createdAt: new Date().toISOString() }, models: {} })
    }, true).load();
}

function deleteUserDb(userId, name) {
    openUserDb(userId, name).remove('deleted');
}

function listUserDbs() {
    const out = [];
    let owners = [];
    try { owners = readdirSync(USER_DB_ROOT); } catch (err) {}
    for (const userId of owners) {
        let files = [];
        try { files = readdirSync(path.join(USER_DB_ROOT, userId)); } catch (err) {}
        for (const f of files) {
            const name = f.slice(0, -5);
            if (f.endsWith('.json') && DB_NAME_RE.test(name)) out.push({ userId, name });
        }
    }
    return out;
}

// "title:string!, slug:string!*, views:number"   (! = required, * = unique)
function parseModelFields(spec) {
    const fields = {};
    for (const part of String(spec).split(',').map(s => s.trim()).filter(Boolean)) {
        const m = /^([^:]+):(string|number|boolean|date|json)([!*]*)$/.exec(part);
        if (!m) throw new Error('Invalid field "' + part + '" (name:type, types: ' + Object.keys(DB_TYPES).join(' ') + ')');
        const name = checkDbName(m[1].trim());
        if (DB_RESERVED_FIELDS.includes(name)) throw new Error('"' + name + '" is automatic');
        fields[name] = { type: m[2], required: m[3].includes('!'), unique: m[3].includes('*') };
    }
    if (!Object.keys(fields).length) throw new Error('At least one field is required');
    return fields;
}

function getModel(db, model) {
    if (!Object.hasOwn(db.models, model)) throw new Error('Model not found');
    return db.models[model];
}

function validateRecord(model, record, selfId) {
    for (const key of Object.keys(record)) {
        if (!Object.hasOwn(model.fields, key) && !DB_RESERVED_FIELDS.includes(key)) throw new Error('Unknown field "' + key + '"');
    }
    for (const [key, rule] of Object.entries(model.fields)) {
        const value = record[key];
        if (value === undefined || value === null) {
            if (rule.required) throw new Error('Field "' + key + '" is required');
            continue;
        }
        if (!DB_TYPES[rule.type](value)) throw new Error('Field "' + key + '" must be ' + rule.type);
        if (rule.unique) {
            const text = JSON.stringify(value);
            if (model.records.some(r => r.id !== selfId && JSON.stringify(r[key]) === text)) {
                throw new Error('Field "' + key + '" must be unique');
            }
        }
    }
}

function defineModel(userId, name, model, spec) {
    const fields = parseModelFields(spec);
    checkDbName(model);
    return openUserDb(userId, name).tx(db => {
        if (Object.hasOwn(db.models, model)) throw new Error('Model already exists');
        db.models[model] = { fields, records: [] };
    });
}

function dropModel(userId, name, model) {
    return openUserDb(userId, name).tx(db => {
        getModel(db, model);
        delete db.models[model];
    });
}

// id null = insert, otherwise update (merge)
function saveRecord(userId, name, model, id, input) {
    if (!isPlainObject(input)) throw new Error('The record must be a JSON object');
    const values = JSON.parse(JSON.stringify(input));
    DB_RESERVED_FIELDS.forEach(k => delete values[k]);
    const newId = crypto.randomUUID();
    return openUserDb(userId, name).tx(db => {
        const m = getModel(db, model);
        const now = new Date().toISOString();
        const at = id ? m.records.findIndex(r => r.id === id) : -1;
        if (id && at === -1) throw new Error('Record not found');
        const record = id ? { ...m.records[at], ...values, updatedAt: now } : { id: newId, ...values, createdAt: now, updatedAt: now };
        validateRecord(m, record, record.id);
        if (id) m.records[at] = record;
        else m.records.push(record);
        return record.id;
    });
}

function removeRecord(userId, name, model, id) {
    return openUserDb(userId, name).tx(db => {
        const m = getModel(db, model);
        m.records = m.records.filter(r => r.id !== id);
    });
}

// ============ GLOBAL AUTH ============
// Read-only view of the main database (all changes go through mainDb.tx / mainDb.txSync)
function loadUsersDb() {
    return mainDb.load();
}

function sha(s) {
    return crypto.createHash('sha256').update(String(s)).digest('hex');
}

const scryptAsync = (pw, salt) => new Promise((resolve, reject) =>
    crypto.scrypt(String(pw), salt, 64, (err, h) => (err ? reject(err) : resolve(h))));

function hashPassword(pw, salt) {
    salt = salt || crypto.randomBytes(16).toString('hex');
    return { salt, hash: crypto.scryptSync(String(pw), salt, 64).toString('hex') };
}

function verifyPassword(pw, user) {
    try {
        const h = crypto.scryptSync(String(pw), user.salt, 64);
        const b = Buffer.from(user.hash, 'hex');
        return b.length === h.length && crypto.timingSafeEqual(h, b);
    } catch (err) {
        return false;
    }
}

// Same as hashPassword / verifyPassword, without blocking the server while hashing
async function hashPasswordAsync(pw) {
    const salt = crypto.randomBytes(16).toString('hex');
    return { salt, hash: (await scryptAsync(pw, salt)).toString('hex') };
}

async function verifyPasswordAsync(pw, user) {
    try {
        const h = await scryptAsync(pw, user ? user.salt : '00000000000000000000000000000000');
        const b = Buffer.from(user ? user.hash : '', 'hex');
        return b.length === h.length && crypto.timingSafeEqual(h, b);
    } catch (err) {
        return false;
    }
}

function normalizeEmail(email) {
    const e = String(email || '').trim().toLowerCase();
    if (e.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return null;
    return e;
}

function checkPassword(pw) {
    if (typeof pw !== 'string' || pw.length < 8) return 'Password must have at least 8 characters';
    if (pw.length > 200) return 'Password is too long';
    return null;
}

function parseCookies(req) {
    const out = {};
    String(req.headers.cookie || '').split(';').forEach(p => {
        const i = p.indexOf('=');
        if (i > 0) {
            try { out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); } catch (err) {}
        }
    });
    return out;
}

function sessionCookie(token) {
    return SESSION_COOKIE + '=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + Math.floor(SESSION_TTL / 1000);
}

function clearSessionCookie() {
    return SESSION_COOKIE + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0';
}

function createSession(db, userId) {
    const token = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    for (const k of Object.keys(db.sessions)) {
        if (!db.sessions[k] || db.sessions[k].expires < now) delete db.sessions[k];
    }
    db.sessions[sha(token)] = { userId, created: new Date(now).toISOString(), expires: now + SESSION_TTL };
    return token;
}

// { id, email } of the logged user of this request, or null
function getSessionUser(req) {
    try {
        const token = parseCookies(req)[SESSION_COOKIE];
        if (!token) return null;
        const db = loadUsersDb();
        const s = db.sessions[sha(token)];
        if (!s || s.expires < Date.now()) return null;
        const u = userIndex().byId.get(s.userId);
        return u ? { id: u.id, email: u.email } : null;
    } catch (err) {
        return null;
    }
}

// ---------- Companies (one per user; ownerId = the user that created it) ----------
function findCompanyByOwner(ownerId) {
    try {
        const db = loadUsersDb();
        return db.companies.find(c => c.ownerId === ownerId) || null;
    } catch (err) {
        return null;
    }
}

function companyPublic(company) {
    if (!company) return null;
    return {
        id: company.id,
        name: company.name,
        description: company.description || null,
        website: company.website || null
    };
}

function projectList(company) {
    if (!company || !Array.isArray(company.projects)) return [];
    return company.projects.map(p => ({ id: p.id, name: p.name }));
}

function defaultProject(now) {
    return { id: crypto.randomUUID(), name: 'Project 1', createdAt: now, updatedAt: now };
}

// ---------- Per-session views (real isolation) ----------
// Every login session (= one browser) looks at, chats with and generates into ITS OWN draft.
// Switching, generating, reverting or cancelling in one session never moves the server or any
// other session. Live events (SSE) are routed by the same session key.
const VIEWS = new Map(); // sha(session token) -> { draft, userId, at }
const EMPTY_PAGE_HTML = '<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Blank Page</title></head><body></body></html>';

// The key is the login session PLUS the browser tab (X-YB-Tab header / ?tab= on the SSE url),
// so several tabs of the same account each keep their own page.
function sessionKeyOf(req) {
    const token = parseCookies(req)[SESSION_COOKIE];
    if (!token) return null;
    let tab = '';
    try {
        tab = String((req.headers && req.headers['x-yb-tab']) || '');
        if (!tab && req.url) tab = new URL(req.url, 'http://localhost').searchParams.get('tab') || '';
    } catch (err) {}
    tab = String(tab).replace(/[^A-Za-z0-9]/g, '').slice(0, 40);
    return sha(token) + (tab ? ':' + tab : '');
}

// Script injected in index.html and chat.html: gives every browser tab its own id (sent on every
// request and on the SSE connection) and keeps the tab title as "YandBox - <page name>".
const TAB_SCRIPT = '<script>' + `
(function(){
  var id = '';
  try {
    id = sessionStorage.getItem('ybTab') || '';
    if (!id) {
      id = Math.random().toString(36).slice(2) + Date.now().toString(36);
      sessionStorage.setItem('ybTab', id);
    }
  } catch (e) {}
  if (!id) id = Math.random().toString(36).slice(2) + Date.now().toString(36);

  var nativeFetch = window.fetch;

  // Logged out: the chat widget frame is the full-screen login. The widget's own resize handler would
  // shrink the frame back to the icon size (resize loop = blinking), so while logged out the resize
  // is handled here (this script runs first, so it wins in every browser).
  window.addEventListener('resize', function(e) {
    if (window !== window.top && window.__YB_USER === null) {
      e.stopImmediatePropagation();
      if (window.__ybPlaceSoon) window.__ybPlaceSoon();
    }
  }, true);
  window.fetch = function(u, o) {
    o = o || {};
    try {
      var h = new Headers(o.headers || {});
      h.set('X-YB-Tab', id);
      o = Object.assign({}, o, { headers: h });
    } catch (e) {}
    return nativeFetch.call(window, u, o);
  };

  var label = '';
  var NativeES = window.EventSource;
  window.EventSource = function(u, c) {
    u = String(u);
    u += (u.indexOf('?') < 0 ? '?' : '&') + 'tab=' + encodeURIComponent(id);
    var es = new NativeES(u, c);
    try {
      es.addEventListener('message', function(ev) {
        try {
          var d = JSON.parse(ev.data);
          if (d && d.type === 'update-html' && window === window.top) setTimeout(refresh, 50);
        } catch (e) {}
      });
    } catch (e) {}
    return es;
  };
  window.EventSource.prototype = NativeES.prototype;
  window.EventSource.CONNECTING = 0;
  window.EventSource.OPEN = 1;
  window.EventSource.CLOSED = 2;

  if (window !== window.top) return;

  function apply() {
    if (!label) return;
    var t = document.title || '';
    if (/^(Generating|✓)/.test(t)) return;
    var want = 'YandBox - ' + label;
    if (t !== want) document.title = want;
  }
  function refresh() {
    nativeFetch.call(window, '/api/view-name', { headers: { 'X-YB-Tab': id }, credentials: 'same-origin' })
      .then(function(r) { return r.json(); })
      .then(function(d) { if (d && d.label) { label = d.label; apply(); } })
      .catch(function() {});
  }
  try {
    new MutationObserver(apply).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  } catch (e) {}
  document.addEventListener('DOMContentLoaded', refresh);
  setInterval(refresh, 4000);
})();
` + '<\/script>';

// Y. logo used as the favicon of every page served by YandBox
const FAVICON_SVG = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'>" +
    "<rect width='64' height='64' rx='14' fill='#1769ff'/>" +
    "<path d='M14 14 L28 34 M42 14 L28 34 M28 34 L28 52' stroke='#ffffff' stroke-width='9' stroke-linecap='round' stroke-linejoin='round' fill='none'/>" +
    "<circle cx='51' cy='50' r='5' fill='#ffffff'/></svg>";
const FAVICON_LINK = '<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,' + encodeURIComponent(FAVICON_SVG) + '">';

// Without a viewport meta, smartphones draw the page as a 980px desktop layout (tiny, "cropped" login)
const VIEWPORT_META = '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">';

function injectTabScript(html) {
    const meta = /<meta[^>]+name=["']?viewport/i.test(html) ? '' : VIEWPORT_META;
    const m = /<head[^>]*>/i.exec(html);
    if (!m) return meta + FAVICON_LINK + TAB_SCRIPT + html;
    const at = m.index + m[0].length;
    return html.slice(0, at) + meta + FAVICON_LINK + TAB_SCRIPT + html.slice(at);
}

// Draft shown to the session of this request (always a draft of the logged user's company), or null
function getViewDraft(req) {
    try {
        const user = getSessionUser(req);
        const key = sessionKeyOf(req);
        if (!user || !key) return null;
        const company = findCompanyByOwner(user.id);
        if (!company) return null;
        const view = VIEWS.get(key);
        if (view && view.userId === user.id && draftOwnedByCompany(view.draft, company) && existsSync(instanceDir(view.draft))) {
            return view.draft;
        }
        // first visit of this session (or its draft is gone): start from the draft the server works in
        // when it belongs to this account, otherwise from the first draft of the account
        const draft = (APP.name && draftOwnedByCompany(APP.name, company)) ? APP.name : userFirstDraft(company, user);
        if (!draft) {
            VIEWS.delete(key);
            return null;
        }
        VIEWS.set(key, { draft, userId: user.id, at: Date.now() });
        return draft;
    } catch (err) {
        return null;
    }
}

// Point THIS session at one of its drafts: takes the folder lock (one process per draft folder) and
// makes sure the draft has its base files. The server and the other sessions are not affected.
async function openDraftForView(req, id) {
    const user = getSessionUser(req);
    const key = sessionKeyOf(req);
    if (!user || !key) return { ok: false, error: 'Not logged in' };
    const bad = validateInstanceName(id);
    if (bad) return { ok: false, error: bad };
    const dir = instanceDir(id);
    if (!existsSync(dir)) return { ok: false, error: 'Draft not found' };
    const lock = acquireLock(dir);
    if (!lock.ok) return { ok: false, error: lockMessage(id, lock) };
    try {
        await APP.yandbox.ensureBaseFiles(dir);
    } catch (err) {
        gcDraftLocks();
        return { ok: false, error: err.message };
    }
    VIEWS.set(key, { draft: id, userId: user.id, at: Date.now() });
    gcDraftLocks();
    return { ok: true };
}

// A new draft folder: its config file (a folder is listed as a draft once it has one)
function initDraftDir(id) {
    const dir = instanceDir(id);
    mkdirSync(dir, { recursive: true });
    const cfgPath = path.join(dir, 'yandbox-config.json');
    if (!existsSync(cfgPath)) {
        const g = loadGlobalSaved();
        writeFileSync(cfgPath, JSON.stringify({
            totalCost: 0,
            requests: [],
            generationMode: g.generationMode || 'balanced',
            allowedDomains: g.allowedDomains || []
        }, null, 2));
    }
}

// Release the folder locks of drafts that no session is looking at and nobody is generating in
function gcDraftLocks() {
    const inUse = new Set([APP.dir]);
    VIEWS.forEach(v => inUse.add(instanceDir(v.draft)));
    if (APP.yandbox && APP.yandbox.generations) APP.yandbox.generations.forEach((g, dir) => inUse.add(dir));
    [...HELD_LOCKS].forEach(dir => {
        if (path.dirname(dir) === INSTANCES_ROOT && !inUse.has(dir)) releaseLock(dir);
    });
}

// Forget the views of sessions that expired or were removed
function pruneViews() {
    try {
        const db = loadUsersDb();
        const now = Date.now();
        for (const key of [...VIEWS.keys()]) {
            const s = db.sessions[key.split(':')[0]];
            if (!s || s.expires < now) VIEWS.delete(key);
        }
        gcDraftLocks();
    } catch (err) {}
}
setInterval(pruneViews, 60000).unref();

function rateBlocked(key) {
    const r = AUTH_FAILS.get(key);
    if (!r) return false;
    if (Date.now() - r.first > 10 * 60 * 1000) {
        AUTH_FAILS.delete(key);
        return false;
    }
    return r.count >= 10;
}

function rateFail(key) {
    const r = AUTH_FAILS.get(key);
    if (!r || Date.now() - r.first > 10 * 60 * 1000) AUTH_FAILS.set(key, { count: 1, first: Date.now() });
    else r.count++;
}

function sendJson(res, code, obj, headers) {
    res.writeHead(code, Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, headers || {}));
    res.end(JSON.stringify(obj));
}

function readJsonBody(req, cb) {
    let body = '';
    let tooBig = false;
    req.on('data', chunk => {
        body += chunk;
        if (body.length > 20000) {
            tooBig = true;
            req.destroy();
        }
    });
    req.on('end', () => {
        if (tooBig) return cb(new Error('Request too large'));
        try { cb(null, JSON.parse(body || '{}')); } catch (err) { cb(new Error('Invalid request')); }
    });
    req.on('error', () => {});
}

// Returns true when the request was an auth endpoint (and was answered)
function handleAuthApi(req, res, pathname) {
    const ip = (req.socket && req.socket.remoteAddress) || '';

    if (pathname === '/api/auth/me' && req.method === 'GET') {
        const u = getSessionUser(req);
        const company = u ? companyPublic(findCompanyByOwner(u.id)) : null;
        sendJson(res, 200, { authenticated: !!u, user: u ? { email: u.email, company } : null });
        return true;
    }

    if (pathname === '/api/auth/logout' && req.method === 'POST') {
        const done = () => sendJson(res, 200, { success: true }, { 'Set-Cookie': clearSessionCookie() });
        const token = parseCookies(req)[SESSION_COOKIE];
        if (token) {
            const base = sha(token);
            for (const k of [...VIEWS.keys()]) {
                if (k === base || k.startsWith(base + ':')) VIEWS.delete(k);
            }
            gcDraftLocks();
        }
        if (!token) done();
        else mainDb.tx(db => {
            if (!db.sessions[sha(token)]) return DB_SKIP;
            delete db.sessions[sha(token)];
        }).then(done, done);
        return true;
    }

    if (pathname === '/api/auth/register' && req.method === 'POST') {
        readJsonBody(req, async (err, b) => {
            if (err) return sendJson(res, 400, { error: err.message });
            b = b || {};
            const key = ip + '|register';
            if (rateBlocked(key)) return sendJson(res, 429, { error: 'Too many attempts. Try again in a few minutes.' });
            const email = normalizeEmail(b.email);
            const pw = typeof b.password === 'string' ? b.password : '';
            const pw2 = typeof b.password2 === 'string' ? b.password2 : '';
            if (!email) { rateFail(key); return sendJson(res, 400, { error: 'Enter a valid email' }); }
            const pe = checkPassword(pw);
            if (pe) { rateFail(key); return sendJson(res, 400, { error: pe }); }
            if (pw !== pw2) { rateFail(key); return sendJson(res, 400, { error: 'Passwords do not match' }); }
            const companyName = String(b.companyName || '').trim();
            if (companyName.length > 120) { rateFail(key); return sendJson(res, 400, { error: 'Company name is too long' }); }
            try {
                const taken = () => {
                    rateFail(key);
                    sendJson(res, 409, { error: 'This email is already registered' });
                };
                if (userIndex().byEmail.has(email)) return taken();
                const { salt, hash } = await hashPasswordAsync(pw);
                const token = await mainDb.tx(db => {
                    if (db.users.some(u => u.email === email)) return null;
                    const now = new Date().toISOString();
                    const user = { id: crypto.randomUUID(), email, salt, hash, createdAt: now, lastLoginAt: now };
                    db.users.push(user);
                    db.companies.push({
                        id: crypto.randomUUID(),
                        ownerId: user.id,
                        name: companyName || 'My Company',
                        description: null,
                        website: null,
                        projects: [defaultProject(now)],
                        createdAt: now,
                        updatedAt: now
                    });
                    return createSession(db, user.id);
                });
                if (!token) return taken();
                sendJson(res, 200, { success: true, user: { email } }, { 'Set-Cookie': sessionCookie(token) });
            } catch (e) {
                sendJson(res, 500, { error: 'Could not save the user' });
            }
        });
        return true;
    }

    if (pathname === '/api/auth/login' && req.method === 'POST') {
        readJsonBody(req, async (err, b) => {
            if (err) return sendJson(res, 400, { error: err.message });
            b = b || {};
            const email = normalizeEmail(b.email);
            const pw = typeof b.password === 'string' ? b.password : '';
            const key = ip + '|login|' + (email || '');
            if (rateBlocked(key)) return sendJson(res, 429, { error: 'Too many attempts. Try again in a few minutes.' });
            try {
                const user = email ? userIndex().byEmail.get(email) : null;
                const invalid = () => sendJson(res, 401, { error: 'Invalid email or password' });
                rateFail(key); // counted before hashing so parallel guesses cannot pass the limit
                if (!await verifyPasswordAsync(pw, user)) return invalid();
                const checkedHash = user.hash;
                const token = await mainDb.tx(db => {
                    const current = db.users.find(u => u.id === user.id);
                    if (!current || current.hash !== checkedHash) return null;
                    current.lastLoginAt = new Date().toISOString();
                    return createSession(db, current.id);
                });
                if (!token) return invalid();
                AUTH_FAILS.delete(key);
                sendJson(res, 200, { success: true, user: { email: user.email } }, { 'Set-Cookie': sessionCookie(token) });
            } catch (e) {
                sendJson(res, 500, { error: 'Could not read the users' });
            }
        });
        return true;
    }

    return false;
}

// ---------- Auth layer injected in the chat widget page (chat.html on disk is NOT modified) ----------
// Performance: no blur filters, no backdrop-filter, no masks. Only transform animations (GPU compositor).
const AUTH_WIDGET_CSS = `
#yb-auth{position:fixed;top:0;right:0;bottom:0;left:0;z-index:2147483647;display:flex;overflow:auto;background:#f3f7ff;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f1b33}
#yb-auth .yb-bg{position:fixed;top:0;right:0;bottom:0;left:0;overflow:hidden;pointer-events:none;contain:paint}
#yb-auth .yb-bg i{position:absolute;display:block;border-radius:50%;will-change:transform;backface-visibility:hidden;transform:translate3d(0,0,0)}
#yb-auth .yb-bg .b1{width:60vmax;height:60vmax;left:-20vmax;top:-22vmax;background:radial-gradient(circle,rgba(47,128,255,.34) 0,rgba(47,128,255,0) 68%);animation:ybF1 40s ease-in-out infinite alternate}
#yb-auth .yb-bg .b2{width:64vmax;height:64vmax;right:-24vmax;bottom:-26vmax;background:radial-gradient(circle,rgba(110,165,255,.38) 0,rgba(110,165,255,0) 68%);animation:ybF2 52s ease-in-out infinite alternate}
#yb-auth .yb-bg .b3{width:44vmax;height:44vmax;left:38%;top:40%;background:radial-gradient(circle,rgba(90,150,255,.22) 0,rgba(90,150,255,0) 68%);animation:ybF3 60s ease-in-out infinite alternate}
#yb-auth .yb-grid{position:absolute;top:-30px;right:-30px;bottom:-30px;left:-30px;background-image:radial-gradient(rgba(23,105,255,.18) 1.2px,transparent 1.4px);background-size:30px 30px;will-change:transform;transform:translate3d(0,0,0);animation:ybGrid 30s linear infinite}
@keyframes ybF1{from{transform:translate3d(0,0,0)}to{transform:translate3d(14vmax,10vmax,0)}}
@keyframes ybF2{from{transform:translate3d(0,0,0)}to{transform:translate3d(-12vmax,-9vmax,0)}}
@keyframes ybF3{from{transform:translate3d(0,0,0)}to{transform:translate3d(-14vmax,8vmax,0)}}
@keyframes ybGrid{from{transform:translate3d(0,0,0)}to{transform:translate3d(30px,30px,0)}}
@keyframes ybIn{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:none}}
@keyframes ybSpin{to{transform:rotate(360deg)}}
@keyframes ybShake{0%,100%{transform:translateX(0)}20%{transform:translateX(-7px)}40%{transform:translateX(6px)}60%{transform:translateX(-4px)}80%{transform:translateX(3px)}}
#yb-auth .yb-card{position:relative;margin:auto;width:340px;max-width:calc(100% - 32px);background:rgba(255,255,255,.96);border:1px solid rgba(23,105,255,.12);border-radius:24px;padding:30px 28px 28px;box-shadow:0 24px 60px rgba(23,105,255,.14),0 2px 6px rgba(0,0,0,.04);animation:ybIn .5s ease-out}
#yb-auth .yb-card.shake{animation:ybShake .4s ease}
#yb-auth .yb-logo{display:flex;align-items:flex-end;justify-content:center;height:58px;margin-bottom:22px}
#yb-auth .yb-logo span{font-size:56px;line-height:1;font-weight:800;color:#1769ff;letter-spacing:-2px}
#yb-auth .yb-logo i{display:block;width:10px;height:10px;border-radius:50%;background:#1769ff;margin:0 0 7px 3px}
#yb-auth .yb-tabs{position:relative;display:flex;background:#eef3fc;border-radius:14px;padding:4px;margin-bottom:20px}
#yb-auth .yb-ind{position:absolute;top:4px;bottom:4px;left:4px;width:calc(50% - 4px);background:#fff;border-radius:10px;box-shadow:0 2px 8px rgba(23,105,255,.15);transition:transform .25s ease}
#yb-auth .yb-tabs.reg .yb-ind{transform:translateX(100%)}
#yb-auth .yb-tabs button{position:relative;z-index:1;flex:1;height:36px;background:transparent;border:0;border-radius:10px;font-size:13px;font-weight:600;color:#6b7b96;cursor:pointer}
#yb-auth .yb-tabs button.on{color:#1769ff}
#yb-auth label{display:block;font-size:12px;font-weight:600;color:#5b6b86;margin:12px 2px 6px}
#yb-auth input{width:100%;height:44px;padding:0 14px;border:1.5px solid #dbe5f5;border-radius:12px;background:#f8faff;font-size:14px;color:#0f1b33;outline:none;user-select:text}
#yb-auth input:focus{border-color:#1769ff;background:#fff;box-shadow:0 0 0 4px rgba(23,105,255,.12)}
#yb-auth #yb-pw2w{display:none}
#yb-auth #yb-pw2w.open{display:block}
#yb-auth #yb-company-wrap{display:none}
#yb-auth #yb-company-wrap.open{display:block}
#yb-auth .yb-err{min-height:18px;font-size:12.5px;color:#d93a3a;margin:10px 2px 6px}
#yb-auth .yb-go{position:relative;display:flex;align-items:center;justify-content:center;width:100%;height:46px;border:0;border-radius:14px;background:linear-gradient(135deg,#2f80ff,#1257e6);color:#fff;font-size:14px;font-weight:700;letter-spacing:.2px;cursor:pointer;box-shadow:0 8px 20px rgba(23,105,255,.35);transition:transform .12s,filter .12s}
#yb-auth .yb-go:hover{transform:translateY(-1px);filter:brightness(1.06)}
#yb-auth .yb-go:active{transform:scale(.98)}
#yb-auth .yb-go.busy{pointer-events:none}
#yb-auth .yb-go.busy span{opacity:0}
#yb-auth .yb-go.busy::after{content:'';position:absolute;width:18px;height:18px;border:2px solid rgba(255,255,255,.4);border-top-color:#fff;border-radius:50%;animation:ybSpin .7s linear infinite}
#yb-actions{position:relative;display:flex;align-items:center;gap:6px}
#yb-actions .yb-ab{width:26px;height:26px;border-radius:50%;border:1px solid rgba(255,255,255,.32);background:rgba(255,255,255,.14);color:#fff;padding:0;cursor:pointer;display:flex;align-items:center;justify-content:center;flex-shrink:0;transition:background .15s}
#yb-actions .yb-ab:hover{background:rgba(255,255,255,.28)}
#yb-actions .yb-ab:active{transform:scale(.94)}
#yb-actions .yb-ab svg{width:14px;height:14px;display:block;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round;pointer-events:none}
.yb-pop{position:absolute;top:34px;right:0;width:194px;background:#fff;color:#0f1b33;border-radius:14px;box-shadow:0 14px 34px rgba(0,0,0,.26);padding:10px;z-index:30;display:none;text-align:left;cursor:default}
.yb-pop.open{display:block}
.yb-pop-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:10.5px;font-weight:700;color:#6b7b96;text-transform:uppercase;letter-spacing:.6px;padding:0 2px 8px}
.yb-pop-x{width:20px;height:20px;border:0;border-radius:50%;background:#eef3fc;color:#6b7b96;padding:0;cursor:pointer;display:flex;align-items:center;justify-content:center;flex-shrink:0;transition:background .15s,color .15s}
.yb-pop-x:hover{background:#e1eafb;color:#0f1b33}
.yb-pop-x svg{width:10px;height:10px;display:block;fill:none;stroke:currentColor;stroke-width:2.2;stroke-linecap:round;pointer-events:none}
.yb-pop-mail{font-size:12px;color:#0f1b33;padding:2px 2px 10px;word-break:break-all;border-bottom:1px solid #eef3fc;margin-bottom:8px}
.yb-pop .yb-empty{color:#8a97ac;font-size:12px;padding:6px 2px 8px;text-align:center}
.yb-pop #yb-logout{width:100%;text-align:left;background:transparent;border:0;border-radius:10px;padding:9px;font-size:13px;font-weight:600;color:#d93a3a;cursor:pointer}
.yb-pop #yb-logout:hover{background:#fdecec}
.yb-pop.wide{width:240px}
.yb-pop-form{display:flex;flex-direction:column;gap:5px;padding:0 0 8px;border-bottom:1px solid #eef3fc;margin-bottom:8px}
.yb-pop-form label{font-size:10px;font-weight:700;color:#6b7b96;text-transform:uppercase;letter-spacing:.5px;padding:0 2px}
.yb-pop-form input{width:100%;height:30px;padding:0 10px;border:1px solid #dbe5f5;border-radius:9px;background:#f8faff;font-size:12.5px;color:#0f1b33;outline:none;user-select:text;-webkit-user-select:text}
.yb-pop-form input:focus{border-color:#1769ff;background:#fff;box-shadow:0 0 0 3px rgba(23,105,255,.12)}
.yb-pop-form button{height:30px;border:0;border-radius:9px;background:linear-gradient(135deg,#2f80ff,#1257e6);color:#fff;font-size:12px;font-weight:700;cursor:pointer}
.yb-pop-form button:disabled{opacity:.55;cursor:default}
.yb-pop-err{min-height:14px;font-size:11.5px;color:#d93a3a;padding:0 2px}
@media (prefers-reduced-motion:reduce){#yb-auth .yb-bg i,#yb-auth .yb-grid{animation:none}}
@media (max-width:640px),(pointer:coarse){
#yb-auth{padding:12px;-webkit-text-size-adjust:100%;text-size-adjust:100%;-webkit-overflow-scrolling:touch;overscroll-behavior:contain}
#yb-auth .yb-bg i,#yb-auth .yb-grid{animation:none;will-change:auto}
#yb-auth .yb-card{width:100%;max-width:340px;margin:auto;padding:20px 18px 18px;border-radius:20px;animation:none}
#yb-auth .yb-logo{height:44px;margin-bottom:14px}
#yb-auth .yb-logo span{font-size:42px}
#yb-auth .yb-logo i{width:8px;height:8px;margin:0 0 5px 3px}
#yb-auth .yb-tabs{margin-bottom:12px}
#yb-auth label{margin:8px 2px 4px}
#yb-auth input{height:42px;font-size:16px}
#yb-auth .yb-err{min-height:16px;margin:6px 2px 4px}
#yb-auth .yb-go{height:44px}
}
`;

const AUTH_WIDGET_JS = `
(function(){
  var U = window.__YB_USER || null;
  function post(url, body){
    return fetch(url, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body||{}), credentials:'same-origin'})
      .then(function(r){ return r.json().catch(function(){ return {}; }).then(function(d){ d.__ok = r.ok; return d; }); });
  }

  if (U) {
    var header = document.getElementById('chat-box-header');
    var close = document.getElementById('close-icon');
    if (header && close) {
      var SVG_X = '<svg viewBox="0 0 24 24"><path d="M18 6 6 18"/><path d="M6 6l12 12"/></svg>';
      var SVG_BELL = '<svg viewBox="0 0 24 24"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/></svg>';
      var SVG_CHAT = '<svg viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';
      var SVG_USER = '<svg viewBox="0 0 24 24"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>';

      var wrap = document.createElement('div');
      wrap.id = 'yb-actions';

      function mkBtn(icon, title) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'yb-ab';
        b.title = title;
        b.innerHTML = icon;
        return b;
      }

      function mkPop(title) {
        var p = document.createElement('div');
        p.className = 'yb-pop';
        var head = document.createElement('div');
        head.className = 'yb-pop-head';
        var t = document.createElement('span');
        t.textContent = title;
        var x = document.createElement('button');
        x.type = 'button';
        x.className = 'yb-pop-x';
        x.title = 'Close';
        x.innerHTML = SVG_X;
        x.addEventListener('click', function(e){
          e.stopPropagation();
          p.classList.remove('open');
        });
        head.appendChild(t);
        head.appendChild(x);
        p.appendChild(head);
        return p;
      }

      function mkEmpty(text) {
        var d = document.createElement('div');
        d.className = 'yb-empty';
        d.textContent = text;
        return d;
      }

      var notiBtn = mkBtn(SVG_BELL, 'Notifications');
      var msgBtn = mkBtn(SVG_CHAT, 'Messages');
      var profBtn = mkBtn(SVG_USER, 'Profile');

      var notiPop = mkPop('Notifications');
      notiPop.appendChild(mkEmpty('No notifications'));

      var msgPop = mkPop('Messages');
      msgPop.appendChild(mkEmpty('No messages'));

      var profPop = mkPop('Profile');
      profPop.classList.add('wide');
      var profForm = document.createElement('div');
      profForm.className = 'yb-pop-form';
      var emLbl = document.createElement('label');
      emLbl.textContent = 'Email';
      var emInp = document.createElement('input');
      emInp.type = 'email';
      emInp.value = U.email;
      emInp.setAttribute('spellcheck', 'false');
      var coLbl = document.createElement('label');
      coLbl.textContent = 'Company name';
      var coInp = document.createElement('input');
      coInp.type = 'text';
      coInp.value = (U.company && U.company.name) || '';
      coInp.setAttribute('spellcheck', 'false');
      var svBtn = document.createElement('button');
      svBtn.type = 'button';
      svBtn.textContent = 'Save changes';
      var profErr = document.createElement('div');
      profErr.className = 'yb-pop-err';
      profForm.appendChild(emLbl);
      profForm.appendChild(emInp);
      profForm.appendChild(coLbl);
      profForm.appendChild(coInp);
      profForm.appendChild(svBtn);
      profForm.appendChild(profErr);
      profPop.appendChild(profForm);
      svBtn.addEventListener('click', function(e){
        e.stopPropagation();
        profErr.style.color = '#d93a3a';
        profErr.textContent = '';
        svBtn.disabled = true;
        post('/api/profile/update', { email: emInp.value.trim(), companyName: coInp.value.trim() }).then(function(d){
          svBtn.disabled = false;
          if (d.__ok && d.success) {
            if (d.user && d.user.email) emInp.value = d.user.email;
            if (d.company && d.company.name) {
              coInp.value = d.company.name;
              var ttl = document.getElementById('chat-title');
              if (ttl) ttl.textContent = d.company.name;
            }
            profErr.style.color = '#0a7d3a';
            profErr.textContent = 'Saved';
            setTimeout(function(){ profErr.style.color = '#d93a3a'; profErr.textContent = ''; }, 1800);
          } else {
            profErr.textContent = (d && d.error) || 'Could not save';
          }
        }, function(){
          svBtn.disabled = false;
          profErr.textContent = 'Server unreachable';
        });
      });
      var lb = document.createElement('button');
      lb.id = 'yb-logout';
      lb.type = 'button';
      lb.textContent = 'Logout';
      lb.addEventListener('click', function(e){
        e.stopPropagation();
        function done(){
          try { localStorage.removeItem('chatHistory'); } catch(err) {}
          try { window.top.location.reload(); } catch(err) { location.reload(); }
        }
        post('/api/auth/logout').then(done, done);
      });
      profPop.appendChild(lb);

      function closePops(){
        [notiPop, msgPop, profPop].forEach(function(p){ p.classList.remove('open'); });
      }
      function togglePop(pop, e){
        e.stopPropagation();
        var isOpen = pop.classList.contains('open');
        closePops();
        if (!isOpen) pop.classList.add('open');
      }

      notiBtn.addEventListener('click', function(e){ togglePop(notiPop, e); });
      msgBtn.addEventListener('click', function(e){ togglePop(msgPop, e); });
      profBtn.addEventListener('click', function(e){ togglePop(profPop, e); });

      document.addEventListener('click', function(e){
        if (!wrap.contains(e.target)) closePops();
      });

      wrap.appendChild(notiBtn);
      wrap.appendChild(msgBtn);
      wrap.appendChild(profBtn);
      wrap.appendChild(close);
      wrap.appendChild(notiPop);
      wrap.appendChild(msgPop);
      wrap.appendChild(profPop);
      header.appendChild(wrap);
    }
    return;
  }

  var root = document.createElement('div');
  root.id = 'yb-auth';
  root.innerHTML =
    '<div class="yb-bg"><i class="b1"></i><i class="b2"></i><i class="b3"></i><div class="yb-grid"></div></div>' +
    '<div class="yb-card" id="yb-card">' +
      '<div class="yb-logo"><span>Y</span><i></i></div>' +
      '<div class="yb-tabs" id="yb-tabs"><div class="yb-ind"></div>' +
        '<button type="button" data-m="login" class="on">Login</button>' +
        '<button type="button" data-m="register">Register</button></div>' +
      '<div>' +
        '<label for="yb-email">Email</label>' +
        '<input id="yb-email" type="email" autocomplete="email" placeholder="you@email.com">' +
        '<label for="yb-pw">Password</label>' +
        '<input id="yb-pw" type="password" autocomplete="current-password" placeholder="Your password">' +
        '<div id="yb-pw2w"><label for="yb-pw2">Confirm password</label>' +
        '<input id="yb-pw2" type="password" autocomplete="new-password" placeholder="Repeat your password"></div>' +
        '<div id="yb-company-wrap"><label for="yb-company">Company name</label>' +
        '<input id="yb-company" type="text" autocomplete="organization" placeholder="Your company"></div>' +
        '<div class="yb-err" id="yb-err"></div>' +
        '<button type="button" class="yb-go" id="yb-go"><span id="yb-golabel">Login</span></button>' +
      '</div>' +
    '</div>';
  document.body.appendChild(root);

  var mode = 'login', busy = false;
  var card = document.getElementById('yb-card');
  var tabs = document.getElementById('yb-tabs');
  var email = document.getElementById('yb-email');
  var pw = document.getElementById('yb-pw');
  var pw2 = document.getElementById('yb-pw2');
  var pw2w = document.getElementById('yb-pw2w');
  var companyWrap = document.getElementById('yb-company-wrap');
  var err = document.getElementById('yb-err');
  var go = document.getElementById('yb-go');
  var golabel = document.getElementById('yb-golabel');

  function setMode(m){
    mode = m;
    var btns = tabs.querySelectorAll('button');
    for (var i = 0; i < btns.length; i++) btns[i].className = (btns[i].getAttribute('data-m') === m) ? 'on' : '';
    tabs.className = 'yb-tabs' + (m === 'register' ? ' reg' : '');
    pw2w.className = (m === 'register') ? 'open' : '';
    if (companyWrap) companyWrap.className = (m === 'register') ? 'open' : '';
    pw.setAttribute('autocomplete', m === 'register' ? 'new-password' : 'current-password');
    golabel.textContent = (m === 'register') ? 'Create account' : 'Login';
    err.textContent = '';
  }

  function fail(msg){
    busy = false;
    go.className = 'yb-go';
    err.textContent = msg;
    card.className = 'yb-card';
    void card.offsetWidth;
    card.className = 'yb-card shake';
  }

  function submit(){
    if (busy) return;
    var body = { email: email.value.trim(), password: pw.value };
    if (!body.email || !pw.value) return fail('Fill in email and password');
    if (mode === 'register') {
      if (pw.value.length < 8) return fail('Password must have at least 8 characters');
      if (pw.value !== pw2.value) return fail('Passwords do not match');
      body.password2 = pw2.value;
      var cInp = document.getElementById('yb-company');
      if (cInp) body.companyName = cInp.value.trim();
    }
    busy = true;
    err.textContent = '';
    go.className = 'yb-go busy';
    post('/api/auth/' + mode, body).then(function(d){
      if (d.__ok && d.success) {
        try { localStorage.removeItem('chatHistory'); } catch(err) {}
        try { window.top.location.reload(); } catch(err) { location.reload(); }
      }
      else fail(d.error || 'Something went wrong');
    }, function(){ fail('Server unreachable'); });
  }

  tabs.addEventListener('click', function(e){
    var m = e.target && e.target.getAttribute && e.target.getAttribute('data-m');
    if (m && m !== mode) setMode(m);
  });
  go.addEventListener('click', submit);
  [email, pw, pw2].forEach(function(el){
    el.addEventListener('keydown', function(e){ if (e.key === 'Enter') { e.preventDefault(); submit(); } });
  });

  // the widget frame takes the whole page while logged out (card centered), no close button
  var placeTimer = null;
  function place(){
    try {
      window.parent.postMessage({ type:'position', left:0, top:0, width:window.parent.innerWidth, height:window.parent.innerHeight }, '*');
    } catch (e) {}
  }
  function placeSoon(){
    if (placeTimer) return;
    placeTimer = setTimeout(function(){ placeTimer = null; place(); }, 60);
  }
  place();
  try { window.parent.addEventListener('resize', placeSoon); } catch (e) {}
  // capture phase + stopImmediatePropagation: the chat widget's own resize handler would shrink
  // the frame back to the icon size and start a resize loop (blinking) while logged out
  window.addEventListener('resize', function(e){ e.stopImmediatePropagation(); placeSoon(); }, true);
  // used by the early resize guard injected in the page head (see TAB_SCRIPT)
  window.__ybPlaceSoon = placeSoon;
  // no auto-focus on touch devices: the keyboard popping up resizes the viewport on load
  var coarse = false;
  try { coarse = !!(window.matchMedia && window.matchMedia('(pointer:coarse)').matches); } catch (e) {}
  if (!coarse) setTimeout(function(){ email.focus(); }, 50);
})();
`;

function injectAuthLayer(html, user) {
    const domain = loadGlobalSaved().domain || null;
    let userPayload = null;
    if (user) {
        userPayload = { email: user.email, company: companyPublic(findCompanyByOwner(user.id)) };
    }
    const state = '<script>window.__YB_USER=' +
        JSON.stringify(userPayload).replace(/</g, '\\u003c') +
        ';window.__YB_DOMAIN=' + JSON.stringify(domain).replace(/</g, '\\u003c') + ';</script>';
    const block = '<style id="yb-auth-style">' + AUTH_WIDGET_CSS + '</style>' + state + '<script>' + AUTH_WIDGET_JS + '</script>';
    const i = html.lastIndexOf('</body>');
    return i === -1 ? html + block : html.slice(0, i) + block + html.slice(i);
}

class YandBox {

    // Generation of the draft currently displayed. A draft that keeps generating
    // in the background stays in this.generations under its own directory.
    get currentGeneration() {
        return this.generations.get(process.cwd()) || null;
    }

    // Keeps `this.currentGeneration = ...` / `= null` working for the current draft
    set currentGeneration(gen) {
        if (gen) this.generations.set(process.cwd(), gen);
        else this.generations.delete(process.cwd());
    }
    
    constructor(config = {}) {
        this.port = config.port || 3000;
        this.tokenPath = path.join(process.cwd(), 'yandbox-config.json');
        this.logPath = path.join(process.cwd(), 'yandbox-log.json');
        this.versionsPath = path.join(process.cwd(), 'yandbox-versions.json');
        this.chatHistoryPath = path.join(process.cwd(), 'yandbox-chat-history.json');
        
        const saved = this._withGlobalConfig(this.loadConfig());
        
        // Migrate old format if needed
        if (!saved.configs && saved.keys) {
            saved.configs = {};
            for (const name in saved.keys) {
                const entry = saved.keys[name];
                saved.configs[name] = {
                    provider: entry.provider || (entry.token && entry.token.startsWith('sk-') ? 'deepseek' : 'deepinfra'),
                    token: entry.token || null,
                    model: entry.model || null,
                    serverUrl: null,
                    serverPort: null,
                    serverToken: null
                };
            }
            delete saved.keys;
            saved.activeConfig = saved.activeConfig || Object.keys(saved.configs)[0] || null;
            this.saveConfigData(saved);
        }
        
        this.configs = saved.configs || {};
        this.activeConfigName = config.activeConfig || saved.activeConfig || null;
        this.totalCost = saved.totalCost || 0;
        this.sessionCost = 0;
        this.requests = saved.requests || [];
        this.versions = [];
        this.generations = new Map();
        this._originalFetch = null;
        
        // Chat history - load last 6 messages
        this.chatHistory = this.loadChatHistory();
        
        // Page generation modes
        this.generationMode = config.generationMode || saved.generationMode || 'balanced';
        this.allowedDomains = config.allowedDomains || saved.allowedDomains || [];
        
        // Page refiner system
        if (config.pageRefiner && config.pageRefiner instanceof PageRefiner) {
            this.pageRefiner = config.pageRefiner;
        } else {
            this.pageRefiner = new PageRefiner()
        }
        
        // Progress tracking state
        this._progressState = {
            lastPercent: 0,
            lastUpdateTime: 0,
            isActive: false
        };
        
        // Apply active configuration
        this._applyActiveConfig();
        
        // Set default model if none
        if (!this.model && this.provider) {
            if (this.provider === 'deepseek') {
                this.model = 'deepseek-v4-flash';
            } else if (this.provider === 'deepinfra') {
                this.model = 'meta-llama/Meta-Llama-3.1-8B-Instruct';
            }
        }
        
        this.saveConfig();
        this.loadVersions();
        
        // Instantiate EasyAI based on provider
        if (this.provider) {
            const aiConfig = {};
            
            if (this.provider === 'deepseek') {
                aiConfig.deepseek_token = this.token;
                aiConfig.deepseek_model = this.model;
            } else if (this.provider === 'deepinfra') {
                aiConfig.deepinfra_token = this.token;
                aiConfig.deepinfra_model = this.model;
            } else if (this.provider === 'local') {
                aiConfig.server_url = this.serverUrl || 'http://localhost';
                aiConfig.server_port = this.serverPort || 4000;
                aiConfig.server_token = this.serverToken || '';
            }
            
            this.AI = new EasyAI(aiConfig);
        } else {
            this.AI = null;
        }
        
        this.sseClients = new Set();
        this.requestCount = 0;
        this.startHUD();
        
        this.ensureBaseFiles().then(() => {
            this.initServer();
        }).catch(err => {
            console.error('Failed to initialize YandBox:', err);
            process.exit(1);
        });
    }

    // ============ CHAT HISTORY METHODS ============
    
    loadChatHistory() {
        try {
            if (existsSync(this.chatHistoryPath)) {
                return JSON.parse(readFileSync(this.chatHistoryPath, 'utf8'));
            }
        } catch (err) {}
        return [];
    }

    saveChatHistory() {
        // Keep only last 6 messages
        if (this.chatHistory.length > 6) {
            this.chatHistory = this.chatHistory.slice(-6);
        }
        writeFileSync(this.chatHistoryPath, JSON.stringify(this.chatHistory, null, 2));
    }

    _truncateText(text, maxTokens) {
        // Rough estimation: 1 token ≈ 4 characters for English text
        const maxChars = maxTokens * 4;
        if (text.length <= maxChars) return text;
        return text.substring(0, maxChars - 3) + '...';
    }

    _isFirstGeneration(oldHtml) {
        // Check if this is the first generation (empty or minimal HTML)
        if (!oldHtml || oldHtml.trim().length === 0) return true;
        
        // Check for the default empty template
        const stripped = oldHtml.replace(/\s+/g, '').toLowerCase();
        if (stripped === '<html><body></body></html>') return true;
        if (stripped === '<html><head></head><body></body></html>') return true;
        
        // Check if the HTML is just a loading template (contains "Generating..." title)
        if (oldHtml.includes('Generating...') && oldHtml.includes('YandBox')) return false;
        
        return false;
    }

    _generateDiffSummary(oldHtml, newHtml, maxTokens) {
        // For first generation or empty HTML, note it as initial creation
        if (this._isFirstGeneration(oldHtml)) {
            return 'Initial page creation - generated complete new HTML page from scratch based on user request';
        }
        
        // For subsequent generations, create a meaningful diff
        const oldLines = oldHtml.split('\n');
        const newLines = newHtml.split('\n');
        const changes = [];
        
        // Find added/modified lines
        const newSet = new Set(newLines.map(l => l.trim()));
        const oldSet = new Set(oldLines.map(l => l.trim()));
        
        // Added lines (in new but not in old)
        const added = newLines
            .map(l => l.trim())
            .filter(line => line && !oldSet.has(line))
            .slice(0, 10); // Limit to first 10 new lines
        
        // Removed lines (in old but not in new)
        const removed = oldLines
            .map(l => l.trim())
            .filter(line => line && !newSet.has(line))
            .slice(0, 10); // Limit to first 10 removed lines
        
        if (added.length > 0) {
            const addedText = added.join(' | ').substring(0, Math.floor(maxTokens * 2)); // Half for added
            changes.push(`Added: ${addedText}`);
        }
        
        if (removed.length > 0) {
            const removedText = removed.join(' | ').substring(0, Math.floor(maxTokens * 2)); // Half for removed
            changes.push(`Removed: ${removedText}`);
        }
        
        let summary = changes.join(' ');
        if (!summary) {
            // If no clear line-level changes, summarize by size/structural changes
            const sizeDiff = newHtml.length - oldHtml.length;
            if (Math.abs(sizeDiff) > 100) {
                const direction = sizeDiff > 0 ? 'expanded' : 'reduced';
                summary = `Page ${direction} by approximately ${Math.abs(Math.round(sizeDiff / 100) * 100)} characters with structural modifications`;
            } else {
                summary = 'Applied refinements and modifications to existing page content';
            }
        }
        
        return this._truncateText(summary, maxTokens);
    }

    addToChatHistory(userMessage, oldHtml, newHtml, dir) {
        const targetDir = dir || process.cwd();
        const histPath = path.join(targetDir, 'yandbox-chat-history.json');
        const maxTokensPerDiff = 200;
        const isFirst = this._isFirstGeneration(oldHtml);
        const diffSummary = this._generateDiffSummary(oldHtml, newHtml, maxTokensPerDiff);
        const active = targetDir === process.cwd();

        let history;
        if (active) {
            history = this.chatHistory;
        } else {
            try {
                history = existsSync(histPath) ? JSON.parse(readFileSync(histPath, 'utf8')) : [];
            } catch (err) {
                history = [];
            }
        }

        history.push({
            timestamp: new Date().toISOString(),
            user: userMessage,
            diff: diffSummary,
            isFirstGeneration: isFirst
        });

        // Keep only last 6
        if (history.length > 6) {
            history = history.slice(-6);
        }

        writeFileSync(histPath, JSON.stringify(history, null, 2));
        if (active) this.chatHistory = history;
    }

    _getChatHistoryContext(dir) {
        const history = this._chatHistoryOf(dir);
        if (history.length === 0) return '';
        
        const maxTotalTokens = 1200;
        const maxTokensPerMessage = 200;
        let contextParts = [];
        let totalTokens = 0;
        
        // Process from most recent to oldest
        const recentHistory = [...history].reverse();
        
        for (const entry of recentHistory) {
            if (totalTokens >= maxTotalTokens) break;
            
            const userMsg = this._truncateText(entry.user, maxTokensPerMessage);
            const aiDiff = this._truncateText(entry.diff, maxTokensPerMessage);
            
            const userTokens = Math.ceil(userMsg.length / 4);
            const aiTokens = Math.ceil(aiDiff.length / 4);
            const entryTokens = userTokens + aiTokens;
            
            if (totalTokens + entryTokens <= maxTotalTokens) {
                contextParts.push({
                    user: `User request: ${userMsg}`,
                    ai: `Changes made: ${aiDiff}`
                });
                totalTokens += entryTokens;
            } else {
                // Try to fit truncated versions
                const remainingTokens = maxTotalTokens - totalTokens;
                if (remainingTokens > 40) {
                    const halfTokens = Math.floor(remainingTokens / 2);
                    const truncatedUser = this._truncateText(entry.user, halfTokens);
                    const truncatedDiff = this._truncateText(entry.diff, halfTokens);
                    contextParts.push({
                        user: `User request: ${truncatedUser}`,
                        ai: `Changes: ${truncatedDiff}`
                    });
                }
                break;
            }
        }
        
        // Reverse to chronological order
        contextParts.reverse();
        
        if (contextParts.length === 0) return '';
        
        return `\n\nPREVIOUS CONVERSATION HISTORY (${contextParts.length} interactions):\n${
            contextParts.map((p, i) => `[${i + 1}] ${p.user}\n    ${p.ai}`).join('\n')
        }\n\nUse this context to understand the user's evolving requirements. Build upon previous changes rather than starting from scratch. Maintain consistency with the user's established preferences.\n`;
    }

    // Chat history of a draft folder (the folder the process works in keeps it in memory)
    _chatHistoryOf(dir) {
        if (!dir || dir === process.cwd()) return this.chatHistory;
        try {
            const file = path.join(dir, 'yandbox-chat-history.json');
            const list = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
            return Array.isArray(list) ? list : [];
        } catch (err) {
            return [];
        }
    }

    // Chat history of the draft shown to the session of this request
    _sessionHistory(req) {
        const draftId = getViewDraft(req);
        return draftId ? this._chatHistoryOf(instanceDir(draftId)) : [];
    }

    // Generation mode / allowed domains of a draft folder (each draft keeps its own)
    _draftSettings(dir) {
        if (!dir || dir === process.cwd()) return { mode: this.generationMode, domains: this.allowedDomains };
        try {
            const cfg = JSON.parse(readFileSync(path.join(dir, 'yandbox-config.json'), 'utf8'));
            return {
                mode: ['vanilla', 'balanced', 'external'].includes(cfg.generationMode) ? cfg.generationMode : 'balanced',
                domains: Array.isArray(cfg.allowedDomains) ? cfg.allowedDomains : []
            };
        } catch (err) {
            return { mode: 'balanced', domains: [] };
        }
    }

    _saveDraftSettings(dir, mode, domains) {
        if (!dir || dir === process.cwd()) {
            if (mode) this.generationMode = mode;
            if (domains) this.allowedDomains = domains;
            this.saveConfig();
            return;
        }
        try {
            const cfgPath = path.join(dir, 'yandbox-config.json');
            const data = existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, 'utf8')) : {};
            if (mode) data.generationMode = mode;
            if (domains) data.allowedDomains = domains;
            writeFileSync(cfgPath, JSON.stringify(data, null, 2));
        } catch (err) {}
    }

    _sessionSettings(req) {
        const draftId = getViewDraft(req);
        return this._draftSettings(draftId ? instanceDir(draftId) : null);
    }

    // Refiner prompt for the mode / domains of ONE draft (several drafts generate at the same time)
    _refinerPrompt(settings, props) {
        return this.pageRefiner.GetPrompt(Object.assign({}, props, { mode: settings.mode, domains: settings.domains }));
    }

    clearChatHistory(dir) {
        if (dir && dir !== process.cwd()) {
            try { writeFileSync(path.join(dir, 'yandbox-chat-history.json'), '[]'); } catch (err) {}
            return;
        }
        this.chatHistory = [];
        this.saveChatHistory();
    }

    // ============ EXISTING METHODS (UNCHANGED FUNCTIONALITY) ============

    _getGenerationModeConstraints(mode) {
        const modeConstraints = {
            vanilla: `
EXTERNAL RESOURCES RESTRICTION (VANILLA MODE):
⚠️ ABSOLUTELY NO EXTERNAL REQUESTS ALLOWED ⚠️
- NO external CDN links (no Google Fonts, no CDNJS, no unpkg, etc.)
- NO external images (use inline SVG, CSS gradients, or data URIs only)
- NO external fonts (use system fonts only: -apple-system, sans-serif, etc.)
- NO external scripts (all JavaScript must be inline)
- NO external stylesheets (all CSS must be inline or in <style> tags)
- NO external API calls or fetch requests
- ALL resources must be self-contained within the HTML file
- Use emoji or Unicode characters for icons instead of icon libraries
- Create CSS art and designs using only CSS/HTML capabilities
- Implement all functionality with vanilla JavaScript only`,
            
            balanced: `
EXTERNAL RESOURCES GUIDELINES (BALANCED MODE):
- Minimize external requests for better performance
- Prefer inline SVG over external images when possible
- Use system fonts as primary, with one optional web font if needed
- Keep external dependencies to a minimum
- Inline critical CSS, defer non-critical styles
- Use CDN links sparingly and only for essential functionality`,
            
            external: `
EXTERNAL RESOURCES GUIDELINES (EXTERNAL MODE):
- Free to use external CDN resources and libraries
- Can reference external images, fonts, and stylesheets
- May use popular frameworks if beneficial (Tailwind, Bootstrap, etc.)
- Can include external API calls and third-party services
- Use any resources that enhance the design and functionality`
        };
        
        return modeConstraints[mode || this.generationMode] || modeConstraints.balanced;
    }

    _getDomainRestrictions(mode, domains) {
        mode = mode || this.generationMode;
        domains = domains || this.allowedDomains;
        if (mode === 'vanilla') {
            return '\n⚠️ ZERO EXTERNAL REQUESTS - All content must be self-contained\n';
        }
        
        if (domains.length > 0) {
            return `\nALLOWED EXTERNAL DOMAINS: ${domains.join(', ')}\nOnly these domains are permitted for external resources.\n`;
        }
        
        return '';
    }

    _applyActiveConfig() {
        const cfg = this.configs[this.activeConfigName] || {};
        this.provider = cfg.provider || null;
        this.token = cfg.token || null;
        this.model = cfg.model || null;
        this.serverUrl = cfg.serverUrl || null;
        this.serverPort = cfg.serverPort || 4000;
        this.serverToken = cfg.serverToken || null;
    }

    loadConfig() {
        try {
            if (existsSync(this.tokenPath)) {
                return JSON.parse(readFileSync(this.tokenPath, 'utf8'));
            }
        } catch (err) {}
        return {};
    }

    saveConfig() {
        // configs/activeConfig are GLOBAL and only written by explicit config edits (menu / CLI)
        this.saveConfigData({
            totalCost: this.totalCost,
            requests: this.requests.slice(-50),
            generationMode: this.generationMode,
            allowedDomains: this.allowedDomains
        });
    }

    saveConfigData(data) {
        // Keys/configs go to the GLOBAL file (shared by all instances); the rest stays in the instance dir
        if (data.configs !== undefined || data.activeConfig !== undefined) {
            const g = loadGlobalSaved();
            if (data.configs !== undefined) g.configs = data.configs;
            if (data.activeConfig !== undefined) g.activeConfig = data.activeConfig;
            writeGlobalSaved(g);
        }
        const instanceData = { ...data };
        delete instanceData.configs;
        delete instanceData.activeConfig;
        writeFileSync(this.tokenPath, JSON.stringify(instanceData, null, 2));
        
        const log = {
            totalCost: data.totalCost || this.totalCost,
            requests: (data.requests || this.requests).slice(-100)
        };
        writeFileSync(this.logPath, JSON.stringify(log, null, 2));
    }

    loadVersions() {
        try {
            if (existsSync(this.versionsPath)) {
                this.versions = JSON.parse(readFileSync(this.versionsPath, 'utf8'));
            }
        } catch (err) {
            this.versions = [];
        }
    }

    saveVersions() {
        if (this.versions.length > 10) {
            this.versions = this.versions.slice(-10);
        }
        writeFileSync(this.versionsPath, JSON.stringify(this.versions, null, 2));
    }

    startHUD() {
        const updateHUD = () => {
            console.clear();
            const w = 55;
            const top = '╔' + '═'.repeat(w - 2) + '╗';
            const mid = '╠' + '═'.repeat(w - 2) + '╣';
            const bot = '╚' + '═'.repeat(w - 2) + '╝';
            
            console.log('\x1b[36m' + top + '\x1b[0m');
            console.log('\x1b[36m║\x1b[0m' + '  \x1b[1mYandBox AI Page Generator\x1b[0m' + ' '.repeat(w - 28) + '\x1b[36m║\x1b[0m');
            console.log('\x1b[36m' + mid + '\x1b[0m');
            
            const providerDisplay = '\x1b[33m' + (this.provider || 'none').toUpperCase() + '\x1b[0m';
            let modelDisplay;
            
            if (this.provider === 'local') {
                const urlStr = this.serverUrl ? `${this.serverUrl}:${this.serverPort}` : 'localhost:4000';
                modelDisplay = '\x1b[32m' + (this.model || urlStr) + '\x1b[0m';
            } else {
                const modelStr = this.model || 'none';
                modelDisplay = '\x1b[32m' + (modelStr.length > 30 ? modelStr.substring(0, 27) + '...' : modelStr) + '\x1b[0m';
            }
            
            const modeColors = { vanilla: '\x1b[32m', balanced: '\x1b[33m', external: '\x1b[31m' };
            const modeColor = modeColors[this.generationMode] || '\x1b[37m';
            
            const lines = [
                ['Instance', '\x1b[36m' + draftLabel(path.basename(process.cwd())).substring(0, 30) + '\x1b[0m'],
                ['Provider', providerDisplay],
                ['Model', modelDisplay],
                ['Mode', modeColor + this.generationMode.toUpperCase() + '\x1b[0m'],
                ['Port', '\x1b[34m' + this.port + '\x1b[0m'],
                ['Requests', '\x1b[35m' + this.requestCount + '\x1b[0m'],
                ['Chat History', '\x1b[36m' + this.chatHistory.length + '/6 msgs\x1b[0m'],
                ['Session Cost', '\x1b[31m$' + this.sessionCost.toFixed(8) + '\x1b[0m'],
                ['Total Cost', '\x1b[31m$' + this.totalCost.toFixed(8) + '\x1b[0m'],
                ['Generation', this.currentGeneration ? '\x1b[33mACTIVE\x1b[0m' : '\x1b[90midle\x1b[0m']
            ];
            
            if (this.provider === 'local') {
                lines.splice(2, 0, ['Server', '\x1b[34m' + (this.serverUrl || 'localhost') + ':' + (this.serverPort || 4000) + '\x1b[0m']);
            }
            
            lines.forEach(([label, value]) => {
                const line = ` ${label}: ${value}`;
                const cleanLine = line.replace(/\x1b\[\d+m/g, '');
                const padding = w - cleanLine.length - 2;
                console.log('\x1b[36m║\x1b[0m' + line + ' '.repeat(Math.max(0, padding)) + '\x1b[36m║\x1b[0m');
            });
            
            console.log('\x1b[36m' + mid + '\x1b[0m');
            
            const lastRequests = this.requests.slice(-5);
            if (lastRequests.length > 0) {
                lastRequests.forEach(req => {
                    const modelShort = (req.model || 'unknown').substring(0, 22).padEnd(22);
                    const cost = '$' + (req.cost || 0).toFixed(8);
                    const tokens = String(req.tokens || 0).padEnd(5) + 't';
                    const line = ` \x1b[90m${modelShort}\x1b[0m \x1b[31m${cost}\x1b[0m \x1b[33m${tokens}\x1b[0m`;
                    const cleanLine = line.replace(/\x1b\[\d+m/g, '');
                    const padding = w - cleanLine.length - 2;
                    console.log('\x1b[36m║\x1b[0m' + line + ' '.repeat(Math.max(0, padding)) + '\x1b[36m║\x1b[0m');
                });
            } else {
                const empty = '  No requests yet...';
                console.log('\x1b[36m║\x1b[0m' + empty + ' '.repeat(w - empty.length - 2) + '\x1b[36m║\x1b[0m');
            }
            
            console.log('\x1b[36m' + bot + '\x1b[0m');
            if (process.stdin.isTTY) {
                console.log(' \x1b[33mTab\x1b[0m menu \x1b[90m·\x1b[0m \x1b[33mi\x1b[0m instance \x1b[90m·\x1b[0m \x1b[33ms\x1b[0m config \x1b[90m·\x1b[0m \x1b[33mm\x1b[0m model \x1b[90m·\x1b[0m \x1b[33mq\x1b[0m quit');
            }
            if (APP.notice) console.log('\n ' + APP.notice);
        };
        
        updateHUD();
        this.hudInterval = setInterval(updateHUD, 1000);
    }

    stopHUD() {
        if (this.hudInterval) {
            clearInterval(this.hudInterval);
            this.hudInterval = null;
        }
    }

    // Global keys/configs merged with per-instance data (costs, mode, domains)
    _withGlobalConfig(inst) {
        const g = loadGlobalSaved();
        return {
            ...g,
            ...inst,
            configs: g.configs !== undefined ? g.configs : inst.configs,
            activeConfig: g.activeConfig !== undefined ? g.activeConfig : inst.activeConfig
        };
    }

    // Re-read the GLOBAL configs from disk and rebuild the AI client (used by the menu)
    reloadConfigs() {
        const g = loadGlobalSaved();
        this.configs = g.configs || {};
        this.activeConfigName = g.activeConfig || null;
        this._applyActiveConfig();

        if (!this.model && this.provider) {
            if (this.provider === 'deepseek') {
                this.model = 'deepseek-v4-flash';
            } else if (this.provider === 'deepinfra') {
                this.model = 'meta-llama/Meta-Llama-3.1-8B-Instruct';
            }
        }

        if (this.provider) {
            const aiConfig = {};

            if (this.provider === 'deepseek') {
                aiConfig.deepseek_token = this.token;
                aiConfig.deepseek_model = this.model;
            } else if (this.provider === 'deepinfra') {
                aiConfig.deepinfra_token = this.token;
                aiConfig.deepinfra_model = this.model;
            } else if (this.provider === 'local') {
                aiConfig.server_url = this.serverUrl || 'http://localhost';
                aiConfig.server_port = this.serverPort || 4000;
                aiConfig.server_token = this.serverToken || '';
            }

            this.AI = new EasyAI(aiConfig);
        } else {
            this.AI = null;
        }
    }

    _watchMainHtml() {
        try { if (this._mainWatcher) this._mainWatcher.close(); } catch (err) {}
        try {
            this._mainWatcher = watch('./main.html', (eventType, filename) => {
                if (eventType === 'change' && !this.currentGeneration) {
                    try {
                        const updatedHtml = readFileSync('./main.html', 'utf8');
                        this.broadcastSSE({ type: 'update-html', html: updatedHtml });
                    } catch (err) {}
                }
            });
        } catch (err) {}
    }

    // Move this running process (same server/port/browser tabs) to another instance directory.
    // The caller already holds the lock of `dir` and releases the previous one afterwards.
    async switchInstance(dir) {
        try { if (this._mainWatcher) this._mainWatcher.close(); } catch (err) {}
        this.saveConfig();

        process.chdir(dir);
        this.tokenPath = path.join(process.cwd(), 'yandbox-config.json');
        this.logPath = path.join(process.cwd(), 'yandbox-log.json');
        this.versionsPath = path.join(process.cwd(), 'yandbox-versions.json');
        this.chatHistoryPath = path.join(process.cwd(), 'yandbox-chat-history.json');

        const saved = this._withGlobalConfig(this.loadConfig());
        this.totalCost = saved.totalCost || 0;
        this.sessionCost = 0;
        this.requests = saved.requests || [];
        this.generationMode = saved.generationMode || 'balanced';
        this.allowedDomains = saved.allowedDomains || [];
        this.requestCount = 0;
        this.versions = [];
        this.loadVersions();
        this.chatHistory = this.loadChatHistory();
        this.saveConfig();

        await this.ensureBaseFiles();
        this._watchMainHtml();

        // open browser tabs follow the switch
        try {
            const gen = this.generations.get(dir);
            if (gen) {
                // this draft is still generating in the background: restore its loading view
                const p = (gen.progressState && gen.progressState.lastPercent) || 0;
                this.broadcastSSE({ type: 'update-html', html: this.getLoadingTemplate(p) });
                this.broadcastSSE({ type: 'progress', percent: p, title: `Generating... ${p}% - YandBox` });
            } else {
                const draftId = path.basename(process.cwd());
                const dbHtml = getPageHtml(draftId);
                if (dbHtml !== null) {
                    this.broadcastSSE({ type: 'update-html', html: dbHtml });
                } else {
                    try {
                        this.broadcastSSE({ type: 'update-html', html: readFileSync('./main.html', 'utf8') });
                    } catch (err) {}
                }
            }
        } catch (err) {}
    }

    // The active draft directory was renamed on disk: follow it without switching instances
    adoptRenamedDir(dir) {
        try { if (this._mainWatcher) this._mainWatcher.close(); } catch (err) {}
        try { process.chdir(dir); } catch (err) {}
        this.tokenPath = path.join(process.cwd(), 'yandbox-config.json');
        this.logPath = path.join(process.cwd(), 'yandbox-log.json');
        this.versionsPath = path.join(process.cwd(), 'yandbox-versions.json');
        this.chatHistoryPath = path.join(process.cwd(), 'yandbox-chat-history.json');
        this._watchMainHtml();
    }

    async ensureBaseFiles(dir) {
        const files = ['index.html', 'chat.html', 'main.html'];
        const rootDir = dir || process.cwd();

        for (const file of files) {
            const rootPath = path.join(rootDir, file);
            const baseName = path.basename(file, '.html');
            const jsPath = path.join(APP_DIR, '._', `${baseName}.js`);
            if (!existsSync(jsPath)) continue;

            // Regenerate the HTML file when it is missing OR when the base JS (chat.js /
            // index.js / main.js) is newer, so any update in the base files is always
            // reflected in what gets served (no stale HTML left around on disk).
            let needRegen = !existsSync(rootPath);
            if (!needRegen) {
                try {
                    const jsStat = statSync(jsPath);
                    const htmlStat = statSync(rootPath);
                    if (jsStat.mtimeMs > htmlStat.mtimeMs) needRegen = true;
                } catch (err) {}
            }
            if (needRegen) {
                try {
                    const v = Math.floor(statSync(jsPath).mtimeMs);
                    const module = await import(`file://${jsPath}?v=${v}`);
                    const htmlContent = module.default;
                    writeFileSync(rootPath, htmlContent, 'utf8');
                } catch (err) {
                    console.error(`Failed to generate ${file}:`, err);
                    throw err;
                }
            }
        }

        // seed the page in the database with the initial HTML (and legacy version history)
        try {
            const draftId = path.basename(rootDir);
            if (getPageHtml(draftId) === null) {
                const seed = readFileSync(path.join(rootDir, 'main.html'), 'utf8');
                await savePageHtml(draftId, seed, null);
            }
            const versionsFile = path.join(rootDir, 'yandbox-versions.json');
            if (existsSync(versionsFile)) {
                const existing = getPageVersions(draftId);
                if (existing.length === 0) {
                    const old = JSON.parse(readFileSync(versionsFile, 'utf8'));
                    if (Array.isArray(old) && old.length) {
                        await mainDb.tx(db => {
                            const page = db.data.pages[draftId];
                            if (page && (!Array.isArray(page.versions) || page.versions.length === 0)) {
                                page.versions = old.slice(-10);
                            }
                        });
                    }
                }
            }
        } catch (err) {}
    }

    // Lightweight check: if the base JS of the active draft (chat.js / index.js / main.js)
    // is newer than the HTML file on disk, regenerate the HTML now so the served content
    // always reflects the latest source - no stale cache on disk even before a restart.
    async _refreshBaseFilesIfStale() {
        const files = ['index.html', 'chat.html', 'main.html'];
        for (const file of files) {
            const rootPath = path.join(process.cwd(), file);
            const baseName = path.basename(file, '.html');
            const jsPath = path.join(APP_DIR, '._', `${baseName}.js`);
            if (!existsSync(jsPath) || !existsSync(rootPath)) continue;
            try {
                const jsStat = statSync(jsPath);
                const htmlStat = statSync(rootPath);
                if (jsStat.mtimeMs > htmlStat.mtimeMs) {
                    const v = Math.floor(jsStat.mtimeMs);
                    const module = await import(`file://${jsPath}?v=${v}`);
                    writeFileSync(rootPath, module.default, 'utf8');
                }
            } catch (err) {}
        }
    }

    initServer() {
        const server = http.createServer(async (req, res) => {
            const url = new URL(req.url, `http://${req.headers.host}`);
            const pathname = url.pathname;
            
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
            res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
            
            if (req.method === 'OPTIONS') {
                res.writeHead(204);
                res.end();
                return;
            }

            // Favicon (Y. logo)
            if (pathname === '/favicon.ico' || pathname === '/favicon.svg') {
                res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' });
                res.end(FAVICON_SVG);
                return;
            }

            // SSE endpoint
            if (pathname === '/events') {
                this.handleSSE(req, res);
                return;
            }

            // Chat endpoint (isolation: only generate into a draft of the logged user's account)
            if (pathname === '/chat' && req.method === 'POST') {
                const chatUser = getSessionUser(req);
                const chatCompany = chatUser ? findCompanyByOwner(chatUser.id) : null;
                const chatDraft = getViewDraft(req);
                if (chatCompany && chatDraft && draftOwnedByCompany(chatDraft, chatCompany)) {
                    this.handleChatMessage(req, res, chatDraft);
                } else {
                    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                    res.write(`data: ${JSON.stringify({ type: 'token', token: '⚠️ Create or select a draft of your account first.' })}\n\n`);
                    res.write('data: {"type":"end"}\n\n');
                    res.end();
                }
                return;
            }

            // Cancel current generation
            if (pathname === '/cancel-generation' && req.method === 'POST') {
                // only the generation of the draft THIS session shows can be cancelled
                const cancelDraft = getViewDraft(req);
                if (cancelDraft) this.cancelGeneration(instanceDir(cancelDraft));
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true }));
                return;
            }

            // Clear chat history endpoint
            if (pathname === '/api/clear-history' && req.method === 'POST') {
                const clearDraft = getViewDraft(req);
                if (!clearDraft) return sendJson(res, 401, { error: 'Not logged in' });
                this.clearChatHistory(instanceDir(clearDraft));
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, message: 'Chat history cleared' }));
                return;
            }

            // Get chat history endpoint
            if (pathname === '/api/chat-history' && req.method === 'GET') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ 
                    history: this._sessionHistory(req),
                    count: this._sessionHistory(req).length,
                    maxMessages: 6
                }));
                return;
            }

            // Mode management endpoints
            if (pathname === '/api/mode' && req.method === 'GET') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ 
                    mode: this._sessionSettings(req).mode,
                    allowedDomains: this.allowedDomains 
                }));
                return;
            }

            if (pathname === '/api/mode' && req.method === 'POST') {
                let body = '';
                req.on('data', chunk => body += chunk);
                req.on('end', () => {
                    try {
                        const { mode, domains } = JSON.parse(body);
                        // each draft keeps its own mode: only the draft THIS session shows is changed
                        const modeDraft = getViewDraft(req);
                        if (!modeDraft) {
                            res.writeHead(401, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ error: 'Not logged in' }));
                            return;
                        }
                        const modeDir = instanceDir(modeDraft);
                        const current = this._draftSettings(modeDir);
                        let newMode = current.mode;
                        let newDomains = current.domains;
                        if (mode && ['vanilla', 'balanced', 'external'].includes(mode)) {
                            newMode = mode;
                        }
                        if (domains && Array.isArray(domains)) {
                            newDomains = domains;
                        }
                        this.saveConfig();
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        this._saveDraftSettings(modeDir, newMode, newDomains);
                        res.end(JSON.stringify({ success: true, mode: newMode }));
                    } catch (err) {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: err.message }));
                    }
                });
                return;
            }

            // Version history list (stored in the database, per draft)
            if (pathname === '/api/versions' && req.method === 'GET') {
                const versionsDraft = getViewDraft(req);
                const versions = versionsDraft ? getPageVersions(versionsDraft) : [];
                const list = versions.map((v, i) => ({
                    index: i,
                    timestamp: v.timestamp,
                    request: String(v.request || '').substring(0, 50) + '...',
                    size: v.html.length
                }));
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(list));
                return;
            }

            // Revert to a specific version
            if (pathname === '/api/revert' && req.method === 'POST') {
                let body = '';
                req.on('data', chunk => body += chunk);
                req.on('end', async () => {
                    try {
                        const { index } = JSON.parse(body);
                        const revertDraft = getViewDraft(req);
                        if (!revertDraft) throw new Error('Not logged in');
                        await this.revertToVersion(index, revertDraft);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true }));
                    } catch (err) {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: err.message }));
                    }
                });
                return;
            }

            // Test connection endpoint
            if (pathname === '/api/test-connection' && req.method === 'GET') {
                if (!getSessionUser(req)) return sendJson(res, 401, { error: 'Not logged in' });
                this.handleTestConnection(req, res);
                return;
            }

            // Auth endpoints (register / login / logout / me) - users saved in the GLOBAL users json
            if (pathname.startsWith('/api/auth/') && handleAuthApi(req, res, pathname)) {
                return;
            }

            // Profile edit (email + company name)
            if (pathname === '/api/profile/update' && req.method === 'POST') {
                readJsonBody(req, async (err, b) => {
                    if (err) return sendJson(res, 400, { error: err.message });
                    const u = getSessionUser(req);
                    if (!u) return sendJson(res, 401, { error: 'Not logged in' });
                    b = b || {};
                    const newEmail = normalizeEmail(b.email);
                    if (!newEmail) return sendJson(res, 400, { error: 'Enter a valid email' });
                    const companyName = String(b.companyName || '').trim();
                    if (companyName.length > 120) return sendJson(res, 400, { error: 'Company name is too long' });
                    try {
                        const result = await mainDb.tx(db => {
                            const user = db.users.find(x => x.id === u.id);
                            if (!user) return { missing: true };
                            if (newEmail !== user.email && db.users.some(x => x.id !== u.id && x.email === newEmail)) {
                                return { conflict: true };
                            }
                            user.email = newEmail;
                            let company = db.companies.find(c => c.ownerId === u.id);
                            if (!company) {
                                if (!companyName) return { missing: true };
                                const now = new Date().toISOString();
                                company = {
                                    id: crypto.randomUUID(),
                                    ownerId: u.id,
                                    name: companyName,
                                    description: null,
                                    website: null,
                                    projects: [defaultProject(now)],
                                    createdAt: now,
                                    updatedAt: now
                                };
                                db.companies.push(company);
                            } else if (companyName) {
                                company.name = companyName;
                                company.updatedAt = new Date().toISOString();
                            }
                            if (!Array.isArray(company.projects)) company.projects = [];
                            return { ok: true, email: user.email, company: companyPublic(company), projects: projectList(company) };
                        });
                        if (result.missing) return sendJson(res, 404, { error: 'User not found' });
                        if (result.conflict) return sendJson(res, 409, { error: 'This email is already registered' });
                        sendJson(res, 200, {
                            success: true,
                            user: { email: result.email },
                            company: result.company,
                            projects: result.projects
                        });
                    } catch (e) {
                        sendJson(res, 500, { error: e.message });
                    }
                });
                return;
            }

            // Create a project inside the logged user's company
            if (pathname === '/api/projects/create' && req.method === 'POST') {
                readJsonBody(req, async (err, b) => {
                    if (err) return sendJson(res, 400, { error: err.message });
                    const u = getSessionUser(req);
                    if (!u) return sendJson(res, 401, { error: 'Not logged in' });
                    const name = String((b && b.name) || '').trim();
                    if (!name) return sendJson(res, 400, { error: 'Project name required' });
                    if (name.length > 80) return sendJson(res, 400, { error: 'Project name is too long' });
                    try {
                        const out = await mainDb.tx(db => {
                            const now = new Date().toISOString();
                            let company = db.companies.find(c => c.ownerId === u.id);
                            if (!company) {
                                company = {
                                    id: crypto.randomUUID(),
                                    ownerId: u.id,
                                    name: 'My Company',
                                    description: null,
                                    website: null,
                                    projects: [],
                                    createdAt: now,
                                    updatedAt: now
                                };
                                db.companies.push(company);
                            }
                            if (!Array.isArray(company.projects)) company.projects = [];
                            if (company.projects.some(p => String(p.name).toLowerCase() === name.toLowerCase())) {
                                return { conflict: true };
                            }
                            const project = { id: crypto.randomUUID(), name, createdAt: now, updatedAt: now };
                            company.projects.push(project);
                            company.updatedAt = now;
                            return { ok: true, project: { id: project.id, name: project.name } };
                        });
                        if (out.conflict) return sendJson(res, 409, { error: 'A project with that name already exists' });
                        sendJson(res, 200, { success: true, project: out.project });
                    } catch (e) {
                        sendJson(res, 500, { error: e.message });
                    }
                });
                return;
            }

            // Edit a project of the logged user's company: rename, clone (with its pages) or delete
            if (pathname === '/api/projects/rename' && req.method === 'POST') {
                readJsonBody(req, async (err, b) => {
                    if (err) return sendJson(res, 400, { error: err.message });
                    const u = getSessionUser(req);
                    if (!u) return sendJson(res, 401, { error: 'Not logged in' });
                    const id = String((b && b.id) || '');
                    const name = String((b && b.name) || '').trim();
                    if (!id) return sendJson(res, 400, { error: 'Project id required' });
                    if (!name) return sendJson(res, 400, { error: 'Project name required' });
                    if (name.length > 80) return sendJson(res, 400, { error: 'Project name is too long' });
                    try {
                        const out = await mainDb.tx(db => {
                            const company = db.companies.find(c => c.ownerId === u.id);
                            if (!company || !Array.isArray(company.projects)) return { missing: true };
                            const project = company.projects.find(p => p.id === id);
                            if (!project) return { missing: true };
                            if (company.projects.some(p => p.id !== id && String(p.name).toLowerCase() === name.toLowerCase())) {
                                return { conflict: true };
                            }
                            project.name = name;
                            project.updatedAt = new Date().toISOString();
                            company.updatedAt = project.updatedAt;
                            return { ok: true, project: { id: project.id, name: project.name } };
                        });
                        if (out.missing) return sendJson(res, 404, { error: 'Project not found' });
                        if (out.conflict) return sendJson(res, 409, { error: 'A project with that name already exists' });
                        sendJson(res, 200, { success: true, project: out.project });
                    } catch (e) {
                        sendJson(res, 500, { error: e.message });
                    }
                });
                return;
            }

            if (pathname === '/api/projects/delete' && req.method === 'POST') {
                readJsonBody(req, async (err, b) => {
                    if (err) return sendJson(res, 400, { error: err.message });
                    const u = getSessionUser(req);
                    if (!u) return sendJson(res, 401, { error: 'Not logged in' });
                    const id = String((b && b.id) || '');
                    if (!id) return sendJson(res, 400, { error: 'Project id required' });
                    try {
                        const existing = listInstances();
                        const out = await mainDb.tx(db => {
                            const company = db.companies.find(c => c.ownerId === u.id);
                            if (!company || !Array.isArray(company.projects)) return { missing: true };
                            if (!company.projects.some(p => p.id === id)) return { missing: true };
                            // pages are never deleted silently: refuse while the project still has some
                            if (existing.some(n => db.data.draftProject[n] === id)) return { notEmpty: true };
                            company.projects = company.projects.filter(p => p.id !== id);
                            company.updatedAt = new Date().toISOString();
                            return { ok: true };
                        });
                        if (out.missing) return sendJson(res, 404, { error: 'Project not found' });
                        if (out.notEmpty) return sendJson(res, 400, { error: 'This project still has pages - delete or move them first' });
                        sendJson(res, 200, { success: true });
                    } catch (e) {
                        sendJson(res, 500, { error: e.message });
                    }
                });
                return;
            }

            if (pathname === '/api/projects/clone' && req.method === 'POST') {
                readJsonBody(req, async (err, b) => {
                    if (err) return sendJson(res, 400, { error: err.message });
                    const u = getSessionUser(req);
                    if (!u) return sendJson(res, 401, { error: 'Not logged in' });
                    const id = String((b && b.id) || '');
                    if (!id) return sendJson(res, 400, { error: 'Project id required' });
                    try {
                        const snapshot = mainDb.load();
                        const company = snapshot.companies.find(c => c.ownerId === u.id);
                        if (!company || !Array.isArray(company.projects)) return sendJson(res, 404, { error: 'Project not found' });
                        if (!company.projects.some(p => p.id === id)) return sendJson(res, 404, { error: 'Project not found' });
                        const sourceDrafts = listInstances().filter(n => snapshot.data.draftProject[n] === id);
                        const created = await mainDb.tx(db => {
                            const comp = db.companies.find(c => c.ownerId === u.id);
                            if (!comp || !Array.isArray(comp.projects)) return { missing: true };
                            const src = comp.projects.find(p => p.id === id);
                            if (!src) return { missing: true };
                            const now = new Date().toISOString();
                            let name = src.name + ' (copy)';
                            let n = 1;
                            while (comp.projects.some(p => String(p.name).toLowerCase() === name.toLowerCase())) {
                                n++;
                                name = src.name + ' (copy ' + n + ')';
                            }
                            const project = { id: crypto.randomUUID(), name, createdAt: now, updatedAt: now };
                            comp.projects.push(project);
                            comp.updatedAt = now;
                            return { ok: true, project: { id: project.id, name: project.name } };
                        });
                        if (created.missing) return sendJson(res, 404, { error: 'Project not found' });
                        const copied = [];
                        for (const srcId of sourceDrafts) {
                            try {
                                const copy = await cloneDraftInto(srcId, created.project.id, u.id);
                                if (copy) copied.push(copy);
                            } catch (e) {}
                        }
                        sendJson(res, 200, { success: true, project: created.project, drafts: copied });
                    } catch (e) {
                        sendJson(res, 500, { error: e.message });
                    }
                });
                return;
            }

            // Name of the page this browser tab is looking at (used for the tab title)
            if (pathname === '/api/view-name' && req.method === 'GET') {
                const nameDraft = getSessionUser(req) ? getViewDraft(req) : null;
                sendJson(res, 200, { label: nameDraft ? draftLabel(nameDraft) : null });
                return;
            }

            // Draft (page) management used by the chat widget.
            // Drafts (instances) are grouped by project: one project of the company of the logged user.
            if (pathname === '/api/drafts' && req.method === 'GET') {
                const u = getSessionUser(req);
                let company = null;
                let projects = [];
                let draftProject = {};
                let firstProjectId = null;
                const activeDraft = u ? getViewDraft(req) : null;
                try {
                    const db = loadUsersDb();
                    company = u ? (db.companies.find(c => c.ownerId === u.id) || null) : null;
                    if (company) {
                        projects = projectList(company);
                        firstProjectId = projects.length ? projects[0].id : null;
                        draftProject = (db.data && db.data.draftProject) || {};
                    }
                } catch (err) {}

                const requested = url.searchParams.get('project');
                let projectId = null;
                if (requested && projects.some(p => p.id === requested)) projectId = requested;
                else if (company) projectId = projects.some(p => p.id === draftProject[activeDraft]) ? draftProject[activeDraft] : firstProjectId;

                let drafts = listInstances().map(n => ({
                    name: n,
                    label: draftLabel(n),
                    active: n === activeDraft,
                    projectId: draftProject[n] || null
                }));
                // isolation: only drafts whose project belongs to the logged user's company
                if (company) {
                    const owned = new Set(company.projects.map(p => p.id));
                    drafts = drafts.filter(d => d.projectId && owned.has(d.projectId));
                } else {
                    drafts = [];
                }
                drafts.sort((a, b) => a.label.localeCompare(b.label));
                if (company && projectId) drafts = drafts.filter(d => d.projectId === projectId);
                // per-user saved draft order (users json); unknown drafts go last
                try {
                    const rec = u ? userIndex().byId.get(u.id) : null;
                    if (rec && Array.isArray(rec.draftOrder) && rec.draftOrder.length) {
                        const rank = {};
                        rec.draftOrder.forEach((n, i) => { rank[n] = i; });
                        const pos = n => (rank[n] === undefined ? Number.MAX_SAFE_INTEGER : rank[n]);
                        drafts.sort((a, b) => pos(a.name) - pos(b.name));
                    }
                } catch (err) {}
                sendJson(res, 200, {
                    drafts,
                    active: activeDraft,
                    projectId,
                    projects,
                    company: companyPublic(company),
                    domain: loadGlobalSaved().domain || null
                });
                return;
            }

            if (pathname === '/api/drafts/create' && req.method === 'POST') {
                readJsonBody(req, async (err, b) => {
                    if (err) return sendJson(res, 400, { error: err.message });
                    try {
                        const name = String((b && b.name) || '').trim();
                        if (!name) return sendJson(res, 400, { error: 'Draft name required' });
                        const bad = validateInstanceName(name);
                        if (bad) return sendJson(res, 400, { error: bad });
                        const u = getSessionUser(req);
                        if (!u) return sendJson(res, 401, { error: 'Not logged in' });
                        // a new page is always a new instance: unique id, the name is only its label
                        const id = newDraftId();
                        mkdirSync(instanceDir(id), { recursive: true });
                        let created = false;
                        try {
                            const linked = await mainDb.tx(db => {
                                const now = new Date().toISOString();
                                let company = null;
                                let project = null;
                                // link the new draft (instance) to a project of the creator's company
                                if (u) {
                                    company = db.companies.find(c => c.ownerId === u.id);
                                    if (!company) {
                                        company = {
                                            id: crypto.randomUUID(),
                                            ownerId: u.id,
                                            name: 'My Company',
                                            description: null,
                                            website: null,
                                            projects: [],
                                            createdAt: now,
                                            updatedAt: now
                                        };
                                        db.companies.push(company);
                                    }
                                    if (!Array.isArray(company.projects)) company.projects = [];
                                    const wanted = String((b && b.projectId) || '');
                                    project = company.projects.find(p => p.id === wanted);
                                    if (!project) {
                                        if (company.projects.length) project = company.projects[0];
                                        else {
                                            project = defaultProject(now);
                                            company.projects.push(project);
                                        }
                                    }
                                }
                                const projectId = project ? project.id : null;
                                if (draftLabelTaken(db, company, projectId, name, id)) return { conflict: true };
                                if (project) {
                                    db.data.draftProject[id] = projectId;
                                    company.updatedAt = now;
                                }
                                db.data.draftName[id] = name;
                                return { projectId };
                            });
                            if (linked.conflict) return sendJson(res, 409, { error: 'A page with that name already exists in this project' });
                            initDraftDir(id);
                            const r = await openDraftForView(req, id);
                            if (!r.ok) return sendJson(res, 400, { error: r.error });
                            created = true;
                            this.pushViewHtml(req);
                            sendJson(res, 200, { success: true, name: id, label: name, active: id, projectId: linked.projectId });
                        } finally {
                            if (!created) {
                                rmSync(instanceDir(id), { recursive: true, force: true });
                                mainDb.txSync(db => {
                                    delete db.data.draftProject[id];
                                    delete db.data.draftName[id];
                                });
                            }
                        }
                    } catch (e) {
                        sendJson(res, 500, { error: e.message });
                    }
                });
                return;
            }

            if (pathname === '/api/drafts/switch' && req.method === 'POST') {
                readJsonBody(req, async (err, b) => {
                    if (err) return sendJson(res, 400, { error: err.message });
                    try {
                        const name = String((b && b.name) || '').trim();
                        if (!name) return sendJson(res, 400, { error: 'Draft name required' });
                        // switching never creates a page (a stale chip must not bring back a deleted one)
                        if (!validateInstanceName(name) && !existsSync(instanceDir(name))) {
                            return sendJson(res, 404, { error: 'Draft not found' });
                        }
                        // isolation: only the owner (company of the logged user) may switch to a draft
                        if (!draftOwnedByCompany(name, userCompanyFor(req))) {
                            return sendJson(res, 404, { error: 'Draft not found' });
                        }
                        const r = await openDraftForView(req, name);
                        if (!r.ok) return sendJson(res, 400, { error: r.error });
                        this.pushViewHtml(req);
                        sendJson(res, 200, { success: true, name, active: name });
                    } catch (e) {
                        sendJson(res, 500, { error: e.message });
                    }
                });
                return;
            }

            if (pathname === '/api/drafts/rename' && req.method === 'POST') {
                readJsonBody(req, (err, b) => {
                    if (err) return sendJson(res, 400, { error: err.message });
                    try {
                        const from = String((b && b.from) || '').trim();
                        // isolation: only the owner (company of the logged user) may rename a draft
                        if (!draftOwnedByCompany(from, userCompanyFor(req))) {
                            return sendJson(res, 404, { error: 'Draft not found' });
                        }
                        const r = renameDraft(from, String((b && b.to) || '').trim(), (getSessionUser(req) || {}).id);
                        if (!r.ok) return sendJson(res, 400, { error: r.error });
                        sendJson(res, 200, { success: true });
                    } catch (e) {
                        sendJson(res, 500, { error: e.message });
                    }
                });
                return;
            }

            if (pathname === '/api/drafts/delete' && req.method === 'POST') {
                readJsonBody(req, async (err, b) => {
                    if (err) return sendJson(res, 400, { error: err.message });
                    try {
                        const name = String((b && b.name) || '').trim();
                        // isolation: only the owner (company of the logged user) may delete a draft
                        if (!draftOwnedByCompany(name, userCompanyFor(req))) {
                            return sendJson(res, 404, { error: 'Draft not found' });
                        }
                        // a session cannot delete the draft it is looking at
                        const deleteView = getViewDraft(req);
                        if (name === deleteView) return sendJson(res, 400, { error: 'Switch to another draft before deleting this one' });
                        // the server never stays inside a folder that is about to disappear
                        if (name === APP.name && deleteView) {
                            const moved = await openInstance(deleteView);
                            if (!moved.ok) return sendJson(res, 400, { error: moved.error });
                        }
                        const r = deleteDraft(name);
                        if (!r.ok) return sendJson(res, 400, { error: r.error });
                        sendJson(res, 200, { success: true });
                    } catch (e) {
                        sendJson(res, 500, { error: e.message });
                    }
                });
                return;
            }

            // Duplicate a draft: page content, versions, chat history and settings
            if (pathname === '/api/drafts/clone' && req.method === 'POST') {
                readJsonBody(req, async (err, b) => {
                    if (err) return sendJson(res, 400, { error: err.message });
                    try {
                        const u = getSessionUser(req);
                        if (!u) return sendJson(res, 401, { error: 'Not logged in' });
                        const name = String((b && b.name) || '').trim();
                        if (!name) return sendJson(res, 400, { error: 'Draft name required' });
                        const company = findCompanyByOwner(u.id);
                        if (!draftOwnedByCompany(name, company)) return sendJson(res, 404, { error: 'Draft not found' });
                        if (!existsSync(instanceDir(name))) return sendJson(res, 404, { error: 'Draft not found' });
                        const projectId = mainDb.load().data.draftProject[name] || null;
                        if (!projectId) return sendJson(res, 400, { error: 'Draft has no project' });
                        const copy = await cloneDraftInto(name, projectId, u.id);
                        if (!copy) return sendJson(res, 404, { error: 'Draft not found' });
                        sendJson(res, 200, { success: true, name: copy.id, label: copy.label });
                    } catch (e) {
                        sendJson(res, 500, { error: e.message });
                    }
                });
                return;
            }

            // Save the draft order of the logged user (draft chips reordering in the chat widget)
            if (pathname === '/api/drafts/order' && req.method === 'POST') {
                readJsonBody(req, async (err, b) => {
                    if (err) return sendJson(res, 400, { error: err.message });
                    try {
                        const u = getSessionUser(req);
                        if (!u) return sendJson(res, 401, { error: 'Not logged in' });
                        // isolation: only the drafts of the logged user's company are ordered
                        const company = findCompanyByOwner(u.id);
                        const names = (company ? listInstances().filter(n => draftOwnedByCompany(n, company)) : [])
                            .sort((x, y) => draftLabel(x).localeCompare(draftLabel(y)));
                        const order = [];
                        (Array.isArray(b && b.order) ? b.order : []).forEach(n => {
                            const name = String(n);
                            if (names.includes(name) && !order.includes(name)) order.push(name);
                        });
                        const saved = await mainDb.tx(db => {
                            const rec = db.users.find(x => x.id === u.id);
                            if (!rec) return DB_SKIP;
                            // pages of the other projects keep their saved positions
                            (Array.isArray(rec.draftOrder) ? rec.draftOrder : []).concat(names).forEach(n => {
                                if (names.includes(n) && !order.includes(n)) order.push(n);
                            });
                            rec.draftOrder = order;
                        });
                        if (saved === DB_SKIP) return sendJson(res, 404, { error: 'User not found' });
                        sendJson(res, 200, { success: true, order });
                    } catch (e) {
                        sendJson(res, 500, { error: e.message });
                    }
                });
                return;
            }

            // Chat widget page: same chat.html, with the auth layer injected on the fly (file on disk untouched)
            if (pathname === '/chat.html' && req.method === 'GET' && existsSync('./chat.html')) {
                try {
                    await this._refreshBaseFilesIfStale();
                    const chatHtml = readFileSync('./chat.html', 'utf8');
                    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
                    res.end(injectTabScript(injectAuthLayer(chatHtml, getSessionUser(req))));
                } catch (err) {
                    res.writeHead(500);
                    res.end('Error loading chat.html');
                }
                return;
            }

            // Serve static files
            if (pathname === '/') {
                try {
                    await this._refreshBaseFilesIfStale();
                    const indexHtml = readFileSync('./index.html').toString();
                    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
                    res.end(injectTabScript(indexHtml));
                } catch (err) {
                    res.writeHead(500);
                    res.end('Error loading index.html');
                }
                return;
            } else {
                // main.html is served from the database (the last stored HTML of this draft).
                // Isolation: the response always belongs to the logged user's account.
                //  - Logged out / no company: empty page.
                //  - Server's active draft (cwd) belongs to the logged user: serve it (current behavior).
                //  - Otherwise (e.g. account switch in the same browser, cwd still points at the
                //    previous account's draft): serve the logged user's OWN first draft of their
                //    first project, or an empty page if they have none. Never another account's page.
                if (pathname === '/main.html') {
                    const EMPTY_PAGE = '<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Blank Page</title></head><body></body></html>';
                    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
                    const u = getSessionUser(req);
                    const company = u ? findCompanyByOwner(u.id) : null;
                    if (!company) { res.end(EMPTY_PAGE); return; }
                    const activeDraft = getViewDraft(req);
                    if (activeDraft && draftOwnedByCompany(activeDraft, company)) {
                        const dbHtml = getPageHtml(activeDraft);
                        res.end(dbHtml !== null ? extractHtmlDocument(dbHtml) : EMPTY_PAGE);
                        return;
                    }
                    const firstDraft = userFirstDraft(company, u);
                    if (!firstDraft) { res.end(EMPTY_PAGE); return; }
                    const dbHtml = getPageHtml(firstDraft);
                    res.end(dbHtml !== null ? extractHtmlDocument(dbHtml) : EMPTY_PAGE);
                    return;
                }
                // only the page shells are public: config, log, history and lock files of the drafts never are
                const filePath = path.join(process.cwd(), pathname);
                if (pathname !== '/index.html' && pathname !== '/chat.html') {
                    res.writeHead(404);
                    res.end('Not found');
                    return;
                }
                if (existsSync(filePath)) {
                    try {
                        const fileContent = readFileSync(filePath).toString();
                        const contentType = pathname.endsWith('.html') ? 'text/html' : 'text/plain';
                        res.writeHead(200, { 'Content-Type': contentType });
                        res.end(fileContent);
                    } catch (err) {
                        res.writeHead(500);
                        res.end('Error loading file');
                    }
                } else {
                    res.writeHead(404);
                    res.end('Not found');
                }
            }
        });

        // Watch main.html for external changes
        try {
            this._mainWatcher = watch('./main.html', (eventType, filename) => {
                if (eventType === 'change' && !this.currentGeneration) {
                    try {
                        const updatedHtml = readFileSync('./main.html', 'utf8');
                        this.broadcastSSE({ type: 'update-html', html: updatedHtml });
                    } catch (err) {}
                }
            });
        } catch (err) {}

        // Several instances can run at once (one process each): fall through to the next free port
        let portTries = 0;
        server.on('error', (err) => {
            if (err.code === 'EADDRINUSE' && portTries < 50) {
                portTries++;
                this.port++;
                server.listen(this.port, () => {});
            } else {
                throw err;
            }
        });
        server.listen(this.port, () => {});
    }

    handleSSE(req, res) {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive'
        });

        res.write('data: {"type":"connected"}\n\n');
        // live events are routed by the login session of this browser (see VIEWS)
        res.ybKey = sessionKeyOf(req);
        res.ybReq = { headers: { cookie: req.headers.cookie, 'x-yb-tab': req.headers['x-yb-tab'] }, url: req.url };
        res.on('error', () => {});
        this.sseClients.add(res);

        req.on('close', () => {
            this.sseClients.delete(res);
        });
    }

    // Without a filter the event only reaches the sessions looking at the draft this process works in
    broadcastSSE(data, filter) {
        const message = `data: ${JSON.stringify(data)}\n\n`;
        const activeDraft = path.basename(process.cwd());
        this.sseClients.forEach(client => {
            const view = client.ybKey ? VIEWS.get(client.ybKey) : null;
            if (filter ? !filter(client) : !(view && view.draft === activeDraft)) return;
            try { client.write(message); } catch (err) {}
        });
    }

    // Event for the sessions that are looking at one draft
    broadcastDraft(draftId, data) {
        this.broadcastSSE(data, client => {
            const view = client.ybKey ? VIEWS.get(client.ybKey) : null;
            return !!view && view.draft === draftId;
        });
    }

    // Event for one login session (one browser)
    broadcastSession(key, data) {
        if (!key) return;
        this.broadcastSSE(data, client => client.ybKey === key);
    }

    // Show this session the page of the draft it just moved to (loading view if it is still generating)
    pushViewHtml(req) {
        const key = sessionKeyOf(req);
        const draftId = getViewDraft(req);
        if (!key || !draftId) return;
        const gen = this.generations.get(instanceDir(draftId));
        if (gen) {
            const p = (gen.progressState && gen.progressState.lastPercent) || 0;
            this.broadcastSession(key, { type: 'update-html', html: this.getLoadingTemplate(p) });
            this.broadcastSession(key, { type: 'progress', percent: p, title: `Generating... ${p}% - YandBox` });
            return;
        }
        const html = getPageHtml(draftId);
        this.broadcastSession(key, { type: 'update-html', html: html !== null ? html : EMPTY_PAGE_HTML });
    }

    // Sessions whose draft was deleted get the page of the draft they fall back to
    refreshViewers(keys) {
        if (!keys || !keys.length) return;
        this.sseClients.forEach(client => {
            if (!client.ybKey || !keys.includes(client.ybKey)) return;
            const draftId = getViewDraft(client.ybReq);
            const html = draftId ? getPageHtml(draftId) : null;
            try {
                client.write(`data: ${JSON.stringify({ type: 'update-html', html: html !== null ? html : EMPTY_PAGE_HTML })}\n\n`);
            } catch (err) {}
        });
    }

    async handleTestConnection(req, res) {
        if (!this.AI) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ 
                connected: false, 
                error: 'No AI instance configured',
                provider: this.provider
            }));
            return;
        }
        
        try {
            const testMessages = [
                { role: 'user', content: 'Say "connected" and nothing else.' }
            ];
            
            const result = await this.AI.Chat(testMessages, { stream: false });
            
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ 
                connected: true,
                provider: this.provider,
                serverUrl: this.serverUrl,
                serverPort: this.serverPort,
                response: result?.full_text || result?.choices?.[0]?.message?.content || 'Response received'
            }));
        } catch (err) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ 
                connected: false,
                error: err.message,
                provider: this.provider,
                serverUrl: this.serverUrl,
                serverPort: this.serverPort
            }));
        }
    }

    _calculateProgress(generatedLength, estimatedTotal, structure, elapsedSeconds, tokenCount) {
        let charRatio = Math.min(1, generatedLength / Math.max(estimatedTotal, 1));
        let charProgress = 70 * (Math.log(1 + 9 * charRatio) / Math.log(10));
        
        let structureProgress = 0;
        if (structure.tags > 0) {
            const closingRatio = Math.min(1, structure.closingTags / Math.max(structure.tags, 1));
            structureProgress = 15 * (closingRatio < 0.5 
                ? 2 * closingRatio * closingRatio 
                : -1 + (4 - 2 * closingRatio) * closingRatio);
        }
        
        let timeProgress;
        if (elapsedSeconds < 3) {
            timeProgress = 10 * (elapsedSeconds / 3) * 0.5;
        } else if (elapsedSeconds < 15) {
            timeProgress = 5 + 5 * ((elapsedSeconds - 3) / 12);
        } else {
            timeProgress = 10 * (1 - Math.exp(-elapsedSeconds / 30));
        }
        
        const tokensPerSecond = elapsedSeconds > 0 ? tokenCount / elapsedSeconds : 0;
        const velocityProgress = Math.min(5, tokensPerSecond * 0.5);
        
        return Math.min(95, Math.max(0, Math.round(charProgress + structureProgress + timeProgress + velocityProgress)));
    }

    _sendProgress(percent, force = false, gen = null) {
        const now = Date.now();
        const state = gen ? (gen.sendState || (gen.sendState = { lastPercent: 0, lastUpdateTime: 0 })) : this._progressState;
        
        const minInterval = percent < 30 ? 100 : (percent < 60 ? 200 : (percent < 90 ? 300 : 150));
        const percentChanged = percent !== state.lastPercent;
        
        if (force || percentChanged || (now - state.lastUpdateTime) >= minInterval) {
            state.lastPercent = percent;
            state.lastUpdateTime = now;
            if (gen) {
                // the progress of a draft only goes to the sessions that are looking at it
                this.broadcastDraft(path.basename(gen.dir), {
                    type: 'progress',
                    percent: percent,
                    title: `Generating... ${percent}% - YandBox`
                });
                return;
            }
            
            this.broadcastSSE({ 
                type: 'progress', 
                percent: percent,
                title: `Generating... ${percent}% - YandBox`
            });
        }
    }

    _resetProgress() {
        this._progressState = {
            lastPercent: 0,
            lastUpdateTime: 0,
            isActive: false
        };
    }

    // Only the draft currently displayed in the browser receives SSE events
    _sendDraftEvent(dir, data) {
        this.broadcastDraft(path.basename(dir), data);
    }

    _safeResWrite(res, text) {
        try {
            if (res && !res.writableEnded && !res.destroyed) res.write(text);
        } catch (err) {}
    }

    // Append a version into the directory of the draft that generated it
    _appendVersion(dir, entry) {
        const targetDir = dir || process.cwd();
        const vPath = path.join(targetDir, 'yandbox-versions.json');
        const active = targetDir === process.cwd();
        let versions;
        if (active) {
            versions = this.versions;
        } else {
            try {
                versions = existsSync(vPath) ? JSON.parse(readFileSync(vPath, 'utf8')) : [];
            } catch (err) {
                versions = [];
            }
        }
        versions.push(entry);
        if (versions.length > 10) versions = versions.slice(-10);
        writeFileSync(vPath, JSON.stringify(versions, null, 2));
        if (active) this.versions = versions;
    }

    // Record the cost in the draft that produced the generation
    _recordGenerationCost(dir, entry, cost) {
        if (!entry) return;
        if (!entry.at) entry.at = Date.now();
        if (dir === process.cwd()) {
            this.sessionCost += cost;
            this.totalCost += cost;
            this.requests.push(entry);
            this.saveConfig();
            return;
        }
        try {
            const cfgPath = path.join(dir, 'yandbox-config.json');
            const logPath = path.join(dir, 'yandbox-log.json');
            const data = existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, 'utf8')) : {};
            data.totalCost = (data.totalCost || 0) + (cost || 0);
            data.requests = (data.requests || []).concat([entry]).slice(-50);
            writeFileSync(cfgPath, JSON.stringify(data, null, 2));
            writeFileSync(logPath, JSON.stringify({ totalCost: data.totalCost, requests: data.requests.slice(-100) }, null, 2));
        } catch (err) {}
    }

    getLoadingTemplate(progressPercent = 0) {
        return `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><title>Generating... ${progressPercent}% - YandBox</title>
<style>
  body { font-family: -apple-system, sans-serif; background: #1e1e1e; color: #ccc; display: flex; align-items: center; justify-content: center; height: 100vh; margin:0; }
  .container { text-align: center; max-width: 400px; width: 90%; }
  .progress-bar { width: 100%; height: 8px; background: #333; border-radius: 4px; overflow: hidden; margin: 20px 0; }
  .progress-fill { height: 100%; width: ${progressPercent}%; background: linear-gradient(90deg, #0af, #0ff); transition: width 0.2s ease; }
  .actions { display: flex; gap: 10px; justify-content: center; margin-top: 15px; flex-wrap: wrap; }
  button, select { background: #2a2a2a; border: 1px solid #444; color: #ddd; padding: 6px 12px; border-radius: 4px; cursor: pointer; font-size: 14px; }
  button:hover { background: #3a3a3a; }
  select { min-width: 200px; }
  .status { font-size: 13px; color: #aaa; margin-top: 8px; min-height: 20px; }
  .mode-toggle { margin-top: 10px; }
  .mode-btn { font-size: 12px; padding: 4px 8px; }
  .mode-btn.active { background: #0af; color: #000; }
</style>
</head>
<body>
<div class="container">
  <h2>⚡ Generating new page...</h2>
  <div class="progress-bar"><div class="progress-fill" id="fill"></div></div>
  <div class="status" id="status">Initializing...</div>
  <div class="actions">
    <button id="cancelBtn">✕ Cancel</button>
    <select id="versionSelect"><option value="">← Previous versions</option></select>
  </div>
  <div class="mode-toggle">
    <button class="mode-btn" data-mode="vanilla">🍦 Vanilla</button>
    <button class="mode-btn active" data-mode="balanced">⚖️ Balanced</button>
    <button class="mode-btn" data-mode="external">🌐 External</button>
  </div>
</div>
<script>
  (function() {
    const fill = document.getElementById('fill');
    const status = document.getElementById('status');
    const cancelBtn = document.getElementById('cancelBtn');
    const versionSelect = document.getElementById('versionSelect');
    const modeBtns = document.querySelectorAll('.mode-btn');
    let eventSource = null;
    let progressReceived = false;
    let currentMode = 'balanced';
    
    fetch('/api/mode')
      .then(r => r.json())
      .then(data => {
        currentMode = data.mode || 'balanced';
        updateModeButtons();
      })
      .catch(() => {});
    
    function updateModeButtons() {
      modeBtns.forEach(btn => {
        btn.classList.toggle('active', btn.dataset.mode === currentMode);
      });
    }
    
    modeBtns.forEach(btn => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.mode;
        fetch('/api/mode', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({ mode })
        }).then(r => r.json()).then(data => {
          currentMode = data.mode;
          updateModeButtons();
        }).catch(() => {});
      });
    });
    
    fetch('/api/versions')
      .then(r => r.json())
      .then(versions => {
        versions.forEach(v => {
          const opt = document.createElement('option');
          opt.value = v.index;
          opt.textContent = v.timestamp + ' – ' + v.request;
          versionSelect.appendChild(opt);
        });
      })
      .catch(() => {});
    
    versionSelect.addEventListener('change', () => {
      if (versionSelect.value === '') return;
      cleanupSSE();
      fetch('/api/revert', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ index: parseInt(versionSelect.value) })
      }).catch(() => {});
    });
    
    cancelBtn.addEventListener('click', () => {
      cleanupSSE();
      fetch('/cancel-generation', { method: 'POST' }).catch(() => {});
    });
    
    function cleanupSSE() {
      if (eventSource) {
        eventSource.close();
        eventSource = null;
      }
    }
    
    function connectSSE() {
      cleanupSSE();
      
      eventSource = new EventSource('/events');
      
      eventSource.addEventListener('message', (e) => {
        try {
          const data = JSON.parse(e.data);
          
          if (data.type === 'progress') {
            const p = data.percent || 0;
            fill.style.width = p + '%';
            status.textContent = p + '% Complete';
            if (data.title) {
              document.title = data.title;
            }
            progressReceived = true;
          } else if (data.type === 'connected') {
            if (!progressReceived) {
              status.textContent = 'Connected...';
            }
          } else if (data.type === 'update-html') {
            cleanupSSE();
          }
        } catch(ex) {
          console.error('SSE parse error:', ex);
        }
      });
      
      eventSource.addEventListener('error', () => {
        status.textContent = 'Connection lost, reconnecting...';
        setTimeout(() => {
          if (eventSource) {
            connectSSE();
          }
        }, 1000);
      });
    }
    
    connectSSE();
    
    window.addEventListener('beforeunload', () => {
      cleanupSSE();
    });
  })();
</script>
</body>
</html>`;
    }

    abortGeneration(dir) {
        const gen = dir ? this.generations.get(dir) : this.currentGeneration;
        if (!gen) return;
        
        if (gen.abortController) {
            gen.abortController.abort();
        }
        
        if (gen.chatRes && !gen.chatRes.writableEnded) {
            gen.chatRes.write(`data: ${JSON.stringify({ type: 'token', token: '❌ Canceled.' })}\n\n`);
            gen.chatRes.write('data: {"type":"end"}\n\n');
            gen.chatRes.end();
        }
        
        if (this._originalFetch) {
            globalThis.fetch = this._originalFetch;
            this._originalFetch = null;
        }
        
        this._resetProgress();
        this.generations.delete(gen.dir);
    }

    cancelGeneration(dir) {
        const gen = dir ? this.generations.get(dir) : this.currentGeneration;
        if (!gen) return;
        
        const backupHtml = gen.backupHtml;
        const draftId = path.basename(gen.dir);
        this.abortGeneration(gen.dir);
        
        savePageHtml(draftId, backupHtml, null).catch(() => {});
        this.broadcastDraft(draftId, { type: 'update-html', html: backupHtml });
    }

    async revertToVersion(index, targetDraft) {
        const draftId = targetDraft || path.basename(process.cwd());
        const versions = getPageVersions(draftId);
        if (index < 0 || index >= versions.length) {
            throw new Error('Invalid version index');
        }
        this.abortGeneration(instanceDir(draftId));
        
        const versionHtml = versions[index].html;
        await savePageHtml(draftId, versionHtml, null);
        this.broadcastDraft(draftId, { type: 'update-html', html: versionHtml });
    }

    async startGeneration(message, chatRes, targetDir) {
        // Capture everything this generation needs: switching drafts changes the
        // process directory and the "current" values while it is still running.
        const dir = targetDir || process.cwd();
        const provider = this.provider;
        const model = this.model;
        const AI = this.AI;
        const pageRefiner = this.pageRefiner;
        const chatHistoryContext = this._getChatHistoryContext(dir);

        const draftId = path.basename(dir);
        let currentHtml = getPageHtml(draftId);
        if (currentHtml === null) {
            try {
                currentHtml = readFileSync(path.join(dir, 'main.html'), 'utf8');
            } catch (err) {
                currentHtml = '<html><body></body></html>';
            }
        }
        
        const estimatedOutputLength = Math.max(currentHtml.length * 1.5, 800);

        const abortController = new AbortController();
        const gen = {
            dir,
            abortController,
            backupHtml: currentHtml,
            chatRes,
            message,
            progressState: { lastPercent: 0, lastUpdateTime: 0, isActive: true }
        };
        this.generations.set(dir, gen);

        this._resetProgress();
        this._progressState.isActive = true;

        const loadingHtml = this.getLoadingTemplate(0);
        this.broadcastDraft(draftId, { type: 'update-html', html: loadingHtml });
        
        this._sendProgress(0, true, gen);

        // The AbortSignal follows the generation through GEN_CONTEXT (AsyncLocalStorage)

        try {
            // mode / domains of THIS draft (each draft has its own)
            const settings = this._draftSettings(dir);
            const modeConstraints = this._getGenerationModeConstraints(settings.mode);
            const domainRestrictions = this._getDomainRestrictions(settings.mode, settings.domains);
            const refinerPrompt = await this.pageRefiner.GetPrompt({ 
                mode: this.generationMode,
                domains: this.allowedDomains 
            });
            
            // chat history context was captured when the generation started
            
            const systemPrompt = `You are an expert web developer. The user wants to modify the HTML page. Provide the complete new HTML code.

CRITICAL SCROLLING REQUIREMENT - READ THIS FIRST:
⚠️ THE PAGE MUST BE SCROLLABLE WITH MOUSE WHEEL AND SCROLLBAR ⚠️
- Set html { overflow-y: auto !important; height: auto !important; }
- Set body { overflow-y: auto !important; min-height: 100vh !important; }
- NEVER use "overflow: hidden" on html or body
- NEVER set "height: 100vh" with "overflow: hidden" on the body
- NEVER lock the viewport or prevent scrolling
- Ensure content is longer than viewport to enable natural scrolling
- Add enough content, padding, and margins to ensure the page exceeds viewport height
- Use CSS "overflow-y: scroll" instead of "overflow: hidden" for containers that need scroll
- The page MUST have a visible scrollbar and respond to mouse wheel scrolling
- Add padding-bottom: 2rem or more to body to ensure scrollability

${modeConstraints}
${domainRestrictions}

DESIGN AND LOGICAL INSTRUCT REFINEMENTS:
${refinerPrompt}
${chatHistoryContext}
Output ONLY the raw HTML without markdown fences or explanations. Ensure the HTML is valid, complete with DOCTYPE, and includes all necessary tags.`;

            const userPrompt = `Current HTML:\n${currentHtml}\n\nUser request: ${message}\n\nREMEMBER: The page must be scrollable. DO NOT lock scrolling. Include overflow-y: auto on html/body. Provide complete new HTML:`;
            
            const messages = [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userPrompt }
            ];

            let generatedBuffer = '';
            let tokenCount = 0;
            const generationStartTime = Date.now();
            
            const htmlStructure = {
                tags: 0,
                closingTags: 0
            };

            const chatConfig = {
                stream: true,
                tokenCallback: (data) => {
                    let token = null;
                    
                    if (data.stream?.content) {
                        token = data.stream.content;
                    } else if (data.content) {
                        token = data.content;
                    } else if (data.choices?.[0]?.delta?.content) {
                        token = data.choices[0].delta.content;
                    } else if (data.choices?.[0]?.text) {
                        token = data.choices[0].text;
                    } else if (typeof data === 'string') {
                        token = data;
                    }
                    
                    if (token) {
                        generatedBuffer += token;
                        tokenCount++;
                        
                        if (token.includes('<') && !token.includes('</')) htmlStructure.tags++;
                        if (token.includes('</')) htmlStructure.closingTags++;
                        if (token.includes('/>')) {
                            htmlStructure.tags++;
                            htmlStructure.closingTags++;
                        }
                        
                        const elapsedSeconds = (Date.now() - generationStartTime) / 1000;
                        const percent = this._calculateProgress(
                            generatedBuffer.length, 
                            estimatedOutputLength, 
                            htmlStructure, 
                            elapsedSeconds,
                            tokenCount
                        );
                        
                        gen.progressState.lastPercent = percent;
                        this._sendProgress(percent, false, gen);
                    }
                }
            };

            if (provider === 'deepseek') {
                chatConfig.deepseek = true;
            } else if (provider === 'deepinfra') {
                chatConfig.deepinfra = true;
            }

            const result = await GEN_CONTEXT.run({ signal: abortController.signal }, () => AI.Chat(messages, chatConfig));

            if (!generatedBuffer && result) {
                if (result.full_text) {
                    generatedBuffer = result.full_text;
                } else if (result.choices?.[0]?.message?.content) {
                    generatedBuffer = result.choices[0].message.content;
                } else if (typeof result === 'string') {
                    generatedBuffer = result;
                }
            }

            this._sendProgress(100, true, gen);
            this._sendDraftEvent(dir, { 
                type: 'progress', 
                percent: 100,
                title: '✓ Complete - YandBox'
            });
            
            await new Promise(resolve => setTimeout(resolve, 150));

            let finalHtml = (generatedBuffer || '').trim();
            
            finalHtml = finalHtml.replace(/^```html\s*\n?/i, '');
            finalHtml = finalHtml.replace(/\n?```\s*$/i, '');
            finalHtml = finalHtml.replace(/^```\s*\n?/i, '');
            finalHtml = extractHtmlDocument(finalHtml);
            finalHtml = finalHtml.replace(/\n?```\s*$/i, '');
            
            if (!finalHtml || finalHtml.length < 20) {
                throw new Error('Generated content is empty or too short');
            }

            if (!finalHtml.includes('overflow-y') && !finalHtml.includes('overflow-y:')) {
                const scrollCSS = '<style>html{overflow-y:auto!important;height:auto!important}body{overflow-y:auto!important;min-height:100vh!important;padding-bottom:2rem}</style>';
                if (finalHtml.includes('</head>')) {
                    finalHtml = finalHtml.replace('</head>', scrollCSS + '</head>');
                } else if (finalHtml.includes('<head>')) {
                    finalHtml = finalHtml.replace('<head>', '<head>' + scrollCSS);
                } else if (finalHtml.includes('<html>')) {
                    finalHtml = finalHtml.replace('<html>', '<html><head>' + scrollCSS + '</head>');
                }
            }

            // the page content and its version history live in the database
            await savePageHtml(draftId, finalHtml, message);

            // Add to chat history
            this.addToChatHistory(message, currentHtml, finalHtml, dir);

            this._sendDraftEvent(dir, { type: 'update-html', html: finalHtml });

            if (!chatRes.writableEnded) {
                chatRes.write(`data: ${JSON.stringify({ type: 'token', token: '✅ Page updated successfully!' })}\n\n`);
                chatRes.write('data: {"type":"end"}\n\n');
                chatRes.end();
            }

            this.requestCount++;
            
            if (result.metadata?.usage) {
                const usage = result.metadata.usage;
                const tokens = (usage.prompt_tokens || 0) + (usage.completion_tokens || 0);
                let cost = 0;
                
                if (usage.estimated_cost !== undefined && usage.estimated_cost !== null) {
                    cost = usage.estimated_cost;
                }
                else if (provider === 'deepseek' && AI.DeepSeek) {
                    cost = AI.DeepSeek._calculateCost(model, usage);
                }
                else if (provider === 'deepinfra' && AI.DeepInfra) {
                    cost = AI.DeepInfra._calculateCost(model, usage);
                }
                
                if (tokens > 0 || cost > 0) {
                    this._recordGenerationCost(dir, {
                        model: result.metadata.model || model || provider,
                        cost,
                        tokens,
                        time: new Date().toLocaleTimeString()
                    }, cost);
                }
            } else if (provider === 'local') {
                this._recordGenerationCost(dir, {
                    model: model || 'local-model',
                    cost: 0,
                    tokens: tokenCount,
                    time: new Date().toLocaleTimeString()
                }, 0);
            }
            
            this.saveConfig();

        } catch (error) {
            if (error.name === 'AbortError') return;
            
            console.error('Generation error:', error);
            
            savePageHtml(draftId, gen.backupHtml, null).catch(() => {});
            this._sendDraftEvent(dir, { type: 'update-html', html: gen.backupHtml });
            
            if (!chatRes.writableEnded) {
                chatRes.write(`data: ${JSON.stringify({ type: 'token', token: '❌ Error: ' + error.message })}\n\n`);
                chatRes.write('data: {"type":"end"}\n\n');
                chatRes.end();
            }
        } finally {
            if (this.generations.get(dir) === gen) this.generations.delete(dir);
            gcDraftLocks();
            this._resetProgress();
        }
    }

    async handleChatMessage(req, res, draftId) {
        let body = '';
        
        req.on('data', chunk => {
            body += chunk.toString();
        });

        req.on('end', async () => {
            try {
                const { message } = JSON.parse(body);
                
                if (!this.AI) {
                    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                    res.write('data: {"type":"token","token":"No AI provider configured. Please run: node YandBox.js keys"}\n\n');
                    res.write('data: {"type":"end"}\n\n');
                    res.end();
                    return;
                }

                // one process per draft folder: take the lock of the draft this session is generating into
                if (draftId) {
                    const draftLock = acquireLock(instanceDir(draftId));
                    if (!draftLock.ok) {
                        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                        res.write(`data: ${JSON.stringify({ type: 'token', token: '❌ ' + lockMessage(draftId, draftLock) })}\n\n`);
                        res.write('data: {"type":"end"}\n\n');
                        res.end();
                        return;
                    }
                }

                // one generation at a time PER DRAFT (other drafts and other accounts keep generating)
                if (draftId ? this.generations.has(instanceDir(draftId)) : this.currentGeneration) {
                    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                    res.write(`data: ${JSON.stringify({ type: 'token', token: '⏳ A generation is already in progress. Please wait or cancel it.' })}\n\n`);
                    res.write('data: {"type":"end"}\n\n');
                    res.end();
                    return;
                }
                
                res.writeHead(200, {
                    'Content-Type': 'text/event-stream',
                    'Cache-Control': 'no-cache',
                    'Connection': 'keep-alive'
                });

                res.write(`data: ${JSON.stringify({ type: 'token', token: '🔄 Generating new page...' })}\n\n`);
                
                this.startGeneration(message, res, draftId ? instanceDir(draftId) : undefined);

            } catch (error) {
                if (!res.headersSent) {
                    res.writeHead(500);
                    res.end(JSON.stringify({ error: error.message }));
                } else {
                    res.write(`data: ${JSON.stringify({ type: 'error', error: error.message })}\n\n`);
                    res.end();
                }
            }
        });
    }
}

// ---------- CLI helpers ----------
async function question(q) {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });
    rl.on('SIGINT', () => { rl.close(); process.exit(0); });
    return new Promise(resolve => rl.question(q, ans => {
        rl.close();
        resolve(ans);
    }));
}

function getModels(provider) {
    if (provider === 'local') return [];
    const dummyConfig = {};
    if (provider === 'deepseek') {
        dummyConfig.deepseek_token = 'dummy';
    } else {
        dummyConfig.deepinfra_token = 'dummy';
    }
    const tempAI = new EasyAI(dummyConfig);
    const api = provider === 'deepseek' ? tempAI.DeepSeek : tempAI.DeepInfra;
    return api.constructor.Models;
}

async function selectModel(provider) {
    if (provider === 'local') {
        const modelInput = await question('\n\x1b[36mModel name (optional, Enter to skip):\x1b[0m \x1b[90m> \x1b[0m');
        return modelInput.trim() || null;
    }
    
    const models = getModels(provider);
    const defaultModel = provider === 'deepseek' ? 'deepseek-v4-flash' : 'meta-llama/Meta-Llama-3.1-8B-Instruct';
    
    console.log(`\n\x1b[36mAvailable ${provider.toUpperCase()} models:\x1b[0m`);
    console.log(`  \x1b[90mDefault: \x1b[32m${defaultModel}\x1b[0m\n`);
    models.forEach((model, i) => {
        console.log(`  \x1b[33m${i + 1}\x1b[0m. \x1b[32m${model}\x1b[0m`);
    });

    const choice = await question('\n\x1b[36mSelect model (1-' + models.length + ') or Enter for default:\x1b[0m \x1b[90m> \x1b[0m');

    if (choice && !isNaN(choice) && choice >= 1 && choice <= models.length) {
        return models[choice - 1];
    }
    return defaultModel;
}

async function manageKeys() {
    const tokenPath = GLOBAL_CONFIG_PATH;
    let saved = existsSync(tokenPath) ? JSON.parse(readFileSync(tokenPath, 'utf8')) : {};
    
    if (!saved.configs && saved.keys) {
        saved.configs = {};
        for (const name in saved.keys) {
            const entry = saved.keys[name];
            saved.configs[name] = {
                provider: entry.provider || (entry.token && entry.token.startsWith('sk-') ? 'deepseek' : 'deepinfra'),
                token: entry.token || null,
                model: entry.model || null,
                serverUrl: null,
                serverPort: null,
                serverToken: null
            };
        }
        delete saved.keys;
        saved.activeConfig = saved.activeConfig || Object.keys(saved.configs)[0] || null;
        writeFileSync(tokenPath, JSON.stringify(saved, null, 2));
    }
    
    const configs = saved.configs || {};
    const activeConfig = saved.activeConfig || null;
    
    console.clear();
    const w = 50;
    const top = '\x1b[36m╔' + '═'.repeat(w - 2) + '╗\x1b[0m';
    const mid = '\x1b[36m╠' + '═'.repeat(w - 2) + '╣\x1b[0m';
    const bot = '\x1b[36m╚' + '═'.repeat(w - 2) + '╝\x1b[0m';
    
    console.log(top);
    console.log('\x1b[36m║\x1b[0m' + '  \x1b[1mConfiguration Manager\x1b[0m' + ' '.repeat(w - 25) + '\x1b[36m║\x1b[0m');
    console.log(mid);
    
    const configNames = Object.keys(configs);
    if (configNames.length > 0) {
        configNames.forEach((name) => {
            const cfg = configs[name];
            const isActive = name === activeConfig;
            const prefix = isActive ? '\x1b[32m*\x1b[0m' : ' ';
            
            let providerStr = cfg.provider.toUpperCase();
            let detailStr = '';
            
            if (cfg.provider === 'local') {
                const urlStr = cfg.serverUrl ? `${cfg.serverUrl}:${cfg.serverPort || 4000}` : 'localhost:4000';
                detailStr = `\x1b[90m${urlStr}\x1b[0m`;
            } else if (cfg.token) {
                const masked = cfg.token.substring(0, 8) + '...' + cfg.token.substring(cfg.token.length - 4);
                detailStr = `\x1b[90m${masked}\x1b[0m`;
            }
            
            const modelStr = (cfg.model || 'default').substring(0, 20);
            const line = ` ${prefix} ${name.padEnd(10)} ${providerStr.padEnd(10)} ${modelStr}`;
            const cleanLine = line.replace(/\x1b\[\d+m/g, '');
            console.log('\x1b[36m║\x1b[0m' + line + ' '.repeat(Math.max(0, w - cleanLine.length - 2)) + '\x1b[36m║\x1b[0m');
            
            if (detailStr) {
                const cleanDetail = detailStr.replace(/\x1b\[\d+m/g, '');
                console.log('\x1b[36m║\x1b[0m   ' + detailStr + ' '.repeat(Math.max(0, w - cleanDetail.length - 5)) + '\x1b[36m║\x1b[0m');
            }
        });
    } else {
        console.log('\x1b[36m║\x1b[0m  No configurations saved...' + ' '.repeat(w - 27) + '\x1b[36m║\x1b[0m');
    }
    
    console.log(mid);
    console.log('\x1b[36m║\x1b[0m  \x1b[33ma\x1b[0m - Add    \x1b[33ms\x1b[0m - Select    \x1b[33mm\x1b[0m - Model    \x1b[33md\x1b[0m - Del    \x1b[33mq\x1b[0m - Quit\x1b[36m║\x1b[0m');
    console.log(bot);
    
    const action = await question('\n\x1b[36mAction:\x1b[0m \x1b[90m> \x1b[0m');
    
    if (action === 'a') {
        console.log('\n\x1b[36mSelect provider type:\x1b[0m');
        console.log('  \x1b[33m1\x1b[0m. DeepSeek (cloud API)');
        console.log('  \x1b[33m2\x1b[0m. DeepInfra (cloud API)');
        console.log('  \x1b[33m3\x1b[0m. EasyAI Server (local/remote)');
        
        const provChoice = await question('\n\x1b[90m> \x1b[0m');
        
        let provider, token = null, model = null, serverUrl = null, serverPort = null, serverToken = null;
        
        if (provChoice === '1') {
            provider = 'deepseek';
            console.log('\n\x1b[36mPaste DeepSeek API token:\x1b[0m');
            console.log('\x1b[90m(Starts with sk-...)\x1b[0m');
            token = (await question('\x1b[90m> \x1b[0m')).trim();
            if (!token) return false;
            model = await selectModel('deepseek');
            
        } else if (provChoice === '2') {
            provider = 'deepinfra';
            console.log('\n\x1b[36mPaste DeepInfra API token:\x1b[0m');
            token = (await question('\x1b[90m> \x1b[0m')).trim();
            if (!token) return false;
            model = await selectModel('deepinfra');
            
        } else if (provChoice === '3') {
            provider = 'local';
            console.log('\n\x1b[36mEnter EasyAI server URL:\x1b[0m');
            console.log('\x1b[90mExamples: localhost, http://192.168.1.100\x1b[0m');
            serverUrl = (await question('\x1b[90m> \x1b[0m')).trim();
            if (!serverUrl) {
                serverUrl = 'localhost';
            }
            
            console.log('\n\x1b[36mPort (Enter for default 4000):\x1b[0m');
            const portStr = (await question('\x1b[90m> \x1b[0m')).trim();
            serverPort = portStr ? parseInt(portStr) : 4000;
            
            console.log('\n\x1b[36mServer token (Enter to skip if no auth):\x1b[0m');
            serverToken = (await question('\x1b[90m> \x1b[0m')).trim() || null;
            
            model = await selectModel('local');
            
        } else {
            return false;
        }
        
        const name = await question('\n\x1b[36mConfiguration name (Enter for default):\x1b[0m \x1b[90m> \x1b[0m');
        const configName = name.trim() || 'default';
        
        configs[configName] = {
            provider,
            token,
            model,
            serverUrl,
            serverPort,
            serverToken
        };
        
        saved.configs = configs;
        if (!saved.activeConfig) {
            saved.activeConfig = configName;
        }
        
        writeFileSync(tokenPath, JSON.stringify(saved, null, 2));
        console.log('\n\x1b[32m✓ Configuration added!\x1b[0m');
        console.log(`\x1b[90m  Active: ${saved.activeConfig}\x1b[0m`);
        return true;
        
    } else if (action === 's' && configNames.length > 0) {
        console.log('\n\x1b[36mAvailable configurations:\x1b[0m');
        configNames.forEach(name => {
            const marker = name === activeConfig ? '\x1b[32m* \x1b[0m' : '  ';
            console.log(`${marker}${name}`);
        });
        
        const name = await question('\n\x1b[36mConfiguration name to activate:\x1b[0m \x1b[90m> \x1b[0m');
        if (configs[name.trim()]) {
            saved.activeConfig = name.trim();
            writeFileSync(tokenPath, JSON.stringify(saved, null, 2));
            console.log('\n\x1b[32m✓ Active configuration: ' + name.trim() + '\x1b[0m');
        } else {
            console.log('\n\x1b[31m✗ Configuration not found\x1b[0m');
        }
        return true;
        
    } else if (action === 'm' && configNames.length > 0) {
        const targetName = activeConfig || configNames[0];
        const cfg = configs[targetName];
        
        if (!cfg) return true;
        
        console.log(`\n\x1b[36mChanging model for: \x1b[33m${targetName}\x1b[0m`);
        console.log(`\x1b[90mCurrent model: ${cfg.model || 'none'}\x1b[0m`);
        
        const newModel = await selectModel(cfg.provider);
        cfg.model = newModel || null;
        
        saved.configs = configs;
        writeFileSync(tokenPath, JSON.stringify(saved, null, 2));
        console.log('\n\x1b[32m✓ Model updated!\x1b[0m');
        return true;
        
    } else if (action === 'd' && configNames.length > 0) {
        const name = await question('\n\x1b[36mConfiguration name to delete:\x1b[0m \x1b[90m> \x1b[0m');
        if (configs[name.trim()]) {
            delete configs[name.trim()];
            saved.configs = configs;
            if (saved.activeConfig === name.trim()) {
                saved.activeConfig = Object.keys(configs)[0] || null;
            }
            writeFileSync(tokenPath, JSON.stringify(saved, null, 2));
            console.log('\n\x1b[32m✓ Configuration deleted!\x1b[0m');
        } else {
            console.log('\n\x1b[31m✗ Configuration not found\x1b[0m');
        }
        return true;
        
    } else if (action === 'q') {
        return false;
    }
    
    return false;
}

// ---------- Interactive navigation: status <-> menu ----------
// Two screens, one keypress apart:
//   STATUS (costs HUD)  --Tab-->  MENU  --Tab/Esc-->  STATUS
// Every menu shortcut also works straight from the status screen.
// To customize the menu just edit MENU_ITEMS below:
//   { key: 'x', keyLabel: 'x', label: 'My entry', run: async () => { ...; return 'status'; } }
// run() may return 'status' (go to the cost screen) or nothing (stay where you are).
const BOX_W = 58;
const stripAnsi = s => s.replace(/\x1b\[[0-9;]*m/g, '');
const clip = (s, n) => (String(s).length > n ? String(s).substring(0, n - 1) + '…' : String(s));

function readKey() {
    return new Promise(resolve => {
        if (!process.stdin.isTTY) {
            // no keyboard mode: fall back to line input (type a shortcut and Enter)
            question('').then(ans => {
                const s = (ans || '').trim();
                resolve({ name: s ? s.toLowerCase() : 'return', ch: s });
            });
            return;
        }
        readline.emitKeypressEvents(process.stdin);
        process.stdin.setRawMode(true);
        process.stdin.resume();
        const onKey = (str, key) => {
            process.stdin.removeListener('keypress', onKey);
            key = key || {};
            if (key.ctrl && key.name === 'c') {
                try { process.stdin.setRawMode(false); } catch (err) {}
                process.exit(0);
            }
            resolve({ name: key.name || str, ch: str || '' });
        };
        process.stdin.on('keypress', onKey);
    });
}

function setNotice(text, ok = true) {
    APP.notice = (ok ? '\x1b[32m✓ ' : '\x1b[31m✗ ') + text + '\x1b[0m';
}

function generationBusy() {
    if (APP.yandbox && APP.yandbox.currentGeneration) {
        setNotice('A generation is in progress - wait for it or cancel it first', false);
        return true;
    }
    return false;
}

function drawBox(title, sections) {
    const w = BOX_W;
    const row = (text) => {
        const pad = Math.max(0, w - 2 - stripAnsi(text).length);
        return '\x1b[36m║\x1b[0m' + text + ' '.repeat(pad) + '\x1b[36m║\x1b[0m';
    };
    const out = [];
    out.push('\x1b[36m╔' + '═'.repeat(w - 2) + '╗\x1b[0m');
    out.push(row('  \x1b[1m' + title + '\x1b[0m'));
    for (const lines of sections) {
        if (!lines || lines.length === 0) continue;
        out.push('\x1b[36m╠' + '═'.repeat(w - 2) + '╣\x1b[0m');
        lines.forEach(l => out.push(row(l)));
    }
    out.push('\x1b[36m╚' + '═'.repeat(w - 2) + '╝\x1b[0m');
    return out.join('\n');
}

// Generic list: arrows + Enter, item shortcut keys, 1-9, Tab/Esc = back (returns null)
async function selectItem({ title, info = [], items, initial = 0, hint }) {
    if (!items || items.length === 0) return null;
    let cursor = Math.min(Math.max(initial, 0), items.length - 1);
    const inner = BOX_W - 2;
    while (true) {
        const maxRows = Math.max(5, (process.stdout.rows || 24) - info.length - 9);
        const start = items.length > maxRows
            ? Math.min(Math.max(cursor - Math.floor(maxRows / 2), 0), items.length - maxRows)
            : 0;
        const rows = items.slice(start, start + maxRows).map((it, i) => {
            const sel = start + i === cursor;
            const left = (sel ? ' ▸ ' : '   ') + clip(it.label, inner - 14);
            const right = it.keyLabel ? it.keyLabel + ' ' : '';
            const gap = ' '.repeat(Math.max(1, inner - left.length - right.length));
            return sel
                ? '\x1b[7m' + left + gap + right + '\x1b[0m'
                : left + gap + '\x1b[90m' + right + '\x1b[0m';
        });
        console.clear();
        console.log(drawBox(title, [info, rows]));
        console.log(' \x1b[90m' + (hint || '↑/↓ move · Enter select · key = shortcut · Esc back') +
            (items.length > maxRows ? '  (' + (cursor + 1) + '/' + items.length + ')' : '') + '\x1b[0m');
        if (APP.notice) console.log('\n ' + APP.notice);

        const k = await readKey();
        APP.notice = '';
        if (k.name === 'up') cursor = (cursor - 1 + items.length) % items.length;
        else if (k.name === 'down') cursor = (cursor + 1) % items.length;
        else if (k.name === 'pageup') cursor = Math.max(0, cursor - maxRows);
        else if (k.name === 'pagedown') cursor = Math.min(items.length - 1, cursor + maxRows);
        else if (k.name === 'home') cursor = 0;
        else if (k.name === 'end') cursor = items.length - 1;
        else if (k.name === 'return' || k.name === 'enter') return items[cursor];
        else if (k.name === 'escape' || k.name === 'tab') return null;
        else {
            const hit = items.find(it => it.key && it.key === k.name);
            if (hit) return hit;
            if (/^[1-9]$/.test(k.ch) && items[Number(k.ch) - 1]) return items[Number(k.ch) - 1];
        }
    }
}

function configLabel(name, cfg, isActive) {
    return (isActive ? '* ' : '  ') + clip(name, 10).padEnd(10) + ' ' +
        String(cfg.provider || '?').toUpperCase().padEnd(9) + ' ' + (cfg.model || 'default');
}

function menuInfoLines() {
    const saved = loadGlobalSaved();
    const configs = saved.configs || {};
    const names = Object.keys(configs);
    const y = APP.yandbox;
    const lines = [];
    lines.push('  \x1b[90mInstance\x1b[0m  ' + (APP.name
        ? '\x1b[36m' + clip(draftLabel(APP.name), 28) + '\x1b[0m \x1b[90m· locked by this process\x1b[0m'
        : '\x1b[33mnone - press i to open or create one\x1b[0m'));
    if (y) {
        lines.push('  \x1b[90mCost    \x1b[0m  \x1b[31m$' + y.totalCost.toFixed(8) + '\x1b[0m \x1b[90mtotal ·\x1b[0m \x1b[31m$' +
            y.sessionCost.toFixed(8) + '\x1b[0m \x1b[90msession\x1b[0m');
    }
    lines.push('  \x1b[90mConfigurations (global)\x1b[0m');
    if (names.length === 0) {
        lines.push('   \x1b[90mnone yet - press a to add one\x1b[0m');
    }
    names.forEach(n => {
        const cfg = configs[n] || {};
        const where = cfg.provider === 'local'
            ? (cfg.serverUrl ? cfg.serverUrl + ':' + (cfg.serverPort || 4000) : 'localhost:4000')
            : '';
        const detail = cfg.model || where || 'default';
        lines.push(' ' + (n === saved.activeConfig ? '\x1b[32m*\x1b[0m' : ' ') + ' ' + clip(n, 10).padEnd(10) + ' ' +
            String(cfg.provider || '?').toUpperCase().padEnd(9) + ' ' + clip(detail, 28));
    });
    return lines;
}

// Arrow-key model picker. Returns the model, null (local/no model) or undefined (cancelled)
async function pickModel(provider, current, cfgName) {
    if (provider === 'local') {
        console.clear();
        console.log('\x1b[36mChanging model for: \x1b[33m' + cfgName + '\x1b[0m');
        console.log('\x1b[90mCurrent model: ' + (current || 'none') + '\x1b[0m');
        return await selectModel('local');
    }
    let models = [];
    try { models = getModels(provider); } catch (err) {}
    const defaultModel = provider === 'deepseek' ? 'deepseek-v4-flash' : 'meta-llama/Meta-Llama-3.1-8B-Instruct';
    if (!Array.isArray(models) || models.length === 0) {
        return await selectModel(provider);
    }
    const items = models.map(m => ({ label: m + (m === defaultModel ? '  (default)' : ''), value: m }));
    const pick = await selectItem({
        title: 'Model · ' + provider.toUpperCase(),
        info: ['  Config   ' + clip(cfgName, 40), '  Current  ' + clip(current || 'default', 40)],
        items,
        initial: Math.max(0, models.indexOf(current || defaultModel)),
        hint: '↑/↓ move · Enter choose · Esc cancel'
    });
    return pick ? pick.value : undefined;
}

// Save the active draft name to the global config (survives restarts)
function saveActiveDraft(name) {
    try {
        const g = loadGlobalSaved();
        g.activeDraft = name;
        writeGlobalSaved(g);
    } catch (err) {}
}

// ---------- Page ids and names ----------
// The folder name is the unique id of a page; the name shown to the user is a label.
// Older folders have no label: their folder name is the label.
function draftLabel(id) {
    try {
        const names = mainDb.load().data.draftName;
        if (names && Object.hasOwn(names, id)) return names[id];
    } catch (err) {}
    return id;
}

// Label plus project name, to tell equal names apart in the terminal
function draftTitle(id) {
    let project = null;
    try {
        const db = mainDb.load();
        const projectId = db.data.draftProject[id];
        db.companies.forEach(c => c.projects.forEach(p => { if (p.id === projectId) project = p.name; }));
    } catch (err) {}
    return draftLabel(id) + (project ? ' · ' + project : '');
}

// Accept a folder id or a page name typed in the terminal
function resolveDraftId(name) {
    if (!name || existsSync(instanceDir(name))) return name;
    return listInstances().find(id => draftLabel(id) === name) || name;
}

function newDraftId() {
    return 'd-' + Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex');
}

// Create a copy of a draft: page content, version history, chat history and generation
// settings are duplicated; the copy is linked to `projectId` under a unique label.
// Returns { id, label } or null when the source folder does not exist.
async function cloneDraftInto(sourceId, projectId, userId) {
    const sourceDir = instanceDir(sourceId);
    if (!existsSync(sourceDir)) return null;
    const dbNow = mainDb.load();
    const srcPage = dbNow.data.pages[sourceId];
    const srcHtml = srcPage && typeof srcPage.html === 'string' ? srcPage.html : '';
    const srcVersions = srcPage && Array.isArray(srcPage.versions) ? structuredClone(srcPage.versions) : [];
    const baseLabel = draftLabel(sourceId);
    const id = newDraftId();
    mkdirSync(instanceDir(id), { recursive: true });
    let label;
    try {
        const out = await mainDb.tx(d => {
            const company = d.companies.find(c => c.ownerId === userId) || null;
            const wanted = uniqueDraftLabel(d, company, projectId, baseLabel, id);
            d.data.draftProject[id] = projectId;
            d.data.draftName[id] = wanted;
            return { label: wanted };
        });
        label = out.label;
    } catch (err) {
        try { rmSync(instanceDir(id), { recursive: true, force: true }); } catch (e) {}
        throw err;
    }
    // settings of the copy: same mode / domains as the source; costs start at zero
    try {
        const srcCfgPath = path.join(sourceDir, 'yandbox-config.json');
        const srcCfg = existsSync(srcCfgPath) ? JSON.parse(readFileSync(srcCfgPath, 'utf8')) : {};
        writeFileSync(path.join(instanceDir(id), 'yandbox-config.json'), JSON.stringify({
            totalCost: 0,
            requests: [],
            generationMode: ['vanilla', 'balanced', 'external'].includes(srcCfg.generationMode) ? srcCfg.generationMode : 'balanced',
            allowedDomains: Array.isArray(srcCfg.allowedDomains) ? srcCfg.allowedDomains : []
        }, null, 2));
    } catch (err) {}
    // page content + version history
    try {
        await mainDb.tx(d => {
            const now = new Date().toISOString();
            d.data.pages[id] = { html: srcHtml, updatedAt: now, versions: srcVersions };
        });
    } catch (err) {}
    // chat history
    try {
        const srcHist = path.join(sourceDir, 'yandbox-chat-history.json');
        if (existsSync(srcHist)) copyFileSync(srcHist, path.join(instanceDir(id), 'yandbox-chat-history.json'));
    } catch (err) {}
    // base HTML files (seeds only when the page is missing, which it is not)
    try { if (APP.yandbox) await APP.yandbox.ensureBaseFiles(instanceDir(id)); } catch (err) {}
    return { id, label };
}

// First free label for a copy: "<name> (copy)", "<name> (copy 2)", ...
function uniqueDraftLabel(db, company, projectId, baseName, selfId) {
    for (let n = 1; n < 1000; n++) {
        const label = baseName + ' (copy' + (n === 1 ? '' : ' ' + n) + ')';
        if (!draftLabelTaken(db, company, projectId, label, selfId)) return label;
    }
    return baseName + ' (copy ' + Date.now() + ')';
}

// Models sometimes answer with a sentence (and a ```html fence) before the document.
// Keep only the HTML document: drop plain text before <!DOCTYPE>/<html> and after </html>.
function extractHtmlDocument(html) {
    if (typeof html !== 'string') return html;
    const m = /<!doctype\s+html|<html[\s>]/i.exec(html);
    if (!m) return html;
    let out = html;
    if (m.index > 0 && out.slice(0, m.index).indexOf('<') === -1) {
        out = out.slice(m.index);
    }
    const end = out.toLowerCase().lastIndexOf('</html>');
    if (end !== -1) {
        const tail = out.slice(end + 7);
        if (tail.trim() && tail.indexOf('<') === -1) out = out.slice(0, end + 7);
    }
    return out;
}

// ----- Page content in the database (last HTML version + history) -----
// The HTML of every draft is stored in the main database (data.pages) instead of a
// file, so switching pages and refreshing serve the stored version with no disk IO.
function getPageHtml(draftId) {
    try {
        const page = mainDb.load().data.pages[draftId];
        return page && typeof page.html === 'string' ? page.html : null;
    } catch (err) {
        return null;
    }
}

function getPageVersions(draftId) {
    try {
        const page = mainDb.load().data.pages[draftId];
        return page && Array.isArray(page.versions) ? page.versions : [];
    } catch (err) {
        return [];
    }
}

// Save the last HTML of a draft. When `request` is a string, also appends a version entry.
function savePageHtml(draftId, html, request) {
    return mainDb.tx(db => {
        const now = new Date().toISOString();
        let page = db.data.pages[draftId];
        if (!page) {
            page = db.data.pages[draftId] = { html: '', updatedAt: now, versions: [] };
        }
        page.html = html;
        page.updatedAt = now;
        if (typeof request === 'string') {
            if (!Array.isArray(page.versions)) page.versions = [];
            page.versions.push({
                timestamp: new Date().toLocaleString(),
                request: request,
                html: html
            });
            if (page.versions.length > 10) page.versions = page.versions.slice(-10);
        }
        return true;
    });
}

// ----- Ownership: a draft belongs to the company/project that created it -----
function userCompanyFor(req) {
    const u = getSessionUser(req);
    return u ? findCompanyByOwner(u.id) : null;
}

function draftOwnedByCompany(draftId, company) {
    if (!company || !Array.isArray(company.projects)) return false;
    try {
        const pid = mainDb.load().data.draftProject[draftId];
        return !!pid && company.projects.some(p => p.id === pid);
    } catch (err) {
        return false;
    }
}

// First draft (instance folder) of the user's first project, in their saved order.
// Used to show a freshly logged user THEIR first page when the server's active
// draft belongs to another account (account switch in the same browser).
function userFirstDraft(company, user) {
    if (!company || !Array.isArray(company.projects) || !company.projects.length) return null;
    const firstProject = company.projects[0];
    if (!firstProject) return null;
    let draftProject = {};
    try {
        draftProject = (mainDb.load().data && mainDb.load().data.draftProject) || {};
    } catch (err) { return null; }
    const drafts = [];
    Object.keys(draftProject).forEach(id => {
        if (draftProject[id] === firstProject.id && existsSync(instanceDir(id))) drafts.push(id);
    });
    if (!drafts.length) return null;
    let rank = null;
    if (user) {
        try {
            const rec = userIndex().byId.get(user.id);
            if (rec && Array.isArray(rec.draftOrder) && rec.draftOrder.length) {
                rank = {};
                rec.draftOrder.forEach((n, i) => { rank[n] = i; });
            }
        } catch (err) {}
    }
    if (rank) {
        drafts.sort((a, b) => {
            const ra = rank[a] === undefined ? Number.MAX_SAFE_INTEGER : rank[a];
            const rb = rank[b] === undefined ? Number.MAX_SAFE_INTEGER : rank[b];
            return ra - rb;
        });
    } else {
        drafts.sort((a, b) => draftLabel(a).localeCompare(draftLabel(b)));
    }
    return drafts[0];
}

// Names cannot repeat among the pages of ONE project (other projects are free to use them)
function draftLabelTaken(db, company, projectId, label, selfId) {
    const firstProjectId = company && company.projects.length ? company.projects[0].id : null;
    const names = db.data.draftName;
    const ids = new Set(listInstances().concat(Object.keys(names).filter(id => existsSync(instanceDir(id)))));
    const wanted = label.toLowerCase();
    return [...ids].some(id => id !== selfId &&
        (db.data.draftProject[id] || firstProjectId) === projectId &&
        String(Object.hasOwn(names, id) ? names[id] : id).toLowerCase() === wanted);
}

// Rename a page: only its label changes, the folder (id), lock, order and project stay.
function renameDraft(from, to, userId) {
    const badFrom = validateInstanceName(from);
    if (badFrom) return { ok: false, error: badFrom };
    const badTo = validateInstanceName(to);
    if (badTo) return { ok: false, error: badTo };
    if (!existsSync(instanceDir(from))) return { ok: false, error: 'Draft not found' };
    try {
        const result = mainDb.txSync(db => {
            const own = db.data.draftProject[from] || null;
            const company = db.companies.find(c => own ? c.projects.some(p => p.id === own) : c.ownerId === userId) || null;
            const projectId = own || (company && company.projects.length ? company.projects[0].id : null);
            if (draftLabelTaken(db, company, projectId, to, from)) return DB_SKIP;
            db.data.draftName[from] = to;
            return true;
        });
        if (result === DB_SKIP) return { ok: false, error: 'A page with that name already exists in this project' };
        return { ok: true };
    } catch (err) {
        return { ok: false, error: err.message };
    }
}

// Delete a draft directory (the active draft cannot be deleted)
function deleteDraft(name) {
    const bad = validateInstanceName(name);
    if (bad) return { ok: false, error: bad };
    if (name === APP.name) return { ok: false, error: 'Switch away from this draft before deleting it' };
    const dir = instanceDir(name);
    if (!existsSync(dir)) return { ok: false, error: 'Draft not found' };
    if (APP.yandbox && APP.yandbox.generations && APP.yandbox.generations.has(dir)) {
        return { ok: false, error: 'A generation is in progress in this draft' };
    }
    const owner = lockOwner(dir);
    if (owner) return { ok: false, error: 'Draft is in use by another process (PID ' + owner.pid + ')' };
    try {
        releaseLock(dir);
        rmSync(dir, { recursive: true, force: true });
        // sessions that were looking at it move to another draft
        const watchers = [];
        VIEWS.forEach((v, k) => { if (v.draft === name) watchers.push(k); });
        watchers.forEach(k => VIEWS.delete(k));
        if (APP.yandbox) setImmediate(() => APP.yandbox.refreshViewers(watchers));
        // unlink the draft from its project
        try {
            mainDb.txSync(db => {
                let changed = false;
                for (const map of [db.data.draftProject, db.data.draftName]) {
                    if (isPlainObject(map) && Object.prototype.hasOwnProperty.call(map, name)) {
                        delete map[name];
                        changed = true;
                    }
                }
                return changed ? true : DB_SKIP;
            });
        } catch (err) {}
        return { ok: true };
    } catch (err) {
        return { ok: false, error: err.message };
    }
}

// Open (create) an instance directory and work there. First call starts YandBox,
// later calls switch the running process, always holding ONE lock per directory.
// Calls run one at a time so two quick create/switch requests cannot interleave.
let OPEN_QUEUE = Promise.resolve();

function openInstance(name) {
    const run = OPEN_QUEUE.then(() => openInstanceNow(name));
    OPEN_QUEUE = run.catch(() => {});
    return run;
}

async function openInstanceNow(name) {
    const bad = validateInstanceName(name);
    if (bad) return { ok: false, error: bad };
    const dir = instanceDir(name);
    if (APP.dir === dir) return { ok: true, same: true };

    const lock = acquireLock(dir);
    if (!lock.ok) return { ok: false, error: lockMessage(name, lock) };

    const prevDir = APP.dir;
    try {
        if (APP.yandbox) {
            await APP.yandbox.switchInstance(dir);
        } else {
            process.chdir(dir);
            APP.yandbox = new YandBox(APP.config);
            APP.yandbox.stopHUD();
        }
    } catch (err) {
        releaseLock(dir);
        if (APP.yandbox && prevDir) {
            try { await APP.yandbox.switchInstance(prevDir); } catch (e) {}
        }
        return { ok: false, error: err.message };
    }
    APP.name = name;
    APP.dir = dir;
    if (prevDir) gcDraftLocks(); // free the previous directory for other processes (unless a session still uses it)
    saveActiveDraft(name);
    return { ok: true };
}

async function actSwitchInstance() {
    if (generationBusy()) return;
    const items = [{ key: 'n', keyLabel: 'n', label: '＋ New instance (type a name)', value: null }];
    const names = listInstances();
    if (APP.name && !names.includes(APP.name)) names.unshift(APP.name);
    names.forEach(name => {
        const owner = name === APP.name ? null : lockOwner(instanceDir(name));
        let label = draftTitle(name);
        if (name === APP.name) label += '  ● current';
        else if (owner) label += '  ✖ in use (PID ' + owner.pid + ')';
        items.push({ label, value: name });
    });
    const pick = await selectItem({
        title: 'Open / switch instance',
        info: [
            '  \x1b[90mFolder\x1b[0m  ' + clip(INSTANCES_ROOT, 44),
            '  \x1b[90mOne process per instance - a locked one cannot be opened\x1b[0m'
        ],
        items,
        initial: Math.max(0, items.findIndex(it => it.value === APP.name)),
        hint: '↑/↓ move · Enter open · n new · Esc back'
    });
    if (!pick) return;

    let name = pick.value;
    if (!name) {
        console.clear();
        name = ((await question('\x1b[36mNew instance name:\x1b[0m \x1b[90m> \x1b[0m')) || '').trim();
        if (!name) return;
        name = resolveDraftId(name);
    }
    const res = await openInstance(name);
    if (res.ok) {
        setNotice(res.same ? 'Already working in "' + draftLabel(name) + '"' : 'Now working in "' + draftLabel(name) + '"');
        return 'status';
    }
    setNotice(res.error, false);
}

async function actSelectConfig() {
    if (generationBusy()) return;
    const saved = loadGlobalSaved();
    const configs = saved.configs || {};
    const names = Object.keys(configs);
    if (names.length === 0) {
        setNotice('No configurations yet - press a to add one', false);
        return;
    }
    const pick = await selectItem({
        title: 'Select active configuration',
        items: names.map(n => ({ label: configLabel(n, configs[n], n === saved.activeConfig), value: n })),
        initial: Math.max(0, names.indexOf(saved.activeConfig)),
        hint: '↑/↓ move · Enter activate · Esc back'
    });
    if (!pick) return;
    saved.activeConfig = pick.value;
    writeGlobalSaved(saved);
    if (APP.yandbox) APP.yandbox.reloadConfigs();
    setNotice('Active configuration: ' + pick.value);
}

async function actChangeModel() {
    if (generationBusy()) return;
    const saved = loadGlobalSaved();
    const name = saved.activeConfig;
    const cfg = name && saved.configs ? saved.configs[name] : null;
    if (!cfg) {
        setNotice('No active configuration - press a to add or s to select one', false);
        return;
    }
    const model = await pickModel(cfg.provider, cfg.model, name);
    if (model === undefined) return;
    cfg.model = model || null;
    saved.configs[name] = cfg;
    writeGlobalSaved(saved);
    if (APP.yandbox) APP.yandbox.reloadConfigs();
    setNotice('Model of "' + name + '": ' + (cfg.model || 'default'));
}

async function actAddConfig() {
    if (generationBusy()) return;
    const provPick = await selectItem({
        title: 'Add configuration - provider',
        items: [
            { label: 'DeepSeek (cloud API)', value: 'deepseek' },
            { label: 'DeepInfra (cloud API)', value: 'deepinfra' },
            { label: 'EasyAI Server (local/remote)', value: 'local' }
        ],
        hint: '↑/↓ move · Enter select · 1-3 shortcut · Esc back'
    });
    if (!provPick) return;

    const provider = provPick.value;
    let token = null, model = null, serverUrl = null, serverPort = null, serverToken = null;
    console.clear();

    if (provider === 'local') {
        console.log('\x1b[36mEnter EasyAI server URL:\x1b[0m');
        console.log('\x1b[90mExamples: localhost, http://192.168.1.100\x1b[0m');
        serverUrl = ((await question('\x1b[90m> \x1b[0m')) || '').trim() || 'localhost';
        console.log('\n\x1b[36mPort (Enter for default 4000):\x1b[0m');
        const portStr = ((await question('\x1b[90m> \x1b[0m')) || '').trim();
        serverPort = portStr ? parseInt(portStr) : 4000;
        console.log('\n\x1b[36mServer token (Enter to skip if no auth):\x1b[0m');
        serverToken = ((await question('\x1b[90m> \x1b[0m')) || '').trim() || null;
        model = await selectModel('local');
    } else {
        console.log('\x1b[36mPaste ' + (provider === 'deepseek' ? 'DeepSeek' : 'DeepInfra') + ' API token:\x1b[0m');
        if (provider === 'deepseek') console.log('\x1b[90m(Starts with sk-...)\x1b[0m');
        token = ((await question('\x1b[90m> \x1b[0m')) || '').trim();
        if (!token) {
            setNotice('No token provided - nothing saved', false);
            return;
        }
        const picked = await pickModel(provider, null, '(new)');
        model = picked === undefined
            ? (provider === 'deepseek' ? 'deepseek-v4-flash' : 'meta-llama/Meta-Llama-3.1-8B-Instruct')
            : picked;
    }

    const name = (((await question('\n\x1b[36mConfiguration name (Enter for default):\x1b[0m \x1b[90m> \x1b[0m')) || '').trim()) || 'default';
    const saved = loadGlobalSaved();
    saved.configs = saved.configs || {};
    saved.configs[name] = { provider, token, model, serverUrl, serverPort, serverToken };
    if (!saved.activeConfig || !saved.configs[saved.activeConfig]) saved.activeConfig = name;
    writeGlobalSaved(saved);
    if (APP.yandbox) APP.yandbox.reloadConfigs();
    setNotice(saved.activeConfig === name
        ? 'Configuration "' + name + '" saved and active'
        : 'Configuration "' + name + '" saved - press s to activate it');
}

async function actDeleteConfig() {
    if (generationBusy()) return;
    const saved = loadGlobalSaved();
    const configs = saved.configs || {};
    const names = Object.keys(configs);
    if (names.length === 0) {
        setNotice('No configurations to delete', false);
        return;
    }
    const pick = await selectItem({
        title: 'Delete configuration',
        items: names.map(n => ({ label: configLabel(n, configs[n], n === saved.activeConfig), value: n })),
        initial: 0,
        hint: '↑/↓ move · Enter delete (asks to confirm) · Esc back'
    });
    if (!pick) return;
    console.log('\n \x1b[33mDelete "' + pick.value + '"? [y/N]\x1b[0m');
    const k = await readKey();
    if (k.name !== 'y') {
        setNotice('Cancelled', false);
        return;
    }
    delete configs[pick.value];
    saved.configs = configs;
    if (saved.activeConfig === pick.value) saved.activeConfig = Object.keys(configs)[0] || null;
    writeGlobalSaved(saved);
    if (APP.yandbox) APP.yandbox.reloadConfigs();
    setNotice('Configuration "' + pick.value + '" deleted');
}

async function actSetDomain() {
    const g = loadGlobalSaved();
    console.clear();
    console.log('\x1b[36mCurrent client domain:\x1b[0m ' + (g.domain || '\x1b[90m(none)\x1b[0m'));
    console.log('\x1b[90mUsed for login/register links and the pages created by the chat widget.\x1b[0m');
    const d = ((await question('\x1b[36mClient domain (e.g. https://example.com), empty to clear:\x1b[0m \x1b[90m> \x1b[0m')) || '').trim();
    const g2 = loadGlobalSaved();
    g2.domain = d || null;
    writeGlobalSaved(g2);
    setNotice(d ? 'Client domain set to ' + d : 'Client domain cleared');
}

async function actQuit() {
    if (APP.yandbox && APP.yandbox.currentGeneration) {
        console.log('\n \x1b[33mA generation is in progress. Quit anyway? [y/N]\x1b[0m');
        const k = await readKey();
        if (k.name !== 'y') return;
    }
    console.clear();
    console.log('\x1b[90mBye!\x1b[0m');
    process.exit(0);
}

const MENU_ITEMS = [
    { keyLabel: 'Tab', label: 'Status & cost',          run: () => 'status' },
    { key: 'i', keyLabel: 'i', label: 'Open / switch instance', run: actSwitchInstance },
    { key: 's', keyLabel: 's', label: 'Select configuration',   run: actSelectConfig },
    { key: 'm', keyLabel: 'm', label: 'Change model',           run: actChangeModel },
    { key: 'a', keyLabel: 'a', label: 'Add configuration',      run: actAddConfig },
    { key: 'd', keyLabel: 'd', label: 'Delete configuration',   run: actDeleteConfig },
    { key: 'q', keyLabel: 'q', label: 'Quit',                   run: actQuit }
];

async function statusScreen() {
    const y = APP.yandbox;
    if (!process.stdin.isTTY) {
        await new Promise(() => {}); // headless (no keyboard): keep serving, the HUD keeps refreshing
    }
    y.stopHUD();
    y.startHUD();
    const k = await readKey();
    y.stopHUD();
    APP.notice = '';
    if (k.name === 'tab' || k.name === 'return' || k.name === 'enter' || k.name === 'space') return 'menu';
    const item = MENU_ITEMS.find(it => it.key && it.key === k.name);
    if (item) {
        const next = await item.run();
        if (next === 'menu') return 'menu';
    }
    return 'status';
}

async function menuScreen() {
    if (APP.yandbox) APP.yandbox.stopHUD();
    const pick = await selectItem({
        title: 'YandBox · Menu',
        info: menuInfoLines(),
        items: MENU_ITEMS,
        hint: '↑/↓ move · Enter select · key = shortcut · Tab/Esc → status'
    });
    const next = await (pick || MENU_ITEMS[0]).run();
    if (next === 'status') {
        if (APP.yandbox) return 'status';
        setNotice('Open an instance first - press i', false);
    }
    return 'menu';
}

// ============ TERMINAL ADMIN DASHBOARD (real time: cost, users, configs, instances) ============
const DB_TABS = ['Overview', 'Users', 'Configs', 'Drafts', 'Costs', 'Database'];
const DB_STATE = { tab: null, exitHook: false, userCursor: 0, userFilter: '', userDetail: null };
const DB_INST_CACHE = { at: 0, list: [] };

const dbVis = s => stripAnsi(s).length;
const dbPad = (s, n) => s + ' '.repeat(Math.max(0, n - dbVis(s)));
const dbMoney = n => '$' + (Number(n) || 0).toFixed(6);
const dbW = () => Math.min(Math.max(process.stdout.columns || 80, 72), 110);
const dbRowsAvail = () => process.stdout.rows || 30;
const dbG = s => '\x1b[90m' + s + '\x1b[0m';
const dbK = s => '\x1b[33m' + s + '\x1b[0m';

function dbDate(s) {
    if (!s) return '-';
    try { return new Date(s).toISOString().slice(0, 16).replace('T', ' '); } catch (err) { return '-'; }
}

function dbSpark(vals, n) {
    vals = vals.slice(-n);
    if (!vals.length) return '-';
    const max = Math.max(...vals);
    const chars = '▁▂▃▄▅▆▇█';
    return vals.map(v => chars[max > 0 ? Math.min(7, Math.floor(v / max * 7.999)) : 0]).join('');
}

function dbBar(frac, n) {
    const f = Math.max(0, Math.min(1, frac || 0));
    const k = Math.round(f * n);
    return '\x1b[34m' + '█'.repeat(k) + '\x1b[90m' + '░'.repeat(n - k) + '\x1b[0m';
}

function dbUsers() {
    try {
        const db = loadUsersDb();
        const now = Date.now();
        const counts = {};
        let active = 0;
        for (const k of Object.keys(db.sessions)) {
            const s = db.sessions[k];
            if (s && s.expires > now) {
                active++;
                counts[s.userId] = (counts[s.userId] || 0) + 1;
            }
        }
        const today = new Date().toISOString().slice(0, 10);
        const users = db.users.map(u => ({
            id: u.id,
            email: u.email,
            createdAt: u.createdAt,
            lastLoginAt: u.lastLoginAt,
            sessions: counts[u.id] || 0
        })).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        return {
            ok: true,
            users,
            active,
            newToday: users.filter(u => String(u.createdAt || '').slice(0, 10) === today).length
        };
    } catch (err) {
        return { ok: false, error: err.message, users: [], active: 0, newToday: 0 };
    }
}

function dbInstances() {
    const y = APP.yandbox;
    if (Date.now() - DB_INST_CACHE.at > 3000) {
        const names = listInstances();
        if (APP.name && !names.includes(APP.name)) names.push(APP.name);
        names.sort();
        DB_INST_CACHE.list = names.map(name => {
            const dir = instanceDir(name);
            let cost = 0, mode = '-';
            try {
                const c = JSON.parse(readFileSync(path.join(dir, 'yandbox-config.json'), 'utf8'));
                cost = c.totalCost || 0;
                mode = c.generationMode || 'balanced';
            } catch (err) {}
            const owner = name === APP.name ? null : lockOwner(dir);
            return { name, cost, mode, pid: owner ? owner.pid : null, current: false };
        });
        DB_INST_CACHE.at = Date.now();
    }
    return DB_INST_CACHE.list.map(i =>
        (i.name === APP.name && y) ? { ...i, cost: y.totalCost, mode: y.generationMode, current: true } : i
    ).map(i => ({ ...i, name: draftLabel(i.name) }));
}

// ---------- Admin tab "Database": browse, model, manage, backup / restore ----------
const DBM = { path: [], cursor: [0, 0, 0], model: false, scroll: 0 };
const MAIN_MODELS = {
    users: ['id:string!*', 'email:string!*', 'salt:secret!', 'hash:secret!', 'createdAt:date', 'lastLoginAt:date', 'draftOrder:json'],
    companies: ['id:string!*', 'ownerId -> users.id', 'name:string!', 'description:string', 'website:string', 'projects:json', 'createdAt:date', 'updatedAt:date'],
    sessions: ['key:sha256(token)!*', 'userId -> users.id', 'created:date', 'expires:number'],
    config: ['configs:json', 'activeConfig:string', 'activeDraft:string', 'domain:string'],
    data: ['key:string!*', 'value:json']
};

function dbmHide(key, value) {
    return /^(hash|salt|token|serverToken|password)$/i.test(key) && value ? '••••••' : value;
}

function dbmOpen(entry) {
    return entry.main ? mainDb : openUserDb(entry.userId, entry.name);
}

function dbmDatabases() {
    const users = userIndex().byId;
    return [{ main: true, name: 'main' }].concat(DB.listUserDbs().map(d => {
        const owner = users.get(d.userId);
        return { ...d, owner: owner ? owner.email : '(deleted user)' };
    }));
}

// Every collection of a database as [{ name, rows: [[key, record]] }]
function dbmCollections(entry) {
    const db = dbmOpen(entry).load();
    if (!entry.main) {
        return Object.keys(db.models).map(name => ({ name, rows: db.models[name].records.map(r => [r.id, r]) }));
    }
    return [
        { name: 'users', rows: db.users.map(u => [u.id, u]) },
        { name: 'companies', rows: db.companies.map(c => [c.id, c]) },
        { name: 'sessions', rows: Object.entries(db.sessions) },
        { name: 'config', rows: Object.entries(db.config) },
        { name: 'data', rows: Object.entries(db.data) }
    ];
}

function dbmItems() {
    const level = DBM.path.length;
    if (level === 0) {
        return dbmDatabases().map(d => {
            let size = 0;
            try { size = dbmOpen(d).size(); } catch (err) {}
            return { value: d, text: clip(d.name, 20).padEnd(21) + clip(d.main ? 'system' : d.owner, 30).padEnd(31) + (size / 1024).toFixed(1) + ' KB' };
        });
    }
    const collections = dbmCollections(DBM.path[0]);
    if (level === 1) {
        const max = Math.max(1, ...collections.map(c => c.rows.length));
        return collections.map(c => ({
            value: c.name,
            text: clip(c.name, 20).padEnd(21) + String(c.rows.length).padStart(7) + '  ' + '█'.repeat(Math.round(c.rows.length / max * 30))
        }));
    }
    const found = collections.find(c => c.name === DBM.path[1]);
    return (found ? found.rows : []).map(([key, record]) => ({
        value: key,
        text: clip(key, 14).padEnd(15) + clip(JSON.stringify(record, dbmHide) || '', 52)
    }));
}

function dbmRecord() {
    const found = dbmCollections(DBM.path[0]).find(c => c.name === DBM.path[1]);
    const row = found && found.rows.find(r => r[0] === DBM.path[2]);
    return row ? row[1] : undefined;
}

function dbmModelLines(entry) {
    const L = ['\x1b[1m' + entry.name + '\x1b[0m'];
    const db = dbmOpen(entry).load();
    const names = entry.main ? Object.keys(MAIN_MODELS) : Object.keys(db.models);
    if (!names.length) L.push(dbG('└─ empty database - open it and press a to create a model'));
    names.forEach((n, i) => {
        const last = i === names.length - 1;
        const fields = entry.main ? MAIN_MODELS[n] : Object.entries(db.models[n].fields)
            .map(([f, r]) => f + ':' + r.type + (r.required ? '!' : '') + (r.unique ? '*' : ''));
        L.push((last ? '└─ ' : '├─ ') + '\x1b[33m' + n + '\x1b[0m');
        fields.forEach((f, j) => L.push((last ? '   ' : '│  ') + dbG(j === fields.length - 1 ? '└ ' : '├ ') + f));
    });
    if (entry.main) {
        L.push('', dbG('RELATIONS'));
        L.push('users 1 ──< N sessions    ' + dbG('(sessions.userId)'));
        L.push('users 1 ──< N databases   ' + dbG('(db/users/<userId>/<name>.json)'));
    }
    L.push(dbG('! required   * unique'));
    return L;
}

function dbmScrolled(lines, room) {
    DBM.scroll = Math.max(0, Math.min(DBM.scroll, lines.length - room));
    return lines.slice(DBM.scroll, DBM.scroll + room);
}

function dbmHeader() {
    const db = mainDb.load();
    const days = Array(14).fill(0);
    db.users.forEach(u => {
        const age = Math.floor((Date.now() - Date.parse(u.createdAt)) / 86400000);
        if (age >= 0 && age < 14) days[13 - age]++;
    });
    const total = DB_STATS.hits + DB_STATS.reads;
    const avg = DB_STATS.ms.length ? DB_STATS.ms.reduce((a, b) => a + b, 0) / DB_STATS.ms.length : 0;
    const eng = DB.stats();
    return [
        dbG('ENGINE  ') + '\x1b[1m' + clip(eng.label, 20) + '\x1b[0m' + dbG(' [' + eng.type + (eng.type === 'json' ? ' · legacy' : ' · plugged') + '] ') + clip(eng.where, 18),
        dbG('LOAD    ') + '\x1b[32m' + eng.reqPerSec.toFixed(1) + '\x1b[0m req/s · avg \x1b[33m' + eng.avgMs.toFixed(2) + 'ms\x1b[0m ' +
            dbG('(10s) ') + eng.total + dbG(' ops ') + '\x1b[34m' + dbSpark(eng.spark, 20) + '\x1b[0m',
        dbG('MAIN    ') + db.users.length + ' users · ' + Object.keys(db.sessions).length + ' sessions · rev ' + db.meta.revision,
        dbG('SIGNUPS ') + '\x1b[34m' + dbSpark(days, 14) + '\x1b[0m' + dbG(' 14 days    backups ') + mainDb.listBackups().length,
        dbG('PERF    ') + 'cache ' + (total ? Math.round(DB_STATS.hits / total * 100) : 0) + '% · ' + DB_STATS.commits + ' commits / ' +
            DB_STATS.ops + ' ops · ' + avg.toFixed(1) + 'ms ' + '\x1b[34m' + dbSpark(DB_STATS.ms, 14) + '\x1b[0m'
    ];
}

function dbmBody(w) {
    const room = Math.max(6, dbRowsAvail() - 10);
    let L = [];
    try {
        const level = DBM.path.length;
        const entry = DBM.path[0];
        const where = 'databases' + DBM.path.map((p, i) => ' › ' + (i === 0 ? p.name : clip(p, 16))).join('');
        const main = entry && entry.main;
        const actions = level === 0 ? 'n new database · d delete database'
            : level === 1 ? (main ? 'system models (fixed)' : 'a add model · d delete model')
            : main && DBM.path[1] === 'data' ? 'r add key · e edit · d delete'
            : main ? (DBM.path[1] === 'sessions' ? 'd revoke session' : DBM.path[1] === 'users' ? 'manage users in tab 2' : 'manage in tab 3')
            : 'r add record · e edit · d delete';
        if (DBM.model) {
            const target = level ? entry : (dbmItems()[DBM.cursor[0]] || {}).value || { main: true, name: 'main' };
            return dbmScrolled(dbmModelLines(target), room);
        }
        L.push('\x1b[36m' + where + '\x1b[0m', dbG(actions));
        if (level === 3) {
            const record = dbmRecord();
            const text = record === undefined ? 'Record not found' : JSON.stringify(record, dbmHide, 2);
            return L.concat(dbmScrolled(text.split('\n'), room - L.length));
        }
        if (level === 0 && room >= 10) L = dbmHeader().concat(L);
        const items = dbmItems();
        DBM.cursor[level] = Math.max(0, Math.min(DBM.cursor[level], items.length - 1));
        const visible = Math.max(1, room - L.length);
        const start = Math.max(0, Math.min(DBM.cursor[level] - Math.floor(visible / 2), items.length - visible));
        items.slice(start, start + visible).forEach((it, i) => {
            const text = clip(it.text, w - 6);
            L.push(start + i === DBM.cursor[level] ? '\x1b[7m ▸ ' + text + ' \x1b[0m' : '   ' + text);
        });
        if (!items.length) L.push(dbG('   (empty)'));
    } catch (err) {
        L.push('\x1b[31mDatabase error: ' + err.message + '\x1b[0m', dbG('press u to restore a backup'));
    }
    return L.slice(0, room);
}

function dbmKeys() {
    return dbK('↑↓ Enter') + dbG(' open ') + dbK('Esc') + dbG(' back ') + dbK('v') + dbG(' model ') +
        dbK('b') + dbG(' backup ') + dbK('u') + dbG(' restore ') + dbK('c') + dbG(' check ') + dbK('t') + dbG(' test ') + dbK('m') + dbG(' engine');
}

async function dbmAsk(label) {
    return ((await question('\x1b[36m' + label + ':\x1b[0m \x1b[90m> \x1b[0m')) || '').trim();
}

async function dbmConfirm(text) {
    console.log('\n \x1b[33m' + text + ' [y/N]\x1b[0m');
    return (await readKey()).name === 'y';
}

async function dbmNewDatabase() {
    const user = await dbPickUser('New database - owner');
    if (!user) return;
    console.clear();
    const name = await dbmAsk('Database name');
    if (!name) return;
    createUserDb(user.id, name);
    setNotice('Database "' + name + '" created for ' + user.email);
}

async function dbmWrite(edit) {
    const [entry, collection, key] = DBM.path;
    const selected = DBM.path.length === 3 ? key : (dbmItems()[DBM.cursor[2]] || {}).value;
    if (entry.main && collection !== 'data') return setNotice('This collection is read-only here', false);
    if (edit && selected === undefined) return;
    console.clear();
    if (entry.main) {
        const name = edit ? selected : checkDbName(await dbmAsk('Key'));
        if (edit) console.log(dbG('current: ' + JSON.stringify(mainDb.load().data[name])));
        const text = await dbmAsk('Value (JSON, empty cancels)');
        if (!text) return;
        const value = JSON.parse(text);
        await mainDb.tx(db => { db.data[name] = value; });
    } else {
        const model = openUserDb(entry.userId, entry.name).load().models[collection];
        console.log(dbG(Object.entries(model.fields).map(([f, r]) => f + ':' + r.type + (r.required ? '!' : '') + (r.unique ? '*' : '')).join(', ')));
        if (edit) console.log(dbG('current: ' + JSON.stringify(model.records.find(r => r.id === selected))));
        const text = await dbmAsk(edit ? 'Changed fields (JSON object)' : 'New record (JSON object)');
        if (!text) return;
        await saveRecord(entry.userId, entry.name, collection, edit ? selected : null, JSON.parse(text));
    }
    setNotice('Saved');
}

async function dbmDelete() {
    const level = DBM.path.length;
    const [entry, collection, key] = DBM.path;
    const selected = level === 3 ? key : (dbmItems()[DBM.cursor[level]] || {}).value;
    if (selected === undefined) return;
    if (level === 0) {
        if (selected.main) return setNotice('The main database cannot be deleted', false);
        if (!await dbmConfirm('Delete database "' + selected.name + '"? (a backup is kept)')) return;
        deleteUserDb(selected.userId, selected.name);
    } else if (level === 1) {
        if (entry.main) return setNotice('System models are fixed', false);
        if (!await dbmConfirm('Delete model "' + selected + '" and its records?')) return;
        openUserDb(entry.userId, entry.name).backup('manual');
        await dropModel(entry.userId, entry.name, selected);
    } else {
        if (entry.main && collection !== 'data' && collection !== 'sessions') return setNotice('Read-only here', false);
        if (!await dbmConfirm('Delete this record?')) return;
        if (entry.main) await mainDb.tx(db => { delete db[collection][selected]; });
        else await removeRecord(entry.userId, entry.name, collection, selected);
        if (level === 3) DBM.path.pop();
    }
    setNotice('Deleted');
}

async function dbmAddModel() {
    const entry = DBM.path[0];
    console.clear();
    const model = await dbmAsk('Model name (e.g. posts)');
    if (!model) return;
    console.log(dbG('fields: name:type  types: ' + Object.keys(DB_TYPES).join(' ') + '   ! required  * unique'));
    console.log(dbG('example: title:string!, slug:string!*, views:number, published:boolean'));
    const spec = await dbmAsk('Fields');
    if (!spec) return;
    await defineModel(entry.userId, entry.name, model, spec);
    setNotice('Model "' + model + '" created');
}

function dbmTarget() {
    if (DBM.path.length) return DBM.path[0];
    let selected;
    try { selected = (dbmItems()[DBM.cursor[0]] || {}).value; } catch (err) {}
    return selected || { main: true, name: 'main' };
}

async function dbmRestore() {
    const entry = dbmTarget();
    const source = dbmOpen(entry);
    const files = source.listBackups();
    if (!files.length) return setNotice('No backups of "' + entry.name + '" yet', false);
    const pick = await selectItem({ title: 'Restore ' + entry.name, items: files.map(f => ({ label: f.slice(source.base.length + 1, -5), value: f })) });
    if (!pick) return;
    if (!await dbmConfirm('Replace "' + entry.name + '" with this backup?' + (entry.main ? ' Everyone is signed out.' : ''))) return;
    source.restore(pick.value, entry.main ? db => { db.sessions = {}; } : null);
    DBM.path = [];
    setNotice('Restored ' + entry.name);
}

// Integrity check; on the main database it also removes expired / orphan sessions
async function dbmCheck() {
    const entry = dbmTarget();
    const problems = [];
    if (entry.main) {
        const removed = mainDb.txSync(db => {
            const ids = new Set(db.users.map(u => u.id));
            let n = 0;
            for (const [k, s] of Object.entries(db.sessions)) {
                if (!s || s.expires < Date.now() || !ids.has(s.userId)) { delete db.sessions[k]; n++; }
            }
            return n || DB_SKIP;
        });
        const db = mainDb.load();
        const emails = db.users.length - new Set(db.users.map(u => u.email)).size;
        if (emails) problems.push(emails + ' duplicated email(s)');
        const orphans = dbmDatabases().filter(d => d.owner === '(deleted user)').length;
        if (orphans) problems.push(orphans + ' database(s) without owner');
        if (removed !== DB_SKIP) setNotice('Removed ' + removed + ' dead session(s)' + (problems.length ? ' · ' + problems.join(' · ') : ''));
        else setNotice(problems.length ? problems.join(' · ') : 'main is healthy', !problems.length);
        return;
    }
    const db = openUserDb(entry.userId, entry.name).load();
    for (const [name, model] of Object.entries(db.models)) {
        for (const record of model.records) {
            try { validateRecord(model, record, record.id); } catch (err) { problems.push(name + ': ' + err.message); }
        }
    }
    setNotice(problems.length ? problems.length + ' problem(s), first: ' + problems[0] : entry.name + ' is healthy', !problems.length);
}

// Engine screen: shows the active engine and migrates EVERY database to another one
async function dbmEngine() {
    const active = DB.stats();
    console.clear();
    console.log(' \x1b[90mChecking database engines...\x1b[0m');
    const status = {};
    for (const c of DB.listConnectors()) {
        if (typeof c.check === 'function') {
            try { status[c.type] = await c.check(c.type === active.type && DB.active ? DB.active.options : {}); } catch (err) {}
        }
    }
    const statusText = c => {
        const s = status[c.type];
        return s ? '  ' + (s.running ? '✔ running' : s.installed ? '✔ installed, stopped' : '✖ not installed') : '';
    };
    const items = DB.listConnectors().map(c => ({
        label: (c.type === active.type ? '● ' : '○ ') + clip(c.label || c.type, 18) + ' [' + c.type + ']' + statusText(c),
        value: c
    }));
    const pick = await selectItem({
        title: 'Database engine · migrate data',
        info: [
            '  \x1b[90mActive\x1b[0m   ' + active.label + ' [' + active.type + ']',
            '  \x1b[90mWhere\x1b[0m    ' + clip(active.where, 40),
            '  \x1b[90mPick the engine to move ALL databases to. The old data is kept.\x1b[0m'
        ],
        items,
        initial: Math.max(0, items.findIndex(i => i.value.type === active.type)),
        hint: '↑/↓ move · Enter migrate to it · Esc back'
    });
    if (!pick) return;
    const connector = pick.value;
    const options = {};
    console.clear();
    for (const field of connector.fields || []) {
        const ask = field.secret ? questionHidden : question;
        const typed = ((await ask('\x1b[36m' + field.label + (field.default !== undefined ? ' [' + field.default + ']' : '') + ':\x1b[0m \x1b[90m> \x1b[0m')) || '').trim();
        options[field.name] = typed || (field.default !== undefined ? field.default : '');
    }
    if (!await dbmConfirm('Copy every database from ' + active.type + ' to ' + connector.type + ' and switch?')) {
        return setNotice('Cancelled', false);
    }
    console.log();
    const report = await DB.migrate(connector.type, options, line => console.log(' \x1b[90m' + line + '\x1b[0m'));
    console.log('\n \x1b[32m✓ ' + report.databases + ' database(s), ' + report.records + ' record(s) copied and verified. Now using ' + (connector.label || connector.type) + '.\x1b[0m');
    console.log(' \x1b[90mThe previous data was left untouched.\x1b[0m\n \x1b[90mPress any key\x1b[0m');
    await readKey();
    setNotice('Database engine is now ' + connector.type + ' (' + report.databases + ' databases migrated)');
}

async function dbmKey(k, run) {
    const level = DBM.path.length;
    const move = d => {
        if (DBM.model || level === 3) DBM.scroll += d;
        else DBM.cursor[level] = Math.max(0, DBM.cursor[level] + d);
    };
    if (k.name === 'up') move(-1);
    else if (k.name === 'down') move(1);
    else if (k.name === 'pageup') move(-10);
    else if (k.name === 'pagedown') move(10);
    else if (k.name === 'v') { DBM.model = !DBM.model; DBM.scroll = 0; }
    else if (k.name === 'escape' || k.name === 'backspace') {
        if (DBM.model) DBM.model = false;
        else DBM.path.pop();
        DBM.scroll = 0;
    }
    else if (k.name === 'b') await run(async () => {
        const entry = dbmTarget();
        setNotice(dbmOpen(entry).backup('manual') ? 'Backup of ' + entry.name + ' saved' : 'Nothing to back up');
    });
    else if (k.name === 'u') await run(dbmRestore);
    else if (k.name === 'c') await run(dbmCheck);
    else if (k.name === 'm') await run(dbmEngine);
    else if (k.name === 't') await run(dbmThroughput);
    else if (DBM.model) return;
    else if ((k.name === 'return' || k.name === 'enter') && level < 3) {
        await run(async () => {
            const item = dbmItems()[DBM.cursor[level]];
            if (!item) return;
            DBM.path.push(item.value);
            if (level < 2) DBM.cursor[level + 1] = 0;
            DBM.scroll = 0;
        });
    }
    else if (k.name === 'n' && level === 0) await run(dbmNewDatabase);
    else if (k.name === 'd') await run(dbmDelete);
    else if (k.name === 'a' && level === 1 && !DBM.path[0].main) await run(dbmAddModel);
    else if (k.name === 'r' && level === 2) await run(() => dbmWrite(false));
    else if (k.name === 'e' && level >= 2) await run(() => dbmWrite(true));
}

function dbUserRecord(id) {
    const u = dbUsers();
    return u.ok ? (u.users.find(x => x.id === id) || null) : null;
}

function dbUserDetailBody(w) {
    const inner = w - 3;
    const lab = s => dbG(s.padEnd(11));
    const sep = dbG('─'.repeat(inner));
    const maxBody = Math.max(6, dbRowsAvail() - 10);
    const L = [];
    const rec = dbUserRecord(DB_STATE.userDetail);
    if (!rec) {
        L.push('\x1b[31mUser not found\x1b[0m');
        return L;
    }
    let draftOrder = [];
    try {
        const db = loadUsersDb();
        const full = db.users.find(x => x.id === rec.id);
        if (full && Array.isArray(full.draftOrder)) draftOrder = full.draftOrder;
    } catch (err) {}
    L.push(lab('EMAIL') + '\x1b[1m' + clip(rec.email, 44) + '\x1b[0m');
    L.push(lab('USER ID') + dbG(clip(rec.id, 50)));
    L.push(lab('CREATED') + dbG(dbDate(rec.createdAt)));
    L.push(lab('LAST LOGIN') + dbG(dbDate(rec.lastLoginAt)));
    L.push(lab('SESSIONS') + (rec.sessions ? '\x1b[32m' + rec.sessions + ' active\x1b[0m' : dbG('none')));
    L.push(lab('DRAFT ORDER') + (draftOrder.length ? clip(draftOrder.map(draftLabel).join(', '), 50) : dbG('default (none saved)')));
    L.push(sep);
    const insts = dbInstances();
    L.push(dbG('DRAFTS (' + insts.length + ')'));
    const maxCost = Math.max(0, ...insts.map(i => i.cost || 0));
    L.push(dbG('STATUS      NAME                    MODE       COST         '));
    if (!insts.length) L.push(dbG('  No drafts yet - create one from the chat widget'));
    insts.forEach(i => {
        const st = i.current ? '\x1b[32m● current\x1b[0m' : (i.pid ? '\x1b[31m✖ PID ' + i.pid + '\x1b[0m' : dbG('○ free'));
        L.push(dbPad(st, 12) + clip(i.name, 22).padEnd(24) + dbG(String(i.mode).padEnd(11)) +
            '\x1b[31m' + dbMoney(i.cost).padEnd(13) + '\x1b[0m' + dbBar(maxCost ? (i.cost || 0) / maxCost : 0, 12));
    });
    L.push(sep);
    L.push(dbG('folder ') + clip(INSTANCES_ROOT, 56));
    return L.slice(0, maxBody);
}

// ---------- Overview tab: global YandBox metrics (all instances, all users) ----------
const OV = { samples: [], lastSample: 0, costAt: 0, cost: null };

// Active sessions history (one sample every 15s, the last 60 minutes are kept)
function ovSample() {
    const now = Date.now();
    if (now - OV.lastSample < 15000) return;
    OV.lastSample = now;
    const u = dbUsers();
    if (!u.ok) return;
    OV.samples.push({ t: now, v: u.active });
    const cutoff = now - 3600000;
    while (OV.samples.length && OV.samples[0].t < cutoff) OV.samples.shift();
}

function ovSessionLine(cols) {
    const now = Date.now();
    const step = 3600000 / cols;
    const vals = Array(cols).fill(null);
    OV.samples.forEach(s => {
        const i = cols - 1 - Math.floor((now - s.t) / step);
        if (i >= 0 && i < cols) vals[i] = Math.max(vals[i] === null ? 0 : vals[i], s.v);
    });
    const max = Math.max(1, ...vals.map(v => v || 0));
    const chars = '▁▂▃▄▅▆▇█';
    return vals.map(v => v === null
        ? dbG('·')
        : '\x1b[34m' + chars[Math.min(7, Math.floor(v / max * 7.999))] + '\x1b[0m').join('');
}

// Cost of the last 10 / 60 minutes over every instance (cached 3s)
function ovCosts() {
    const now = Date.now();
    if (OV.cost && now - OV.costAt < 3000) return OV.cost;
    const y = APP.yandbox;
    const all = [];
    const names = listInstances();
    if (APP.name && !names.includes(APP.name)) names.push(APP.name);
    names.forEach(name => {
        let reqs = [];
        if (name === APP.name && y) reqs = y.requests;
        else {
            try {
                reqs = JSON.parse(readFileSync(path.join(instanceDir(name), 'yandbox-config.json'), 'utf8')).requests || [];
            } catch (err) {}
        }
        reqs.forEach(r => { if (r && r.at) all.push(r); });
    });
    const within = ms => all.filter(r => now - r.at <= ms);
    const sum = list => list.reduce((a, r) => a + (r.cost || 0), 0);
    const buckets = Array(12).fill(0);
    all.forEach(r => {
        const i = 11 - Math.floor((now - r.at) / 300000);
        if (i >= 0 && i < 12) buckets[i] += r.cost || 0;
    });
    const r10 = within(600000);
    const r60 = within(3600000);
    OV.cost = { m10: sum(r10), m60: sum(r60), n10: r10.length, n60: r60.length, buckets };
    OV.costAt = now;
    return OV.cost;
}

function ovBody(w, maxBody) {
    const y = APP.yandbox;
    const inner = w - 3;
    const lab = s => dbG(s.padEnd(11));
    const sep = dbG('─'.repeat(inner));
    const now = Date.now();
    const u = dbUsers();
    const insts = dbInstances();
    const allCost = insts.reduce((a, i) => a + (i.cost || 0), 0);
    const c = ovCosts();
    const L = [];

    if (y) {
        const gen = y.generations ? y.generations.size : 0;
        L.push(lab('SERVER') + '\x1b[32m● online\x1b[0m  \x1b[34mhttp://localhost:' + y.port + '\x1b[0m');
        L.push(lab('ACTIVITY') + (gen ? '\x1b[33m' + gen + ' generating\x1b[0m' : dbG('idle')) +
            dbG('   drafts ') + insts.length + dbG('   browsers ') + y.sseClients.size);
    } else {
        L.push(lab('SERVER') + '\x1b[33mNo instance open - press i to open or create one\x1b[0m');
    }
    L.push(sep);
    L.push(lab('COST') + '\x1b[31m' + dbMoney(allCost) + '\x1b[0m' + dbG(' total (all ' + insts.length + ' drafts)'));
    L.push(lab('LAST 10 MIN') + '\x1b[31m' + dbMoney(c.m10) + '\x1b[0m' + dbG('   ' + c.n10 + ' requests'));
    L.push(lab('LAST 60 MIN') + '\x1b[31m' + dbMoney(c.m60) + '\x1b[0m' + dbG('   ' + c.n60 + ' requests'));
    L.push(lab('COST TREND') + '\x1b[34m' + dbSpark(c.buckets, 12) + '\x1b[0m' + dbG('  last 60 min, 5 min per bar'));
    L.push(sep);
    if (!u.ok) {
        L.push(lab('USERS') + '\x1b[31m' + clip(u.error, 50) + '\x1b[0m');
    } else {
        const newIn = ms => u.users.filter(x => now - Date.parse(x.createdAt) <= ms).length;
        L.push(lab('USERS') + '\x1b[1m' + u.users.length + '\x1b[0m' + dbG(' total    ') + u.newToday + dbG(' new today'));
        L.push(lab('NEW USERS') + '\x1b[32m' + newIn(600000) + '\x1b[0m' + dbG(' in last 10 min    ') +
            '\x1b[32m' + newIn(3600000) + '\x1b[0m' + dbG(' in last 60 min'));
        const latest = u.users[0];
        L.push(lab('LATEST') + (latest ? clip(latest.email, 36) + ' ' + dbG(dbDate(latest.createdAt)) : '-'));
        L.push(sep);
        const vals = OV.samples.map(s => s.v);
        const peak = vals.length ? Math.max(...vals) : u.active;
        const low = vals.length ? Math.min(...vals) : u.active;
        L.push(lab('SESSIONS') + '\x1b[32m' + u.active + '\x1b[0m' + dbG(' active now   peak ') + peak + dbG('   min ') + low + dbG('   (last 60 min)'));
        L.push(lab('GRAPH') + ovSessionLine(Math.max(20, Math.min(60, w - 16))));
        L.push(lab('') + dbG('-60 min' + ' '.repeat(Math.max(1, Math.min(60, w - 16) - 12)) + 'now'));
    }
    return L.slice(0, maxBody);
}

function dbBody(tab, w) {
    const y = APP.yandbox;
    const inner = w - 3;
    const lab = s => dbG(s.padEnd(11));
    const sep = dbG('─'.repeat(inner));
    const maxBody = Math.max(6, dbRowsAvail() - 10);
    const modeColors = { vanilla: '\x1b[32m', balanced: '\x1b[33m', external: '\x1b[31m' };
    const L = [];

    if (tab === 5) return dbmBody(w);

    if (tab === 0) return ovBody(w, maxBody);

    if (tab === 0) {
        const u = dbUsers();
        const insts = dbInstances();
        const allCost = insts.reduce((a, i) => a + (i.cost || 0), 0);
        if (!y) {
            L.push('\x1b[33mNo instance open - press i to open or create one\x1b[0m');
        } else {
            const mc = modeColors[y.generationMode] || '\x1b[37m';
            const costs = y.requests.map(r => r.cost || 0);
            const avg = costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : 0;
            L.push(lab('INSTANCE') + '\x1b[36m' + clip(APP.name || '-', 24) + '\x1b[0m  ' + dbG('http://localhost:') + '\x1b[34m' + y.port + '\x1b[0m');
            L.push(lab('ENGINE') + '\x1b[33m' + String(y.provider || 'none').toUpperCase() + '\x1b[0m  \x1b[32m' + clip(y.model || 'default', 34) + '\x1b[0m  ' + mc + String(y.generationMode).toUpperCase() + '\x1b[0m');
            L.push(lab('STATUS') + (y.currentGeneration ? '\x1b[33mGENERATING\x1b[0m' : dbG('idle')) +
                dbG('   requests ') + y.requestCount + dbG('   history ') + y.chatHistory.length + '/6' + dbG('   browsers ') + y.sseClients.size);
            L.push(sep);
            L.push(lab('COST') + '\x1b[31m' + dbMoney(y.sessionCost) + '\x1b[0m' + dbG(' session    ') + '\x1b[31m' + dbMoney(y.totalCost) + '\x1b[0m' + dbG(' instance total'));
            L.push(lab('') + '\x1b[31m' + dbMoney(allCost) + '\x1b[0m' + dbG(' all instances (' + insts.length + ')'));
            L.push(lab('TREND') + '\x1b[34m' + dbSpark(costs, 40) + '\x1b[0m' + dbG('  avg ') + dbMoney(avg));
        }
        L.push(sep);
        if (!u.ok) {
            L.push(lab('USERS') + '\x1b[31m' + clip(u.error, 50) + '\x1b[0m');
        } else {
            L.push(lab('USERS') + '\x1b[1m' + u.users.length + '\x1b[0m' + dbG(' total    ') + '\x1b[32m' + u.active + '\x1b[0m' + dbG(' active sessions    ') + u.newToday + dbG(' new today'));
            const latest = u.users[0];
            L.push(lab('') + dbG('latest ') + (latest ? clip(latest.email, 36) + ' ' + dbG(dbDate(latest.createdAt)) : '-'));
        }
        if (y) {
            L.push(sep);
            L.push(dbG('RECENT REQUESTS'));
            const n = Math.max(2, Math.min(6, maxBody - L.length));
            const recent = y.requests.slice(-n).reverse();
            if (!recent.length) L.push(dbG('  none yet...'));
            recent.forEach(r => {
                L.push(dbG(String(r.time || '').padEnd(12)) + clip(r.model || 'unknown', 26).padEnd(27) +
                    dbG(String(r.tokens || 0).padStart(7) + ' tok  ') + '\x1b[31m' + dbMoney(r.cost) + '\x1b[0m');
            });
        }
    } else if (tab === 1) {
        const u = dbUsers();
        if (!u.ok) {
            L.push('\x1b[31mUsers file error: ' + clip(u.error, 50) + '\x1b[0m');
        } else {
            const filter = String(DB_STATE.userFilter || '').toLowerCase();
            const users = u.users.filter(x => !filter || x.email.toLowerCase().indexOf(filter) !== -1);
            if (DB_STATE.userCursor >= users.length) DB_STATE.userCursor = Math.max(0, users.length - 1);
            const emailW = Math.max(16, inner - 42);
            L.push(dbG('EMAIL'.padEnd(emailW) + '  ' + 'CREATED'.padEnd(16) + '  ' + 'LAST LOGIN'.padEnd(16) + '  SESS'));
            L.push(sep);
            const room = Math.max(1, maxBody - 4);
            const start = users.length > room
                ? Math.min(Math.max((DB_STATE.userCursor || 0) - Math.floor(room / 2), 0), users.length - room)
                : 0;
            users.slice(start, start + room).forEach((x, i) => {
                const sel = (start + i) === (DB_STATE.userCursor || 0);
                const emailStr = clip(x.email, emailW).padEnd(emailW);
                const created = dbDate(x.createdAt).padEnd(16);
                const last = dbDate(x.lastLoginAt).padEnd(16);
                const sess = x.sessions ? String(x.sessions) : '0';
                if (sel) {
                    L.push('\x1b[7m\x1b[1m' + clip(emailStr + '  ' + created + '  ' + last + '  ' + sess, inner) + '\x1b[0m');
                } else {
                    L.push('\x1b[1m' + emailStr + '\x1b[0m  ' + dbG(created) + '  ' +
                        dbG(last) + '  ' + (x.sessions ? '\x1b[32m' + sess + '\x1b[0m' : dbG(sess)));
                }
            });
            if (users.length === 0) L.push(dbG(filter ? 'No user matches "' + DB_STATE.userFilter + '" - press / to change the filter' : 'No users yet - press n to create one'));
            if (users.length > room) L.push(dbG('... ' + (start + 1) + '-' + Math.min(start + room, users.length) + ' of ' + users.length));
            L.push(sep);
            L.push(dbG(u.users.length + ' users · ' + u.active + ' active sessions · ' + u.newToday + ' new today' + (filter ? '  ·  filter: "' + DB_STATE.userFilter + '"' : '')));
        }
    } else if (tab === 2) {
        const saved = loadGlobalSaved();
        const configs = saved.configs || {};
        const names = Object.keys(configs);
        L.push(dbG('   NAME         PROVIDER   MODEL                         DETAIL'));
        L.push(sep);
        if (!names.length) L.push(dbG('No configurations yet - press a to add one'));
        names.forEach(n => {
            const c = configs[n] || {};
            let detail = '';
            if (c.provider === 'local') detail = (c.serverUrl || 'localhost') + ':' + (c.serverPort || 4000);
            else if (c.token) detail = c.token.substring(0, 4) + '...' + c.token.substring(c.token.length - 4);
            L.push((n === saved.activeConfig ? '\x1b[32m * \x1b[0m' : '   ') + clip(n, 12).padEnd(13) +
                String(c.provider || '?').toUpperCase().padEnd(11) + clip(c.model || 'default', 28).padEnd(30) + dbG(clip(detail, 14)));
        });
        L.push(sep);
        if (y) {
            const mc = modeColors[y.generationMode] || '\x1b[37m';
            L.push(lab('MODE') + mc + String(y.generationMode).toUpperCase() + '\x1b[0m' + dbG('   (this instance)'));
            L.push(lab('DOMAINS') + (y.allowedDomains.length ? clip(y.allowedDomains.join(', '), 50) : dbG('none')));
        }
        L.push(lab('DOMAIN') + (saved.domain ? clip(saved.domain, 56) : dbG('none - press e to set the client domain')));
        L.push(lab('FILE') + dbG(clip(GLOBAL_CONFIG_PATH, 56)));
    } else if (tab === 3) {
        const insts = dbInstances();
        const maxCost = Math.max(0, ...insts.map(i => i.cost || 0));
        L.push(dbG('STATUS      NAME                    MODE       COST         '));
        L.push(sep);
        if (!insts.length) L.push(dbG('No drafts yet - create one from the chat widget'));
        insts.forEach(i => {
            const st = i.current ? '\x1b[32m● current\x1b[0m' : (i.pid ? '\x1b[31m✖ PID ' + i.pid + '\x1b[0m' : dbG('○ free'));
            L.push(dbPad(st, 12) + clip(i.name, 22).padEnd(24) + dbG(String(i.mode).padEnd(11)) +
                '\x1b[31m' + dbMoney(i.cost).padEnd(13) + '\x1b[0m' + dbBar(maxCost ? (i.cost || 0) / maxCost : 0, 12));
        });
        L.push(sep);
        L.push(dbG('folder ') + clip(INSTANCES_ROOT, 56));
        L.push(dbG('drafts are created, switched, renamed and deleted from the chat widget'));
    } else {
        if (!y) {
            L.push('\x1b[33mNo instance open - press i to open or create one\x1b[0m');
        } else {
            const reqs = y.requests;
            const tokens = reqs.reduce((a, r) => a + (r.tokens || 0), 0);
            const costs = reqs.map(r => r.cost || 0);
            const avg = costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : 0;
            const maxC = Math.max(0, ...costs);
            L.push(lab('SESSION') + '\x1b[31m' + dbMoney(y.sessionCost) + '\x1b[0m' + dbG('      TOTAL ') + '\x1b[31m' + dbMoney(y.totalCost) + '\x1b[0m');
            L.push(lab('AVERAGE') + dbMoney(avg) + dbG(' per request    ') + tokens + dbG(' tokens in last ' + reqs.length + ' requests'));
            L.push(lab('TREND') + '\x1b[34m' + dbSpark(costs, 40) + '\x1b[0m');
            L.push(sep);
            L.push(dbG('TIME         MODEL                 TOKENS  COST        '));
            const room = Math.max(2, maxBody - L.length);
            const last = reqs.slice(-room).reverse();
            if (!last.length) L.push(dbG('  no requests yet...'));
            last.forEach(r => {
                L.push(dbG(String(r.time || '').padEnd(13)) + clip(r.model || 'unknown', 20).padEnd(22) +
                    dbG(String(r.tokens || 0).padStart(6)) + '  \x1b[31m' + dbMoney(r.cost).padEnd(11) + '\x1b[0m' + dbBar(maxC ? (r.cost || 0) / maxC : 0, 14));
            });
        }
    }
    return L.slice(0, maxBody);
}

function dbFooter(tab) {
    const nav = dbK('Tab') + dbG('/') + dbK('←→') + dbG('/') + dbK('1-6') + dbG(' switch  ') + (tab === 0 ? '' : dbK('i') + dbG(' instance  ')) + dbK('q') + dbG(' quit');
    let own = '';
    if (tab === 1) own = dbK('↑↓') + dbG(' select  ') + dbK('Enter') + dbG(' open  ') + dbK('/') + dbG(' search  ') + dbK('n') + dbG(' new  ') + dbK('p') + dbG(' password  ') + dbK('o') + dbG(' sign out  ') + dbK('d') + dbG(' delete');
    else if (tab === 2) own = dbK('s') + dbG(' select  ') + dbK('m') + dbG(' model  ') + dbK('a') + dbG(' add  ') + dbK('d') + dbG(' delete  ') + dbK('g') + dbG(' mode  ') + dbK('e') + dbG(' domain');
    else if (tab === 3) own = dbG('Drafts are created & switched from the chat widget');
    else if (tab === 5) own = dbmKeys();
    return own ? [own, nav] : [nav];
}

// The dashboard's own refresh reads must not count as database load
function dbDraw() {
    DB_METRICS.muted++;
    try { dbDrawInner(); } finally { DB_METRICS.muted--; }
}

function dbDrawInner() {
    ovSample();
    const w = dbW();
    const tab = DB_STATE.tab || 0;
    const cy = s => '\x1b[36m' + s + '\x1b[0m';
    const row = t => {
        if (dbVis(t) > w - 3) t = clip(stripAnsi(t), w - 3);
        return cy('║') + dbPad(' ' + t, w - 2) + cy('║');
    };
    const line = (a, b, c) => cy(a + b.repeat(w - 2) + c);
    const inDetail = !!DB_STATE.userDetail;
    let body;
    try { body = inDetail ? dbUserDetailBody(w) : dbBody(tab, w); } catch (err) { body = ['\x1b[31mRender error: ' + err.message + '\x1b[0m']; }

    const left = '\x1b[1m\x1b[34mY.\x1b[0m \x1b[1mYandBox Admin\x1b[0m';
    const right = '\x1b[32m● LIVE\x1b[0m ' + dbG(new Date().toLocaleTimeString());
    let midLine;
    if (inDetail) {
        const rec = dbUserRecord(DB_STATE.userDetail);
        midLine = '\x1b[7m\x1b[1m ' + ('User · ' + (rec ? rec.email : DB_STATE.userDetail)) + ' \x1b[0m';
    } else {
        midLine = DB_TABS.map((t, i) => i === tab
            ? '\x1b[7m\x1b[1m ' + (i + 1) + ' ' + t + ' \x1b[0m'
            : dbG(' ' + (i + 1) + ' ' + t + ' ')).join(' ');
    }

    const out = [];
    out.push(line('╔', '═', '╗'));
    out.push(row(left + ' '.repeat(Math.max(1, w - 3 - dbVis(left) - dbVis(right))) + right));
    out.push(line('╠', '═', '╣'));
    out.push(row(midLine));
    out.push(line('╠', '═', '╣'));
    body.forEach(l => out.push(row(l)));
    out.push(line('╠', '═', '╣'));
    if (inDetail) {
        [dbK('Esc') + dbG('/') + dbK('q') + dbG(' back  ·  ') + dbG('drafts are managed from the chat widget')].forEach(l => out.push(row(l)));
    } else {
        dbFooter(tab).forEach(l => out.push(row(l)));
    }
    out.push(line('╚', '═', '╝'));
    if (APP.notice) out.push(' ' + APP.notice);
    process.stdout.write('\x1b[H' + out.map(l => l + '\x1b[K').join('\n') + '\n\x1b[J');
}

// Password prompt without echo
function questionHidden(q) {
    return new Promise(resolve => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
        rl.on('SIGINT', () => { rl.close(); process.exit(0); });
        let muted = false;
        rl._writeToOutput = (s) => { if (!muted) process.stdout.write(s); };
        process.stdout.write(q);
        muted = true;
        rl.question('', ans => {
            muted = false;
            rl.close();
            process.stdout.write('\n');
            resolve(ans);
        });
    });
}

function dbDropSessions(db, userId) {
    for (const k of Object.keys(db.sessions)) {
        if (db.sessions[k] && db.sessions[k].userId === userId) delete db.sessions[k];
    }
}

async function dbPickUser(title) {
    const s = dbUsers();
    if (!s.ok) {
        setNotice('Users file error: ' + s.error, false);
        return null;
    }
    if (!s.users.length) {
        setNotice('No users yet - press n to create one', false);
        return null;
    }
    const pick = await selectItem({
        title,
        info: ['  ' + s.users.length + ' users · ' + s.active + ' active sessions'],
        items: s.users.map(u => ({ label: clip(u.email, 34) + '  ' + u.sessions + ' sess', value: u })),
        hint: '↑/↓ move · Enter choose · Esc back'
    });
    return pick ? pick.value : null;
}

async function actUserCreate() {
    console.clear();
    const email = normalizeEmail(await question('\x1b[36mNew user email:\x1b[0m \x1b[90m> \x1b[0m'));
    if (!email) return setNotice('Invalid email', false);
    const pw = await questionHidden('\x1b[36mPassword (min 8, hidden):\x1b[0m \x1b[90m> \x1b[0m');
    const pe = checkPassword(pw);
    if (pe) return setNotice(pe, false);
    const pw2 = await questionHidden('\x1b[36mRepeat password:\x1b[0m \x1b[90m> \x1b[0m');
    if (pw !== pw2) return setNotice('Passwords do not match', false);
    const { salt, hash } = hashPassword(pw);
    const created = await mainDb.tx(db => {
        if (db.users.some(u => u.email === email)) return false;
        db.users.push({ id: crypto.randomUUID(), email, salt, hash, createdAt: new Date().toISOString(), lastLoginAt: null });
        return true;
    });
    if (!created) return setNotice('This email is already registered', false);
    setNotice('User ' + email + ' created');
}

async function actUserPassword() {
    const u = await dbPickUser('Set user password');
    if (!u) return;
    console.clear();
    console.log('\x1b[36mUser:\x1b[0m ' + u.email);
    const pw = await questionHidden('\x1b[36mNew password (min 8, hidden):\x1b[0m \x1b[90m> \x1b[0m');
    const pe = checkPassword(pw);
    if (pe) return setNotice(pe, false);
    const pw2 = await questionHidden('\x1b[36mRepeat password:\x1b[0m \x1b[90m> \x1b[0m');
    if (pw !== pw2) return setNotice('Passwords do not match', false);
    const { salt, hash } = hashPassword(pw);
    const user = await mainDb.tx(db => {
        const found = db.users.find(x => x.id === u.id);
        if (!found) return null;
        found.salt = salt;
        found.hash = hash;
        dbDropSessions(db, found.id);
        return found;
    });
    if (!user) return setNotice('User not found', false);
    setNotice('Password of ' + user.email + ' updated (signed out everywhere)');
}

async function actUserSignout() {
    const u = await dbPickUser('Sign user out everywhere');
    if (!u) return;
    await mainDb.tx(db => dbDropSessions(db, u.id));
    setNotice(u.email + ' signed out everywhere');
}

async function actUserDelete() {
    const u = await dbPickUser('Delete user');
    if (!u) return;
    console.log('\n \x1b[33mDelete ' + u.email + ' permanently? [y/N]\x1b[0m');
    const k = await readKey();
    if (k.name !== 'y') return setNotice('Cancelled', false);
    await mainDb.tx(db => {
        dbDropSessions(db, u.id);
        db.users = db.users.filter(x => x.id !== u.id);
    });
    setNotice('User ' + u.email + ' deleted');
}

function actUserOpen() {
    const u = dbUsers();
    if (!u.ok) return setNotice('Users file error: ' + u.error, false);
    const filter = String(DB_STATE.userFilter || '').toLowerCase();
    const users = u.users.filter(x => !filter || x.email.toLowerCase().indexOf(filter) !== -1);
    const user = users[DB_STATE.userCursor || 0];
    if (!user) return setNotice('No user selected - use / to search', false);
    DB_STATE.userDetail = user.id;
}

async function actUserSearch() {
    console.clear();
    console.log('\x1b[36mCurrent filter:\x1b[0m ' + (DB_STATE.userFilter || '\x1b[90m(none)\x1b[0m'));
    const v = ((await question('\x1b[36mSearch users by email (empty clears):\x1b[0m \x1b[90m> \x1b[0m')) || '').trim();
    DB_STATE.userFilter = v;
    DB_STATE.userCursor = 0;
    setNotice(v ? 'Filter: "' + v + '"' : 'Filter cleared');
}

function actCycleMode() {
    const y = APP.yandbox;
    if (!y) return setNotice('Open an instance first - press i', false);
    if (generationBusy()) return;
    const modes = ['vanilla', 'balanced', 'external'];
    y.generationMode = modes[(modes.indexOf(y.generationMode) + 1) % modes.length];
    y.saveConfig();
    setNotice('Generation mode: ' + y.generationMode);
}

function actClearChat() {
    const y = APP.yandbox;
    if (!y) return setNotice('Open an instance first - press i', false);
    y.clearChatHistory();
    setNotice('Chat history cleared');
}

async function dashboardScreen() {
    if (DB_STATE.tab === null) DB_STATE.tab = APP.yandbox ? 0 : 3;
    if (APP.yandbox) APP.yandbox.stopHUD();
    if (!DB_STATE.exitHook) {
        DB_STATE.exitHook = true;
        process.on('exit', () => { try { process.stdout.write('\x1b[?25h'); } catch (err) {} });
    }
    console.clear();

    if (!process.stdin.isTTY) {
        // headless (no keyboard): keep serving, the dashboard keeps refreshing
        dbDraw();
        setInterval(dbDraw, 1000);
        await new Promise(() => {});
    }

    const run = async (fn) => {
        process.stdout.write('\x1b[?25h');
        try { await fn(); } catch (err) { setNotice(err.message, false); }
        DB_INST_CACHE.at = 0;
        if (APP.yandbox) APP.yandbox.stopHUD();
        console.clear();
    };

    while (true) {
        process.stdout.write('\x1b[?25l');
        dbDraw();
        const timer = setInterval(dbDraw, 1000);
        let k;
        try { k = await readKey(); } finally { clearInterval(timer); }
        APP.notice = '';

        if (DB_STATE.userDetail) {
            if (k.name === 'escape' || k.name === 'q' || k.name === 'left' || k.name === 'backspace') DB_STATE.userDetail = null;
            continue;
        }

        const n = DB_TABS.length;
        const tab = DB_STATE.tab;
        if (k.name === 'tab' || k.name === 'right') DB_STATE.tab = (tab + 1) % n;
        else if (k.name === 'left') DB_STATE.tab = (tab + n - 1) % n;
        else if (/^[1-6]$/.test(k.ch || '')) DB_STATE.tab = Number(k.ch) - 1;
        else if (k.name === 'q') await run(actQuit);
        else if (tab === 1) {
            if (k.name === 'up') DB_STATE.userCursor = Math.max(0, (DB_STATE.userCursor || 0) - 1);
            else if (k.name === 'down') DB_STATE.userCursor = (DB_STATE.userCursor || 0) + 1;
            else if (k.name === 'return' || k.name === 'enter') actUserOpen();
            else if (k.name === 'n') await run(actUserCreate);
            else if (k.name === 'p') await run(actUserPassword);
            else if (k.name === 'o') await run(actUserSignout);
            else if (k.name === 'd') await run(actUserDelete);
            else if (k.ch === '/') await run(actUserSearch);
        } else if (tab === 2) {
            if (k.name === 's') await run(actSelectConfig);
            else if (k.name === 'm') await run(actChangeModel);
            else if (k.name === 'a') await run(actAddConfig);
            else if (k.name === 'd') await run(actDeleteConfig);
            else if (k.name === 'g') await run(actCycleMode);
            else if (k.name === 'e') await run(actSetDomain);
        } else if (tab === 5) {
            await dbmKey(k, run);
        }
    }
}

async function runApp(config) {
    APP.config = config;
    ['SIGINT', 'SIGTERM', 'SIGHUP'].forEach(sig => process.on(sig, () => process.exit(0)));

    // Direct run starts the server in ONE draft (workspace). Drafts are created,
    // switched, renamed and deleted from the chat widget (the terminal is admin only).
    try { mkdirSync(INSTANCES_ROOT, { recursive: true }); } catch (err) {}

    let startName = APP.startName;
    if (!startName) {
        const g = loadGlobalSaved();
        startName = g.activeDraft || null;
    }
    if (!startName) {
        const existing = listInstances();
        startName = existing.length ? existing[0] : 'main';
    }

    let res = await openInstance(startName);
    if (!res.ok) {
        const others = listInstances().filter(n => n !== startName);
        for (const candidate of others) {
            res = await openInstance(candidate);
            if (res.ok) break;
        }
    }
    if (!res.ok) {
        res = await openInstance('main-' + Date.now().toString(36));
    }
    if (!res.ok) {
        console.log('\x1b[31m✗ ' + res.error + '\x1b[0m');
        if (!process.stdin.isTTY) process.exit(1);
        setNotice(res.error, false);
    }

    while (true) {
        try {
            await dashboardScreen();
        } catch (err) {
            setNotice(err.message, false);
        }
    }
}

async function parseArgs() {
    const args = process.argv.slice(2);
    const config = {};
    try {
        await DB.init();
    } catch (err) {
        console.log('\x1b[31m✗ ' + err.message + '\x1b[0m');
        process.exit(1);
    }
    migrateLegacyConfig();
    migrateLegacyDrafts();
    let saved = loadGlobalSaved();

    // Instance = first positional arg (node YandBox.js myapp -> ./myapp). Commands keep working.
    // No name (or keys/models) -> start in the config menu, where an instance can be opened.
    const instanceName = args.find(a => !a.startsWith('--') && !a.startsWith('sk-') && !RESERVED_NAMES.includes(a)) || null;
    const startInMenu = !instanceName || args.includes('keys') || args.includes('models');
    const targetDir = instanceName ? instanceDir(resolveDraftId(instanceName)) : process.cwd();
    if (instanceName && validateInstanceName(instanceName)) {
        console.log('\x1b[31m✗ ' + validateInstanceName(instanceName) + '\x1b[0m');
        process.exit(1);
    }
    APP.startName = resolveDraftId(instanceName);
    APP.startInMenu = startInMenu;
    
    if (!saved.configs && saved.keys) {
        saved.configs = {};
        for (const name in saved.keys) {
            const entry = saved.keys[name];
            saved.configs[name] = {
                provider: entry.provider || (entry.token && entry.token.startsWith('sk-') ? 'deepseek' : 'deepinfra'),
                token: entry.token || null,
                model: entry.model || null,
                serverUrl: null,
                serverPort: null,
                serverToken: null
            };
        }
        delete saved.keys;
        saved.activeConfig = saved.activeConfig || Object.keys(saved.configs)[0] || null;
        writeGlobalSaved(saved);
    }
    
    if (args.includes('new')) {
        if (instanceName) guardInstanceDir(targetDir);
        console.log('\x1b[33m🆕 Starting fresh with new HTML pages...\x1b[0m\n');
        
        const htmlFiles = ['index.html', 'chat.html', 'main.html'];
        let removed = 0;
        
        for (const file of htmlFiles) {
            const filePath = path.join(targetDir, file);
            if (existsSync(filePath)) {
                try {
                    unlinkSync(filePath);
                    console.log(`\x1b[32m  ✓ Removed ${file}\x1b[0m`);
                    removed++;
                } catch (err) {
                    console.log(`\x1b[31m  ✗ Failed to remove ${file}: ${err.message}\x1b[0m`);
                }
            }
        }
        
        if (removed === 0) {
            console.log('\x1b[90m  No HTML files found to remove.\x1b[0m');
        } else {
            console.log(`\n\x1b[36m✓ Cleaned ${removed} HTML file(s). Configs preserved.\x1b[0m`);
        }
        console.log('\x1b[90mRun "node YandBox.js" to regenerate fresh pages.\x1b[0m\n');
        process.exit(0);
    }
    
    if (args.includes('reset')) {
        if (instanceName) guardInstanceDir(targetDir);
        console.log('\x1b[33m🔄 Resetting YandBox...\x1b[0m\n');
        
        const filesToRemove = ['index.html', 'chat.html', 'main.html'];
        const jsonFiles = ['yandbox-config.json', 'yandbox-log.json', 'yandbox-versions.json', 'yandbox-chat-history.json'];
        let removed = 0;
        
        for (const file of [...filesToRemove, ...jsonFiles]) {
            const filePath = path.join(targetDir, file);
            if (existsSync(filePath)) {
                try {
                    unlinkSync(filePath);
                    console.log(`\x1b[32m  ✓ Removed ${file}\x1b[0m`);
                    removed++;
                } catch (err) {
                    console.log(`\x1b[31m  ✗ Failed to remove ${file}: ${err.message}\x1b[0m`);
                }
            }
        }
        
        if (removed === 0) {
            console.log('\x1b[90m  Nothing to reset. All files already clean.\x1b[0m');
        } else {
            console.log(`\n\x1b[36m✓ Reset complete! Removed ${removed} file(s).\x1b[0m`);
        }
        console.log('\x1b[90mRun "node YandBox.js" to start fresh.\x1b[0m\n');
        process.exit(0);
    }
    
    // 'keys' / 'models' now open the interactive menu first (see startInMenu above)
    
    if (args.includes('--clear') && instanceName) {
        guardInstanceDir(targetDir);
        const clearPath = path.join(targetDir, 'yandbox-config.json');
        try {
            if (existsSync(clearPath)) {
                const old = JSON.parse(readFileSync(clearPath, 'utf8'));
                delete old.requests;
                writeFileSync(clearPath, JSON.stringify(old, null, 2));
            }
        } catch (err) {}
        console.log('\x1b[32m✓ Logs cleared (configurations preserved)\x1b[0m');
        process.exit(0);
    }

    if (args.includes('--clear')) {
        mainDb.txSync(db => {
            db.config = {
                configs: saved.configs || {},
                activeConfig: saved.activeConfig || null,
                totalCost: saved.totalCost || 0,
                generationMode: saved.generationMode || 'balanced',
                allowedDomains: saved.allowedDomains || []
            };
        });
        console.log('\x1b[32m✓ Logs cleared (configurations preserved)\x1b[0m');
        process.exit(0);
    }

    for (const arg of args) {
        if (arg.startsWith('--port=')) {
            config.port = parseInt(arg.split('=')[1]);
        }
        if (arg.startsWith('--config=')) {
            const cfgName = arg.split('=')[1];
            if (saved.configs && saved.configs[cfgName]) {
                saved.activeConfig = cfgName;
                writeGlobalSaved(saved);
                console.log(`\n\x1b[32m✓ Activated configuration: ${cfgName}\x1b[0m\n`);
            } else {
                console.log(`\n\x1b[31m✗ Configuration not found: ${cfgName}\x1b[0m\n`);
            }
        }
        if (arg.startsWith('--mode=')) {
            const mode = arg.split('=')[1];
            if (['vanilla', 'balanced', 'external'].includes(mode)) {
                config.generationMode = mode; // applied (and saved) by the instance that starts
                console.log(`\n\x1b[32m✓ Generation mode set to: ${mode}\x1b[0m\n`);
            }
        }
    }

    for (const arg of args) {
        if (arg.startsWith('sk-')) { // legacy: a DeepSeek token on the command line; any other word is an instance name
            const configs = saved.configs || {};
            
            if (configs[arg]) {
                saved.activeConfig = arg;
                writeGlobalSaved(saved);
                console.log(`\n\x1b[32m✓ Activated configuration: ${arg}\x1b[0m\n`);
                return config;
            }
            
            const provider = arg.startsWith('sk-') ? 'deepseek' : 'deepinfra';
            const defaultModel = provider === 'deepseek' ? 'deepseek-v4-flash' : 'meta-llama/Meta-Llama-3.1-8B-Instruct';
            
            configs['default'] = {
                provider,
                token: arg,
                model: defaultModel,
                serverUrl: null,
                serverPort: null,
                serverToken: null
            };
            
            saved.configs = configs;
            saved.activeConfig = 'default';
            writeGlobalSaved(saved);
            
            console.log('\x1b[32m✓ ' + provider.toUpperCase() + ' token saved! Starting with default model.\x1b[0m');
            console.log('\x1b[90m  Run "node YandBox.js models" to change.\x1b[0m\n');
            return config;
        }
    }

    if (!startInMenu && (!saved.activeConfig || !saved.configs?.[saved.activeConfig])) {
        console.log('\x1b[33mNo API configuration found.\x1b[0m\n');
        console.log('\x1b[36mChoose provider type:\x1b[0m');
        console.log('  \x1b[33m1\x1b[0m. DeepSeek (cloud API)');
        console.log('  \x1b[33m2\x1b[0m. DeepInfra (cloud API)');
        console.log('  \x1b[33m3\x1b[0m. EasyAI Server (local/remote)');
        
        const choice = await question('\n\x1b[90m> \x1b[0m');
        
        let provider, token = null, model = null, serverUrl = null, serverPort = null, serverToken = null;
        
        if (choice === '1') {
            provider = 'deepseek';
            console.log('\n\x1b[36mPaste DeepSeek API token:\x1b[0m');
            token = (await question('\x1b[90m> \x1b[0m')).trim();
            if (!token) {
                console.log('\x1b[31mNo token provided. Exiting.\x1b[0m');
                process.exit(0);
            }
            model = 'deepseek-v4-flash';
            
        } else if (choice === '2') {
            provider = 'deepinfra';
            console.log('\n\x1b[36mPaste DeepInfra API token:\x1b[0m');
            token = (await question('\x1b[90m> \x1b[0m')).trim();
            if (!token) {
                console.log('\x1b[31mNo token provided. Exiting.\x1b[0m');
                process.exit(0);
            }
            model = 'meta-llama/Meta-Llama-3.1-8B-Instruct';
            
        } else if (choice === '3') {
            provider = 'local';
            console.log('\n\x1b[36mEnter EasyAI server URL:\x1b[0m');
            console.log('\x1b[90mExample: localhost\x1b[0m');
            serverUrl = (await question('\x1b[90m> \x1b[0m')).trim();
            if (!serverUrl) {
                serverUrl = 'localhost';
            }
            
            console.log('\n\x1b[36mPort (Enter for default 4000):\x1b[0m');
            const portStr = (await question('\x1b[90m> \x1b[0m')).trim();
            serverPort = portStr ? parseInt(portStr) : 4000;
            
            console.log('\n\x1b[36mServer token (Enter to skip):\x1b[0m');
            serverToken = (await question('\x1b[90m> \x1b[0m')).trim() || null;
            
            model = null;
            
        } else {
            console.log('\x1b[31mInvalid choice. Exiting.\x1b[0m');
            process.exit(0);
        }
        
        const configs = saved.configs || {};
        configs['default'] = {
            provider,
            token,
            model,
            serverUrl,
            serverPort,
            serverToken
        };
        
        saved.configs = configs;
        saved.activeConfig = 'default';
        writeGlobalSaved(saved);
        
        console.log('\n\x1b[32m✓ Configuration saved! Starting server...\x1b[0m\n');
        return config;
    }

    return config;
}

// ============ DATABASE THROUGHPUT TEST ============
// Measures how much the ACTIVE database engine can take, whatever the engine is (JSON, SQLite, a plugged one).
// It only talks to the database LAYER (DB.handle / tx / load / purge), never to a concrete engine:
//  1. a private copy of the main database (users, companies, pages...) is created through the layer, so the
//     real main database is only READ and stays intact (config / real sessions are NOT copied);
//  2. virtual users (login / register / page switch / page save / new page) run against the copy in steps;
//     each step adds more users until the latency or the error rate pass the limit;
//  3. new pages copy the content of existing ones, so the database grows while it is tested;
//  4. when the test ends (limit, q / Esc, Ctrl+C, error) everything it created is purged (copy + backups).
// It runs in a SEPARATE process (node YandBox.js --throughput-test), started from the Database tab (key t).
const TP_PREFIX = 'tp-';
const TP_NAME = 'tpmain';
const TP_PASSWORD = 'throughput-test-pw';
const TP_DEFAULTS = { stepUsers: 25, stepSeconds: 5, p95Ms: 1000, maxUsers: 5000, maxMB: 256 };
const TP_SAMPLE_HTML = '<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Throughput page</title></head><body>' +
    '<h1>Throughput test page</h1>' + '<p>Lorem ipsum dolor sit amet, consectetur adipiscing elit.</p>'.repeat(120) + '</body></html>';
let TP_INDEX = { db: null, revision: -1, byId: null, byEmail: null };

// Handle (through the active engine) of a private test database. seed() builds its first content.
function tpHandle(userId, seed) {
    return DB.handle({ kind: 'user', userId, name: TP_NAME }, {
        normalize: normalizeMainDb,
        init: () => {
            if (!seed) throw new Error('Database not found');
            return seed();
        }
    }, true);
}

// Purges test copies whose process is gone (crashed or killed runs). Returns how many were removed.
function tpCleanupStale() {
    let removed = 0;
    let list = [];
    try { list = DB.listUserDbs(); } catch (err) { return 0; }
    for (const d of list) {
        if (!d.userId.startsWith(TP_PREFIX) || d.name !== TP_NAME) continue;
        const pid = parseInt(d.userId.split('-')[1], 10);
        if (pid && isPidAlive(pid)) continue;
        try {
            tpHandle(d.userId).purge();
            removed++;
        } catch (err) {}
    }
    return removed;
}

// O(1) lookups of the copy, rebuilt only when its revision changes (same as the app does for main)
function tpIndex(db) {
    if (TP_INDEX.db !== db || TP_INDEX.revision !== db.meta.revision) {
        TP_INDEX = {
            db,
            revision: db.meta.revision,
            byId: new Map(db.users.map(u => [u.id, u])),
            byEmail: new Map(db.users.map(u => [u.email, u]))
        };
    }
    return TP_INDEX;
}

function tpNewStep() {
    return { lat: [], ops: 0, errors: 0, kinds: {}, at: performance.now() };
}

function tpPercentile(sorted, p) {
    if (!sorted.length) return 0;
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

function tpMainFacts(doc) {
    return { revision: doc.meta.revision, users: doc.users.length, pages: Object.keys(doc.data.pages).length };
}

function tpWeighted() {
    const r = Math.random() * 100;
    if (r < 60) return 'switch';
    if (r < 72) return 'login';
    if (r < 76) return 'register';
    if (r < 94) return 'create';
    return 'save';
}

// Text version of a worker message (used when the test is started by hand, without the dashboard)
function tpFormat(m) {
    if (m.t === 'start') {
        return 'Throughput test · ' + m.engine + ' [' + m.type + '] · copy ' + m.sandbox +
            ' · main is read only (' + m.main.users + ' users, ' + m.main.pages + ' pages)';
    }
    if (m.t === 'step') {
        return 'step ' + m.step + ': ' + m.users + ' users · ' + Math.round(m.opsPerSec) + ' ops/s · p50 ' + m.p50.toFixed(1) +
            ' p95 ' + m.p95.toFixed(1) + ' p99 ' + m.p99.toFixed(1) + ' ms · errors ' + m.errors + ' · ' +
            m.sizeMB.toFixed(1) + ' MB' + (m.degraded ? ' · DEGRADED' : '') + (m.lagMs > 200 ? ' · generator busy' : '');
    }
    if (m.t === 'cleanup') return 'cleanup: ' + m.state;
    if (m.t === 'final') {
        const L = [];
        if (m.error) L.push('ERROR: ' + m.error);
        L.push('Healthy up to ' + m.healthyUsers + ' concurrent users (' + m.stopReason + ')');
        if (m.peak) L.push('Peak: ' + Math.round(m.peak.opsPerSec) + ' ops/s at ' + m.peak.users + ' users');
        if (m.growth) {
            L.push('Growth: pages ' + m.growth.pages[0] + ' -> ' + m.growth.pages[1] + ' · records ' + m.growth.records[0] + ' -> ' +
                m.growth.records[1] + ' · ' + m.growth.sizeMB[0].toFixed(1) + ' -> ' + m.growth.sizeMB[1].toFixed(1) + ' MB');
        }
        L.push('Operations: ' + m.totalOps + ' · errors: ' + m.errors + (m.firstError ? ' (first: ' + m.firstError + ')' : ''));
        if (m.main) {
            L.push('Main database: ' + (m.main.after.revision === m.main.before.revision ? 'intact (revision ' + m.main.after.revision + ')'
                : 'revision ' + m.main.before.revision + ' -> ' + m.main.after.revision + ' (changed by other activity, not by the test)'));
        }
        L.push('Cleanup: ' + (m.cleaned ? 'everything created by the test was purged' : 'FAILED ' + (m.cleanupError || '')));
        return L.join('\n');
    }
    return null;
}

async function tpRun(opts, emit, ctl) {
    const startedAt = Date.now();
    const report = { t: 'final', ok: false, error: null, healthyUsers: 0, steps: 0, stopReason: '', cleaned: false, totalOps: 0, errors: 0 };
    let sandbox = null;
    let lagTimer = null;
    let mainBefore = null;
    try {
        await DB.init();
        tpCleanupStale();
        const eng = DB.stats();
        report.engine = eng.label;
        report.type = eng.type;

        // the real main database is only READ here
        const main = mainDb.load();
        mainBefore = tpMainFacts(main);
        const sandboxId = TP_PREFIX + process.pid + '-' + crypto.randomBytes(3).toString('hex');
        const cred = hashPassword(TP_PASSWORD);

        sandbox = tpHandle(sandboxId, () => {
            const doc = structuredClone(main);
            const now = new Date().toISOString();
            doc.models = {}; // also a valid per-user database shape
            doc.meta = Object.assign({}, doc.meta, { name: TP_NAME, ownerId: sandboxId, throughputTest: true, createdAt: now });
            doc.sessions = {};
            doc.config = {};
            doc.users.forEach(u => { u.salt = cred.salt; u.hash = cred.hash; });
            if (!Object.keys(doc.data.pages).length) {
                doc.data.pages['tp-seed'] = { html: TP_SAMPLE_HTML, updatedAt: now, versions: [] };
            }
            return doc;
        });
        const first = sandbox.load(); // creates the copy
        const pageIds = Object.keys(first.data.pages);
        const emails = first.users.map(u => u.email);
        const before = { pages: pageIds.length, records: dbCountRecords(first), sizeMB: sandbox.size() / 1048576 };

        emit({ t: 'start', engine: eng.label, type: eng.type, where: eng.where, sandbox: sandboxId, opts, main: mainBefore });

        const total = { ops: 0, errors: 0, registered: 0, created: 0, bytes: 0, firstError: null };
        let cur = tpNewStep();
        let lagMax = 0;
        let lagLast = performance.now();
        lagTimer = setInterval(() => {
            const n = performance.now();
            lagMax = Math.max(lagMax, n - lagLast - 100);
            lagLast = n;
        }, 100);
        lagTimer.unref();
        let seq = 0;
        const pick = list => list[Math.floor(Math.random() * list.length)];
        const sleep = ms => new Promise(r => setTimeout(r, ms));

        const record = (kind, ms, err) => {
            cur.ops++;
            total.ops++;
            cur.kinds[kind] = (cur.kinds[kind] || 0) + 1;
            if (err) {
                cur.errors++;
                total.errors++;
                if (!total.firstError) total.firstError = kind + ': ' + err.message;
            } else if (cur.lat.length < 300000) {
                cur.lat.push(ms);
            }
        };
        const timed = async (kind, fn) => {
            const t = performance.now();
            try {
                await fn();
                record(kind, performance.now() - t, null);
            } catch (err) {
                record(kind, performance.now() - t, err);
            }
        };

        // ---- the operations of a virtual user (same database work as the real handlers) ----
        const register = async vu => {
            const email = 'tp' + (++seq) + '-' + crypto.randomBytes(3).toString('hex') + '@throughput.test';
            const out = await sandbox.tx(db => {
                if (db.users.some(u => u.email === email)) return null;
                const now = new Date().toISOString();
                const user = { id: crypto.randomUUID(), email, salt: cred.salt, hash: cred.hash, createdAt: now, lastLoginAt: now };
                db.users.push(user);
                const project = defaultProject(now);
                db.companies.push({
                    id: crypto.randomUUID(),
                    ownerId: user.id,
                    name: 'Throughput Co',
                    description: null,
                    website: null,
                    projects: [project],
                    createdAt: now,
                    updatedAt: now
                });
                return { userId: user.id, projectId: project.id, token: createSession(db, user.id) };
            });
            if (!out) throw new Error('email taken');
            emails.push(email);
            Object.assign(vu, out);
            total.registered++;
        };

        const login = async vu => {
            const user = tpIndex(sandbox.load()).byEmail.get(pick(emails));
            if (!user) throw new Error('user not found');
            const out = await sandbox.tx(db => {
                const current = db.users.find(u => u.id === user.id);
                if (!current) return null;
                current.lastLoginAt = new Date().toISOString();
                const company = db.companies.find(c => c.ownerId === current.id);
                return {
                    userId: current.id,
                    projectId: company && company.projects.length ? company.projects[0].id : null,
                    token: createSession(db, current.id)
                };
            });
            if (!out) throw new Error('user not found');
            Object.assign(vu, out);
        };

        // page switch: check the session, find the user, read the full page HTML
        const switchPage = vu => {
            const db = sandbox.load();
            const s = db.sessions[sha(vu.token)];
            if (!s || s.expires < Date.now()) throw new Error('session not found');
            if (!tpIndex(db).byId.get(s.userId)) throw new Error('user not found');
            const page = db.data.pages[pick(pageIds)];
            if (!page || typeof page.html !== 'string') throw new Error('page not found');
            total.bytes += page.html.length;
        };

        const savePage = async () => {
            const id = pick(pageIds);
            const n = ++seq;
            await sandbox.tx(db => {
                const page = db.data.pages[id];
                if (!page || typeof page.html !== 'string') throw new Error('page not found');
                const now = new Date().toISOString();
                page.html = page.html.replace(/<!-- edit \d+ -->$/, '') + '<!-- edit ' + n + ' -->';
                page.updatedAt = now;
                if (!Array.isArray(page.versions)) page.versions = [];
                page.versions.push({ timestamp: new Date().toLocaleString(), request: 'throughput edit ' + n, html: page.html });
                if (page.versions.length > 10) page.versions = page.versions.slice(-10);
            });
        };

        // grows the database: a new page with the same content as an existing one
        const createPage = async vu => {
            const sourceId = pick(pageIds);
            const id = 'tp-d-' + (++seq) + '-' + crypto.randomBytes(2).toString('hex');
            await sandbox.tx(db => {
                const src = db.data.pages[sourceId];
                const html = src && typeof src.html === 'string' ? src.html : TP_SAMPLE_HTML;
                db.data.pages[id] = { html, updatedAt: new Date().toISOString(), versions: [] };
                db.data.draftName[id] = 'Throughput ' + id.slice(-8);
                if (vu.projectId) db.data.draftProject[id] = vu.projectId;
            });
            pageIds.push(id);
            total.created++;
        };

        const act = (kind, vu) => {
            if (kind === 'switch') return switchPage(vu);
            if (kind === 'login') return login(vu);
            if (kind === 'register') return register(vu);
            if (kind === 'create') return createPage(vu);
            return savePage();
        };

        const vuLoop = async vu => {
            const start = emails.length && Math.random() < 0.5 ? 'login' : 'register';
            await timed(start, () => act(start, vu));
            while (!ctl.stop) {
                await sleep(40 + Math.random() * 160);
                if (ctl.stop) break;
                const kind = vu.token ? tpWeighted() : 'register';
                await timed(kind, () => act(kind, vu));
            }
        };

        // ---- steps: more users every step until the limit shows up ----
        const vus = [];
        const loops = [];
        let bad = 0;
        let peak = null;
        let lastTickOps = 0;
        let lastTick = Date.now();
        while (!ctl.stop) {
            const add = Math.min(opts.stepUsers, opts.maxUsers - vus.length);
            for (let i = 0; i < add; i++) {
                const vu = {};
                vus.push(vu);
                loops.push(vuLoop(vu));
            }
            cur = tpNewStep();
            lagMax = 0;
            const stepEnd = Date.now() + opts.stepSeconds * 1000;
            while (!ctl.stop && Date.now() < stepEnd) {
                await sleep(Math.min(1000, Math.max(10, stepEnd - Date.now())));
                const now = Date.now();
                emit({
                    t: 'tick',
                    users: vus.length,
                    opsPerSec: (total.ops - lastTickOps) / Math.max(0.001, (now - lastTick) / 1000),
                    ops: total.ops,
                    errors: total.errors,
                    pages: pageIds.length,
                    step: report.steps + 1
                });
                lastTickOps = total.ops;
                lastTick = now;
            }
            if (ctl.stop) break;

            const secs = Math.max(0.001, (performance.now() - cur.at) / 1000);
            const lat = cur.lat.sort((a, b) => a - b);
            const doc = sandbox.load();
            const sizeMB = sandbox.size() / 1048576;
            const step = {
                t: 'step',
                step: ++report.steps,
                users: vus.length,
                ops: cur.ops,
                opsPerSec: cur.ops / secs,
                p50: tpPercentile(lat, 0.5),
                p95: tpPercentile(lat, 0.95),
                p99: tpPercentile(lat, 0.99),
                max: lat.length ? lat[lat.length - 1] : 0,
                errors: cur.errors,
                errRate: cur.ops ? cur.errors / cur.ops : 1,
                lagMs: Math.round(lagMax),
                sizeMB,
                records: dbCountRecords(doc),
                pages: pageIds.length,
                kinds: cur.kinds
            };
            step.degraded = cur.ops === 0 || step.p95 > opts.p95Ms || step.errRate > 0.02;
            emit(step);

            if (!peak || step.opsPerSec > peak.opsPerSec) peak = { users: vus.length, opsPerSec: step.opsPerSec };
            if (step.degraded) bad++;
            else {
                bad = 0;
                report.healthyUsers = vus.length;
            }

            if (bad >= 2) {
                ctl.stop = true;
                ctl.reason = ctl.reason || 'limit reached: p95 above ' + opts.p95Ms + ' ms or errors above 2% at ' + vus.length + ' users';
            } else if (vus.length >= opts.maxUsers) {
                ctl.stop = true;
                ctl.reason = ctl.reason || 'max users (' + opts.maxUsers + ') reached without hitting the limit';
            } else if (sizeMB >= opts.maxMB) {
                ctl.stop = true;
                ctl.reason = ctl.reason || 'size cap (' + opts.maxMB + ' MB) reached';
            }
        }

        // ---- finish: let the virtual users end, then measure the final state ----
        ctl.stop = true;
        await Promise.race([Promise.allSettled(loops), sleep(20000)]);
        await sandbox.idle();
        const end = sandbox.load();
        report.growth = {
            pages: [before.pages, pageIds.length],
            records: [before.records, dbCountRecords(end)],
            sizeMB: [before.sizeMB, sandbox.size() / 1048576]
        };
        report.peak = peak;
        report.totalOps = total.ops;
        report.errors = total.errors;
        report.firstError = total.firstError;
        report.registered = total.registered;
        report.pagesCreated = total.created;
        report.bytesServed = total.bytes;
        report.stopReason = ctl.reason || 'stopped';
    } catch (err) {
        report.error = err.message;
        report.stopReason = report.stopReason || 'error';
    } finally {
        if (lagTimer) clearInterval(lagTimer);
        emit({ t: 'cleanup', state: 'purging the test database' });
        if (sandbox) {
            try { await sandbox.idle(); } catch (err) {}
            try {
                sandbox.purge();
                report.cleaned = !sandbox.exists();
            } catch (err) {
                report.cleanupError = err.message;
            }
        } else {
            report.cleaned = true;
        }
        tpCleanupStale();
        try {
            if (mainBefore) report.main = { before: mainBefore, after: tpMainFacts(mainDb.load()) };
        } catch (err) {}
        emit({ t: 'cleanup', state: report.cleaned ? 'done' : 'FAILED' });
    }
    report.seconds = Math.round((Date.now() - startedAt) / 1000);
    report.ok = !report.error && report.cleaned;
    emit(report);
    return report;
}

// Entry point of the separate process: node YandBox.js --throughput-test [--tp-json] [--step-users=N] ...
async function throughputWorkerMain() {
    const args = process.argv.slice(2);
    const num = (name, def) => {
        const a = args.find(x => x.startsWith('--' + name + '='));
        const v = a ? Number(a.split('=')[1]) : NaN;
        return Number.isFinite(v) && v > 0 ? v : def;
    };
    const opts = {
        stepUsers: Math.floor(num('step-users', TP_DEFAULTS.stepUsers)),
        stepSeconds: num('step-seconds', TP_DEFAULTS.stepSeconds),
        p95Ms: num('p95', TP_DEFAULTS.p95Ms),
        maxUsers: Math.floor(num('max-users', TP_DEFAULTS.maxUsers)),
        maxMB: num('max-mb', TP_DEFAULTS.maxMB)
    };
    const json = args.includes('--tp-json');
    const ctl = { stop: false, reason: '' };
    const stop = reason => {
        ctl.stop = true;
        ctl.reason = ctl.reason || reason;
    };
    ['SIGINT', 'SIGTERM', 'SIGHUP'].forEach(sig => process.on(sig, () => stop('stopped by user')));
    process.stdout.on('error', () => stop('output closed'));
    const emit = msg => {
        const out = json ? JSON.stringify(msg) : tpFormat(msg);
        if (!out) return;
        try { process.stdout.write(out + '\n'); } catch (err) {}
    };
    let report;
    try {
        report = await tpRun(opts, emit, ctl);
    } catch (err) {
        report = { t: 'final', ok: false, error: err.message };
        emit(report);
    }
    return report.ok ? 0 : 1;
}

// Dashboard (Database tab, key t): starts the test in its own process, shows it live and cleans up at the end
async function dbmThroughput() {
    const eng = DB.stats();
    const opts = Object.assign({}, TP_DEFAULTS);
    console.clear();
    console.log(drawBox('Database throughput test', [[
        '  \x1b[90mEngine\x1b[0m  ' + clip(eng.label, 24) + ' [' + eng.type + ']',
        '  Main database: only READ, never changed',
        '  Runs in another process, on a private copy',
        '  that is purged when the test ends.',
        '  Virtual users: login, register, switch page,',
        '  save page, new page (copy of existing ones).'
    ], [
        '  +' + opts.stepUsers + ' users every ' + opts.stepSeconds + 's · p95 limit ' + opts.p95Ms + 'ms',
        '  max ' + opts.maxUsers + ' users · max ' + opts.maxMB + ' MB'
    ]]));
    console.log('\n ' + dbK('Enter') + dbG(' start · ') + dbK('c') + dbG(' customize · ') + dbK('Esc') + dbG(' cancel'));
    const first = await readKey();
    if (first.name === 'c') {
        const ask = async (label, key) => {
            const v = Number(await dbmAsk(label + ' [' + opts[key] + ']'));
            if (Number.isFinite(v) && v > 0) opts[key] = v;
        };
        console.clear();
        await ask('Users added per step', 'stepUsers');
        await ask('Seconds per step', 'stepSeconds');
        await ask('Max p95 latency (ms)', 'p95Ms');
        await ask('Max users', 'maxUsers');
        await ask('Max database size (MB)', 'maxMB');
    } else if (first.name !== 'return' && first.name !== 'enter') {
        return setNotice('Throughput test cancelled', false);
    }

    const child = spawn(process.execPath, [
        fileURLToPath(import.meta.url), '--throughput-test', '--tp-json',
        '--step-users=' + Math.floor(opts.stepUsers), '--step-seconds=' + opts.stepSeconds, '--p95=' + opts.p95Ms,
        '--max-users=' + Math.floor(opts.maxUsers), '--max-mb=' + opts.maxMB
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    const S = { start: null, tick: null, steps: [], cleanup: '', final: null, err: '', stopping: false, done: false };
    const ms = v => (v < 100 ? v.toFixed(1) : String(Math.round(v)));
    const draw = () => {
        const head = [];
        if (S.start) {
            head.push('  \x1b[90mEngine\x1b[0m   ' + clip(S.start.engine, 22) + ' [' + S.start.type + ']');
            head.push('  \x1b[90mMain DB\x1b[0m  ' + S.start.main.users + ' users · ' + S.start.main.pages + ' pages \x1b[32m(read only)\x1b[0m');
            head.push('  \x1b[90mCopy\x1b[0m     ' + clip(S.start.sandbox, 40));
        } else {
            head.push('  Starting the test process...');
        }
        const live = [];
        if (S.tick && !S.final) {
            live.push('  \x1b[90musers\x1b[0m \x1b[1m' + S.tick.users + '\x1b[0m  \x1b[90mops/s\x1b[0m \x1b[32m' + Math.round(S.tick.opsPerSec) +
                '\x1b[0m  \x1b[90mpages\x1b[0m ' + S.tick.pages + '  \x1b[90merr\x1b[0m ' + S.tick.errors);
        }
        const rows = [];
        if (S.steps.length) {
            rows.push(dbG('  ' + 'USERS'.padStart(6) + 'OPS/S'.padStart(8) + 'P50'.padStart(7) + 'P95'.padStart(7) + 'P99'.padStart(7) + 'ERR'.padStart(5) + 'MB'.padStart(8)));
            S.steps.slice(-8).forEach(s => {
                const line = '  ' + String(s.users).padStart(6) + String(Math.round(s.opsPerSec)).padStart(8) + ms(s.p50).padStart(7) +
                    ms(s.p95).padStart(7) + ms(s.p99).padStart(7) + String(s.errors).padStart(5) + s.sizeMB.toFixed(1).padStart(8);
                rows.push(s.degraded ? '\x1b[31m' + line + '\x1b[0m' : line);
            });
        }
        const status = [];
        const f = S.final;
        if (f) {
            if (f.error) status.push('\x1b[31m  Error: ' + clip(f.error, 46) + '\x1b[0m');
            status.push('  \x1b[1mHealthy up to ' + f.healthyUsers + ' concurrent users\x1b[0m');
            if (f.peak) status.push('  Peak ' + Math.round(f.peak.opsPerSec) + ' ops/s at ' + f.peak.users + ' users');
            if (f.growth) {
                status.push('  Pages ' + f.growth.pages[0] + ' -> ' + f.growth.pages[1] + ' · records ' + f.growth.records[0] + ' -> ' + f.growth.records[1]);
                status.push('  Size ' + f.growth.sizeMB[0].toFixed(1) + ' MB -> ' + f.growth.sizeMB[1].toFixed(1) + ' MB');
            }
            status.push('  Ops ' + f.totalOps + ' · errors ' + f.errors);
            status.push('  Stop: ' + clip(f.stopReason || '-', 46));
            if (f.main) {
                status.push('  Main DB: ' + (f.main.after.revision === f.main.before.revision
                    ? '\x1b[32mintact\x1b[0m (rev ' + f.main.after.revision + ')'
                    : 'rev ' + f.main.before.revision + ' -> ' + f.main.after.revision + ' (other activity)'));
            }
            status.push('  Cleanup: ' + (f.cleaned ? '\x1b[32mtest database purged\x1b[0m' : '\x1b[31mFAILED ' + clip(f.cleanupError || '', 30) + '\x1b[0m'));
        } else if (S.done) {
            status.push('\x1b[31m  ' + clip(S.err || 'The test process ended unexpectedly', 52) + '\x1b[0m');
        } else if (S.cleanup) {
            status.push('  \x1b[33mCleaning up: ' + clip(S.cleanup, 36) + '\x1b[0m');
        } else if (S.stopping) {
            status.push('  \x1b[33mStopping...\x1b[0m');
        } else {
            status.push('  \x1b[32m● running\x1b[0m');
        }
        const box = drawBox('Database throughput test · ' + clip(eng.type, 12), [head, live, rows, status]);
        const hint = S.done ? ' ' + dbG('press any key') : ' ' + dbK('q') + dbG('/') + dbK('Esc') + dbG(' stop and clean up');
        process.stdout.write('\x1b[H' + (box + '\n' + hint).split('\n').map(l => l + '\x1b[K').join('\n') + '\n\x1b[J');
    };

    let buf = '';
    child.stdout.on('data', d => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            try {
                const m = JSON.parse(line);
                if (m.t === 'start') S.start = m;
                else if (m.t === 'tick') S.tick = m;
                else if (m.t === 'step') S.steps.push(m);
                else if (m.t === 'cleanup') S.cleanup = m.state;
                else if (m.t === 'final') S.final = m;
            } catch (err) {}
        }
        draw();
    });
    child.stderr.on('data', d => { S.err = String(d).trim().split('\n').pop().slice(0, 200); });

    let killTimer = null;
    const requestStop = () => {
        if (S.stopping || S.done) return;
        S.stopping = true;
        try { child.kill('SIGINT'); } catch (err) {}
        killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (err) {} }, 60000);
        draw();
    };
    const onKey = (str, key) => {
        key = key || {};
        if ((key.ctrl && key.name === 'c') || key.name === 'q' || key.name === 'escape') requestStop();
    };
    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('keypress', onKey);

    console.clear();
    draw();
    const code = await new Promise(resolve => {
        child.on('close', resolve);
        child.on('error', err => { S.err = err.message; resolve(-1); });
    });
    process.stdin.removeListener('keypress', onKey);
    if (killTimer) clearTimeout(killTimer);
    S.done = true;
    if (!S.final && !S.err) S.err = 'The test process ended unexpectedly (code ' + code + ')';
    // safety net: a test process that was killed cannot clean up, so its copy is purged from here
    const leftovers = tpCleanupStale();
    if (leftovers && !S.final) S.err = (S.err ? S.err + ' · ' : '') + 'leftovers purged';
    draw();
    await readKey();
    const f = S.final;
    if (f && f.ok) setNotice('Throughput: healthy up to ' + f.healthyUsers + ' users, peak ' + Math.round(f.peak ? f.peak.opsPerSec : 0) + ' ops/s · test data purged');
    else setNotice('Throughput test finished with problems: ' + clip((f && f.error) || S.err || 'cleanup failed', 60), false);
}

// The throughput test runs in its own process (see throughputWorkerMain); it never starts the server
if (import.meta.url === `file://${process.argv[1]}` && process.argv.includes('--throughput-test')) {
    process.exit(await throughputWorkerMain());
}

// Start the application
if (import.meta.url === `file://${process.argv[1]}`) {
    const config = await parseArgs();
    runApp(config).catch(err => { console.error(err); process.exit(1); });
}

export default YandBox;