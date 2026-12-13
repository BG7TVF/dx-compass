'use strict';

/**
 * 呼号位置降级链（S2→S5）。
 *
 * 设计口径见 docs/position-fallback.md：按「精度由高到低、覆盖面由高到低」降级，
 * S5 永远保底出一个点，但一定带着 approximate 标记，不冒充精确位置。
 *
 *   S1 QRZ 订阅      —— 由 lib/qsos/qrz.js 负责，本模块只接它的结论（adopt）
 *   S2 SPOT 播报网格 —— storage.spots.coordinatesForCall
 *   S3 本台历史坐标 —— storage.qso.historyCoords
 *   S4 免费 Callbook —— lib/qsos/callbooks.js（默认关闭，需设置项开启）
 *   S5 DXCC 参考点   —— public/shared/dxcc-centers.json 离线快照
 *
 * 本模块刻意写成同步的纯状态机：Node-RED 的 function 节点只能同步返回，
 * 外部的 SQL / HTTP 由 flow 里的节点执行，结果再喂回 onSpots/onHistory/onCallbook。
 * 每一步返回一个 action，flow 按 action 选择下一根连线：
 *   'spots' / 'history'  → msg.topic = SQL，交给 SQLite 节点
 *   'callbook'           → msg.url / msg.headers，交给 HTTP 节点（单出口，成败回到 onCallbook 分流）
 *   'update'             → msg.topic = 回写 SQL，落库后再广播
 *   'broadcast'          → 直接广播（没有 n1mm_id，或彻底定位失败）
 */

const storage = require('../storage');
const callbooks = require('./callbooks.js');
const {cleanGrid, gridAccuracy} = require('../radio/maidenhead.js');

/** 超过这个时长的历史坐标只当近似点用：QTH 会搬，天线会拆。 */
const HISTORY_STALE_MS = 48 * 60 * 60 * 1000;
/** ADIF 里美国实体的编号，Callook 只有这个实体的库。 */
const US_DXCC = '291';

let snapshot = null;
let snapshotLoaded = false;

/**
 * 参考点快照属于构建期人工生成（scripts/build-dxcc-centers.mjs），运行时不下载；
 * 文件缺失也不影响其他顺位，只是 S5 兜不了底。
 */
function centers() {
    if (!snapshotLoaded) {
        snapshotLoaded = true;
        try {
            snapshot = require('../../public/shared/dxcc-centers.json');
        } catch (error) {
            snapshot = null;
        }
    }
    return snapshot && snapshot.prefixes && snapshot.centers ? snapshot : null;
}

/** 前缀表按长度倒序生成，因此第一个命中的就是最长前缀。 */
function matchEntry(call) {
    const data = centers();
    if (!data) return null;
    const target = String(call || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!target) return null;
    for (const entry of data.prefixes) {
        if (!entry || !entry.p || target.indexOf(entry.p) !== 0) continue;
        const center = data.centers[String(entry.dxcc)];
        if (center && isFinite(Number(center.lat)) && isFinite(Number(center.lon))) {
            return {dxcc: String(entry.dxcc), name: center.name || '', lat: Number(center.lat), lon: Number(center.lon)};
        }
    }
    return null;
}

/** S5：呼号 → DXCC 实体参考点。 */
function resolveCenter(call) {
    const hit = matchEntry(call);
    if (!hit) return null;
    return {lat: hit.lat, lon: hit.lon, basis: 'center', accuracy: 'approximate', dxcc: hit.dxcc, name: hit.name};
}

/** 供 S4 判断值不值得查 Callook。 */
function isUnitedStates(call) {
    const hit = matchEntry(call);
    return !!hit && hit.dxcc === US_DXCC;
}

/**
 * 把一次坐标结论盖到 qso 上，并给出回写 SQL。
 * 来源与精度必须一起写：前端要靠这两个字段决定画精确点还是近似点。
 */
