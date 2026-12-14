// ._/chat.js – Exports the HTML for chat.html (the floating chat widget)
//
// IMPROVEMENTS:
// - Widget can be dragged anywhere on the entire page (iframe follows it).
// - Only the exact widget area blocks clicks – no oversized overlay.
// - Precision hit area: the circle when minimized, the box when open.
// - Drag threshold prevents accidental open during drag.
// - Widget always stays within viewport edges.
// - Magnetic snap to bottom‑right when released near default.
// - All original chat functionality preserved.
// - FIXED: Iframe no longer resizes during active SSE streaming.

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>Chat</title>
<style>
    * { box-sizing: border-box; margin: 0; padding: 0; }

    html, body {
        width: 100%;
        height: 100%;
        overflow: hidden;
        background: transparent !important;
        font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;
    }

    #chat-container {
        position: relative;
        width: 100%;
        height: 100%;
        user-select: none;
    }

    /* ---------- Minimised state: icon circle fills the 40x40 iframe ---------- */
    #chat-icon {
        position: absolute;
        top: 0;
        left: 0;
        width: 100%;
        height: 100%;
        border-radius: 50%;
        background-color: #007BFF;
        display: flex;
        align-items: center;
        justify-content: center;
        box-shadow: 0 2px 10px rgba(0,0,0,0.1);
        cursor: grab;
    }
    #chat-icon::before {
        content: '';
        width: 0;
        height: 0;
        border-left: 7px solid transparent;
        border-right: 7px solid transparent;
        border-bottom: 10px solid white;
        transform: rotate(90deg);
        pointer-events: none;
    }

    /* ---------- Expanded chat box fills the 300x400 iframe ---------- */
    #chat-box {
        position: absolute;
        top: 0;
        left: 0;
        width: 100%;
        height: 100%;
        background-color: #007BFF;
        color: white;
        border-radius: 15px;
        box-shadow: 0 4px 6px rgba(0,0,0,0.1);
        display: flex;
        flex-direction: column;
        overflow: hidden;
    }

    #chat-box-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        padding: 10px 15px;
        cursor: grab;
    }

    #close-icon {
        width: 20px;
        height: 20px;
        position: relative;
        cursor: pointer;
        opacity: 0.8;
    }
    #close-icon:hover { opacity: 1; }
    #close-icon::before, #close-icon::after {
        content: '';
        position: absolute;
        width: 18px;
        height: 2px;
        background-color: white;
        top: 9px;
        left: 1px;
        pointer-events: none;
    }
    #close-icon::before { transform: rotate(45deg); }
    #close-icon::after  { transform: rotate(-45deg); }

    #chat-content {
        flex: 1;
        overflow-y: auto;
        padding: 0 15px 10px;
        scrollbar-width: thin;
        scrollbar-color: #0056b3 #007BFF;
        cursor: auto;
    }
    #chat-content::-webkit-scrollbar {
        width: 6px;
    }
    #chat-content::-webkit-scrollbar-track {
        background: #007BFF;
    }
    #chat-content::-webkit-scrollbar-thumb {
        background: #0056b3;
        border-radius: 3px;
    }

    #chat-input-area {
        display: flex;
        align-items: center;
        background: white;
        border-radius: 20px;
        margin: 0 10px 10px;
        padding: 5px;
        cursor: auto;
    }
    #chat-input {
        flex: 1;
        border: none;
        background: transparent;
        padding: 10px;
        font-size: 14px;
        color: #333;
        outline: none;
    }
    #chat-input::placeholder { color: #666; }
    #send-button {
        background: #007BFF;
        border: none;
        color: #fff;
        width: 34px;
        height: 34px;
        border-radius: 50%;
        font-size: 14px;
        line-height: 1;
        cursor: pointer;
        padding: 0;
        flex-shrink: 0;
        transition: filter 0.15s, transform 0.15s;
    }
    #send-button:hover { filter: brightness(1.12); }
    #send-button:active { transform: scale(0.92); }
    #send-button:disabled { opacity: 0.5; cursor: default; }

    .chat-message {
        background-color: #0056b3;
        padding: 8px 12px;
        margin: 5px 0;
        border-radius: 20px;
        font-size: 14px;
        word-break: break-word;
    }

    /* ---------- Drafts (pages): 2-row chip strip + settings + manager ---------- */
    #yb-drafts-bar {
        display: flex;
        align-items: flex-start;
        gap: 6px;
        padding: 0 10px 8px 4px;
    }
    #yb-strip {
        position: relative;
        flex: 1;
        min-width: 0;
        display: grid;
        grid-template-rows: repeat(2, 26px);
        grid-auto-flow: column;
        grid-auto-columns: max-content;
        gap: 6px;
        padding: 0 12px;
        overflow-x: auto;
        overflow-y: hidden;
        scrollbar-width: none;
        cursor: grab;
        touch-action: pan-x;
        -webkit-mask-image: linear-gradient(90deg, transparent 0, #000 10px, #000 calc(100% - 12px), transparent 100%);
        mask-image: linear-gradient(90deg, transparent 0, #000 10px, #000 calc(100% - 12px), transparent 100%);
    }
    #yb-strip::-webkit-scrollbar { display: none; }
    #yb-strip.drag { cursor: grabbing; }
    .yb-chip {
        display: block;
        height: 26px;
        line-height: 26px;
        max-width: 96px;
        padding: 0 11px;
        border-radius: 999px;
        background: rgba(255,255,255,0.14);
        color: #fff;
        font-size: 12px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        cursor: pointer;
        outline: none;
        transition: background 0.15s, color 0.15s;
    }
    .yb-chip:hover { background: rgba(255,255,255,0.28); }
    .yb-chip.active { background: #fff; color: #007BFF; font-weight: 600; }
    .yb-chip.edit { background: #fff; color: #1a1a1a; max-width: none; padding: 0 6px 0 10px; cursor: text; }
    .yb-chip input {
        width: 96px;
        height: 26px;
        border: none;
        outline: none;
        background: transparent;
        color: inherit;
        font: inherit;
        user-select: text;
        -webkit-user-select: text;
    }
    #yb-side { display: flex; flex-direction: column; gap: 6px; }
    #yb-side button, .yb-back {
        width: 26px;
        height: 26px;
        border: none;
        border-radius: 50%;
        background: rgba(255,255,255,0.18);
        color: #fff;
        font-size: 14px;
        line-height: 1;
        padding: 0;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        transition: background 0.15s, transform 0.15s;
    }
    #yb-side button:hover, .yb-back:hover { background: rgba(255,255,255,0.34); }
    #yb-side button:active, .yb-back:active { transform: scale(0.92); }
    #yb-add { font-size: 18px !important; }

    #yb-drafts-panel {
        position: absolute;
        top: 42px;
        left: 0;
        right: 0;
        bottom: 0;
        display: none;
        background: #0a5fd0;
        color: #fff;
        z-index: 5;
    }
    #yb-drafts-panel.open { display: flex; }
    .yb-view {
        display: none;
        flex: 1;
        min-height: 0;
        flex-direction: column;
        padding: 6px 12px 12px;
    }
    .yb-view.on { display: flex; }
    .yb-p-head {
        display: flex;
        align-items: center;
        gap: 8px;
        font-size: 13px;
        font-weight: 600;
        margin-bottom: 10px;
    }
    .yb-wide {
        display: flex;
        justify-content: space-between;
        align-items: center;
        width: 100%;
        padding: 11px 14px;
        border: none;
        border-radius: 12px;
        background: rgba(255,255,255,0.14);
        color: #fff;
        font-size: 13px;
        text-align: left;
        cursor: pointer;
        transition: background 0.15s;
    }
    .yb-wide:hover { background: rgba(255,255,255,0.26); }
    #yb-search {
        flex: 1;
        min-width: 0;
        height: 26px;
        border: none;
        border-radius: 999px;
        padding: 0 12px;
        font-size: 12px;
        background: rgba(255,255,255,0.18);
        color: #fff;
        outline: none;
        user-select: text;
        -webkit-user-select: text;
    }
    #yb-search::placeholder { color: rgba(255,255,255,0.65); }
    #yb-drafts-list {
        flex: 1;
        overflow-y: auto;
        margin-bottom: 8px;
        scrollbar-width: thin;
        scrollbar-color: rgba(255,255,255,0.35) transparent;
    }
    .yb-row {
        display: flex;
        align-items: center;
        gap: 4px;
        height: 32px;
        padding: 0 6px 0 12px;
        border-radius: 10px;
        background: rgba(255,255,255,0.08);
        margin-bottom: 4px;
        font-size: 13px;
    }
    .yb-row.active { background: rgba(255,255,255,0.22); font-weight: 600; }
    .yb-row-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
    .yb-row.active .yb-row-name { cursor: default; }
    .yb-row input {
        flex: 1;
        min-width: 0;
        height: 24px;
        border: none;
        border-radius: 6px;
        padding: 0 8px;
        font-size: 13px;
        color: #222;
        outline: none;
        user-select: text;
        -webkit-user-select: text;
    }
    .yb-rb {
        height: 24px;
        min-width: 24px;
        border: none;
        border-radius: 999px;
        background: transparent;
        color: #fff;
        font-size: 12px;
        line-height: 1;
        opacity: 0.75;
        cursor: pointer;
        transition: background 0.15s, opacity 0.15s;
    }
    .yb-rb:hover { background: rgba(255,255,255,0.25); opacity: 1; }
    .yb-rb.warn { background: #e5484d; opacity: 1; padding: 0 9px; font-size: 11px; }
    .yb-rb:disabled { opacity: 0.2; cursor: default; background: transparent; }
    .yb-empty { text-align: center; font-size: 12px; opacity: 0.7; padding: 16px 0; }
    #yb-drafts-create { display: flex; gap: 6px; }
    #yb-new-draft-name {
        flex: 1;
        min-width: 0;
        height: 30px;
        border: none;
        border-radius: 999px;
        padding: 0 12px;
        font-size: 13px;
        color: #333;
        outline: none;
        user-select: text;
        -webkit-user-select: text;
    }
    #yb-create-draft {
        width: 30px;
        height: 30px;
        border: none;
        border-radius: 50%;
        background: #fff;
        color: #007BFF;
        font-size: 18px;
        line-height: 1;
        padding: 0;
        cursor: pointer;
        flex-shrink: 0;
        transition: transform 0.15s;
    }
    #yb-create-draft:active { transform: scale(0.92); }
    #yb-drafts-msg {
        position: absolute;
        left: 12px;
        right: 12px;
        bottom: 60px;
        background: rgba(0,0,0,0.72);
        color: #fff;
        font-size: 12px;
        padding: 7px 12px;
        border-radius: 999px;
        text-align: center;
        opacity: 0;
        transform: translateY(6px);
        transition: opacity 0.2s, transform 0.2s;
        pointer-events: none;
        z-index: 9;
    }
    #yb-drafts-msg.show { opacity: 1; transform: none; }
