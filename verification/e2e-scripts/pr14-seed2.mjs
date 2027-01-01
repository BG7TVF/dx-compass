// PR #14（3a45a3e）夹具：三条链路
//  S1: radio-1 -> sw-ack（静默，ack 1500）-> ant-20 / ant-10
//  S1: radio-5 -> sw-slow（静默，预设默认 ack 15000）-> ant-60        // ISSUE-5
//  S2: radio-2 -> sw-data（data.ack_msg_id 回执）-> ant-15           // ack_msg_id
//  S3: radio-3 -> sw-root（根上 ack_msg_id 回执）-> ant-30           // ack_msg_id
import {login, saveDevice, saveLink, snapshot, section} from './api.mjs';

await login();

function switchAccess(prefix, extra) {
    return Object.assign({
        protocol: 'mqtt', preset: 'dx-json-switch',
        connection: {host: '127.0.0.1', port: 18830, topic_prefix: prefix}
    }, extra || {});
}

async function chain(seat, radioId, swId, swAccess, antennas) {
    section('seed ' + radioId + ' -> ' + swId);
    console.log('radio', (await saveDevice({
        id: radioId, name: 'Radio ' + seat, type: 'radio', bands: '',
        access_method: 'n1mm', config: {seat: String(seat)}, access: {}
    })).status);
    const saved = await saveDevice({
        id: swId, name: swId, type: 'switch', bands: '',
        access_method: 'custom', config: {out_count: '5'}, access: swAccess
    });
    console.log('switch', saved.status, JSON.stringify(saved.body.device && saved.body.device.access && saved.body.device.access.ack));
    console.log('link in', (await saveLink({a_device: radioId, a_port: 'out', b_device: swId, b_port: 'in'})).status);
    for (const antenna of antennas) {
        console.log('ant', antenna.id, (await saveDevice({
            id: antenna.id, name: antenna.name, type: 'antenna', bands: antenna.bands
        })).status);
        console.log('link ant', (await saveLink({
            a_device: swId, a_port: antenna.port, b_device: antenna.id, b_port: 'in'
        })).status);
    }
}

await chain(1, 'radio-1', 'sw-ack', switchAccess('e2e/swack', {
    ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 1500}
}), [
    {id: 'ant-20', name: '20m Yagi', bands: '20m', port: 'ant1'},
    {id: 'ant-10', name: '40m Dipole', bands: '40m', port: 'ant2'}
]);

await chain(1, 'radio-5', 'sw-slow', switchAccess('e2e/silent'), [
    {id: 'ant-60', name: '60m Dipole', bands: '60m', port: 'ant1'}
]);

await chain(2, 'radio-2', 'sw-data', switchAccess('e2e/ackdata', {
    ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 3000}
}), [
    {id: 'ant-15', name: '15m Yagi', bands: '15m', port: 'ant1'}
]);

await chain(3, 'radio-3', 'sw-root', switchAccess('e2e/ackroot', {
    ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 3000}
}), [
    {id: 'ant-30', name: '30m Vertical', bands: '30m', port: 'ant1'}
]);

section('夹具快照');
const snap = await snapshot();
for (const id of ['sw-ack', 'sw-slow', 'sw-data', 'sw-root']) {
    const view = snap.body.switches[id];
    console.log(id, JSON.stringify(view && {
        state: view.state, online: view.online, configured: view.configured,
        protocol: view.protocol, commanded: view.commanded
    }));
}
