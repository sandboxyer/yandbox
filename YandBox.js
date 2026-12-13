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
import { mkdirSync, openSync, closeSync, statSync, readdirSync } from 'fs';

// ============ GLOBAL CONFIG, INSTANCES AND LOCKS ============
// Keys / configurations are GLOBAL (one file shared by every instance).
// Each instance is a directory ("node YandBox.js myapp" -> ./myapp) that holds its own
// pages, versions, chat history, costs... The process chdir()s into it and a lock file
// guarantees that only ONE process works in the same directory at a time.
const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const GLOBAL_DIR = path.join(os.homedir(), '.yandbox');
const GLOBAL_CONFIG_PATH = path.join(GLOBAL_DIR, 'yandbox-config.json');
const INSTANCES_ROOT = process.cwd();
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

function loadGlobalSaved() {
    try {
        if (existsSync(GLOBAL_CONFIG_PATH)) {
            return JSON.parse(readFileSync(GLOBAL_CONFIG_PATH, 'utf8'));
        }
    } catch (err) {}
    return {};
}

function writeGlobalSaved(saved) {
    mkdirSync(GLOBAL_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(GLOBAL_CONFIG_PATH, JSON.stringify(saved, null, 2), { mode: 0o600 });
}

// One-time import of the old per-folder yandbox-config.json (keys/configs) into the global file
function migrateLegacyConfig() {
    mkdirSync(GLOBAL_DIR, { recursive: true, mode: 0o700 });
    if (existsSync(GLOBAL_CONFIG_PATH)) return;
    const candidates = [
        path.join(INSTANCES_ROOT, 'yandbox-config.json'),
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
            console.log('\x1b[32m✓ Existing configuration imported to ' + GLOBAL_CONFIG_PATH + '\x1b[0m');
            return;
        } catch (err) {}
    }
}

