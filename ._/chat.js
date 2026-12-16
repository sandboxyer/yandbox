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
        font-family: -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
        -webkit-font-smoothing: antialiased;
        text-rendering: optimizeLegibility;
    }

    #chat-container {
        position: relative;
        width: 100%;
        height: 100%;
        user-select: none;
    }

    /* ---------- Closed state: round message button ---------- */
    #chat-icon {
        position: absolute;
        top: 0;
        left: 0;
        width: 100%;
        height: 100%;
        border-radius: 50%;
        background: linear-gradient(135deg, #5b7cff 0%, #2f4fe0 100%);
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: grab;
        box-shadow: inset 0 1px 0 rgba(255,255,255,.4), inset 0 -3px 8px rgba(0,0,0,.15), 0 4px 12px rgba(47,79,224,.45);
        transition: transform .15s ease, filter .15s ease;
    }
    #chat-icon:hover { transform: translateY(-1px); filter: brightness(1.06); }
    #chat-icon:active { transform: scale(.96); }
    #chat-icon svg {
        width: 22px;
        height: 22px;
        display: block;
        fill: none;
        stroke: #ffffff;
        stroke-width: 2;
        stroke-linecap: round;
        stroke-linejoin: round;
        pointer-events: none;
    }

    /* ---------- Expanded panel: soft light surface ---------- */
    #chat-box {
        position: absolute;
        top: 0;
        left: 0;
        width: 100%;
        height: 100%;
        background: #ffffff;
        color: #1e293b;
        border-radius: 18px;
        border: 1px solid #dbe3f0;
        box-shadow: 0 18px 48px rgba(15,23,42,.22), 0 2px 8px rgba(15,23,42,.08);
        display: none;
        flex-direction: column;
        overflow: hidden;
    }

    #chat-box-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        height: 52px;
        padding: 0 12px 0 16px;
        background: linear-gradient(135deg, #5b7cff 0%, #2f4fe0 100%);
        color: #ffffff;
        cursor: grab;
        flex-shrink: 0;
    }
    #chat-title-wrap {
        display: flex;
        flex-direction: row;
        align-items: center;
        gap: 10px;
        min-width: 0;
        line-height: 1.2;
    }
    /* Empty company logo slot (profile photo of the company, not editable for now) */
    #yb-logo {
        width: 30px;
        height: 30px;
        border-radius: 50%;
        flex-shrink: 0;
        background: rgba(255,255,255,.16);
        border: 1.5px dashed rgba(255,255,255,.5);
        pointer-events: none;
    }
    #chat-title {
        font-size: 14px;
        font-weight: 700;
        letter-spacing: .2px;
    }
    #chat-subtitle {
        font-size: 10.5px;
        font-weight: 500;
        opacity: .82;
        letter-spacing: .2px;
    }

    /* ---------- Project row: label + soft pills (single row) ---------- */
    #yb-project-bar {
        display: flex;
        align-items: center;
        gap: 8px;
        height: 44px;
        padding: 0 12px 0 14px;
        background: #ffffff;
        border-bottom: 1px solid #eef2f9;
        flex-shrink: 0;
    }
    /* Small uppercase label shared by both selector bars (PROJECTS / PAGES) */
    .yb-bar-label {
        flex-shrink: 0;
        width: 52px;
        font-size: 9px;
        font-weight: 700;
        color: #94a3b8;
        text-transform: uppercase;
        letter-spacing: .5px;
        line-height: 1;
        user-select: none;
        -webkit-user-select: none;
        pointer-events: none;
    }
    #yb-projects {
        flex: 1;
        min-width: 0;
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 0 12px;
        overflow-x: auto;
        overflow-y: hidden;
        scrollbar-width: none;
        scroll-behavior: smooth;
        -webkit-mask-image: linear-gradient(90deg, transparent 0, #000 10px, #000 calc(100% - 12px), transparent 100%);
        mask-image: linear-gradient(90deg, transparent 0, #000 10px, #000 calc(100% - 12px), transparent 100%);
    }
    #yb-projects::-webkit-scrollbar { display: none; }
    .yb-proj {
        flex-shrink: 0;
        height: 28px;
        max-width: 160px;
        padding: 0 14px;
        border: none;
        border-radius: 999px;
        background: transparent;
        color: #64748b;
        font-family: inherit;
        font-size: 12.5px;
        font-weight: 500;
        letter-spacing: .1px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        cursor: pointer;
        outline: none;
        transition: background .2s ease, color .2s ease, box-shadow .2s ease, transform .15s ease;
    }
    .yb-proj:hover { background: #f1f5fb; color: #1e293b; }
    .yb-proj:active { transform: scale(.96); }
    .yb-proj.active {
        background: #eaf0ff;
        color: #2f4fe0;
        font-weight: 600;
        box-shadow: inset 0 0 0 1px #d3deff;
    }
    .yb-proj-empty { flex-shrink: 0; font-size: 12px; color: #94a3b8; padding: 0 4px; white-space: nowrap; }
    #yb-new-project-name {
        flex-shrink: 0;
        width: 130px;
        height: 28px;
        border: none;
        border-radius: 999px;
        padding: 0 12px;
        font-family: inherit;
        font-size: 12.5px;
        color: #1e293b;
        background: #f6f8fc;
        outline: none;
        box-shadow: inset 0 0 0 1.5px #5b7cff;
        user-select: text;
        -webkit-user-select: text;
    }
    #yb-new-project-name::placeholder { color: #94a3b8; }
    /* Same 26px neutral button as the pages "+" / "⚙" so both rows match */
    #yb-proj-add {
        width: 26px;
        height: 26px;
        border: none;
        border-radius: 50%;
        background: #e6ecf7;
        color: #475569;
        font-size: 16px;
        line-height: 1;
        padding: 0;
        flex-shrink: 0;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        transition: background .15s, color .15s, transform .15s;
    }
    #yb-proj-add:hover { background: #dbe4f4; color: #1e293b; }
    #yb-proj-add:active { transform: scale(.92); }

    #close-icon {
        position: relative;
        width: 26px;
        height: 26px;
        border-radius: 50%;
        flex-shrink: 0;
        cursor: pointer;
        background: rgba(255,255,255,.16);
        border: 1px solid rgba(255,255,255,.34);
        transition: background .15s;
    }
    #close-icon:hover { background: rgba(255,255,255,.3); }
    #close-icon::before, #close-icon::after {
        content: '';
        position: absolute;
        width: 12px;
        height: 2px;
        border-radius: 2px;
        background: #ffffff;
        top: 50%;
        left: 50%;
        pointer-events: none;
    }
    #close-icon::before { transform: translate(-50%,-50%) rotate(45deg); }
    #close-icon::after  { transform: translate(-50%,-50%) rotate(-45deg); }

    #chat-content {
        flex: 1;
        overflow-y: auto;
        padding: 14px;
        background: #ffffff;
        cursor: auto;
        scrollbar-width: thin;
        scrollbar-color: #cbd5e1 transparent;
    }
    #chat-content::-webkit-scrollbar {
        width: 6px;
    }
    #chat-content::-webkit-scrollbar-track {
        background: transparent;
    }
    #chat-content::-webkit-scrollbar-thumb {
        background: #cbd5e1;
        border-radius: 3px;
    }

    #chat-input-area {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 10px 12px;
        background: #f5f8fc;
        border-top: 1px solid #eef2f9;
        cursor: auto;
        flex-shrink: 0;
    }
    #chat-input {
        flex: 1;
        min-width: 0;
        border: 1px solid #e2e8f2;
        background: #ffffff;
        padding: 9px 13px;
        font-size: 13px;
        color: #1e293b;
        border-radius: 18px;
        outline: none;
        transition: border-color .15s, box-shadow .15s;
        resize: none;
        min-height: 34px;
        max-height: 100px;
        line-height: 1.4;
        font-family: inherit;
        overflow-y: auto;
    }
    #chat-input:focus {
        border-color: #5b7cff;
        box-shadow: 0 0 0 3px rgba(91,124,255,.15);
    }
    #chat-input::placeholder { color: #94a3b8; }
    #send-button {
        background: linear-gradient(135deg, #5b7cff 0%, #2f4fe0 100%);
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
        display: flex;
        align-items: center;
        justify-content: center;
        box-shadow: 0 4px 12px rgba(47,79,224,.4);
        transition: filter 0.15s, transform 0.15s, opacity 0.15s, box-shadow 0.15s;
    }
    #send-button:hover { filter: brightness(1.08); }
    #send-button:active { transform: scale(0.92); }
    #send-button:disabled { opacity: 0.45; cursor: default; box-shadow: none; }

    .chat-message {
        background: #eef2f9;
        color: #1e293b;
        padding: 9px 13px;
        margin: 6px 0;
        border-radius: 14px;
        border: 1px solid #e6ebf4;
        font-size: 13px;
        line-height: 1.45;
        word-break: break-word;
        white-space: pre-wrap;
        cursor: auto;
    }

    /* ---------- Drafts (pages): label + 2-row chip strip + settings + manager ---------- */
    #yb-drafts-bar {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        padding: 8px 12px 10px 14px;
        background: #ffffff;
        border-bottom: 1px solid #eef2f9;
        flex-shrink: 0;
    }
    /* The PAGES label sits on the first 26px chip row of the 58px strip */
    #yb-drafts-bar .yb-bar-label { margin-top: 9px; }
    #yb-strip {
        position: relative;
        flex: 1;
        min-width: 0;
        height: 58px;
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
        position: absolute;
        left: 0;
        top: 0;
        display: block;
        height: 26px;
        line-height: 26px;
        max-width: 150px;
        /* Each chip hugs its OWN text and is placed by ybLayoutStrip(): the two
           rows pack independently, so a short chip never gets a big empty pill
           (or a gap) just because the chip in the other row is long. */
        width: max-content;
        justify-self: start;
        padding: 0 11px;
        border-radius: 999px;
        background: #e6ecf7;
        color: #475569;
        font-size: 12px;
        font-weight: 500;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        cursor: pointer;
        outline: none;
        /* Allow touch drag-to-reorder on mobile without the browser scrolling the strip */
        touch-action: none;
        transition: background 0.15s, color 0.15s, transform 0.2s cubic-bezier(.2,.8,.2,1), box-shadow 0.2s, opacity 0.2s;
    }
    .yb-chip:hover { background: #dbe4f4; }
    .yb-chip.active {
        background: #3b5bff;
        color: #ffffff;
        font-weight: 600;
        box-shadow: 0 3px 10px rgba(59,91,255,.35);
    }
    .yb-chip.edit {
        background: #ffffff;
        color: #1e293b;
        max-width: none;
        padding: 0 6px 0 10px;
        cursor: text;
        box-shadow: inset 0 0 0 1.5px #5b7cff;
    }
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
        background: #e6ecf7;
        color: #475569;
        font-size: 14px;
        line-height: 1;
        padding: 0;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        transition: background 0.15s, transform 0.15s, color 0.15s;
    }
    #yb-side button:hover, .yb-back:hover { background: #dbe4f4; color: #1e293b; }
    #yb-side button:active, .yb-back:active { transform: scale(0.92); }
    #yb-add { font-size: 18px !important; }

    #yb-drafts-panel {
        position: absolute;
        top: 96px;
        left: 0;
        right: 0;
        bottom: 0;
        display: none;
        background: #ffffff;
        color: #1e293b;
        z-index: 5;
    }
    #yb-drafts-panel.open { display: flex; }
    .yb-view {
        display: none;
        flex: 1;
        min-height: 0;
        flex-direction: column;
        padding: 10px 14px 14px;
    }
    .yb-view.on { display: flex; }
    .yb-p-head {
        display: flex;
        align-items: center;
        gap: 8px;
        font-size: 13px;
        font-weight: 600;
        color: #1e293b;
        margin-bottom: 12px;
    }
    .yb-wide {
        display: flex;
        justify-content: space-between;
        align-items: center;
        width: 100%;
        padding: 12px 14px;
        border: 1px solid #e6ecf7;
        border-radius: 12px;
        background: #f3f6fb;
        color: #1e293b;
        font-size: 13px;
        text-align: left;
        cursor: pointer;
        transition: background 0.15s, border-color 0.15s;
    }
    .yb-wide:hover { background: #eaf0fa; border-color: #dbe4f4; }
    #yb-search {
        flex: 1;
        min-width: 0;
        height: 30px;
        border: 1px solid #e2e8f2;
        border-radius: 999px;
        padding: 0 12px;
        font-size: 12px;
        background: #f6f8fc;
        color: #1e293b;
        outline: none;
        user-select: text;
        -webkit-user-select: text;
        transition: border-color .15s, box-shadow .15s, background .15s;
    }
    #yb-search:focus { border-color: #5b7cff; box-shadow: 0 0 0 3px rgba(91,124,255,.13); background: #ffffff; }
    #yb-search::placeholder { color: #94a3b8; }
    #yb-drafts-list {
        flex: 1;
        overflow-y: auto;
        margin-bottom: 10px;
        scrollbar-width: thin;
        scrollbar-color: #cbd5e1 transparent;
    }
    .yb-row {
        display: flex;
        align-items: center;
        gap: 4px;
        height: 34px;
        padding: 0 6px 0 12px;
        border-radius: 10px;
        background: #f3f6fb;
        border: 1px solid #eef2f9;
        margin-bottom: 5px;
        font-size: 13px;
        transition: background 0.15s, border-color 0.15s;
    }
    .yb-row:hover { background: #eaf0fa; }
    .yb-row.active { background: #eaf0ff; border-color: #c7d6ff; font-weight: 600; }
    .yb-row-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; color: #1e293b; }
    .yb-row.active .yb-row-name { cursor: default; color: #2f4fe0; }
    .yb-row input {
        flex: 1;
        min-width: 0;
        height: 24px;
        border: none;
        border-radius: 6px;
        padding: 0 8px;
        font-size: 13px;
        color: #1e293b;
        outline: none;
        background: #ffffff;
        box-shadow: inset 0 0 0 1.5px #5b7cff;
        user-select: text;
        -webkit-user-select: text;
    }
    .yb-rb {
        height: 24px;
        min-width: 24px;
        border: none;
        border-radius: 999px;
        background: transparent;
        color: #64748b;
        font-size: 12px;
        line-height: 1;
        opacity: 0.9;
        cursor: pointer;
        transition: background 0.15s, opacity 0.15s, color 0.15s;
    }
    .yb-rb:hover { background: #dbe4f4; opacity: 1; color: #1e293b; }
    .yb-rb.warn { background: #e5484d; color: #fff; opacity: 1; padding: 0 9px; font-size: 11px; }
    .yb-rb:disabled { opacity: 0.3; cursor: default; background: transparent; color: #94a3b8; }
    .yb-empty { text-align: center; font-size: 12px; color: #94a3b8; padding: 16px 0; }
    #yb-drafts-create { display: flex; gap: 6px; }
    #yb-new-draft-name {
        flex: 1;
        min-width: 0;
        height: 32px;
        border: 1px solid #e2e8f2;
        border-radius: 999px;
        padding: 0 12px;
        font-size: 13px;
        color: #1e293b;
        outline: none;
        background: #f6f8fc;
        user-select: text;
        -webkit-user-select: text;
        transition: border-color .15s, box-shadow .15s, background .15s;
    }
    #yb-new-draft-name:focus { border-color: #5b7cff; box-shadow: 0 0 0 3px rgba(91,124,255,.13); background: #ffffff; }
    #yb-create-draft {
        width: 32px;
        height: 32px;
        border: none;
        border-radius: 50%;
        background: linear-gradient(135deg, #5b7cff 0%, #2f4fe0 100%);
        color: #fff;
        font-size: 18px;
        line-height: 1;
        padding: 0;
        cursor: pointer;
        flex-shrink: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        box-shadow: 0 4px 12px rgba(47,79,224,.35);
        transition: transform 0.15s, filter 0.15s;
    }
    #yb-create-draft:hover { filter: brightness(1.08); }
    #yb-create-draft:active { transform: scale(0.92); }
    #yb-drafts-msg {
        position: absolute;
        left: 12px;
        right: 12px;
        bottom: 70px;
        background: #1e293b;
        color: #fff;
        font-size: 12px;
        padding: 8px 14px;
        border-radius: 999px;
        text-align: center;
        opacity: 0;
        transform: translateY(6px);
        transition: opacity 0.2s, transform 0.2s;
        pointer-events: none;
        z-index: 9;
        box-shadow: 0 8px 22px rgba(15,23,42,.3);
    }
    #yb-drafts-msg.show { opacity: 1; transform: none; }

    /* ---------- Chip drag-to-reorder (ghost + placeholder) + manage button ---------- */
    .yb-chip.dragging {
        background: #3b5bff;
        color: #ffffff;
        box-shadow: 0 12px 26px rgba(47,79,224,.45);
        cursor: grabbing;
        user-select: none;
        pointer-events: none;
        will-change: transform;
        z-index: 2147483000;
    }
    .yb-chip.yb-ph {
        background: transparent !important;
        color: transparent !important;
        border: 0;
        box-shadow: inset 0 0 0 1.5px #c7d6ff;
        pointer-events: none;
        cursor: default;
        opacity: 0.9;
        transition: none !important;
        overflow: hidden;
    }
    .yb-chip.edit {
        display: flex;
        align-items: center;
        gap: 3px;
    }
    .yb-chip .yb-gear {
        flex-shrink: 0;
        width: 20px;
        height: 20px;
        border: none;
        border-radius: 50%;
        background: #e6ecf7;
        color: #3b5bff;
        padding: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        transition: background 0.15s;
    }
    .yb-chip .yb-gear:hover { background: #dbe4f4; }
    .yb-chip .yb-gear:active { transform: scale(0.92); }
    .yb-chip .yb-gear svg {
        width: 12px;
        height: 12px;
        display: block;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.8;
        stroke-linecap: round;
        stroke-linejoin: round;
        pointer-events: none;
    }
    .yb-row.focus {
        background: #eaf0ff;
        box-shadow: inset 0 0 0 1.5px #5b7cff;
    }

    /* ---------- Quick config menu (right-click / long-press on a draft chip) ---------- */
    .yb-qmenu {
        position: fixed;
        width: 168px;
        background: #fff;
        color: #1e293b;
        border: 1px solid #e6ecf7;
        border-radius: 12px;
        box-shadow: 0 12px 34px rgba(15,23,42,.28);
        padding: 6px;
        z-index: 50;
        font-family: -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
    }
    .yb-qmenu .yb-qmenu-title {
        font-size: 11px;
        font-weight: 700;
        color: #64748b;
        padding: 4px 8px 6px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .yb-qmenu button {
        display: block;
        width: 100%;
        text-align: left;
        border: none;
        background: transparent;
        border-radius: 8px;
        padding: 8px;
        font-size: 12.5px;
        color: #1e293b;
        cursor: pointer;
        transition: background 0.12s;
    }
    .yb-qmenu button:hover { background: #eef2f9; }
    .yb-qmenu button:disabled { opacity: .35; cursor: default; background: transparent; }
    .yb-qmenu button.danger { color: #d93a3a; }
    .yb-qmenu button.danger:hover { background: #fdecec; }
</style>
</head>
<body>

<div id="chat-container">
    <div id="chat-icon">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>
    </div>
    <div id="chat-box">
        <div id="chat-box-header">
            <div id="chat-title-wrap">
                <div id="yb-logo" aria-hidden="true"></div>
                <span id="chat-title">YandBox</span>
            </div>
            <div id="close-icon" title="Close"></div>
        </div>
        <div id="yb-project-bar">
            <span class="yb-bar-label">Projects</span>
            <div id="yb-projects"></div>
            <button id="yb-proj-add" type="button" title="New project">+</button>
        </div>
        <div id="yb-drafts-bar">
            <span class="yb-bar-label">Pages</span>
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
                <button class="yb-wide" id="yb-open-all" type="button"><span>Drafts in this project</span><span id="yb-count"></span></button>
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
            <textarea id="chat-input" placeholder="Type your message…" autocomplete="off" rows="1"></textarea>
            <button id="send-button">➤</button>
        </div>
    </div>
</div>

<script>
(function() {
    // ---------- Touch detection (mobile has different keyboard/input behavior) ----------
    var YB_TOUCH = false;
    try { YB_TOUCH = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches); } catch (e) {}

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
    let ybProjects = [];
    let ybProjectId = '';
    let ybCreating = false;
    let ybMsgTimer = null;
    let ybQMenu = null;
    let ybSuppressChipClick = false;
    let ybManageFromChip = false;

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
        return String(v || '').trim().split(' ').filter(function(p){ return p.length; }).join(' ');
    }

    // dr.name is the unique page id; dr.label is the name shown (may repeat across projects)
    function ybLabel(id) {
        for (var i = 0; i < ybDrafts.length; i++) {
            if (ybDrafts[i].name === id) return ybDrafts[i].label || id;
        }
        return id;
    }

    // Gentle, smooth label scaling: from 10 characters on the chip font shrinks by
    // only 0.12px per extra character (floor 8px) so long names fit a little better
    // before any ellipsis is needed. The slope is intentionally tiny.
    function ybChipFontSize(name) {
        var len = String(name || '').length;
        var base = 12, start = 10, step = 0.12, min = 8;
        if (len <= start) return base;
        return Math.max(min, base - (len - start) * step);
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
        c.dataset.name = dr.name;
        c.tabIndex = 0;
        var shownName = dr.label || dr.name;
        c.textContent = shownName;
        c.style.fontSize = ybChipFontSize(shownName) + 'px';
        c.title = (dr.active ? shownName + ' (click to rename)' : shownName) + ' · drag to reorder · right-click for options';
        c.addEventListener('click', function(e){
            if (ybSuppressChipClick) { ybSuppressChipClick = false; e.stopPropagation(); return; }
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
        c.addEventListener('contextmenu', function(e){
            e.preventDefault();
            e.stopPropagation();
            ybOpenQMenu(c, dr);
        });
        var lpTimer = null;
        var tStartX = 0, tStartY = 0, tDragging = false;
        c.addEventListener('touchstart', function(e){
            clearTimeout(lpTimer);
            var t = e.touches[0];
            tStartX = t.clientX;
            tStartY = t.clientY;
            tDragging = false;
            lpTimer = setTimeout(function(){
                ybSuppressChipClick = true;
                ybOpenQMenu(c, dr);
            }, 500);
        }, { passive: true });
        c.addEventListener('touchmove', function(e){
            clearTimeout(lpTimer);
            if (tDragging) {
                if (e.cancelable) e.preventDefault();
                var t = e.touches[0];
                ybMoveChipDrag(t.clientX, t.clientY);
                return;
            }
            var t = e.touches[0];
            var dx = t.clientX - tStartX;
            var dy = t.clientY - tStartY;
            if (Math.abs(dx) > 8 || Math.abs(dy) > 8) {
                if (e.cancelable) e.preventDefault();
                tDragging = true;
                ybStartChipDrag(c, t.clientX, t.clientY);
                ybMoveChipDrag(t.clientX, t.clientY);
            }
        }, { passive: false });
        c.addEventListener('touchend', function(e){
            clearTimeout(lpTimer);
            if (tDragging) {
                tDragging = false;
                ybSuppressChipClick = true;
                ybEndChipDrag();
            }
        }, { passive: true });
        return c;
    }

    // Chips are packed like a puzzle on two rows: every chip keeps its own width
    // and each row is laid out on its own, so a short chip never inherits the
    // width of the chip above/below it (no big empty slot). The strip keeps
    // scrolling sideways; this only assigns the left/top of each chip.
    var YB_CHIP_H = 26;
    var YB_CHIP_GAP = 6;
    var YB_CHIP_PAD = 12;

    function ybLayoutStrip() {
        if (!draftsStrip || !draftsStrip.offsetWidth) return;
        var chips = draftsStrip.querySelectorAll('.yb-chip');
        var widths = [];
        var i, c;
        for (i = 0; i < chips.length; i++) {
            c = chips[i];
            widths.push(c.style.display === 'none' ? -1 : c.offsetWidth);
        }
        var x = [YB_CHIP_PAD, YB_CHIP_PAD];
        var row = 0;
        for (i = 0; i < chips.length; i++) {
            if (widths[i] < 0) continue;
            chips[i].style.left = x[row] + 'px';
            chips[i].style.top = (row * (YB_CHIP_H + YB_CHIP_GAP)) + 'px';
            x[row] += widths[i] + YB_CHIP_GAP;
            row = 1 - row;
        }
    }

    // The strip has no size while the widget is closed: re-pack as soon as it
    // gets one (widget opened) or when its width changes.
    if (draftsStrip) {
        if (window.ResizeObserver) {
            new ResizeObserver(function(){ ybLayoutStrip(); }).observe(draftsStrip);
        } else {
            window.addEventListener('resize', ybLayoutStrip);
        }
    }

    function ybRenderStrip() {
        if (!draftsStrip) return;
        draftsStrip.innerHTML = '';
        ybDrafts.forEach(function(dr){ draftsStrip.appendChild(ybChip(dr)); });
        ybLayoutStrip();
        ybCenterActive();
    }

    var YB_GEAR_SVG = '<svg viewBox="0 0 24 24"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>';

    function ybEditChip(chip, name) {
        if (chip.classList.contains('edit')) return;
        chip.classList.add('edit');
        chip.style.fontSize = '';
        chip.textContent = '';
        var inp = document.createElement('input');
        inp.type = 'text';
        inp.value = ybLabel(name);
        inp.maxLength = 64;
        inp.spellcheck = false;
        inp.setAttribute('autocomplete', 'off');
        inp.setAttribute('enterkeyhint', 'done');
        chip.appendChild(inp);
        var gear = document.createElement('button');
        gear.type = 'button';
        gear.className = 'yb-gear';
        gear.title = 'Manage this draft';
        gear.innerHTML = YB_GEAR_SVG;
        chip.appendChild(gear);
        ybLayoutStrip();
        var done = false;
        function finish(save) {
            if (done) return;
            done = true;
            try { inp.blur(); } catch (e) {}
            var v = ybClean(inp.value);
            if (save && v && v !== ybLabel(name)) ybRenameDraft(name, v);
            else ybRenderStrip();
        }
        gear.addEventListener('mousedown', function(e){ e.preventDefault(); e.stopPropagation(); });
        gear.addEventListener('click', function(e){
            e.preventDefault();
            e.stopPropagation();
            if (done) return;
            done = true;
            try { inp.blur(); } catch (err) {}
            ybRenderStrip();
            ybOpenManage(name);
        });
        inp.addEventListener('keydown', function(e){
            if (e.key === 'Enter' || e.keyCode === 13) { e.preventDefault(); finish(true); }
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
        ybDrafts.forEach(function(d){ used[String(d.label || d.name).toLowerCase()] = 1; });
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
        inp.setAttribute('enterkeyhint', 'done');
        chip.appendChild(inp);
        draftsStrip.insertBefore(chip, draftsStrip.firstChild);
        ybLayoutStrip();
        draftsStrip.scrollLeft = 0;
        var done = false;
        function finish(save) {
            if (done) return;
            done = true;
            try { inp.blur(); } catch (e) {}
            var v = ybClean(inp.value);
            if (save && v) {
                ybCreateDraft(v);
            } else {
                ybCreating = false;
                ybRenderStrip();
            }
        }
        inp.addEventListener('keydown', function(e){
            if (e.key === 'Enter' || e.keyCode === 13) { e.preventDefault(); finish(true); }
            else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
            e.stopPropagation();
        });
        // Mobile: dismissing the keyboard fires blur - treat that as confirm so the page is
        // created with the typed name (never left as "draft-x"). Desktop keeps cancel-on-blur.
        inp.addEventListener('blur', function(){ finish(YB_TOUCH); });
        inp.focus();
        inp.select();
    }

    function ybRow(dr) {
        var row = document.createElement('div');
        row.className = 'yb-row' + (dr.active ? ' active' : '');
        var name = document.createElement('span');
        name.className = 'yb-row-name';
        row.dataset.name = dr.name;
        name.textContent = dr.label || dr.name;
        name.title = dr.label || dr.name;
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
            inp.value = dr.label || dr.name;
            inp.maxLength = 64;
            inp.spellcheck = false;
            row.replaceChild(inp, name);
            var done = false;
            function finish(save) {
                if (done) return;
                done = true;
                var v = ybClean(inp.value);
                if (save && v && v !== (dr.label || dr.name)) ybRenameDraft(dr.name, v);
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

        var cl = document.createElement('button');
        cl.type = 'button';
        cl.className = 'yb-rb';
        cl.textContent = '⧉';
        cl.title = 'Duplicate';
        cl.addEventListener('click', function(e){
            e.stopPropagation();
            ybCloneDraft(dr.name);
        });
        row.appendChild(cl);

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
            if (q && String(dr.label || dr.name).toLowerCase().indexOf(q) === -1) return;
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

    // ---------- Projects: the header selector groups the drafts ----------
    var ybSuppressProjClick = false;

    function ybSetCompany(name) {
        var t = document.getElementById('chat-title');
        if (t && name) t.textContent = name;
    }

    // Inline project rename (replaces the pill name with an input; Enter saves, Esc cancels)
    function ybEditProjectInline(p) {
        var strip = document.getElementById('yb-projects');
        if (!strip) return;
        var old = strip.querySelector('#yb-new-project-name');
        if (old) { old.focus(); return; }
        var inp = document.createElement('input');
        inp.type = 'text';
        inp.id = 'yb-new-project-name';
        inp.value = p.name;
        inp.maxLength = 80;
        inp.spellcheck = false;
        inp.setAttribute('autocomplete', 'off');
        inp.setAttribute('enterkeyhint', 'done');
        strip.appendChild(inp);
        strip.scrollLeft = strip.scrollWidth;
        inp.focus();
        inp.select();
        var finished = false;
        function finish(save) {
            if (finished) return;
            finished = true;
            try { inp.blur(); } catch (e) {}
            var v = ybClean(inp.value);
            if (inp.parentNode) inp.parentNode.removeChild(inp);
            if (save && v && v !== p.name) {
                ybApi('/api/projects/rename', { id: p.id, name: v }).then(function(d){
                    if (d.__ok && d.success) {
                        ybMsg('Project renamed to ' + v);
                        ybLoadDrafts(ybProjectId);
                    } else {
                        ybMsg((d && d.error) || 'Could not rename the project');
                    }
                });
            }
        }
        inp.addEventListener('keydown', function(e){
            if (e.key === 'Enter' || e.keyCode === 13) { e.preventDefault(); finish(true); }
            else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
            e.stopPropagation();
        });
        inp.addEventListener('blur', function(){ finish(YB_TOUCH); });
    }

    function ybCloneProject(p) {
        ybMsg('Cloning project ' + p.name + '...');
        ybApi('/api/projects/clone', { id: p.id }).then(function(d){
            if (!(d.__ok && d.success && d.project)) {
                ybMsg((d && d.error) || 'Could not clone the project');
                return;
            }
            ybProjectId = d.project.id;
            ybMsg('Project ' + d.project.name + ' created');
            ybLoadDrafts(ybProjectId);
        });
    }

    function ybDeleteProject(p) {
        ybMsg('Deleting project ' + p.name + '...');
        ybApi('/api/projects/delete', { id: p.id }).then(function(d){
            if (!(d.__ok && d.success)) {
                ybMsg((d && d.error) || 'Could not delete the project');
                return;
            }
            if (ybProjectId === p.id) ybProjectId = '';
            ybMsg('Project deleted');
            ybLoadDrafts();
        });
    }

    // Right-click / long-press menu on a project pill: Rename, Clone, Delete
    function ybOpenProjectMenu(btn, p) {
        ybCloseQMenu();
        var menu = document.createElement('div');
        menu.className = 'yb-qmenu';
        menu.style.visibility = 'hidden';
        var title = document.createElement('div');
        title.className = 'yb-qmenu-title';
        title.textContent = p.name;
        menu.appendChild(title);
        var defs = [
            { act: 'rename', text: '✎ Rename' },
            { act: 'clone', text: '⧉ Clone project' },
            { act: 'delete', text: '✕ Delete' }
        ];
        defs.forEach(function(def){
            var b = document.createElement('button');
            b.type = 'button';
            b.textContent = def.text;
            b.setAttribute('data-act', def.act);
            if (def.act === 'delete') b.className = 'danger';
            menu.appendChild(b);
        });
        document.body.appendChild(menu);
        ybQMenu = menu;
        var r = btn.getBoundingClientRect();
        var mw = 168;
        var mh = menu.offsetHeight || 140;
        var left = r.left;
        var top = r.bottom + 4;
        if (left + mw > window.innerWidth - 6) left = window.innerWidth - mw - 6;
        if (left < 6) left = 6;
        if (top + mh > window.innerHeight - 6) top = Math.max(6, r.top - mh - 4);
        menu.style.left = left + 'px';
        menu.style.top = top + 'px';
        menu.style.visibility = '';
        menu.addEventListener('click', function(e){
            var b = (e.target.closest) ? e.target.closest('button[data-act]') : null;
            if (!b) return;
            e.stopPropagation();
            var act = b.getAttribute('data-act');
            ybCloseQMenu();
            if (act === 'rename') ybEditProjectInline(p);
            else if (act === 'clone') ybCloneProject(p);
            else if (act === 'delete') ybDeleteProject(p);
        });
    }

    function ybRenderProjectSelect() {
        var strip = document.getElementById('yb-projects');
        if (!strip) return;
        // the selected project must exist: otherwise fall back to the first one
        if (!ybProjects.some(function(p){ return p.id === ybProjectId; })) {
            ybProjectId = ybProjects.length ? ybProjects[0].id : '';
        }
        // keep the inline "new project" input if it is open, rebuild only the pills
        var pending = strip.querySelector('#yb-new-project-name');
        var olds = strip.querySelectorAll('.yb-proj, .yb-proj-empty');
        for (var i = 0; i < olds.length; i++) strip.removeChild(olds[i]);
        if (!ybProjects.length) {
            var none = document.createElement('span');
            none.className = 'yb-proj-empty';
            none.textContent = 'No projects yet';
            strip.insertBefore(none, pending || null);
        } else {
            ybProjects.forEach(function(p){
                var b = document.createElement('button');
                b.type = 'button';
                b.className = 'yb-proj' + (p.id === ybProjectId ? ' active' : '');
                b.dataset.id = p.id;
                b.textContent = p.name;
                b.title = p.name + ' · right-click to edit';
                b.addEventListener('click', function(e){
                    if (ybSuppressProjClick) { e.stopPropagation(); return; }
                    ybProjectChange(p.id);
                });
                b.addEventListener('contextmenu', function(e){
                    e.preventDefault();
                    e.stopPropagation();
                    ybOpenProjectMenu(b, p);
                });
                var lpTimer = null, tStartX = 0, tStartY = 0;
                b.addEventListener('touchstart', function(e){
                    clearTimeout(lpTimer);
                    var t = e.touches[0];
                    tStartX = t.clientX; tStartY = t.clientY;
                    lpTimer = setTimeout(function(){
                        ybSuppressProjClick = true;
                        setTimeout(function(){ ybSuppressProjClick = false; }, 400);
                        ybOpenProjectMenu(b, p);
                    }, 500);
                }, { passive: true });
                b.addEventListener('touchmove', function(e){
                    var t = e.touches[0];
                    if (Math.abs(t.clientX - tStartX) > 8 || Math.abs(t.clientY - tStartY) > 8) clearTimeout(lpTimer);
                }, { passive: true });
                b.addEventListener('touchend', function(){ clearTimeout(lpTimer); }, { passive: true });
                strip.insertBefore(b, pending || null);
            });
            var act = strip.querySelector('.yb-proj.active');
            if (act) strip.scrollLeft = act.offsetLeft - (strip.clientWidth / 2) + (act.offsetWidth / 2);
        }
    }

    // Inline project name editor, shown in place of the selector
    function ybNewProjectInline() {
        var strip = document.getElementById('yb-projects');
        if (!strip) return;
        var old = strip.querySelector('#yb-new-project-name');
        if (old) { old.focus(); return; }
        var inp = document.createElement('input');
        inp.type = 'text';
        inp.id = 'yb-new-project-name';
        inp.placeholder = 'Project name';
        inp.maxLength = 80;
        inp.spellcheck = false;
        inp.setAttribute('autocomplete', 'off');
        inp.setAttribute('enterkeyhint', 'done');
        strip.appendChild(inp);
        strip.scrollLeft = strip.scrollWidth;
        inp.focus();
        var done = false;
        function finish(save) {
            if (done) return;
            done = true;
            try { inp.blur(); } catch (e) {}
            var v = ybClean(inp.value);
            if (inp.parentNode) inp.parentNode.removeChild(inp);
            if (save && v) ybCreateProject(v);
        }
        inp.addEventListener('keydown', function(e){
            if (e.key === 'Enter' || e.keyCode === 13) { e.preventDefault(); finish(true); }
            else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
            e.stopPropagation();
        });
        // Mobile: keyboard dismissal (blur) confirms the project name just like Enter
        inp.addEventListener('blur', function(){ finish(YB_TOUCH); });
    }

    function ybCreateProject(name) {
        ybMsg('Creating project ' + name + '...');
        ybApi('/api/projects/create', { name: name }).then(function(d){
            if (!(d.__ok && d.success && d.project)) {
                ybMsg((d && d.error) || 'Could not create the project');
                ybRenderProjectSelect();
                return;
            }
            ybProjectId = d.project.id;
            ybMsg('Project ' + d.project.name + ' created');
            ybLoadDrafts(ybProjectId).then(function(){
                if (ybProjectId !== d.project.id) return;
                // fresh project: offer to name its first draft right away
                if (!ybDrafts.length) ybStartCreate();
            });
        });
    }

    // Project selector: pick a project (its drafts go below) or create a new one
    function ybProjectChange(v) {
        if (!v || v === ybProjectId) return;
        ybProjectId = v;
        ybRenderProjectSelect();
        ybLoadDrafts(v).then(function(){
            if (ybProjectId !== v) return;
            if (!ybDrafts.length) {
                ybMsg('No drafts in this project yet - press + to create one');
                return;
            }
            // the chat follows the selected project: open its first draft when needed
            if (!ybDrafts.some(function(d){ return d.active; })) ybSwitchDraft(ybDrafts[0].name);
        });
    }

    function ybRenderDrafts(data) {
        currentDraft = data.active || '';
        ybDrafts = data.drafts || [];
        if (Array.isArray(data.projects)) ybProjects = data.projects;
        if (data.company && data.company.name) ybSetCompany(data.company.name);
        if (data.projectId) ybProjectId = data.projectId;
        else if (!ybProjects.length) ybProjectId = '';
        if (draftsCount) draftsCount.textContent = ybDrafts.length ? String(ybDrafts.length) : '';
        if (!ybCreating) ybRenderStrip();
        ybRenderAll();
        ybRenderProjectSelect();
    }

    // Only the newest request may render: a late older answer would bring back old pages
    var ybLoadSeq = 0;
    var ybLoadPromise = null;

    function ybLoadDrafts(projectId) {
        var pid = (projectId === undefined) ? ybProjectId : projectId;
        var urlp = '/api/drafts' + (pid ? '?project=' + encodeURIComponent(pid) : '');
        var seq = ++ybLoadSeq;
        ybLoadPromise = ybApi(urlp).then(function(d){
            if (seq !== ybLoadSeq) return ybLoadPromise;
            if (d.__ok) ybRenderDrafts(d);
        });
        return ybLoadPromise;
    }

    // ---------- Draft order (saved in the user json) ----------
    function ybSaveOrder() {
        var order = ybDrafts.map(function(d){ return d.name; });
        return ybApi('/api/drafts/order', { order: order }).then(function(d){
            if (!(d.__ok && d.success)) ybMsg((d && d.error) || 'Could not save the draft order');
        });
    }

    function ybMoveDraft(name, dir) {
        var i = -1, k;
        for (k = 0; k < ybDrafts.length; k++) { if (ybDrafts[k].name === name) { i = k; break; } }
        if (i === -1) return;
        var j = i + dir;
        if (j < 0 || j >= ybDrafts.length) return;
        var tmp = ybDrafts[i];
        ybDrafts[i] = ybDrafts[j];
        ybDrafts[j] = tmp;
        if (!ybCreating) ybRenderStrip();
        ybRenderAll();
        ybMsg('Moved ' + ybLabel(name));
        ybSaveOrder();
    }

    // ---------- Draft chip drag-and-drop (ghost + placeholder, FLIP for the rest) ----------
    // A dragged chip lifts out of the flow into a fixed ghost that follows the
    // pointer 1:1 (transform only - no layout thrash, no throttle). A hidden
    // placeholder keeps the slot in the strip: it is what gets reordered as the
    // pointer crosses chip midpoints, while the other chips slide smoothly with
    // a FLIP animation. Auto-scroll keeps the strip moving near the edges so a
    // chip can be dropped far out of view without any hiccup.
    var ybDrag = null;          // active chip drag state
    var ybPending = null;       // mousedown on a chip, waiting for the drag threshold
    var ybStripScroll = null;   // background drag of the strip (scroll)
    var ybChipDragMoved = false;

    function ybMovePlaceholder(ph, ref) {
        var strip = ph.parentNode;
        if (!strip) return;
        var chips = strip.querySelectorAll('.yb-chip');
        var before = [];
        for (var i = 0; i < chips.length; i++) {
            var c = chips[i];
            if (c === ph || c === ybDrag.chip) continue;
            var r = c.getBoundingClientRect();
            before.push({ el: c, left: r.left, top: r.top });
        }
        if (ref) strip.insertBefore(ph, ref);
        else strip.appendChild(ph);
        ybLayoutStrip();
        for (var j = 0; j < before.length; j++) {
            var b = before[j];
            var nr = b.el.getBoundingClientRect();
            var dx = b.left - nr.left;
            var dy = b.top - nr.top;
            if (!dx && !dy) continue;
            b.el.style.transition = 'none';
            b.el.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
            void b.el.offsetWidth;
            b.el.style.transition = '';
            b.el.style.transform = '';
        }
    }

    function ybUpdateDropTarget() {
        if (!ybDrag) return;
        var strip = ybDrag.placeholder.parentNode;
        if (!strip) return;
        var px = ybDrag.pointerX, py = ybDrag.pointerY;
        var hit = document.elementFromPoint ? document.elementFromPoint(px, py) : null;
        var target = (hit && hit.closest) ? hit.closest('.yb-chip') : null;
        if (target === ybDrag.placeholder || target === ybDrag.chip) target = null;
        if (target && target.classList && target.classList.contains('edit')) target = null;
        if (!target) {
            // pointer over the strip padding / gap / outside the strip (auto-scrolling):
            // fall back to the nearest chip so the drag still reaches the first and last slots
            var chips = strip.querySelectorAll('.yb-chip');
            var best = Infinity;
            for (var i = 0; i < chips.length; i++) {
                var c = chips[i];
                if (c === ybDrag.placeholder || c === ybDrag.chip) continue;
                if (c.classList.contains('edit')) continue;
                var r = c.getBoundingClientRect();
                var dx = px < r.left ? r.left - px : (px > r.right ? px - r.right : 0);
                var dy = py < r.top ? r.top - py : (py > r.bottom ? py - r.bottom : 0);
                var d = dx * dx + dy * dy;
                if (d < best) { best = d; target = c; }
            }
            if (!target || best > 260 * 260) return;
        }
        var tr = target.getBoundingClientRect();
        var ph = ybDrag.placeholder;
        if (px < tr.left + tr.width / 2) {
            if (target.previousSibling === ph) return;
            ybMovePlaceholder(ph, target);
        } else {
            if (target.nextSibling === ph) return;
            ybMovePlaceholder(ph, target.nextSibling);
        }
    }

    function ybAutoScrollTick() {
        if (!ybDrag) return;
        ybDrag.raf = null;
        var strip = ybDrag.placeholder.parentNode;
        if (!strip) return;
        var sr = strip.getBoundingClientRect();
        var ZONE = 44, MAX = 16;
        var speed = 0;
        if (ybDrag.pointerX < sr.left + ZONE) {
            speed = -Math.min(1, (sr.left + ZONE - ybDrag.pointerX) / ZONE) * MAX;
        } else if (ybDrag.pointerX > sr.right - ZONE) {
            speed = Math.min(1, (ybDrag.pointerX - (sr.right - ZONE)) / ZONE) * MAX;
        }
        if (speed) {
            var prev = strip.scrollLeft;
            strip.scrollLeft = prev + speed;
            if (strip.scrollLeft !== prev) ybUpdateDropTarget();
        }
        ybDrag.raf = requestAnimationFrame(ybAutoScrollTick);
    }

    function ybStartChipDrag(chip, clientX, clientY) {
        var rc = chip.getBoundingClientRect();
        var parent = chip.parentNode;
        if (!parent) return;

        // Ghost: clones the look, follows the pointer 1:1
        var ghost = chip.cloneNode(true);
        ghost.classList.remove('edit');
        ghost.classList.add('dragging');
        ghost.style.position = 'fixed';
        ghost.style.left = rc.left + 'px';
        ghost.style.top = rc.top + 'px';
        ghost.style.width = rc.width + 'px';
        ghost.style.height = rc.height + 'px';
        ghost.style.margin = '0';
        ghost.style.zIndex = '2147483000';
        ghost.style.pointerEvents = 'none';
        ghost.style.transform = '';
        ghost.style.transition = 'transform 0.18s cubic-bezier(.2,.8,.2,1), opacity 0.18s';
        document.body.appendChild(ghost);

        // Placeholder: the slot the chip will fall into
        var ph = document.createElement('div');
        ph.className = 'yb-chip yb-ph';
        ph.style.width = rc.width + 'px';
        ph.style.height = rc.height + 'px';
        ph.style.margin = '0';
        parent.insertBefore(ph, chip);

        // Hide the real chip while the ghost takes over
        chip.style.display = 'none';
        ybLayoutStrip();

        ybDrag = {
            chip: chip,
            ghost: ghost,
            placeholder: ph,
            startX: clientX,
            startY: clientY,
            grabX: clientX - rc.left,
            grabY: clientY - rc.top,
            pointerX: clientX,
            pointerY: clientY,
            raf: requestAnimationFrame(ybAutoScrollTick)
        };
        draftsStrip.classList.add('drag');
        setTimeout(function () {
            if (!ybDrag || ybDrag.ghost !== ghost) return;
            ghost.style.transform = 'scale(1.06)';
        }, 0);
    }

    function ybMoveChipDrag(clientX, clientY) {
        if (!ybDrag) return;
        var dx = clientX - ybDrag.startX;
        var dy = clientY - ybDrag.startY;
        ybDrag.ghost.style.transform = 'translate(' + dx + 'px,' + dy + 'px) scale(1.06)';
        ybDrag.pointerX = clientX;
        ybDrag.pointerY = clientY;
        ybUpdateDropTarget();
    }

    function ybEndChipDrag() {
        if (!ybDrag) return;
        var d = ybDrag;
        ybDrag = null;
        draftsStrip.classList.remove('drag');
        if (d.raf) cancelAnimationFrame(d.raf);

        var ghostRc = d.ghost.getBoundingClientRect();

        // Put the chip back in the flow where the placeholder is
        var parent = d.placeholder.parentNode;
        if (parent) {
            parent.insertBefore(d.chip, d.placeholder);
            d.placeholder.remove();
        }
        d.chip.style.display = '';
        d.chip.style.position = '';
        d.chip.style.left = '';
        d.chip.style.top = '';
        d.chip.style.width = '';
        d.chip.style.height = '';
        d.chip.style.zIndex = '';
        d.chip.style.pointerEvents = '';
        d.chip.style.transform = '';
        d.chip.style.transition = 'none';

        // Where does the chip sit now?
        ybLayoutStrip();
        var targetRc = d.chip.getBoundingClientRect();
        var dx = ghostRc.left - targetRc.left;
        var dy = ghostRc.top - targetRc.top;
        var sx = targetRc.width ? ghostRc.width / targetRc.width : 1;
        var sy = targetRc.height ? ghostRc.height / targetRc.height : 1;

        // Snap it in: start exactly at the ghost position, animate to its natural slot
        d.chip.style.transformOrigin = 'top left';
        d.chip.style.transform = 'translate(' + dx + 'px,' + dy + 'px) scale(' + sx + ',' + sy + ')';
        void d.chip.offsetWidth;
        d.chip.style.transition = 'transform 0.22s cubic-bezier(.2,.8,.2,1)';
        d.chip.style.transform = '';

        // The chip takes over visually - the ghost can go
        if (d.ghost.parentNode) d.ghost.parentNode.removeChild(d.ghost);

        var finalChip = d.chip;
        setTimeout(function () {
            finalChip.style.transition = '';
            finalChip.style.transformOrigin = '';
            finalChip.style.transform = '';
            if (!ybDrag) ybCommitChipOrder();
        }, 240);
    }

    // Read the DOM order and persist it (saved per user)
    function ybCommitChipOrder() {
        if (!draftsStrip) return;
        var names = [];
        var chips = draftsStrip.querySelectorAll('.yb-chip');
        for (var i = 0; i < chips.length; i++) {
            if (chips[i].classList.contains('edit')) continue;
            if (chips[i].classList.contains('yb-ph')) continue;
            if (chips[i].dataset && chips[i].dataset.name) names.push(chips[i].dataset.name);
        }
        if (!names.length) return;
        var map = {};
        ybDrafts.forEach(function(d){ map[d.name] = d; });
        var next = [];
        names.forEach(function(n){
            if (map[n]) { next.push(map[n]); delete map[n]; }
        });
        ybDrafts.forEach(function(d){ if (map[d.name]) next.push(d); });
        ybDrafts = next;
        // keep the strip where the user dropped the chip (no jump back to the active chip)
        var keepScroll = draftsStrip.scrollLeft;
        ybRenderStrip();
        if (draftsStrip) draftsStrip.scrollLeft = keepScroll;
        ybRenderAll();
        ybMsg('Order saved');
        ybSaveOrder();
    }

    // ---------- Quick config menu on a draft chip ----------
    function ybCloseQMenu() {
        if (ybQMenu && ybQMenu.parentNode) ybQMenu.parentNode.removeChild(ybQMenu);
        ybQMenu = null;
    }

    function ybOpenQMenu(chip, dr) {
        ybCloseQMenu();
        var menu = document.createElement('div');
        menu.className = 'yb-qmenu';
        menu.style.visibility = 'hidden';
        var title = document.createElement('div');
        title.className = 'yb-qmenu-title';
        title.textContent = dr.label || dr.name;
        menu.appendChild(title);

        var idx = -1, k;
        for (k = 0; k < ybDrafts.length; k++) { if (ybDrafts[k].name === dr.name) { idx = k; break; } }

        var defs = [
            { act: 'left', text: '← Move left' },
            { act: 'right', text: 'Move right →' },
            { act: 'rename', text: '✎ Rename' },
            { act: 'clone', text: '⧉ Clone' },
            { act: 'manage', text: '⚙ Manage draft' },
            { act: 'delete', text: '✕ Delete' }
        ];
        defs.forEach(function(def){
            var b = document.createElement('button');
            b.type = 'button';
            b.textContent = def.text;
            b.setAttribute('data-act', def.act);
            if (def.act === 'left' && idx <= 0) b.disabled = true;
            if (def.act === 'right' && (idx === -1 || idx >= ybDrafts.length - 1)) b.disabled = true;
            if (def.act === 'delete') {
                b.className = 'danger';
                if (dr.active) {
                    b.disabled = true;
                    b.title = 'Switch to another draft to delete this one';
                }
            }
            menu.appendChild(b);
        });

        document.body.appendChild(menu);
        ybQMenu = menu;

        var r = chip.getBoundingClientRect();
        var mw = 168;
        var mh = menu.offsetHeight || 170;
        var left = r.left;
        var top = r.bottom + 4;
        if (left + mw > window.innerWidth - 6) left = window.innerWidth - mw - 6;
        if (left < 6) left = 6;
        if (top + mh > window.innerHeight - 6) top = Math.max(6, r.top - mh - 4);
        menu.style.left = left + 'px';
        menu.style.top = top + 'px';
        menu.style.visibility = '';

        menu.addEventListener('click', function(e){
            var b = (e.target.closest) ? e.target.closest('button[data-act]') : null;
            if (!b || b.disabled) return;
            e.stopPropagation();
            var act = b.getAttribute('data-act');
            ybCloseQMenu();
            if (act === 'left') ybMoveDraft(dr.name, -1);
            else if (act === 'right') ybMoveDraft(dr.name, 1);
            else if (act === 'rename') ybEditChip(chip, dr.name);
            else if (act === 'clone') ybCloneDraft(dr.name);
            else if (act === 'manage') ybOpenManage(dr.name);
            else if (act === 'delete') ybDeleteDraft(dr.name);
        });
    }

    // ---------- Detailed manage view (opened from the chip edit mode) ----------
    function ybFocusRow(name) {
        if (!draftsList) return;
        var rows = draftsList.querySelectorAll('.yb-row');
        for (var i = 0; i < rows.length; i++) {
            if (rows[i].dataset.name === name) {
                if (rows[i].scrollIntoView) rows[i].scrollIntoView({ block: 'nearest' });
                rows[i].classList.add('focus');
                (function(row){
                    setTimeout(function(){ row.classList.remove('focus'); }, 1800);
                })(rows[i]);
                break;
            }
        }
    }

    function ybOpenManage(name) {
        if (!draftsPanel) return;
        if (draftsSearch) draftsSearch.value = '';
        draftsPanel.classList.add('open');
        ybManageFromChip = true;
        ybView('all');
        var p = ybLoadDrafts();
        if (p && p.then) p.then(function(){ ybFocusRow(name); });
        else ybFocusRow(name);
    }

    function ybSwitchDraft(name) {
        if (!name || name === currentDraft) return;
        var shownName = ybLabel(name);
        ybMsg('Switching to ' + shownName + '...');
        ybApi('/api/drafts/switch', { name: name }).then(function(d){
            if (d.__ok && d.success) {
                localStorage.removeItem('chatHistory');
                chatContent.innerHTML = '';
                ybResetChatStream();
                ybLoadDrafts();
                ybMsg('Switched to ' + shownName);
                ybHideDrafts();
            } else {
                ybMsg((d && d.error) || 'Could not switch draft');
            }
        });
    }

    // Rename any draft (active or not). The server renames the active draft in place,
    // so even when only one draft exists it can be renamed directly.
    function ybRenameDraft(from, to) {
        to = ybClean(to);
        if (!to || to === ybLabel(from)) { ybRenderStrip(); ybRenderAll(); return Promise.resolve(); }
        return ybApi('/api/drafts/rename', { from: from, to: to }).then(function(d){
            ybMsg(d.__ok && d.success ? 'Renamed to ' + to : ((d && d.error) || 'Rename failed'));
            return ybLoadDrafts();
        });
    }

    function ybCloneDraft(name) {
        var shown = ybLabel(name);
        ybMsg('Cloning ' + shown + '...');
        return ybApi('/api/drafts/clone', { name: name }).then(function(d){
            if (d.__ok && d.success) {
                ybMsg('Cloned to ' + (d.label || 'copy'));
                return ybLoadDrafts(ybProjectId);
            }
            ybMsg((d && d.error) || 'Clone failed');
        });
    }

    function ybDeleteDraft(name) {
        var shownName = ybLabel(name);
        return ybApi('/api/drafts/delete', { name: name }).then(function(d){
            ybMsg(d.__ok && d.success ? 'Deleted ' + shownName : ((d && d.error) || 'Delete failed'));
            return ybLoadDrafts();
        });
    }

    function ybCreateDraft(name) {
        name = ybClean(name);
        if (!name) { ybMsg('Type a draft name'); return; }
        ybMsg('Creating ' + name + '...');
        ybApi('/api/drafts/create', { name: name, projectId: ybProjectId }).then(function(d){
            ybCreating = false;
            if (d.__ok && d.success) {
                if (newDraftInput) newDraftInput.value = '';
                localStorage.removeItem('chatHistory');
                chatContent.innerHTML = '';
                ybResetChatStream();
                if (d.projectId) ybProjectId = d.projectId;
                ybLoadDrafts(ybProjectId);
                ybMsg('Created ' + name);
                ybHideDrafts();
            } else {
                ybMsg((d && d.error) || 'Create failed');
                ybLoadDrafts(ybProjectId);
            }
        }, function(){
            ybCreating = false;
            ybMsg('Server unreachable');
            ybRenderStrip();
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
    ybOn('yb-proj-add', 'click', ybNewProjectInline);
    (function(){
        var projStrip = document.getElementById('yb-projects');
        if (!projStrip) return;
        projStrip.addEventListener('wheel', function(e){
            if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                projStrip.scrollLeft += e.deltaY;
                e.preventDefault();
            }
        }, { passive: false });
    })();
    if (draftsCfg) draftsCfg.addEventListener('click', function(){
        if (draftsPanel && draftsPanel.classList.contains('open')) ybHideDrafts();
        else ybShowDrafts('cfg');
    });
    ybOn('yb-cfg-back', 'click', ybHideDrafts);
    ybOn('yb-open-all', 'click', function(){ ybManageFromChip = false; ybView('all'); ybRenderAll(); });
    ybOn('yb-all-back', 'click', function(){
        if (ybManageFromChip) {
            // opened from the chip config button: go back to the main chat
            ybManageFromChip = false;
            ybHideDrafts();
        } else {
            ybView('cfg');
        }
    });
    if (draftsSearch) draftsSearch.addEventListener('input', ybRenderAll);
    if (createDraftBtn) createDraftBtn.addEventListener('click', function(){
        ybCreateDraft(newDraftInput ? newDraftInput.value : '');
    });
    if (newDraftInput) {
        newDraftInput.setAttribute('enterkeyhint', 'done');
        newDraftInput.addEventListener('keydown', function(e){
            if (e.key === 'Enter' || e.keyCode === 13) {
                e.preventDefault();
                e.stopPropagation();
                var v = ybClean(newDraftInput.value);
                if (v) {
                    try { newDraftInput.blur(); } catch (err) {}
                    ybCreateDraft(v);
                }
            }
        });
    }
    document.addEventListener('keydown', function(e){
        if (e.key === 'Escape' && draftsPanel && draftsPanel.classList.contains('open')) ybHideDrafts();
        if (e.key === 'Escape' && ybQMenu) ybCloseQMenu();
    });
    document.addEventListener('click', function(e){
        if (ybQMenu && !ybQMenu.contains(e.target)) ybCloseQMenu();
    });

    // Strip: drag a chip to reorder it (saved per user), drag the background to scroll, wheel scrolls sideways
    if (draftsStrip) {
        var stripDown = false, stripMoved = false, stripX = 0, stripLeft = 0;
        var dragChip = null, dragActive = false, dragStartX = 0, dragStartY = 0;
        var dragGrabX = 0, dragGrabY = 0;
        // The dragged chip follows the pointer (kept inside the strip so it is never clipped)
        function ybPlaceDragChip(chip, x, y) {
            var rc = chip.getBoundingClientRect();
            var sr = draftsStrip.getBoundingClientRect();
            var left = Math.max(sr.left, Math.min(x - dragGrabX, sr.right - rc.width));
            var top = Math.max(sr.top, Math.min(y - dragGrabY, sr.bottom - rc.height));
            chip.style.transform = 'translate(' + (left - rc.left) + 'px,' + (top - rc.top) + 'px) scale(1.06)';
        }
        draftsStrip.addEventListener('mousedown', function(e){
            if (e.button !== 0) return;
            if (e.target.closest('input, button')) return;
            stripDown = true;
            stripMoved = false;
            stripX = e.clientX;
            stripLeft = draftsStrip.scrollLeft;
            var c = (e.target.closest) ? e.target.closest('.yb-chip') : null;
            dragChip = (c && !c.classList.contains('edit')) ? c : null;
            dragActive = false;
            dragStartX = e.clientX;
            dragStartY = e.clientY;
        });
        window.addEventListener('mousemove', function(e){
            if (!stripDown) return;
            if (dragChip) {
                if (!ybDrag) {
                    if (Math.abs(e.clientX - dragStartX) < 6 && Math.abs(e.clientY - dragStartY) < 6) return;
                    dragActive = true;
                    stripMoved = true;
                    ybStartChipDrag(dragChip, e.clientX, e.clientY);
                }
                e.preventDefault();
                ybMoveChipDrag(e.clientX, e.clientY);
                return;
            }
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
            if (ybDrag) {
                // settles the chip into its slot, then persists the new order
                ybEndChipDrag();
            }
            dragChip = null;
            dragActive = false;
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

    // Effective sizes: each size fits the viewport on its own, so ICON_SIZE and
    // BOX_WIDTH / BOX_HEIGHT can be changed independently without breaking the
    // other one. The opened box never exceeds the viewport, and the icon never
    // grows past the viewport minus the padding on either axis.
    function ybViewport() {
        return {
            w: window.parent.innerWidth || window.innerWidth,
            h: window.parent.innerHeight || window.innerHeight
        };
    }
    function ybEffIcon() {
        var vp = ybViewport();
        return Math.max(24, Math.min(ICON_SIZE, vp.w - 2 * PADDING, vp.h - 2 * PADDING));
    }
    function ybEffBox() {
        var vp = ybViewport();
        return {
            w: Math.max(180, Math.min(BOX_WIDTH, vp.w - 2 * PADDING)),
            h: Math.max(200, Math.min(BOX_HEIGHT, vp.h - 2 * PADDING))
        };
    }
    function ybDefaultPos() {
        var vp = ybViewport();
        var icon = ybEffIcon();
        return { x: vp.w - icon - PADDING, y: vp.h - icon - PADDING };
    }

    // ---------- State ----------
    let isOpen = false;
    let dragging = false;
    let dragStartAbsX, dragStartAbsY;
    let initialAbsLeft, initialAbsTop;
    let hasMoved = false;

    // Current absolute position and size of the widget (and the iframe)
    let ybStartPos  = ybDefaultPos();
    let currentAbsLeft = ybStartPos.x;
    let currentAbsTop  = ybStartPos.y;
    let currentWidth = ybEffIcon();
    let currentHeight = ybEffIcon();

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
        const vp = ybViewport();
        const maxLeft = vp.w - width;
        const maxTop  = vp.h - height;
        left = Math.max(0, Math.min(left, maxLeft));
        top  = Math.max(0, Math.min(top, maxTop));
        return { left, top };
    }

    // ---------- Magnetic snap ----------
    function snapToDefault() {
        const d = ybDefaultPos();
        currentAbsLeft = d.x;
        currentAbsTop  = d.y;
    }

    function isNearDefault(left, top) {
        const d = ybDefaultPos();
        return Math.abs(left - d.x) < SNAP_DISTANCE &&
               Math.abs(top - d.y)  < SNAP_DISTANCE;
    }

    // ---------- Open / Close ----------
    function openChat() {
        if (isOpen) return;

        const box = ybEffBox();
        const icon = ybEffIcon();
        // The icon's bottom-right becomes the box's bottom-right
        let newLeft = currentAbsLeft - (box.w - icon);
        let newTop  = currentAbsTop  - (box.h - icon);

        const clamped = clampPosition(newLeft, newTop, box.w, box.h);
        newLeft = clamped.left;
        newTop  = clamped.top;

        currentAbsLeft = newLeft;
        currentAbsTop  = newTop;
        currentWidth   = box.w;
        currentHeight  = box.h;
        isOpen = true;

        // Show box, hide icon
        chatIcon.style.display = 'none';
        chatBox.style.display = 'flex';

        sendPosition();
        chatInput.focus();
    }

    function closeChat() {
        if (!isOpen) return;

        const box = ybEffBox();
        const icon = ybEffIcon();
        // The box's bottom-right becomes the icon's bottom-right
        let newLeft = currentAbsLeft + (box.w - icon);
        let newTop  = currentAbsTop  + (box.h - icon);

        const clamped = clampPosition(newLeft, newTop, icon, icon);
        newLeft = clamped.left;
        newTop  = clamped.top;

        // Magnetic snap to default position
        if (isNearDefault(newLeft, newTop)) {
            const d = ybDefaultPos();
            newLeft = d.x;
            newTop  = d.y;
        }

        currentAbsLeft = newLeft;
        currentAbsTop  = newTop;
        currentWidth   = icon;
        currentHeight  = icon;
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
        // Never start a drag from form controls: preventDefault() here would block
        // the native <select> dropdown and turn the click into a close/open toggle.
        if (e.target.closest('input, textarea, select, option, button, #close-icon, #yb-actions, .yb-pop, #yb-project-row')) return;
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
            if (!isOpen) openChat();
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
    // Double click on the blue header area closes the widget (single click does nothing)
    document.getElementById('chat-box-header').addEventListener('dblclick', (e) => {
        if (e.target.closest('input, textarea, select, option, button, #close-icon, #yb-actions, .yb-pop')) return;
        closeChat();
    });

    // ---------- Close button ----------
    closeIcon.addEventListener('click', (e) => {
        e.stopPropagation();
        closeChat();
    });

    // ---------- Message handling (UNCHANGED from original working version) ----------
    let responseBeingProcessed = false;
    let aiMessageContainer = null;
    let chatStreamSeq = 0;
    let activeReader = null;

    // Called when the widget moves to another draft. The previous generation keeps
    // running on the server; the widget just stops waiting for its stream so a new
    // generation can be started in the draft now displayed.
    function ybResetChatStream() {
        chatStreamSeq++;
        try { if (activeReader) activeReader.cancel(); } catch (e) {}
        activeReader = null;
        aiMessageContainer = null;
        responseBeingProcessed = false;
        chatInput.disabled = false;
        sendButton.disabled = false;
    }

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

        const mySeq = ++chatStreamSeq;

        chatInput.disabled = true;
        sendButton.disabled = true;
        responseBeingProcessed = true;

        const userMsgDiv = document.createElement('div');
        userMsgDiv.classList.add('chat-message');
        userMsgDiv.textContent = 'You: ' + message;
        chatContent.appendChild(userMsgDiv);
        chatInput.value = '';
        chatInput.style.height = '';

        aiMessageContainer = null;

        try {
            const response = await fetch('/chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ message })
            });

            const reader = response.body.getReader();
            activeReader = reader;
            const decoder = new TextDecoder();
            let buffer = '';

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (mySeq !== chatStreamSeq) { try { reader.cancel(); } catch (e) {} break; }

                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\\n');
                buffer = lines.pop();

                for (const line of lines) {
                    if (mySeq !== chatStreamSeq) break;
                    if (line.startsWith('data: ')) {
                        const data = line.slice(6);
                        if (data === '{"type":"end"}') {
                            if (mySeq !== chatStreamSeq) return;
                            chatInput.disabled = false;
                            sendButton.disabled = false;
                            responseBeingProcessed = false;
                            if (!YB_TOUCH) chatInput.focus();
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
            if (mySeq === chatStreamSeq) {
                activeReader = null;
                chatInput.disabled = false;
                sendButton.disabled = false;
                responseBeingProcessed = false;
            }
        }
    }

    sendButton.addEventListener('click', sendMessage);
    chatInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.keyCode === 13) {
            // Mobile: Enter/Go inserts a newline (default textarea behavior).
            // Sending is done exclusively through the send button so the keyboard
            // can be dismissed without dispatching the message.
            if (YB_TOUCH) return;
            if (!e.shiftKey) {
                e.preventDefault();
                sendMessage();
            }
        }
    });
    // Keep the textarea height in sync with its content (auto-grow up to 100px)
    function ybAutoResizeChatInput() {
        chatInput.style.height = 'auto';
        chatInput.style.height = Math.min(Math.max(chatInput.scrollHeight, 34), 100) + 'px';
    }
    chatInput.addEventListener('input', ybAutoResizeChatInput);

    loadChatState();

    // Initial position broadcast
    sendPosition();

    // When parent window resizes, re-fit both sizes and re-clamp the position.
    window.addEventListener('resize', () => {
        if (isOpen) {
            const box = ybEffBox();
            currentWidth = box.w;
            currentHeight = box.h;
        } else {
            currentWidth = ybEffIcon();
            currentHeight = ybEffIcon();
        }
        const clamped = clampPosition(currentAbsLeft, currentAbsTop, currentWidth, currentHeight);
        currentAbsLeft = clamped.left;
        currentAbsTop  = clamped.top;
        sendPosition();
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