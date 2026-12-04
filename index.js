'use strict';
/**
 * [diag-probe] 诊断探针 - 前端 v1.5.0
 * 1. 静默记录：fetch 包装 + 事件钩子 + localStorage 兜底 + 服务端同步（带密钥）
 * 2. 🟢 悬浮球：柏宝书 FloatingOrb 同款（top锚定+贴边吸附+拖拽，iOS 已验证可见）
 *    - PC 点击 → 浮动控制台小窗；手机点击 → 新标签页日志
 * 3. 📱 后台保活：ST-Mini-Loader 同款画中画方案
 *    - Canvas 绘制服务器控制台日志 → captureStream → 视频 → requestPictureInPicture
 *    - 画中画窗口 = 系统级小窗，锁屏/切后台存活，且里面实时显示服务器日志
 * 4. 设置面板：注册在扩展列表（刷新间隔/日志行数/保活/导出/清空）
 */
import { extension_settings, getContext } from '../../../extensions.js';
import { saveSettingsDebounced } from '../../../../script.js';

const MODULE = 'diag-probe';
const LS_KEY = 'diag_probe_log';
const LS_MAX = 2000;
const KEY = 'diag6666';
const startedAt = new Date().toLocaleString('zh-CN', { hour12: false });

const defaults = { refreshMs: 2500, consoleLines: 150 };
function cfg() {
    extension_settings[MODULE] = extension_settings[MODULE] || {};
    for (const k of Object.keys(defaults)) {
        if (extension_settings[MODULE][k] === undefined) extension_settings[MODULE][k] = defaults[k];
    }
    return extension_settings[MODULE];
}
function save() { try { saveSettingsDebounced(); } catch (_) {} }

let serverMode = null;
let flushing = false;
const pending = [];
let consoleWin = null;
let consoleTimer = null;
let consolePaused = false;

const now = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });
const consoleUrl = () => `/api/plugins/diag/console?lines=${cfg().consoleLines}&key=${KEY}`;

// ---------- 本地持久化 ----------
function lsRead() {
    try { return JSON.parse(localStorage.getItem(LS_KEY) || '[]'); } catch (_) { return []; }
}
function lsWrite(list) {
    try { localStorage.setItem(LS_KEY, JSON.stringify(list.slice(-LS_MAX))); } catch (_) {}
}
function push(entry) {
    try {
        entry.src = 'fe';
        entry.since = startedAt;
        const list = lsRead();
        list.push(entry);
        lsWrite(list);
        if (serverMode === true) {
            pending.push(entry);
            if (pending.length > 300) pending.splice(0, pending.length - 300);
        }
    } catch (_) {}
}

