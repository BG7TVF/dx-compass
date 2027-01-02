// 假切换器：aedes MQTT，e2e/pv/sw-g/{control,command,heartbeat}。
import {createRequire} from 'node:module';
const require = createRequire(import.meta.url);
const net = require('node:net');
const fs = require('node:fs');
const LOG = process.env.PR17_BROKER_LOG || '/tmp/dx-e2e/broker14.log';
const aedesModule = await import('aedes');
const factory = aedesModule.default || aedesModule;
const aedes = typeof factory === 'function' ? factory() : new factory.Aedes();
const PORT = Number(process.env.PR17_BROKER_PORT || 18845);
const TOPIC = 'e2e/pv/sw-g';
const state = {in: 'ant1', interval_ms: 500, echo: true, ack: true, stuck: false, delay_ms: 0, align: true};

function heartbeat() {
    aedes.publish({
        topic: TOPIC + '/heartbeat',
        payload: JSON.stringify({data: {state: 'ok', ports: {in: state.in}, msg_id: 'hb-' + Date.now()}}),
        qos: 0,
        retain: false
    }, () => {});
}
setInterval(heartbeat, 500);

aedes.on('publish', (packet, client) => {
    if (!client) return;
    let body = null;
    try { body = JSON.parse(packet.payload.toString()); } catch { return; }
    if (packet.topic === TOPIC + '/control') {
        Object.assign(state, body);
        if (body.interval_ms) {
            clearInterval(globalThis.__hb);
            globalThis.__hb = setInterval(heartbeat, Number(body.interval_ms) || 500);
        }
        return;
    }
    if (packet.topic === TOPIC + '/command') {
        const target = (body.ports && body.ports.in) || state.in;
        state.in = String(target);
        fs.appendFileSync(LOG, Date.now() + ' CMD sw-g target=' + target + '\n');
        console.log(Date.now() + ' CMD sw-g target=' + target);
        heartbeat();
    }
});

const server = net.createServer(aedes.handle);
server.listen(PORT, () => console.log('broker up ' + PORT));
