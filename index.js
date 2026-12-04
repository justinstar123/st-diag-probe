'use strict';
/**
 * [diag-probe] 诊断探针 - 前端 v1.4.0
 * 1. 静默记录：fetch 包装 + 事件钩子 + localStorage 兜底 + 服务端同步（带密钥）
 * 2. 📺 服务器控制台小窗：实时后台日志（PC 可拖拽 / 手机底部抽屉，自动适配）
 * 3. iOS 后台保活：静音循环音频 + MediaSession
 * 4. 设置面板：注册在扩展面板中（悬浮球显隐/刷新间隔/日志行数/导出/清空）
 */
import { extension_settings, getContext } from '../../../extensions.js';
import { saveSettingsDebounced } from '../../../../script.js';

const MODULE = 'diag-probe';
const LS_KEY = 'diag_probe_log';
const LS_MAX = 2000;
const KEY = 'diag6666';
const startedAt = new Date().toLocaleString('zh-CN', { hour12: false });

const defaults = { showFab: true, refreshMs: 2500, consoleLines: 150 };
function cfg() {
    extension_settings[MODULE] = extension_settings[MODULE] || {};
    for (const k of Object.keys(defaults)) {
        if (extension_settings[MODULE][k] === undefined) extension_settings[MODULE][k] = defaults[k];
    }
    return extension_settings[MODULE];
}
function save() { saveSettingsDebounced(); }

let serverMode = null;
let flushing = false;
const pending = [];
let consoleWin = null;
let consoleTimer = null;
let consolePaused = false;
let kaAudio = null;

