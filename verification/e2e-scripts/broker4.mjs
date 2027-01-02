// 可停的心跳设备：每 500ms 上报一次，收到 e2e/once/stop 上的任意消息后彻底安静。
// 用来构造「有历史上报、随后超过 stale 窗口」的切换器。
import {createRequire} from 'node:module';
const require = createRequire('/workspace/dx-compass-a4emwlpd/');
const aedes = require('aedes')();
const net = require('node:net');
const mqtt = require('mqtt');

const PORT = Number(process.env.DX_BROKER4_PORT || 18833);
net.createServer(aedes.handle).listen(PORT, '127.0.0.1', () => console.log('broker4 listening ' + PORT));

const client = mqtt.connect('mqtt://127.0.0.1:' + PORT);
const STATE = {state: 'ok', position: 2, ports: {in: 'ant2'}, out_count: 4};
let timer = null;
let count = 0;

client.on('connect', () => {
    client.subscribe('e2e/once/stop', {qos: 0});
    timer = setInterval(() => {
        if (!timer) return;
        client.publish('e2e/once/heartbeat', JSON.stringify({data: STATE}), {qos: 0});
        count += 1;
    }, 500);
    console.log('broker4 reporting');
});

client.on('message', topic => {
    if (topic !== 'e2e/once/stop') return;
    clearInterval(timer);
    timer = null;
    console.log('broker4 stopped after ' + count + ' heartbeats');
});

process.on('SIGTERM', () => process.exit(0));
