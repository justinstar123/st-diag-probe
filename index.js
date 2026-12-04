'use strict';
/**
 * [diag-probe] 诊断探针 - 前端 v1.2.0（全程静默版）
 * 1. 包装 window.fetch：记录酒馆发出的每个 /api 请求（耗时/状态/路径）
 * 2. 钩住酒馆事件：聊天切换、生成开始/结束、保存设置等打时间戳
 * 3. 本地持久化兜底：localStorage（上限2000条），刷新不丢
 * 4. 检测到服务端插件时自动同步落盘（带访问密钥）；未检测到则纯本地，绝不刷 404
 * 5. 无任何界面元素——全静默，分析者直接远程读取服务端日志
 */
(function () {
    if (window.__diagProbeInstalled) return;
    window.__diagProbeInstalled = true;

    const LS_KEY = 'diag_probe_log';
    const LS_MAX = 2000;
    const REPORT_URL = '/api/plugins/diag/report?key=diag6666';
    const DETECT_URL = '/api/plugins/diag/log?limit=1&key=diag6666';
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
            }).catch(() => {
                pending.unshift(...batch);
                flushing = false;
            });
        } catch (_) {
            pending.unshift(...batch);
            flushing = false;
        }
    }
    setInterval(flushServer, 5000);

    const origFetch = window.fetch;
    window.fetch = async function (...args) {
        let url = '';
        try { url = (args[0] instanceof Request) ? args[0].url : String(args[0]); } catch (_) {}
        const isApi = url && url.indexOf('/api/') !== -1
            && url.indexOf('/api/plugins/diag/report') === -1
            && url.indexOf('/api/plugins/diag/log') === -1;
        if (!isApi) return origFetch.apply(this, args);

        const t0 = performance.now();
        try {
            const res = await origFetch.apply(this, args);
            push({
                t: now(),
                kind: 'fetch',
                ms: Math.round(performance.now() - t0),
                status: res.status,
                method: (args[1] && args[1].method) || 'GET',
                url: url.split('?')[0],
            });
            return res;
        } catch (err) {
            push({
                t: now(),
                kind: 'fetch',
                ms: Math.round(performance.now() - t0),
                status: 'NETWORK_ERR',
                method: (args[1] && args[1].method) || 'GET',
                url: url.split('?')[0],
            });
            throw err;
        }
    };

    function hookEvents() {
        try {
            const ctx = window.SillyTavern && window.SillyTavern.getContext && window.SillyTavern.getContext();
            if (!ctx || !ctx.eventSource) return;
            const es = ctx.eventSource;
            const ev = ctx.event_types || {};
            const mark = (name) => {
                if (ev[name]) es.on(ev[name], () => push({ t: now(), kind: 'event', event: name }));
            };
            ['MESSAGE_SENT', 'MESSAGE_RECEIVED', 'GENERATION_STARTED', 'GENERATION_ENDED',
             'GENERATION_STOPPED', 'CHAT_CHANGED', 'SETTINGS_UPDATED', 'CHARACTER_MESSAGE_RENDERED',
             'USER_MESSAGE_RENDERED'].forEach(mark);
            push({ t: now(), kind: 'info', note: '事件钩子已安装' });
        } catch (e) {
            push({ t: now(), kind: 'info', note: '事件钩子安装失败(不影响fetch记录): ' + e.message });
        }
    }

    function boot() {
        push({ t: now(), kind: 'info', note: 'diag-probe v1.2.0 已启动（全程静默模式）' });
        hookEvents();
        detectServer();
    }
    if (document.readyState === 'complete' || document.readyState === 'interactive') {
        setTimeout(boot, 1500);
    } else {
        window.addEventListener('load', () => setTimeout(boot, 1500));
    }
})();