function adopt(qso, coords, source) {
    if (!qso || !coords) return null;
    qso.lat = Number(coords.lat);
    qso.lon = Number(coords.lon);
    qso.coordSource = source || null;
    qso.coordAccuracy = coords.accuracy === 'approximate' ? 'approximate' : 'exact';
    if (!qso.n1mmId) return null;
    return storage.qso.updateCoords(qso);
}

function finiteLatLon(lat, lon) {
    /* null / undefined / 空串会被 Number 悄悄变成 0，必须先挡掉，
     * 否则半条坐标也会通过校验，落库后画到几内亚湾里去。 */
    if (lat === null || lat === undefined || lon === null || lon === undefined) return false;
    if (String(lat).trim() === '' || String(lon).trim() === '') return false;
    const a = Number(lat);
    const b = Number(lon);
    if (!isFinite(a) || !isFinite(b)) return false;
    return Math.abs(a) <= 90 && Math.abs(b) <= 180 && (a !== 0 || b !== 0);
}

function broadcast(qso, pos) {
    return {action: 'broadcast', qso, pos: pos || {stage: 'done', source: null, accuracy: null}};
}

/**
 * 定格时间统一成 ISO 串：flow 传进来的 ctx.now 是毫秒数，而 callsign_positions.ts
 * 里其它记录都是 ISO，混着存会让黑匣子按时间排序时乱掉。
 */
function isoTs(v) {
    const n = Number(v);
    return isFinite(n) && n > 0 ? new Date(n).toISOString() : new Date().toISOString();
}

function finish(qso, coords, source, ctx) {
    const topic = adopt(qso, coords, source);
    return {
        action: topic ? 'update' : 'broadcast',
        topic,
        qso,
        pos: {
            stage: 'done',
            source,
            accuracy: coords.accuracy === 'approximate' ? 'approximate' : 'exact',
            grid: coords.grid || '',
            ts: isoTs(ctx && ctx.now)
        }
    };
}

/** S5 兜底：有呼号就必出点，拿不到参考点才真的放弃。 */
function localResolve(qso, pos, ctx) {
    const center = resolveCenter(qso.call);
    if (!center) return broadcast(qso, {stage: 'done', source: null, accuracy: null});
    return finish(qso, center, 'dxcc-center', ctx);
}

/** 按当前阶段发起下一步外部调用。 */
function advance(qso, pos, ctx) {
    if (!qso) return broadcast(qso);
    if (pos.stage === 'spots') {
        return {action: 'spots', topic: storage.spots.coordinatesForCall(qso.call), qso, pos};
    }
    if (pos.stage === 'history') {
        return {action: 'history', topic: storage.qso.historyCoords(qso.call, qso.n1mmId), qso, pos};
    }
    if (pos.stage === 'callbook') {
        if (!Array.isArray(pos.providers)) {
            const cbCtx = Object.assign({}, ctx, {
                usOnly: isUnitedStates(qso.call),
                now: (ctx && ctx.now) || Date.now()
            });
            pos.providers = callbooks.providers(qso.call, cbCtx);
        }
        while (pos.providers.length) {
            const provider = pos.providers.shift();
            const request = callbooks.request(provider, qso.call, ctx);
            if (!request) continue;
            pos.provider = provider;
            return {action: 'callbook', request, provider, qso, pos};
        }
        pos.stage = 'center';
        return advance(qso, pos, ctx);
    }
    return localResolve(qso, pos, ctx);
}

/**
 * 起链。报文本就带网格坐标（N1MM 的交换网格）时不再降级，只把来源标注补齐入库；
 * 删除事件、空呼号直接广播。
 */
