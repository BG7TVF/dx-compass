// PR #14 新增问题复验：预设默认 ack 15s 与浏览器默认请求超时 15s 撞车。
// 服务端在 ~15.0s 才返回 202，浏览器 transport.mjs 默认 timeoutMs=15000 先 abort，
// 操作员看到常驻红色「指令发送失败」，但设备其实已经切过去了。
import {login, command, snapshot, section} from './api.mjs';

await login();

section('I5-a 设备（预设默认 ack 15000）状态');
let snap = await snapshot();
let view = snap.body.switches['switch-1'];
const device = snap.body.devices.find(item => item.id === 'switch-1');
console.log('switch-1 ack', JSON.stringify(device.access.ack));
console.log('switch-1 view', JSON.stringify({state: view.state, commanded: view.commanded, online: view.online}));

section('I5-b 直接调接口：服务端 202 的实际耗时（浏览器默认超时是 15000ms）');
const started = Date.now();
const routed = await command('ant-40', {command: 'route', device_id: 'ant-40'}, 'S1');
const elapsed = Date.now() - started;
console.log('route http', routed.status, 'elapsed_ms', elapsed, JSON.stringify(routed.body));
console.log('VERDICT 服务端仍在 ack 超时后才应答', routed.status === 202 && elapsed >= 15000
    ? 'PASS（' + elapsed + 'ms ≥ 15000ms）' : 'UNEXPECTED（' + elapsed + 'ms）');

section('I5-c 浏览器中止后，服务端是否已提交切换');
snap = await snapshot();
view = snap.body.switches['switch-1'];
console.log('switch-1 view', JSON.stringify({state: view.state, commanded: view.commanded, online: view.online}));
console.log('VERDICT 切换已提交', view.commanded && view.commanded.in === 'ant1' ? 'PASS（commanded.in=ant1）' : 'FAIL');
