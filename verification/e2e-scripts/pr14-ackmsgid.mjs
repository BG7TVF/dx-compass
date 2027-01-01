// PR #14（3a45a3e）ack_msg_id：两种现场报文形态都要匹配成功，且状态解析正常。
//  - sw-data：关联 id 在 data.ack_msg_id（协议 §4.10 正文）
//  - sw-root：关联 id 在报文根上 ack_msg_id（现场设备实现）
// 判据：202 且**没有** ack:false / warning:ack-timeout（说明 ACK 命中，没有等满 3s 超时），
//       并且运行态 values 里 position / switching / out_count / ports 都解析出来。
import {login, command, snapshot, section, delay} from './api.mjs';

await login();

async function valuesOf(deviceId) {
    const snap = await snapshot();
    return ((snap.body.customs || {})[deviceId] || {}).values || {};
}

async function waitValues(deviceId, predicate, timeoutMs = 12000) {
    const started = Date.now();
    let values = {};
    while (Date.now() - started < timeoutMs) {
        values = await valuesOf(deviceId);
        if (predicate(values)) return {values, waited: Date.now() - started};
        await delay(500);
    }
    return {values, waited: Date.now() - started};
}

async function routeAndCheck(label, deviceId, antennaId, seat, expectedPort, expectedPosition) {
    section(label);
    const started = Date.now();
    const res = await command(antennaId, {command: 'route', device_id: antennaId}, seat);
    const elapsed = Date.now() - started;
    console.log('route http', res.status, 'elapsed_ms', elapsed, JSON.stringify(res.body));
    const acked = res.status === 202 && res.body.ack !== false && !res.body.warning;
    console.log('VERDICT ' + label + ' ACK 命中', acked && elapsed < 2500
        ? 'PASS（' + elapsed + 'ms，无 warning）'
        : 'FAIL（' + elapsed + 'ms，' + JSON.stringify({ack: res.body.ack, warning: res.body.warning}) + '）');

    const {values, waited} = await waitValues(deviceId,
        item => item.ports && item.ports.in === expectedPort && item.position === expectedPosition);
    console.log('runtime values', JSON.stringify(values), '(waited_ms', waited + ')');
    console.log('VERDICT ' + label + ' 状态解析',
        values.position === expectedPosition && values.switching === false
            && values.out_count === 5 && values.ports && values.ports.in === expectedPort
            ? 'PASS（position=' + values.position + ' switching=' + values.switching
                + ' out_count=' + values.out_count + ' ports=' + JSON.stringify(values.ports) + '）'
            : 'FAIL（' + JSON.stringify(values) + '）');
    return res;
}

await routeAndCheck('A1 data.ack_msg_id', 'sw-data', 'ant-15', 'S2', 'ant1', 1);
await routeAndCheck('A2 根上 ack_msg_id', 'sw-root', 'ant-30', 'S3', 'ant1', 1);
await routeAndCheck('A3 换出口（data.ack_msg_id, ant2）', 'sw-data', 'ant-16', 'S2', 'ant2', 2);

section('A4 切回 ant1，确认端口跟随（双向）');
const back = await command('ant-15', {command: 'route', device_id: 'ant-15'}, 'S2');
console.log('route http', back.status, JSON.stringify(back.body));
const backValues = await waitValues('sw-data', item => item.ports && item.ports.in === 'ant1' && item.position === 1);
console.log('runtime values', JSON.stringify(backValues.values));
console.log('VERDICT A4', back.status === 202 && back.body.ack !== false
    && backValues.values.ports && backValues.values.ports.in === 'ant1' ? 'PASS' : 'FAIL');

section('A5 控制投影：controls.ports / switch_state');
const snap = await snapshot();
console.log('controls sw-data', JSON.stringify((snap.body.controls || {})['sw-data']));
console.log('switch view sw-data', JSON.stringify(snap.body.switches['sw-data']));
