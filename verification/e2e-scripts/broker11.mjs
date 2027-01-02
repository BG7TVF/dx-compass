// 0c16cb7 时间线复验用假切换器（18845）。
//  控制：e2e/pv/<id>/control  {"in":"ant2","interval_ms":500,"echo":true,"ack":true,"align":true}
//    in         设备当前物理口位（echo=false 时用它的节奏上报）
//    interval_ms 心跳周期（默认 500）
//    echo       收到命令后是否立刻回一帧带口位（默认 true）
//    ack        是否回 ACK（默认 true）
//    align      应用控制时把心跳相位重置到此刻（用来构造「最坏 5 秒」）
//  命令：e2e/pv/<id>/command  {"action":"select","ports":{"in":"antN"}}
import fs from 'node:fs';
import {createRequire} from 'node:module';

const require = createRequire('/tmp/e2e-tools/');
const aedes = require('aedes')();
const net = require('node:net');
const mqtt = require('mqtt');

const PORT = Number(process.env.DX_BROKER11_PORT || 18845);
const LOG = process.env.DX_BROKER11_LOG || '/tmp/dx-e2e/broker11.log';
const stamp = () => Date.now();
const log = line => fs.appendFileSync(LOG, line + '\n');

net.createServer(aedes.handle).listen(PORT, '127.0.0.1', () => log('LISTEN ' + PORT));

const client = mqtt.connect('mqtt://127.0.0.1:' + PORT);
// id -> {pos, interval, echo, ack, timer}
const devs = new Map();
let seq = 0;

function conf(id) {
    if (!devs.has(id)) {
        devs.set(id, {pos: null, interval: 500, echo: true, ack: true, stuck: false, delayMs: 0,
            splitAck: false, timer: null});
    }
    return devs.get(id);
}

function beat(id) {
    const dev = conf(id);
    seq += 1;
    const data = {state: 'idle', out_count: 4, position: 1};
    if (dev.pos) data.ports = {in: dev.pos};
    client.publish('e2e/pv/' + id + '/heartbeat',
        JSON.stringify({cmd: 'heartbeat', msg_id: 'h' + seq, result: 'ok', data}), {qos: 0});
    log('FRAME ' + stamp() + ' ' + id + ' ports=' + (dev.pos || '-') + ' ack=- beat');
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
    log('SUBSCRIBED ' + stamp());
});

client.on('message', (topic, payload) => {
    const parts = topic.split('/');
    const id = parts[2];
    const kind = parts[3];
    let body = null;
    try { body = JSON.parse(payload.toString('utf8')); } catch { body = null; }
    const dev = conf(id);
    if (kind === 'control') {
        if (body && body.in !== undefined) dev.pos = body.in || null;
        if (body && Number(body.interval_ms) > 0) dev.interval = Number(body.interval_ms);
        if (body && body.echo !== undefined) dev.echo = !!body.echo;
        if (body && body.ack !== undefined) dev.ack = !!body.ack;
        // stuck：只回 ACK、永不执行命令（口位不动），用来构造「已回执但位置没变」
        if (body && body.stuck !== undefined) dev.stuck = !!body.stuck;
        // delay_ms：执行后延迟这么久再上报新口位（模拟慢执行设备）
        if (body && body.delay_ms !== undefined) dev.delayMs = Number(body.delay_ms) || 0;
        // split_ack：ACK 帧与状态帧分两条（同毫秒）发布
        if (body && body.split_ack !== undefined) dev.splitAck = !!body.split_ack;
        if (!body || body.align !== false) schedule(id);
        log('CONTROL ' + stamp() + ' ' + id + ' ' + JSON.stringify(body));
        return;
    }
    if (kind !== 'command') return;
    const ports = body && body.ports && typeof body.ports === 'object' ? body.ports : {};
    const target = ports.in || null;
    const msgId = (body && (body.msg_id || (body.data && body.data.msg_id))) ||
        (body && body.payload && body.payload.msg_id) || '';
    log('CMD ' + stamp() + ' ' + id + ' target=' + (target || '-'));
    if (dev.echo && target && !dev.stuck) {
        /* 立即回报：一帧里既带口位又带 msg_id 回执，等同于「设备马上执行并上报」。
         * delay_ms > 0 时按延迟上报，模拟「设备 0.3 秒后才更新口位」。 */
        dev.pos = target;
        const delayMs = Number(dev.delayMs) || 0;
        const splitAck = !!dev.splitAck;
        const emit = () => {
            seq += 1;
            const data = {state: 'idle', out_count: 4, position: 1, ports: {in: target}};
            if (splitAck && dev.ack && msgId) {
                /* 同一毫秒先回一帧 ACK（不带口位），紧跟着一帧状态（带口位）：
                 * 复现「ACK 把 since 推到 T，同毫秒的状态帧被判成旧帧」。 */
                client.publish('e2e/pv/' + id + '/heartbeat', JSON.stringify({cmd: 'heartbeat',
                    msg_id: 'a' + seq, data: {ack_msg_id: msgId}}), {qos: 0});
                log('FRAME ' + stamp() + ' ' + id + ' ports=- ack=' + msgId + ' ackonly-split');
                client.publish('e2e/pv/' + id + '/heartbeat',
                    JSON.stringify({cmd: 'heartbeat', msg_id: 'r' + seq, result: 'ok', data}), {qos: 0});
                log('FRAME ' + stamp() + ' ' + id + ' ports=' + target + ' ack=- split-ports');
                return;
            }
            if (dev.ack && msgId) data.ack_msg_id = msgId;
            client.publish('e2e/pv/' + id + '/heartbeat',
                JSON.stringify({cmd: 'heartbeat', msg_id: 'r' + seq, result: 'ok', data}), {qos: 0});
            log('FRAME ' + stamp() + ' ' + id + ' ports=' + target
                + ' ack=' + (dev.ack && msgId ? msgId : '-') + ' echo'
                + (delayMs ? ' delay=' + delayMs : ''));
        };
        if (delayMs > 0) {
            const timer = setTimeout(emit, delayMs);
            if (timer.unref) timer.unref();
        } else {
            emit();
        }
        return;
    }
    if (dev.ack && msgId) {
        seq += 1;
        client.publish('e2e/pv/' + id + '/heartbeat', JSON.stringify({cmd: 'heartbeat',
            msg_id: 'a' + seq, data: {ack_msg_id: msgId}}), {qos: 0});
        log('FRAME ' + stamp() + ' ' + id + ' ports=- ack=' + msgId + ' ackonly');
    }
    if (target && !dev.stuck) dev.pos = target;
});

process.on('SIGTERM', () => process.exit(0));
