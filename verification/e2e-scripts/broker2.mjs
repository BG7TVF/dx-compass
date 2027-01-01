// PR #14（3a45a3e）隔离环境：真实 MQTT broker（aedes）+ 四台假设备。
//  - e2e/swack/command   只收不回执（现场 1 切 5 切换器行为）
//  - e2e/ackdata/command 回 heartbeat，关联 id 在 data.ack_msg_id（协议 §4.10 正文）
//  - e2e/ackroot/command 回 heartbeat，关联 id 在根上 ack_msg_id（现场设备实现）
//  - e2e/silent/command  预设默认 ack 15s 的静默设备（ISSUE-5 用）
import {createRequire} from 'node:module';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const aedes = require('aedes')();
const net = require('node:net');
const mqtt = require('mqtt');

const PORT = Number(process.env.DX_E2E_BROKER_PORT || 18830);
const server = net.createServer(aedes.handle);
server.listen(PORT, '127.0.0.1', () => console.log('broker listening ' + PORT));

const STATE = {state: 'ok', position: 5, ports: {in: 'ant5'}, switching: false, out_count: 5,
    rf_detected: false, tx_active: false, temperature_c: 32.5, device_class: 'switch'};

function connect(name, prefix, {mode, replyOnCommand}) {
    const latest = {outlet: 'ant5', msgId: ''};
    const client = mqtt.connect('mqtt://127.0.0.1:' + PORT);
    client.on('connect', () => {
        client.subscribe(prefix + '/command', {qos: 0});
        console.log(name + ' subscribed ' + prefix + '/command');
    });
    client.on('message', (topic, payload) => {
        let parsed = {};
        try { parsed = JSON.parse(payload.toString('utf8')); } catch { parsed = {}; }
        console.log(name + '-RECV ' + topic + ' ' + payload.toString('utf8'));
        if (!replyOnCommand) return;
        const msgId = parsed.msg_id || '';
        const portHolder = (parsed.data && parsed.data.ports) || parsed.ports || {};
        const outlet = String(portHolder.in || 'ant5');
        const position = Number(outlet.replace(/[^0-9]/g, '')) || 5;
        const data = Object.assign({device_id: name, ack_msg_id: msgId}, STATE,
            {position, ports: {in: outlet}});
        const frame = mode === 'root'
            ? {cmd: 'heartbeat', msg_id: name + '-hb', ack_msg_id: msgId, result: 'ok', data}
            : {cmd: 'heartbeat', msg_id: name + '-hb', result: 'ok', data};
        // data 里的 ack_msg_id 在 root 模式下没必要重复；两种形态各测一台。
        if (mode === 'data') {
            delete frame.data.ack_msg_id;
            frame.data.ack_msg_id = msgId;
        }
        setTimeout(() => {
            client.publish(prefix + '/heartbeat', JSON.stringify(frame), {qos: 0});
            console.log(name + '-SENT ' + prefix + '/heartbeat ' + JSON.stringify(frame));
        }, 60);
        // 记住最新口位，周期性心跳用同一份状态（平台 poll 读的是 heartbeat）。
        latest.outlet = outlet;
        latest.msgId = msgId;
    });
    if (replyOnCommand) {
        setInterval(() => {
            const outlet = latest.outlet || 'ant5';
            const position = Number(outlet.replace(/[^0-9]/g, '')) || 5;
            const data = Object.assign({device_id: name}, STATE, {position, ports: {in: outlet}});
            const frame = mode === 'root'
                ? {cmd: 'heartbeat', msg_id: name + '-hb', ack_msg_id: latest.msgId || '', result: 'ok', data}
                : {cmd: 'heartbeat', msg_id: name + '-hb', result: 'ok',
                    data: Object.assign({}, data, {ack_msg_id: latest.msgId || ''})};
            client.publish(prefix + '/heartbeat', JSON.stringify(frame), {qos: 0});
        }, 1500);
    }
    return client;
}

connect('silent-default', 'e2e/silent', {mode: 'root', replyOnCommand: false});
connect('ack-data', 'e2e/ackdata', {mode: 'data', replyOnCommand: true});
connect('ack-root', 'e2e/ackroot', {mode: 'root', replyOnCommand: true});

// 静默设备（e2e/swack）保持只订阅不回执。
const silent = mqtt.connect('mqtt://127.0.0.1:' + PORT);
silent.on('connect', () => {
    silent.subscribe('e2e/swack/command', {qos: 0});
    console.log('silent subscribed e2e/swack/command');
});
silent.on('message', (topic, payload) => {
    console.log('SILENT-RECV ' + topic + ' ' + payload.toString('utf8'));
});

aedes.on('publish', (packet, client) => {
    if (client) console.log('BROKER ' + packet.topic + ' ' + packet.payload.toString('utf8'));
});

process.on('SIGTERM', () => { server.close(); aedes.close(); process.exit(0); });