// ---------- 服务端同步 ----------
function detectServer() {
    try {
        window.fetch(`/api/plugins/diag/log?limit=1&key=${KEY}`, { method: 'GET' })
            .then(res => {
                serverMode = res.ok;
                push({ t: now(), kind: 'info', note: serverMode ? '检测到服务端插件，静默同步已开启' : '未检测到服务端插件，本地兜底模式' });
            })
            .catch(() => { serverMode = false; });
    } catch (_) { serverMode = false; }
}
function flushServer() {
    if (serverMode !== true || flushing || pending.length === 0) return;
    flushing = true;
    const batch = pending.splice(0, pending.length);
    try {
        window.fetch(`/api/plugins/diag/report?key=${KEY}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ items: batch }),
        }).then(res => {
            if (!res.ok) pending.unshift(...batch);
            flushing = false;
        }).catch(() => { pending.unshift(...batch); flushing = false; });
    } catch (_) { pending.unshift(...batch); flushing = false; }
}

// ---------- 静默记录：fetch 包装 ----------
const origFetch = window.fetch;
window.fetch = async function (...args) {
    let url = '';
    try { url = (args[0] instanceof Request) ? args[0].url : String(args[0]); } catch (_) {}
    const isApi = url && url.indexOf('/api/') !== -1 && url.indexOf('/api/plugins/diag/') === -1;
    if (!isApi) return origFetch.apply(this, args);
    const t0 = performance.now();
    try {
        const res = await origFetch.apply(this, args);
        push({ t: now(), kind: 'fetch', ms: Math.round(performance.now() - t0), status: res.status, method: (args[1] && args[1].method) || 'GET', url: url.split('?')[0] });
        return res;
    } catch (err) {
        push({ t: now(), kind: 'fetch', ms: Math.round(performance.now() - t0), status: 'NETWORK_ERR', method: (args[1] && args[1].method) || 'GET', url: url.split('?')[0] });
        throw err;
    }
};
function hookEvents() {
    try {
        const ctx = getContext();
        const es = ctx.eventSource;
        const ev = ctx.event_types || {};
        ['MESSAGE_SENT', 'MESSAGE_RECEIVED', 'GENERATION_STARTED', 'GENERATION_ENDED',
         'GENERATION_STOPPED', 'CHAT_CHANGED', 'SETTINGS_UPDATED'].forEach(name => {
            if (ev[name]) es.on(ev[name], () => push({ t: now(), kind: 'event', event: name }));
        });
    } catch (e) {
        push({ t: now(), kind: 'info', note: '事件钩子安装失败(不影响fetch记录): ' + e.message });
    }
}

// ---------- 📺 PC 控制台小窗 ----------
function buildConsoleWindow() {
    try {
        const win = document.createElement('div');
        win.id = 'diag-console-win';
        win.style.cssText = 'position:fixed;right:20px;bottom:70px;width:560px;height:420px;z-index:9999;background:rgba(10,10,14,.92);color:#0f0;border:1px solid rgba(120,200,120,.5);border-radius:10px;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 8px 30px rgba(0,0,0,.5);font-family:monospace;';
        win.innerHTML =
            '<div class="dc-head" style="display:flex;align-items:center;gap:8px;padding:6px 10px;background:rgba(0,0,0,.5);cursor:move;user-select:none;flex-shrink:0;">' +
            '<b style="color:#9fd89f;font-size:13px;">🖥 ST 服务器控制台</b>' +
            '<span class="dc-stat" style="font-size:11px;color:#888;">…</span>' +
            '<span style="flex:1"></span>' +
            '<button class="dc-close" style="background:none;border:1px solid #556;color:#f99;padding:2px 8px;border-radius:6px;cursor:pointer;font-size:12px;">✕</button>' +
            '</div>' +
            '<pre class="dc-body" style="margin:0;padding:8px 10px;flex:1;overflow:auto;font-size:11px;line-height:1.5;white-space:pre-wrap;word-break:break-all;color:#0f0;"></pre>';
        document.body.appendChild(win);
        const head = win.querySelector('.dc-head');
        const body = win.querySelector('.dc-body');
        const stat = win.querySelector('.dc-stat');
        win.querySelector('.dc-close').onclick = () => {
            clearInterval(consoleTimer); consoleTimer = null;
            win.remove(); consoleWin = null;
        };
        let drag = null;
        head.addEventListener('pointerdown', (e) => {
            if (e.target.tagName === 'BUTTON') return;
            const r = win.getBoundingClientRect();
            drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
            head.setPointerCapture(e.pointerId);
        });
        head.addEventListener('pointermove', (e) => {
            if (!drag) return;
            win.style.left = Math.max(0, e.clientX - drag.dx) + 'px';
            win.style.top = Math.max(0, e.clientY - drag.dy) + 'px';
            win.style.right = 'auto'; win.style.bottom = 'auto';
        });
        head.addEventListener('pointerup', () => { drag = null; });
        async function refresh() {
            if (!document.body.contains(win)) return;
            try {
                const res = await window.fetch(consoleUrl() + '&t=' + Date.now());
                const text = await res.text();
                if (!document.body.contains(win)) return;
                const nearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 60;
                body.textContent = text;
                if (nearBottom) body.scrollTop = body.scrollHeight;
                stat.textContent = '更新于 ' + now();
            } catch (_) { stat.textContent = '拉取失败'; }
        }
        refresh();
        clearInterval(consoleTimer);
        consoleTimer = setInterval(refresh, Number(cfg().refreshMs) || 2500);
        return true;
    } catch (e) {
        push({ t: now(), kind: 'error', where: 'buildConsoleWindow', msg: String(e && e.message) });
        return false;
    }
}
function toggleConsoleWindow() {
    const isMobile = window.innerWidth <= 768;
    if (isMobile) {
        push({ t: now(), kind: 'info', note: '移动端：以新标签页方式打开控制台日志' });
        try { window.open(`/api/plugins/diag/console?lines=300&key=${KEY}`, '_blank'); } catch (_) {}
        return;
    }
    if (consoleWin) {
        const btn = consoleWin.querySelector('.dc-close');
        if (btn) btn.onclick();
        return;
    }
    const ok = buildConsoleWindow();
    if (!ok || !consoleWin || !document.body.contains(consoleWin)) {
        push({ t: now(), kind: 'error', where: 'toggleConsoleWindow', msg: '浮动窗创建失败，使用新标签页兜底' });
        try { window.open(`/api/plugins/diag/console?lines=300&key=${KEY}`, '_blank'); } catch (_) {}
    }
}

// ---------- 📱 画中画保活（ST-Mini-Loader 同款方案） ----------
let pipCanvas = null, pipCtx = null, pipVideo = null, pipStream = null;
let isPipActive = false;
let pipLatestText = '(尚未拉取服务器日志)';
let pipTextTimer = null, pipDrawTimer = null;

function ensurePipMedia() {
    if (pipCanvas && pipVideo) return;
    pipCanvas = document.createElement('canvas');
    pipCanvas.width = 480; pipCanvas.height = 270;
    pipCtx = pipCanvas.getContext('2d');
    pipVideo = document.createElement('video');
    pipVideo.muted = true;
    pipVideo.autoplay = true;
    pipVideo.playsInline = true;
    pipVideo.setAttribute('muted', '');
    pipVideo.setAttribute('playsinline', '');
    pipVideo.setAttribute('webkit-playsinline', '');
    pipVideo.style.cssText = 'position:fixed;right:0;bottom:0;width:240px;height:135px;opacity:0.005;pointer-events:none;z-index:-1;';
    document.body.appendChild(pipVideo);
    try {
        if (pipCanvas.captureStream) pipStream = pipCanvas.captureStream(15);
        else if (pipCanvas.mozCaptureStream) pipStream = pipCanvas.mozCaptureStream(15);
        if (pipStream) pipVideo.srcObject = pipStream;
    } catch (_) {}
    pipVideo.addEventListener('enterpictureinpicture', () => { isPipActive = true; });
    pipVideo.addEventListener('leavepictureinpicture', () => { isPipActive = false; });
}
function wrapLines(ctx, text, x, y, maxW, lineH, maxLines) {
    const chars = Array.from(text || '');
    let line = ''; const lines = [];
    for (let i = 0; i < chars.length; i++) {
        const test = line + chars[i];
        if (ctx.measureText(test).width > maxW && line) { lines.push(line); line = chars[i]; if (lines.length >= maxLines) return lines; }
        else line = test;
    }
    if (line && lines.length < maxLines) lines.push(line);
    return lines;
}
function drawPipCanvas() {
    if (!pipCtx) return;
    const w = pipCanvas.width, h = pipCanvas.height;
    pipCtx.fillStyle = '#0a0e14';
    pipCtx.fillRect(0, 0, w, h);
    pipCtx.fillStyle = '#7ee787';
    pipCtx.font = 'bold 20px monospace';
    pipCtx.fillText('🖥 ST 服务器控制台', 16, 30);
    pipCtx.fillStyle = '#8b949e';
    pipCtx.font = '12px monospace';
    pipCtx.fillText(now() + '  内存/状态见酒馆诊断面板', 16, 52);
    pipCtx.fillStyle = '#c9d1d9';
    pipCtx.font = '13px monospace';
    const lines = wrapLines(pipCtx, pipLatestText, 16, 70, w - 32, 18, 11);
    lines.forEach((l, i) => pipCtx.fillText(l, 16, 70 + i * 18));
}
function updatePipText() {
    try {
        window.fetch(consoleUrl() + '&t=' + Date.now())
            .then(res => res.text())
            .then(t => { pipLatestText = t || '(空)'; })
            .catch(() => { pipLatestText = '(拉取失败，稍后重试)'; });
    } catch (_) {}
}
function startPipLoops() {
    updatePipText();
    if (!pipTextTimer) pipTextTimer = setInterval(updatePipText, 3000);
    if (!pipDrawTimer) pipDrawTimer = setInterval(drawPipCanvas, 800);
}
function stopPipLoops() {
    if (pipTextTimer) { clearInterval(pipTextTimer); pipTextTimer = null; }
    if (pipDrawTimer) { clearInterval(pipDrawTimer); pipDrawTimer = null; }
}
function togglePip(btn) {
    try {
        if (isPipActive) {
            if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
            stopPipLoops();
            if (btn) btn.textContent = '📱 后台保活:关';
            return;
        }
        ensurePipMedia();
        startPipLoops();
        const p = pipVideo.play();
        if (p && p.catch) p.catch(() => {});
        const go = () => {
            if (typeof pipVideo.requestPictureInPicture === 'function') {
                pipVideo.requestPictureInPicture().then(() => {
                    isPipActive = true;
                    if (btn) btn.textContent = '📱 后台保活:开';
                    push({ t: now(), kind: 'info', note: '画中画保活已开启（画中画窗口显示服务器日志）' });
                }).catch(() => {
                    // 画中画不可用 → 静音音频兜底保活
                    toggleKeepalive(btn);
                    push({ t: now(), kind: 'info', note: '画中画不可用，切换为静音音频保活' });
                });
            } else if (typeof pipVideo.webkitSetPresentationMode === 'function') {
                pipVideo.webkitSetPresentationMode('picture-in-picture');
                isPipActive = true;
                if (btn) btn.textContent = '📱 后台保活:开';
            } else {
                toggleKeepalive(btn);
            }
        };
        go();
    } catch (e) {
        toggleKeepalive(btn);
    }
}

// ---------- 🔇 静音音频保活（画中画不可用时的兜底） ----------
let kaAudio = null;
function toggleKeepalive(btn) {
    try {
        if (kaAudio) {
            kaAudio.pause(); kaAudio = null;
            if (navigator.mediaSession) navigator.mediaSession.playbackState = 'paused';
            if (btn) btn.textContent = '🔔 保活:关';
            return;
        }
        kaAudio = new Audio(makeSilentWavUrl(3));
        kaAudio.loop = true;
        kaAudio.volume = 0.02;
        kaAudio.play().then(() => {
            if (navigator.mediaSession) {
                navigator.mediaSession.metadata = new MediaMetadata({ title: 'SillyTavern 后台保活', artist: 'diag-probe' });
                navigator.mediaSession.playbackState = 'playing';
            }
            if (btn) btn.textContent = '🔔 保活:开';
        }).catch(err => alert('保活启动失败（需要点一下屏幕解锁播放）: ' + err.message));
    } catch (err) { alert('保活失败: ' + err.message); }
}
function makeSilentWavUrl(seconds) {
    const rate = 8000, ch = 1, bits = 16;
    const samples = rate * seconds;
    const buf = new ArrayBuffer(44 + samples * 2);
    const v = new DataView(buf);
    const ws = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    ws(0, 'RIFF'); v.setUint32(4, 36 + samples * 2, true); ws(8, 'WAVE');
    ws(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
    v.setUint16(22, ch, true); v.setUint32(24, rate, true);
    v.setUint32(28, rate * ch * bits / 8, true); v.setUint16(32, ch * bits / 8, true);
    v.setUint16(34, bits, true); ws(36, 'data'); v.setUint32(40, samples * 2, true);
    for (let i = 0; i < samples; i++) {
        v.setInt16(44 + i * 2, Math.round(Math.sin(i * 0.03) * 2), true);
    }
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return 'data:audio/wav;base64,' + btoa(bin);
}

// ---------- 🟢 悬浮球（柏宝书 FloatingOrb 同款：top锚定+贴边吸附） ----------
const ORB_W = 42, ORB_H = 56, SNAP = 24;
const orbState = { dock: 'right', y: Math.round(window.innerHeight * 0.45) };
let orbEl = null;
function applyOrbPos() {
    if (!orbEl) return;
    orbEl.style.top = orbState.y + 'px';
    orbEl.style.right = orbState.dock === 'right' ? '0px' : 'auto';
    orbEl.style.left = orbState.dock === 'left' ? '0px' : 'auto';
    orbEl.style.borderRadius = orbState.dock === 'right' ? '10px 0 0 10px' : '0 10px 10px 0';
    orbEl.style.transform = orbState.dock === 'right' ? 'translateX(6px)' : 'translateX(-6px)';
}
function orbDockX() { return orbState.dock === 'right' ? window.innerWidth - ORB_W : 0; }
function onClickOrb() {
    const isMobile = window.innerWidth <= 768;
    if (isMobile) {
        push({ t: now(), kind: 'info', note: '移动端：以新标签页方式打开控制台日志' });
        try { window.open(`/api/plugins/diag/console?lines=300&key=${KEY}`, '_blank'); } catch (_) {}
        return;
    }
    if (consoleWin) {
        const btn = consoleWin.querySelector('.dc-close');
        if (btn) btn.onclick();
        return;
    }
    const ok = buildConsoleWindow();
    if (!ok || !consoleWin || !document.body.contains(consoleWin)) {
        push({ t: now(), kind: 'error', where: 'onClickOrb', msg: '浮动窗创建失败，使用新标签页兜底' });
        try { window.open(`/api/plugins/diag/console?lines=300&key=${KEY}`, '_blank'); } catch (_) {}
    }
}
function buildOrb() {
    if (orbEl) return;
    orbEl = document.createElement('div');
    orbEl.id = 'diag-orb';
    orbEl.textContent = '🖥';
    orbEl.title = 'ST 诊断探针：点击打开服务器控制台（可拖动/贴边吸附）';
    applyOrbPos();
    document.body.appendChild(orbEl);
    let activePointer = null, dragging = false, moved = 0, start = { x: 0, y: 0 };
    orbEl.addEventListener('pointerdown', (e) => {
        activePointer = e.pointerId; dragging = false; moved = 0;
        start = { x: e.clientX, y: e.clientY };
        orbEl.style.opacity = '1'; orbEl.style.transition = 'none';
        try { orbEl.setPointerCapture(e.pointerId); } catch (_) {}
    });
    orbEl.addEventListener('pointermove', (e) => {
        if (e.pointerId !== activePointer) return;
        const dx = e.clientX - start.x, dy = e.clientY - start.y;
        if (!dragging && Math.abs(dx) + Math.abs(dy) > 6) dragging = true;
        if (!dragging) return;
        moved = Math.abs(dx) + Math.abs(dy);
        orbEl.style.transition = 'none';
        orbEl.style.right = 'auto';
        orbEl.style.left = Math.max(0, Math.min(window.innerWidth - ORB_W, orbDockX() + dx)) + 'px';
        orbEl.style.top = Math.max(0, Math.min(window.innerHeight - ORB_H, orbState.y + dy)) + 'px';
        orbEl.style.borderRadius = '10px';
    });
    function onUp(e) {
        if (e.pointerId !== activePointer) return;
        activePointer = null;
        orbEl.style.transition = ''; orbEl.style.opacity = '0.75';
        if (!dragging || moved < 8) {
            orbEl.style.left = 'auto'; applyOrbPos();
            onClickOrb();
            return;
        }
        const left = parseFloat(orbEl.style.left) || 0;
        const right = window.innerWidth - (left + ORB_W);
        if (left <= SNAP) orbState.dock = 'left';
        else if (right <= SNAP) orbState.dock = 'right';
        else orbState.dock = right < left ? 'right' : 'left';
        orbState.y = Math.max(0, Math.min(window.innerHeight - ORB_H, parseFloat(orbEl.style.top) || orbState.y));
        applyOrbPos();
    }
    orbEl.addEventListener('pointerup', onUp);
    orbEl.addEventListener('pointercancel', onUp);
    window.addEventListener('resize', () => { if (orbEl) applyOrbPos(); });
}

// ---------- 设置面板 ----------
function injectStyles() {
    if (document.getElementById('diag-probe-style')) return;
    const st = document.createElement('style');
    st.id = 'diag-probe-style';
    st.textContent = [
        '.diag-settings-block label{display:flex;align-items:center;gap:8px;margin:6px 0;}',
        '.diag-settings-block .diag-note{opacity:.7;font-size:12px;margin:4px 0;}',
        '.diag-settings-block button{cursor:pointer;}',
    ].join('\n');
    document.head.appendChild(st);
}
function buildSettingsPanel() {
    try {
        const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
        if (!host || document.getElementById('diag-settings-block')) return;
        const c = cfg();
        const block = document.createElement('div');
        block.id = 'diag-settings-block';
        block.className = 'extension_settings diag-settings-block';
        block.innerHTML =
            '<div class="inline-drawer">' +
            '<div class="inline-drawer-toggle inline-drawer-header">' +
            '<b>🖥 诊断探针</b>' +
            '<div class="inline-drawer-icon fa-solid fa-chevron-down"></div>' +
            '</div>' +
            '<div class="inline-drawer-content">' +
            '<div class="diag-note">静默记录酒馆全部动作耗时与结果，用于排查卡顿。数据不含聊天内容。悬浮球可拖动、自动贴边。</div>' +
            '<label>刷新间隔（毫秒）：<input id="diag_set_refresh" type="number" min="1000" max="10000" step="500" style="width:90px;"></label>' +
            '<label>控制台日志行数：<input id="diag_set_lines" type="number" min="50" max="500" step="50" style="width:90px;"></label>' +
            '<div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap;">' +
            '<button id="diag_set_open" class="menu_button">🖥 打开控制台</button>' +
            '<button id="diag_set_pip" class="menu_button">📱 后台保活(画中画):关</button>' +
            '<button id="diag_set_export" class="menu_button">💾 导出日志</button>' +
            '<button id="diag_set_clear" class="menu_button">🗑 清空日志</button>' +
            '</div>' +
            '<div class="diag-note" style="margin-top:6px;">服务端状态：<span id="diag_set_server">检测中…</span></div>' +
            '</div></div>';
        host.appendChild(block);
        const rf = block.querySelector('#diag_set_refresh');
        const ln = block.querySelector('#diag_set_lines');
        rf.value = c.refreshMs;
        ln.value = c.consoleLines;
        rf.addEventListener('change', () => { c.refreshMs = Math.max(1000, Number(rf.value) || 2500); save(); });
        ln.addEventListener('change', () => { c.consoleLines = Math.max(50, Number(ln.value) || 150); save(); });
        block.querySelector('#diag_set_open').onclick = () => onClickOrb();
        block.querySelector('#diag_set_pip').onclick = (e) => togglePip(e.target);
        block.querySelector('#diag_set_export').onclick = () => {
            const list = lsRead();
            const lines = list.map(o => JSON.stringify(o)).join('\n');
            const blob = new Blob([lines || '(无记录)'], { type: 'application/jsonl' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = 'diag_log.jsonl';
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 3000);
        };
        block.querySelector('#diag_set_clear').onclick = () => { lsWrite([]); };
        window.fetch(`/api/plugins/diag/log?limit=1&key=${KEY}`, { method: 'GET' })
            .then(res => { block.querySelector('#diag_set_server').textContent = res.ok ? '✅ 已连接（记录自动落盘）' : '❌ 未检测到（仅本地记录）'; })
            .catch(() => { block.querySelector('#diag_set_server').textContent = '❌ 未检测到（仅本地记录）'; });
    } catch (e) {
        console.error('[diag] 设置面板构建失败', e);
    }
}

// ---------- 启动 ----------
function boot() {
    injectStyles();
    buildOrb();
    buildSettingsPanel();
    push({ t: now(), kind: 'info', note: 'diag-probe v1.5.0 已启动（悬浮球+画中画保活+设置面板）' });
    hookEvents();
    detectServer();
}
if (document.readyState === 'complete' || document.readyState === 'interactive') {
    setTimeout(boot, 1500);
} else {
    window.addEventListener('load', () => setTimeout(boot, 1500));
}
