'use strict';

/**
 * 自定义设备轮询（§7.4）。
 *
 * 三条纪律：
 *   1. 只轮询 `access_method='custom'` 且**有协议**的设备 —— 没协议的走 legacy fallback，
 *      由既有 amp-link / switch-link / relay 维持链路；
 *   2. presence 是 lwt/heartbeat 且没有可读字段时**不轮询**：官方设备主动上报，
 *      平台再去发未定义请求只会打扰设备（§4B #5）；
 *   3. 连续失败 3 次判离线，旧值保留并标 stale，界面显示「最后一次值 + 中断原因」，
 *      而不是把读数清空。
 */

const custom = require('./index.js');
const runtime = require('../runtime.js');
const accessRules = require('../access.js');
const switchModels = require('../switch-models.js');
const commands = require('../commands.js');

const DEFAULT_INTERVAL_MS = 5000;
/* 并发槽位数：只防「一次开几百条 socket」这种极端情况，不是节流手段。
 * 适配器自己按物理链路排队（同一台设备/同一个串口本来就串行），所以槽位开宽
 * 才能保证「一台设备超时不拖慢别的设备」。 */
const MAX_CONCURRENCY = 32;
/* 单台设备一次轮询的硬上限：死设备只丢自己这一拍，不能把整个周期拉长
 * （现场多设备：一台 transport-timeout 曾把后面的切换器推迟近 30 秒）。 */
const MAX_POLL_TIMEOUT_MS = 4000;
const MIN_POLL_TIMEOUT_MS = 800;
const OFFLINE_AFTER = 3;
/* 没声明 presence.stale_ms 的自定义设备，按 60 秒没有任何新帧算离线：
 * 与「连续失败 3 次」互补，前者管「设备还活着吗」，后者管「链路通吗」。 */
const DEFAULT_STALE_MS = 60000;

function text(value) {
    return String(value === undefined || value === null ? '' : value).trim();
}

function nowDate(value) {
    return value instanceof Date ? value : new Date(value === undefined ? Date.now() : value);
}

function intervalOf(device) {
    const connection = custom.connectionOf(device);
    const raw = Number(connection.poll_interval_ms);
    return Number.isFinite(raw) && raw >= 200 ? raw : DEFAULT_INTERVAL_MS;
}

function readableCount(device) {
    return custom.fieldsOf(device).filter(field => field.read).length;
}

/** 新帧的有效窗口：presence.stale_ms 优先，没声明按 60 秒。 */
function staleWindowOf(device) {
    const presence = device && device.access_json && typeof device.access_json === 'object'
        ? device.access_json.presence : null;
    const raw = Number(presence && presence.stale_ms);
    return Number.isFinite(raw) && raw >= 500 ? raw : DEFAULT_STALE_MS;
}

/**
 * 单台设备的读超时：跟着**自己的**轮询周期走，永远短于周期，
 * 这样慢设备只丢自己这一拍，不会把下一次轮询一起拖后。
 */
function pollTimeoutOf(device) {
    const interval = intervalOf(device);
    return Math.max(MIN_POLL_TIMEOUT_MS, Math.min(MAX_POLL_TIMEOUT_MS, Math.round(interval * 0.8)));
}

/** 适配器不守 timeoutMs 时的兜底：到了就按超时返回，槽位立刻释放。 */
function withDeadline(promise, ms, error) {
    let timer = null;
    const guard = new Promise(resolve => {
        timer = setTimeout(() => resolve({ok: false, values: {}, absent: [], errors: [{error}], at: null}), ms);
        if (timer && typeof timer.unref === 'function') timer.unref();
    });
    return Promise.race([Promise.resolve(promise), guard])
        .finally(() => { if (timer) clearTimeout(timer); });
}

/**
 * 没有可读字段就不轮询：官方 lwt/heartbeat 设备主动上报，平台再去发未定义请求
 * 只会打扰设备（§4B #5）。字段表里显式声明了 read 的才纳入轮询。
 */
function shouldPoll(device) {
    return readableCount(device) > 0;
}

function mergeCustom(previous, patch) {
    const base = previous && typeof previous === 'object' ? previous : {};
    return Object.assign({}, base, patch);
}

/** 帧时间：只有 MQTT 会给；null/undefined 表示「本次轮询刚读到」，按现在算。 */
function frameMsOf(result, fallback) {
    const raw = result && result.at;
    if (raw === null || raw === undefined) return fallback;
    const ms = Number(raw);
    return Number.isFinite(ms) ? ms : fallback;
}

/**
 * @param {object} global Node-RED global context
 * @param {Array} devices 已 toDevice 的设备
 * @param {Date|number} now
 * @returns {Promise<{ok: boolean, polled: number, errors: Array}>}
 */
