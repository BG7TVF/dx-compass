// dee1425 复验用假设备（18839）：有心跳但没有口位（ports），可回 ACK。
// 用来验「命令后只有心跳、无口位 → 不得升级 verified、不得出绿色假成功」。
import {createRequire} from 'node:module';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const aedes = require('aedes')();
const net = require('node:net');
const mqtt = require('mqtt');

const PORT = Number(process.env.DX_BROKER9_PORT || 18839);
net.createServer(aedes.handle).listen(PORT, '127.0.0.1', () => console.log('broker9 listening ' + PORT));
const client = mqtt.connect('mqtt://127.0.0.1:' + PORT);
let seq = 0;
let pendingAck = '';

client.on('connect', () => {
    client.subscribe('e2e/np/command', {qos: 0});
    console.log('broker9 subscribed');
    setInterval(() => {
        seq += 1;
        if (pendingAck) {
            client.publish('e2e/np/heartbeat', JSON.stringify({cmd: 'heartbeat', msg_id: 'ack' + seq,
                data: {ack_msg_id: pendingAck}}), {qos: 0});
            pendingAck = '';
            return;
        }
        client.publish('e2e/np/heartbeat', JSON.stringify({cmd: 'heartbeat', msg_id: 'h' + seq,
            result: 'ok', data: {state: 'idle', out_count: 2, position: 1}}), {qos: 0});
    }, 500);
});
client.on('message', (topic, payload) => {
    if (topic !== 'e2e/np/command') return;
    let parsed = {};
    try { parsed = JSON.parse(payload.toString('utf8')); } catch { parsed = {}; }
    pendingAck = parsed.msg_id || (parsed.data && parsed.data.msg_id) || '';
    console.log('broker9 queued ack ' + pendingAck);
});
process.on('SIGTERM', () => process.exit(0));
