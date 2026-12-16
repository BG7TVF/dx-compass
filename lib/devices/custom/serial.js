'use strict';

/**
 * 串口适配器：串口服务器透传与本地 COM 直连共用一套帧编解码（§5.3、§5.7、§5.8）。
 *
 * 本地 COM 通过可选依赖 serialport 打开，加载失败只影响这一条传输方式：
 * 返回 access-serial-unavailable，界面把「本地 COM」置灰，其余协议照常可用。
 *
 * 打开方式两种：
 *   persistent  常驻（推荐）：同一串口复用句柄，串行队列避免帧交错；
 *   per_command 每条命令开→写→读→关，适合会被别的程序抢走的继电器板。
 *
 * 错误语义：串口被独占打开失败（Windows 独占语义）→ transport-port-busy，
 * 文案层提示「可能已被 rotctld 等程序占用」（§5.8）。
 */

const framing = require('./framing.js');
const local = require('./local.js');

const DEFAULT_TIMEOUT_MS = 1500;
const SILENCE_MS = 50;
const MAX_READ = 65536;

function text(value) {
    return String(value === undefined || value === null ? '' : value).trim();
}

function settingsOf(connection) {
    const source = connection || {};
    return {
        baudRate: Number(source.baud) || 9600,
        dataBits: Number(source.data_bits) || 8,
        stopBits: Number(source.stop_bits) || 1,
        parity: text(source.parity) || 'none',
        rtscts: text(source.flow) === 'rtscts',
        xonxoff: text(source.flow) === 'xonxoff'
    };
}

