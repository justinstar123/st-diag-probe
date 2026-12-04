'use strict';
/**
 * [diag-probe] 诊断探针 - 前端
 * 1. 包装 window.fetch：记录酒馆发出的每个 /api 请求（耗时/状态/路径）
 * 2. 钩住酒馆事件：聊天切换、生成开始/结束、保存设置等打时间戳
 * 3. 缓冲攒批，每 5 秒上报到 /api/plugins/diag/report（由后端插件落盘）
 * 一切失败静默处理，绝不影响酒馆本体运行。
 */
(function () {
    // 防止重复注入
    if (window.__diagProbeInstalled) return;
    window.__diagProbeInstalled = true;

    const buffer = [];
    const startedAt = new Date().toLocaleString('zh-CN', { hour12: false });
    let flushing = false;

    function now() {
        return new Date().toLocaleTimeString('zh-CN', { hour12: false });
    }

    function push(entry) {
        try {
            entry.src = 'fe';
            entry.since = startedAt;
            buffer.push(entry);
            // 缓冲上限保护
            if (buffer.length > 600) buffer.splice(0, buffer.length - 600);
        } catch (_) {}
    }

    function flush() {
        if (flushing || buffer.length === 0) return;
        flushing = true;
        const batch = buffer.splice(0, buffer.length);
        try {
            window.fetch('/api/plugins/diag/report', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ items: batch }),
            }).then(() => { flushing = false; }).catch(() => {
                // 上报失败就把数据塞回去，下次再试
                buffer.unshift(...batch);
                flushing = false;
            });
        } catch (_) {
            buffer.unshift(...batch);
            flushing = false;
        }
    }
    setInterval(flush, 5000);

    // ---- 1. 包装 fetch，记录所有 /api 请求 ----
    const origFetch = window.fetch;
    window.fetch = async function (...args) {
        let url = '';
        try { url = (args[0] instanceof Request) ? args[0].url : String(args[0]); } catch (_) {}
        const isApi = url && url.indexOf('/api/') !== -1 && url.indexOf('/api/plugins/diag/report') === -1;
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

    // ---- 2. 钩酒馆事件（有就记，没有就跳过）----
    function hookEvents() {
        try {
            const ctx = window.SillyTavern && window.SillyTavern.getContext && window.SillyTavern.getContext();
            if (!ctx || !ctx.eventSource) return;
            const es = ctx.eventSource;
            const ev = ctx.event_types || {};
            const mark = (name) => {
                if (ev[name]) {
                    es.on(ev[name], () => push({ t: now(), kind: 'event', event: name }));
                }
            };
            ['MESSAGE_SENT', 'MESSAGE_RECEIVED', 'GENERATION_STARTED', 'GENERATION_ENDED',
             'GENERATION_STOPPED', 'CHAT_CHANGED', 'SETTINGS_UPDATED', 'CHARACTER_MESSAGE_RENDERED',
             'USER_MESSAGE_RENDERED'].forEach(mark);
            push({ t: now(), kind: 'info', note: 'diag-probe 事件钩子已安装' });
        } catch (e) {
            push({ t: now(), kind: 'info', note: '事件钩子安装失败(不影响fetch记录): ' + e.message });
        }
    }

    // 等页面就绪再装钩子
    function boot() {
        push({ t: now(), kind: 'info', note: 'diag-probe 已启动(前端探针 v1.0.0)' });
        hookEvents();
    }
    if (document.readyState === 'complete' || document.readyState === 'interactive') {
        setTimeout(boot, 1500);
    } else {
        window.addEventListener('load', () => setTimeout(boot, 1500));
    }
})();
