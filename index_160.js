'use strict';
/**
 * [diag-probe] 诊断探针&通知 - 前端 v1.15.41
 * 1. 静默记录：fetch 包装 + 事件钩子 + localStorage 兜底 + 服务端同步
 * 2.  贴边悬浮球（柏宝书模式，z-index 拉满，双端可见）
 * 3.  日志窗口：美观深色面板，支持上下滚动查看详情；大/中/小三种尺寸 + 横屏/竖屏切换；
 *    PC 浮动可拖拽；手机为底部弹层。设置持久化。
 * 4.  iOS 后台保活（双保险）：
 *    a. Canvas 日志画面 → captureStream + 混入近无声音轨 → 播放中，
 *       Safari 滑到后台时自动弹画中画（visibilitychange 自动请求 + 非静音音轨触发系统接管）
 *    b. 画中画不可用时退回静音音频保活
 */
import { extension_settings, getContext } from '../../../extensions.js';
import { saveSettingsDebounced, getRequestHeaders } from '../../../../script.js';

const MODULE = 'diag-probe';
const LS_KEY = 'diag_probe_log';
const LS_MAX = 2000;
const KEY = 'diag6666';
const SERVER_LATEST = '1.7.8';   // 后端最新版本（面板对比显示"最新/有新版"）
const startedAt = new Date().toLocaleString('zh-CN', { hour12: false });

const defaults = { refreshMs: 2500, consoleLines: 200, winSize: 's', winSizeV2: false, winSizeV3: false, winOrient: 'v', pipOrient: 'h', winW: 0, winH: 0, winX: -1, winY: -1, autoPip: false, showOrb: true, pipOn: false, winTab: 'console', logFont: 'auto', orbDock: 'right', orbY: 0.45 };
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
let pushTimer = null;
let consoleWin = null;
let consoleApplyDims = null;
let consoleApplyFont = null;
let consoleClose = null;
let consoleTimer = null;
let stageTimer = null;
let consolePaused = false;
let pipCanvas = null, pipCtx = null, pipVideo = null, pipStream = null;
let isPipActive = false;
let pipLatestText = '(尚未拉取服务器日志)';
let pipTextTimer = null, pipDrawTimer = null;
let pipDoneUntil = 0;   // 生成完成后的绿色对勾显示截止时间
let lastDoneAt = 0;     // 回复完成去重
let kaAudio = null;
let audioCtx = null;

const now = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });
const consoleUrl = () => `/api/plugins/diag/console?lines=${cfg().consoleLines}&key=${KEY}`;
const eventLogUrl = () => `/api/plugins/diag/log?limit=${Math.min(500, cfg().consoleLines)}&key=${KEY}`;

// ---------- 调用方插件识别 ----------
// 在 fetch 入口抓调用栈，栈里出现 /scripts/extensions/third-party/<目录>/ 就说明是哪个前端插件发起的生成请求
let EXT_NAMES = {};
try { EXT_NAMES = JSON.parse(localStorage.getItem('diag_ext_names_v2') || '{}') || {}; } catch (_) { EXT_NAMES = {}; }
const EXT_NAMES_BUILTIN = {
    'ST-BaiBai-Book': '柏宝书',
    'ST-BaiBai-Image': '柏宝绘',
    'ST-BaiBai-Image-R3': '柏宝绘·二创冬雪版',
    'ST-BaiBai-Image-R3-SanChuang': '柏宝绘·三创·划线队列',
    'ST-BaiBai-Tools': '柏宝箱',
    'JS-Slash-Runner': '酒馆助手',
    'Burnt-chicken-wings': '焦香鸡翅'
};
Object.keys(EXT_NAMES_BUILTIN).forEach(k => { if (!EXT_NAMES[k]) EXT_NAMES[k] = EXT_NAMES_BUILTIN[k]; });
function loadExtNames() {
    try {
        const p = (typeof origFetch === 'function' ? origFetch : window.fetch)('/api/extensions/discover', { method: 'GET' })
            .then(r => r.json())
            .then(list => {
                if (!Array.isArray(list)) return;
                const jobs = [];
                for (const it of list) {
                    const nm = (it && it.name) ? String(it.name) : '';
                    if (nm.indexOf('third-party/') !== 0) continue;
                    const folder = nm.slice('third-party/'.length);
                    if (!folder) continue;
                    const u = '/scripts/extensions/third-party/' + folder.split('/').map(encodeURIComponent).join('/') + '/manifest.json';
                    jobs.push(((typeof origFetch === 'function' ? origFetch : window.fetch)(u, { method: 'GET' })
                        .then(r => r.json())
                        .then(m => { if (m && m.display_name) EXT_NAMES[folder] = String(m.display_name); })
                        .catch(() => {})));
                }
                return Promise.all(jobs);
            })
            .then(() => { try { localStorage.setItem('diag_ext_names_v2', JSON.stringify(EXT_NAMES)); } catch (_) {} })
            .catch(() => {});
        return p;
    } catch (_) {}
}
// 柏宝绘系（含二创冬雪版、三创划线队列版）发起的 generate 都是 tag/提示词等附属任务，不算主回复、不推 Bark
const IMG_PLUGIN_FOLDERS = { 'ST-BaiBai-Image': 1, 'ST-BaiBai-Image-R3': 1, 'ST-BaiBai-Image-R3-SanChuang': 1 };
// 参与主回复流程的插件（柏宝书会把一次回复拆成多轮请求，属于对话主流程，照常算回复/推 Bark）
const MAIN_FLOW_PLUGIN_FOLDERS = { 'ST-BaiBai-Book': 1 };
function detectGenCaller(stack) {
    try {
        const lines = String(stack || '').split('\n');
        const hits = [];
        let hasOther = false;
        for (const ln of lines) {
            if (!ln || ln.indexOf('index_160.js') !== -1 || ln.indexOf('/st-diag-probe/') !== -1) continue;
            if (!/https?:\/\/|@|\bat /.test(ln)) continue;
            hasOther = true;
            const m = /\/scripts\/extensions\/third-party\/([^\/:?#\s)]+)/.exec(ln);
            if (m) {
                let folder = m[1];
                try { folder = decodeURIComponent(folder); } catch (_) {}
                if (folder) hits.push({ folder: folder, name: EXT_NAMES[folder] || folder });
            }
        }
        const img = hits.find(h => IMG_PLUGIN_FOLDERS[h.folder]);
        // 取栈里最深（最后）的第三方插件作为真正发起方；tag 生成常经酒馆助手转发，如命中柏宝绘系优先按柏宝绘算
        const pick = img || hits[hits.length - 1];
        if (pick) return { name: pick.name || '', folder: pick.folder || '', isImg: !!img };
        // 栈里只有酒馆本体脚本（script.js 等），没有第三方插件
        return { name: hasOther ? '酒馆本体' : '', folder: '', isImg: false };
    } catch (_) { return { name: '', folder: '', isImg: false }; }
}

// ---------- 本地持久化 ----------
function lsRead() {
    try { return JSON.parse(localStorage.getItem(LS_KEY) || '[]'); } catch (_) { return []; }
}
function lsWrite(list) {
    try { localStorage.setItem(LS_KEY, JSON.stringify(list.slice(-LS_MAX))); } catch (_) {}
}
// 带上酒馆的 CSRF 令牌，否则 POST 会被 403（页面通行证过期时尤其明显）
function postHeaders() {
    try { return Object.assign({}, getRequestHeaders(), { 'Content-Type': 'application/json' }); }
    catch (_) { return { 'Content-Type': 'application/json' }; }
}
// ---------- 独立直发上报（不依赖 serverMode，出错必达服务器） ----------
function directReport(entry) {
    try {
        window.fetch(`/api/plugins/diag/report?key=${KEY}`, {
            method: 'POST',
            headers: postHeaders(),
            body: JSON.stringify({ items: [entry] }),
        }).catch(() => {});
    } catch (_) {}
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
            try { clearTimeout(pushTimer); pushTimer = setTimeout(flushServer, 500); } catch (_) {}
        }
    } catch (_) {}
}

// ---------- 服务端同步 ----------
function detectServer() {
    try {
        window.fetch(`/api/plugins/diag/log?limit=1&key=${KEY}`, { method: 'GET'})
            .then(res => {
                serverMode = res.ok;
                push({ t: now(), kind: 'info', note: serverMode ? '检测到服务端插件，静默同步已开启': '未检测到服务端插件，本地兜底模式'});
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
            headers: postHeaders(),
            body: JSON.stringify({ items: batch }),
        }).then(res => {
            if (!res.ok) pending.unshift(...batch);
            flushing = false;
        }).catch(() => { pending.unshift(...batch); flushing = false; });
    } catch (_) { pending.unshift(...batch); flushing = false; }
}

// ---------- 静默记录：fetch 包装 ----------
const origFetch = window.fetch;
// ---------- 生成阶段状态（日志窗顶部状态条用） ----------
const GEN = { phase: 'idle', t0: 0, chars: 0, thinkChars: 0, frames: 0, firstContentMs: 0, doneMs: 0, sm: '', note: '', at: 0, stat: null, roundNo: 0, caller: '' };
// 附属任务（不算 AI 回复主流程、不推 Bark）：柏宝绘自动生成 tag / 绘图 等
const AUX = { jobs: [], seq: 0, lastKind: '', lastPlugin: '', lastOk: false, doneAt: 0, doneUntil: 0 };
const AUX_DONE_SHOW_MS = 30000;
let prepActive = 0;   // 正在飞的"前置处理"请求数（token 统计 / 向量 / stats）
let genInFlight = 0;  // 等待响应头的生成请求数
let genOpen = 0;      // 仍存活的生成流数（含等待响应头 + 正在读响应体），归零=这一轮生成进程已不在
let genSeq = 0;       // 生成轮次序号：只允许"当前这一轮"的响应改写阶段，旧轮残留流不得覆盖新一轮
let lastUserSentAt = 0; // 最近一次"用户真正发送消息"（MESSAGE_SENT）的时刻：区分真实发送与打开聊天时的空 GENERATION_STARTED
let lastGenStartedEventAt = 0; // 最近一次 ST 本体发出的 GENERATION_STARTED（对话主流程信号）
let lastGenStartedType = '';   // GENERATION_STARTED 的 type（normal/swipe/regenerate/quiet...），quiet 不算对话主流程
let dialogFlowSignalAt = 0;    // 最近一次真实对话主流程信号（MESSAGE_SENT / 非 quiet 的 GENERATION_STARTED）；GENERATION_ENDED/STOPPED/切聊天时清空
let lastChatChangedAt = 0;     // 最近一次切换聊天（用来过滤切换时尾随的 GENERATION_STARTED）
let genStoppedAt = 0; // 最近一次"停止/中断"时刻（百宝库每轮收尾也会补 GENERATION_STOPPED，不能当失败也不能当完成）
let pendingFail = null; // 待确认的失败：某轮报错先不推 Bark，等后续轮次是否自动重试接上；整段都没救才推
const FAIL_BARK_DELAY_MS = 12000;
let doneTimer = null; // 完成确认的静默计时器
const DONE_QUIET_MS = 6000;   // 这 6 秒内没有新一轮开始，才算"真的回复完了"
// 一次"用户发送 → 最终完成"的整体记录：百宝库可能拆成多轮生成请求，单轮 GEN.t0 代表不了整体耗时
const REPLY = { active: false, startPerf: 0, startWall: 0, rounds: [], lastBusyPerf: 0 };
function replyBegin(perfNow, wallNow) {
    REPLY.active = true;
    REPLY.startPerf = perfNow;
    REPLY.startWall = wallNow;
    REPLY.rounds = [];
    REPLY.lastBusyPerf = perfNow;
}
function replyTouchBusy() {
    if (REPLY.active) REPLY.lastBusyPerf = performance.now();
}

