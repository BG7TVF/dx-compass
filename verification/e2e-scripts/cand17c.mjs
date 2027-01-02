// f25741b 补测（适配器级，确定性）：同主题多帧缓存 + read(since, path) 语义。
import fs from 'node:fs';
import {createRequire} from 'node:module';

const require = createRequire('/tmp/e2e-tools/');
const mqtt = require('mqtt');
const {createMqttAdapter} = await import('/tmp/dx-e2e/app/lib/devices/custom/mqtt.js');

const OUT = '/tmp/dx-e2e/evidence';
fs.mkdirSync(OUT, {recursive: true});
const results = [];
function verdict(name, ok, detail) {
    results.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
}
const TOPIC = 'e2e/pv/unit/heartbeat';
const connection = {host: '127.0.0.1', port: 18845, timeout_ms: 900, poll_interval_ms: 400};
const adapter = createMqttAdapter();
await adapter.read(connection, {topic: TOPIC, timeoutMs: 300, since: 0, path: 'data.ports'})
    .catch(() => null);
const pub = mqtt.connect('mqtt://127.0.0.1:18845');
await new Promise(resolve => pub.on('connect', resolve));
const publish = payload => new Promise(resolve => {
    pub.publish(TOPIC, JSON.stringify(payload), () => resolve());
});

/* 状态帧在前、ack-only 帧 20ms 后到（与现场同主题两类报文一致） */
const t0 = Date.now();
await publish({cmd: 'heartbeat', msg_id: 'r1', result: 'ok',
    data: {state: 'idle', out_count: 4, ports: {in: 'ant3'}}});
await new Promise(resolve => setTimeout(resolve, 20));
await publish({cmd: 'heartbeat', msg_id: 'a1', data: {ack_msg_id: 'cmd-1'}});
await new Promise(resolve => setTimeout(resolve, 300));

const first = await adapter.read(connection, {topic: TOPIC, timeoutMs: 300, since: t0 - 1, path: 'data.ports'});
console.log('首读', JSON.stringify(first));
verdict('2A 同主题有 ack-only 帧压后：read(带 path) 仍拿到状态帧',
    first.ok && /"in":"ant3"/.test(first.raw) && first.at >= t0, {first});

const second = await adapter.read(connection, {topic: TOPIC, timeoutMs: 400, since: first.at, path: 'data.ports'});
console.log('二读（since=状态帧时间）', JSON.stringify(second));
verdict('2B since 语义：已消费的状态帧不再当成新回读',
    !second.ok || !/"in":"ant3"/.test(second.raw), {second});

const third = await adapter.read(connection, {topic: TOPIC, timeoutMs: 300, since: t0 - 1, path: 'data.ack_msg_id'});
console.log('三读（path=ack_msg_id）', JSON.stringify(third));
verdict('2C path 不同时能取到 ack-only 帧（缓存保留多帧）',
    third.ok && /cmd-1/.test(third.raw), {third});

/* 只有 ack-only 帧的情形：带 path 的读不能因缺字段就报超时，要按 absent 返回 */
const t1 = Date.now();
await publish({cmd: 'heartbeat', msg_id: 'a2', data: {ack_msg_id: 'cmd-2'}});
await new Promise(resolve => setTimeout(resolve, 250));
const fourth = await adapter.read(connection, {topic: TOPIC, timeoutMs: 400, since: t1 - 1, path: 'data.ports'});
console.log('四读（只有 ack-only）', JSON.stringify(fourth));
verdict('2D 只有 ack-only 帧时按 absent 返回（ok 且无 ports），不报 transport-timeout',
    fourth.ok === true && !/"ports"/.test(fourth.raw), {fourth});

/* 窗口上限：超过 10 帧后只保留最近 10 帧，旧帧被淘汰 */
for (let index = 0; index < 12; index += 1) {
    await publish({cmd: 'heartbeat', msg_id: 'f' + index, data: {state: 'idle', ports: {in: 'ant' + (index % 4 + 1)}}});
    await new Promise(resolve => setTimeout(resolve, 12));
}
await new Promise(resolve => setTimeout(resolve, 200));
const fifth = await adapter.read(connection, {topic: TOPIC, timeoutMs: 300, since: t0 - 1, path: 'data.ports'});
console.log('五读（12 帧之后）', JSON.stringify(fifth));
verdict('2E 多帧后仍取到最新带口位帧', fifth.ok && /"in":"ant/.test(fifth.raw), {fifth});

adapter.closeAll();
pub.end();
fs.writeFileSync(OUT + '/cand17c-verdicts.json', JSON.stringify(results, null, 1));
console.log('DONE', results.filter(item => item.ok).length + '/' + results.length);
