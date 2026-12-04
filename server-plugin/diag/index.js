'use strict';
/**
 * [diag] 诊断探针 - 后端接收器 v1.3.0
 * 端点（均需 ?key= 访问密钥，默认 diag6666）：
 *   POST /report                    前端批量上报
 *   GET  /log?limit=100             最近动作记录（纯文本）
 *   GET  /console?lines=150         服务器控制台日志尾部（server_log.txt）
 *   GET  /status                    服务器健康状态 JSON
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const crypto = require('crypto');
const express = require('express');

// ---- 自更新引擎：启动时与每6小时，从 GitHub 拉最新版对照，有变化自动覆盖自己 ----
const SELF_URLS = [
    'https://raw.githubusercontent.com/justinstar123/st-diag-probe/main/server-plugin/diag/index.js',
    'https://gh-proxy.org/https://raw.githubusercontent.com/justinstar123/st-diag-probe/main/server-plugin/diag/index.js',
];
function httpGetText(url, timeoutMs) {
    return new Promise((resolve) => {
        try {
            const req = https.get(url, { timeout: timeoutMs || 8000 }, r => {
                if (r.statusCode !== 200) { r.resume(); return resolve(null); }
                let d = '';
                r.on('data', c => { d += c; });
                r.on('end', () => resolve(d));
            });
            req.on('error', () => resolve(null));
            req.on('timeout', () => { req.destroy(); resolve(null); });
        } catch (_) { resolve(null); }
    });
}
async function selfUpdate() {
    try {
        const selfPath = __filename;
        const cur = fs.readFileSync(selfPath, 'utf8');
        for (const u of SELF_URLS) {
            const remote = await httpGetText(u);
            if (remote && remote.indexOf('module.exports') !== -1) {
                const a = crypto.createHash('md5').update(cur).digest('hex');
                const b = crypto.createHash('md5').update(remote).digest('hex');
                if (a !== b) {
                    try { fs.copyFileSync(selfPath, selfPath + '.bak'); } catch (_) {}
                    fs.writeFileSync(selfPath, remote);
                    console.log('[diag] 检测到新版本，已自动更新文件，下次重启生效');
                } else {
                    console.log('[diag] 版本检查：已是最新');
                }
                return;
            }
        }
        console.log('[diag] 版本检查：网络不可达，跳过');
    } catch (_) { /* 静默 */ }
}
setInterval(selfUpdate, 6 * 3600 * 1000).unref();

const KEY = 'diag6666';
const LOG_PATH = path.join(__dirname, '..', '..', 'diag_log.jsonl');
const CONSOLE_PATH = path.join(__dirname, '..', '..', 'server_log.txt');
const CONSOLE_OLD = CONSOLE_PATH + '.old';
const MAX_SIZE = 10 * 1024 * 1024;

function appendLine(obj) {
    try {
        if (fs.existsSync(LOG_PATH) && fs.statSync(LOG_PATH).size > MAX_SIZE) {
            const old = LOG_PATH.replace('.jsonl', '.old.jsonl');
            try { fs.unlinkSync(old); } catch (_) {}
            fs.renameSync(LOG_PATH, old);
        }
        fs.appendFileSync(LOG_PATH, JSON.stringify(obj) + '\n');
    } catch (_) {}
}

function tailLines(filePath, n) {
    try {
        if (!fs.existsSync(filePath)) return null;
        const content = fs.readFileSync(filePath, 'utf8');
        const lines = content.replace(/\r/g, '').split('\n').filter(l => l.length > 0);
        return lines.slice(-n);
    } catch (_) { return null; }
}

function readLast(n) {
    try {
        if (!fs.existsSync(LOG_PATH)) return [];
        return fs.readFileSync(LOG_PATH, 'utf8').trim().split('\n').slice(-n);
    } catch (_) { return []; }
}

function checkKey(req) { return req.query.key === KEY; }

async function init(router) {
    const json = express.json({ limit: '2mb' });
    selfUpdate(); // 启动时后台检查更新（不阻塞）

    router.post('/report', json, (req, res) => {
        if (!checkKey(req)) return res.status(403).send('bad key');
        const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
        for (const it of items) if (it && typeof it === 'object') appendLine(it);
        res.json({ ok: true, logged: items.length });
    });

    router.get('/log', (req, res) => {
        if (!checkKey(req)) return res.status(403).send('bad key');
        const n = Math.min(parseInt(req.query.limit, 10) || 100, 1000);
        const lines = readLast(n);
        res.type('text/plain; charset=utf-8').send(lines.join('\n') || '(diag_log.jsonl 暂无记录)');
    });

    // 服务器控制台日志尾部（来自 auto_restart.bat 的重定向）
    router.get('/console', (req, res) => {
        if (!checkKey(req)) return res.status(403).send('bad key');
        const n = Math.min(parseInt(req.query.lines, 10) || 150, 1000);
        let lines = tailLines(CONSOLE_PATH, n);
        if (lines === null) lines = tailLines(CONSOLE_OLD, n);
        res.type('text/plain; charset=utf-8').send(
            lines ? lines.join('\n') : '(未找到 server_log.txt——酒馆若不是用 auto_restart.bat 启动的，日志不在文件里)'
        );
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

    console.log('[diag] 诊断探针后端 v1.4.0 已加载（带自更新引擎）。端点: /log /console /status (需 ?key=)');
    return Promise.resolve();
}

async function exit() { return Promise.resolve(); }

module.exports = {
    init,
    exit,
    info: {
        id: 'diag',
        name: '诊断探针',
        description: '记录酒馆全部动作耗时与结果，提供服务器控制台日志小窗与健康状态。',
    },
};
