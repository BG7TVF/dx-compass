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

const DEFAULT_INTERVAL_MS = 5000;
const MAX_CONCURRENCY = 8;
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
    // 并发上限：几十台设备同时读不能把设备页快照拖住。
    for (let index = 0; index < candidates.length; index += MAX_CONCURRENCY) {
        const slice = candidates.slice(index, index + MAX_CONCURRENCY);
        const settled = await Promise.all(slice.map(item => custom.read({
            device: item.device,
            values: item.state.values || {},
            // 只消费比上一次更新的帧：同一帧反复读会让 broker 断开后仍显示在线。
            since: Number(item.state.last_frame_ms) || 0
        })));
        settled.forEach((result, offset) => {
            const item = slice[offset];
            const id = item.device.id;
            const previous = item.state;
            if (result.ok) {
                polled += 1;
                /* 上报时间必须是帧真正到达的时间（MQTT 给 at），不是本次轮询；
                 * 否则缓存里那条老帧每 5 秒被「续命」一次，断线也永远在线。 */
                const frameAt = result.at;
                const frameMs = frameMsOf(result, nowMs);
                const fresh = nowMs - frameMs <= staleWindowOf(item.device);
                runtime.updateEntry(global, id, {
                    custom: mergeCustom(previous, {
                        online: fresh,
                        values: Object.assign({}, previous.values || {}, result.values || {}),
                        last_poll_ms: nowMs,
                        last_frame_ms: frameAt === null || frameAt === undefined ? null : frameMs,
                        last_report: new Date(frameMs).toISOString(),
                        last_report_ms: frameMs,
                        stale: !fresh,
                        fail_count: 0,
                        last_error: null,
                        last_error_ms: null
                    }),
                    comm_error: null,
                    comm_error_ms: null
                }, at);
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
        });
    }
    return {ok: true, polled, errors};
}

module.exports = {
    DEFAULT_INTERVAL_MS,
    MAX_CONCURRENCY,
    OFFLINE_AFTER,
    intervalOf,
    readableCount,
    shouldPoll,
    pollCustoms
};