function start(qso, ctx) {
    if (!qso || !qso.call || qso.type === 'qsoDelete') return broadcast(qso);
    if (finiteLatLon(qso.lat, qso.lon)) {
        const grid = cleanGrid(qso.grid);
        const accuracy = qso.coordAccuracy
            || (grid ? gridAccuracy(grid) : 'exact');
        const source = qso.coordSource || 'grid';
        /* N1MM 报文自带网格时 upsert 已经把经纬度、来源和精度一起写进去了，
         * 这里再补一条一模一样的 UPDATE 纯属浪费，直接广播。 */
        if (qso.coordSource && qso.n1mmId) {
            return {action: 'broadcast', qso,
                pos: {stage: 'done', source, accuracy, grid, ts: isoTs(ctx && ctx.now)}};
        }
        return finish(qso, {lat: qso.lat, lon: qso.lon, accuracy, grid}, source, ctx);
    }
    return advance(qso, {stage: 'spots', providers: null, provider: null}, ctx);
}

/** S2：播报网格算出来的坐标。6 位网格算精确，只有 4 位算近似。 */
function onSpots(qso, rows, ctx) {
    const row = Array.isArray(rows) ? rows[0] : null;
    if (row && finiteLatLon(row.dx_lat, row.dx_lon)) {
        const grid = cleanGrid(row.sender_grid);
        return finish(qso, {
            lat: Number(row.dx_lat),
            lon: Number(row.dx_lon),
            grid,
            accuracy: grid ? gridAccuracy(grid) : 'approximate'
        }, 'spot', ctx);
    }
    const pos = {stage: 'history'};
    return advance(qso, pos, ctx);
}

/** S3：本台历史上已经给这个呼号定过位，直接复用；太久以前的按近似点处理。 */
function onHistory(qso, rows, ctx) {
    const row = Array.isArray(rows) ? rows[0] : null;
    if (row && finiteLatLon(row.lat, row.lon)) {
        const at = Date.parse(String(row.timestamp || ''));
        const now = ctx && ctx.now ? new Date(ctx.now).getTime() : Date.now();
        const stale = !isFinite(at) || now - at > HISTORY_STALE_MS;
        const accuracy = stale ? 'approximate'
            : (row.coord_accuracy === 'exact' ? 'exact' : 'approximate');
        return finish(qso, {lat: Number(row.lat), lon: Number(row.lon), accuracy}, 'log', ctx);
    }
    return advance(qso, {stage: 'callbook'}, ctx);
}

/** S4 返回：拿到坐标就收，拿不到就换下一家，全失败落 S5。 */
function onCallbook(qso, pos, payload, ctx) {
    const state = pos || {providers: []};
    /* 请求已经往返成功（哪怕是「查无此号」），说明服务活着，清掉熔断计数；
     * 只有传输层失败才由 onCallbookError 记一次熔断。 */
    callbooks.noteSuccess();
    const out = callbooks.parseLookup(state.provider, payload);
    callbooks.noteLookupResult(state.provider, payload, ctx && ctx.now);
    if (out.ok) return finish(qso, out.coords, 'callbook', ctx);
    return advance(qso, {stage: 'callbook', providers: state.providers || []}, ctx);
}

/** HTTP 失败（超时、非 200）：计入熔断，然后继续降级。 */
function onCallbookError(qso, pos, error, ctx) {
    callbooks.noteFailure(error, ctx && ctx.now);
    const state = pos || {providers: []};
    return advance(qso, {stage: 'callbook', providers: state.providers || []}, ctx);
}

/** 黑匣子一条位置记录，供事后回看这个点当时是按哪一顺位定下来的。 */
function positionEvent(qso, pos) {
    if (!qso || !qso.call || !pos || !pos.source) return null;
    return storage.history.positionInsert({
        call: qso.call,
        ts: pos.ts || new Date().toISOString(),
        lat: qso.lat,
        lon: qso.lon,
        grid: pos.grid || qso.grid || '',
        source: pos.source
    });
}

module.exports = {
    HISTORY_STALE_MS, US_DXCC,
    centers, resolveCenter, isUnitedStates, matchEntry,
    adopt, start, onSpots, onHistory, onCallbook, onCallbookError, positionEvent
};
