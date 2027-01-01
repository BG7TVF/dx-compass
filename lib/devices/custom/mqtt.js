'use strict';

/**
 * MQTT 适配器（§5.4）。
 *
 * 一个 broker 一条连接（键 = host:port + 用户名 + tls），所有自定义设备共用，
 * 避免每台设备各开一个客户端把 broker 连接数打满。mqtt 模块按需加载：
 * 装不上时只禁用 MQTT 协议，不影响 HTTP/TCP/UDP/串口。
 *
 * 传入的 connect 可注入，单测用假客户端即可覆盖发布、订阅、缓存与超时。
 */

const MAX_PAYLOAD = 65536;

function text(value) {
    return String(value === undefined || value === null ? '' : value).trim();
}

function defaultConnect(url, options) {
    const mqtt = require('mqtt');
    return mqtt.connect(url, options);
}

function createMqttAdapter(options) {
    const opts = options || {};
    const connectFactory = typeof opts.connect === 'function' ? opts.connect : defaultConnect;
    const clients = new Map();
    /** topic → {payload, at}：最后一条，兼容既有调用（诊断面板读缓存）。 */
    const cache = new Map();
    /* topic → 最近若干帧的环形缓冲。同一主题上常常并流两类报文：带 `ports`
     * 的状态帧、只带 `ack_msg_id` 的回执帧。只保留最后一条时，ACK 帧会在
     * 毫秒级把状态帧顶掉，read 只能看到 ack-only 帧 → 对外表现为「设备明明
     * 报了目标口位，回读却要等下一拍心跳」。 */
    const history = new Map();
    const HISTORY_MAX = 10;

    function remember(topic, frame) {
        cache.set(topic, frame);
        const list = history.get(topic) || [];
        list.push(frame);
        while (list.length > HISTORY_MAX) list.shift();
        history.set(topic, list);
    }

    /** payload 里有没有这条路径（`data.ports`）；解析失败按「没有」处理。 */
    function hasPath(payload, path) {
        if (!path) return true;
        let value;
        try { value = JSON.parse(payload); } catch (error) { return false; }
        for (const segment of String(path).split('.')) {
            if (!segment) continue;
            if (value === null || value === undefined || typeof value !== 'object') return false;
            value = value[segment];
        }
        return value !== undefined && value !== null;
    }

    /**
     * 从环形缓冲里挑一条可用的帧：比 since 新，且（给了 path 时）真的带这条路径。
     * 这样 ack-only 帧不会顶掉同毫秒的状态帧，也不会把 since 白白推过去。
     */
    function pickFrame(topic, since, path) {
        const list = history.get(topic) || [];
        let fallback = null;
        for (let index = list.length - 1; index >= 0; index -= 1) {
            const frame = list[index];
            if (!(Number(frame.at) > since)) continue;
            if (!path || hasPath(frame.payload, path)) return frame;
            /* 没有这条路径的帧留作兜底（缺字段由调用方按 absent 跳过），
             * 不能因为读不到就报超时。 */
            if (!fallback) fallback = frame;
        }
        return fallback;
    }

    function keyOf(connection) {
        return 'mqtt@' + text(connection.host) + ':' + Number(connection.port || 1883) +
            '|' + text(connection.username) + '|' + (connection.tls === true ? 'tls' : 'plain');
    }

    function urlOf(connection) {
        const scheme = connection.tls === true ? 'mqtts' : 'mqtt';
        const port = Number(connection.port) || 1883;
        return scheme + '://' + text(connection.host) + ':' + port;
    }

    function clientFor(connection) {
        const key = keyOf(connection);
        if (clients.has(key)) return clients.get(key);
        const client = connectFactory(urlOf(connection), {
            port: Number(connection.port) || 1883,
            clientId: text(connection.client_id) || ('dx-' + Math.random().toString(16).slice(2, 10)),
            username: connection.username || undefined,
            password: connection.password || undefined,
            keepalive: Number(connection.keepalive) || 60,
            reconnectPeriod: 3000,
            connectTimeout: Number(connection.timeout_ms) || 3000,
            clean: true
        });
        const entry = {key, client, ready: null, subscribed: new Set()};
        if (client && typeof client.on === 'function') {
            client.on('message', (topic, payload) => {
                remember(topic, {payload: payload.toString('utf8'), at: Date.now()});
            });
        }
        entry.ready = new Promise(resolve => {
            let done = false;
            const ok = () => { if (!done) { done = true; resolve(true); } };
            const bad = () => { if (!done) { done = true; resolve(false); } };
            if (client && typeof client.once === 'function') {
                client.once('connect', ok);
                client.once('error', bad);
                // 假客户端可能已经是连接态：给一个微任务等 connect 事件，超时后按「已连」处理。
                const readyTimer = setTimeout(ok, Math.min(1500, Number(connection.timeout_ms) || 1500));
                // 只是「连接事件没来」的兜底，不该拖住事件循环。
                if (readyTimer && typeof readyTimer.unref === 'function') readyTimer.unref();
            } else {
                bad();
            }
        });
        clients.set(key, entry);
        return entry;
    }

    function ensureSubscribed(entry, topic) {
        if (!topic || entry.subscribed.has(topic)) return;
        entry.subscribed.add(topic);
        try {
            entry.client.subscribe(topic, {qos: 0}, () => { /* 订阅失败交给后续超时暴露 */ });
        } catch (error) {
            entry.subscribed.delete(topic);
        }
    }

    async function send(connection, request) {
        const spec = request || {};
        const topic = text(spec.topic);
        const payload = spec.payload === undefined || spec.payload === null ? '' : String(spec.payload);
        if (!topic) return {ok: false, error: 'transport-not-configured'};
        if (payload.length > MAX_PAYLOAD) return {ok: false, error: 'transport-too-large'};
        const entry = clientFor(connection);
        const ready = await entry.ready;
        if (!ready || !entry.client) return {ok: false, error: 'transport-connect'};
        return new Promise(resolve => {
            let settled = false;
            const finish = result => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(result);
            };
            const timer = setTimeout(() => finish({ok: false, error: 'transport-timeout'}),
                Number(spec.timeoutMs) || Number(connection.timeout_ms) || 3000);
            try {
                entry.client.publish(topic, payload, {
                    qos: Number(spec.qos === undefined ? connection.qos : spec.qos) || 0,
                    retain: spec.retain === undefined ? connection.retain === true : spec.retain === true
                }, error => {
                    if (error) finish({ok: false, error: 'transport-error'});
                    else finish({ok: true, raw: payload, topic});
                });
            } catch (error) {
                finish({ok: false, error: 'transport-error'});
            }
        });
    }

    /**
     * 读状态：订阅后等一帧；缓存里有比 since 更新的直接返回，轮询不会卡住。
     *
     * `since` 必须是**上一次已经消费过的那一帧**的时间：缓存里只有同一帧时会
     * 等待下一帧，而不是把旧帧反复当成新上报（`since: 0` 会让 broker 断开后
     * 每次都读到同一条缓存，设备永远在线）。返回值带 `at` = 这一帧真正到达的
     * 时间，调用方据此写 last_report，不能用「本次轮询时间」冒充。
     * @param {object} connection
     * @param {{topic: string, timeoutMs?: number, since?: number, path?: string}} spec
     */
    async function read(connection, spec) {
        const topic = text(spec && spec.topic);
        if (!topic) return {ok: false, error: 'transport-not-configured'};
        const entry = clientFor(connection);
        const ready = await entry.ready;
        if (!ready) return {ok: false, error: 'transport-connect'};
        const since = Number(spec.since) || 0;
        const path = text(spec.path);
        const cached = pickFrame(topic, since, path);
        if (cached) {
            return {ok: true, raw: cached.payload, topic, cached: true, at: cached.at};
        }
        ensureSubscribed(entry, topic);
        return new Promise(resolve => {
            let settled = false;
            const finish = result => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (typeof entry.client.removeListener === 'function') {
                    entry.client.removeListener('message', onMessage);
                }
                resolve(result);
            };
            const timer = setTimeout(() => finish({ok: false, error: 'transport-timeout'}),
                Number(spec.timeoutMs) || Number(connection.timeout_ms) || 3000);
            /* 等待期间同主题的 ACK 帧也会来：不能一有报文就返回，
             * 要等到「带这条路径」的那一帧，否则又回到 absent → 等下一拍。 */
            const onMessage = (incoming) => {
                if (incoming !== topic) return;
                const frame = pickFrame(topic, since, path);
                if (frame) finish({ok: true, raw: frame.payload, topic, at: frame.at});
            };
            entry.client.on('message', onMessage);
        });
    }

    async function probe(connection) {
        const entry = clientFor(connection);
        const ready = await entry.ready;
        return {ok: !!ready, detail: ready ? 'connected' : 'transport-connect'};
    }

    /** 订阅一个主题并逐帧回调；返回取消函数。ACK 状态机与诊断面板都用它。 */
    async function subscribe(connection, topic, handler) {
        const entry = clientFor(connection);
        const ready = await entry.ready;
        if (!ready || typeof handler !== 'function') return () => {};
        ensureSubscribed(entry, topic);
        const listener = (incoming, payload) => {
            if (incoming !== topic) return;
            handler(payload.toString('utf8'));
        };
        entry.client.on('message', listener);
        return () => {
            try {
                if (typeof entry.client.removeListener === 'function') {
                    entry.client.removeListener('message', listener);
                }
            } catch (error) { /* ignore */ }
        };
    }

    function close(connection) {
        const key = connection && connection.key ? connection.key : keyOf(connection || {});
        const entry = clients.get(key);
        if (!entry) return;
        try { entry.client.end(true); } catch (error) { /* ignore */ }
        clients.delete(key);
    }

    function closeAll() {
        for (const entry of [...clients.values()]) {
            try { entry.client.end(true); } catch (error) { /* ignore */ }
        }
        clients.clear();
        cache.clear();
        history.clear();
    }

    return {send, read, subscribe, probe, close, closeAll, keyOf, cache};
}

module.exports = {MAX_PAYLOAD, createMqttAdapter};