function validateInstanceName(name) {
    if (!name || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) {
        return 'Invalid instance name (letters, numbers, "-" and "_", max 64 chars)';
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

class YandBox {
    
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
        this.currentGeneration = null;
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

    addToChatHistory(userMessage, oldHtml, newHtml) {
        const maxTokensPerDiff = 200;
        const isFirst = this._isFirstGeneration(oldHtml);
        const diffSummary = this._generateDiffSummary(oldHtml, newHtml, maxTokensPerDiff);
        
        this.chatHistory.push({
            timestamp: new Date().toISOString(),
            user: userMessage,
            diff: diffSummary,
            isFirstGeneration: isFirst
        });
        
        // Keep only last 6
        if (this.chatHistory.length > 6) {
            this.chatHistory = this.chatHistory.slice(-6);
        }
        
        this.saveChatHistory();
    }

    _getChatHistoryContext() {
        if (this.chatHistory.length === 0) return '';
        
        const maxTotalTokens = 1200;
        const maxTokensPerMessage = 200;
        let contextParts = [];
        let totalTokens = 0;
        
        // Process from most recent to oldest
        const recentHistory = [...this.chatHistory].reverse();
        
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

    clearChatHistory() {
        this.chatHistory = [];
        this.saveChatHistory();
    }

    // ============ EXISTING METHODS (UNCHANGED FUNCTIONALITY) ============

    _getGenerationModeConstraints() {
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
        
        return modeConstraints[this.generationMode] || modeConstraints.balanced;
    }

    _getDomainRestrictions() {
        if (this.generationMode === 'vanilla') {
            return '\n⚠️ ZERO EXTERNAL REQUESTS - All content must be self-contained\n';
        }
        
        if (this.allowedDomains.length > 0) {
            return `\nALLOWED EXTERNAL DOMAINS: ${this.allowedDomains.join(', ')}\nOnly these domains are permitted for external resources.\n`;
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
                ['Instance', '\x1b[36m' + path.basename(process.cwd()).substring(0, 30) + '\x1b[0m'],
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
            this.broadcastSSE({ type: 'update-html', html: readFileSync('./main.html', 'utf8') });
        } catch (err) {}
    }

    async ensureBaseFiles() {
        const files = ['index.html', 'chat.html', 'main.html'];
        const rootDir = process.cwd();

        for (const file of files) {
            const rootPath = path.join(rootDir, file);
            if (!existsSync(rootPath)) {
                const baseName = path.basename(file, '.html');
                const jsPath = path.join(APP_DIR, '._', `${baseName}.js`);
                if (existsSync(jsPath)) {
                    try {
                        const module = await import(`file://${jsPath}`);
                        const htmlContent = module.default;
                        writeFileSync(rootPath, htmlContent, 'utf8');
                    } catch (err) {
                        console.error(`Failed to generate ${file}:`, err);
                        throw err;
                    }
                }
            }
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

            // SSE endpoint
            if (pathname === '/events') {
                this.handleSSE(req, res);
                return;
            }

            // Chat endpoint
            if (pathname === '/chat' && req.method === 'POST') {
                this.handleChatMessage(req, res);
                return;
            }

            // Cancel current generation
            if (pathname === '/cancel-generation' && req.method === 'POST') {
                this.cancelGeneration();
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true }));
                return;
            }

            // Clear chat history endpoint
            if (pathname === '/api/clear-history' && req.method === 'POST') {
                this.clearChatHistory();
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, message: 'Chat history cleared' }));
                return;
            }

            // Get chat history endpoint
            if (pathname === '/api/chat-history' && req.method === 'GET') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ 
                    history: this.chatHistory,
                    count: this.chatHistory.length,
                    maxMessages: 6
                }));
                return;
            }

            // Mode management endpoints
            if (pathname === '/api/mode' && req.method === 'GET') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ 
                    mode: this.generationMode,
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
                        if (mode && ['vanilla', 'balanced', 'external'].includes(mode)) {
                            this.generationMode = mode;
                        }
                        if (domains && Array.isArray(domains)) {
                            this.allowedDomains = domains;
                        }
                        this.saveConfig();
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, mode: this.generationMode }));
                    } catch (err) {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: err.message }));
                    }
                });
                return;
            }

            // Version history list
            if (pathname === '/api/versions' && req.method === 'GET') {
                const list = this.versions.map((v, i) => ({
                    index: i,
                    timestamp: v.timestamp,
                    request: v.request.substring(0, 50) + '...',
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
                        await this.revertToVersion(index);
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
                this.handleTestConnection(req, res);
                return;
            }

            // Serve static files
            if (pathname === '/') {
                try {
                    const indexHtml = readFileSync('./index.html').toString();
                    res.writeHead(200, { 'Content-Type': 'text/html' });
                    res.end(indexHtml);
                } catch (err) {
                    res.writeHead(500);
                    res.end('Error loading index.html');
                }
                return;
            } else {
                const filePath = path.join(process.cwd(), pathname);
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
        this.sseClients.add(res);

        req.on('close', () => {
            this.sseClients.delete(res);
        });
    }

    broadcastSSE(data) {
        const message = `data: ${JSON.stringify(data)}\n\n`;
        this.sseClients.forEach(client => {
            client.write(message);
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

    _sendProgress(percent, force = false) {
        const now = Date.now();
        const state = this._progressState;
        
        const minInterval = percent < 30 ? 100 : (percent < 60 ? 200 : (percent < 90 ? 300 : 150));
        const percentChanged = percent !== state.lastPercent;
        
        if (force || percentChanged || (now - state.lastUpdateTime) >= minInterval) {
            state.lastPercent = percent;
            state.lastUpdateTime = now;
            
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

    abortGeneration() {
        const gen = this.currentGeneration;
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
        this.currentGeneration = null;
    }

    cancelGeneration() {
        const gen = this.currentGeneration;
        if (!gen) return;
        
        const backupHtml = gen.backupHtml;
        this.abortGeneration();
        
        writeFileSync('./main.html', backupHtml, 'utf8');
        this.broadcastSSE({ type: 'update-html', html: backupHtml });
    }

    async revertToVersion(index) {
        if (index < 0 || index >= this.versions.length) {
            throw new Error('Invalid version index');
        }
        this.abortGeneration();
        
        const versionHtml = this.versions[index].html;
        writeFileSync('./main.html', versionHtml, 'utf8');
        this.broadcastSSE({ type: 'update-html', html: versionHtml });
    }

    async startGeneration(message, chatRes) {
        let currentHtml;
        try {
            currentHtml = readFileSync('./main.html', 'utf8');
        } catch (err) {
            currentHtml = '<html><body></body></html>';
        }
        
        const estimatedOutputLength = Math.max(currentHtml.length * 1.5, 800);

        const abortController = new AbortController();
        this.currentGeneration = {
            abortController,
            backupHtml: currentHtml,
            chatRes,
            message
        };

        this._resetProgress();
        this._progressState.isActive = true;

        const loadingHtml = this.getLoadingTemplate(0);
        this.broadcastSSE({ type: 'update-html', html: loadingHtml });
        
        this._sendProgress(0, true);

        const originalFetch = globalThis.fetch;
        this._originalFetch = originalFetch;
        globalThis.fetch = (url, options) => {
            options = options || {};
            options.signal = abortController.signal;
            return originalFetch(url, options);
        };

        try {
            const modeConstraints = this._getGenerationModeConstraints();
            const domainRestrictions = this._getDomainRestrictions();
            const refinerPrompt = await this.pageRefiner.GetPrompt({ 
                mode: this.generationMode,
                domains: this.allowedDomains 
            });
            
            // Get chat history context
            const chatHistoryContext = this._getChatHistoryContext();
            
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
                        
                        this._sendProgress(percent);
                    }
                }
            };

            if (this.provider === 'deepseek') {
                chatConfig.deepseek = true;
            } else if (this.provider === 'deepinfra') {
                chatConfig.deepinfra = true;
            }

            const result = await this.AI.Chat(messages, chatConfig);

            if (!generatedBuffer && result) {
                if (result.full_text) {
                    generatedBuffer = result.full_text;
                } else if (result.choices?.[0]?.message?.content) {
                    generatedBuffer = result.choices[0].message.content;
                } else if (typeof result === 'string') {
                    generatedBuffer = result;
                }
            }

            this._sendProgress(100, true);
            this.broadcastSSE({ 
                type: 'progress', 
                percent: 100,
                title: '✓ Complete - YandBox'
            });
            
            await new Promise(resolve => setTimeout(resolve, 150));

            let finalHtml = (generatedBuffer || '').trim();
            
            finalHtml = finalHtml.replace(/^```html\s*\n?/i, '');
            finalHtml = finalHtml.replace(/\n?```\s*$/i, '');
            finalHtml = finalHtml.replace(/^```\s*\n?/i, '');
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

            writeFileSync('./main.html', finalHtml, 'utf8');

            // Add to chat history
            this.addToChatHistory(message, currentHtml, finalHtml);

            this.versions.push({
                timestamp: new Date().toLocaleString(),
                request: message,
                html: finalHtml
            });
            this.saveVersions();

            this.broadcastSSE({ type: 'update-html', html: finalHtml });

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
                else if (this.provider === 'deepseek' && this.AI.DeepSeek) {
                    cost = this.AI.DeepSeek._calculateCost(this.model, usage);
                }
                else if (this.provider === 'deepinfra' && this.AI.DeepInfra) {
                    cost = this.AI.DeepInfra._calculateCost(this.model, usage);
                }
                
                if (tokens > 0 || cost > 0) {
                    this.sessionCost += cost;
                    this.totalCost += cost;
                    this.requests.push({
                        model: result.metadata.model || this.model || this.provider,
                        cost,
                        tokens,
                        time: new Date().toLocaleTimeString()
                    });
                }
            } else if (this.provider === 'local') {
                this.requests.push({
                    model: this.model || 'local-model',
                    cost: 0,
                    tokens: tokenCount,
                    time: new Date().toLocaleTimeString()
                });
            }
            
            this.saveConfig();

        } catch (error) {
            if (error.name === 'AbortError') return;
            
            console.error('Generation error:', error);
            
            if (this.currentGeneration?.backupHtml) {
                writeFileSync('./main.html', this.currentGeneration.backupHtml, 'utf8');
                this.broadcastSSE({ type: 'update-html', html: this.currentGeneration.backupHtml });
            }
            
            if (!chatRes.writableEnded) {
                chatRes.write(`data: ${JSON.stringify({ type: 'token', token: '❌ Error: ' + error.message })}\n\n`);
                chatRes.write('data: {"type":"end"}\n\n');
                chatRes.end();
            }
        } finally {
            globalThis.fetch = this._originalFetch;
            this._originalFetch = null;
            this.currentGeneration = null;
            this._resetProgress();
        }
    }

    async handleChatMessage(req, res) {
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

                if (this.currentGeneration) {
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
                
                this.startGeneration(message, res);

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
        ? '\x1b[36m' + clip(APP.name, 28) + '\x1b[0m \x1b[90m· locked by this process\x1b[0m'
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

// Open (create) an instance directory and work there. First call starts YandBox,
// later calls switch the running process, always holding ONE lock per directory.
async function openInstance(name) {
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
    if (prevDir) releaseLock(prevDir); // free the previous directory for other processes
    return { ok: true };
}

async function actSwitchInstance() {
    if (generationBusy()) return;
    const items = [{ key: 'n', keyLabel: 'n', label: '＋ New instance (type a name)', value: null }];
    const names = listInstances();
    if (APP.name && !names.includes(APP.name)) names.unshift(APP.name);
    names.forEach(name => {
        const owner = name === APP.name ? null : lockOwner(instanceDir(name));
        let label = name;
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
    }
    const res = await openInstance(name);
    if (res.ok) {
        setNotice(res.same ? 'Already working in "' + name + '"' : 'Now working in "' + name + '"');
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

async function runApp(config) {
    APP.config = config;
    ['SIGINT', 'SIGTERM', 'SIGHUP'].forEach(sig => process.on(sig, () => process.exit(0)));

    if (APP.startName) {
        const res = await openInstance(APP.startName);
        if (!res.ok) {
            console.log('\x1b[31m✗ ' + res.error + '\x1b[0m');
            if (!process.stdin.isTTY) process.exit(1);
            setNotice(res.error, false);
            APP.startInMenu = true;
        }
    }

    let screen = (APP.yandbox && !APP.startInMenu) ? 'status' : 'menu';
    while (true) {
        try {
            screen = screen === 'status' ? await statusScreen() : await menuScreen();
        } catch (err) {
            setNotice(err.message, false);
            screen = APP.yandbox ? 'status' : 'menu';
        }
    }
}

async function parseArgs() {
    const args = process.argv.slice(2);
    const config = {};
    migrateLegacyConfig();
    const tokenPath = GLOBAL_CONFIG_PATH;
    let saved = existsSync(tokenPath) ? JSON.parse(readFileSync(tokenPath, 'utf8')) : {};

    // Instance = first positional arg (node YandBox.js myapp -> ./myapp). Commands keep working.
    // No name (or keys/models) -> start in the config menu, where an instance can be opened.
    const instanceName = args.find(a => !a.startsWith('--') && !a.startsWith('sk-') && !RESERVED_NAMES.includes(a)) || null;
    const startInMenu = !instanceName || args.includes('keys') || args.includes('models');
    const targetDir = instanceName ? instanceDir(instanceName) : process.cwd();
    if (instanceName && validateInstanceName(instanceName)) {
        console.log('\x1b[31m✗ ' + validateInstanceName(instanceName) + '\x1b[0m');
        process.exit(1);
    }
    APP.startName = instanceName;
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
        writeFileSync(tokenPath, JSON.stringify(saved, null, 2));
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
        writeFileSync(tokenPath, JSON.stringify({ 
            configs: saved.configs || {}, 
            activeConfig: saved.activeConfig || null,
            totalCost: saved.totalCost || 0,
            generationMode: saved.generationMode || 'balanced',
            allowedDomains: saved.allowedDomains || []
        }, null, 2));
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
                writeFileSync(tokenPath, JSON.stringify(saved, null, 2));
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
                writeFileSync(tokenPath, JSON.stringify(saved, null, 2));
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
            writeFileSync(tokenPath, JSON.stringify(saved, null, 2));
            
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
        writeFileSync(tokenPath, JSON.stringify(saved, null, 2));
        
        console.log('\n\x1b[32m✓ Configuration saved! Starting server...\x1b[0m\n');
        return config;
    }

    return config;
}

// Start the application
if (import.meta.url === `file://${process.argv[1]}`) {
    const config = await parseArgs();
    runApp(config).catch(err => { console.error(err); process.exit(1); });
}

export default YandBox;