const now = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });
const reportUrl = () => `/api/plugins/diag/report?key=${KEY}`;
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
        window.fetch(reportUrl(), {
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

// ---------- 📺 控制台小窗 ----------
function buildConsoleWindow() {
    try {
        const isMobile = window.innerWidth <= 768;
        const win = document.createElement('div');
        win.id = 'diag-console-win';
        const basePos = isMobile
            ? 'left:0;bottom:0;width:100vw;height:62vh;'
            : 'right:20px;bottom:70px;width:560px;height:420px;';
        win.style.cssText = 'position:fixed;' + basePos + 'z-index:99998;background:rgba(10,10,14,.92);color:#0f0;border:1px solid rgba(120,200,120,.5);border-radius:10px;display:flex;flex-direction:column;overflow:hidden;box-shadow:0 8px 30px rgba(0,0,0,.5);font-family:monospace;';
        win.innerHTML =
            '<div class="dc-head" style="display:flex;align-items:center;gap:8px;padding:6px 10px;background:rgba(0,0,0,.5);cursor:move;user-select:none;flex-shrink:0;">' +
            '<b style="color:#9fd89f;font-size:13px;">🖥 ST 服务器控制台</b>' +
            '<span class="dc-stat" style="font-size:11px;color:#888;">…</span>' +
            '<span style="flex:1"></span>' +
            '<button class="dc-ka" title="iOS后台保活开关（静音播放）" style="background:none;border:1px solid #556;color:#cfc;padding:2px 8px;border-radius:6px;cursor:pointer;font-size:12px;">保活:关</button>' +
            '<button class="dc-pause" style="background:none;border:1px solid #556;color:#cfc;padding:2px 8px;border-radius:6px;cursor:pointer;font-size:12px;">暂停</button>' +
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
        win.querySelector('.dc-pause').onclick = (e) => {
            consolePaused = !consolePaused;
            e.target.textContent = consolePaused ? '继续' : '暂停';
        };
        let kaAudio = null;
        win.querySelector('.dc-ka').onclick = (e) => {
            try {
                if (kaAudio) {
                    kaAudio.pause(); kaAudio = null;
                    if (navigator.mediaSession) navigator.mediaSession.playbackState = 'paused';
                    e.target.textContent = '保活:关';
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
                    e.target.textContent = '保活:开';
                }).catch(err => alert('保活启动失败（需要点一下屏幕解锁播放）: ' + err.message));
            } catch (err) { alert('保活失败: ' + err.message); }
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
            if (consolePaused || !document.body.contains(win)) return;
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
    if (consoleWin) {
        const btn = consoleWin.querySelector('.dc-close');
        if (btn) btn.onclick();
        return;
    }
    const ok = buildConsoleWindow();
    if (!ok || !consoleWin || !document.body.contains(consoleWin)) {
        // 浮动窗创建失败（多见于手机端）：兜底=新标签页直接打开日志文本
        push({ t: now(), kind: 'error', where: 'toggleConsoleWindow', msg: '浮动窗创建失败，使用新标签页兜底' });
        try { window.open('/api/plugins/diag/console?lines=300&key=' + KEY, '_blank'); } catch (_) {}
    }
}

// ---------- 🔇 iOS 保活音频 ----------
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

// ---------- 悬浮球 ----------
function applyFab() {
    try {
        const fab = document.getElementById('diag-fab');
        if (fab) fab.style.display = cfg().showFab ? 'block' : 'none';
    } catch (_) {}
}
function buildFab() {
    if (document.getElementById('diag-fab')) return;
    const b = document.createElement('button');
    b.id = 'diag-fab';
    b.className = 'diag-fab';
    b.textContent = '📺';
    b.title = 'ST 服务器控制台小窗（含 iOS 后台保活）';
    b.onclick = toggleConsoleWindow;
    document.body.appendChild(b);
    applyFab();
}

// ---------- 样式（含手机端适配修复） ----------
function injectStyles() {
    if (document.getElementById('diag-probe-style')) return;
    const st = document.createElement('style');
    st.id = 'diag-probe-style';
    st.textContent = [
        '.diag-fab{position:fixed;z-index:99997;width:38px;height:38px;border-radius:50%;border:1px solid rgba(128,128,128,.5);',
        'background:rgba(20,40,20,.85);color:#9fd89f;cursor:pointer;font-size:16px;',
        'right:12px;bottom:calc(80px + env(safe-area-inset-bottom,0px));}',
        '@media (max-width:768px){',
        '  .diag-fab{right:10px;bottom:calc(150px + env(safe-area-inset-bottom,0px));width:46px;height:46px;font-size:20px;border-width:2px;}',
        '}',
        '.diag-settings-block label{display:flex;align-items:center;gap:8px;margin:6px 0;}',
        '.diag-settings-block .diag-note{opacity:.7;font-size:12px;margin:4px 0;}',
        '.diag-settings-block button{cursor:pointer;}',
    ].join('\n');
    document.head.appendChild(st);
}

// ---------- 设置面板 ----------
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
            '<b>📺 诊断探针</b>' +
            '<div class="inline-drawer-icon fa-solid fa-chevron-down"></div>' +
            '</div>' +
            '<div class="inline-drawer-content">' +
            '<div class="diag-note">静默记录酒馆全部动作耗时与结果，用于排查卡顿。数据不含聊天内容。</div>' +
            '<label class="checkbox_label"><input id="diag_set_showfab" type="checkbox"><span>显示悬浮球（📺 控制台入口，手机端已适配位置）</span></label>' +
            '<label>刷新间隔（毫秒）：<input id="diag_set_refresh" type="number" min="1000" max="10000" step="500" style="width:90px;"></label>' +
            '<label>控制台日志行数：<input id="diag_set_lines" type="number" min="50" max="500" step="50" style="width:90px;"></label>' +
            '<div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap;">' +
            '<button id="diag_set_open" class="menu_button">📺 打开控制台小窗</button>' +
            '<button id="diag_set_export" class="menu_button">💾 导出本地日志</button>' +
            '<button id="diag_set_clear" class="menu_button">🗑 清空本地日志</button>' +
            '</div>' +
            '<div class="diag-note" style="margin-top:6px;">服务端状态：' +
            '<span id="diag_set_server">检测中…</span></div>' +
            '</div></div>';
        host.appendChild(block);

        const cb = block.querySelector('#diag_set_showfab');
        const rf = block.querySelector('#diag_set_refresh');
        const ln = block.querySelector('#diag_set_lines');
        cb.checked = !!c.showFab;
        rf.value = c.refreshMs;
        ln.value = c.consoleLines;
        cb.addEventListener('change', () => { c.showFab = cb.checked; save(); applyFab(); });
        rf.addEventListener('change', () => { c.refreshMs = Math.max(1000, Number(rf.value) || 2500); save(); });
        ln.addEventListener('change', () => { c.consoleLines = Math.max(50, Number(ln.value) || 150); save(); });
        block.querySelector('#diag_set_open').onclick = () => { if (!consoleWin) toggleConsoleWindow(); };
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
        block.querySelector('#diag_set_clear').onclick = () => {
            if (confirm('清空诊断探针的本地记录？')) { lsWrite([]); toastr.info('诊断日志已清空'); }
        };
        // 服务端状态显示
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
    buildFab();
    buildSettingsPanel();
    push({ t: now(), kind: 'info', note: 'diag-probe v1.4.0 已启动（静默记录+设置面板+控制台小窗+iOS保活）' });
    hookEvents();
    detectServer();
}
if (document.readyState === 'complete' || document.readyState === 'interactive') {
    setTimeout(boot, 1500);
} else {
    window.addEventListener('load', () => setTimeout(boot, 1500));
}