function createSerialAdapter(options) {
    const opts = options || {};
    const load = typeof opts.load === 'function' ? opts.load : local.loadSerial;
    const handles = new Map();

    function openError(error) {
        const message = String(error && error.message || error);
        // serialport 在 Windows 上对被占用的口报 Access denied；Linux 报 Resource busy。
        if (/access denied|resource busy|eacces|ebusy/i.test(message)) {
            return {ok: false, error: 'transport-port-busy'};
        }
        return {ok: false, error: 'transport-port-open', detail: message.slice(0, 120)};
    }

    function openPort(connection) {
        const loaded = load();
        if (!loaded || !loaded.available) {
            return Promise.resolve({ok: false, error: 'access-serial-unavailable',
                detail: (loaded && loaded.error) || 'serialport 未安装'});
        }
        const path = text(connection.serial_port);
        if (!path) return Promise.resolve({ok: false, error: 'access-serial-port-required'});
        const existing = handles.get(path);
        if (existing && existing.port && existing.port.isOpen) {
            return Promise.resolve({ok: true, handle: existing});
        }
        return new Promise(resolve => {
            let port;
            try {
                port = new loaded.SerialPort(Object.assign({path, autoOpen: false}, settingsOf(connection)));
            } catch (error) {
                resolve(openError(error));
                return;
            }
            port.open(error => {
                if (error) {
                    resolve(openError(error));
                    return;
                }
                const handle = {path, port, queue: Promise.resolve()};
                handles.set(path, handle);
                const initial = {};
                if (connection.dtr !== undefined) initial.dtr = connection.dtr === true;
                if (connection.rts !== undefined) initial.rts = connection.rts === true;
                if (Object.keys(initial).length && typeof port.set === 'function') {
                    // DTR/RTS 初值必须显式下发：部分继电器板靠 DTR 复位，默认拉高会误触发。
                    port.set(initial, () => resolve({ok: true, handle}));
                    return;
                }
                resolve({ok: true, handle});
            });
        });
    }

    function closeHandle(path) {
        const handle = handles.get(path);
        handles.delete(path);
        if (!handle) return;
        try {
            if (handle.port && handle.port.isOpen && typeof handle.port.close === 'function') {
                handle.port.close(() => {});
            }
        } catch (error) {
            /* ignore */
        }
    }

    function readOnce(handle, spec, timeoutMs) {
        return new Promise(resolve => {
            const port = handle.port;
            let buffer = Buffer.alloc(0);
            let settled = false;
            let silence = null;
            const finish = result => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (silence) clearTimeout(silence);
                if (typeof port.removeListener === 'function') port.removeListener('data', onData);
                if (typeof port.removeListener === 'function') port.removeListener('error', onError);
                resolve(result);
            };
            const onData = chunk => {
                buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))]);
                if (buffer.length > MAX_READ) {
                    finish({ok: false, error: 'transport-too-large'});
                    return;
                }
                const taken = framing.takeFrame(buffer, spec.framing || {});
                if (taken.frame) {
                    finish({ok: true, raw: framing.fromBytes(taken.frame, spec.encoding), bytes: taken.frame});
                    return;
                }
                if (silence) clearTimeout(silence);
                // 静默分帧：自定义串口协议最常见，末尾没有终止符时按空闲判定一帧结束。
                silence = setTimeout(() => finish({
                    ok: true, raw: framing.fromBytes(buffer, spec.encoding), bytes: buffer
                }), SILENCE_MS);
            };
            const onError = () => finish({ok: false, error: 'transport-error'});
            const timer = setTimeout(() => {
                if (buffer.length) finish({ok: true, raw: framing.fromBytes(buffer, spec.encoding), bytes: buffer});
                else finish({ok: false, error: 'transport-timeout'});
            }, timeoutMs);
            port.on('data', onData);
            port.on('error', onError);
        });
    }

    function writeTo(handle, spec) {
        return new Promise(resolve => {
            try {
                handle.port.write(spec.bytes || Buffer.from(spec.text || '', 'utf8'), error => {
                    if (error) {
                        resolve({ok: false, error: 'transport-error'});
                        return;
                    }
                    if (typeof handle.port.drain === 'function') {
                        handle.port.drain(() => resolve({ok: true}));
                        return;
                    }
                    resolve({ok: true});
                });
            } catch (error) {
                resolve({ok: false, error: 'transport-error'});
            }
        });
    }

    async function exchange(connection, request) {
        const spec = request || {};
        const timeoutMs = Number(spec.timeoutMs) || Number(connection.read_timeout_ms)
            || Number(connection.timeout_ms) || DEFAULT_TIMEOUT_MS;
        const perCommand = text(connection.open_mode) === 'per_command';
        const opened = await openPort(connection);
        if (!opened.ok) return opened;
        const handle = opened.handle;
        try {
            if (spec.expectReply === false) {
                const written = await writeTo(handle, spec);
                return written.ok ? {ok: true, raw: '', bytes: Buffer.alloc(0)} : written;
            }
            const waiting = readOnce(handle, spec, timeoutMs);
            const written = await writeTo(handle, spec);
            if (!written.ok) return written;
            return await waiting;
        } finally {
            if (perCommand) closeHandle(text(connection.serial_port));
        }
    }

    /** 同一串口串行：并发下发会把两帧交错写进同一条线。 */
    function send(connection, request) {
        const path = text(connection && connection.serial_port);
        const existing = handles.get(path);
        if (!existing) return exchange(connection, request);
        const run = () => exchange(connection, request);
        existing.queue = existing.queue.then(run, run);
        return existing.queue;
    }

    async function probe(connection) {
        const opened = await openPort(connection);
        if (!opened.ok) return {ok: false, detail: opened.error};
        if (text(connection.open_mode) === 'per_command') closeHandle(text(connection.serial_port));
        return {ok: true, detail: 'opened'};
    }

    function close(path) {
        if (path) { closeHandle(text(path)); return; }
        for (const key of [...handles.keys()]) closeHandle(key);
    }

    return {send, probe, close, closeAll: () => close()};
}

module.exports = {DEFAULT_TIMEOUT_MS, SILENCE_MS, MAX_READ, createSerialAdapter};
