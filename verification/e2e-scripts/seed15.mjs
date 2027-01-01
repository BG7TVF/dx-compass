// PR15 夹具：一台绑定席位 1 的电台 + 一台继电器矩阵 + 20m/6m/40m 三副天线。
import {login, api, saveDevice, saveLink, snapshot, section} from '/workspace/dx-compass-a4emwlpd/verification/e2e-scripts/api.mjs';

await login();

section('清理旧夹具');
for (const id of ['radio-1', 'matrix-1', 'ant-20', 'ant-6', 'ant-40x']) {
    await api('/api/devices', {method: 'POST', body: {action: 'delete', id}});
}

section('电台：席位 1，计算机 PC-A，型号 IC-7610');
const radio = await saveDevice({
    id: 'radio-1', name: 'Radio 1', type: 'radio', bands: '',
    access_method: 'n1mm', config: {seat: '1', computer: 'PC-A', model: 'IC-7610'}, access: {}
});
console.log('radio', radio.status, JSON.stringify(radio.body.error || ''));

section('矩阵：继电器端点 18841');
const matrix = await saveDevice({
    id: 'matrix-1', name: 'Matrix 1', type: 'matrix', bands: '',
    config: {
        in_count: '1', out_count: '3', pulse_ms: '100',
        relay_url: 'http://127.0.0.1:18841/out',
        channels: {'in1:out1': 1, 'in1:out2': 2, 'in1:out3': 3}
    },
    access: {}
});
console.log('matrix', matrix.status, JSON.stringify(matrix.body.error || ''));

section('连线');
console.log('radio-1:out -> matrix-1:in1',
    (await saveLink({a_device: 'radio-1', a_port: 'out', b_device: 'matrix-1', b_port: 'in1'})).status);

const antennas = [
    ['ant-20', '20m Yagi', '20m', 'out1'],
    ['ant-6', '6m Yagi', '6m', 'out2'],
    ['ant-40x', '40m Dipole', '40m', 'out3']
];
for (const [id, name, bands, port] of antennas) {
    const saved = await saveDevice({id, name, type: 'antenna', bands});
    const link = await saveLink({a_device: 'matrix-1', a_port: port, b_device: id, b_port: 'in'});
    console.log(id, saved.status, 'link', link.status);
}

section('快照');
const snap = await snapshot();
console.log('seat_plan', JSON.stringify(snap.body.seat_plan, null, 0));
console.log('by_seat', JSON.stringify(Object.keys(snap.body.ownership && snap.body.ownership.by_seat || {})));
console.log('band_link', JSON.stringify(snap.body.band_link));
