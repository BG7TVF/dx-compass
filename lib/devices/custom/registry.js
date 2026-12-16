'use strict';

/**
 * 协议注册表：协议 → 适配器实例（进程级单例）。
 *
 * 只有这里知道「哪个协议用哪条物理链路」：
 *   modbus-tcp  → TCP（MBAP）
 *   modbus-rtu  → via=local 走串口，其余走 TCP 上的串口服务器透传
 *   serial-server（透传）→ TCP
 *   其余一对一。
 *
 * 单测通过 setAdapters() 注入假适配器，不碰真实 socket / 串口 / broker。
 */

const http = require('./http.js');
const tcp = require('./tcp.js');
const udp = require('./udp.js');
const mqtt = require('./mqtt.js');
const serial = require('./serial.js');

function createDefaults(options) {
    const opts = options || {};
    return {
        http: http.createHttpAdapter({fetch: opts.fetch}),
        tcp: tcp.createTcpAdapter({connect: opts.connect}),
        udp: udp.createUdpAdapter({createSocket: opts.createSocket}),
        mqtt: mqtt.createMqttAdapter({connect: opts.mqttConnect}),
        serial: serial.createSerialAdapter({load: opts.loadSerial})
    };
}

let adapters = createDefaults({});

/** 协议 → 适配器键。RTU 的物理层要按连接项的 via 再决定，故单独处理。 */
function adapterKeyFor(protocol, connection) {
    if (protocol === 'serial-server') return 'tcp';
    if (protocol === 'modbus-tcp') return 'tcp';
    if (protocol === 'modbus-rtu') {
        return String(connection && connection.via) === 'local' ? 'serial' : 'tcp';
    }
    return protocol;
}

function adapterFor(protocol, connection) {
    const key = adapterKeyFor(protocol, connection);
    return adapters[key] || null;
}

function get(key) {
    return adapters[key] || null;
}

function setAdapters(next) {
    adapters = Object.assign({}, adapters, next || {});
}

function resetForTests(options) {
    for (const key of Object.keys(adapters)) {
        const adapter = adapters[key];
        if (adapter && typeof adapter.closeAll === 'function') {
            try { adapter.closeAll(); } catch (error) { /* ignore */ }
        }
    }
    adapters = createDefaults(options || {});
}

function closeAll() {
    for (const key of Object.keys(adapters)) {
        const adapter = adapters[key];
        if (adapter && typeof adapter.closeAll === 'function') {
            try { adapter.closeAll(); } catch (error) { /* ignore */ }
        }
    }
}

module.exports = {
    adapterKeyFor,
    adapterFor,
    get,
    setAdapters,
    resetForTests,
    closeAll,
    defaults: createDefaults
};
