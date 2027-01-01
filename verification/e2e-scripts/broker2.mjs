// 隔离环境：真实 MQTT broker（aedes）+ 假设备。
//  - silent：只订阅 command，不回应（现场 1 切 5 的行为），可周期上报状态
//  - data  ：收到命令后在 data.ack_msg_id 回 msg_id
//  - root  ：收到命令后在根上 ack_msg_id 回 msg_id
import {createRequire} from 'node:module';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const aedes = require('aedes')();
const net = require('node:net');
const mqtt = require('mqtt');

const PORT = Number(process.env.DX_BROKER_PORT || 18830);
const server = net.createServer(aedes.handle);
server.listen(PORT, '127.0.0.1', () => console.log('broker listening ' + PORT));

const STATE = {
    state: 'ok', position: 5, ports: {in: 'ant5'}, switching: false, out_count: 5,
    rf_detected: false, tx_active: false, temperature_c: 32.5, device_class: 'switch'
};

function device(name, prefix, mode) {
    const client = mqtt.connect('mqtt://127.0.0.1:' + PORT);
    let latest = JSON.parse(JSON.stringify(STATE));
    const topic = prefix + '/command';
    const heartbeat = prefix + '/heartbeat';
    client.on('connect', () => {
        client.subscribe(topic, {qos: 0});
        console.log(name + ' subscribed ' + topic);
        // 所有设备都周期上报状态（现场设备本来就带心跳）；回调只在 data/root 形态下发生。
        setInterval(() => client.publish(heartbeat, JSON.stringify({msg_id: '', data: latest}), {qos: 0}), 1500);
    });
    client.on('message', (received, payload) => {
        const raw = payload.toString('utf8');
        console.log(name + '-RECV ' + received + ' ' + raw);
        let parsed = {};
        try { parsed = JSON.parse(raw); } catch { parsed = {}; }
        const holder = (parsed.data && parsed.data.ports) || parsed.ports || {};
        const outlet = String(holder.in || 'ant5');
        latest = Object.assign({}, latest, {
            position: Number(outlet.replace(/[^0-9]/g, '')) || 5,
            ports: {in: outlet}
        });
        const msgId = parsed.msg_id || (parsed.data && parsed.data.msg_id) || '';
        if (mode !== 'data' && mode !== 'root') return;   // silent：只收不回执
        // data：回 {msg_id, data:...}；root：回根上 {ack_msg_id, data:...}
        const reply = mode === 'root'
            ? JSON.stringify({ack_msg_id: msgId, data: latest})
            : JSON.stringify({msg_id: msgId, data: latest});
        setTimeout(() => client.publish(heartbeat, reply, {qos: 0}), 40);
        console.log(name + '-ACK ' + heartbeat + ' ' + reply);
    });
    return client;
}

device('silent-ack', 'e2e/swack', 'silent');
device('silent-noack', 'e2e/noack', 'silent');
device('silent-a1', 'e2e/a1', 'silent');
device('silent-a2', 'e2e/a2', 'silent');
device('silent-off', 'e2e/off', 'silent');
device('ack-data', 'e2e/ackdata', 'data');
device('ack-root', 'e2e/ackroot', 'root');
device('ack-save', 'e2e/save', 'data');
device('ack-save2', 'e2e/save2', 'data');

aedes.on('publish', (packet, client) => {
    if (client) console.log('BROKER ' + packet.topic + ' ' + packet.payload.toString('utf8').slice(0, 160));
});

process.on('SIGTERM', () => { server.close(); aedes.close(); process.exit(0); });
