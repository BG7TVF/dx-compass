'use strict';

/**
 * Phase 1 的接线测试：电台报文来源、本地 COM 寻址、原厂型号元数据与快照契约。
 *
 * 这一层不测协议本身（那在 custom-kernel / custom-transport 里），
 * 只确认「选了来源/本地口之后，寻址与匹配确实换了口径」。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const ownership = require('../lib/devices/ownership.js');
const control = require('../lib/devices/control.js');
const rotatorLink = require('../lib/devices/rotator-link.js');
const rotatorModels = require('../lib/devices/rotator-models.js');
const service = require('../lib/devices/service.js');
const storage = require('../lib/storage');

function makeContext(initial) {
    const store = Object.assign({}, initial || {});
    return {
        store,
        get(key) { return store[key]; },
        set(key, value) { store[key] = value; }
    };
}

function seat(overrides) {
    return Object.assign({
        seat: 'OP-A',
        band: '20m',
        online: true,
        last_seen: '2026-01-01T00:00:00.000Z',
        age_ms: 100,
        operator: 'Alice',
        radio_nr: 1,
        station_name: 'PC1',
        computer_name: 'PC1',
        radio_name: '7300',
        logger: 'n1mm'
    }, overrides || {});
}

test('radio logger sources are normalised to four families', () => {
    assert.equal(ownership.loggerFamily('N1MM Logger+'), 'n1mm');
    assert.equal(ownership.loggerFamily('DXLog.net v4'), 'dxlog');
    assert.equal(ownership.loggerFamily('TR4W'), 'tr4w');
    assert.equal(ownership.loggerFamily('Ham Radio Deluxe'), 'hrd');
    assert.equal(ownership.loggerFamily(''), '');
    // N1MM 格式是四家共同底线：兼容模式都自称 app=N1MM，只能按谱系放行。
    assert.equal(ownership.loggerMatches('hrd', 'n1mm'), true);
    assert.equal(ownership.loggerMatches('tr4w', 'n1mm'), true);
    assert.equal(ownership.loggerMatches('n1mm', 'tr4w'), false);
    assert.equal(ownership.loggerMatches('dxlog', 'dxlog'), true);
    // 没带来源字段的报文不拦，避免旧数据全变成未绑定。
    assert.equal(ownership.loggerMatches('n1mm', ''), true);
    assert.equal(ownership.loggerMatches('', 'tr4w'), true);
});

test('seat binding honours the selected logger source', () => {
    const radio = {
        id: 'r1', type: 'radio', access_method: 'tr4w',
        config: {computer: 'PC1', model: '7300'},
        access_json: {logger: 'tr4w', identity: {}}
    };
    assert.equal(ownership.seatForRadio(radio, [seat({logger: 'tr4w'})]), 'OP-A');
    // 谱系不符（DXLog 原生报文）不挂到 TR4W 电台。
    assert.equal(ownership.seatForRadio(radio, [seat({logger: 'dxlog'})]), '');
    // N1MM 兼容报文可以挂上。
    assert.equal(ownership.seatForRadio(radio, [seat({logger: 'n1mm'})]), 'OP-A');
    // 未选来源的旧数据保持原行为（不按来源过滤）。
    const legacy = {id: 'r2', type: 'radio', config: {computer: 'PC1', model: '7300'}};
    assert.equal(ownership.seatForRadio(legacy, [seat({logger: 'dxlog'})]), 'OP-A');
});

test('loggerSources reports which sources are alive and when', () => {
    const sources = ownership.loggerSources({
        'OP-A': {source: 'N1MM Logger+', ts: '2026-01-01T00:00:05.000Z'},
        'OP-B': {source: 'TR4W', ts: '2026-01-01T00:00:04.000Z'},
        'OP-C': {source: 'N1MM Logger+', ts: '2026-01-01T00:00:06.000Z'}
    });
    assert.deepEqual(sources.map(item => item.family), ['n1mm', 'tr4w']);
    const n1mm = sources.find(item => item.family === 'n1mm');
    assert.deepEqual(n1mm.seats, ['OP-A', 'OP-C']);
    assert.equal(n1mm.count, 2);
    assert.equal(n1mm.last_seen, '2026-01-01T00:00:06.000Z');
});

test('local COM is addressed before host/port for both custom and vendor devices', () => {
    const rotator = {
        id: 'r1', type: 'rotator', access_method: 'vendor',
        config: {brand: 'yaesu', model: 'g-800dxa', link_access: 'local', serial_port: 'COM5'},
        access_json: {}
    };
    const resolved = control.resolveFor(rotator, {devices: [rotator], links: []});
    assert.equal(resolved.mode, 'serial_local');
    assert.equal(resolved.path, 'COM5');
    assert.equal(resolved.serial.baud, 9600);

    const custom = {
        id: 's1', type: 'switch', access_method: 'custom',
        config: {},
        access_json: {protocol: 'serial-server', connection: {via: 'local', serial_port: 'COM7', baud: 19200}}
    };
    const customResolved = control.resolveFor(custom, {devices: [custom], links: []});
    assert.equal(customResolved.mode, 'serial_local');
    assert.equal(customResolved.serial.baud, 19200);

    // 没配本地口时仍旧走 host/port，行为不变。
    const network = {id: 'r2', type: 'rotator', config: {host: '10.0.0.9', port: 4533}, access_json: {}};
    assert.equal(control.resolveFor(network, {devices: [network], links: []}).mode, 'direct');
});

test('GS-232 rotator can run over the local serial adapter', async () => {
    const calls = [];
    rotatorLink.setSerialAdapter({
        async send(connection, request) {
            calls.push({connection, request});
            return {ok: true, raw: 'AZ=123.4 EL=45.0'};
        },
        close() {}
    });
    const device = {
        id: 'r1', type: 'rotator', access_method: 'vendor',
        config: {brand: 'yaesu', model: 'g-800dxa', link_access: 'local', serial_port: 'COM5'},
        access_json: {}
    };
    const link = rotatorLink.linkFor(device, {devices: [device], links: []});
    assert.ok(link, 'local COM 机型必须能建链路');
    await link.setPosition(120);
    assert.equal(calls[0].request.text, 'M120;');
    assert.equal(calls[0].connection.serial_port, 'COM5');
    const position = await link.getPosition();
    assert.equal(calls[1].request.text, 'C2;');
    // 方位归一化会带来浮点尾差，按容差比较。
    assert.ok(Math.abs(position.azimuth - 123.4) < 1e-6, String(position.azimuth));
    link.close();
    rotatorLink.setSerialAdapter(null);
});

test('rotator catalog exposes official, native-local and Hamlib proxy models', () => {
    const gs232b = rotatorModels.resolve('yaesu', 'gs-232b');
    assert.equal(gs232b.protocol, 'gs232');
    assert.equal(gs232b.hamlib_model, 603);
    assert.ok(gs232b.fields.some(field => field.key === 'link_access'));
    assert.ok(gs232b.fields.some(field => field.key === 'serial_port'));

    const g5500 = rotatorModels.resolve('yaesu', 'g-5500');
    // G-5500 的原生帧与 GS-232 不同：本平台只登记 rotctld 代理，不猜二进制帧。
    assert.equal(g5500.protocol, 'rotctld');
    // C1 实测更正：Hamlib 4.3.1 的 `rotctl -l` 里没有 G-5500 后端，
    // 原先登记的 hamlib_model=20001 属凭印象填写（`rotctl -m 20001` 报 Unknown rot num），
    // 现改为不登记编号 + support_level=unverified，避免产出跑不通的 rotctld 命令。
    assert.equal(g5500.hamlib_model, undefined);
    assert.equal(g5500.support_level, 'unverified');
    // GS-232B 的编号 603 有出处，但后端模块名实测是 gs232a（603 由该模块注册）。
    assert.equal(gs232b.hamlib_backend, 'gs232a');
});

test('snapshot exposes the access contract and custom runtime', () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const globalCtx = makeContext({
        deviceRuntime: {
            s1: {
                custom: {online: true, stale: false, values: {swr: 1.3}, last_action: 'read',
                    last_action_ms: now.getTime()}
            }
        }
    });
    const rows = [{
        kind: 'device', id: 's1', type: 'swr', name: 'SWR', parent_id: null, bands: '',
        install_offset_deg: 0, travel_timeout_sec: 0, notes: '',
        access_method: 'custom',
        access_json: JSON.stringify({protocol: 'mqtt', connection: {host: 'h'},
            fields: [{id: 'swr', data_type: 'f32'}], presence: {mode: 'lwt'}}),
        config_json: '{}',
        created_ts: '2026-01-01T00:00:00.000Z', updated_ts: '2026-01-01T00:00:00.000Z'
    }];
    const snapshot = service.snapshot(globalCtx, rows, now);
    assert.deepEqual(snapshot.access.logger_sources.methods, ['n1mm', 'hrd', 'dxlog', 'tr4w']);
    assert.ok(Array.isArray(snapshot.access.presets));
    assert.ok(snapshot.access.protocol_defaults['modbus-tcp']);
    assert.equal(snapshot.access.vendor.amp_proxy.port, 4531);
    assert.equal(snapshot.devices[0].access_method, 'custom');
    assert.equal(snapshot.customs.s1.values.swr, 1.3);
    assert.equal(snapshot.customs.s1.online, true);
    // 旧库没有 access 列时设备仍然读得出来，只是没有 custom 运行态。
    const legacy = storage.devices.toDevice({id: 'a1', type: 'amp', name: 'Amp', config_json: '{}'});
    assert.equal(legacy.access_method, '');
});
