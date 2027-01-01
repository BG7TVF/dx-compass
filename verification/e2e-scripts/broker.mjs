// 隔离环境：真实 MQTT broker（aedes）+ 两台假设备。
//  - e2e/swack/command：只收不回执（现场 1 切 5 切换器的行为）
//  - e2e/swok/command：收到后在同前缀 heartbeat 上回 msg_id（会回 ACK 的设备）
import {createRequire} from 'node:module';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const aedes = require('aedes')();
const net = require('node:net');
const mqtt = require('mqtt');

const PORT = 18830;
const server = net.createServer(aedes.handle);
server.listen(PORT, '127.0.0.1', () => console.log('broker listening ' + PORT));

const silent = mqtt.connect('mqtt://127.0.0.1:' + PORT);
silent.on('connect', () => {
    silent.subscribe('e2e/swack/command', {qos: 0});
    console.log('silent device subscribed e2e/swack/command');
});
silent.on('message', (topic, payload) => {
    console.log('SILENT-RECV ' + topic + ' ' + payload.toString('utf8'));
});

const acking = mqtt.connect('mqtt://127.0.0.1:' + PORT);
acking.on('connect', () => {
    acking.subscribe('e2e/swok/command', {qos: 0});
    console.log('acking device subscribed e2e/swok/command');
});
acking.on('message', (topic, payload) => {
    const raw = payload.toString('utf8');
    console.log('ACK-DEV-RECV ' + topic + ' ' + raw);
    let msgId = '';
    try { msgId = JSON.parse(raw).msg_id || ''; } catch { msgId = ''; }
    const heartbeat = JSON.stringify({msg_id: msgId, data: {state: 'ok', position: 1}});
    setTimeout(() => {
        acking.publish('e2e/swok/heartbeat', heartbeat, {qos: 0});
        console.log('ACK-DEV-SENT e2e/swok/heartbeat ' + heartbeat);
    }, 50);
});

aedes.on('publish', (packet, client) => {
    if (client) console.log('BROKER ' + packet.topic + ' ' + packet.payload.toString('utf8'));
});

process.on('SIGTERM', () => { server.close(); aedes.close(); process.exit(0); });
