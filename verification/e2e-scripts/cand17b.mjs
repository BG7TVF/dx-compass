// f25741b 补测：last_readback 语义（字段名 last_readback）、旧帧不续命、探针首轮命中。
import fs from 'node:fs';
import {createRequire} from 'node:module';
import {login, api, command, section, delay} from './api.mjs';

const require = createRequire('/tmp/e2e-tools/');
const mqtt = require('mqtt');
const OUT = '/tmp/dx-e2e/evidence';
const LOG = '/tmp/dx-e2e/broker14.log';
fs.mkdirSync(OUT, {recursive: true});
const results = [];
function verdict(name, ok, detail) {
    results.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
}
const frames = () => fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n')
    .filter(Boolean).map(line => {
        const [at, ...rest] = line.split(' ');
        return {at: Number(at), text: rest.join(' ')};
    }) : [];

await login();
const ctl = mqtt.connect('mqtt://127.0.0.1:18845');
await new Promise(resolve => ctl.on('connect', resolve));
const cargs = body => new Promise(resolve => {
    ctl.publish('e2e/pv/sw-g/control', JSON.stringify(body), () => resolve());
});
async function swState() {
    const body = (await api('/api/devices')).body;
    return (body.switches || {})['sw-g'] || {};
}

section('探针首轮命中（设备 120ms 后才回帧）');
const rounds = [];
for (const [target, port, initial] of [['ant-g2', 'ant2', 'ant1'], ['ant-g1', 'ant1', 'ant2'],
    ['ant-g2', 'ant2', 'ant1']]) {
    await cargs({in: initial, interval_ms: 60000, echo: true, ack: true, stuck: false, delay_ms: 120,
        split_ack: true, split_order: 'state-first', gap_ms: 30, align: true});
    await delay(900);
    const t0 = Date.now();
    const res = await command(target, {command: 'route', device_id: target}, 'S7');
    const step = ((res.body || {}).steps || [])[0] || {};
    const probe = step.readback_probe || {};
    let verifiedAt = null;
    let lastReadback = null;
    for (let index = 0; index < 40; index += 1) {
        await delay(60);
        const view = await swState();
        if (view.verified && (view.ports || {}).in === port) {
            verifiedAt = Date.now() - t0;
            lastReadback = view.last_readback;
            break;
        }
    }
    const recent = frames().slice(-6);
    const stateFrame = recent.find(item => /split-state-first/.test(item.text));
    const ackFrame = recent.find(item => /ackonly-split-after/.test(item.text));
    rounds.push({target, status: res.status, stepVerified: step.verified === true,
        probes: probe.probes, hit: probe.hit === true, source: probe.source,
        lastValues: probe.last_values, verifiedAt, lastReadback,
        stateAt: stateFrame && stateFrame.at, ackAt: ackFrame && ackFrame.at});
}
console.log('三轮回读', JSON.stringify(rounds));
verdict('1A 同主题「状态帧→ack-only」三轮回读全部首轮命中',
    rounds.every(item => item.hit && item.probes >= 1 && item.stepVerified), {rounds});
verdict('1B 每轮 1.5 秒内 verified（心跳周期 60 秒）',
    rounds.every(item => item.verifiedAt !== null && item.verifiedAt <= 1500), {rounds});
verdict('1C last_readback 取带口位的状态帧时间，不是后到的 ack-only 帧',
    rounds.every(item => item.lastReadback && item.stateAt && item.ackAt
        && Math.abs(item.lastReadback - item.stateAt) <= 250 && item.ackAt > item.stateAt), {rounds});

section('旧帧不续命 / 新帧才前进');
await cargs({in: 'ant1', interval_ms: 700, echo: true, ack: true, stuck: false, delay_ms: 0,
    split_ack: false, align: true});
await delay(1200);
await cargs({in: 'ant1', interval_ms: 60000, echo: false, ack: true, stuck: true, align: true});
await delay(1500);
const frozen = [];
for (let index = 0; index < 12; index += 1) {
    await delay(500);
    const view = await swState();
    frozen.push({t: index * 500, lastReadback: view.last_readback, ports: (view.ports || {}).in,
        ageMs: view.age_ms});
}
const unique = [...new Set(frozen.map(item => item.lastReadback))];
console.log('冻结窗口', JSON.stringify(frozen.filter((item, index) => index % 4 === 0)));
verdict('1D 6 秒内 last_readback 不前进（旧帧不续命）', unique.length === 1, {unique});
verdict('1E age_ms 随冻结时间增长', frozen[frozen.length - 1].ageMs > frozen[0].ageMs,
    {first: frozen[0].ageMs, last: frozen[frozen.length - 1].ageMs});
verdict('1F ack-only 不清空既有口位', frozen.every(item => item.ports === 'ant1'), {});
await cargs({in: 'ant2', interval_ms: 600, echo: false, ack: true, stuck: false, align: true});
await delay(2200);
const renewed = await swState();
verdict('1G 新帧到达后 last_readback 前进并采纳新口位',
    renewed.last_readback > frozen[0].lastReadback && (renewed.ports || {}).in === 'ant2',
    {before: frozen[0].lastReadback, after: renewed.last_readback, ports: (renewed.ports || {}).in});

fs.writeFileSync(OUT + '/cand17b-verdicts.json', JSON.stringify(results, null, 1));
fs.writeFileSync(OUT + '/cand17b-detail.json', JSON.stringify({rounds, frozen}, null, 1));
ctl.end();
console.log('DONE', results.filter(item => item.ok).length + '/' + results.length);
