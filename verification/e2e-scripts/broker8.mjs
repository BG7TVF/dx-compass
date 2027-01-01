// b9a6dca 复验用假设备（18838）：先回 ACK，再继续报完整读数（用于验绿色「已切换到 X」）。
import {createRequire} from 'node:module';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const aedes = require('aedes')();
const net = require('node:net');
const mqtt = require('mqtt');

const PORT = Number(process.env.DX_BROKER8_PORT || 18838);
net.createServer(aedes.handle).listen(PORT, '127.0.0.1', () => console.log('broker8 listening ' + PORT));
const client = mqtt.connect('mqtt://127.0.0.1:' + PORT);
let seq = 0;
let pendingAck = '';

client.on('connect', () => {
    client.subscribe('e2e/rb/command', {qos: 0});
    console.log('broker8 subscribed');
    setInterval(() => {
        seq += 1;
        if (pendingAck) {
            client.publish('e2e/rb/heartbeat', JSON.stringify({cmd: 'heartbeat', msg_id: 'ack' + seq,
                data: {ack_msg_id: pendingAck}}), {qos: 0});
            pendingAck = '';
            return;
        }
        client.publish('e2e/rb/heartbeat', JSON.stringify({cmd: 'heartbeat', msg_id: 'f' + seq,
            result: 'ok', data: {state: 'idle', out_count: 2, position: 1, temperature: 33,
                ports: {in: 'ant1'}}}), {qos: 0});
    }, 350);
});

client.on('message', (topic, payload) => {
    if (topic !== 'e2e/rb/command') return;
    let parsed = {};
    try { parsed = JSON.parse(payload.toString('utf8')); } catch { parsed = {}; }
    pendingAck = parsed.msg_id || (parsed.data && parsed.data.msg_id) || '';
    console.log('broker8 queued ack for ' + pendingAck);
});

process.on('SIGTERM', () => process.exit(0));
