'use strict';
/**
 * [diag-probe] 诊断探针 - 前端 v1.3.0
 * 1. 静默记录：fetch 包装 + 事件钩子 + localStorage 兜底 + 服务端同步（带密钥）
 * 2. 📺 服务器日志小窗：实时查看后台控制台输出（PC 可拖拽 / 手机底部抽屉）
 * 3. iOS 后台保活：静音循环音频 + MediaSession（锁屏/切后台不断线）
 */
(function () {
    if (window.__diagProbeInstalled) return;
    window.__diagProbeInstalled = true;

    const LS_KEY = 'diag_probe_log';
    const LS_MAX = 2000;
    const KEY = 'diag6666';
    const REPORT_URL = '/api/plugins/diag/report?key=' + KEY;
    const DETECT_URL = '/api/plugins/diag/log?limit=1&key=' + KEY;
    const CONSOLE_URL = '/api/plugins/diag/console?lines=150&key=' + KEY;
    const startedAt = new Date().toLocaleString('zh-CN', { hour12: false });
    let serverMode = null;
    let flushing = false;
    const pending = [];

    function now() {
        return new Date().toLocaleTimeString('zh-CN', { hour12: false });
    }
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
    function detectServer() {
        try {
            window.fetch(DETECT_URL, { method: 'GET' })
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
            window.fetch(REPORT_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ items: batch }),
            }).then(res => {
                if (!res.ok) pending.unshift(...batch);
                flushing = false;
            }).catch(() => { pending.unshift(...batch); flushing = false; });
        } catch (_) { pending.unshift(...batch); flushing = false; }
    }
    setInterval(flushServer, 5000);

    // ---- 静默记录：fetch 包装 ----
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
            const ctx = window.SillyTavern && window.SillyTavern.getContext && window.SillyTavern.getContext();
            if (!ctx || !ctx.eventSource) return;
            const es = ctx.eventSource;
            const ev = ctx.event_types || {};
            ['MESSAGE_SENT', 'MESSAGE_RECEIVED', 'GENERATION_STARTED', 'GENERATION_ENDED',
             'GENERATION_STOPPED', 'CHAT_CHANGED', 'SETTINGS_UPDATED'].forEach(name => {
                if (ev[name]) es.on(ev[name], () => push({ t: now(), kind: 'event', event: name }));
            });
        } catch (_) {}
    }

    // ================= 📺 服务器日志小窗 =================
    let consoleWin = null;
    let consoleTimer = null;
    let consolePaused = false;

    function buildConsoleWindow() {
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

        // 关闭
        win.querySelector('.dc-close').onclick = () => {
            clearInterval(consoleTimer); consoleTimer = null;
            win.remove(); consoleWin = null;
        };
        // 暂停/继续
        win.querySelector('.dc-pause').onclick = (e) => {
            consolePaused = !consolePaused;
            e.target.textContent = consolePaused ? '继续' : '暂停';
        };
        // iOS 保活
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
                        navigator.mediaSession.metadata = new MediaMetadata({
                            title: 'SillyTavern 后台保活',
                            artist: 'diag-probe',
                        });
                        navigator.mediaSession.playbackState = 'playing';
                    }
                    e.target.textContent = '保活:开';
                }).catch(err => alert('保活启动失败（需要点一下屏幕解锁播放）: ' + err.message));
            } catch (err) { alert('保活失败: ' + err.message); }
        };
        // 拖拽（PC）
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

        // 自动刷新
        async function refresh() {
            if (consolePaused || !document.body.contains(win)) return;
            try {
                const res = await window.fetch(CONSOLE_URL + '&t=' + Date.now());
                const text = await res.text();
                if (!document.body.contains(win)) return;
                const nearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 60;
                body.textContent = text;
                if (nearBottom) body.scrollTop = body.scrollHeight;
                stat.textContent = '更新于 ' + now();
            } catch (_) { stat.textContent = '拉取失败'; }
        }
        refresh();
        consoleTimer = setInterval(refresh, 2500);
    }

    function toggleConsoleWindow() {
        if (consoleWin) {
            const btn = consoleWin.querySelector('.dc-close');
            if (btn) btn.onclick();
            return;
        }
        buildConsoleWindow();
    }

    // ================= 🔇 iOS 保活：近无声 WAV 生成 =================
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
            v.setInt16(44 + i * 2, Math.round(Math.sin(i * 0.03) * 2), true); // 振幅≈0，人耳不可闻
        }
        const bytes = new Uint8Array(buf);
        let bin = '';
        for (let i = 0; i < bytes.length; i += 0x8000) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        }
        return 'data:audio/wav;base64,' + btoa(bin);
    }

    // ================= 浮动开关按钮（唯一可见元素） =================
    function buildFab() {
        try {
            if (document.getElementById('diag-fab')) return;
            const b = document.createElement('button');
            b.id = 'diag-fab';
            b.textContent = '📺';
            b.title = 'ST 服务器控制台小窗（含 iOS 后台保活）';
            b.style.cssText = 'position:fixed;right:12px;bottom:60px;z-index:99997;width:38px;height:38px;border-radius:50%;border:1px solid rgba(128,128,128,.5);background:rgba(20,40,20,.85);color:#9fd89f;cursor:pointer;font-size:16px;';
            b.onclick = toggleConsoleWindow;
            document.body.appendChild(b);
        } catch (_) {}
    }

    function boot() {
        buildFab();
        push({ t: now(), kind: 'info', note: 'diag-probe v1.3.0 已启动（静默记录+控制台小窗+iOS保活）' });
        hookEvents();
        detectServer();
    }
    if (document.readyState === 'complete' || document.readyState === 'interactive') {
        setTimeout(boot, 1500);
    } else {
        window.addEventListener('load', () => setTimeout(boot, 1500));
    }
})();
