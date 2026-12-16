'use strict';

/**
 * 私有 TCP 适配器（§5.6）。
 *
 * 一个设备一条常驻连接 + 一个串行队列：私有帧不允许并发交错写。
 * 断线后按 reconnect_ms 指数退避重连（1s→2s→4s…上限 30s），
 * 写操作默认不重试——除非命令显式声明 idempotent。
 */

const net = require('net');
const framing = require('./framing.js');

const DEFAULT_TIMEOUT_MS = 2000;
const SILENCE_MS = 50;
const MAX_RECONNECT_MS = 30000;

function text(value) {
    return String(value === undefined || value === null ? '' : value).trim();
}

function createTcpAdapter(options) {
    const opts = options || {};
    const connect = typeof opts.connect === 'function'
        ? opts.connect : config => net.createConnection({host: config.host, port: config.port});
    const links = new Map();

    function keyOf(connection) {
        return 'tcp@' + text(connection.host) + ':' + Number(connection.port || 0);
    }

    function linkFor(connection) {
        const key = keyOf(connection);
        if (!links.has(key)) {
            links.set(key, {
                key, connection, socket: null, queue: Promise.resolve(), backoff: 0,
                lastUsed: Date.now()
            });
        }
        return links.get(key);
    }

    function open(link) {
        return new Promise((resolve, reject) => {
            const timeoutMs = Number(link.connection.timeout_ms) || DEFAULT_TIMEOUT_MS;
            let settled = false;
            let socket;
            const finish = (error, value) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (error) reject(error);
                else resolve(value);
            };
            const timer = setTimeout(() => finish(new Error('transport-timeout')), Math.max(timeoutMs, 500));
            try {
                socket = connect({host: text(link.connection.host), port: Number(link.connection.port)});
            } catch (error) {
                finish(new Error('transport-connect'));
                return;
            }
            if (!socket || typeof socket.once !== 'function') {
                finish(new Error('transport-connect'));
                return;
            }
            socket.once('error', () => {
                if (!settled) finish(new Error('transport-connect'));
                else link.socket = null;
            });
            socket.once('connect', () => finish(null, socket));
        });
    }

    async function socketOf(link) {
        if (link.socket && !link.socket.destroyed) return link.socket;
        const socket = await open(link);
        link.socket = socket;
        link.backoff = 0;
        socket.on('close', () => { link.socket = null; });
        socket.on('error', () => { link.socket = null; });
        return socket;
    }

    function exchange(link, request) {
        return new Promise(async resolve => {
            const spec = request || {};
            const timeoutMs = Number(spec.timeoutMs) || Number(link.connection.timeout_ms) || DEFAULT_TIMEOUT_MS;
            let socket;
            try {
                socket = await socketOf(link);
            } catch (error) {
                link.backoff = Math.min(MAX_RECONNECT_MS, (link.backoff || 1000) * 2);
                resolve({ok: false, error: error.message || 'transport-connect'});
                return;
            }
            let buffer = Buffer.alloc(0);
            let settled = false;
            let silence = null;
            const finish = result => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (silence) clearTimeout(silence);
                socket.removeListener('data', onData);
                socket.removeListener('error', onError);
                socket.removeListener('close', onClose);
                resolve(result);
            };
            const onData = chunk => {
                buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))]);
                if (buffer.length > 65536) {
                    finish({ok: false, error: 'transport-too-large'});
                    return;
                }
                const framingSpec = spec.framing || {};
                if (!framingSpec.delimiter && !framingSpec.length && !spec.silence) {
                    finish({ok: true, raw: framing.fromBytes(buffer, spec.encoding), bytes: buffer});
                    return;
                }
                const taken = framing.takeFrame(buffer, framingSpec);
                if (taken.frame) {
                    finish({ok: true, raw: framing.fromBytes(taken.frame, spec.encoding), bytes: taken.frame});
                    return;
                }
                if (silence) clearTimeout(silence);
                silence = setTimeout(() => finish({
                    ok: true, raw: framing.fromBytes(buffer, spec.encoding), bytes: buffer
                }), SILENCE_MS);
            };
            const onError = () => {
                link.socket = null;
                finish({ok: false, error: 'transport-error'});
            };
            const onClose = () => {
                link.socket = null;
                finish({ok: false, error: 'transport-error'});
            };
            const timer = setTimeout(() => finish({ok: false, error: 'transport-timeout'}), timeoutMs);
            socket.on('data', onData);
            socket.once('error', onError);
            socket.once('close', onClose);
            try {
                socket.write(spec.bytes || Buffer.from(spec.text || '', 'utf8'));
            } catch (error) {
                finish({ok: false, error: 'transport-error'});
                return;
            }
            if (spec.expectReply === false) {
                // 只写不等回包：给一个事件循环让写操作真正落地，再报成功。
                setTimeout(() => finish({ok: true, raw: '', bytes: Buffer.alloc(0)}), 10);
            }
        });
    }

    /** 每连接串行：上一个请求结束（无论成败）才发下一个。 */
    function send(connection, request) {
        const link = linkFor(connection);
        const run = () => exchange(link, request).finally(() => { link.lastUsed = Date.now(); });
        link.queue = link.queue.then(run, run);
        return link.queue;
    }

    async function probe(connection) {
        const result = await send(connection, {
            text: '', expectReply: false, timeoutMs: 1500
        });
        return {ok: result.ok, detail: result.error || 'connected'};
    }

    function close(connection) {
        const key = connection && connection.key ? connection.key : keyOf(connection || {});
        const link = links.get(key);
        if (!link) return;
        if (link.socket && typeof link.socket.destroy === 'function') {
            try { link.socket.destroy(); } catch (error) { /* ignore */ }
        }
        links.delete(key);
    }

    function closeAll() {
        for (const link of [...links.values()]) close({key: link.key});
    }

    return {send, probe, close, closeAll, keyOf, links};
}

module.exports = {DEFAULT_TIMEOUT_MS, MAX_RECONNECT_MS, createTcpAdapter};
