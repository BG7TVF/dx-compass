'use strict';

/**
 * 传输适配器的单元测试（Phase 2/3）。
 *
 * 全部用注入的假实现：不碰真实 socket、串口、broker，
 * 这样帧边界、超时、队列、缓存这些最容易写错的细节都能被钉死。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');

const http = require('../lib/devices/custom/http.js');
const tcp = require('../lib/devices/custom/tcp.js');
const udp = require('../lib/devices/custom/udp.js');
const mqtt = require('../lib/devices/custom/mqtt.js');
const serial = require('../lib/devices/custom/serial.js');

/* ------------------------------------------------------------------ HTTP */

test('http adapter adds auth, honours timeouts and reads json paths', async () => {
    const calls = [];
    const adapter = http.createHttpAdapter({
        fetch: async (url, options) => {
            calls.push({url, options});
            return {
                ok: true,
                status: 201,
                headers: {get: () => 'application/json'},
                text: async () => '{"data":{"swr":1.4}}'
            };
        }
    });
    const result = await adapter.send(
        {url: 'http://10.0.0.9/api', auth: 'bearer', token: 'T', headers: {'X-Test': '1'}},
        {method: 'post', path: 'status', body: {a: 1}});
    assert.equal(result.ok, true);
    assert.equal(result.status, 201);
    assert.equal(result.json.data.swr, 1.4);
    assert.equal(calls[0].url, 'http://10.0.0.9/api/status');
    assert.equal(calls[0].options.method, 'POST');
    assert.equal(calls[0].options.headers.Authorization, 'Bearer T');
    assert.equal(calls[0].options.headers['X-Test'], '1');
    assert.equal(calls[0].options.headers['Content-Type'], 'application/json');
    assert.equal(http.pickPath(result.json, 'data.swr'), 1.4);
    assert.equal(http.pickPath({list: [{v: 2}]}, 'list[0].v'), 2);
    assert.equal(http.pickPath({a: 1}, 'a.b.c'), undefined);

    // AbortError 一律映射成 transport-timeout，界面文案才有统一依据。
    const aborted = http.createHttpAdapter({
        fetch: async () => { const error = new Error('aborted'); error.name = 'AbortError'; throw error; }
    });
    assert.equal((await aborted.send({url: 'http://h'}, {})).error, 'transport-timeout');

    // fetch 不可用时只禁用 HTTP，不抛到调用链上。
    const missing = http.createHttpAdapter({fetch: null});
    assert.equal((await missing.send({url: 'http://h'}, {})).error, 'transport-unavailable');
});

