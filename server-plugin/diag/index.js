'use strict';
/**
 * [diag] 诊断探针 - 后端接收器 v1.6.0
 * 端点（均需 ?key= 访问密钥，默认 diag6666）：
 *   POST /report                    前端批量上报
 *   GET  /log?limit=100             最近动作记录（纯文本）
 *   GET  /console?lines=150         服务器控制台日志尾部（server_log.txt）
 *   GET  /restart                   触发计划任务「SillyTavern每日重启」
 *   GET  /status                    服务器健康状态 JSON
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const https = require('https');
const crypto = require('crypto');
const express = require('express');
const { spawn, execFile } = require('child_process');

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
// 下载 https 文件到本地（跟随重定向，最多 5 跳；用于远程安装后端插件）
function httpDownload(url, destFile, depth) {
    return new Promise((resolve, reject) => {
        if ((depth || 0) > 5) return reject(new Error('重定向过多'));
        let u;
        try { u = new URL(url); } catch (_) { return reject(new Error('URL 不合法')); }
        if (u.protocol !== 'https:') return reject(new Error('只支持 https'));
        let req;
        try {
            req = https.get(url, { timeout: 60000, headers: { 'User-Agent': 'diag-plugin-installer' } }, r => {
                if ([301, 302, 303, 307, 308].indexOf(r.statusCode) !== -1 && r.headers.location) {
                    r.resume();
                    let next;
                    try { next = new URL(r.headers.location, url).toString(); } catch (_) { return reject(new Error('重定向地址不合法')); }
                    return httpDownload(next, destFile, (depth || 0) + 1).then(resolve, reject);
                }
                if (r.statusCode !== 200) { r.resume(); return reject(new Error('HTTP ' + r.statusCode)); }
                const ws = fs.createWriteStream(destFile);
                r.on('error', reject);
                ws.on('error', reject);
                ws.on('finish', () => resolve());
                r.pipe(ws);
            });
        } catch (e) { return reject(e); }
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(new Error('下载超时')); });
    });
}
// 递归拷贝目录（不依赖 fs.cpSync，兼容旧 Node）
function copyDirRecursive(src, dst) {
    fs.mkdirSync(dst, { recursive: true });
    for (const name of fs.readdirSync(src)) {
        const s = path.join(src, name), d = path.join(dst, name);
        const st = fs.lstatSync(s);
        if (st.isDirectory()) copyDirRecursive(s, d);
        else if (st.isFile()) fs.copyFileSync(s, d);
    }
}
async function selfUpdate() {
    try {
        const selfPath = __filename;
        const cur = fs.readFileSync(selfPath, 'utf8');
        for (const u of SELF_URLS) {
            const remote = await httpGetText(u);
            if (remote && remote.indexOf('module.exports') !== -1) {
                const norm = (x) => String(x || '').replace(/\r\n/g, '\n');
                const a = crypto.createHash('md5').update(norm(cur)).digest('hex');
                const b = crypto.createHash('md5').update(norm(remote)).digest('hex');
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
const SERVER_VERSION = '1.7.13';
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

// ---- Bark 推送：AI 回复完成时给手机发通知 ----
const BARK_PATH = path.join(__dirname, 'bark.json');
let lastBarkAt = 0;
function readBark() {
    try { return JSON.parse(fs.readFileSync(BARK_PATH, 'utf8')) || {}; } catch (_) { return {}; }
}
function saveBark(o) {
    try { fs.writeFileSync(BARK_PATH, JSON.stringify(o, null, 2)); } catch (_) {}
}
// 把用户粘贴的各种 Bark 写法统一成 https://api.day.app/KEY
// （App 里复制出来常带 /title/body?group=... 之类，必须剥掉）
function barkBase(u) {
    try {
        const s = String(u || '').trim();
        if (!s) return '';
        const x = new URL(s);
        const parts = x.pathname.split('/').filter(Boolean);
        if (!parts.length) return '';
        return x.origin + '/' + parts[0];
    } catch (_) { return ''; }
}
// 从保存的地址里取出用户自己写的参数（?sound=none&icon=... 等），发推送时自动带上
function barkUserParams(u) {
    try {
        const s = String(u || '').trim();
        if (!s) return null;
        const x = new URL(s);
        return x.search ? x.searchParams : null;
    } catch (_) { return null; }
}
function sendBark(title, body, force) {
    return new Promise((resolve) => {
        const conf = readBark();
        const base = barkBase(conf.url);
        if (!base) return resolve({ ok: false, reason: 'no-url' });
        const t = Date.now();
        if (!force && t - lastBarkAt < 15000) return resolve({ ok: false, reason: 'throttled' });
        lastBarkAt = t;
        // 默认：静音、分组 st；用户在地址里写的参数优先（?sound=alarm&icon=... 会覆盖默认）
        // 注意：Bark 内置铃声表里静音文件叫 silence.caf，参数要传 sound=silence（传 none 会被当成未知铃声可能回退默认响铃）
        const qs = new URLSearchParams();
        qs.set('group', 'st');
        qs.set('sound', 'silence');
        const up = barkUserParams(conf.url);
        if (up) up.forEach((v, k) => { if (k) qs.set(k, v); });
        const url = base + '/' + encodeURIComponent(title) + '/' + encodeURIComponent(body) + '?' + qs.toString();
        try {
            const lib = url.indexOf('https:') === 0 ? https : require('http');
            const req = lib.get(url, { timeout: 8000 }, r => {
                let d = '';
                r.on('data', c => { d += c; });
                r.on('end', () => resolve({ ok: r.statusCode === 200, status: r.statusCode, body: String(d).slice(0, 300) }));
            });
            req.on('error', e => resolve({ ok: false, error: String(e && e.message) }));
            req.on('timeout', () => { try { req.destroy(); } catch (_) {} resolve({ ok: false, error: 'timeout' }); });
        } catch (e) { resolve({ ok: false, error: String(e && e.message) }); }
    });
}


// ---- 服务端完成检测：盯 server_log.txt 的 Streaming request 起止 ----
// 好处：完全不需要浏览器/页面活着，锁屏、杀掉 Safari 也能推送
const WATCH = { pos: 0, pending: '', inflight: [], lastPush: 0, abortSeen: false, doneTimer: null, lastAliveAt: 0, lastDoneBarkAt: 0 };
function watchConsoleStart() {
    try {
        WATCH.pos = fs.existsSync(CONSOLE_PATH) ? fs.statSync(CONSOLE_PATH).size : 0;
    } catch (_) { WATCH.pos = 0; }
    WATCH.pending = '';
    setInterval(watchConsoleTick, 2000).unref();
}
function hhmmss() {
    try { return new Date().toTimeString().slice(0, 8); } catch (_) { return ''; }
}
// 完成通知也做"静默确认"：流式结束后等 7 秒，期间若又冒出新的流式请求（百宝库分段续写）就取消
function cancelDoneBark() {
    if (WATCH.doneTimer) { try { clearTimeout(WATCH.doneTimer); } catch (_) {} WATCH.doneTimer = null; }
}
function scheduleDoneBark() {
    cancelDoneBark();
    WATCH.doneTimer = setTimeout(() => {
        WATCH.doneTimer = null;
        if (WATCH.inflight.length) return;
        const now = Date.now();
        // 页面还活着（25 秒内有心跳）：完成推送交给前端在"真正写入聊天"后发，避免抢跑/与前端重复
        if (now - WATCH.lastAliveAt < 25000) return;
        // 同一次完成已经推过（前端或上一轮服务端）：不重复推
        if (now - WATCH.lastDoneBarkAt < 120000) return;
        if (now - WATCH.lastPush < 15000) return;
        WATCH.lastPush = now;
        WATCH.lastDoneBarkAt = now;
        sendBark('✓ AI任务后台已完成', '酒馆的回复已生成完成，去看看吧', true);
    }, 7000);
    try { if (WATCH.doneTimer.unref) WATCH.doneTimer.unref(); } catch (_) {}
}
function watchConsoleTick() {
    try {
        if (!fs.existsSync(CONSOLE_PATH)) { WATCH.pos = 0; WATCH.pending = ''; return; }
        const st = fs.statSync(CONSOLE_PATH);
        if (st.size < WATCH.pos) { WATCH.pos = 0; WATCH.pending = ''; }   // 日志轮转，从头发
        if (st.size === WATCH.pos) return;
        const fd = fs.openSync(CONSOLE_PATH, 'r');
        const len = st.size - WATCH.pos;
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, WATCH.pos);
        fs.closeSync(fd);
        WATCH.pos = st.size;
        // 只处理"到换行为止"的完整行；末尾半行留到下次再拼（否则刚好被截断的关键字会永远漏掉）
        let text = WATCH.pending + buf.toString('utf8');
        const cut = text.lastIndexOf('\n');
        if (cut === -1) {
            if (text.length > 200000) text = text.slice(-200000);
            WATCH.pending = text;
            return;
        }
        WATCH.pending = text.slice(cut + 1);
        if (WATCH.pending.length > 200000) WATCH.pending = WATCH.pending.slice(-200000);
        const lines = text.slice(0, cut).split(/\r?\n/);
        for (const line of lines) {
            if (line.indexOf('Streaming request in progress') !== -1) {
                WATCH.inflight.push(Date.now());
                WATCH.abortSeen = false;
                cancelDoneBark();   // 新一轮来了，之前的"完成"不算
                appendLine({ t: hhmmss(), kind: 'srv', note: '上游已响应，开始流式输出' });
            } else if (line.indexOf('Streaming request finished') !== -1) {
                if (WATCH.inflight.length) WATCH.inflight.shift();
                appendLine({ t: hhmmss(), kind: 'srv', note: '流式输出结束' });
                if (WATCH.inflight.length === 0) {
                    const aborted = WATCH.abortSeen || /aborted|AbortError|Fetch is aborted/i.test(line);
                    if (!aborted) scheduleDoneBark();
                }
            } else if (line.indexOf('Streaming request failed with status') !== -1) {
                // 上游报错：ST 不会打印 finished，计数要一起减，否则后面永远等不到"全部结束"
                if (WATCH.inflight.length) WATCH.inflight.shift();
                cancelDoneBark();
                const m = /failed with status (\d{3})/.exec(line);
                const code = m ? m[1] : '';
                const detail = line.replace(/^.*?:\s*/, '').replace(/\s+/g, ' ').trim().slice(0, 140);
                appendLine({ t: hhmmss(), kind: 'srv', note: '上游报错 ' + code + ' ' + detail });
                sendBark('✗ 生成失败' + (code ? ' ' + code : ''), detail || '上游接口报错，别等了');
            } else if (/aborted|AbortError|Fetch is aborted/i.test(line)) {
                WATCH.abortSeen = true;
            }
        }
        // 兜底：某些异常结束永远不会有 finished，超 15 分钟的进行中记录自动作废
        const nowT = Date.now();
        if (WATCH.inflight.length) WATCH.inflight = WATCH.inflight.filter(t => nowT - t < 900000);
    } catch (_) {}
}
async function init(router) {
    const json = express.json({ limit: '2mb' });
    selfUpdate(); // 启动时后台检查更新（不阻塞）
    watchConsoleStart(); // 服务端日志监听：不依赖浏览器判断生成完成

    router.post('/report', json, (req, res) => {
        if (!checkKey(req)) return res.status(403).send('bad key');
        const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
        WATCH.lastAliveAt = Date.now();   // 前端有上报也算在线
        for (const it of items) {
            if (!it || typeof it !== 'object') continue;
            appendLine(it);
            // AI 回复真正完成 → 手机 Bark 推送
            // 只认前端 notifyDone 发的"带标记"的完成事件（bark:true 或旧版 note='AI任务后台已完成'），
            // ST 每轮结束的普通 GENERATION_ENDED 事件不再推送（否则一轮多推/与前端重复）
            if (it.kind === 'event' && it.event === 'GENERATION_ENDED' && (it.bark === true || it.note === 'AI任务后台已完成')) {
                const nowP = Date.now();
                const gs = Number(it.genStart) || 0;
                // 同一次生成，服务端(页面不在线时)已经推过 → 前端补来的完成事件不再重复推
                if (!(gs && WATCH.lastDoneBarkAt && WATCH.lastDoneBarkAt >= gs)) {
                    WATCH.lastDoneBarkAt = nowP;
                    const t = it.note ? ('✓ ' + it.note) : '✓ AI任务后台已完成';
                    sendBark(t, '酒馆的回复已生成完成，去看看吧');
                }
            }
            // 上游接口报错（HTTP 仍是 200，只是响应内容里带了报错）→ 立刻推一条，别让人干等
            if (it.kind === 'fail') {
                const t = (it.sm ? ('✗ 生成失败 ' + it.sm) : '✗ 生成失败');
                sendBark(t, it.note || '上游接口报错，别等了');
            }
        }
        res.json({ ok: true, logged: items.length });
    });

    // Bark 推送配置：GET 查状态，POST 保存（可带 test 立即发一条测试）
    router.get('/bark', (req, res) => {
        if (!checkKey(req)) return res.status(403).send('bad key');
        const c = readBark();
        const url = String(c.url || '').trim();
        res.json({ configured: !!url, url });   // 回传地址，前端自动回填，不用每次重填
    });
    router.post('/bark', json, async (req, res) => {
        if (!checkKey(req)) return res.status(403).send('bad key');
        const raw = String((req.body && req.body.url) || '').trim();
        const base = barkBase(raw);          // 统一剥成 https://api.day.app/KEY
        saveBark({ url: base });
        let result = null;
        if (req.body && req.body.test && base) {
            result = await sendBark('✓ Bark 已接通', '以后 AI 回复完成会推送到这里', true);
        }
        res.json({ ok: true, configured: !!base, base, result });
    });

    // 前端在线心跳：页面活着时每 10 秒打一次，后端据此把"完成推送"交给前端（防抢跑/防重复）
    const doAlive = (req, res) => {
        if (!checkKey(req)) return res.status(403).send('bad key');
        WATCH.lastAliveAt = Date.now();
        res.json({ ok: true, server_version: SERVER_VERSION });
    };
    router.get('/alive', doAlive);
    router.post('/alive', doAlive);

    // 手动拉取新版后端：只下载覆盖磁盘文件、不重启；下载完点一次「重启酒馆」即可加载新版
    const doUpdate = async (req, res) => {
        if (!checkKey(req)) return res.status(403).send('bad key');
        try {
            let remote = null;
            for (const u of SELF_URLS) {
                const r = await httpGetText(u, 12000);
                if (r && r.indexOf('module.exports') !== -1) { remote = r; break; }
            }
            if (!remote) return res.json({ ok: false, updated: false, msg: 'GitHub 不可达，下载失败' });
            const selfPath = __filename;
            let cur = '';
            try { cur = fs.readFileSync(selfPath, 'utf8'); } catch (_) {}
            const norm = (x) => String(x || '').replace(/\r\n/g, '\n');
            const mv = /SERVER_VERSION\s*=\s*'([^']+)'/.exec(remote);
            const remoteVersion = mv ? mv[1] : '';
            if (norm(cur) === norm(remote)) {
                return res.json({ ok: true, updated: false, runningVersion: SERVER_VERSION, remoteVersion: remoteVersion, msg: '已是最新' });
            }
            try { fs.copyFileSync(selfPath, selfPath + '.bak'); } catch (_) {}
            fs.writeFileSync(selfPath, remote);
            return res.json({ ok: true, updated: true, runningVersion: SERVER_VERSION, remoteVersion: remoteVersion, needRestart: true, msg: '已下载 v' + (remoteVersion || '?') + '，重启一次后生效' });
        } catch (e) {
            return res.json({ ok: false, updated: false, msg: String((e && e.message) || e) });
        }
    };
    router.get('/update', doUpdate);
    router.post('/update', doUpdate);

    // 远程安装/更新一个酒馆后端插件：从 GitHub 下 zip → PowerShell 解压 → 拷到 C:/SillyTavern/plugins/<dir>（重启后生效）
    // 用法：/install-plugin?key=diag6666&dir=st-iphonie-companion&zip=<https地址,可用逗号写多个候选>
    const doInstallPlugin = async (req, res) => {
        if (!checkKey(req)) return res.status(403).send('bad key');
        const dir = String(req.query.dir || '').replace(/[^A-Za-z0-9_.-]/g, '');
        const urls = String(req.query.zip || '').split(',').map(s => s.trim()).filter(u => /^https:\/\//.test(u));
        if (!dir || dir === '.' || dir === '..' || !urls.length) return res.status(400).json({ ok: false, msg: '参数不对：需要 dir 与 zip=https://...' });
        const pluginsDir = path.resolve(__dirname, '..', '..', 'plugins');
        const target = path.join(pluginsDir, dir);
        const stamp = Date.now();
        const tmpBase = path.join(os.tmpdir(), 'diag-install-' + stamp);
        try {
            fs.mkdirSync(tmpBase, { recursive: true });
            const zipPath = path.join(tmpBase, 'pkg.zip');
            let downloaded = false, lastErr = '';
            for (const u of urls) {
                try {
                    try { fs.unlinkSync(zipPath); } catch (_) {}
                    await httpDownload(u, zipPath, 0);
                    const st = fs.statSync(zipPath);
                    if (st.size > 1000) { downloaded = true; break; }
                    lastErr = '文件过小(' + st.size + '字节)';
                } catch (e) { lastErr = String((e && e.message) || e); }
            }
            if (!downloaded) return res.json({ ok: false, msg: '下载失败：' + lastErr });
            const unzDir = path.join(tmpBase, 'unz');
            const ps = "Expand-Archive -LiteralPath '" + zipPath.replace(/'/g, "''") + "' -DestinationPath '" + unzDir.replace(/'/g, "''") + "' -Force";
            await new Promise((resolve, reject) => {
                execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 90000, windowsHide: true }, (err, so, se) => {
                    if (err) reject(new Error('解压失败: ' + String(se || err.message || '').slice(0, 300))); else resolve();
                });
            });
            const tops = fs.readdirSync(unzDir).filter(n => { try { return fs.statSync(path.join(unzDir, n)).isDirectory(); } catch (_) { return false; } });
            if (!tops.length) return res.json({ ok: false, msg: 'zip 里没有目录' });
            const srcDir = path.join(unzDir, tops[0]);
            let backup = '';
            if (fs.existsSync(target)) {
                backup = target + '.bak-' + stamp;
                try { fs.renameSync(target, backup); } catch (_) { try { fs.rmSync(target, { recursive: true, force: true }); backup = ''; } catch (_) {} }
            }
            copyDirRecursive(srcDir, target);
            let version = '';
            try { version = JSON.parse(fs.readFileSync(path.join(target, 'manifest.json'), 'utf8')).version || ''; } catch (_) {}
            const hasIndex = fs.existsSync(path.join(target, 'index.js'));
            console.log('[diag] 插件已安装: ' + target + ' v' + version + (backup ? '（旧版备份 ' + backup + '）' : ''));
            return res.json({ ok: true, dir: dir, target: target, version: version, index: hasIndex, backup: backup, needRestart: true, msg: '已装到 ' + target + (version ? '（v' + version + '）' : '') + '，重启酒馆后生效' });
        } catch (e) {
            return res.json({ ok: false, msg: String((e && e.message) || e) });
        } finally {
            try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch (_) {}
        }
    };
    router.get('/install-plugin', doInstallPlugin);
    router.post('/install-plugin', doInstallPlugin);

    // 远程安装/更新单个后端插件文件：下载 https 文件 → C:/SillyTavern/plugins/<name>（重启后生效）
    // 用法：/install-file?key=diag6666&name=st-read-delta.mjs&url=<https地址,可用逗号写多个候选>
    const doInstallFile = async (req, res) => {
        if (!checkKey(req)) return res.status(403).send('bad key');
        const name = String(req.query.name || '').replace(/[^A-Za-z0-9_.-]/g, '');
        const urls = String(req.query.url || req.query.zip || '').split(',').map(s => s.trim()).filter(u => /^https:\/\//.test(u));
        if (!name || name.indexOf('..') !== -1 || name.charAt(0) === '.' || !urls.length) return res.status(400).json({ ok: false, msg: '参数不对：需要 name 与 url=https://...' });
        const pluginsDir = path.resolve(__dirname, '..', '..', 'plugins');
        const target = path.join(pluginsDir, name);
        const stamp = Date.now();
        const tmpBase = path.join(os.tmpdir(), 'diag-file-' + stamp);
        try {
            fs.mkdirSync(tmpBase, { recursive: true });
            const tmpFile = path.join(tmpBase, name);
            let ok = false, lastErr = '', bytes = 0;
            for (const u of urls) {
                try {
                    try { fs.unlinkSync(tmpFile); } catch (_) {}
                    await httpDownload(u, tmpFile, 0);
                    bytes = fs.statSync(tmpFile).size;
                    if (bytes > 100) { ok = true; break; }
                    lastErr = '文件过小(' + bytes + '字节)';
                } catch (e) { lastErr = String((e && e.message) || e); }
            }
            if (!ok) return res.json({ ok: false, msg: '下载失败：' + lastErr });
            let backup = '';
            if (fs.existsSync(target)) {
                backup = target + '.bak-' + stamp;
                try { fs.renameSync(target, backup); } catch (_) { backup = ''; }
            }
            fs.copyFileSync(tmpFile, target);
            console.log('[diag] 后端文件已安装: ' + target + ' (' + bytes + ' 字节)' + (backup ? '（旧版备份 ' + backup + '）' : ''));
            return res.json({ ok: true, name: name, target: target, bytes: bytes, backup: backup, needRestart: true, msg: '已装到 ' + target + '，重启酒馆后生效' });
        } catch (e) {
            return res.json({ ok: false, msg: String((e && e.message) || e) });
        } finally {
            try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch (_) {}
        }
    };
    router.get('/install-file', doInstallFile);
    router.post('/install-file', doInstallFile);

    // 远程改写一个第三方前端扩展里的文本文件（如把小手机衣柜 600 件上限调大）：只允许 public/scripts/extensions/third-party/<扩展>/ 下
    // 用法：POST /write-ext-file?key=diag6666  body: { path: 'public/scripts/extensions/third-party/ST-iPhonie/core/wardrobe.js', content: '...' }
    // 原文件自动备份为 <文件名>.bak-时间戳
    const doWriteExtFile = (req, res) => {
        if (!checkKey(req)) return res.status(403).send('bad key');
        const body = req.body || {};
        const rel = String(body.path || '').replace(/\\/g, '/').replace(/^\/+/, '');
        const content = typeof body.content === 'string' ? body.content : '';
        if (!rel || !content) return res.status(400).json({ ok: false, msg: '需要 path 和 content' });
        if (rel.indexOf('..') !== -1) return res.status(400).json({ ok: false, msg: 'path 不允许 ..' });
        if (!/^public\/scripts\/extensions\/third-party\/[^/]+\/[\w.\/-]+$/.test(rel)) return res.status(400).json({ ok: false, msg: '只允许写 public/scripts/extensions/third-party/ 下的文件' });
        const stRoot = path.resolve(__dirname, '..', '..', '..');
        const target = path.resolve(stRoot, rel);
        const extRoot = path.resolve(stRoot, 'public', 'scripts', 'extensions', 'third-party');
        if (target.indexOf(extRoot + path.sep) !== 0) return res.status(400).json({ ok: false, msg: '目标路径越界' });
        try {
            if (!fs.existsSync(target)) return res.status(404).json({ ok: false, msg: '目标文件不存在: ' + target });
            const backup = target + '.bak-' + Date.now();
            fs.copyFileSync(target, backup);
            fs.writeFileSync(target, content, 'utf8');
            console.log('[diag] 已写入扩展文件: ' + target + ' (' + Buffer.byteLength(content) + ' 字节)');
            return res.json({ ok: true, target: target, backup: backup, bytes: Buffer.byteLength(content) });
        } catch (e) { return res.json({ ok: false, msg: String((e && e.message) || e) }); }
    };
    router.post('/write-ext-file', express.json({ limit: '8mb' }), doWriteExtFile);

    // 共享文件分片上传：把文本按顺序拼到 public/diag-share/<name>（给手机浏览器直接下载大文件用的中转）
    // 用法：POST /share-chunk?key=diag6666&name=wardrobe-pack.json&start=1 (第一片) / 不带 start (后续追加)，body 为纯文本分片
    const doShareChunk = (req, res) => {
        if (!checkKey(req)) return res.status(403).send('bad key');
        const name = String(req.query.name || '').replace(/[^A-Za-z0-9_.-]/g, '');
        const start = String(req.query.start || '') === '1';
        if (!name || name.indexOf('..') !== -1) return res.status(400).json({ ok: false, msg: 'name 不对' });
        const shareDir = path.resolve(__dirname, '..', '..', '..', 'public', 'diag-share');
        const target = path.join(shareDir, name);
        try {
            fs.mkdirSync(shareDir, { recursive: true });
            const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === 'string' ? req.body : '', 'utf8');
            if (!buf.length) return res.status(400).json({ ok: false, msg: '空分片' });
            if (start) fs.writeFileSync(target, buf); else fs.appendFileSync(target, buf);
            return res.json({ ok: true, target: target, bytes: fs.statSync(target).size });
        } catch (e) { return res.json({ ok: false, msg: String((e && e.message) || e) }); }
    };
    router.post('/share-chunk', express.raw({ type: () => true, limit: '16mb' }), doShareChunk);

    router.get('/log', (req, res) => {
        if (!checkKey(req)) return res.status(403).send('bad key');
        const n = Math.min(parseInt(req.query.limit, 10) || 100, 5000);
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

    // 一键重启酒馆后台：触发 Windows 计划任务 ST_Daily_Restart（英文任务名；旧中文名已废弃，之前点了没反应就是它）
    // 任务不可用时兜底：直接运行 C:\SillyTavern\auto_restart.bat（按端口杀旧进程→3秒→拉起新进程）
    const doRestart = (req, res) => {
        if (!checkKey(req)) return res.status(403).send('bad key');
        res.json({ ok: true, task: 'ST_Daily_Restart', msg: '已触发重启，稍等片刻后刷新页面' });
        setTimeout(() => {
            execFile('schtasks', ['/Run', '/TN', 'ST_Daily_Restart'], { timeout: 10000, windowsHide: true }, (err, so, se) => {
                if (!err) { console.log('[diag] 已触发重启任务: ST_Daily_Restart'); return; }
                console.log('[diag] 计划任务触发失败: ' + String((se || (err && err.message) || '')).slice(0, 200));
                try {
                    const bat = path.join(__dirname, '..', '..', 'auto_restart.bat');
                    if (fs.existsSync(bat)) {
                        console.log('[diag] 改为直接运行 ' + bat);
                        const p = spawn('cmd.exe', ['/c', bat], { windowsHide: true, detached: true, stdio: 'ignore' });
                        p.unref();
                    } else {
                        console.log('[diag] 未找到 ' + bat);
                    }
                } catch (e) { console.log('[diag] 兜底重启异常: ' + (e && e.message)); }
            });
        }, 800);
    };
    router.get('/restart', doRestart);
    router.post('/restart', doRestart);

    // 深度体检（/diag）：系统/磁盘实测，回答"卡是不是服务器硬盘/资源的问题"
    // 包含：C盘剩余空间、写1MB+落盘的实测耗时、settings.json/worlds 体积、Windows磁盘繁忙度、最吃IO/CPU的进程
    const doDiag = (req, res) => {
        if (!checkKey(req)) return res.status(403).send('bad key');
        const out = { server_version: SERVER_VERSION, at: new Date().toLocaleString('zh-CN', { hour12: false }) };
        try {
            const m = process.memoryUsage();
            out.node = { version: process.version, uptime_h: +(process.uptime() / 3600).toFixed(2), rss_MB: Math.round(m.rss / 1048576), heap_MB: Math.round(m.heapUsed / 1048576) };
        } catch (_) {}
        try {
            out.os = { platform: os.platform(), release: os.release(), cpus: os.cpus().length, totalMem_GB: +(os.totalmem() / 1073741824).toFixed(1), freeMem_GB: +(os.freemem() / 1073741824).toFixed(2), os_uptime_h: Math.round(os.uptime() / 360) / 10 };
        } catch (_) {}
        try {
            const st = fs.statfsSync('C:/');
            out.disk_C = { total_GB: +(st.blocks * st.bsize / 1073741824).toFixed(1), free_GB: +(st.bavail * st.bsize / 1073741824).toFixed(1) };
        } catch (e) { out.disk_C = { error: String((e && e.message) || e) }; }
        // 实测写盘：1MB 写入 + 落盘(fsync) + 读回，各自毫秒（正常 SSD 应在几~几十毫秒）
        try {
            const p = path.join(__dirname, '_diag_io_test.tmp');
            const buf = Buffer.alloc(1048576, 120);
            const t0 = Date.now();
            const fd = fs.openSync(p, 'w');
            fs.writeSync(fd, buf, 0, buf.length);
            const tWrite = Date.now() - t0;
            const t1 = Date.now();
            fs.fsyncSync(fd);
            const tSync = Date.now() - t1;
            fs.closeSync(fd);
            const t2 = Date.now();
            const back = fs.readFileSync(p);
            const tRead = Date.now() - t2;
            try { fs.unlinkSync(p); } catch (_) {}
            out.io_test = { write_1MB_ms: tWrite, fsync_ms: tSync, read_1MB_ms: tRead, read_bytes: back.length };
        } catch (e) { out.io_test = { error: String((e && e.message) || e) }; }
        // 关键文件：settings.json 大小/读耗时，worlds 目录体积
        try {
            const base = path.join(__dirname, '..', '..', 'data', 'default-user');
            const stPath = path.join(base, 'settings.json');
            const t0 = Date.now();
            const sz = fs.statSync(stPath).size;
            fs.readFileSync(stPath);
            out.settings_json = { size_MB: +(sz / 1048576).toFixed(2), read_ms: Date.now() - t0 };
            const wdir = path.join(base, 'worlds');
            const ws = fs.readdirSync(wdir);
            let wbytes = 0;
            for (const f of ws) { try { const s = fs.statSync(path.join(wdir, f)); if (s.isFile()) wbytes += s.size; } catch (_) {} }
            out.worlds = { files: ws.length, total_MB: +(wbytes / 1048576).toFixed(1) };
        } catch (e) { out.files = { error: String((e && e.message) || e) }; }
        // Windows 磁盘性能 + 最吃 IO 的进程（PowerShell；失败不影响其他项）
        const ps = [
            '$ErrorActionPreference="SilentlyContinue";',
            'try{$d=Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk | Where-Object {$_.Name -eq "_Total"};',
            'if($d){[pscustomobject]@{disk_percent_busy=$d.PercentDiskTime;disk_write_MBps=[math]::Round($d.DiskWriteBytesPersec/1MB,1);disk_read_MBps=[math]::Round($d.DiskReadBytesPersec/1MB,1);disk_queue=$d.CurrentDiskQueueLength;disk_sec_per_transfer=[math]::Round($d.AvgDisksecPerTransfer,4)}} | ConvertTo-Json -Compress}catch{};',
            'Write-Output "---";',
            'try{Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | Where-Object {$_.Name -ne "_Total" -and $_.Name -ne "Idle"} | Sort-Object IODataBytesPersec -Descending | Select-Object -First 8 Name,PercentProcessorTime,@{n="IO_MB";e={[math]::Round($_.IODataBytesPersec/1MB,1)}},@{n="WS_MB";e={[math]::Round($_.WorkingSetPrivate/1MB,0)}} | ConvertTo-Json -Compress}catch{}'
        ].join(' ');
        execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 15000, windowsHide: true, maxBuffer: 512 * 1024 }, (err, stdout) => {
            if (stdout) {
                const seg = String(stdout).split(/---/);
                try { out.disk_perf = JSON.parse(String(seg[0]).trim()); } catch (_) { out.disk_perf_raw = String(seg[0] || '').trim().slice(0, 300); }
                try { out.top_procs = JSON.parse(String(seg[1] || '').trim()); } catch (_) { out.proc_raw = String(seg[1] || '').trim().slice(0, 500); }
            }
            if (err) out.ps_error = String(err.message || err).slice(0, 200);
            try { appendLine({ t: hhmmss(), kind: 'diag', note: JSON.stringify(out).slice(0, 1200) }); } catch (_) {}
            res.json(out);
        });
    };
    router.get('/diag', doDiag);
    router.post('/diag', doDiag);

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
        let totalLines = 0, sizeMB = 0;
        try {
            if (fs.existsSync(LOG_PATH)) {
                const st = fs.statSync(LOG_PATH);
                sizeMB = Math.round(st.size / 1024 / 102.4) / 10;
                totalLines = fs.readFileSync(LOG_PATH, 'utf8').split('\n').filter(Boolean).length;
            }
        } catch (_) {}
        res.json({
            server_version: SERVER_VERSION,
            log_total_lines: totalLines,
            log_size_MB: sizeMB,
            uptime_hours: Math.round(process.uptime() / 360) / 10,
            memory_MB: Math.round(mem.rss / 1024 / 1024),
            heap_MB: Math.round(mem.heapUsed / 1024 / 1024),
            os_uptime_h: Math.round(os.uptime() / 360) / 10,
            total_log_lines: all.length,
            recent_slow_requests: slow,
            recent_errors: errors,
        });
    });

    console.log('[diag] 诊断探针&通知后端 v' + SERVER_VERSION + ' 已加载（含阶段时间线+失败推送+一键重启+/status带版本号）');
    return Promise.resolve();
}

async function exit() { return Promise.resolve(); }

module.exports = {
    init,
    exit,
    info: {
        id: 'diag',
        name: '诊断探针&通知',
        description: '记录酒馆全部动作耗时与结果，提供服务器控制台日志小窗与健康状态。',
    },
};
