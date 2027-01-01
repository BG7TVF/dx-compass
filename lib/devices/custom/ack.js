'use strict';

/**
 * ACK / msg_id 幂等状态机（§4B #4）。
 *
 * 官方 A 档要求平台发出命令后等设备回 `json_ack`：`pending` 15s、超时只标失败
 * **不重发**、同一 `msg_id` 只生效一次。自定义设备默认「发出即完成」，只有显式
 * 配了 `access_json.ack` 才启用这套等待。
 *
 * 刻意不做重发：重发会把「设备离线」变成「设备收到两条命令」，对继电器类设备
 * 是不可接受的副作用。
 */

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_SEEN = 256;

function text(value) {
    return String(value === undefined || value === null ? '' : value).trim();
}

/**
 * 从报文里取「被确认的那条下发」的 msg_id。
 *
 * 协议 §4.10 的 ack 帧把关联字段放在 `data.ack_msg_id`，现场设备也有把它
 * 放在根上的实现，所以两处都要认；旧的 `msg_id` / `msgId` / `message_id` / `id`
 * 回显仍然兜底。必须先看 ack 字段：ack 帧自己的 `msg_id` 是设备帧编号，
 * 拿它去匹配永远不会命中待确认的下发 id。
 */
function ackIdOf(source) {
    if (!source || typeof source !== 'object') return '';
    for (const key of ['ack_msg_id', 'ackMsgId', 'ack_id', 'ackId']) {
        if (source[key] !== undefined && source[key] !== null && text(source[key]) !== '') {
            return text(source[key]);
        }
    }
    return '';
}

function msgIdOf(payload) {
    if (payload && typeof payload === 'object') {
        const data = payload.data && typeof payload.data === 'object' ? payload.data : null;
        const ackId = ackIdOf(payload) || (data ? ackIdOf(data) : '');
        if (ackId) return ackId;
        for (const key of ['msg_id', 'msgId', 'message_id', 'id']) {
            if (payload[key] !== undefined && payload[key] !== null && text(payload[key]) !== '') {
                return text(payload[key]);
            }
        }
        return '';
    }
    const raw = text(payload);
    if (!raw) return '';
    if (raw.startsWith('{')) {
        try {
            return msgIdOf(JSON.parse(raw));
        } catch (error) {
            return '';
        }
    }
    return raw.slice(0, 64);
}

function createTracker(options) {
    const opts = options || {};
    const clock = typeof opts.now === 'function' ? opts.now : (() => Date.now());
    const pending = new Map();
    const seen = new Set();
    const order = [];

    function remember(msgId) {
        seen.add(msgId);
        order.push(msgId);
        while (order.length > MAX_SEEN) {
            const old = order.shift();
            seen.delete(old);
        }
    }

    /** 登记一个待确认的 msg_id；同一个 id 重复登记直接复用。 */
    function wait(msgId, timeoutMs) {
        const id = text(msgId);
        if (!id) return Promise.resolve({ok: false, error: 'ack-id-missing'});
        if (pending.has(id)) return pending.get(id).promise;
        let settle;
        const promise = new Promise(resolve => { settle = resolve; });
        const timer = setTimeout(() => {
            pending.delete(id);
            settle({ok: false, error: 'ack-timeout', msg_id: id});
        }, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
        pending.set(id, {settle, timer, at: clock()});
        return promise;
    }

    /** 收到一帧 ACK：命中未决项就兑现，返回是否被采纳。 */
    function push(payload) {
        const id = msgIdOf(payload);
        if (!id) return {accepted: false, reason: 'no-msg-id'};
        const entry = pending.get(id);
        if (entry) {
            pending.delete(id);
            clearTimeout(entry.timer);
            remember(id);
            entry.settle({ok: true, msg_id: id, payload});
            return {accepted: true, duplicate: false, msg_id: id};
        }
        // 已经确认过的 msg_id：设备重复回包，忽略但记下来，方便诊断面板解释。
        if (seen.has(id)) return {accepted: false, duplicate: true, msg_id: id};
        return {accepted: false, reason: 'unexpected', msg_id: id};
    }

    function pendingCount() {
        return pending.size;
    }

    function clear() {
        for (const entry of pending.values()) {
            clearTimeout(entry.timer);
            entry.settle({ok: false, error: 'ack-cancelled'});
        }
        pending.clear();
        seen.clear();
        order.length = 0;
    }

    return {wait, push, pendingCount, clear, seen: () => [...seen]};
}

/** 每个设备一个 tracker：msg_id 幂等是设备级语义。 */
const trackers = new Map();

function trackerFor(deviceId) {
    const id = text(deviceId);
    if (!id) return createTracker();
    if (!trackers.has(id)) trackers.set(id, createTracker());
    return trackers.get(id);
}

function resetTrackers() {
    for (const tracker of trackers.values()) tracker.clear();
    trackers.clear();
}

module.exports = {
    DEFAULT_TIMEOUT_MS,
    msgIdOf,
    createTracker,
    trackerFor,
    resetTrackers
};
