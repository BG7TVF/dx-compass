'use strict';

/* 多家日志软件共存仲裁。
 * N1MM / TR4W / DXLog / HRD 都把 N1MM 格式报文发到同一批 UDP 端口。操作员如果同时
 * 开着两家，QSO 会重复入库、Score 互相覆盖、席位混乱，而且界面不易察觉。这里按
 * “软件谱系”记账：
 *   - 第一波发报文的谱系成为主源（primary），独占数据面；
 *   - 主源在 ACTIVE_MS 内仍活跃时，其它活跃谱系的报文按模式处置：
 *       exclusive（默认）——整包丢弃并计数，界面横幅告警；
 *       alert ——照常入库，只告警不拦截；
 *   - 主源静默超过 ACTIVE_MS 才把主位交给最近活跃的谱系，避免两家交替时来回切换；
 *   - 谱系名从报文自带字段归一（<app>/<logger>/<soft> 去版本号），同一谱系多实例
 *     （SO2R、多台电脑同款软件）永远不算冲突，也不受本机制影响。
 * 已知盲区：DXLog“Use N1MM QSO format”与 HRD 转发都自称 app=N1MM，与真 N1MM 同谱系，
 * 无法在此层区分——宁可不拦，也不误杀主源数据。
 * 原始报文在路由节点上游已写 raw_n1mm_packets，被丢弃的包仍可事后回查。
 */

const {root, g, first} = require('./n1mm.js');

// 活跃窗口：最后一次报文距今小于它就算“还在发”。四家软件开着时 RadioInfo 都是秒级
// 心跳，静默超过 30s 基本等于关掉/崩了：冲突判定与主源让位共用这个窗口，既保证
// 关掉多余软件后横幅很快消失，也容忍瞬时丢包不至于把主源交出去。
const ACTIVE_MS = 30 * 1000;
// 冲突持续期间的广播节流，给断线重连的浏览器兜一次状态，也避免逐包刷屏。
const NOTIFY_MS = 5 * 1000;

const FAMILY_RULES = [
    [/dxlog/i, 'DXLog'],
    [/tr4w/i, 'TR4W'],
    [/hrd/i, 'HRD'],
    [/n1mm/i, 'N1MM']
];

// 'DXLog v4.0.0' / 'TR4W' / 'N1MM' → 谱系名；拿不到字段返回 ''（未知，不参与仲裁）。
function familyName(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    for (const [re, name] of FAMILY_RULES) {
        if (re.test(s)) return name;
    }
    return s.split(/[\s(/]+/)[0].toUpperCase();
}

// 兼容 xml2js explicitArray 开/关两种形状（flow 的 xml 节点历史上默认对象形态）。
function packetFamily(payload) {
    if (!payload || typeof payload !== 'object') return '';
    for (const name of ['contactinfo', 'contactreplace', 'contactdelete', 'radioinfo', 'dynamicresults']) {
        const node = first(root(payload, name));
        if (node && typeof node === 'object') {
            return familyName(g(node, 'app') || g(node, 'logger') || g(node, 'soft'));
        }
    }
    return '';
}

function freshState() {
    return {primary: '', since: 0, lastSeen: {}, rejected: {}, lastNotify: 0};
}

function loadState(ctx) {
    let st = null;
    try { st = ctx.get('loggerCoexist'); } catch (e) { st = null; }
    if (!st || typeof st !== 'object') return freshState();
    const dict = v => (v && typeof v === 'object' ? v : {});
    return {
        primary: String(st.primary || ''),
        since: Number(st.since) || 0,
        lastSeen: dict(st.lastSeen),
        rejected: dict(st.rejected),
        lastNotify: Number(st.lastNotify) || 0
    };
}

function normalizeMode(mode) {
    return String(mode || '').toLowerCase() === 'alert' ? 'alert' : 'exclusive';
}

// 窗口内还在发报文的谱系，按最近活跃排序。
function activeNames(st, now) {
    return Object.keys(st.lastSeen)
        .filter(name => now - st.lastSeen[name] <= ACTIVE_MS)
        .sort((a, b) => st.lastSeen[b] - st.lastSeen[a] || (a < b ? -1 : 1));
}

function signature(st, now, mode) {
    const conflicts = activeNames(st, now).filter(name => name !== st.primary);
    return mode + '|' + st.primary + '|' + conflicts.join(',');
}

/**
 * 记一笔谱系活动并裁决本包去留。ctx 是 Node-RED 的 node/global context。
 * 返回 {accept, primary, conflict, mode, changed, notify}。
 */
function observe(ctx, family, nowMs, mode) {
    const st = loadState(ctx);
    const now = Number(nowMs) || Date.now();
    const exclusive = normalizeMode(mode) === 'exclusive';
    const before = signature(st, now, mode);
    if (family) st.lastSeen[family] = now;
    const active = activeNames(st, now);
    if (st.primary && !active.includes(st.primary)) {
        // 主源静默过期：交给最近活跃者；全员安静则清空主位，下一波报文重新抢占。
        const heir = active.filter(name => name !== st.primary)[0] || '';
        st.primary = heir;
        st.since = heir ? now : 0;
    }
    if (!st.primary && family) {
        st.primary = family;
        st.since = now;
    }
    let accept = true;
    if (family && st.primary && family !== st.primary) {
        if (exclusive) {
            accept = false;
            st.rejected[family] = (st.rejected[family] || 0) + 1;
        }
    }
    for (const name of Object.keys(st.rejected)) {
        if (!(name in st.lastSeen)) delete st.rejected[name];
    }
    const conflicts = active.filter(name => name !== st.primary);
    const changed = signature(st, now, mode) !== before;
    const due = now - st.lastNotify >= NOTIFY_MS;
    const notify = changed || (conflicts.length > 0 && due);
    if (notify && conflicts.length) st.lastNotify = now;
    try { ctx.set('loggerCoexist', st); } catch (e) { /* context 只读时仲裁照常判定 */ }
    return {accept, primary: st.primary, conflict: conflicts, mode: normalizeMode(mode),
        changed, notify};
}

/** 供广播/接口读取的当前共存状态快照。 */
function status(ctx, nowMs, mode) {
    const st = loadState(ctx);
    const now = Number(nowMs) || Date.now();
    const active = activeNames(st, now);
    return {
        type: 'loggerCoexist',
        ts: new Date(now).toISOString(),
        mode: normalizeMode(mode),
        primary: st.primary,
        since: st.since ? new Date(st.since).toISOString() : '',
        conflict: active.filter(name => name !== st.primary),
        sources: active.map(name => ({
            name,
            lastSeen: new Date(st.lastSeen[name]).toISOString(),
            rejected: st.rejected[name] || 0
        }))
    };
}

module.exports = {ACTIVE_MS, NOTIFY_MS, familyName, packetFamily, observe, status};
