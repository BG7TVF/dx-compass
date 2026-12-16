'use strict';

/**
 * 私有 UDP 适配器（§5.6）：一问一答，无需连接状态。
 *
 * 每次发送用一个临时 socket（UDP 无连接语义，复用反而带来旧回包串台的风险），
 * local_port 有值时才绑定；expect_reply=false 直接算发出即完成。
 */

const dgram = require('dgram');
const framing = require('./framing.js');

const DEFAULT_TIMEOUT_MS = 2000;

function text(value) {
    return String(value === undefined || value === null ? '' : value).trim();
}

function createUdpAdapter(options) {
    const opts = options || {};
    const createSocket = typeof opts.createSocket === 'function'
        ? opts.createSocket : () => dgram.createSocket('udp4');

    async function send(connection, request) {
        const spec = request || {};
        const host = text(connection.host);
        const port = Number(connection.port);
        if (!host || !Number.isFinite(port)) return {ok: false, error: 'transport-not-configured'};
        const timeoutMs = Number(spec.timeoutMs) || Number(connection.timeout_ms) || DEFAULT_TIMEOUT_MS;
        const socket = createSocket();
        return new Promise(resolve => {
            let settled = false;
            const finish = result => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                try { socket.removeAllListeners && socket.removeAllListeners(); } catch (error) { /* ignore */ }
                try { if (typeof socket.close === 'function') socket.close(); } catch (error) { /* ignore */ }
                resolve(result);
            };
            const timer = setTimeout(() => finish({ok: false, error: 'transport-timeout'}), timeoutMs);
            socket.on('error', () => finish({ok: false, error: 'transport-error'}));
            socket.on('message', message => {
                const bytes = Buffer.from(message);
                finish({ok: true, raw: framing.fromBytes(bytes, spec.encoding), bytes});
            });
            const start = () => {
                const payload = spec.bytes || Buffer.from(spec.text || '', 'utf8');
                socket.send(payload, port, host, error => {
                    if (error) finish({ok: false, error: 'transport-error'});
                    else if (spec.expectReply === false) finish({ok: true, raw: '', bytes: Buffer.alloc(0)});
                });
            };
            const localPort = Number(connection.local_port);
            if (Number.isInteger(localPort) && localPort > 0) {
                try {
                    socket.bind(localPort, () => start());
                } catch (error) {
                    finish({ok: false, error: 'transport-bind'});
                }
            } else {
                start();
            }
        });
    }

    async function probe(connection) {
        const result = await send(connection, {text: '', expectReply: true, timeoutMs: 1200});
        return {ok: result.ok, detail: result.error || 'reply', sample: result.raw || ''};
    }

    return {send, probe, close() { /* 无连接可关 */ }};
}

module.exports = {DEFAULT_TIMEOUT_MS, createUdpAdapter};
