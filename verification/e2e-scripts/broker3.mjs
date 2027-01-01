// a59991b 复验用假设备：
//  - e2e/ackonly/command  → 只回 ACK（heartbeat 上带 msg_id），从不发布回读报文
//  - switch/device/+/json_command（官方 dx-json-* 预设主题）→ 回 ack_msg_id，并把下发报文写日志
import fs from 'node:fs';
import {createRequire} from 'node:module';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const aedes = require('aedes')();
const net = require('node:net');
const mqtt = require('mqtt');

// 独立端口：broker2（18830）继续跑 PR14 夹具，这里只服务本轮新增的两类假设备。
const PORT = Number(process.env.DX_BROKER3_PORT || 18832);
const LOG = '/tmp/dx-e2e/broker3.log';
fs.writeFileSync(LOG, '');
const log = line => fs.appendFileSync(LOG, line + '\n');

net.createServer(aedes.handle).listen(PORT, '127.0.0.1', () => console.log('broker3 listening ' + PORT));

const client = mqtt.connect('mqtt://127.0.0.1:' + PORT);
client.on('connect', () => {
    client.subscribe('e2e/ackonly/command', {qos: 0});
    client.subscribe('switch/device/+/json_command', {qos: 0});
    client.subscribe('switch/device/+/command', {qos: 0});
    client.subscribe('switch/device/+/status', {qos: 0});
    console.log('broker3 subscribed');
});

client.on('message', (topic, payload) => {
    const raw = payload.toString('utf8');
    log(topic + ' ' + raw);
    let parsed = {};
    try { parsed = JSON.parse(raw); } catch { parsed = {}; }
    const msgId = parsed.msg_id || (parsed.data && parsed.data.msg_id) || '';
    if (topic === 'e2e/ackonly/command') {
        // 只有 ACK，没有任何回读字段：模拟「设备确认收到，但不回读口位」。
        setTimeout(() => client.publish('e2e/ackonly/heartbeat',
            JSON.stringify({msg_id: msgId}), {qos: 0}), 30);
        return;
    }
    if (/^switch\/device\/[^/]+\/(json_)?command$/.test(topic)) {
        const id = topic.split('/')[2];
        setTimeout(() => client.publish('switch/device/' + id + '/heartbeat',
            JSON.stringify({ack_msg_id: msgId}), {qos: 0}), 30);
    }
});

process.on('SIGTERM', () => process.exit(0));
