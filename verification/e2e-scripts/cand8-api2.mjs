// b9a6dca 复验补测：5a（回执不清零，按前后对比）与 4b（发布失败 → route-failed，等重试耗尽）。
import {login, command, snapshot, section, delay, saveDevice, saveLink} from './api.mjs';
import {sendFreq} from './radioinfo.mjs';
import {execSync} from 'node:child_process';

await login();
const results = [];
function verdict(name, ok, detail) {
    results.push({name, ok: !!ok, detail});
    console.log('VERDICT ' + name, ok ? 'PASS' : 'FAIL', detail === undefined ? '' : JSON.stringify(detail));
}
const view = (snap, id) => ({
    custom: (snap.body.customs || {})[id] || {},
    sw: (snap.body.switches || {})[id] || {},
    status: (snap.body.status || {})[id] || {}
});
async function waitFor(fn, tries, gapMs) {
    for (let i = 0; i < tries; i += 1) {
        const value = await fn();
        if (value) return value;
        await delay(gapMs);
    }
    return null;
}

/* ---------- 5a. 回执不清零：前后对比 ---------- */
section('5a 回执前后读数对比');
const before = await waitFor(async () => {
    const snap = await snapshot();
    const values = view(snap, 'sw-d6-val').custom.values || {};
    return values.out_count === 4 && values.position === 2 ? values : null;
}, 25, 700);
console.log('回执前', JSON.stringify(before));
verdict('5a-1 真读数落地（出口数 4 / 口位 2）', !!before, {values: before});
const sel = await command('sw-d6-val', {command: 'select', port: 'in', outlet: 'ant3'}, 'S1');
console.log('select', sel.status, JSON.stringify({ack: sel.body.ack, state: sel.body.state}));
await delay(3500);
const after = view(await snapshot(), 'sw-d6-val');
console.log('回执后', JSON.stringify({values: after.custom.values, sw: {state: after.sw.state,
    acked: after.sw.acked, verified: after.sw.verified}}));
verdict('5a-2 ACK-only 回执后出口数/口位保持（没有被清 0）',
    after.custom.values.out_count === 4 && after.custom.values.position === 2,
    {values: after.custom.values});
verdict('5a-3 读数与「回读已确认」不矛盾', !(after.sw.verified === true
    && (after.custom.values.out_count === 0 || after.custom.values.position === 0)),
    {verified: after.sw.verified, values: after.custom.values});

/* ---------- 4b. 发布失败 → route-failed（等重试耗尽） ---------- */
section('4b 发布失败');
try { execSync('pkill -9 -x -f "node broker7.mjs"'); } catch (error) { /* 已停 */ }
await delay(1200);
await sendFreq(14020, {station: 'PC-B', radioNr: '2', opCall: 'BG7TV'});
const failed = await waitFor(async () => {
    const snap = await snapshot();
    const last = (((((snap.body.band_link || {}).seats) || {}).S2 || {}).last) || null;
    return last && last.reason === 'route-failed' ? last : null;
}, 40, 2000);
console.log('S2 last', JSON.stringify(failed));
verdict('4b-1 发布失败（transport-connect）记 route-failed 并带错误原因', !!failed && !!failed.error,
    {last: failed});
verdict('4b-2 失败与未回执是两种口径（route-failed ≠ unacked）',
    !!failed && failed.reason !== 'unacked', {reason: failed && failed.reason});

section('汇总');
const bad = results.filter(item => !item.ok);
console.log(JSON.stringify({total: results.length, pass: results.length - bad.length,
    fail: bad.length, failed: bad.map(item => item.name)}));
process.exit(bad.length ? 1 : 0);
