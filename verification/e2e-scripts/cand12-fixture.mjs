// 0c16cb7 复验夹具：一条 20m 席位链路（radio-g 席位 7 → sw-g → 三副天线），
// 外加可批量增删的死设备（指向 18846 静默代理）。
import {login, api, saveDevice, saveLink, section} from './api.mjs';

export const DEAD_PORT = 18846;

export async function ensureLogin() {
    await login();
}

export async function cleanup(ids) {
    for (const id of ids) {
        await api('/api/devices', {method: 'POST', body: {action: 'delete', id}}).catch(() => null);
    }
}

export async function buildSwitchFixture() {
    await cleanup(['radio-g', 'sw-g', 'ant-g1', 'ant-g2', 'ant-g3']);
    const out = {};
    out.radio = await saveDevice({
        id: 'radio-g', name: 'Radio G', type: 'radio', bands: '', access_method: 'n1mm',
        config: {seat: '7', computer: 'PC-G', model: 'IC-7610'}, access: {}
    });
    out.switch = await saveDevice({
        id: 'sw-g', name: 'G 切换器', type: 'switch', bands: '', access_method: 'custom',
        config: {out_count: '4'}, access: {
            protocol: 'mqtt',
            connection: {host: '127.0.0.1', port: 18845, topic_prefix: 'e2e/pv/sw-g',
                poll_interval_ms: 500, timeout_ms: 900},
            presence: {mode: 'lwt', stale_ms: 15000},
            fields: [
                {id: 'state', label: '状态', data_type: 'string',
                    read: {state_topic: 'heartbeat', json_path: 'data.state'}},
                {id: 'ports', label: '端口', data_type: 'json',
                    read: {state_topic: 'heartbeat', json_path: 'data.ports'}},
                {id: 'selected_out', label: '出口', data_type: 'u8', writable: true}
            ],
            commands: [{
                id: 'select', label: '选择', mode: 'set',
                bindings: [{field: 'selected_out', arg: 'outlet', transform: {clamp: [1, 4]}}],
                payload_template: '{"action":"select","ports":{"in":"ant{value}"}}',
                topic: 'command'
            }],
            ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 4000}
        }
    });
    out.ant1 = await saveDevice({id: 'ant-g1', name: 'G 20m A', type: 'antenna', bands: '20m'});
    out.ant2 = await saveDevice({id: 'ant-g2', name: 'G 20m B', type: 'antenna', bands: '20m'});
    out.ant3 = await saveDevice({id: 'ant-g3', name: 'G 6m', type: 'antenna', bands: '6m'});
    out.links = [
        await saveLink({a_device: 'radio-g', a_port: 'out', b_device: 'sw-g', b_port: 'in'}),
        await saveLink({a_device: 'sw-g', a_port: 'ant1', b_device: 'ant-g1', b_port: 'in'}),
        await saveLink({a_device: 'sw-g', a_port: 'ant2', b_device: 'ant-g2', b_port: 'in'}),
        await saveLink({a_device: 'sw-g', a_port: 'ant3', b_device: 'ant-g3', b_port: 'in'})
    ];
    return out;
}

/** 死设备：连得上静默代理，但永远读不到帧 → 每次轮询走满自己的预算。 */
export async function addDeadDevices(count) {
    const ids = [];
    for (let index = 1; index <= count; index += 1) {
        const id = 'dead-g' + index;
        ids.push(id);
        await saveDevice({
            id, name: '死设备 ' + index, type: 'switch', bands: '', access_method: 'custom',
            config: {out_count: '4'}, access: {
                protocol: 'mqtt',
                connection: {host: '127.0.0.1', port: DEAD_PORT, topic_prefix: 'e2e/dead/' + id,
                    poll_interval_ms: 1000, timeout_ms: 900},
                presence: {mode: 'lwt', stale_ms: 15000},
                fields: [
                    {id: 'ports', label: '端口', data_type: 'json',
                        read: {state_topic: 'heartbeat', json_path: 'data.ports'}}
                ]
            }
        });
    }
    return ids;
}

if (process.argv[1] && process.argv[1].endsWith('cand12-fixture.mjs')) {
    section('夹具');
    await login();
    const built = await buildSwitchFixture();
    console.log('radio', built.radio.status, 'switch', built.switch.status,
        'ants', built.ant1.status, built.ant2.status, built.ant3.status);
    console.log('links', built.links.map(item => item.status).join(','));
    const snap = await api('/api/devices');
    console.log('keys', Object.keys(snap.body).join(','));
    console.log('switch view', JSON.stringify(snap.body.switches && snap.body.switches['sw-g']));
    console.log('ownership keys', JSON.stringify(Object.keys(snap.body.ownership || {})));
}
