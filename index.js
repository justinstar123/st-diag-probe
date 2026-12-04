'use strict';
/**
 * [diag-probe] 诊断探针 - 前端 v1.1.0
 * 1. 包装 window.fetch：记录酒馆发出的每个 /api 请求（耗时/状态/路径）
 * 2. 钩住酒馆事件：聊天切换、生成开始/结束、保存设置等打时间戳
 * 3. 本地持久化：所有记录实时写入浏览器 localStorage（上限2000条，刷新不丢）
 * 4. 右下角 🩺 浮动按钮：一键导出 diag_log.jsonl；旁边 🗑 一键清空
 * 5. 若检测到服务端插件（/api/plugins/diag/report 存在），自动同步落盘；
 *    未安装则进入本地模式，绝不刷 404
 * 一切失败静默处理，绝不影响酒馆本体运行。
 */
(function () {
    // 防止重复注入
    if (window.__diagProbeInstalled) return;
    window.__diagProbeInstalled = true;

    const LS_KEY = 'diag_probe_log';
    const LS_MAX = 2000;
    const startedAt = new Date().toLocaleString('zh-CN', { hour12: false });
    let serverMode = null; // null=未检测 true=有后端 false=纯本地
    let flushing = false;
    const pending = []; // 仅 serverMode 下使用

    function now() {
        return new Date().toLocaleTimeString('zh-CN', { hour12: false });
    }

    // ---- 本地持久化 ----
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

    // ---- 服务端同步（仅在检测到后端插件时） ----
    function detectServer() {
        try {
            window.fetch('/api/plugins/diag/log?limit=1', { method: 'GET' })
                .then(res => {
                    serverMode = res.ok;
                    push({ t: now(), kind: 'info', note: serverMode ? '检测到服务端插件，记录将同步落盘' : '未检测到服务端插件，进入本地存储模式' });
                })
                .catch(() => { serverMode = false; });
        } catch (_) { serverMode = false; }
    }

    function flushServer() {
        if (serverMode !== true || flushing || pending.length === 0) return;
        flushing = true;
        const batch = pending.splice(0, pending.length);
        try {
            window.fetch('/api/plugins/diag/report', {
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

    // ---- 1. 包装 fetch ----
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

    // ---- 2. 钩酒馆事件 ----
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

    // ---- 3. 浮动按钮（导出/清空） ----
    function buildUI() {
        try {
            if (document.getElementById('diag-probe-fab')) return;
            const wrap = document.createElement('div');
            wrap.id = 'diag-probe-fab';
            wrap.style.cssText = 'position:fixed;right:12px;bottom:60px;z-index:99999;display:flex;flex-direction:column;gap:6px;font-size:12px;';
            const exportBtn = document.createElement('button');
            exportBtn.textContent = '🩺';
            exportBtn.title = '诊断探针：导出日志（diag_log.jsonl）';
            exportBtn.style.cssText = 'width:34px;height:34px;border-radius:50%;border:1px solid rgba(128,128,128,.5);background:rgba(30,30,30,.85);color:#fff;cursor:pointer;font-size:15px;';
            exportBtn.onclick = function () {
                try {
                    const list = lsRead();
                    const lines = list.map(o => JSON.stringify(o)).join('\n');
                    const blob = new Blob([lines || '(无记录)'], { type: 'application/jsonl' });
                    const a = document.createElement('a');
                    a.href = URL.createObjectURL(blob);
                    a.download = 'diag_log.jsonl';
                    a.click();
                    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
                } catch (e) { alert('导出失败: ' + e.message); }
            };
            const clearBtn = document.createElement('button');
            clearBtn.textContent = '🗑';
            clearBtn.title = '诊断探针：清空本地记录';
            clearBtn.style.cssText = exportBtn.style.cssText + 'font-size:13px;';
            clearBtn.onclick = function () {
                if (confirm('清空诊断探针的本地记录？')) lsWrite([]);
            };
            wrap.appendChild(exportBtn);
            wrap.appendChild(clearBtn);
            document.body.appendChild(wrap);
        } catch (_) {}
    }

    // ---- 启动 ----
    function boot() {
        buildUI();
        push({ t: now(), kind: 'info', note: 'diag-probe v1.1.0 已启动（本地持久化模式）' });
        hookEvents();
        detectServer();
    }
    if (document.readyState === 'complete' || document.readyState === 'interactive') {
        setTimeout(boot, 1500);
    } else {
        window.addEventListener('load', () => setTimeout(boot, 1500));
    }
})();