test('default registry keeps http enabled by falling back to global fetch', async () => {
    /* 真机回归：registry.createDefaults() 会把没提供的键以 undefined 一并传下去，
     * 一旦按「属性存在」判定禁用，生产的 HTTP 自定义设备就永远 transport-unavailable。 */
    const nodeHttp = require('node:http');
    const registry = require('../lib/devices/custom/registry.js');
    const served = [];
    const server = nodeHttp.createServer((req, res) => {
        served.push(req.url);
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end('{"ok":true,"value":42}');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
        registry.resetForTests();
        const adapter = registry.get('http');
        assert.ok(adapter, 'registry must hand out a http adapter');
        const result = await adapter.send(
            {url: 'http://127.0.0.1:' + server.address().port, method: 'GET'}, {path: '/status'});
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(result.json.value, 42);
        assert.deepEqual(served, ['/status']);
    } finally {
        server.close();
        registry.resetForTests();
    }
});

/* ------------------------------------------------------------------- TCP */

function fakeSocket(onWrite) {
    const socket = new EventEmitter();
    socket.destroyed = false;
    socket.written = [];
    socket.write = buffer => {
        socket.written.push(Buffer.from(buffer));
        if (onWrite) setTimeout(() => onWrite(socket, buffer), 0);
        return true;
    };
    socket.destroy = () => {
        socket.destroyed = true;
        socket.emit('close');
    };
    setTimeout(() => socket.emit('connect'), 0);
    return socket;
}

test('tcp adapter frames replies, serialises the queue and survives reconnects', async () => {
    const sockets = [];
    const adapter = tcp.createTcpAdapter({
        connect: () => {
            const socket = fakeSocket((sock) => sock.emit('data', Buffer.from('OK\r\n')));
            sockets.push(socket);
            return socket;
        }
    });
    const connection = {host: '10.0.0.7', port: 9000, timeout_ms: 500};
    const first = await adapter.send(connection, {
        text: 'PING', encoding: 'ascii', framing: {delimiter: 'CRLF'}
    });
    assert.equal(first.ok, true);
    assert.equal(first.raw, 'OK');
    assert.equal(sockets[0].written[0].toString(), 'PING');

    // 两个请求串行：同一条连接不会把两帧交错写出去。
    const both = await Promise.all([
        adapter.send(connection, {text: 'A', framing: {delimiter: 'CRLF'}}),
        adapter.send(connection, {text: 'B', framing: {delimiter: 'CRLF'}})
    ]);
    assert.deepEqual(both.map(item => item.raw), ['OK', 'OK']);
    assert.deepEqual(sockets[0].written.map(buf => buf.toString()), ['PING', 'A', 'B']);
    assert.equal(sockets.length, 1, '同一 host:port 复用连接');

    // 只写不等回包：立即返回成功，不消耗超时。
    const fire = await adapter.send(connection, {text: 'X', expectReply: false});
    assert.equal(fire.ok, true);

    adapter.closeAll();
    assert.equal(sockets[0].destroyed, true);
});

test('tcp adapter reports timeout and connect failures without throwing', async () => {
    const adapter = tcp.createTcpAdapter({connect: () => fakeSocket(null)});
    const timeout = await adapter.send({host: 'h', port: 1, timeout_ms: 120}, {text: 'X'});
    assert.equal(timeout.error, 'transport-timeout');

    const broken = tcp.createTcpAdapter({connect: () => { throw new Error('boom'); }});
    const failed = await broken.send({host: 'h', port: 1}, {text: 'X'});
    assert.equal(failed.error, 'transport-connect');
});

/* ------------------------------------------------------------------- UDP */

function fakeUdpSocket(reply) {
    const socket = new EventEmitter();
    socket.sent = [];
    socket.send = (payload, port, host, callback) => {
        socket.sent.push({payload: Buffer.from(payload), port, host});
        callback(null);
        if (reply) setTimeout(() => socket.emit('message', Buffer.from(reply)), 0);
    };
    socket.bind = (port, callback) => callback();
    socket.close = () => {};
    return socket;
}

test('udp adapter sends datagrams and waits for a reply', async () => {
    const socket = fakeUdpSocket('PONG');
    const adapter = udp.createUdpAdapter({createSocket: () => socket});
    const result = await adapter.send({host: '10.0.0.7', port: 9000}, {text: 'PING'});
    assert.equal(result.ok, true);
    assert.equal(result.raw, 'PONG');
    assert.equal(socket.sent[0].payload.toString(), 'PING');
    assert.equal(socket.sent[0].port, 9000);

    const noReply = udp.createUdpAdapter({createSocket: () => fakeUdpSocket(null)});
    assert.equal((await noReply.send({host: 'h', port: 1, timeout_ms: 120}, {text: 'X'})).error,
        'transport-timeout');
    // expect_reply=false：发出即成功，不等回包。
    const fireAndForget = udp.createUdpAdapter({createSocket: () => fakeUdpSocket(null)});
    assert.equal((await fireAndForget.send({host: 'h', port: 1}, {text: 'X', expectReply: false})).ok,
        true);
});

/* ------------------------------------------------------------------ MQTT */

function fakeMqttClient() {
    const client = new EventEmitter();
    client.published = [];
    client.subscribed = [];
    client.publish = (topic, payload, options, callback) => {
        client.published.push({topic, payload, options});
        if (callback) callback(null);
    };
    client.subscribe = (topic, options, callback) => {
        client.subscribed.push(topic);
        if (callback) callback(null);
    };
    client.end = () => { client.ended = true; };
    setTimeout(() => client.emit('connect'), 0);
    return client;
}

test('mqtt adapter publishes, caches and reads state topics', async () => {
    const client = fakeMqttClient();
    const adapter = mqtt.createMqttAdapter({connect: () => client});
    const connection = {host: 'broker.local', port: 1883, qos: 1, retain: false};
    const sent = await adapter.send(connection, {topic: 'amp/device/a1/command', payload: '1'});
    assert.equal(sent.ok, true);
    assert.equal(client.published[0].topic, 'amp/device/a1/command');
    assert.equal(client.published[0].options.qos, 1);

    // 设备主动上报后缓存住：轮询读状态不必再等一帧。
    client.emit('message', 'amp/device/a1/heartbeat', Buffer.from('{"swr":1.1}'));
    const cached = await adapter.read(connection, {topic: 'amp/device/a1/heartbeat', since: 0});
    assert.equal(cached.ok, true);
    assert.equal(cached.cached, true);
    assert.equal(cached.raw, '{"swr":1.1}');

    // 没有缓存时订阅并等下一帧。
    const waiting = adapter.read(connection, {topic: 'amp/device/a1/status', timeoutMs: 200});
    setTimeout(() => client.emit('message', 'amp/device/a1/status', Buffer.from('online')), 10);
    const fresh = await waiting;
    assert.equal(fresh.ok, true);
    assert.equal(fresh.raw, 'online');
    assert.ok(client.subscribed.includes('amp/device/a1/status'));

    const timedOut = await adapter.read(connection, {topic: 'nowhere', timeoutMs: 80});
    assert.equal(timedOut.error, 'transport-timeout');

    adapter.closeAll();
    assert.equal(client.ended, true);
});

test('mqtt read consumes each frame once so a dead broker cannot look online', async () => {
    const client = fakeMqttClient();
    const adapter = mqtt.createMqttAdapter({connect: () => client});
    const connection = {host: 'broker.local', port: 1883};
    const topic = 'switch/device/s1/heartbeat';
    // 先建好连接（缓存监听在 clientFor 里挂上），再让设备上报一帧。
    await adapter.probe(connection);
    client.emit('message', topic, Buffer.from('{"data":{"out_count":5}}'));

    const first = await adapter.read(connection, {topic, since: 0});
    assert.equal(first.ok, true);
    assert.equal(first.cached, true);
    assert.ok(first.at > 0, '缓存帧必须带上它真正到达的时间');

    /* 同一帧不能反复当成新上报：broker 断开后缓存里只剩这一帧，
     * since 必须让它过期（过去写死 since:0，设备永远在线）。 */
    const reused = await adapter.read(connection, {topic, since: first.at, timeoutMs: 80});
    assert.equal(reused.error, 'transport-timeout');

    const waiting = adapter.read(connection, {topic, since: first.at, timeoutMs: 200});
    setTimeout(() => client.emit('message', topic, Buffer.from('{"data":{"out_count":5,"position":2}}')), 10);
    const fresh = await waiting;
    assert.equal(fresh.ok, true);
    assert.equal(fresh.cached, undefined);
    assert.ok(fresh.at >= first.at);

    adapter.closeAll();
});

/* ------------------------------------------------------------------ 串口 */

function fakeSerialModule(options) {
    const opts = options || {};
    class FakePort extends EventEmitter {
        constructor(config) {
            super();
            this.path = config.path;
            this.config = config;
            this.isOpen = false;
            this.writes = [];
        }
        open(callback) {
            if (opts.openError) { callback(opts.openError); return; }
            this.isOpen = true;
            setTimeout(() => callback(null), 0);
        }
        close(callback) { this.isOpen = false; if (callback) callback(null); }
        write(buffer, callback) {
            this.writes.push(Buffer.from(buffer));
            if (callback) callback(null);
            if (opts.reply) setTimeout(() => this.emit('data', Buffer.from(opts.reply)), 0);
        }
        drain(callback) { if (callback) callback(null); }
        set(settings, callback) { this.settings = settings; if (callback) callback(null); }
    }
    return {available: true, SerialPort: FakePort};
}

test('serial adapter opens once, frames by delimiter and maps busy ports', async () => {
    const adapter = serial.createSerialAdapter({load: () => fakeSerialModule({reply: 'OK\r\n'})});
    const connection = {serial_port: 'COM7', baud: 9600, timeout_ms: 400};
    const result = await adapter.send(connection, {text: 'PING\r\n', framing: {delimiter: 'CRLF'}});
    assert.equal(result.ok, true);
    assert.equal(result.raw, 'OK');
    // per_command=false：句柄常驻，下一次复用同一个串口（这里只验证不再抛错）。
    const again = await adapter.send(connection, {text: 'PING\r\n', framing: {delimiter: 'CRLF'}});
    assert.equal(again.ok, true);
    adapter.closeAll();
});

test('serial adapter reports unavailable, busy and per-command opens', async () => {
    const unavailable = serial.createSerialAdapter({load: () => ({available: false, error: 'MODULE_NOT_FOUND'})});
    assert.equal((await unavailable.send({serial_port: 'COM7'}, {text: 'x'})).error,
        'access-serial-unavailable');

    const busy = serial.createSerialAdapter({
        load: () => fakeSerialModule({openError: new Error('Access denied')})
    });
    assert.equal((await busy.send({serial_port: 'COM7'}, {text: 'x'})).error, 'transport-port-busy');

    const missing = serial.createSerialAdapter({load: () => fakeSerialModule({})});
    assert.equal((await missing.send({}, {text: 'x'})).error, 'access-serial-port-required');

    const perCommand = serial.createSerialAdapter({
        load: () => fakeSerialModule({reply: '1.5\r\n'})
    });
    const result = await perCommand.send(
        {serial_port: 'COM9', open_mode: 'per_command', timeout_ms: 300},
        {text: 'M?\r\n', framing: {delimiter: 'CRLF'}});
    assert.equal(result.ok, true);
    assert.equal(result.raw, '1.5');
    // 只写不等：写入后立刻返回，用于「发一条就完」的脉冲类命令。
    const pulse = await perCommand.send(
        {serial_port: 'COM9', open_mode: 'per_command'},
        {text: 'PULSE\r\n', expectReply: false});
    assert.equal(pulse.ok, true);
});

test('serial adapter supports DTR/RTS initial states', async () => {
    let captured = null;
    class Port extends EventEmitter {
        constructor(config) { super(); this.config = config; this.isOpen = false; }
        open(cb) { this.isOpen = true; setTimeout(() => cb(null), 0); }
        close(cb) { this.isOpen = false; if (cb) cb(null); }
        write(buffer, cb) { if (cb) cb(null); }
        drain(cb) { if (cb) cb(null); }
        set(settings, cb) { captured = settings; if (cb) cb(null); }
    }
    const adapter = serial.createSerialAdapter({load: () => ({available: true, SerialPort: Port})});
    await adapter.probe({serial_port: 'COM4', dtr: false, rts: true});
    // 部分继电器板靠 DTR 复位，默认拉高就是误动作，必须显式下发初值。
    assert.deepEqual(captured, {dtr: false, rts: true});
    adapter.closeAll();
});