async function pollCustoms(global, devices, now) {
    const at = nowDate(now);
    const nowMs = at.getTime();
    const candidates = [];
    for (const device of Array.isArray(devices) ? devices : []) {
        if (!custom.isCustom(device)) continue;
        // 手动（= 接入方式「不接入」）设备刻意不建链路，判定见 access.isManual。
        if (accessRules.isManual(device)) {
            custom.release(device);
            continue;
        }
        if (!shouldPoll(device)) continue;
        const entry = runtime.stateOf(global, device.id);
        const state = entry && entry.custom && typeof entry.custom === 'object' ? entry.custom : {};
        const last = Number(state.last_poll_ms);
        if (Number.isFinite(last) && nowMs - last < intervalOf(device)) continue;
        candidates.push({device, state});
    }

    let polled = 0;
    const errors = [];

    /* 把一次读的结果落到运行态（成功保留帧时间，失败保留旧值并标 stale）。 */
    function applyResult(item, result) {
        const id = item.device.id;
        /* 轮询是并发跑的：拿「本轮开始时的快照」合并会把这期间回读/心跳写进来的
         * 新值覆盖回旧值（现场日志里 confirmed 之后立刻被写回 {} / 旧口位）。
         * 一律以当前运行态为基准合并，并且不许用更旧的帧回退已记录的值。 */
        const live = runtime.stateOf(global, id);
        const liveCustom = live && live.custom && typeof live.custom === 'object' ? live.custom : null;
        const previous = liveCustom || item.state;
        if (result.ok) {
            polled += 1;
            /* 上报时间必须是帧真正到达的时间（MQTT 给 at），不是本次轮询；
             * 否则缓存里那条老帧每 5 秒被「续命」一次，断线也永远在线。 */
            const frameAt = result.at;
            const frameMs = frameMsOf(result, nowMs);
            const knownFrame = Number(previous.last_frame_ms);
            const rolledBack = Number.isFinite(knownFrame) && frameMs < knownFrame;
            const fresh = nowMs - frameMs <= staleWindowOf(item.device);
            const nextValues = rolledBack ? (previous.values || {})
                : Object.assign({}, previous.values || {}, result.values || {});
            runtime.updateEntry(global, id, {
                custom: mergeCustom(previous, {
                    online: fresh,
                    values: nextValues,
                    last_poll_ms: nowMs,
                    last_frame_ms: rolledBack ? knownFrame
                        : (frameAt === null || frameAt === undefined ? null : frameMs),
                    last_report: rolledBack ? previous.last_report : new Date(frameMs).toISOString(),
                    last_report_ms: rolledBack ? Number(previous.last_report_ms) : frameMs,
                    stale: !fresh,
                    fail_count: 0,
                    last_error: null,
                    last_error_ms: null
                }),
                comm_error: null,
                comm_error_ms: null
            }, at);
            /* 帧回来就算数：设备静默恢复后的第一帧只要已经对上新目标口位，立刻补一个
             * 「已回读确认」，不必再切一次波段把状态撞回来；确认那一刻同样推一条
             * switch-verified（markSwitchVerified 里做），页面不用等下一次快照。 */
            if (!rolledBack) {
                const liveSwitch = live && live.switch && typeof live.switch === 'object' ? live.switch : null;
                const ports = switchModels.portsFromValues(nextValues);
                if (liveSwitch && liveSwitch.state !== 'verified' &&
                    switchModels.positionsMatch(liveSwitch.commanded, ports)) {
                    commands.markSwitchVerified(global, id, ports);
                }
            }
            return;
        }
        const failCount = (Number(previous.fail_count) || 0) + 1;
        const first = result.errors && result.errors[0];
        const error = text(first && first.error) || 'transport-error';
        errors.push({device_id: id, error});
        runtime.updateEntry(global, id, {
            custom: mergeCustom(previous, {
                // 保留旧值并标 stale：读数断了不等于读数消失了。
                online: failCount < OFFLINE_AFTER,
                values: previous.values || {},
                stale: true,
                fail_count: failCount,
                last_error: error,
                last_error_ms: nowMs,
                last_poll_ms: nowMs
            }),
            comm_error: error,
            comm_error_ms: nowMs
        }, at);
    }

    /* 工作池：取一台、读完立刻补一台，没有批次屏障。
     * 旧实现按 MAX_CONCURRENCY 分批 Promise.all 且批间串行 await —— 一台死设备
     * 只要落在前面的批次里，后面批次的设备就要整批等它超时，多设备现场会把
     * 几秒的心跳拖成几十秒。现在每台独立计时，超出自己的上限只丢它自己这一拍。 */
    let cursor = 0;
    const worker = async () => {
        for (;;) {
            const item = cursor < candidates.length ? candidates[cursor] : null;
            if (!item) return;
            cursor += 1;
            const limit = pollTimeoutOf(item.device);
            let result;
            try {
                result = await withDeadline(custom.read({
                    device: item.device,
                    values: item.state.values || {},
                    // 只消费比上一次更新的帧：同一帧反复读会让 broker 断开后仍显示在线。
                    since: Number(item.state.last_frame_ms) || 0,
                    timeoutMs: limit
                }), limit, 'transport-timeout');
            } catch (error) {
                result = {ok: false, values: {}, absent: [],
                    errors: [{error: text(error && error.message) || 'transport-error'}], at: null};
            }
            applyResult(item, result || {ok: false, errors: [{error: 'transport-error'}]});
        }
    };
    const workers = [];
    for (let index = 0; index < Math.min(MAX_CONCURRENCY, candidates.length); index += 1) {
        workers.push(worker());
    }
    await Promise.all(workers);
    return {ok: true, polled, errors};
}

module.exports = {
    DEFAULT_INTERVAL_MS,
    MAX_CONCURRENCY,
    MAX_POLL_TIMEOUT_MS,
    MIN_POLL_TIMEOUT_MS,
    OFFLINE_AFTER,
    intervalOf,
    pollTimeoutOf,
    readableCount,
    shouldPoll,
    pollCustoms
};