</style>
</head>
<body>

<div id="chat-container">
    <div id="chat-icon"></div>
    <div id="chat-box">
        <div id="chat-box-header">
            <span style="font-weight:bold;">Chat</span>
            <div id="close-icon"></div>
        </div>
        <div id="yb-drafts-bar">
            <div id="yb-strip"></div>
            <div id="yb-side">
                <button id="yb-add" type="button" title="New draft">+</button>
                <button id="yb-cfg" type="button" title="Settings">⚙</button>
            </div>
        </div>
        <div id="yb-drafts-panel">
            <div class="yb-view on" id="yb-cfg-view">
                <div class="yb-p-head">
                    <button class="yb-back" id="yb-cfg-back" type="button" title="Back">‹</button>
                    <span>Settings</span>
                </div>
                <button class="yb-wide" id="yb-open-all" type="button"><span>All drafts</span><span id="yb-count"></span></button>
            </div>
            <div class="yb-view" id="yb-all-view">
                <div class="yb-p-head">
                    <button class="yb-back" id="yb-all-back" type="button" title="Back">‹</button>
                    <input id="yb-search" type="text" placeholder="Search drafts" autocomplete="off">
                </div>
                <div id="yb-drafts-list"></div>
                <div id="yb-drafts-create">
                    <input id="yb-new-draft-name" type="text" placeholder="new draft" autocomplete="off">
                    <button id="yb-create-draft" type="button">+</button>
                </div>
            </div>
        </div>
        <div id="yb-drafts-msg"></div>
        <div id="chat-content"></div>
        <div id="chat-input-area">
            <input type="text" id="chat-input" placeholder="Type your message…" autocomplete="off">
            <button id="send-button">➤</button>
        </div>
    </div>
