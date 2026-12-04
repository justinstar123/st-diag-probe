'use strict';
/**
 * [diag] 诊断探针 - 后端接收器
 * 接收前端探针上报的动作记录，写入 C:\SillyTavern\diag_log.jsonl
 * 同时提供 GET /api/plugins/diag/log?limit=100 直接查看最近记录
 */
const fs = require('fs');
const path = require('path');
const express = require('express');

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

async function init(router) {
    const json = express.json({ limit: '2mb' });

    // 前端探针批量上报
    router.post('/report', json, (req, res) => {
        const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
        for (const it of items) {
            if (it && typeof it === 'object') appendLine(it);
        }
        res.json({ ok: true, logged: items.length });
    });

    // 直接查看最近 N 条：浏览器打开 /api/plugins/diag/log?limit=100
    router.get('/log', (req, res) => {
        const n = Math.min(parseInt(req.query.limit, 10) || 100, 1000);
        let text = '(diag_log.jsonl 不存在，暂无记录)';
        try {
            if (fs.existsSync(LOG_PATH)) {
                const lines = fs.readFileSync(LOG_PATH, 'utf8').trim().split('\n');
                text = lines.slice(-n).join('\n');
            }
        } catch (e) { text = '(读取失败: ' + e.message + ')'; }
        res.type('text/plain; charset=utf-8').send(text);
    });

    console.log('[diag] 诊断探针后端已加载。日志文件: diag_log.jsonl | 查看: /api/plugins/diag/log?limit=100');
    return Promise.resolve();
}

async function exit() { return Promise.resolve(); }

module.exports = {
    init,
    exit,
    info: {
        id: 'diag',
        name: '诊断探针',
        description: '记录酒馆全部动作耗时与结果，用于排查卡顿。数据写入 diag_log.jsonl，可用 /api/plugins/diag/log 查看。',
    },
};
