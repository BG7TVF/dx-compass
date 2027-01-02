// 2bb0c98 复验用假设备（18836）：
//  - 前 5 秒按 400ms 报完整读数（state/out_count/position/temperature/ports）
//  - 收到下发命令后只回 ACK-only 帧（data.ack_msg_id，没有任何状态字段）
// 用来验「回执帧不再把出口数/口位/温度清零」。
import {createRequire} from 'node:module';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const aedes = require('aedes')();
const net = require('node:net');
const mqtt = require('mqtt');

const PORT = Number(process.env.DX_BROKER6_PORT || 18836);
net.createServer(aedes.handle).listen(PORT, '127.0.0.1', () => console.log('broker6 listening ' + PORT));

const client = mqtt.connect('mqtt://127.0.0.1:' + PORT);
let ackMode = false;
let seq = 0;

client.on('connect', () => {
    client.subscribe('e2e/c5/val/command', {qos: 0});
    console.log('broker6 subscribed');
    setInterval(() => {
        seq += 1;
        const frame = ackMode
            ? {cmd: 'heartbeat', msg_id: 'ack' + seq, data: {ack_msg_id: global.lastMsgId || ''}}
            : {
                cmd: 'heartbeat', msg_id: 'f' + seq, result: 'ok',
                data: {state: 'idle', out_count: 4, position: 2, temperature: 31, ports: {in: 'ant2'}}
            };
        client.publish('e2e/c5/val/heartbeat', JSON.stringify(frame), {qos: 0});
    }, 400);
});

client.on('message', (topic, payload) => {
    if (topic !== 'e2e/c5/val/command') return;
    let parsed = {};
    try { parsed = JSON.parse(payload.toString('utf8')); } catch { parsed = {}; }
    global.lastMsgId = parsed.msg_id || (parsed.data && parsed.data.msg_id) || '';
    ackMode = true;
    console.log('broker6 ack mode, msg_id=' + global.lastMsgId);
});

process.on('SIGTERM', () => process.exit(0));