// 候选完成：先等 6 秒看会不会又开一轮（百宝库自动续写时每轮之间只隔 0~1 秒）
function candidateDone(src) {
    try {
        const nowT = Date.now();
        if ((src === 'ended' || src === 'ui-stop') && nowT - genStoppedAt < DONE_QUIET_MS) return; // 被中断的不算完成
        if (genInFlight > 0) return;                 // 还有请求在飞，先不算
        clearTimeout(doneTimer);
        doneTimer = setTimeout(() => {
            doneTimer = null;
            if (genInFlight > 0) return;
            if (Date.now() - genStoppedAt < DONE_QUIET_MS && src !== 'message') return;
            notifyDone('quiet:' + src);
        }, DONE_QUIET_MS);
    } catch (_) {}
}
function cancelDone() {
    if (doneTimer) { try { clearTimeout(doneTimer); } catch (_) {} doneTimer = null; }
}
// 失败先"押后"：像中转站偶发 401 这种，ST 会自动重试下一轮并成功出正文。
// 立刻推 Bark 就会先弹一条「✗ 生成失败 401」再弹「✓ 已完成」。这里先等 12 秒/看有没有新轮次接上，
// 接上了就取消不推；整段到点仍停在失败状态，才真的推失败 Bark。
function queueFailBark(payload) {
    try {
        if (pendingFail) { try { clearTimeout(pendingFail.timer); } catch (_) {} pendingFail = null; }
        const p = { payload: payload, at: Date.now(), timer: 0 };
        pendingFail = p;
        p.timer = setTimeout(() => {
            if (pendingFail !== p) return;
            pendingFail = null;
            if (GEN.phase !== 'fail') return;   // 期间已有新轮次/成功，不算失败
            try { push(Object.assign({}, payload, { t: now() })); } catch (_) {}
        }, FAIL_BARK_DELAY_MS);
        try { push({ t: now(), kind: 'stage', note: '上游返回错误 ' + ((payload && payload.sm) || '') + '，先等后续轮次是否自动重试（成功则不推 Bark）' }); } catch (_) {}
    } catch (_) { try { push(payload); } catch (_) {} }
}
function cancelPendingFail(why) {
    if (!pendingFail) return;
    try { clearTimeout(pendingFail.timer); } catch (_) {}
    const pp = pendingFail; pendingFail = null;
    try { push({ t: now(), kind: 'info', note: '上一轮失败（' + ((pp.payload && pp.payload.sm) || '') + '）已被后续接上，不推 Bark' + (why ? '：' + why : '') }); } catch (_) {}
}
function genPhase(p, extra) {
    const old = GEN.phase;
    GEN.phase = p; GEN.at = Date.now();
    if (extra) { try { Object.assign(GEN, extra); } catch (_) {} }
    if (p === 'sent') { GEN.roundNo = 0; GEN.tl = []; }
    if (old !== p) {
        if (!GEN.tl) GEN.tl = [];
        const m = { sent: '已发送', wait: '请求上游', receiving: '上游已响应', generated: '已生成', done: '完成', fail: '失败' };
        if (m[p]) {
            let lbl = m[p];
            const rn = GEN.roundNo || 0;
            const cn = (rn > 1 && GEN.caller) ? '（' + GEN.caller + '）' : '';
            if (rn > 1 && (p === 'wait' || p === 'receiving' || p === 'generated' || p === 'fail')) lbl = '第' + rn + '轮' + cn + '·' + lbl;
            if (p === 'done') {
                const rs = (GEN.reply && GEN.reply.rounds) || [];
                if (rs.length > 1) {
                    const cs = Array.from(new Set(rs.map(r => r && r.caller).filter(Boolean)));
                    lbl = '完成（共' + rs.length + '轮' + (cs.length ? '·' + cs.join('/') : '') + '）';
                }
            }
            try { GEN.tl.push({ t: now(), n: lbl }); if (GEN.tl.length > 8) GEN.tl.shift(); } catch (_) {}
        }
    }
}
function auxPushTl(label) {
    try { if (!GEN.tl) GEN.tl = []; GEN.tl.push({ t: now(), n: label }); if (GEN.tl.length > 8) GEN.tl.shift(); } catch (_) {}
}
function auxStart(kind, plugin) {
    const p = plugin || '插件';
    const job = { id: ++AUX.seq, kind: kind, plugin: p, startAt: Date.now(), done: false };
    AUX.jobs.push(job);
    const act = kind === 'draw' ? '正在绘图' : (kind === 'bg' ? '正在后台AI处理' : '正在生成 tag');
    const label = act + '（' + p + '）';
    auxPushTl(label);
    try { push({ t: now(), kind: 'stage', note: label }); } catch (_) {}
    return job;
}
function auxFinish(job, ok) {
    if (!job || job.done) return;
    job.done = true;
    AUX.jobs = AUX.jobs.filter(j => j !== job);
    const ms = Math.max(0, Date.now() - job.startAt);
    const base = job.kind === 'draw' ? (ok ? '绘图完成' : '绘图失败') : (job.kind === 'bg' ? (ok ? '后台AI处理完成' : '后台AI处理失败') : (ok ? '已生成 tag' : '生成 tag 失败'));
    const label = base + '（' + job.plugin + '）';
    AUX.lastKind = job.kind; AUX.lastPlugin = job.plugin; AUX.lastOk = !!ok;
    AUX.doneAt = Date.now(); AUX.doneUntil = AUX.doneAt + AUX_DONE_SHOW_MS;
    auxPushTl(label);
    // 注意：失败也用 kind:'stage'，别用 'fail'，否则后端会推失败 Bark
    try { push({ t: now(), kind: 'stage', note: label + ' · ' + (ms / 1000).toFixed(1) + 's' }); } catch (_) {}
}
function auxStatusText() {
    const mainBusy = (GEN.phase === 'sent' || GEN.phase === 'wait' || GEN.phase === 'receiving' || GEN.phase === 'generated');
    if (!mainBusy && AUX.jobs.length) {
        const j = AUX.jobs[AUX.jobs.length - 1];
        const act = j.kind === 'draw' ? '正在绘图' : (j.kind === 'bg' ? '正在后台AI处理' : '正在生成 tag');
        return { txt: act + '（' + j.plugin + '） ' + ((Date.now() - j.startAt) / 1000).toFixed(1) + 's', col: '#e3b341' };
    }
    if (!mainBusy && (GEN.phase === 'done' || GEN.phase === 'idle') && AUX.doneAt && Date.now() - AUX.doneAt < AUX_DONE_SHOW_MS) {
        const base = AUX.lastKind === 'draw' ? (AUX.lastOk ? '绘图完成' : '绘图失败') : (AUX.lastKind === 'bg' ? (AUX.lastOk ? '后台AI处理完成' : '后台AI处理失败') : (AUX.lastOk ? '已生成 tag' : '生成 tag 失败'));
        return { txt: base + '（' + AUX.lastPlugin + '）', col: AUX.lastOk ? '#58a6ff' : '#f85149' };
    }
    return null;
}
// 状态点颜色：空闲绿 / 回复中黄 / 完成蓝 / 失败红
function genDotColor() {
    if (GEN.phase === 'fail') return '#f85149';
    if (GEN.phase === 'done') return '#58a6ff';
    if (GEN.phase === 'idle') return '#3fb950';
    return '#e3b341';
}
function genStageText() {
    const s1 = (ms) => ((ms / 1000).toFixed(ms < 10000 ? 1 : 0) + 's');
    const col = genDotColor();
    // 统一用墙钟算秒数；t0 异常（0 / 未来值 / 误传 performance.now 基准）时回退到该阶段起点，避免出现十几亿秒
    const el = (t) => { const b = (t && t <= Date.now()) ? t : (GEN.at || Date.now()); return Math.max(0, Date.now() - b); };
    // 进行中的计时：同一次回复（百宝库多轮请求）从用户发送起连续累计，不因新一轮请求重置
    const elAll = (t) => (REPLY.active && REPLY.startWall && REPLY.startWall <= Date.now())
        ? Math.max(0, Date.now() - REPLY.startWall)
        : el(t);
    // 附属任务（柏宝绘 tag / 绘图）：主回复不在跑时显示在状态条与画中画
    const auxSt = auxStatusText();
    if (auxSt) return auxSt;
    // 多轮请求（百宝库二轮/三轮…）在状态文案后面标出当前轮到第几轮
    const rt = (GEN.roundNo > 1 && (GEN.phase === 'wait' || GEN.phase === 'receiving' || GEN.phase === 'generated'))
        ? ' · 第' + GEN.roundNo + '轮' + (GEN.caller ? '（' + GEN.caller + '）' : '') : '';
    if (GEN.phase === 'idle') return { txt: '空闲', col: col };
    if (GEN.phase === 'sent') return { txt: '准备中 ' + s1(elAll(GEN.at)), col: col };
    if (GEN.phase === 'wait') return { txt: '等上游 ' + s1(elAll(GEN.t0)) + rt, col: col };
    if (GEN.phase === 'receiving') {
        const tEl = s1(elAll(GEN.t0));
        const fc = (n) => (n > 999 ? (n / 1000).toFixed(1) + 'k' : String(n));
        if ((GEN.chars || 0) > 0) return { txt: '输出中 ' + fc(GEN.chars) + '字 ' + tEl + rt, col: col };
        // 不再区分"等首字/思考中"：酒馆可能把原生思维链过滤掉，统一显示上游已响应、等待正文输出
        return { txt: '上游已响应 等待输出 ' + tEl + rt, col: col };
    }
    if (GEN.phase === 'generated') return { txt: '待写入 ' + s1(elAll(GEN.t0)) + rt, col: col };
    if (GEN.phase === 'done') {
        const rep = GEN.reply;
        // 多轮（百宝库拆成多段请求）：整体耗时 + 主生成（第一段，通常对应酒馆消息上的那个秒数）
        if (rep && rep.rounds && rep.rounds.length > 1) {
            const mainMs = rep.rounds[0].ms || 0;
            return { txt: '完成 ' + s1(rep.totalMs) + (mainMs ? ' · 主生成 ' + s1(mainMs) : ''), col: col };
        }
        const total = (rep && rep.totalMs) || Math.max(0, GEN.doneMs) || el(GEN.t0);
        const st = GEN.stat;
        const bits = [];
        // 流式逐段返回时才分开显示首字；整段返回（非流式）首字≈总耗时，没必要重复
        if (st && st.progressive && st.firstMs > 0) bits.push('首字 ' + s1(st.firstMs));
        if (st && st.speed > 0) bits.push(st.speed + ' tok/s');
        return { txt: '完成 ' + s1(total) + (bits.length ? ' · ' + bits.join(' · ') : ''), col: col };
    }
    if (GEN.phase === 'fail') {
        const sm = String(GEN.sm || '');
        if (sm === '网络') return { txt: '失败 网络', col: col };
        if (sm === '空回复') return { txt: '失败 空回复', col: col };
        const tagMap = { '400': '请求被拒', '401': '认证失败', '403': '无权访问', '404': '模型不存在', '429': '限流/额度', '500': '上游错误', '502': '上游故障', '503': '上游不可用', '504': '上游超时' };
        return { txt: '失败' + (sm ? ' ' + sm + (tagMap[sm] ? ' ' + tagMap[sm] : '') : ''), col: col };
    }
    return { txt: '空闲', col: col };
}

// 阶段看门狗：定期校正卡死的状态（日志窗/画中画/事件轮询里都会调）
function genStageTick() {
    try {
        const t = Date.now(), ph = GEN.phase;
        if (ph === 'idle') return;
        if ((ph === 'done' || ph === 'fail') && t - GEN.at > 300000) { genPhase('idle', {}); return; }
        // 等待响应/读流阶段：生成流已不存在（被中止/被百宝库接管/请求没带响应体），别一直挂着"等上游/输出中"
        if (ph === 'wait' && ((genOpen === 0 && genInFlight === 0 && t - GEN.at > 1500) || t - GEN.at > 900000)) { genPhase('idle', {}); return; }
        if (ph === 'receiving' && genOpen === 0 && t - GEN.at > 1500) {
            genPhase('generated', {});
            candidateDone('stream-gone');
            return;
        }
        if (ph === 'generated' && genOpen === 0 && genInFlight === 0 && !doneTimer && t - GEN.at > 8000) {
            candidateDone('stale-generated');
            return;
        }
        // 只有事件信号（MESSAGE_SENT / GENERATION_STARTED）却迟迟没有真正的生成请求：别一直"准备中"
        // 不看 prepActive：百宝库后台 token 统计请求常年不断，会把它卡到 8 分钟
        if (ph === 'sent' && genInFlight === 0 && genOpen === 0 && t - GEN.at > 15000) { genPhase('idle', {}); }
    } catch (_) {}
}

