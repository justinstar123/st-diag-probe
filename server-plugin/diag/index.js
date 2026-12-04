'use strict';
/**
 * [diag] 诊断探针 - 后端接收器 v1.2.0
 * 接收前端探针上报的动作记录，写入 C:\SillyTavern\diag_log.jsonl
 * 路由（均需 ?key= 访问密钥，默认 diag6666，可在下方 KEY 常量修改）：
 *   POST /api/plugins/diag/report?key=...  前端批量上报
 *   GET  /api/plugins/diag/log?limit=100&key=...   最近记录（纯文本）
 *   GET  /api/plugins/diag/status?key=...          服务器健康状态 JSON（内存/运行时长/慢请求汇总）
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const express = require('express');

const KEY = 'diag6666'; // ← 想换访问密钥就改这里
const LOG_PATH = path.join(__dirname, '..', '..', 'diag_log.jsonl');
const MAX_SIZE = 10 * 1024 * 1024; // 10MB 轮换

function appendLine(obj) {
    try {
        if (fs.existsSync(LOG_PATH) && fs.statSync(LOG_PATH).size > MAX_SIZE) {
            const old = LOG_PATH.replace('.jsonl', '.old.jsonl');
            try { fs.unlinkSync(old); } catch (_) {}
            fs.renameSync(LOG_PATH, old);
        }
        fs.appendFileSync(LOG_PATH, JSON.stringify(obj) + '\n');
    } catch (_) { /* 静默，绝不影响酒馆 */ }
}

function readLast(n) {
    try {
        if (!fs.existsSync(LOG_PATH)) return [];
        const lines = fs.readFileSync(LOG_PATH, 'utf8').trim().split('\n');
        return lines.slice(-n);
    } catch (_) { return []; }
}

function checkKey(req) {
    return req.query.key === KEY;
}

async function init(router) {
    const json = express.json({ limit: '2mb' });

    router.post('/report', json, (req, res) => {
        if (!checkKey(req)) return res.status(403).send('bad key');
        const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
        for (const it of items) {
            if (it && typeof it === 'object') appendLine(it);
        }
        res.json({ ok: true, logged: items.length });
    });

    router.get('/log', (req, res) => {
        if (!checkKey(req)) return res.status(403).send('bad key');
        const n = Math.min(parseInt(req.query.limit, 10) || 100, 1000);
        const lines = readLast(n);
        res.type('text/plain; charset=utf-8').send(lines.join('\n') || '(diag_log.jsonl 暂无记录)');
    });

    router.get('/status', (req, res) => {
        if (!checkKey(req)) return res.status(403).send('bad key');
        const mem = process.memoryUsage();
        const all = readLast(1000);
        const slow = all.filter(l => {
            try { const o = JSON.parse(l); return o.kind === 'fetch' && o.ms >= 1000; } catch (_) { return false; }
        }).slice(-10);
        const errors = all.filter(l => {
            try { const o = JSON.parse(l); return o.kind === 'fetch' && (o.status >= 400 || o.status === 'NETWORK_ERR'); } catch (_) { return false; }
        }).slice(-10);
        res.json({
            uptime_hours: Math.round(process.uptime() / 360) / 10,
            memory_MB: Math.round(mem.rss / 1024 / 1024),
            heap_MB: Math.round(mem.heapUsed / 1024 / 1024),
            os_uptime_h: Math.round(os.uptime() / 360) / 10,
            total_log_lines: all.length,
            recent_slow_requests: slow,
            recent_errors: errors,
        });
    });

    console.log('[diag] 诊断探针后端 v1.2.0 已加载。日志: diag_log.jsonl | 端点: /log /status (需 ?key=)');
    return Promise.resolve();
}

async function exit() { return Promise.resolve(); }

module.exports = {
    init,
    exit,
    info: {
        id: 'diag',
        name: '诊断探针',
        description: '记录酒馆全部动作耗时与结果，用于排查卡顿。数据写入 diag_log.jsonl。',
    },
};
