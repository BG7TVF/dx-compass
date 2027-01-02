// f25741b 复验用假切换器（18845）：在 broker11 基础上加「同主题先后顺序」控制。
//  控制：e2e/pv/<id>/control
//   {"in":"ant2","interval_ms":500,"echo":true,"ack":true,"stuck":false,"delay_ms":0,
//    "split_ack":true,"split_order":"state-first","gap_ms":25,"align":true}
//    split_order=state-first：先发带口位的状态帧，gap_ms 后再发 ack-only 帧
//      → 缓存最后一条是 ack-only，旧实现会把这条当成回读结果（缺 ports）
//    split_order=ack-first：先发 ack-only，再发状态帧（复现 ACK 推开 since）
import fs from 'node:fs';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const aedesModule = await import('aedes');
const factory = aedesModule.default || aedesModule;
const aedes = typeof factory === 'function' ? factory() : new factory.Aedes();
const net = require('node:net');
const mqtt = require('mqtt');

const PORT = Number(process.env.DX_BROKER14_PORT || 18845);
const LOG = process.env.DX_BROKER14_LOG || '/tmp/dx-e2e/broker14.log';
const log = line => fs.appendFileSync(LOG, Date.now() + ' ' + line + '\n');

net.createServer(aedes.handle).listen(PORT, '127.0.0.1', () => log('LISTEN ' + PORT));
const client = mqtt.connect('mqtt://127.0.0.1:' + PORT);
const devs = new Map();
let seq = 0;

function conf(id) {
    if (!devs.has(id)) {
        devs.set(id, {pos: null, interval: 500, echo: true, ack: true, stuck: false, delayMs: 0,
            splitAck: false, splitOrder: 'state-first', gapMs: 25, timer: null});
    }
    return devs.get(id);
}

function publishFrame(id, payload, note) {
    client.publish('e2e/pv/' + id + '/heartbeat', JSON.stringify(payload), {qos: 0});
    log('FRAME ' + id + ' ' + note);
}

function beat(id) {
    const dev = conf(id);
    seq += 1;
    const data = {state: 'idle', out_count: 4, position: 1};
    if (dev.pos) data.ports = {in: dev.pos};
    publishFrame(id, {cmd: 'heartbeat', msg_id: 'h' + seq, result: 'ok', data},
        'ports=' + (dev.pos || '-') + ' beat');
}

function schedule(id) {
    const dev = conf(id);
    if (dev.timer) clearInterval(dev.timer);
    dev.timer = setInterval(() => beat(id), dev.interval);
    if (dev.timer.unref) dev.timer.unref();
}

client.on('connect', () => {
    client.subscribe('e2e/pv/+/control', {qos: 0});
    client.subscribe('e2e/pv/+/command', {qos: 0});
    log('SUBSCRIBED');
});

client.on('message', (topic, payload) => {
    const parts = topic.split('/');
    const id = parts[2];
    const kind = parts[3];
    let body = null;
    try { body = JSON.parse(payload.toString('utf8')); } catch { body = null; }
    if (kind === 'control') {
        const dev = conf(id);
        if (body && typeof body.in === 'string') dev.pos = body.in;
        if (body && Number(body.interval_ms) > 0) dev.interval = Number(body.interval_ms);
        if (body && body.echo !== undefined) dev.echo = !!body.echo;
        if (body && body.ack !== undefined) dev.ack = !!body.ack;
        if (body && body.stuck !== undefined) dev.stuck = !!body.stuck;
        if (body && body.delay_ms !== undefined) dev.delayMs = Number(body.delay_ms) || 0;
        if (body && body.split_ack !== undefined) dev.splitAck = !!body.split_ack;
        if (body && body.split_order) dev.splitOrder = String(body.split_order);
        if (body && body.gap_ms !== undefined) dev.gapMs = Number(body.gap_ms) || 0;
        if (!body || body.align !== false) schedule(id);
        log('CTL ' + id + ' ' + JSON.stringify(body));
        return;
    }
    if (kind !== 'command') return;
    const ports = body && body.ports && typeof body.ports === 'object' ? body.ports : {};
    const target = ports.in || null;
    const msgId = (body && (body.msg_id || (body.data && body.data.msg_id))) || '';
    log('CMD ' + id + ' target=' + (target || '-'));
    const dev = conf(id);
    if (dev.echo && target && !dev.stuck) dev.pos = target;
    const emit = () => {
        if (!target || dev.stuck) {
            if (dev.ack && msgId) {
                seq += 1;
                publishFrame(id, {cmd: 'heartbeat', msg_id: 'a' + seq, data: {ack_msg_id: msgId}},
                    'ports=- ack=' + msgId + ' ackonly');
            }
            return;
        }
        seq += 1;
        const stateFrame = {cmd: 'heartbeat', msg_id: 'r' + seq, result: 'ok',
            data: {state: 'idle', out_count: 4, position: 1, ports: {in: target}}};
        if (!dev.splitAck || !dev.ack || !msgId) {
            if (dev.ack && msgId) stateFrame.data.ack_msg_id = msgId;
            publishFrame(id, stateFrame, 'ports=' + target
                + ' ack=' + (dev.ack && msgId ? msgId : '-') + ' echo');
            return;
        }
        const ackFrame = {cmd: 'heartbeat', msg_id: 'a' + seq, data: {ack_msg_id: msgId}};
        if (dev.splitOrder === 'ack-first') {
            publishFrame(id, ackFrame, 'ports=- ack=' + msgId + ' ackonly-split-first');
            publishFrame(id, stateFrame, 'ports=' + target + ' ack=- split-state');
            return;
        }
        publishFrame(id, stateFrame, 'ports=' + target + ' ack=- split-state-first');
        const timer = setTimeout(() => publishFrame(id, ackFrame,
            'ports=- ack=' + msgId + ' ackonly-split-after'), dev.gapMs);
        if (timer.unref) timer.unref();
    };
    if (Number(dev.delayMs) > 0) {
        const timer = setTimeout(emit, Number(dev.delayMs));
        if (timer.unref) timer.unref();
    } else {
        emit();
    }
});

process.on('SIGTERM', () => process.exit(0));
