// 751a001 复验用假切换器（18840）：按设备前缀回报可配置的口位，并回 ACK。
//  控制：往 e2e/ctl/<id> 发 {"in":"ant4"} / {"in":"4"} / {"in":"ANT04"} / null（不回口位）
import {createRequire} from 'node:module';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const aedes = require('aedes')();
const net = require('node:net');
const mqtt = require('mqtt');

const PORT = Number(process.env.DX_BROKER10_PORT || 18840);
net.createServer(aedes.handle).listen(PORT, '127.0.0.1', () => console.log('broker10 listening ' + PORT));
const client = mqtt.connect('mqtt://127.0.0.1:' + PORT);
const ports = new Map();
const pendingAck = new Map();
let seq = 0;

client.on('connect', () => {
    client.subscribe('e2e/pv/+/control', {qos: 0});
    client.subscribe('e2e/pv/+/command', {qos: 0});
    console.log('broker10 subscribed');
    setInterval(() => {
        seq += 1;
        for (const [id, value] of ports) {
            const ack = pendingAck.get(id);
            if (ack) {
                client.publish('e2e/pv/' + id + '/heartbeat', JSON.stringify({cmd: 'heartbeat',
                    msg_id: 'ack' + seq, data: {ack_msg_id: ack}}), {qos: 0});
                pendingAck.delete(id);
                continue;
            }
            const data = {state: 'idle', out_count: 4, position: 1};
            if (value) data.ports = value;
            client.publish('e2e/pv/' + id + '/heartbeat', JSON.stringify({cmd: 'heartbeat',
                msg_id: 'h' + seq, result: 'ok', data}), {qos: 0});
        }
    }, 500);
});

client.on('message', (topic, payload) => {
    const parts = topic.split('/');
    const id = parts[2];
    let parsed = null;
    try { parsed = JSON.parse(payload.toString('utf8')); } catch { parsed = null; }
    if (parts[3] === 'control') {
        ports.set(id, parsed && parsed.in ? {in: parsed.in} : null);
        console.log('broker10 ' + id + ' ports=' + JSON.stringify(ports.get(id)));
        return;
    }
    if (parts[3] === 'command') {
        if (!ports.has(id)) ports.set(id, {in: 'ant1'});
        pendingAck.set(id, (parsed && (parsed.msg_id || (parsed.data && parsed.data.msg_id))) || '');
        console.log('broker10 ' + id + ' queued ack');
    }
});
process.on('SIGTERM', () => process.exit(0));