</div>

<script>
(function() {
    // ---------- DOM references ----------
    const chatIcon = document.getElementById('chat-icon');
    const chatBox = document.getElementById('chat-box');
    const closeIcon = document.getElementById('close-icon');
    const chatContent = document.getElementById('chat-content');
    const chatInput = document.getElementById('chat-input');
    const sendButton = document.getElementById('send-button');

    // ---------- Drafts (pages): chip strip + settings + manager ----------
    const draftsStrip = document.getElementById('yb-strip');
    const draftsAdd = document.getElementById('yb-add');
    const draftsCfg = document.getElementById('yb-cfg');
    const draftsPanel = document.getElementById('yb-drafts-panel');
    const draftsList = document.getElementById('yb-drafts-list');
    const draftsSearch = document.getElementById('yb-search');
    const draftsCount = document.getElementById('yb-count');
    const newDraftInput = document.getElementById('yb-new-draft-name');
    const createDraftBtn = document.getElementById('yb-create-draft');
    const draftsMsg = document.getElementById('yb-drafts-msg');
    let currentDraft = '';
    let ybDrafts = [];
    let ybCreating = false;
    let ybMsgTimer = null;

    function ybApi(url, body) {
        const opts = body
            ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
            : { method: 'GET' };
        return fetch(url, opts).then(function(r){
            return r.json().catch(function(){ return {}; }).then(function(d){ d.__ok = r.ok; return d; });
        });
    }

    function ybMsg(text) {
        if (!draftsMsg) return;
        draftsMsg.textContent = text;
        draftsMsg.classList.add('show');
        clearTimeout(ybMsgTimer);
        ybMsgTimer = setTimeout(function(){ draftsMsg.classList.remove('show'); }, 2600);
    }

    function ybClean(v) {
        return String(v || '').trim().split(' ').join('-');
    }

    function ybOn(id, ev, fn) {
        var el = document.getElementById(id);
        if (el) el.addEventListener(ev, fn);
    }

    function ybView(which) {
        var cfg = document.getElementById('yb-cfg-view');
        var all = document.getElementById('yb-all-view');
        if (cfg) cfg.classList.toggle('on', which === 'cfg');
        if (all) all.classList.toggle('on', which === 'all');
    }

    function ybCenterActive() {
        if (!draftsStrip) return;
        var a = draftsStrip.querySelector('.yb-chip.active');
        if (!a) return;
        draftsStrip.scrollLeft = a.offsetLeft - (draftsStrip.clientWidth / 2) + (a.offsetWidth / 2);
    }

    function ybChip(dr) {
        var c = document.createElement('div');
        c.className = 'yb-chip' + (dr.active ? ' active' : '');
        c.tabIndex = 0;
        c.textContent = dr.name;
        c.title = dr.active ? dr.name + ' (click to rename)' : dr.name;
        c.addEventListener('click', function(){
            if (dr.active) ybEditChip(c, dr.name);
            else ybSwitchDraft(dr.name);
        });
        c.addEventListener('keydown', function(e){
            if (e.target === c && (e.key === 'Enter' || e.key === ' ')) {
                e.preventDefault();
                if (dr.active) ybEditChip(c, dr.name);
                else ybSwitchDraft(dr.name);
            }
        });
        return c;
    }

    function ybRenderStrip() {
        if (!draftsStrip) return;
        draftsStrip.innerHTML = '';
        ybDrafts.forEach(function(dr){ draftsStrip.appendChild(ybChip(dr)); });
        ybCenterActive();
    }

    function ybEditChip(chip, name) {
        if (chip.classList.contains('edit')) return;
        chip.classList.add('edit');
        chip.textContent = '';
        var inp = document.createElement('input');
        inp.type = 'text';
        inp.value = name;
        inp.maxLength = 64;
        inp.spellcheck = false;
        inp.setAttribute('autocomplete', 'off');
        chip.appendChild(inp);
        var done = false;
        function finish(save) {
            if (done) return;
            done = true;
            var v = ybClean(inp.value);
            if (save && v && v !== name) ybRenameDraft(name, v);
            else ybRenderStrip();
        }
        inp.addEventListener('keydown', function(e){
            if (e.key === 'Enter') { e.preventDefault(); finish(true); }
            else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
            e.stopPropagation();
        });
        inp.addEventListener('blur', function(){ finish(true); });
        inp.focus();
        inp.select();
    }

    function ybStartCreate() {
        if (ybCreating || !draftsStrip) return;
        ybCreating = true;
        var used = {};
        ybDrafts.forEach(function(d){ used[d.name] = 1; });
        var n = 1;
        while (used['draft-' + n]) n++;
        var chip = document.createElement('div');
        chip.className = 'yb-chip edit';
        var inp = document.createElement('input');
        inp.type = 'text';
        inp.value = 'draft-' + n;
        inp.maxLength = 64;
        inp.spellcheck = false;
        inp.setAttribute('autocomplete', 'off');
        chip.appendChild(inp);
        draftsStrip.insertBefore(chip, draftsStrip.firstChild);
        draftsStrip.scrollLeft = 0;
        var done = false;
        function finish(save) {
            if (done) return;
            done = true;
            var v = ybClean(inp.value);
            if (save && v) {
                ybCreateDraft(v);
            } else {
                ybCreating = false;
                ybRenderStrip();
            }
        }
        inp.addEventListener('keydown', function(e){
            if (e.key === 'Enter') { e.preventDefault(); finish(true); }
            else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
            e.stopPropagation();
        });
        inp.addEventListener('blur', function(){ finish(false); });
        inp.focus();
        inp.select();
    }

    function ybRow(dr) {
        var row = document.createElement('div');
        row.className = 'yb-row' + (dr.active ? ' active' : '');
        var name = document.createElement('span');
        name.className = 'yb-row-name';
        name.textContent = dr.name;
        name.title = dr.name;
        if (!dr.active) {
            name.addEventListener('click', function(){ ybSwitchDraft(dr.name); });
        }
        row.appendChild(name);

        var ren = document.createElement('button');
        ren.type = 'button';
        ren.className = 'yb-rb';
        ren.textContent = '✎';
        ren.title = 'Rename';
        ren.addEventListener('click', function(e){
            e.stopPropagation();
            var inp = document.createElement('input');
            inp.type = 'text';
            inp.value = dr.name;
            inp.maxLength = 64;
            inp.spellcheck = false;
            row.replaceChild(inp, name);
            var done = false;
            function finish(save) {
                if (done) return;
                done = true;
                var v = ybClean(inp.value);
                if (save && v && v !== dr.name) ybRenameDraft(dr.name, v);
                else ybRenderAll();
            }
            inp.addEventListener('keydown', function(ev){
                if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
                else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
                ev.stopPropagation();
            });
            inp.addEventListener('blur', function(){ finish(true); });
            inp.focus();
            inp.select();
        });
        row.appendChild(ren);

        var del = document.createElement('button');
        del.type = 'button';
        del.className = 'yb-rb';
        del.textContent = '✕';
        del.title = dr.active ? 'Switch to another draft to delete this one' : 'Delete';
        del.disabled = !!dr.active;
        var armed = false;
        var armTimer = null;
        del.addEventListener('click', function(e){
            e.stopPropagation();
            if (!armed) {
                armed = true;
                del.textContent = 'Delete?';
                del.classList.add('warn');
                armTimer = setTimeout(function(){
                    armed = false;
                    del.textContent = '✕';
                    del.classList.remove('warn');
                }, 3000);
            } else {
                clearTimeout(armTimer);
                ybDeleteDraft(dr.name);
            }
        });
        row.appendChild(del);
        return row;
    }

    function ybRenderAll() {
        if (!draftsList) return;
        var q = (draftsSearch && draftsSearch.value || '').trim().toLowerCase();
        draftsList.innerHTML = '';
        var shown = 0;
        ybDrafts.forEach(function(dr){
            if (q && dr.name.toLowerCase().indexOf(q) === -1) return;
            shown++;
            draftsList.appendChild(ybRow(dr));
        });
        if (!shown) {
            var empty = document.createElement('div');
            empty.className = 'yb-empty';
            empty.textContent = q ? 'No match' : 'No drafts yet';
            draftsList.appendChild(empty);
        }
    }

    function ybRenderDrafts(data) {
        currentDraft = data.active || '';
        ybDrafts = data.drafts || [];
        if (draftsCount) draftsCount.textContent = ybDrafts.length ? String(ybDrafts.length) : '';
        if (!ybCreating) ybRenderStrip();
        ybRenderAll();
    }

    function ybLoadDrafts() {
        return ybApi('/api/drafts').then(function(d){ if (d.__ok) ybRenderDrafts(d); });
    }

    function ybSwitchDraft(name) {
        if (!name || name === currentDraft) return;
        ybMsg('Switching to ' + name + '...');
        ybApi('/api/drafts/switch', { name: name }).then(function(d){
            if (d.__ok && d.success) {
                localStorage.removeItem('chatHistory');
                chatContent.innerHTML = '';
                ybLoadDrafts();
                ybMsg('Switched to ' + name);
                ybHideDrafts();
            } else {
                ybMsg((d && d.error) || 'Could not switch draft');
            }
        });
    }

    // Renaming the ACTIVE draft: the server refuses it, so move to another draft, rename, and come back.
    function ybRenameDraft(from, to) {
        to = ybClean(to);
        if (!to || to === from) { ybRenderStrip(); ybRenderAll(); return Promise.resolve(); }
        if (from !== currentDraft) {
            return ybApi('/api/drafts/rename', { from: from, to: to }).then(function(d){
                ybMsg(d.__ok && d.success ? 'Renamed to ' + to : ((d && d.error) || 'Rename failed'));
                return ybLoadDrafts();
            });
        }
        var other = null;
        ybDrafts.forEach(function(x){ if (!other && !x.active) other = x.name; });
        if (!other) {
            ybMsg('Create another draft first to rename this one');
            ybRenderStrip();
            ybRenderAll();
            return Promise.resolve();
        }
        return ybApi('/api/drafts/switch', { name: other }).then(function(d){
            if (!(d.__ok && d.success)) {
                ybMsg((d && d.error) || 'Could not rename right now');
                return;
            }
            return ybApi('/api/drafts/rename', { from: from, to: to }).then(function(r){
                var ok = r.__ok && r.success;
                ybMsg(ok ? 'Renamed to ' + to : ((r && r.error) || 'Rename failed'));
                return ybApi('/api/drafts/switch', { name: ok ? to : from });
            });
        }).then(function(){ return ybLoadDrafts(); });
    }

    function ybDeleteDraft(name) {
        return ybApi('/api/drafts/delete', { name: name }).then(function(d){
            ybMsg(d.__ok && d.success ? 'Deleted ' + name : ((d && d.error) || 'Delete failed'));
            return ybLoadDrafts();
        });
    }

    function ybCreateDraft(name) {
        name = ybClean(name);
        if (!name) { ybMsg('Type a draft name'); return; }
        ybMsg('Creating ' + name + '...');
        ybApi('/api/drafts/create', { name: name }).then(function(d){
            ybCreating = false;
            if (d.__ok && d.success) {
                if (newDraftInput) newDraftInput.value = '';
                localStorage.removeItem('chatHistory');
                chatContent.innerHTML = '';
                ybLoadDrafts();
                ybMsg('Created ' + name);
                ybHideDrafts();
            } else {
                ybMsg((d && d.error) || 'Create failed');
                ybLoadDrafts();
            }
        });
    }

    function ybShowDrafts(view) {
        if (!draftsPanel) return;
        draftsPanel.classList.add('open');
        ybView(view || 'cfg');
        ybLoadDrafts();
    }
    function ybHideDrafts() {
        if (draftsPanel) draftsPanel.classList.remove('open');
    }

    // Buttons
    if (draftsAdd) draftsAdd.addEventListener('click', ybStartCreate);
    if (draftsCfg) draftsCfg.addEventListener('click', function(){
        if (draftsPanel && draftsPanel.classList.contains('open')) ybHideDrafts();
        else ybShowDrafts('cfg');
    });
    ybOn('yb-cfg-back', 'click', ybHideDrafts);
    ybOn('yb-open-all', 'click', function(){ ybView('all'); ybRenderAll(); });
    ybOn('yb-all-back', 'click', function(){ ybView('cfg'); });
    if (draftsSearch) draftsSearch.addEventListener('input', ybRenderAll);
    if (createDraftBtn) createDraftBtn.addEventListener('click', function(){
        ybCreateDraft(newDraftInput ? newDraftInput.value : '');
    });
    if (newDraftInput) newDraftInput.addEventListener('keypress', function(e){
        if (e.key === 'Enter') { e.preventDefault(); ybCreateDraft(newDraftInput.value); }
    });
    document.addEventListener('keydown', function(e){
        if (e.key === 'Escape' && draftsPanel && draftsPanel.classList.contains('open')) ybHideDrafts();
    });

    // Strip: mouse drag-to-scroll + wheel scrolls sideways (touch scrolls natively)
    if (draftsStrip) {
        var stripDown = false, stripMoved = false, stripX = 0, stripLeft = 0;
        draftsStrip.addEventListener('mousedown', function(e){
            if (e.button !== 0 || e.target.closest('input')) return;
            stripDown = true;
            stripMoved = false;
            stripX = e.clientX;
            stripLeft = draftsStrip.scrollLeft;
        });
        window.addEventListener('mousemove', function(e){
            if (!stripDown) return;
            var dx = e.clientX - stripX;
            if (Math.abs(dx) > 4) {
                stripMoved = true;
                draftsStrip.classList.add('drag');
            }
            if (stripMoved) draftsStrip.scrollLeft = stripLeft - dx;
        });
        function stripEnd() {
            if (!stripDown) return;
            stripDown = false;
            draftsStrip.classList.remove('drag');
            setTimeout(function(){ stripMoved = false; }, 0);
        }
        window.addEventListener('mouseup', stripEnd);
        document.addEventListener('mouseleave', stripEnd);
        draftsStrip.addEventListener('click', function(e){
            if (stripMoved) { e.stopPropagation(); e.preventDefault(); }
        }, true);
        draftsStrip.addEventListener('wheel', function(e){
            if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                draftsStrip.scrollLeft += e.deltaY;
                e.preventDefault();
            }
        }, { passive: false });
    }

    // Initialise the draft name / list
    ybLoadDrafts();

    // ---------- Constants ----------
    const ICON_SIZE = 40;
    const BOX_WIDTH = 300;
    const BOX_HEIGHT = 400;
    const PADDING = 20;
    const DRAG_THRESHOLD = 3;
    const SNAP_DISTANCE = 60;

    // Default position (bottom-right with padding)
    const defaultX = window.parent.innerWidth - ICON_SIZE - PADDING;
    const defaultY = window.parent.innerHeight - ICON_SIZE - PADDING;

    // ---------- State ----------
    let isOpen = false;
    let dragging = false;
    let dragStartAbsX, dragStartAbsY;
    let initialAbsLeft, initialAbsTop;
    let hasMoved = false;

    // Current absolute position and size of the widget (and the iframe)
    let currentAbsLeft = defaultX;
    let currentAbsTop  = defaultY;
    let currentWidth = ICON_SIZE;
    let currentHeight = ICON_SIZE;

    // ---------- Communicate with parent ----------
    function sendPosition() {
        window.parent.postMessage({
            type: 'position',
            left: currentAbsLeft,
            top: currentAbsTop,
            width: currentWidth,
            height: currentHeight
        }, '*');
    }

    // ---------- Clamp position so the widget stays inside the parent viewport ----------
    function clampPosition(left, top, width, height) {
        const maxLeft = window.parent.innerWidth - width;
        const maxTop  = window.parent.innerHeight - height;
        left = Math.max(0, Math.min(left, maxLeft));
        top  = Math.max(0, Math.min(top, maxTop));
        return { left, top };
    }

    // ---------- Magnetic snap ----------
    function snapToDefault() {
        currentAbsLeft = defaultX;
        currentAbsTop  = defaultY;
    }

    function isNearDefault(left, top) {
        return Math.abs(left - defaultX) < SNAP_DISTANCE &&
               Math.abs(top - defaultY)  < SNAP_DISTANCE;
    }

    // ---------- Open / Close ----------
    function openChat() {
        if (isOpen) return;

        // The icon's bottom-right becomes the box's bottom-right
        let newLeft = currentAbsLeft - (BOX_WIDTH - ICON_SIZE);
        let newTop  = currentAbsTop  - (BOX_HEIGHT - ICON_SIZE);

        const clamped = clampPosition(newLeft, newTop, BOX_WIDTH, BOX_HEIGHT);
        newLeft = clamped.left;
        newTop  = clamped.top;

        currentAbsLeft = newLeft;
        currentAbsTop  = newTop;
        currentWidth   = BOX_WIDTH;
        currentHeight  = BOX_HEIGHT;
        isOpen = true;

        // Show box, hide icon
        chatIcon.style.display = 'none';
        chatBox.style.display = 'flex';

        sendPosition();
        chatInput.focus();
    }

    function closeChat() {
        if (!isOpen) return;

        // The box's bottom-right becomes the icon's bottom-right
        let newLeft = currentAbsLeft + (BOX_WIDTH - ICON_SIZE);
        let newTop  = currentAbsTop  + (BOX_HEIGHT - ICON_SIZE);

        const clamped = clampPosition(newLeft, newTop, ICON_SIZE, ICON_SIZE);
        newLeft = clamped.left;
        newTop  = clamped.top;

        // Magnetic snap to default position
        if (isNearDefault(newLeft, newTop)) {
            newLeft = defaultX;
            newTop  = defaultY;
        }

        currentAbsLeft = newLeft;
        currentAbsTop  = newTop;
        currentWidth   = ICON_SIZE;
        currentHeight  = ICON_SIZE;
        isOpen = false;

        chatIcon.style.display = 'flex';
        chatBox.style.display = 'none';

        sendPosition();
    }

    // ---------- Drag handling ----------
    function getAbsolutePosition(clientX, clientY) {
        // clientX/clientY are relative to the iframe's viewport.
        // The iframe's top-left in the parent = (currentAbsLeft, currentAbsTop).
        return {
            x: currentAbsLeft + clientX,
            y: currentAbsTop  + clientY
        };
    }

    function onDragStart(e) {
        if (e.target.closest('input, button, #close-icon')) return;
        e.preventDefault();

        const point = e.touches ? e.touches[0] : e;
        const abs = getAbsolutePosition(point.clientX, point.clientY);
        dragStartAbsX = abs.x;
        dragStartAbsY = abs.y;
        initialAbsLeft = currentAbsLeft;
        initialAbsTop  = currentAbsTop;
        dragging = true;
        hasMoved = false;

        window.addEventListener('mousemove', onDragMove);
        window.addEventListener('mouseup', onDragEnd);
        window.addEventListener('touchmove', onDragMove, { passive: false });
        window.addEventListener('touchend', onDragEnd);
    }

    function onDragMove(e) {
        if (!dragging) return;
        e.preventDefault();

        const point = e.touches ? e.touches[0] : e;
        const abs = getAbsolutePosition(point.clientX, point.clientY);
        const dx = abs.x - dragStartAbsX;
        const dy = abs.y - dragStartAbsY;

        if (Math.abs(dx) > DRAG_THRESHOLD || Math.abs(dy) > DRAG_THRESHOLD) {
            hasMoved = true;
        }

        let newLeft = initialAbsLeft + dx;
        let newTop  = initialAbsTop  + dy;

        const clamped = clampPosition(newLeft, newTop, currentWidth, currentHeight);
        currentAbsLeft = clamped.left;
        currentAbsTop  = clamped.top;

        sendPosition(); // update iframe position during drag
    }

    function onDragEnd() {
        if (!dragging) return;
        dragging = false;

        window.removeEventListener('mousemove', onDragMove);
        window.removeEventListener('mouseup', onDragEnd);
        window.removeEventListener('touchmove', onDragMove);
        window.removeEventListener('touchend', onDragEnd);

        // If no movement, treat as click → toggle open/close
        if (!hasMoved) {
            isOpen ? closeChat() : openChat();
            return;
        }

        // After drag, magnetic snap when minimized
        if (!isOpen && isNearDefault(currentAbsLeft, currentAbsTop)) {
            snapToDefault();
            sendPosition();
        }
    }

    chatIcon.addEventListener('mousedown', onDragStart);
    chatIcon.addEventListener('touchstart', onDragStart, { passive: false });
    // Also allow dragging the chat box header when open
    document.getElementById('chat-box-header').addEventListener('mousedown', onDragStart);
    document.getElementById('chat-box-header').addEventListener('touchstart', onDragStart, { passive: false });

    // ---------- Close button ----------
    closeIcon.addEventListener('click', (e) => {
        e.stopPropagation();
        closeChat();
    });

    // ---------- Message handling (UNCHANGED from original working version) ----------
    let responseBeingProcessed = false;
    let aiMessageContainer = null;

    function saveChatState() {
        localStorage.setItem('chatHistory', chatContent.innerHTML);
    }

    function loadChatState() {
        const saved = localStorage.getItem('chatHistory');
        if (saved) chatContent.innerHTML = saved;
    }

    async function sendMessage() {
        const message = chatInput.value.trim();
        if (!message || responseBeingProcessed) return;

        chatInput.disabled = true;
        sendButton.disabled = true;
        responseBeingProcessed = true;

        const userMsgDiv = document.createElement('div');
        userMsgDiv.classList.add('chat-message');
        userMsgDiv.textContent = 'You: ' + message;
        chatContent.appendChild(userMsgDiv);
        chatInput.value = '';

        aiMessageContainer = null;

        try {
            const response = await fetch('/chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ message })
            });

            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;

                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\\n');
                buffer = lines.pop();

                for (const line of lines) {
                    if (line.startsWith('data: ')) {
                        const data = line.slice(6);
                        if (data === '{"type":"end"}') {
                            chatInput.disabled = false;
                            sendButton.disabled = false;
                            responseBeingProcessed = false;
                            chatInput.focus();
                            saveChatState();
                            return;
                        }

                        try {
                            const parsed = JSON.parse(data);
                            if (parsed.type === 'token') {
                                if (!aiMessageContainer) {
                                    aiMessageContainer = document.createElement('div');
                                    aiMessageContainer.classList.add('chat-message');
                                    aiMessageContainer.textContent = 'AI: ';
                                    chatContent.appendChild(aiMessageContainer);
                                }
                                aiMessageContainer.textContent += parsed.token;
                                chatContent.scrollTop = chatContent.scrollHeight;
                            }
                        } catch (e) {
                            console.error('SSE parse error:', e);
                        }
                    }
                }
            }
        } catch (error) {
            console.error('Send error:', error);
        } finally {
            chatInput.disabled = false;
            sendButton.disabled = false;
            responseBeingProcessed = false;
        }
    }

    sendButton.addEventListener('click', sendMessage);
    chatInput.addEventListener('keypress', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            sendMessage();
        }
    });

    loadChatState();

    // Initial position broadcast
    sendPosition();

    // When parent window resizes, we may need to re-clamp.
    window.addEventListener('resize', () => {
        const clamped = clampPosition(currentAbsLeft, currentAbsTop, currentWidth, currentHeight);
        if (clamped.left !== currentAbsLeft || clamped.top !== currentAbsTop) {
            currentAbsLeft = clamped.left;
            currentAbsTop  = clamped.top;
            sendPosition();
        }
    });

})();
<\/script>
</body>
</html>`;

export default html;

// ----- CLI functionality (unchanged) -----
if (import.meta.url === `file://${process.argv[1]}`) {
    import('fs').then(({ writeFileSync, readFileSync, existsSync }) => {
        import('path').then(({ resolve, basename }) => {
            const args = process.argv.slice(2);
            const cmd = args[0];

            const escapeForTemplate = (str) =>
                str.replace(/`/g, '\\`').replace(/\${/g, '\\${');

            if (cmd === '--gen') {
                const outDir = args[1] || '.';
                const outPath = resolve(outDir, 'chat.html');
                writeFileSync(outPath, html, 'utf8');
                console.log(`Generated chat.html at ${outPath}`);
            } else if (cmd === '--update') {
                const inFile = args[1] || 'chat.html';
                if (!existsSync(inFile)) {
                    console.error(`File ${inFile} not found.`);
                    process.exit(1);
                }
                const newHtml = readFileSync(inFile, 'utf8');
                const selfPath = import.meta.url.replace(/^file:\/\//, '');
                const selfContent = readFileSync(selfPath, 'utf8');
                const updatedContent = selfContent.replace(
                    /(const html = )`([\s\S]*?)`;/,
                    (_, prefix, oldContent) => `${prefix}\`${escapeForTemplate(newHtml)}\`;`
                );
                writeFileSync(selfPath, updatedContent, 'utf8');
                console.log(`Updated ${selfPath} with content from ${inFile}`);
            } else {
                console.log(`Usage:
  node ${basename(import.meta.url)} --gen [outputDir]   Generate chat.html in outputDir (default .)
  node ${basename(import.meta.url)} --update [inputFile] Update this JS file with content from inputFile (default chat.html)`);
            }
        });
    });
}