// 收到 GENERATION_ENDED/STOPPED 但还挂着"等上游/输出中"：多半是生成请求被百宝库接管或挂死
// toIdle=true 用于"被停止"：直接收尾回空闲，不当成完成（后台接管后由 MESSAGE_RECEIVED 再判完成）
function genForceFinish(toIdle) {
    try {
        if (GEN.phase === 'wait' || GEN.phase === 'receiving') {
            genInFlight = 0; genOpen = 0; genSeq++;
            if (toIdle) { genPhase('idle', {}); return false; }
            genPhase('generated', {});
            return true;
        }
    } catch (_) {}
    return false;
}
// 上游报错没带数字码时，按常见文案推断 HTTP 码（401/403/404/400/429/5xx）
function guessErrCode(text) {
    const s = String(text || '');
    const ms = /status_code\s*[=:]\s*["']?(\d{3})/.exec(s);
    if (ms) return ms[1];
    if (/prohibited_content|content[ _-]?policy|safety|blocked by|内容安全|审核不通过/i.test(s)) return '400';
    if (/unauthor|invalid[ _-]?api[ _-]?key|incorrect api key|invalid[ _-]?token|authentication|未授权|认证失败/i.test(s)) return '401';
    if (/forbidden|permission denied|access denied|\b403\b/i.test(s)) return '403';
    if (/model[^"]{0,40}not[^"]{0,20}(found|exist)|does not exist|\b404\b/i.test(s)) return '404';
    if (/insufficient[ _-]?quota|quota[ _-]?exceeded|exceeded.*quota|余额不足|额度(用完|不足)|欠费|billing/i.test(s)) return '429';
    if (/rate[ _-]?limit|too many requests|high demand|overloaded|限流|请求过多|\b429\b/i.test(s)) return '429';
    if (/bad request|invalid[ _-]?request|context length|maximum context|too long|上下文过长|\b400\b/i.test(s)) return '400';
    if (/bad gateway|\b502\b/i.test(s)) return '502';
    if (/service unavailable|\b503\b/i.test(s)) return '503';
    if (/gateway time-?out|\b504\b/i.test(s)) return '504';
    if (/internal server error|internal error|\b500\b/i.test(s)) return '500';
    return '';
}

// ---------- 响应解析辅助：真 Token 用量 / 正文 / 思考 / 估算 ----------
function _numOrNull(n) { return (typeof n === 'number' && isFinite(n)) ? n : null; }
function _pickUsage(obj) {
    if (!obj || typeof obj !== 'object') return null;
    const o = {};
    let u = null;
    if (obj.usage && typeof obj.usage === 'object') u = obj.usage;
    else if (obj.message && obj.message.usage && typeof obj.message.usage === 'object') u = obj.message.usage;
    if (u) {
        let pin = _numOrNull(u.prompt_tokens);
        if (pin == null) pin = _numOrNull(u.input_tokens);
        if (pin != null && pin >= 0) o.inTok = pin;
        let cached = null;
        if (u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object') cached = _numOrNull(u.prompt_tokens_details.cached_tokens);
        if (cached == null) cached = _numOrNull(u.cached_tokens);
        if (cached == null) cached = _numOrNull(u.cache_read_input_tokens);
        if (cached != null && cached >= 0) o.cached = cached;
        let pout = _numOrNull(u.completion_tokens);
        if (pout == null || pout <= 0) pout = _numOrNull(u.output_tokens);
        if (pout != null && pout > 0) o.outTok = pout;
    }
    const um = obj.usageMetadata;
    if (um && typeof um === 'object') {
        const pin2 = _numOrNull(um.promptTokenCount);
        if (pin2 != null) o.inTok = pin2;
        const cached2 = _numOrNull(um.cachedContentTokenCount);
        if (cached2 != null) o.cached = cached2;
        const c = _numOrNull(um.candidatesTokenCount);
        if (c != null) o.outTok = c + (_numOrNull(um.thoughtsTokenCount) || 0);
    }
    return Object.keys(o).length ? o : null;
}
function _strContent(v) {
    if (typeof v === 'string') return v;
    if (Array.isArray(v)) {
        let s = '';
        for (let i = 0; i < v.length; i++) {
            const it = v[i];
            if (typeof it === 'string') s += it;
            else if (it && typeof it.text === 'string') s += it.text;
        }
        return s;
    }
    return '';
}
// 从一帧对象里取"正文增量"与"思考增量"（思考不算正文首字）
function _pickDelta(obj) {
    const out = { text: '', think: '' };
    if (!obj || typeof obj !== 'object') return out;
    if (Array.isArray(obj.choices)) {
        for (let i = 0; i < obj.choices.length; i++) {
            const ch = obj.choices[i];
            if (!ch) continue;
            const d = ch.delta || ch.message || {};
            if (d && typeof d === 'object') {
                out.text += _strContent(d.content);
                out.think += _strContent(d.reasoning_content) + _strContent(d.reasoning) + _strContent(d.thinking);
            }
            if (!out.text && typeof ch.text === 'string') out.text += ch.text;
        }
    }
    // 兼容 Anthropic 风格增量
    if (obj.delta && typeof obj.delta === 'object') {
        if (!out.text && typeof obj.delta.text === 'string') out.text += obj.delta.text;
        if (!out.think && typeof obj.delta.thinking === 'string') out.think += obj.delta.thinking;
    }
    return out;
}
function _countCjk(s) {
    let cjk = 0, other = 0;
    for (let i = 0; i < s.length; i++) {
        const code = s.charCodeAt(i);
        if ((code >= 0x3000 && code <= 0x9fff) || (code >= 0xac00 && code <= 0xd7af) || (code >= 0xff00 && code <= 0xffef)) cjk++;
        else if (code > 32) other++;
    }
    return { cjk: cjk, other: other };
}
// 估算 Token：中日韩≈1字1token，其它非空白≈3.8字符1token（拿不到真实 usage 时用，前面加 ~）
function _estOutTokens(cjk, other) {
    if (!cjk && !other) return 0;
    return Math.max(1, Math.round(cjk * 1.0 + other / 3.8));
}
function _fmtTok(n) {
    n = Math.round(Number(n) || 0);
    return n >= 100000 ? (n / 1000).toFixed(0) + 'k' : n.toLocaleString('en-US');
}

// 生成类请求的旁路观察：测首包/正文首字 + 识别"上游报错但 HTTP 仍是 200" + 解析帧/真 Token/速度
function watchGenerate(url, res, t0, mySeq, round) {
    const alive = () => mySeq === genSeq;   // 只有当前轮次的流能改阶段，旧轮残留流只记释放
    let released = false;
    const release = () => { if (!released) { released = true; genOpen = Math.max(0, genOpen - 1); } };
    if (url.indexOf('/chat-completions/generate') === -1) { release(); return; }
    if (!res || !res.ok || !res.body || typeof res.clone !== 'function') { release(); return; }
    let ct = '';
    try { ct = (res.headers && res.headers.get('content-type')) || ''; } catch (_) {}
    const streaming = /event-stream|stream/i.test(ct);
    let reader;
    try { reader = res.clone().body.getReader(); } catch (_) { release(); return; }
    const dec = (typeof TextDecoder === 'function') ? new TextDecoder() : null;
    const LIMIT = 300000;
    let head = '', first = false, done = false, truncated = false;
    let buf = '', sseSeen = false;
    let frames = 0, outChars = 0, thinkChars = 0, outCjk = 0, outOther = 0, firstContentMs = 0;
    const usage = {};   // { inTok, outTok, cached }

    const stop = () => { if (done) { release(); return; } done = true; try { reader.cancel(); } catch (_) {} release(); };

    const applyObj = (obj) => {
        if (!obj || typeof obj !== 'object') return;
        const us = _pickUsage(obj);
        if (us) {
            if (us.inTok != null) usage.inTok = us.inTok;
            if (us.cached != null) usage.cached = us.cached;
            if (us.outTok != null) usage.outTok = us.outTok;
        }
        const dl = _pickDelta(obj);
        if (dl.think) {
            thinkChars += dl.think.length;
            if (alive()) GEN.thinkChars = thinkChars;
        }
        if (dl.text) {
            if (!firstContentMs) {
                firstContentMs = Math.max(0, Math.round(performance.now() - t0));
                if (alive()) {
                    GEN.firstContentMs = firstContentMs;
                    if (streaming && firstContentMs > 300) {
                        try { push({ t: now(), kind: 'stage', note: '正文首字 ' + (firstContentMs / 1000).toFixed(1) + 's，开始输出' }); } catch (_) {}
                    }
                }
            }
            const cc = _countCjk(dl.text);
            outCjk += cc.cjk; outOther += cc.other;
            outChars += dl.text.length;
            if (alive()) GEN.chars = outChars;
        }
    };

    const processLine = (line) => {
        const s = String(line || '').trim();
        if (!s || s.charAt(0) === ':') return;   // 空行/心跳注释不算帧
        if (s.slice(0, 5) === 'data:') {
            sseSeen = true;
            const pl = s.slice(5).trim();
            if (!pl || pl === '[DONE]') return;
            frames++;
            if (alive()) GEN.frames = frames;
            try { applyObj(JSON.parse(pl)); } catch (_) {}
        }
    };

    const judge = (ended) => {
        stop();
        const hasChoices = /"choices"\s*:/.test(head);
        if (!alive()) { if (ended) candidateDone('gen-end'); return; }
        const mStatus = !hasChoices ? /status_code\s*[=:]\s*["']?(\d{3})/.exec(head) : null;
        const mErrObj = !hasChoices && /"\s*error\s*"\s*:\s*(?:\{|"|\[)/.test(head);
        const errText = !hasChoices && /bad gateway|gateway time-?out|service unavailable|high demand|overloaded|rate[ _-]?limit|too many requests|unauthor|invalid[ _-]?api[ _-]?key|invalid[ _-]?token|incorrect api key|insufficient[ _-]?quota|quota[ _-]?exceeded|content[ _-]?policy|prohibited_content|model[^"]{0,40}not[^"]{0,20}(found|exist)|internal server error|余额不足|额度|限流|未授权|上下文过长/i.test(head);
        if (mStatus || mErrObj || errText) {
            let code = '';
            if (mStatus) code = mStatus[1];
            else {
                const mc = /"(?:code|status_code|status)"\s*:\s*"?(\d{3})"?/.exec(head);
                code = mc ? mc[1] : guessErrCode(head);
            }
            let snippet = '';
            if (mStatus) {
                const i = head.indexOf(mStatus[0]);
                snippet = head.slice(i, i + 160);
            } else if (mErrObj) {
                const i = head.indexOf('"error"');
                snippet = head.slice(i, i + 160);
            } else {
                snippet = head.slice(0, 160);
            }
            snippet = snippet.replace(/\\[nrt]/g, ' ').replace(/\s+/g, ' ').replace(/["{}]/g, '').trim().slice(0, 130);
            const msErr = Math.round(performance.now() - t0);
            if (round && !round.ms) round.ms = msErr;
            genPhase('fail', { sm: code, note: snippet.slice(0, 60), doneMs: msErr });
            queueFailBark({
                t: now(), kind: 'fail',
                ms: msErr,
                sm: code,
                note: snippet || '上游返回错误',
                url: url.split('?')[0],
            });
            return;
        }
        // 上游 200 但一个字都没有：按空回复失败处理，别误报"完成"
        if (ended && !head.trim()) {
            const msEmpty = Math.round(performance.now() - t0);
            if (round && !round.ms) round.ms = msEmpty;
            genPhase('fail', { sm: '空回复', note: '上游返回空内容', doneMs: msEmpty });
            queueFailBark({ t: now(), kind: 'fail', ms: msEmpty, sm: '空回复', note: '上游返回空内容', url: url.split('?')[0] });
            return;
        }
        if (ended) {
            const totalMs = Math.max(0, Math.round(performance.now() - t0));
            const fms = firstContentMs || 0;
            const prog = frames >= 4 && fms > 0 && totalMs > fms + 800;
            const actualOut = (typeof usage.outTok === 'number' && usage.outTok > 0) ? Math.round(usage.outTok) : 0;
            const estOut = _estOutTokens(outCjk, outOther);
            const outTok = actualOut > 0 ? actualOut : estOut;
            const genMs = prog ? (totalMs - fms) : totalMs;
            const speed = (outTok > 0 && genMs > 0) ? Math.round(outTok / (genMs / 1000)) : 0;
            const stat = { outTok: outTok, actual: actualOut > 0, speed: speed, firstMs: fms, totalMs: totalMs, frames: frames, progressive: prog, inTok: usage.inTok || 0, cached: usage.cached || 0 };
            if (outTok > 0 || frames > 0) {
                const parts = [];
                if (outTok > 0) parts.push('输出 ' + (actualOut > 0 ? '' : '~') + _fmtTok(outTok) + ' tok');
                if (speed > 0) parts.push(speed + ' tok/s');
                if (prog) parts.push('首字 ' + (fms / 1000).toFixed(1) + 's');
                parts.push('总 ' + (totalMs / 1000).toFixed(1) + 's');
                parts.push(frames + ' 帧');
                if (usage.inTok > 0) parts.push('发送 ' + _fmtTok(usage.inTok) + ' tok');
                try { push({ t: now(), kind: 'stats', note: parts.join(' · ') }); } catch (_) {}
            }
            if (round) {
                round.ms = totalMs; round.outTok = outTok; round.actual = actualOut > 0; round.speed = speed;
                round.frames = frames; round.inTok = usage.inTok || 0; round.cached = usage.cached || 0;
                round.firstMs = fms; round.progressive = prog;
            }
            REPLY.lastBusyPerf = performance.now();
            genPhase('generated', { doneMs: totalMs, chars: outChars, stat: stat });
            candidateDone('gen-end');
        }
    };

    const pump = () => {
        reader.read().then((r) => {
            if (done) return;
            if (r.done) {
                done = true;
                if (dec) {
                    try {
                        const tail = dec.decode();
                        if (tail) { if (!truncated) head += tail; buf += tail; }
                    } catch (_) {}
                }
                if (buf.trim()) processLine(buf);
                buf = '';
                // 非流式：整段 JSON 一次解析（流式 SSE 已在上面逐行解析）
                if (!sseSeen && head.trim()) {
                    const rawT = head.trim();
                    if (rawT.charAt(0) === '{' || rawT.charAt(0) === '[') {
                        try { frames++; applyObj(JSON.parse(rawT)); } catch (_) {}
                    }
                }
                judge(true);
                return;
            }
            if (!first && r.value && r.value.length) {
                first = true;
                if (alive()) {
                    push({ t: now(), kind: 'ttft', ms: Math.round(performance.now() - t0), url: url.split('?')[0], note: streaming ? '流式' : '非流式' });
                    push({ t: now(), kind: 'stage', note: streaming ? '上游已响应，开始流式输出' : '上游已响应，整段返回' });
                    genPhase('receiving', { t0: Date.now() - (performance.now() - t0), chars: 0, thinkChars: 0, frames: 0, firstContentMs: 0 });
                }
            }
            let piece = '';
            if (dec) { try { piece = dec.decode(r.value, { stream: true }); } catch (_) { piece = ''; } }
            if (piece) {
                if (!truncated) {
                    head += piece;
                    if (head.length >= LIMIT) truncated = true;  // 超过上限只停收集错误嗅探，流继续读完
                }
                buf += piece;
                let nl;
                while ((nl = buf.indexOf('\n')) !== -1) {
                    processLine(buf.slice(0, nl));
                    buf = buf.slice(nl + 1);
                }
            }
            pump();
        }).catch(() => {
            if (done) return;
            done = true; release();
            const ms = Math.round(performance.now() - t0);
            if (round && !round.ms) round.ms = ms;
            if (alive()) {
                REPLY.lastBusyPerf = performance.now();
                if (outChars > 0 || firstContentMs > 0) {
                    // 已经读到正文后中途断开：才算真断流失败
                    genPhase('fail', { sm: '网络', note: '输出中途断开', doneMs: ms });
                    queueFailBark({ t: now(), kind: 'fail', ms: ms, sm: '网络', note: '输出中途断开', url: url.split('?')[0] });
                } else {
                    // 还没读到正文就被中止：多半是百宝库接管 / ST 主动取消（非流式响应被 abort），不算失败
                    // 否则会误报「网络失败」并触发一条错误的 Bark，真正的完成交给事件钩子判断
                    try { push({ t: now(), kind: 'stage', note: '旁路读流被中止（接管/取消），不算失败' }); } catch (_) {}
                }
            }
        });
    };
    pump();
}
// 附属生成（如柏宝绘自动生成 tag）：旁路读流到结束，只更新 AUX 状态，不影响主回复阶段/整体计时/Bark
function watchAuxGen(res, job) {
    let finished = false;
    const finish = (ok) => { if (finished) return; finished = true; try { auxFinish(job, ok); } catch (_) {} };
    try {
        if (!res || (typeof res.status === 'number' && res.status !== 200) || res.ok === false) { finish(false); return; }
        if (!res.body || typeof res.clone !== 'function') { finish(true); return; }
        const reader = res.clone().body.getReader();
        const pump = () => reader.read().then((r) => {
            if (r.done) { finish(true); return; }
            pump();
        }).catch(() => { finish(true); });
        pump();
    } catch (_) { finish(true); }
}
window.fetch = async function (...args) {
    let url = '';
    try { url = (args[0] instanceof Request) ? args[0].url : String(args[0]); } catch (_) {}
    const isDrawUrl = /\/api\/sd\//i.test(url) || /\/sdapi\/v1\//i.test(url) || /api\.novelai\.net/i.test(url);
    const isApi = url && (url.indexOf('/api/') !== -1 || isDrawUrl) && url.indexOf('/api/plugins/diag/') === -1;
    if (!isApi) return origFetch.apply(this, args);
    const t0 = performance.now();
    const tWall = Date.now();
    const isGen = url.indexOf('/chat-completions/generate') !== -1;
    let genCaller = '', genFolder = '', genIsImg = false;
    if (isGen || isDrawUrl) {
        try { const ci = detectGenCaller(new Error().stack); genCaller = ci.name || ''; genFolder = ci.folder || ''; genIsImg = !!ci.isImg; } catch (_) {}
    }
    const isImgCaller = genIsImg || genFolder === 'ST-BaiBai-Image' || genFolder === 'ST-BaiBai-Image-R3'
        || genFolder === 'ST-BaiBai-Image-R3-SanChuang' || /^柏宝绘/.test(genCaller);
    // 对话主回复流程的判定：酒馆本体（无第三方帧）或白名单插件（百宝书多轮续写）
    const isMainFlowCaller = !genFolder || !!MAIN_FLOW_PLUGIN_FOLDERS[genFolder];
    // 酒馆 generateQuietPrompt 等 quiet 生成（标题/摘要/记忆等后台任务）：不算对话回复
    const isQuietGen = isGen && lastGenStartedType === 'quiet' && (Date.now() - lastGenStartedEventAt < 20000);
    // 柏宝绘系发起的 generate 是自动生成 tag/提示词等附属任务：不进主回复、不推 Bark，只在悬浮窗/画中画显示
    const isAuxGen = isGen && isImgCaller;
    // 其它第三方插件自己发起的后台 AI 请求（如穿搭管理器给图片自动写描述、划线队列 tag 等）：
    // 一律不算对话回复、不推 Bark。即使主回复正在进行中，也不把插件自己的调用当新一轮回复
    // （以前只在"非回复进行中"才归后台，结果划线/绘图期间一调用就被误判成主回复→完成时误推 Bark）。
    const isPluginGen = !!genFolder && !isMainFlowCaller;
    // 没有真实对话主流程信号（用户发送 / 非 quiet 的 GENERATION_STARTED）就冒出来的「无第三方栈」生成请求：
    // 多半是插件借 ST 通道调的（绘图/划线 tag、记忆、摘要等）。一律按后台任务——不占回复计时、不推 Bark。
    // （2026-12-25 早间：5 次 1 秒级、发送 ~653 tok 的请求，没任何主流程事件，却被当主回复每完成一次就推一条 Bark）
    const hasDialogFlow = dialogFlowSignalAt > 0 && (Date.now() - dialogFlowSignalAt < 5 * 60 * 1000)
        && !(lastChatChangedAt && dialogFlowSignalAt < lastChatChangedAt);
    const isNoFlowGen = isGen && !isAuxGen && !isPluginGen && !isQuietGen && !hasDialogFlow;
    const isBgCallerGen = isGen && !isAuxGen && (isPluginGen || isQuietGen || isNoFlowGen);
    const isMainGen = isGen && !isAuxGen && !isBgCallerGen;
    const isDraw = isDrawUrl;
    const isPrep = url.indexOf('/baibaoku/v1/tokenizers') !== -1 || url.indexOf('/baibaoku/v1/vec') !== -1 || url.indexOf('/api/stats/') !== -1;
    if (isPrep) prepActive++;
    let auxJob = null, drawJob = null;
    if (isAuxGen) auxJob = auxStart('tag', genCaller || '柏宝绘');
    if (isBgCallerGen) auxJob = auxStart('bg', isNoFlowGen
        ? ((genCaller && genCaller !== '酒馆本体') ? genCaller : '后台AI')
        : ((genFolder && genCaller) ? genCaller : (isQuietGen ? '后台任务' : (genCaller || '插件'))));
    if (isDraw) drawJob = auxStart('draw', genCaller || '绘图');
    let mySeq = 0, myRound = null;
    if (isMainGen) {
        cancelPendingFail('已发起下一轮');   // 新轮次接上了：上一轮的失败先不推 Bark
        genInFlight++;
        genOpen++;
        mySeq = ++genSeq;
        cancelDone();
        // 整体回复计时：用户发送（MESSAGE_SENT）为起点；没有 MESSAGE_SENT（如滑动重生成）就以下载请求发出为起点
        try {
            // 注意：两边都用 performance.now 比较，别拿 Date.now - lastBusyPerf（基准不同会导致永远 > 120000，第二轮被误判为新回复而重置整体计时）
            const staleReply = REPLY.active && REPLY.rounds.length > 0 && REPLY.rounds.every(r => r && r.ms > 0) && (t0 - REPLY.lastBusyPerf > 120000);
            if (!REPLY.active || staleReply) { replyBegin(t0, tWall); GEN.reply = null; }
            myRound = { startPerf: t0, startWall: tWall, ms: 0, outTok: 0, actual: false, speed: 0, frames: 0, inTok: 0, seq: mySeq, caller: genCaller };
            REPLY.rounds.push(myRound);
            myRound.no = REPLY.rounds.length;
            REPLY.lastBusyPerf = t0;
        } catch (_) {}
        // 注意：阶段计时统一用墙钟 Date.now()，t0 是 performance.now() 只用于算耗时 ms，不能塞给 GEN.t0
        const rn = (myRound && myRound.no) || 1;
        genPhase('wait', { roundNo: rn, caller: genCaller, t0: tWall, chars: 0, thinkChars: 0, frames: 0, firstContentMs: 0, doneMs: 0, sm: '', note: '', stat: null });
        try { push({ t: now(), kind: 'stage', note: '已请求上游，等待响应' + (rn > 1 ? '（第' + rn + '轮请求' + (genCaller ? '·' + genCaller : '') + '）' : '') }); } catch (_) {}
    }
    try {
        const res = await origFetch.apply(this, args);
        if (isPrep) prepActive = Math.max(0, prepActive - 1);
        if (isMainGen) genInFlight = Math.max(0, genInFlight - 1);
        if (isMainGen && res.status !== 200) {
            genOpen = Math.max(0, genOpen - 1);
            if (myRound && !myRound.ms) myRound.ms = Math.round(performance.now() - t0);
            if (mySeq === genSeq) genPhase('fail', { sm: String(res.status), note: '接口返回失败', doneMs: Math.round(performance.now() - t0) });
        }
        push({ t: now(), kind: 'fetch', ms: Math.round(performance.now() - t0), status: res.status, method: (args[1] && args[1].method) || 'GET', url: url.split('?')[0], caller: genCaller || genFolder || '' });
        // 写完聊天/传图也算"这次回复还在忙"（整体耗时算到这些收尾动作为止，不把 6 秒静默确认算进去）
        try { if (REPLY.active && url.indexOf('/api/') !== -1 && /\/api\/(chats\/save|images\/upload|files\/upload)/.test(url)) REPLY.lastBusyPerf = performance.now(); } catch (_) {}
        // 生成类请求：旁路观察（首字 / 报错 / 字数）；genOpen 在 watchGenerate 结束/提前返回时释放
        if (isMainGen && res.status === 200) {
            try { watchGenerate(url, res, t0, mySeq, myRound); } catch (_) { genOpen = Math.max(0, genOpen - 1); }
        }
        // 柏宝绘自动生成 tag：旁路读完响应再标「已生成 tag（柏宝绘）」，不动主流程、不推 Bark
        if (auxJob) {
            const j = auxJob; auxJob = null;
            if (res && res.status === 200) { try { watchAuxGen(res, j); } catch (_) { auxFinish(j, true); } }
            else auxFinish(j, false);
        }
        if (drawJob) {
            const j = drawJob; drawJob = null;
            auxFinish(j, !!(res && res.ok));
        }
        // 注意：流式生成时 fetch 在"开始出字"就返回了，不能当作回复完成
        return res;
    } catch (err) {
        if (isPrep) prepActive = Math.max(0, prepActive - 1);
        if (isMainGen) {
            genInFlight = Math.max(0, genInFlight - 1);
            genOpen = Math.max(0, genOpen - 1);
            if (myRound && !myRound.ms) myRound.ms = Math.round(performance.now() - t0);
            if (mySeq === genSeq) {
                genStoppedAt = Date.now(); cancelDone();
                genPhase('fail', { sm: '网络', note: '请求中断或失败', doneMs: Math.round(performance.now() - t0) });
            }
        }
        if (auxJob) { try { auxFinish(auxJob, false); } catch (_) {} auxJob = null; }
        if (drawJob) { try { auxFinish(drawJob, false); } catch (_) {} drawJob = null; }
        push({ t: now(), kind: 'fetch', ms: Math.round(performance.now() - t0), status: 'NETWORK_ERR', method: (args[1] && args[1].method) || 'GET', url: url.split('?')[0] });
        throw err;
    }
};
// 回复完成：画中画亮绿勾 + 通知后端发 Bark
function notifyDone(src) {
    if (GEN.phase === 'fail') return;  // 本轮已判失败，别被残留信号改回"完成"
    cancelPendingFail('回复完成');
    const t = Date.now();
    if (t - lastDoneAt < 5000) return;
    lastDoneAt = t;
    // 收口"整体回复"计时：起点=用户发送，终点=最后一次有效活动（生成结束/写聊天/传图），不把 6 秒静默确认算进去
    try {
        if (REPLY.active) {
            const nowPerf = performance.now();
            let endPerf = REPLY.lastBusyPerf || nowPerf;
            if (nowPerf - endPerf > DONE_QUIET_MS + 2500) endPerf = Math.max(endPerf, nowPerf - DONE_QUIET_MS);
            const totalMs = Math.max(1, Math.round(endPerf - REPLY.startPerf));
            const rounds = REPLY.rounds.filter(r => r && r.ms > 0).map(r => ({
                ms: Math.round(r.ms), outTok: r.outTok || 0, actual: !!r.actual, speed: r.speed || 0,
                frames: r.frames || 0, inTok: r.inTok || 0, firstMs: r.firstMs || 0, progressive: !!r.progressive
            }));
            GEN.reply = { totalMs: totalMs, rounds: rounds, startWall: REPLY.startWall };
            REPLY.active = false;
        }
    } catch (_) {}
    try { AUX.doneUntil = 0; AUX.doneAt = 0; } catch (_) {}   // 主回复刚完成：主状态优先显示，别被附属任务的"已生成"盖住
    try {
        if (GEN.phase !== 'fail') {
            // 单轮时 doneMs 仍用流结束耗时；整体耗时展示走 GEN.reply.totalMs
            const keepDur = (GEN.doneMs > 0) ? GEN.doneMs : Math.max(0, t - (GEN.t0 && GEN.t0 <= t ? GEN.t0 : t));
            genPhase('done', { doneMs: keepDur });
        }
    } catch (_) {}
    // 多轮回复（百宝库把一次回复拆成几段请求）：额外记一条整体统计，说明酒馆秒数（第一段）与整体耗时的关系
    try {
        const rep = GEN.reply;
        if (rep && rep.rounds && rep.rounds.length > 1) {
            const sum = rep.rounds.reduce((a, r) => a + r.ms, 0);
            const tail = Math.max(0, rep.totalMs - sum);
            const lastR = rep.rounds[rep.rounds.length - 1];
            const parts = ['整体 ' + (rep.totalMs / 1000).toFixed(1) + 's'];
            parts.push('共' + rep.rounds.length + '轮：' + rep.rounds.map(r => (r.ms / 1000).toFixed(1) + 's').join(' + ') + (tail > 500 ? ' + 收尾 ' + (tail / 1000).toFixed(1) + 's' : ''));
            if (lastR.outTok > 0) parts.push('末轮 输出 ' + (lastR.actual ? '' : '~') + _fmtTok(lastR.outTok) + ' tok' + (lastR.speed ? ' · ' + lastR.speed + ' tok/s' : ''));
            if (lastR.inTok > 0) parts.push('发送 ' + _fmtTok(lastR.inTok) + ' tok');
            push({ t: now(), kind: 'stats', note: parts.join(' · ') });
        }
    } catch (_) {}
    pipDoneUntil = t + 20000;
    try { startPipLoops(); } catch (_) {}
    // 标记 bark:true，后端只对这条"真正完成"事件推 Bark（普通 GENERATION_ENDED 事件不推）；
    // genStart 让后端判断"同一次生成是否已经由页面离线时的服务端监听推过了"，避免重复推送
    try { push({ t: now(), kind: 'event', event: 'GENERATION_ENDED', note: 'AI任务后台已完成', bark: true, genStart: Math.round(GEN.t0 || 0) }); } catch (_) {}
    try { flushServer(); } catch (_) {}
}

function hookEvents() {
    try {
        const ctx = getContext();
        const es = ctx.eventSource;
        const ev = ctx.event_types || {};
        ['MESSAGE_SENT', 'MESSAGE_RECEIVED', 'GENERATION_STARTED', 'GENERATION_ENDED',
         'GENERATION_STOPPED', 'CHAT_CHANGED', 'SETTINGS_UPDATED'].forEach(name => {
            if (ev[name]) es.on(ev[name], (...a) => {
                push({ t: now(), kind: 'event', event: name });
                if (name === 'MESSAGE_SENT') {
                    lastUserSentAt = Date.now();
                    dialogFlowSignalAt = Date.now();
                    cancelDone();
                    // 整体回复计时从"用户发送"开始（百宝库多轮请求都算在同一次回复里）
                    try { replyBegin(performance.now(), Date.now()); GEN.reply = null; } catch (_) {}
                    try { AUX.doneUntil = 0; AUX.doneAt = 0; } catch (_) {}
                    genPhase('sent', { roundNo: 0, caller: '', t0: Date.now(), chars: 0, doneMs: 0, sm: '', note: '' });
                } else if (name === 'GENERATION_STARTED') {
                    // 记录类型：normal/swipe/regenerate/continue/impersonate 属对话主流程；quiet 是摘要/记忆等后台任务
                    lastGenStartedEventAt = Date.now();
                    lastGenStartedType = (a && typeof a[0] === 'string') ? a[0] : '';
                    // 非 quiet、非 dryRun 的 GENERATION_STARTED 才算真实对话主流程信号（打开聊天空事件/quiet 后台生成不算）
                    if (!(a && a[2]) && lastGenStartedType !== 'quiet') dialogFlowSignalAt = Date.now();
                    // 新一轮开始：取消"待确认的完成"，状态回到已发送
                    cancelDone();
                    // 打开/切换聊天时 ST 或百宝库也可能抛 GENERATION_STARTED（并没有真正发请求）：
                    // 只有刚由用户发送触发，或本轮本来就在进行中，才显示"准备中"；否则保持原状态（空闲）
                    const freshSend = Date.now() - lastUserSentAt < 30000;
                    const active = (GEN.phase === 'sent' || GEN.phase === 'wait' || GEN.phase === 'receiving');
                    if (GEN.phase !== 'wait' && GEN.phase !== 'receiving' && (freshSend || active)) genPhase('sent', { roundNo: 0, caller: '', t0: Date.now(), chars: 0, doneMs: 0, sm: '', note: '' });
                } else if (name === 'GENERATION_STOPPED') {
                    genStoppedAt = Date.now();
                    dialogFlowSignalAt = 0;   // 对话主流程结束，清掉信号
                    cancelPendingFail('用户停止');
                    genForceFinish(true);   // 已停止：别继续挂着"等上游/输出中"，也不算完成
                } else if (name === 'CHAT_CHANGED') {
                    lastChatChangedAt = Date.now();
                    dialogFlowSignalAt = 0;   // 切聊天：一次对话流程就此结束
                    cancelPendingFail('切换聊天');
                }
            });
        });
        // 回复完成：不再"一收到结束就宣布完成"——先等几秒看有没有新一轮（百宝库会分段续写）
        if (ev.GENERATION_ENDED) {
            es.on(ev.GENERATION_ENDED, () => {
                dialogFlowSignalAt = 0;   // 这一轮对话主流程已结束
                genForceFinish();   // 已结束但阶段还挂在"等上游/输出中"（被百宝库接管/请求挂死）→ 收尾
                candidateDone('ended');
            });
        }
        if (ev.MESSAGE_RECEIVED) {
            es.on(ev.MESSAGE_RECEIVED, () => {
                try {
                    const ctx2 = getContext();
                    const list = ctx2.chat || [];
                    const last = list[list.length - 1];
                    if (last && last.is_user !== true) { try { replyTouchBusy(); } catch (_) {} cancelPendingFail('收到回复'); genForceFinish(); candidateDone('message'); }
                } catch (_) {}
            });
        }
    } catch (e) {
        push({ t: now(), kind: 'info', note: '事件钩子安装失败(不影响fetch记录): '+ e.message });
    }
}

// ---------- 窗口尺寸（大中小 × 横竖） ----------
function winDims() {
    const isMobile = window.innerWidth <= 768;
    const c = cfg();
    if (isMobile) {
        const v = { s: '40vh', m: '62vh', l: '85vh'};
        const h = { s: '28vh', m: '42vh', l: '58vh'};
        return { w: '100vw', h: (c.winOrient === 'h'? h : v)[c.winSize] };
    }
    const base = { s: [420, 320], m: [560, 420], l: [760, 560] };
    let [w, h] = base[c.winSize] || base.m;
    if (c.winOrient === 'v') { const t = w; w = h; h = t; }
    return { w: w + 'px', h: h + 'px'};
}

// ----------  日志窗口 ----------
// 日志窗口显示用的"通俗中文"对照：把酒馆事件名/接口路径/内部小记录翻成人话
const LOG_EVENT_CN = {
    SETTINGS_UPDATED: '设置已保存',
    MESSAGE_SENT: '你发了消息',
    MESSAGE_RECEIVED: '收到 AI 回复',
    GENERATION_STARTED: '开始生成',
    GENERATION_ENDED: '生成结束',
    GENERATION_STOPPED: '停止生成',
    CHAT_CHANGED: '切换聊天'
};
function logEventCn(name) {
    const s = String(name || '');
    return LOG_EVENT_CN[s] || s;
}
function logUrlCn(u) {
    const s = String(u || '');
    const MAP = [
        ['/api/settings/save', '保存设置'],
        ['/api/settings/get', '读取设置'],
        ['/api/chats/save', '保存聊天'],
        ['/api/chats/get', '读取聊天'],
        ['/api/backends/chat-completions/generate', '请求 AI 生成'],
        ['/api/backends/chat-completions/status', '检查 AI 连接'],
        ['/api/plugins/baibaoku/v1/tokenizers/bulk-count', '柏宝书·统计字数'],
        ['/api/plugins/baibaoku/v1/vec/reconcile', '柏宝书·整理向量记忆'],
        ['/api/plugins/baibaoku/v1/status', '柏宝书·查状态'],
        ['/api/quick-replies/save', '保存快捷回复'],
        ['/api/worldinfo/get', '读取世界书'],
        ['/api/characters/get', '读取角色卡'],
        ['/api/avatars/get', '读取头像'],
        ['/api/extensions/version', '检查插件版本'],
        ['/api/images/upload', '上传图片']
    ];
    for (let i = 0; i < MAP.length; i++) { if (s.indexOf(MAP[i][0]) !== -1) return MAP[i][1]; }
    return s.replace(/^https?:\/\/[^/]+/, '');
}
function logInfoCn(note) {
    const s = String(note || '');
    if (/^orb-tap:/.test(s)) return '点了悬浮球';
    if (/^open-console-click$/.test(s)) return '点了日志窗按钮';
    if (/^orb-click\//.test(s)) return '点了悬浮球（' + s.replace(/^orb-click\//, '') + '）';
    if (/^win-check /.test(s)) return '检查窗口位置和大小';
    if (/^boot-ok /.test(s)) return '页面加载完成 ' + ((s.match(/v\d+\.\d+\.\d+/) || [''])[0]);
    if (/^画中画请求成功发出/.test(s)) return '画中画已开启';
    return s;
}
function buildConsoleWindow() {
    try {
        const d = winDims();
        const isMob = window.innerWidth <= 768;
        const stale = document.getElementById('diag-console-win');
        if (stale) stale.remove();
        // 用原生 <dialog> 承载：show() 会把它放进浏览器的 top layer，
        // 彻底绕开"z-index 再高也被某个层叠上下文压住"的问题（手机上尤其常见）
        const win = document.createElement('dialog');
        win.id = 'diag-console-win';
        win.style.cssText = `margin:0;padding:0;position:fixed;right:16px;bottom:80px;left:auto;top:auto;width:${d.w};height:${d.h};max-width:calc(100vw - 12px);max-height:calc(100vh - 90px);z-index:2147483000;background:rgba(12,14,20,.97);color:#c9d1d9;border:1px solid rgba(120,200,120,.45);border-radius:14px;flex-direction:column;overflow:hidden;box-shadow:0 10px 34px rgba(0,0,0,.55);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);`;
        win.innerHTML =
            '<div class="dc-drag" title="按住拖动窗口（点色=状态：绿空闲/黄回复中/蓝完成/红出错）" style="position:absolute;left:0;top:0;width:30px;height:30px;cursor:move;touch-action:none;z-index:4;">'+
            '<span class="dc-drag-dot" style="position:absolute;left:9px;top:' + (isMob ? '4px' : '9px') + ';width:6px;height:6px;border-radius:50%;background:#3fb950;display:block;box-shadow:0 0 5px rgba(63,185,80,.55);"></span>'+
            '</div>'+
            '<div class="dc-tabs" style="display:flex;justify-content:flex-end;gap:5px;padding:2px 5px 2px 28px;background:rgba(0,0,0,.35);font-size:9px;flex-shrink:0;z-index:2;">'+
            '<span class="dc-tab" data-tab="log" style="cursor:pointer;padding:1px 6px;border-radius:4px;">事件</span>'+
            '<span class="dc-tab" data-tab="console" style="cursor:pointer;padding:1px 6px;border-radius:4px;">控制台</span>'+
            '</div>'+
            '<div class="dc-stage" style="display:flex;align-items:center;padding:3px 8px 3px 10px;background:rgba(26,36,30,.85);font-size:10px;color:#c3d0c8;flex-shrink:0;z-index:2;">'+
            '<span class="dc-stage-text" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">空闲</span>'+
            '</div>'+
            '<div class="dc-bodywrap" style="position:relative;flex:1;overflow:hidden;">'+
            '<pre class="dc-body" style="position:absolute;left:0;top:0;width:182%;height:182%;transform:scale(0.55);transform-origin:0 0;margin:0;padding:2px 3px;overflow:auto;font-size:8px;line-height:1.2;white-space:pre-wrap;word-break:break-all;color:#b9c2cc;-webkit-text-size-adjust:100%;text-size-adjust:100%;"></pre>'+
            '</div>'+
            '<div class="dc-resize" title="拖动调整大小" style="position:absolute;right:0;bottom:0;width:22px;height:22px;cursor:nwse-resize;touch-action:none;z-index:3;">'+
            '<span style="position:absolute;right:0;bottom:0;width:7px;height:7px;display:block;background:linear-gradient(135deg,transparent 40%,rgba(126,231,135,.55) 40%);border-bottom-right-radius:6px;"></span>'+
            '</div>';
        document.body.appendChild(win);
        consoleWin = win;   //  关键修复：必须登记窗口引用，否则每次点击都被误判为"创建失败"
        // 用非模态 show()：同样进 top layer，但不挡页面（可继续操作酒馆）
        let shownBy = 'none';
        try {
            if (typeof win.show === 'function') { win.show(); shownBy = 'show'; }
            else if (typeof win.showModal === 'function') { win.showModal(); shownBy = 'modal'; }
        } catch (_) {
            try { if (typeof win.showModal === 'function') { win.showModal(); shownBy = 'modal'; } } catch (__) {}
        }
        win.style.display = 'flex';
        win.addEventListener('close', () => {
            clearInterval(consoleTimer); consoleTimer = null;
            consoleWin = null; consoleApplyDims = null; consoleApplyFont = null; consoleClose = null;
            try { win.remove(); } catch (_) {}
        });
        // 自检：窗口是否真的落在可视区内；若不在，立即改挂到设置面板里（那里一定看得见）
        setTimeout(() => {
            try {
                if (!document.body.contains(win)) return;
                const r = win.getBoundingClientRect();
                let onTop = false;
                try {
                    const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                    onTop = !!(el && (win === el || win.contains(el)));
                } catch (_) {}
                const visible = r.width > 60 && r.height > 60 && r.bottom > 10 && r.right > 10 &&
                    r.top < (window.innerHeight - 10) && r.left < (window.innerWidth - 10) && onTop;
                push({ t: now(), kind: 'info', note: 'win-check '+ shownBy + 'rect='+ Math.round(r.left) + ','+ Math.round(r.top) + ''+ Math.round(r.width) + 'x'+ Math.round(r.height) + 'top='+ (onTop ? 1 : 0) });
                if (!visible) {
                    try { win.close(); } catch (_) {}
                    try { win.remove(); } catch (_) {}
                    consoleWin = null;
                    mountInlineLog();
                    showToast('日志已显示在「扩展设置 →诊断探针&通知」面板内');
                }
            } catch (_) {}
        }, 120);
        const body = win.querySelector('.dc-body');
        // 悬浮窗字号：手机沿用整体缩放（绕开 Safari 最小字号），PC 端正常字号不再缩到看不清
        const applyLogFont = () => {
            try {
                const mobile = window.innerWidth <= 768;
                const mode = cfg().logFont || 'auto';
                const tabsEl = win.querySelector('.dc-tabs');
                const stageBar = win.querySelector('.dc-stage');
                if (mobile) {
                    const presets = { s: [8, 0.55], m: [9, 0.65], l: [10, 0.78] };
                    const key = (mode === 'auto') ? 's' : ((presets[mode] ? mode : 's'));
                    const fp = presets[key][0], sc = presets[key][1];
                    body.style.fontSize = fp + 'px';
                    body.style.lineHeight = '1.25';
                    body.style.transform = 'scale(' + sc + ')';
                    body.style.transformOrigin = '0 0';
                    body.style.width = (100 / sc).toFixed(2) + '%';
                    body.style.height = (100 / sc).toFixed(2) + '%';
                    body.style.padding = '2px 3px';
                    if (tabsEl) tabsEl.style.fontSize = '9px';
                    if (stageBar) stageBar.style.fontSize = '10px';
                } else {
                    const presets = { s: 10, m: 12, l: 15 };
                    const key = (mode === 'auto') ? 'm' : ((presets[mode] ? mode : 'm'));
                    const fp = presets[key];
                    body.style.fontSize = fp + 'px';
                    body.style.lineHeight = '1.45';
                    body.style.transform = 'none';
                    body.style.width = '100%';
                    body.style.height = '100%';
                    body.style.padding = '4px 6px';
                    if (tabsEl) tabsEl.style.fontSize = Math.max(11, fp - 1) + 'px';
                    if (stageBar) stageBar.style.fontSize = Math.max(11, fp) + 'px';
                }
            } catch (_) {}
        };
        applyLogFont();
        consoleApplyFont = applyLogFont;
        let winTab = cfg().winTab === 'log' ? 'log' : 'console';
        const tabEls = Array.from(win.querySelectorAll('.dc-tab'));
        const paintTabs = () => tabEls.forEach(t => {
            const on = t.dataset.tab === winTab;
            t.style.background = on ? 'rgba(46,104,60,.6)' : 'transparent';
            t.style.color = on ? '#e6edf3' : '#8b949e';
        });
        tabEls.forEach(t => t.addEventListener('click', (e) => {
            e.stopPropagation();
            winTab = t.dataset.tab;
            const cc = cfg(); cc.winTab = winTab; save();
            paintTabs();
            refresh();
        }));
        paintTabs();
        const stageEl = win.querySelector('.dc-stage-text');
        const dragDotEl = win.querySelector('.dc-drag-dot');
        const paintStage = () => {
            try {
                // 阶段看门狗：清理卡死/超时的旧状态
                genStageTick();
                const st = genStageText();
                if (stageEl && stageEl.textContent !== st.txt) stageEl.textContent = st.txt;
                if (dragDotEl) { dragDotEl.style.background = st.col; dragDotEl.style.boxShadow = '0 0 5px ' + st.col; }
            } catch (_) {}
        };
        paintStage();
        clearInterval(stageTimer);
        stageTimer = setInterval(paintStage, 400);
        const applyDims = () => {
            const vv = window.visualViewport;
            const vw = Math.round(vv ? vv.width : window.innerWidth);
            const vh = Math.round(vv ? vv.height : window.innerHeight);
            const ox = vv ? vv.offsetLeft : 0;
            const oy = vv ? vv.offsetTop : 0;
            if (window.innerWidth <= 768) {
                // 手机：竖长条小窗（靠右停靠）；默认很小，可拖右下角放大
                const map = { s: [0.22, 0.18], m: [0.36, 0.32], l: [0.58, 0.50] };
                const mm = map[cfg().winSize] || map.s;
                const cc = cfg();
                let w = cc.winW > 0 ? cc.winW : Math.round(vw * mm[0]);
                let h = cc.winH > 0 ? cc.winH : Math.round(vh * mm[1]);
                w = Math.min(vw - 10, Math.max(88, w));
                h = Math.min(vh - 14, Math.max(108, h));
                let lx = Math.round(ox + vw - w - 5);
                let ty = Math.round(oy + Math.max(8, vh * 0.08));
                if (cc.winX >= 0 && cc.winY >= 0) {
                    lx = Math.max(ox, Math.min(ox + vw - w, Math.round(cc.winX)));
                    ty = Math.max(oy, Math.min(oy + vh - h, Math.round(cc.winY)));
                }
                win.style.left = lx + 'px';
                win.style.top = ty + 'px';
                win.style.right = 'auto'; win.style.bottom = 'auto';
                win.style.width = w + 'px'; win.style.height = h + 'px';
                win.style.maxHeight = 'none';
                win.style.borderRadius = '10px';
            } else {
                const d2 = winDims();
                win.style.left = 'auto'; win.style.top = 'auto';
                win.style.right = '16px'; win.style.bottom = '80px';
                win.style.width = d2.w; win.style.height = d2.h;
            }
        };
        applyDims();
        consoleApplyDims = applyDims;
        const onRs = () => { try { if (document.body.contains(win)) { applyDims(); applyLogFont(); } } catch (_) {} };
        window.addEventListener('resize', onRs);
        try { if (window.visualViewport) window.visualViewport.addEventListener('resize', onRs); } catch (_) {}
        // 右下角拖拽调大小（松手记住，下次沿用）
        const rz = win.querySelector('.dc-resize');
        let rzStart = null;
        rz.addEventListener('pointerdown', (e) => {
            e.preventDefault(); e.stopPropagation();
            const r = win.getBoundingClientRect();
            rzStart = { x: e.clientX, y: e.clientY, w: r.width, h: r.height };
            try { rz.setPointerCapture(e.pointerId); } catch (_) {}
        });
        rz.addEventListener('pointermove', (e) => {
            if (!rzStart) return;
            const w = Math.max(88, Math.min(window.innerWidth - 10, rzStart.w + (e.clientX - rzStart.x)));
            const h = Math.max(108, Math.min(window.innerHeight - 14, rzStart.h + (e.clientY - rzStart.y)));
            win.style.width = Math.round(w) + 'px';
            win.style.height = Math.round(h) + 'px';
        });
        rz.addEventListener('pointerup', () => {
            if (!rzStart) return;
            rzStart = null;
            try {
                const r = win.getBoundingClientRect();
                const c = cfg();
                c.winW = Math.round(r.width); c.winH = Math.round(r.height);
                save();
                showToast('已记住这个大小');
            } catch (_) {}
        });
        // 左上角小绿点：用 document 级监听（不依赖指针捕获，手指滑出小点也能拖）
        const dg = win.querySelector('.dc-drag');
        let dgStart = null;
        let lastDragEnd = 0;
        let lastStartAt = 0;
        const dgMove = (e) => {
            if (!dgStart) return;
            const p = (e.touches && e.touches[0]) || e;
            if (!p) return;
            try { e.preventDefault(); } catch (_) {}
            const nx = Math.max(0, Math.min(window.innerWidth - 30, dgStart.l + (p.clientX - dgStart.x)));
            const ny = Math.max(0, Math.min(window.innerHeight - 30, dgStart.t + (p.clientY - dgStart.y)));
            win.style.left = nx + 'px'; win.style.top = ny + 'px';
            win.style.right = 'auto'; win.style.bottom = 'auto';
        };
        const dgEnd = () => {
            if (!dgStart) return;
            dgStart = null;
            lastDragEnd = Date.now();
            document.removeEventListener('pointermove', dgMove, true);
            document.removeEventListener('pointerup', dgEnd, true);
            document.removeEventListener('touchmove', dgMove, true);
            document.removeEventListener('touchend', dgEnd, true);
            try {
                const r = win.getBoundingClientRect();
                const c = cfg();
                c.winX = Math.round(r.left); c.winY = Math.round(r.top);
                save();
            } catch (_) {}
        };
        const dgStartFn = (cx, cy, ev) => {
            if (Date.now() - lastStartAt < 80) return;
            lastStartAt = Date.now();
            if (ev) { try { ev.preventDefault(); ev.stopPropagation(); } catch (_) {} }
            const r = win.getBoundingClientRect();
            dgStart = { x: cx, y: cy, l: r.left, t: r.top };
            document.addEventListener('pointermove', dgMove, true);
            document.addEventListener('pointerup', dgEnd, true);
            document.addEventListener('touchmove', dgMove, { passive: false, capture: true });
            document.addEventListener('touchend', dgEnd, true);
        };
        dg.addEventListener('pointerdown', (e) => dgStartFn(e.clientX, e.clientY, e));
        dg.addEventListener('touchstart', (e) => {
            const t = e.touches && e.touches[0];
            if (t) dgStartFn(t.clientX, t.clientY, e);
        }, { passive: false });
        const closeWin = (openPip) => {
            clearInterval(consoleTimer); consoleTimer = null;
            clearInterval(stageTimer); stageTimer = null;
            consoleWin = null; consoleApplyDims = null; consoleApplyFont = null; consoleClose = null;
            try { if (typeof win.close === 'function') win.close(); } catch (_) {}
            try { win.remove(); } catch (_) {}
            // 画中画开关为开：关窗时顺手进入画中画，后台继续看日志；为关则彻底停掉
            try {
                if (openPip) startPip(null);
                else { stopPipLoops(); if (pipVideo) pipVideo.pause(); }
            } catch (_) {}
        };
        consoleClose = closeWin;
        // 没有顶栏：单击日志区域 = 收起窗口并进入画中画（刚拖过的不算）
        win.addEventListener('click', (e) => {
            const tgt = e.target;
            if (tgt && tgt.classList && (tgt.classList.contains('dc-drag') || tgt.classList.contains('dc-drag-dot') || tgt.classList.contains('dc-resize'))) return;
            if (tgt && tgt.parentElement && tgt.parentElement.classList && tgt.parentElement.classList.contains('dc-resize')) return;
            if (tgt && tgt.classList && tgt.classList.contains('dc-tab')) return;
            if (Date.now() - lastDragEnd < 450) return;
            closeWin(true);
        });
        async function refresh() {
            if (consolePaused || !document.body.contains(win)) return;
            try {
                const url = (winTab === 'log' ? eventLogUrl() : consoleUrl()) + '&t=' + Date.now();
                const res = await window.fetch(url);
                let text = await res.text();
                if (winTab === 'log') {
                    text = text.trim().split('\n').filter(Boolean).slice(-cfg().consoleLines).map(l => {
                        try {
                            const o = JSON.parse(l);
                            if (o.kind === 'fetch') return o.t + '  ' + o.ms + 'ms  ' + o.status + '  ' + logUrlCn(o.url || '');
                            if (o.kind === 'ttft') return o.t + '  首包 ' + (o.ms / 1000).toFixed(2) + 's  <- 接口/线路延时' + (o.note ? '（' + o.note + '）' : '');
                            if (o.kind === 'stats') return o.t + '  [统计] ' + (o.note || '');
                            if (o.kind === 'fail') return o.t + '  [失败] ' + (o.sm ? o.sm + ' ' : '') + (o.ms / 1000).toFixed(1) + 's  ' + (o.note || '');
                            if (o.kind === 'event') return o.t + '  [事件] ' + logEventCn(o.event);
                            if (o.kind === 'stage') return o.t + '  [阶段] ' + (o.note || '');
                            if (o.kind === 'srv') return o.t + '  [服务端] ' + (o.note || '');
                            if (o.kind === 'info') return o.t + '  ' + logInfoCn(o.note || '');
                            return o.t + '  ' + (o.kind || '') + '  ' + (o.note || '');
                        } catch (_) { return l; }
                    }).join('\n');
                }
                if (!document.body.contains(win)) return;
                const nearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 60;
                body.textContent = text;
                if (nearBottom) body.scrollTop = body.scrollHeight;
            } catch (_) {}
        }
        refresh();
        clearInterval(consoleTimer);
        consoleTimer = setInterval(refresh, Number(cfg().refreshMs) || 2500);
        return true;
    } catch (e) {
        const msg = String((e && e.message) || e) + '| '+ String((e && e.stack) || '').split('\n').slice(0, 2).join('');
        window.__diagLastErr = msg;
        push({ t: now(), kind: 'error', where: 'buildConsoleWindow', msg });
        directReport({ t: now(), kind: 'error', where: 'buildConsoleWindow', msg });
        showErrorCard('日志窗口创建失败：\n'+ msg);
        return false;
    }
}
// 兜底：把日志直接嵌进「扩展设置 →诊断探针&通知」面板里（在文档流内，一定看得见）
let inlineTimer = null;
function mountInlineLog() {
    try {
        const host = document.getElementById('diag-settings-block');
        if (!host) return false;
        let box = document.getElementById('diag-inline-log');
        if (!box) {
            box = document.createElement('pre');
            box.id = 'diag-inline-log';
            box.style.cssText = 'margin-top:10px;height:45vh;max-height:45vh;overflow:auto;background:#0a0e14;color:#c9d1d9;border:1px solid rgba(120,200,120,.4);border-radius:10px;padding:8px;font:12px/1.5 ui-monospace,monospace;white-space:pre-wrap;word-break:break-all;';
            host.appendChild(box);
        }
        const pull = () => {
            window.fetch(consoleUrl() + '&t='+ Date.now())
                .then(r => r.text())
                .then(t => {
                    const near = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
                    box.textContent = t;
                    if (near) box.scrollTop = box.scrollHeight;
                }).catch(() => {});
        };
        pull();
        if (inlineTimer) clearInterval(inlineTimer);
        inlineTimer = setInterval(pull, Number(cfg().refreshMs) || 2500);
        try { box.scrollIntoView({ block: 'center'}); } catch (_) { try { box.scrollIntoView(); } catch (__) {} }
        return true;
    } catch (_) { return false; }
}

function toggleConsoleWindow() {
    // 任何一次点击都留痕：万一仍无反应，我远程能看到"点击已到达"还是"根本没触发"
    try {
        push({ t: now(), kind: 'info', note: 'orb-click/打开日志窗口'});
        directReport({ t: now(), kind: 'info', note: 'open-console-click'});
    } catch (_) {}
    // 旧引用若已不在页面上（失效），不要当"已打开"而吞掉点击
    if (consoleWin && !document.body.contains(consoleWin)) consoleWin = null;
    if (consoleWin && consoleWin.tagName === 'DIALOG'&& !consoleWin.open) {
        try { consoleWin.remove(); } catch (_) {}
        consoleWin = null;
    }
    if (consoleWin) {
        if (typeof consoleClose === 'function') { consoleClose(); return; }
        try { consoleWin.remove(); } catch (_) {}
        consoleWin = null; consoleApplyDims = null;
        return;
    }
    showToast('正在打开日志窗口…');
    const ok = buildConsoleWindow();
    if (!ok) {
        showErrorCard('日志窗口创建失败，请截图下方内容反馈：'+ (window.__diagLastErr || '未知错误'));
        return;
    }
    // 画中画与日志窗已解绑：开窗不再触发任何画中画动作
}

// 轻量提示条（让每次点击都有可见反馈）
function showToast(msg) {
    try {
        let t = document.getElementById('diag-toast');
        if (t) t.remove();
        t = document.createElement('div');
        t.id = 'diag-toast';
        t.textContent = msg;
        t.style.cssText = 'position:fixed;left:50%;bottom:16%;transform:translateX(-50%);z-index:2147483600;background:rgba(12,14,20,.95);color:#c9d1d9;border:1px solid rgba(120,200,120,.5);border-radius:10px;padding:8px 14px;font-size:13px;max-width:82vw;text-align:center;';
        document.body.appendChild(t);
        setTimeout(() => { try { t.remove(); } catch (_) {} }, 1800);
    } catch (_) {}
}

// 页内错误卡片（替代新标签页兜底）
function showErrorCard(msg) {
    try {
        let card = document.getElementById('diag-error-card');
        if (card) card.remove();
        card = document.createElement('div');
        card.id = 'diag-error-card';
        card.style.cssText = 'position:fixed;left:12px;right:12px;top:20%;z-index:2147483600;background:rgba(40,12,12,.96);color:#ffb4b4;border:1px solid #e05252;border-radius:12px;padding:14px;font-size:13px;line-height:1.6;box-shadow:0 10px 30px rgba(0,0,0,.5);';
        card.innerHTML = '<b>诊断探针&通知 · 错误</b><div style="margin-top:8px;word-break:break-all;">'+ String(msg).replace(/</g, '&lt;') + '</div>'+
            '<div style="margin-top:10px;text-align:right;"><button style="background:#e05252;border:none;color:#fff;padding:4px 12px;border-radius:6px;">关闭</button></div>';
        card.querySelector('button').onclick = () => card.remove();
        document.body.appendChild(card);
    } catch (_) {}
}

// ----------  画中画保活（双保险：音轨自动PiP + visibilitychange请求） ----------
function ensurePipMedia() {
    if (pipCanvas && pipVideo) return;
    pipCanvas = document.createElement('canvas');
    // 画中画固定 180x320（窄版竖条）：宽度减半（360→180），高度保持 320
    pipCanvas.width = 180;
    pipCanvas.height = 320;
    pipCtx = pipCanvas.getContext('2d');
    pipVideo = document.createElement('video');
    // 参照 Mini-Loader：静音 + 纯画面，不混音轨（带声音反而更容易被系统当音频播掉）
    pipVideo.muted = true;
    pipVideo.volume = 0;
    pipVideo.autoplay = true;
    pipVideo.controls = true;
    pipVideo.playsInline = true;
    try {
        pipVideo.autoPictureInPicture = true;
        pipVideo.disablePictureInPicture = false;
        pipVideo.setAttribute('autopictureinpicture', '');
    } catch (_) {}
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
// 窄版换行：优先按「 · 」分隔段折行，避免把词/插件名从中间劈开；单段过长才按字符折
function wrapSegments(ctx, text, maxW, maxLines) {
    const segs = String(text || '').split(' · ');
    const lines = [];
    let cur = '';
    const pushCur = () => { if (cur) { lines.push(cur); cur = ''; } };
    for (let si = 0; si < segs.length; si++) {
        const seg = segs[si];
        const test = cur ? (cur + ' · ' + seg) : seg;
        if (ctx.measureText(test).width <= maxW) { cur = test; continue; }
        if (!cur && ctx.measureText(seg).width <= maxW) { cur = seg; continue; }
        // 当前行放不下这一段：先把已攒的行收掉
        if (cur) pushCur();
        if (lines.length >= maxLines) break;
        if (ctx.measureText(seg).width <= maxW) {
            cur = seg;
        } else {
            // 单段自身超宽：按字符折，最多折 2 行
            const parts = wrapLines(ctx, seg, 0, 0, maxW, 0, 2);
            for (let i = 0; i < parts.length - 1; i++) {
                if (lines.length < maxLines) lines.push(parts[i]);
            }
            cur = parts.length ? parts[parts.length - 1] : '';
        }
    }
    if (cur && lines.length < maxLines) lines.push(cur);
    return lines.slice(0, maxLines);
}
function drawPipCanvas() {
    if (!pipCtx) return;
    const w = pipCanvas.width, h = pipCanvas.height;   // 180 x 320（窄版）
    const narrow = w <= 240;
    pipCtx.fillStyle = '#0a0e14';
    pipCtx.fillRect(0, 0, w, h);

    // 看门狗：清理卡死状态（含完成/失败 5 分钟回空闲）
    genStageTick();
    const st = genStageText();
    const col = st.col;

    // 主状态置顶；窄版：小圆点 + 小一号字，按「 · 」分段折行
    const dotX = narrow ? 14 : 20, dotY = narrow ? 18 : 26, dotR = narrow ? 4 : 5;
    pipCtx.fillStyle = col;
    pipCtx.beginPath();
    pipCtx.arc(dotX, dotY, dotR, 0, Math.PI * 2);
    pipCtx.fill();
    const mainX = narrow ? 22 : 34;
    const mainLH = narrow ? 17 : 22;
    const mainTop = narrow ? 6 : 10;
    const mainFont = narrow ? 'bold 12px monospace' : 'bold 18px monospace';
    pipCtx.font = mainFont;
    const mainW = w - mainX - (narrow ? 4 : 8);
    const mainLines = narrow ? wrapSegments(pipCtx, st.txt, mainW, 4) : wrapLines(pipCtx, st.txt, 0, 0, mainW, mainLH, 2);
    pipCtx.fillStyle = (GEN.phase === 'idle') ? '#8b949e' : (GEN.phase === 'fail' ? '#ff9a9a' : '#e6edf3');
    const mainBase = mainTop + (narrow ? 12 : 17);
    mainLines.forEach((l, i) => pipCtx.fillText(l, mainX, mainBase + i * mainLH));
    let yTop = mainTop + mainLines.length * mainLH;

    // 完成时补一行统计明细：
    //  - 多轮回复（百宝库拆段）：每轮耗时 + 末轮输出 Token
    //  - 单轮回复：输出 Token / 帧数 / 发送 Token（首字、总耗时、速度在主状态里）
    if (GEN.phase === 'done') {
        const rep = GEN.reply;
        let sub = '';
        if (rep && rep.rounds && rep.rounds.length > 1) {
            const lastR = rep.rounds[rep.rounds.length - 1];
            sub = '共' + rep.rounds.length + '轮 ' + rep.rounds.map(r => (r.ms / 1000).toFixed(1) + 's').join(' + ');
            if (lastR.outTok > 0) sub += ' · 末轮 ' + (lastR.actual ? '' : '~') + _fmtTok(lastR.outTok) + ' tok';
        } else if (GEN.stat) {
            const s2 = GEN.stat;
            const arr = [];
            if (s2.outTok > 0) arr.push('输出 ' + (s2.actual ? '' : '~') + _fmtTok(s2.outTok) + ' tok');
            if (s2.frames > 0) arr.push(s2.frames + ' 帧');
            if (s2.inTok > 0) arr.push('发送 ' + _fmtTok(s2.inTok) + ' tok');
            if (arr.length) sub = arr.join(' · ');
        }
        if (sub) {
            const subLH = narrow ? 12 : 17;
            pipCtx.font = narrow ? '10px monospace' : '12px monospace';
            const subLines = narrow
                ? wrapSegments(pipCtx, sub, w - 16, 3)
                : wrapLines(pipCtx, sub, 0, 0, w - 28, subLH, 2);
            pipCtx.fillStyle = '#8b949e';
            subLines.forEach((ln, i) => pipCtx.fillText(ln, narrow ? 8 : 16, yTop + (narrow ? 9 : 12) + i * subLH));
            yTop += subLines.length * subLH + (narrow ? 1 : 2);
        }
    }

    // 分隔
    const divY = yTop + (narrow ? 4 : 6);
    pipCtx.strokeStyle = 'rgba(126,231,135,.18)';
    pipCtx.beginPath(); pipCtx.moveTo(narrow ? 8 : 12, divY); pipCtx.lineTo(w - (narrow ? 8 : 12), divY); pipCtx.stroke();
    const headBase = divY + (narrow ? 11 : 16);
    pipCtx.fillStyle = '#8b949e';
    pipCtx.font = narrow ? '10px monospace' : '12px monospace';
    pipCtx.fillText('阶段记录', narrow ? 9 : 14, headBase);
    const tlTop = headBase + (narrow ? 2 : 5);
    const tl = GEN.tl || [];
    const footerTop = h - 24;
    if (!tl.length) {
        pipCtx.fillStyle = '#5b6570';
        pipCtx.font = narrow ? '10px monospace' : '13px monospace';
        pipCtx.fillText('还没有发送过消息', narrow ? 11 : 16, tlTop + (narrow ? 11 : 15));
    } else if (narrow) {
        // 窄版：优先一行；放不下就在「·」处折成两行（如「第2轮（柏宝书）」/「·请求上游」），从最新往前装
        const lh = 13, font = '10px monospace', maxW = w - 22;
        pipCtx.font = font;
        const picked = [];
        let used = 0, avail = footerTop - 3 - tlTop;
        for (let i = tl.length - 1; i >= 0 && picked.length < 4; i--) {
            const e = tl[i];
            const full = e.t + ' ' + e.n;
            let lines;
            if (pipCtx.measureText(full).width <= maxW) lines = [full];
            else {
                const dot = e.n.indexOf('·');
                if (dot > 0) {
                    const l1 = e.t + ' ' + e.n.slice(0, dot);
                    const l2 = e.n.slice(dot);
                    if (pipCtx.measureText(l1).width <= maxW && pipCtx.measureText(l2).width <= maxW) lines = [l1, l2];
                }
                if (!lines) lines = wrapLines(pipCtx, full, 0, 0, maxW, lh, 2);
            }
            const gap = picked.length ? 2 : 0;
            const need = lines.length * lh + gap;
            if (picked.length && used + need > avail) break;
            picked.unshift({ lines: lines, on: i === tl.length - 1 });
            used += need;
        }
        let ty = tlTop + 1;
        picked.forEach((it, idx) => {
            pipCtx.fillStyle = it.on ? col : '#7d8791';
            it.lines.forEach((ln, j) => pipCtx.fillText(ln, 11, ty + 10 + j * lh));
            ty += it.lines.length * lh + (idx < picked.length - 1 ? 2 : 0);
        });
    } else {
        // 宽版（保留）：按可用高度最多 4 条；太长自动缩小字号
        const maxShow = Math.max(1, Math.min(4, Math.floor((footerTop - 6 - tlTop - 8) / 17) + 1));
        const show = tl.slice(-maxShow);
        let ty = tlTop + 10;
        show.forEach((e, i) => {
            const on = (i === show.length - 1);
            pipCtx.fillStyle = on ? col : '#7d8791';
            const label = e.t + '  ' + e.n;
            pipCtx.font = '13px monospace';
            if (pipCtx.measureText(label).width > w - 32) pipCtx.font = '11px monospace';
            pipCtx.fillText(label, 16, ty);
            ty += 17;
        });
    }

    // 底部状态条
    pipCtx.fillStyle = 'rgba(0,0,0,.5)';
    pipCtx.fillRect(0, h - 24, w, 24);
    pipCtx.fillStyle = '#7ee787';
    pipCtx.font = narrow ? '9px monospace' : '11px monospace';
    pipCtx.fillText(isPipActive ? '画中画运行中 · 每秒刷新' : '画中画未激活', narrow ? 8 : 12, h - 8);
}

function applyPipDims() {
    if (!pipCanvas) return;
    pipCanvas.width = 180;
    pipCanvas.height = 320;
    drawPipCanvas();
}
function updatePipText() {
    try {
        window.fetch(consoleUrl() + '&t='+ Date.now())
            .then(res => res.text())
            .then(t => { pipLatestText = t || '(空)'; })
            .catch(() => { pipLatestText = '(拉取失败，稍后重试)'; });
    } catch (_) {}
}
function startPipLoops() {
    // 画中画现在只显示"生成状态"，不再轮询控制台文本（省请求、省电）
    if (pipTextTimer) { clearInterval(pipTextTimer); pipTextTimer = null; }
    drawPipCanvas();
    if (!pipDrawTimer) pipDrawTimer = setInterval(drawPipCanvas, 1000);
}
function stopPipLoops() {
    if (pipTextTimer) { clearInterval(pipTextTimer); pipTextTimer = null; }
    if (pipDrawTimer) { clearInterval(pipDrawTimer); pipDrawTimer = null; }
}
// 打开日志窗时"武装"画中画：借这次点击手势把带音轨的视频流播放起来，
// 之后 Safari 一滑到后台，系统就会自动把画面接管成画中画
let pipArmed = false;
function armPipForBackground() {
    try {
        ensurePipMedia();
        try { if (pipVideo && !pipVideo.isConnected) document.body.appendChild(pipVideo); } catch (_) {}
        startPipLoops();
        try { if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume(); } catch (_) {}
        const p = pipVideo.play();
        if (p && p.catch) p.catch(() => {});
        if (!pipArmed) {
            pipArmed = true;
            push({ t: now(), kind: 'info', note: '画中画已待命：滑出 Safari 自动进入画中画'});
        }
    } catch (_) {}
}
function startPip(btn) {
    ensurePipMedia();
    startPipLoops();
    const p = pipVideo.play();
    if (p && p.catch) p.catch(() => {});
    const enter = (tag) => {
        if (!pipVideo) return;
        if (document.pictureInPictureElement) return;
        if (typeof pipVideo.webkitSetPresentationMode === 'function') {
            try {
                pipVideo.webkitSetPresentationMode('picture-in-picture');
                push({ t: now(), kind: 'info', note: '画中画请求成功发出(webkit,'+ tag + ')'});
                setTimeout(() => {
                    if (document.pictureInPictureElement) isPipActive = true;
                }, 800);
                return;
            } catch (e) {
                push({ t: now(), kind: 'info', note: 'webkit 画中画失败('+ tag + '):'+ String(e && e.message) });
            }
        }
        if (typeof pipVideo.requestPictureInPicture === 'function') {
            pipVideo.requestPictureInPicture().then(() => {
                isPipActive = true;
                if (btn) btn.textContent = '后台保活:开';
                push({ t: now(), kind: 'info', note: '画中画开启(requestPiP,'+ tag + ')'});
            }).catch(() => {
                push({ t: now(), kind: 'info', note: '画中画请求被拒('+ tag + '),状态='+ pipVideo.readyState + 'paused='+ pipVideo.paused });
            });
        } else {
            push({ t: now(), kind: 'info', note: '此浏览器不支持网页画中画('+ tag + ')'});
        }
    };
    // 立刻试一次（手势内），再等视频真正出帧后补一次
    enter('立即');
    try {
        pipVideo.addEventListener('playing', () => enter('playing'), { once: true });
        setTimeout(() => enter('延迟'), 700);
    } catch (_) {}
}
function stopPip(btn) {
    try { if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {}); } catch (_) {}
    try { if (pipVideo && pipVideo.webkitSetPresentationMode) pipVideo.webkitSetPresentationMode('inline'); } catch (_) {}
    stopPipLoops();
    isPipActive = false;
    if (btn) btn.textContent = '后台保活:关';
}
function togglePip(btn) {
    if (isPipActive) { stopPip(btn); return; }
    startPip(btn);
}
// 彻底重建画中画管线（切换横竖屏时用，保证画布尺寸真正生效）
function resetPipMedia() {
    try { if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {}); } catch (_) {}
    try { if (pipStream) pipStream.getTracks().forEach(t => t.stop()); } catch (_) {}
    try { if (pipVideo) { pipVideo.pause(); pipVideo.srcObject = null; pipVideo.remove(); } } catch (_) {}
    pipCanvas = null; pipCtx = null; pipVideo = null; pipStream = null;
    isPipActive = false;
}
// Safari 滑到后台时自动请求画中画（双保险之一）
function tryEnterPip(src) {
    try {
        if (!pipVideo) return;
        if (document.pictureInPictureElement) return;
        try { if (pipVideo.paused) { const p = pipVideo.play(); if (p && p.catch) p.catch(() => {}); } } catch (_) {}
        if (typeof pipVideo.webkitSetPresentationMode === 'function') {
            pipVideo.webkitSetPresentationMode('picture-in-picture');
            push({ t: now(), kind: 'info', note: src + '→ 自动画中画(webkitSetPresentationMode)'});
        } else if (typeof pipVideo.requestPictureInPicture === 'function') {
            pipVideo.requestPictureInPicture().then(() => {
                push({ t: now(), kind: 'info', note: src + '→ 自动画中画(requestPictureInPicture)'});
            }).catch(() => {});
        }
    } catch (_) {}
}
document.addEventListener('visibilitychange', () => { if (document.hidden && cfg().pipOn === true) tryEnterPip('visibilitychange'); });
document.addEventListener('pagehide', () => { if (cfg().pipOn === true) tryEnterPip('pagehide'); });
window.addEventListener('blur', () => { if (document.hidden && cfg().pipOn === true) tryEnterPip('blur'); });

// ----------  静音音频保活（兜底） ----------
let kaBtnRef = null;
function toggleKeepalive(btn) {
    kaBtnRef = btn || kaBtnRef;
    try {
        if (kaAudio) {
            kaAudio.pause(); kaAudio = null;
            if (navigator.mediaSession) navigator.mediaSession.playbackState = 'paused';
            if (kaBtnRef) kaBtnRef.textContent = '保活:关';
            return;
        }
        kaAudio = new Audio(makeSilentWavUrl(3));
        kaAudio.loop = true;
        kaAudio.volume = 0.02;
        kaAudio.play().then(() => {
            if (navigator.mediaSession) {
                navigator.mediaSession.metadata = new MediaMetadata({ title: 'SillyTavern 后台保活', artist: 'diag-probe'});
                navigator.mediaSession.playbackState = 'playing';
            }
            if (kaBtnRef) kaBtnRef.textContent = '保活:开';
        }).catch(err => alert('保活启动失败（需要点一下屏幕解锁播放）: '+ err.message));
    } catch (err) { alert('保活失败: '+ err.message); }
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
    return 'data:audio/wav;base64,'+ btoa(bin);
}

// ----------  贴边悬浮球（z-index 拉满，双端可见） ----------
const ORB_W = 28, ORB_H = 36, SNAP = 16;
const orbState = { dock: 'right', y: Math.round(window.innerHeight * 0.45) };
let orbEl = null;
let orbLastAct = 0;
let orbDragGuardUntil = 0;
let orbDragging = false;
// 悬浮球命中检测 + 统一点击入口（document 级兜底，任何东西盖住/拦截都还能触发）
function orbRectHit(x, y) {
    if (!orbEl || !document.body.contains(orbEl)) return false;
    const r = orbEl.getBoundingClientRect();
    return x >= r.left - 14 && x <= r.right + 14 && y >= r.top - 14 && y <= r.bottom + 14;
}
function orbTap(src) {
    const t = Date.now();
    if (orbDragging) return;                 // 正在拖动，不上当
    if (t < orbDragGuardUntil) return;       // 刚拖完，忽略这次
    if (t - orbLastAct < 400) return;        // 多通道防重
    orbLastAct = t;
    try { push({ t: now(), kind: 'info', note: 'orb-tap:'+ src }); } catch (_) {}
    onClickOrb();
}
function tapOnOwnPanel(x, y) {
    try {
        const el = document.elementFromPoint(x, y);
        return !!(el && el.closest && el.closest('#diag-console-win, #diag-error-card, #diag-settings-block, #diag-toast'));
    } catch (_) { return false; }
}
document.addEventListener('pointerup', (e) => {
    if (tapOnOwnPanel(e.clientX, e.clientY)) return;
    if (orbRectHit(e.clientX, e.clientY)) orbTap('doc-pointerup');
}, true);
document.addEventListener('touchend', (e) => {
    const tp = e.changedTouches && e.changedTouches[0];
    if (!tp) return;
    if (tapOnOwnPanel(tp.clientX, tp.clientY)) return;
    if (orbRectHit(tp.clientX, tp.clientY)) orbTap('doc-touchend');
}, true);
function loadOrbState() {
    try {
        const c = cfg();
        orbState.dock = (c.orbDock === 'left') ? 'left' : 'right';
        const r = Number(c.orbY);
        const ratio = (isFinite(r) && r >= 0 && r <= 1) ? r : 0.45;
        orbState.y = Math.round(ratio * window.innerHeight);
    } catch (_) {}
}
function saveOrbState() {
    try {
        const c = cfg();
        c.orbDock = (orbState.dock === 'left') ? 'left' : 'right';
        c.orbY = Math.max(0, Math.min(1, orbState.y / Math.max(1, window.innerHeight)));
        save();
    } catch (_) {}
}
function clampOrbY() {
    orbState.y = Math.max(0, Math.min(Math.max(0, window.innerHeight - ORB_H), orbState.y));
}
function applyOrbPos() {
    if (!orbEl) return;
    clampOrbY();
    orbEl.style.top = orbState.y + 'px';
    orbEl.style.right = orbState.dock === 'right'? '0px': 'auto';
    orbEl.style.left = orbState.dock === 'left'? '0px': 'auto';
    orbEl.style.borderRadius = orbState.dock === 'right'? '9px 0 0 9px': '0 9px 9px 0';
    orbEl.style.transform = orbState.dock === 'right'? 'translateX(4px)': 'translateX(-4px)';
}
function orbDockX() { return orbState.dock === 'right'? window.innerWidth - ORB_W : 0; }
function onClickOrb() { toggleConsoleWindow(); }
function setOrbVisible(v) {
    try {
        if (v && !orbEl) buildOrb();
        if (orbEl) orbEl.style.display = v ? 'flex': 'none';
    } catch (_) {}
}
function buildOrb() {
    if (orbEl) return;
    loadOrbState();
    orbEl = document.createElement('div');
    orbEl.id = 'diag-orb';
    orbEl.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#9aa4ae" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.6 20.4 7v10L12 21.4 3.6 17V7z"/><path d="M9.6 10.6 12 13l-2.4 2.4"/><path d="M13.4 15.4h3"/></svg>';
    orbEl.title = 'ST诊断探针：点击打开日志窗口（双击日志窗可关闭）';
    orbEl.style.cssText = 'position:fixed;z-index:2147483000;top:'+ orbState.y + 'px;width:'+ ORB_W + 'px;height:'+ ORB_H + 'px;display:flex;align-items:center;justify-content:center;background:rgba(28,30,34,.92);color:#9aa4ae;cursor:pointer;touch-action:none;-webkit-touch-callout:none;-webkit-user-select:none;user-select:none;border:1px solid rgba(154,164,174,.45);border-radius:9px 0 0 9px;filter:drop-shadow(0 4px 10px rgba(0,0,0,.28));';
    applyOrbPos();
    document.body.appendChild(orbEl);
    if (cfg().showOrb === false) orbEl.style.display = 'none';
    let activePointer = null, dragging = false, moved = 0, justDragged = false, start = { x: 0, y: 0 };
    orbEl.addEventListener('pointerdown', (e) => {
        activePointer = e.pointerId; dragging = false; moved = 0; orbDragging = false;
        start = { x: e.clientX, y: e.clientY };
        orbEl.style.opacity = '1'; orbEl.style.transition = 'none';
        try { orbEl.setPointerCapture(e.pointerId); } catch (_) {}
    });
    orbEl.addEventListener('pointermove', (e) => {
        if (e.pointerId !== activePointer) return;
        const dx = e.clientX - start.x, dy = e.clientY - start.y;
        if (!dragging && Math.abs(dx) + Math.abs(dy) > 6) { dragging = true; orbDragging = true; }
        if (!dragging) return;
        moved = Math.abs(dx) + Math.abs(dy);
        orbEl.style.transition = 'none';
        orbEl.style.right = 'auto';
        orbEl.style.left = Math.max(0, Math.min(window.innerWidth - ORB_W, orbDockX() + dx)) + 'px';
        orbEl.style.top = Math.max(0, Math.min(window.innerHeight - ORB_H, orbState.y + dy)) + 'px';
        orbEl.style.borderRadius = '9px';
    });
    function onUp(e) {
        if (e.pointerId !== activePointer) return;
        activePointer = null;
        orbEl.style.transition = ''; orbEl.style.opacity = '0.8';
        if (!dragging || moved < 8) {
            orbEl.style.left = 'auto'; applyOrbPos();
            return; // 点击统一交给 click 事件处理（iOS Safari 对 click 更可靠）
        }
        justDragged = true;
        orbDragGuardUntil = Date.now() + 350;
        orbDragging = false;
        const left = parseFloat(orbEl.style.left) || 0;
        const right = window.innerWidth - (left + ORB_W);
        if (left <= SNAP) orbState.dock = 'left';
        else if (right <= SNAP) orbState.dock = 'right';
        else orbState.dock = right < left ? 'right': 'left';
        orbState.y = Math.max(0, Math.min(window.innerHeight - ORB_H, parseFloat(orbEl.style.top) || orbState.y));
        applyOrbPos();
        saveOrbState();
    }
    orbEl.addEventListener('pointerup', onUp);
    orbEl.addEventListener('pointercancel', onUp);
    // 点击入口（局部 + 全局兜底，统一走 orbTap 防重）
    orbEl.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        orbTap('orb-click');
    });
    orbEl.addEventListener('touchend', () => orbTap('orb-touchend'), { passive: true });
    window.addEventListener('resize', () => { if (orbEl) applyOrbPos(); });
}

// ---------- 设置面板 ----------
function injectStyles() {
    if (document.getElementById('diag-probe-style')) return;
    const st = document.createElement('style');
    st.id = 'diag-probe-style';
    st.textContent = [
        /* ===== 设置面板统一设计规范（PC/手机自适应，跟随明暗主题） ===== */
        '#diag-settings-block{--dg-bg:rgba(128,136,148,.10);--dg-bg-h:rgba(128,136,148,.18);--dg-bd:rgba(128,136,148,.38);--dg-accent:#2e7d32;--dg-radius:8px;}',
        '#diag-settings-block *{box-sizing:border-box;}',
        '#diag-settings-block .diag-note{font-size:11px;line-height:1.55;opacity:.65;margin:0 0 4px;}',
        '#diag-settings-block .diag-note b{font-weight:600;}',
        '#diag-settings-block .diag-row{display:grid;grid-template-columns:86px minmax(0,1fr);align-items:center;column-gap:10px;min-height:40px;padding:5px 2px;border-bottom:1px solid rgba(128,136,148,.16);}',
        '#diag-settings-block .diag-row:last-child{border-bottom:none;}',
        '#diag-settings-block .diag-name{font-size:12.5px;font-weight:500;line-height:1.3;white-space:nowrap;opacity:.9;}',
        '#diag-settings-block .diag-ctrl{display:flex;align-items:center;justify-content:flex-end;gap:6px;min-width:0;flex-wrap:nowrap;}',
        /* 选择框 / 数字框 / 文本框：统一 30px 高、圆角、边框、背景，宽度一致对齐 */
        '#diag-settings-block .diag-sel,#diag-settings-block .diag-num,#diag-settings-block .diag-text{height:30px;width:100%;max-width:210px;margin:0;padding:0 9px;border-radius:8px;border:1px solid var(--dg-bd) !important;background:var(--dg-bg) !important;background-image:none !important;color:inherit !important;font-size:12px;font-family:inherit;line-height:1.2;box-shadow:none !important;text-shadow:none !important;outline:none;transition:border-color .15s,background .15s;}',
        '#diag-settings-block .diag-sel,#diag-settings-block .diag-num{max-width:170px;}',
        '#diag-settings-block .diag-sel:focus,#diag-settings-block .diag-num:focus,#diag-settings-block .diag-text:focus{border-color:#4c9a57 !important;background:var(--dg-bg-h) !important;}',
        '#diag-settings-block select.diag-sel{padding-right:6px;-webkit-appearance:menulist;appearance:auto;}',
        '#diag-settings-block .diag-num{text-align:right;-moz-appearance:textfield;}',
        '#diag-settings-block input[type=number]::-webkit-inner-spin-button,#diag-settings-block input[type=number]::-webkit-outer-spin-button{-webkit-appearance:none;margin:0;}',
        '#diag-settings-block .diag-unit{display:flex;align-items:center;position:relative;width:100%;max-width:170px;flex:0 0 auto;}',
        '#diag-settings-block .diag-unit .diag-num{padding-right:26px;}',
        '#diag-settings-block .diag-unit-txt{position:absolute;right:9px;top:50%;transform:translateY(-50%);font-size:10px;opacity:.55;pointer-events:none;line-height:1;}',
        /* 开关：与其他控件同高同圆角，开关态绿色 */
        '#diag-settings-block .diag-sw{width:66px;height:30px;padding:0;border-radius:15px;border:1px solid var(--dg-bd) !important;background:var(--dg-bg) !important;color:inherit !important;font-size:12px;font-weight:600;font-family:inherit;line-height:1;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;box-shadow:none !important;text-shadow:none !important;flex:0 0 auto;transition:background .15s,border-color .15s;}',
        '#diag-settings-block .diag-sw:hover{background:var(--dg-bg-h) !important;}',
        '#diag-settings-block .diag-sw.on{background:var(--dg-accent) !important;border-color:var(--dg-accent) !important;color:#fff !important;}',
        /* 按钮：统一高度和圆角，主操作绿色，次操作中性 */
        '#diag-settings-block .diag-btn{height:30px;min-width:66px;padding:0 12px;border-radius:8px;border:1px solid var(--dg-bd) !important;background:var(--dg-bg) !important;background-image:none !important;color:inherit !important;font-size:12px;font-weight:500;font-family:inherit;line-height:1;white-space:nowrap;display:inline-flex;align-items:center;justify-content:center;gap:4px;cursor:pointer;box-shadow:none !important;text-shadow:none !important;flex:0 0 auto;transition:background .15s,border-color .15s,transform .06s,filter .15s;}',
        '#diag-settings-block .diag-btn:hover{background:var(--dg-bg-h) !important;}',
        '#diag-settings-block .diag-btn:active{transform:translateY(1px);}',
        '#diag-settings-block .diag-btn-primary{background:var(--dg-accent) !important;border-color:var(--dg-accent) !important;color:#fff !important;}',
        '#diag-settings-block .diag-btn-primary:hover{background:var(--dg-accent) !important;filter:brightness(1.12);}',
        '#diag-settings-block .diag-btn-group{display:flex;align-items:center;gap:6px;justify-content:flex-end;flex:0 0 auto;}',
        /* 状态文字：小号单行省略；服务端状态带彩色圆点，文字跟随主题色 */
        '#diag-settings-block .diag-mini{font-size:11px;line-height:1.2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:right;opacity:.72;min-width:0;}',
        '#diag-settings-block .diag-ctrl .diag-mini:empty{display:none;}',
        '#diag-settings-block .diag-state{flex:1;font-weight:500;opacity:.88;}',
        '#diag-settings-block .diag-state::before{content:"";display:inline-block;width:6px;height:6px;border-radius:50%;background:#8b949e;margin-right:5px;vertical-align:middle;position:relative;top:-1px;}',
        '#diag-settings-block .diag-state.ok::before{background:#3fb950;}',
        '#diag-settings-block .diag-state.warn::before{background:#d29922;}',
        '#diag-settings-block .diag-state.err::before{background:#f85149;}',
        /* 手机端：控件加高方便点按，并占满右侧列 */
        '@media (max-width:768px){',
        '#diag-settings-block .diag-row{grid-template-columns:74px minmax(0,1fr);column-gap:8px;min-height:46px;padding:6px 2px;}',
        '#diag-settings-block .diag-name{font-size:12px;}',
        '#diag-settings-block .diag-text{max-width:100%;height:34px;font-size:12.5px;}',
        '#diag-settings-block .diag-sel,#diag-settings-block .diag-num{max-width:140px;height:34px;font-size:12.5px;}',
        '#diag-settings-block .diag-unit{max-width:140px;}',
        '#diag-settings-block .diag-unit .diag-num{padding-right:28px;}',
        '#diag-settings-block .diag-sw{width:72px;height:34px;border-radius:17px;font-size:12.5px;}',
        '#diag-settings-block .diag-btn{height:34px;min-width:70px;padding:0 14px;font-size:12.5px;}',
        '#diag-settings-block .diag-mini{font-size:11px;}',
        '}',
        'dialog#diag-console-win[open]{display:flex !important;color:#c9d1d9;}',
        'dialog#diag-console-win::backdrop{background:rgba(0,0,0,.35);}',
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
        const row = (name, ctrl) => '<div class="diag-row"><span class="diag-name">'+ name + '</span><span class="diag-ctrl">'+ ctrl + '</span></div>';
        block.innerHTML =
            '<div class="inline-drawer">'+
            '<div class="inline-drawer-toggle inline-drawer-header"><b>诊断探针&通知</b><div class="inline-drawer-icon fa-solid fa-chevron-down"></div></div>'+
            '<div class="inline-drawer-content">'+
            '<div class="diag-note" style="margin:2px 0 6px;">静默记录动作耗时；AI 回复完成时推送 Bark。当前版本 <b>v1.15.41</b></div>'+
            row('悬浮球', '<button id="diag_set_orb" class="diag-sw">关</button>') +
            row('日志窗口', '<button id="diag_set_win" class="diag-sw">关</button>') +
            row('画中画', '<button id="diag_set_pip" class="diag-sw">关</button>') +
            row('重启酒馆', '<span id="diag_set_restart_state" class="diag-mini"></span><button id="diag_set_restart" class="diag-btn diag-btn-primary">重启</button>') +
            row('窗口大小', '<select id="diag_set_winsize" class="diag-sel"><option value="s">小</option><option value="m">中</option><option value="l">大</option></select>') +
            row('刷新间隔', '<span class="diag-unit"><input id="diag_set_refresh" class="diag-num" type="number" min="1000" max="10000" step="500"><span class="diag-unit-txt">ms</span></span>') +
            row('日志行数', '<input id="diag_set_lines" class="diag-num" type="number" min="50" max="500" step="50">') +
            row('悬浮窗字号', '<select id="diag_set_logfont" class="diag-sel"><option value="auto">自动</option><option value="s">小</option><option value="m">中</option><option value="l">大</option></select>') +
            row('Bark 地址', '<input id="diag_set_bark" class="diag-text" type="text" placeholder="https://api.day.app/你的KEY">') +
            row('Bark 推送', '<span id="diag_set_bark_state" class="diag-mini">检测中…</span><button id="diag_set_bark_save" class="diag-btn diag-btn-primary">保存并测试</button>') +
            row('服务端', '<span id="diag_set_server" class="diag-mini diag-state">检测中…</span><button id="diag_set_pull" class="diag-btn">拉取新版</button>') +
            row('日志数据', '<span class="diag-btn-group"><button id="diag_set_export" class="diag-btn">导出</button><button id="diag_set_clear" class="diag-btn">清空</button></span>') +
            '</div></div>';
        host.appendChild(block);
        const $ = (id) => block.querySelector('#'+ id);

        const orbBtn = $('diag_set_orb');
        const syncOrb = () => { const on = cfg().showOrb !== false; orbBtn.textContent = on ? '开': '关'; orbBtn.classList.toggle('on', on); };
        syncOrb();
        orbBtn.onclick = () => {
            const cc = cfg(); cc.showOrb = cc.showOrb === false; save();
            setOrbVisible(cc.showOrb !== false); syncOrb();
        };

        const winBtn = $('diag_set_win');
        const syncWin = () => { const on = !!consoleWin; winBtn.textContent = on ? '开': '关'; winBtn.classList.toggle('on', on); };
        syncWin();
        winBtn.onclick = () => {
            if (consoleWin) { try { if (consoleClose) consoleClose(); } catch (_) {} }
            else toggleConsoleWindow();
            setTimeout(syncWin, 80);
        };

        const pipBtn = $('diag_set_pip');
        const syncPip = () => { const on = cfg().pipOn === true; pipBtn.textContent = on ? '开': '关'; pipBtn.classList.toggle('on', on); };
        syncPip();
        pipBtn.onclick = () => {
            const cc = cfg();
            cc.pipOn = cc.pipOn !== true;
            save();
            try {
                if (cc.pipOn) startPip(pipBtn);
                else { stopPip(pipBtn); resetPipMedia(); }
            } catch (_) {}
            setTimeout(syncPip, 500);
        };

        const rstBtn = $('diag_set_restart');
        const rstState = $('diag_set_restart_state');
        let rstTimer = null;
        const startRestartCountdown = () => {
            if (rstTimer) { try { clearInterval(rstTimer); } catch (_) {} rstTimer = null; }
            let n = 15;
            const tick = () => {
                if (n > 0) {
                    rstState.textContent = '已触发·' + n + '秒后刷新';
                    n--;
                } else {
                    try { clearInterval(rstTimer); } catch (_) {} rstTimer = null;
                    rstState.textContent = '已重启·请刷新页面';
                    rstBtn.disabled = false;
                    rstBtn.dataset.busy = '';
                }
            };
            tick();
            rstTimer = setInterval(tick, 1000);
        };
        rstBtn.onclick = () => {
            if (rstBtn.dataset.busy === '1') return;
            rstBtn.dataset.busy = '1';
            rstBtn.disabled = true;
            rstState.textContent = '触发中…';
            window.fetch(`/api/plugins/diag/restart?key=${KEY}`)
                .then(r => r.json())
                .then(j => {
                    if (j && j.ok) startRestartCountdown();
                    else {
                        rstState.textContent = '失败·需后端v1.7.4';
                        rstBtn.disabled = false;
                        rstBtn.dataset.busy = '';
                    }
                })
                .catch(() => {
                    // 后端已经开始重启时，这条请求可能来不及返回：照样走倒计时
                    startRestartCountdown();
                });
        };

        const wsz = $('diag_set_winsize');
        wsz.value = cfg().winSize || 's';
        wsz.onchange = () => {
            const cc = cfg(); cc.winSize = wsz.value; cc.winW = 0; cc.winH = 0; save();
            try { if (consoleApplyDims) consoleApplyDims(); } catch (_) {}
        };

        const rf = $('diag_set_refresh'); rf.value = c.refreshMs;
        const ln = $('diag_set_lines'); ln.value = c.consoleLines;
        rf.addEventListener('change', () => { c.refreshMs = Math.max(1000, Number(rf.value) || 2500); save(); });
        ln.addEventListener('change', () => { c.consoleLines = Math.max(50, Number(ln.value) || 150); save(); });

        const lfSel = $('diag_set_logfont');
        if (lfSel) {
            lfSel.value = cfg().logFont || 'auto';
            lfSel.onchange = () => {
                const cc = cfg(); cc.logFont = lfSel.value; save();
                try { if (consoleApplyFont) consoleApplyFont(); } catch (_) {}
            };
        }

        const bk = $('diag_set_bark');
        const bks = $('diag_set_bark_state');
        const refreshBark = () => {
            window.fetch(`/api/plugins/diag/bark?key=${KEY}`)
                .then(r => r.json())
                .then(j => {
                    bks.textContent = j.configured ? '已配置': '未配置';
                    if (j.url) bk.value = j.url;   // 自动回填，省得每次更新重填
                })
                .catch(() => { bks.textContent = '后端未连接'; });
        };
        refreshBark();
        $('diag_set_bark_save').onclick = () => {
            bks.textContent = '保存中…';
            window.fetch(`/api/plugins/diag/bark?key=${KEY}`, {
                method: 'POST',
                headers: postHeaders(),
                body: JSON.stringify({ url: bk.value.trim(), test: true }),
            }).then(r => r.json()).then(j => {
                if (j.base) bk.value = j.base;
                if (!j.configured) { bks.textContent = '已清空'; return; }
                bks.textContent = (j.result && j.result.ok) ? '测试已发送': ('失败：'+ JSON.stringify(j.result || {}));
            }).catch(() => { bks.textContent = '保存失败'; });
        };

        $('diag_set_export').onclick = () => {
            const list = lsRead();
            const lines = list.map(o => JSON.stringify(o)).join('\n');
            const blob = new Blob([lines || '(无记录)'], { type: 'application/jsonl'});
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = 'diag_log.jsonl';
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 3000);
        };
        $('diag_set_clear').onclick = () => { lsWrite([]); };

        // 拉取新版后端：只下载文件不重启（下载完点一次「重启」就会加载新版）
        const pullBtn = $('diag_set_pull');
        if (pullBtn) pullBtn.onclick = () => {
            if (pullBtn.dataset.busy === '1') return;
            pullBtn.dataset.busy = '1';
            const el = $('diag_set_server');
            if (el) { el.className = 'diag-mini diag-state warn'; el.textContent = '正在拉取…'; }
            window.fetch('/api/plugins/diag/update?key=' + KEY, { method: 'POST', headers: postHeaders() })
                .then(r => r.json())
                .then(j => {
                    if (!el) return;
                    if (j && j.updated) {
                        el.className = 'diag-mini diag-state warn';
                        el.textContent = '已下载 v' + (j.remoteVersion || '?') + '，点「重启」生效';
                    } else if (j && j.ok) {
                        el.className = 'diag-mini diag-state ok';
                        el.textContent = '已是最新 · v' + (j.runningVersion || SERVER_LATEST);
                    } else {
                        el.className = 'diag-mini diag-state err';
                        el.textContent = '拉取失败：' + ((j && j.msg) || '未知错误');
                    }
                })
                .catch(() => {
                    if (el) { el.className = 'diag-mini diag-state err'; el.textContent = '拉取失败（需后端 v1.7.7+）'; }
                });
            setTimeout(() => { pullBtn.dataset.busy = ''; }, 12000);
        };

        // 服务端状态 + 版本号：优先读 /status 的 server_version，旧后端则回退从控制台加载行里扒版本
        const paintServer = (v) => {
            const el = $('diag_set_server');
            if (!el) return;
            el.style.color = '';
            if (!v) { el.className = 'diag-mini diag-state warn'; el.textContent = '已连接 · 版本未知（最新 v' + SERVER_LATEST + '）'; return; }
            // 按版本号比较大小，别用字符串相等（否则后端比面板新时会误报"有新 1.7.5"）
            const cmpVer = (a, b) => {
                const pa = String(a).split('.').map(x => parseInt(x, 10) || 0);
                const pb = String(b).split('.').map(x => parseInt(x, 10) || 0);
                for (let i = 0; i < 3; i++) { const x = pa[i] || 0, y = pb[i] || 0; if (x !== y) return x > y ? 1 : -1; }
                return 0;
            };
            const cmp = cmpVer(v, SERVER_LATEST);
            if (cmp === 0) { el.className = 'diag-mini diag-state ok'; el.textContent = '已连接 · v' + v + '（最新）'; }
            else if (cmp > 0) { el.className = 'diag-mini diag-state ok'; el.textContent = '已连接 · v' + v + '（比面板新）'; }
            else { el.className = 'diag-mini diag-state warn'; el.textContent = '已连接 · v' + v + '（有新 ' + SERVER_LATEST + '）'; }
        };
        window.fetch(`/api/plugins/diag/status?key=${KEY}`, { method: 'GET' })
            .then(res => { if (!res.ok) throw new Error('not ok'); return res.json(); })
            .then(j => {
                const v = (j && (j.server_version || j.version)) ? String(j.server_version || j.version) : '';
                if (v) { paintServer(v); return; }
                // 旧后端：从控制台启动日志里找「后端 vX.Y.Z 已加载」
                return window.fetch(`/api/plugins/diag/console?lines=400&key=${KEY}`)
                    .then(r2 => r2.text())
                    .then(txt => {
                        const ms = txt.match(/后端\s*v(\d+\.\d+\.\d+)\s*已加载/g);
                        if (ms && ms.length) {
                            const mm = ms[ms.length - 1].match(/(\d+\.\d+\.\d+)/);
                            paintServer(mm ? mm[1] : '');
                        } else paintServer('');
                    })
                    .catch(() => paintServer(''));
            })
            .catch(() => {
                const el = $('diag_set_server');
                if (el) { el.className = 'diag-mini diag-state err'; el.textContent = '未连接'; }
            });

        setInterval(() => { try { syncWin(); syncPip(); syncOrb(); } catch (_) {} }, 1200);
    } catch (e) {
        console.error('[diag] 设置面板构建失败', e);
    }
}

// ---------- 启动 ----------
function boot() {
    try {
        injectStyles();
        buildOrb();
        buildSettingsPanel();
    } catch (e) {
        const msg = String((e && e.message) || e);
        try { alert('【诊断探针】启动异常：\n'+ msg); } catch (_) {}
        directReport({ t: now(), kind: 'error', where: 'boot', msg });
    }
    // 一次性迁移：默认切到"很小的竖窗"，清掉之前记住的自定义尺寸
    try {
        const c0 = cfg();
        if (!c0.winSizeV3) {
            c0.winSize = 's';
            c0.winSizeV2 = true;
            c0.winSizeV3 = true;
            c0.winW = 0; c0.winH = 0; c0.winX = -1; c0.winY = -1;
            c0.consoleLines = Math.max(200, Number(c0.consoleLines) || 0);
            save();
        }
    } catch (_) {}
    push({ t: now(), kind: 'info', note: 'diag-probe v1.15.41 已启动（日志窗通俗中文：事件名/接口路径/常用小记录翻成人话）'});
    directReport({ t: now(), kind: 'info', note: 'boot-ok v1.15.41 ua='+ navigator.userAgent.slice(0, 80) + 'w='+ window.innerWidth });
    try {
        window.addEventListener('error', (ev) => {
            const m = String((ev && ev.message) || '') + '@'+ String((ev && ev.filename) || '').split('/').pop() + ':'+ (ev && ev.lineno);
            push({ t: now(), kind: 'error', where: 'window.onerror', msg: m });
            window.__diagLastErr = m;
        });
        window.addEventListener('unhandledrejection', (ev) => {
            const r = ev && ev.reason;
            const m = String((r && r.message) || r);
            push({ t: now(), kind: 'error', where: 'unhandledrejection', msg: m });
            window.__diagLastErr = m;
        });
    } catch (_) {}
    try { loadExtNames(); } catch (_) {}
    hookEvents();
    detectServer();
    setInterval(() => { if (serverMode !== true) detectServer(); }, 30000);
    setInterval(flushServer, 4000);
    // 在线心跳：页面活着时每 10 秒告诉后端一次；后端看到心跳就把完成推送交给前端，自己在日志监听里不再抢推
    try {
        const sendAlive = () => {
            try {
                if (document.visibilityState && document.visibilityState !== 'visible') return;
                window.fetch(`/api/plugins/diag/alive?key=${KEY}`, { method: 'GET' }).catch(() => {});
            } catch (_) {}
        };
        sendAlive();
        setInterval(sendAlive, 10000);
    } catch (_) {}
    // 观察"停止生成"按钮：它从有到无 = 这一轮真正生成结束（最可靠的完成信号）
    let lastStopVisible = false;
    setInterval(() => {
        try {
            const el = document.querySelector('#mes_stop');
            const vis = !!(el && el.offsetParent !== null);
            if (vis) lastStopVisible = true;
            else if (lastStopVisible) { lastStopVisible = false; candidateDone('ui-stop'); }
            // 兜底/看门狗：校正卡住的阶段状态（准备中无请求、等上游但流已不在等）
            genStageTick();
        } catch (_) {}
    }, 700);
}
if (document.readyState === 'complete'|| document.readyState === 'interactive') {
    setTimeout(boot, 1500);
} else {
    window.addEventListener('load', () => setTimeout(boot, 1500));
}
