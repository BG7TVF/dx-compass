'use strict';

/**
 * 接入方式（access_method / access_json）与本地串口探测的单元测试。
 *
 * 覆盖 Phase 0 的三条硬约束（方案 §10）：
 *   1. 不新增协议专属列，只有 access_method / access_json 两列；
 *   2. 未确认自定义方式的设备继续走旧路径 —— 回填结果与旧行为逐台一致；
 *   3. serialport 缺失时只是不显示「本地 COM」，平台不报错。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const access = require('../lib/devices/access.js');
const model = require('../lib/devices/model.js');
const service = require('../lib/devices/service.js');
const localSerial = require('../lib/devices/custom/local.js');
const storage = require('../lib/storage');

function makeContext(initial) {
    const store = Object.assign({}, initial || {});
    return {
        store,
        get(key) { return store[key]; },
        set(key, value) { store[key] = value; }
    };
}

function deviceRow(overrides) {
    return storage.devices.toDevice(Object.assign({
        kind: 'device',
        id: 'dev-1',
        name: 'Device 1',
        type: 'antenna',
        parent_id: null,
        bands: '',
        install_offset_deg: 0,
        travel_timeout_sec: 0,
        notes: '',
        created_ts: '2026-01-01T00:00:00.000Z',
        updated_ts: '2026-01-01T00:00:00.000Z'
    }, overrides || {}));
}

function ampRow(id, config) {
    return deviceRow({id, type: 'amp', name: 'Amp ' + id, config_json: JSON.stringify(config || {})});
}

/* ------------------------------------------------------------------ 取值域 */

test('access domains split radio, passive, control and no-choice types', () => {
    assert.equal(access.domainOf('radio'), 'radio');
    assert.equal(access.domainOf('antenna'), 'passive');
    assert.equal(access.domainOf('combiner'), 'passive');
    assert.equal(access.domainOf('bpf'), 'passive');
    /*
     * 取值域按 docs/device-field-matrix.md §3 表（修缺陷 U2）：
     * - 无源件（antenna/combiner/bpf）不产出接入方式选择器 → 空数组；
     * - swr / tower 没有原厂型号表，`vendor` 是死选项，只剩 none|custom；
     * - 只有 amp / rotator / switch / matrix 有型号表，才是完整三选。
     */
    for (const type of ['antenna', 'combiner', 'bpf']) {
        assert.deepEqual(access.supportedMethods(type), [], type);
    }
    for (const type of ['swr', 'tower']) {
        assert.deepEqual(access.supportedMethods(type), ['none', 'custom'], type);
    }
    for (const type of ['amp', 'rotator', 'switch', 'matrix']) {
        assert.deepEqual(access.supportedMethods(type), ['none', 'vendor', 'custom'], type);
    }
    // supportedMethods 已改为委托这张新表，两个名字同源。
    assert.deepEqual(access.methodOptions('swr'), access.supportedMethods('swr'));
    assert.deepEqual(access.VENDOR_CATALOG_TYPES, ['amp', 'rotator', 'switch', 'matrix']);
    assert.deepEqual(access.ACCESS_MODE_TYPES, ['swr', 'amp', 'rotator', 'tower', 'switch', 'matrix']);
    // 摄像头与串口服务器不参与本次改动：不显示选择器，服务端也不写值。
    for (const type of ['camera', 'serial', 'divider', 'other']) {
        assert.deepEqual(access.supportedMethods(type), [], type);
        assert.equal(access.defaultMethod(type), '', type);
    }
    assert.deepEqual(access.supportedMethods('radio'), access.RADIO_METHODS);
    assert.equal(access.defaultMethod('radio'), 'n1mm');
    assert.equal(access.defaultMethod('antenna'), 'none');
    assert.equal(access.defaultMethod('amp'), 'vendor');
    assert.equal(access.defaultMethod('swr'), 'custom');
});

test('only a control device switched to none is forced to manual', () => {
    assert.equal(access.forcesManual('none', 'switch'), true);
    assert.equal(access.forcesManual('none', 'amp'), true);
    assert.equal(access.forcesManual('vendor', 'switch'), false);
    assert.equal(access.forcesManual('custom', 'swr'), false);
    // 无源设备本来就没有接入通道，不能被判定成「用户选了手动」。
    assert.equal(access.forcesManual('none', 'antenna'), false);
    assert.equal(access.forcesManual('', 'antenna'), false);
    assert.equal(access.forcesManual('none', 'radio'), false);
});

/* ---------------------------------------------------- 手动 == 不接入（矩阵 §3 A4/A5） */

test('isManual 是下游唯一判定入口：接入方式优先，access_mode 只作存量兜底', () => {
    // 有接入方式：manual ⟺ none，库里残留的 access_mode 不得翻转它。
    assert.equal(access.isManual({type: 'switch', access_method: 'none', access_mode: 'auto'}), true);
    assert.equal(access.isManual({type: 'amp', access_method: 'vendor', access_mode: 'manual'}), false);
    assert.equal(access.isManual({type: 'swr', access_method: 'custom', access_mode: 'manual'}), false);
    assert.equal(access.isManual({type: 'tower', access_method: 'vendor', access_mode: 'manual'}), false);
    // 接入方式还没回填（''）的存量行：退回读旧的 access_mode，升级前后行为一致。
    assert.equal(access.isManual({type: 'tower', access_method: '', access_mode: 'manual'}), true);
    assert.equal(access.isManual({type: 'tower', access_method: '', access_mode: 'auto'}), false);
    assert.equal(access.isManual({type: 'tower'}), false);
    // 非 control 域没有接入通道：库里写着 manual 也不算手动，与 publicDevice 的投影同口径。
    for (const type of ['radio', 'antenna', 'bpf', 'combiner', 'camera', 'serial', 'divider']) {
        assert.equal(access.isManual({type, access_method: '', access_mode: 'manual'}), false, type);
    }
    for (const type of ['radio', 'camera']) {
        assert.equal(access.isManual({type, access_method: 'none', access_mode: 'manual'}), false, type);
    }
    assert.equal(access.isManual(null), false);
    assert.equal(access.isManual(undefined), false);
});

test('存量手动行读出即「不接入」：不按 config 痕迹推成原厂/自定义，config_json 不动', () => {
    const config = {brand: 'yaesu', model: 'g-2800dxa', host: '10.0.0.9', port: 4001, protocol: 'rotctld'};
    for (const stored of ['', 'vendor', 'custom', 'none']) {
        const row = storage.devices.toDevice({
            kind: 'device', id: 'rot-m', type: 'rotator', name: '手动塔',
            access_mode: 'manual', access_method: stored, config_json: JSON.stringify(config)
        });
        // 读取投影：接入模式仍是 manual，接入方式统一收成 none（'' 由回填/读取兜底补齐）。
        assert.equal(row.access_mode, 'manual', stored);
        if (stored) assert.equal(row.access_method, 'none', stored);
        const inferred = access.inferLegacy(row);
        assert.equal(inferred.access_method, 'none', `inferLegacy 把 ${stored} 的手动行接回去了`);
        assert.deepEqual(inferred.access_json, {});
        // 迁移只改这两列的口径，配置原样保留，切回 vendor 时参数还在。
        assert.deepEqual(row.config, config, stored);
        assert.equal(access.isManual(Object.assign({}, row, {access_method: inferred.access_method})), true);
    }
    // 对照：同一行改成 auto，回填仍按协议痕迹推 vendor（旧行为不变）。
    const auto = storage.devices.toDevice({
        kind: 'device', id: 'rot-a', type: 'rotator', name: '自动塔',
        access_mode: 'auto', access_method: '', config_json: JSON.stringify(config)
    });
    assert.equal(access.inferLegacy(auto).access_method, 'vendor');
    assert.equal(access.isManual(auto), false);
});

test('保存时 access_mode 不可由请求体指定，存量手动行落库即规范化为不接入', () => {
    const amp = (overrides) => Object.assign({
        id: 'amp-1', type: 'amp', name: 'PA', access_mode: 'auto', access_method: 'vendor',
        config: {brand: 'elecraft', model: 'kpa500'}
    }, overrides || {});

    // 请求体自相矛盾（vendor + manual）：以接入方式为准，派生出 auto。
    const conflict = model.normalizeDevice({id: 'amp-1', name: 'PA', access_method: 'vendor', access_mode: 'manual'},
        {devices: [amp({access_mode: 'manual'})]});
    assert.equal(conflict.ok, true);
    assert.equal(conflict.device.access_method, 'vendor');
    assert.equal(conflict.device.access_mode, 'auto');

    // 未提交接入方式的存量手动行（接入方式还没回填）：保存即写 none，不会被推回 vendor。
    const legacy = model.normalizeDevice({id: 'amp-1', name: 'PA'},
        {devices: [amp({access_mode: 'manual', access_method: ''})]});
    assert.equal(legacy.ok, true);
    assert.equal(legacy.device.access_method, 'none');
    assert.equal(legacy.device.access_mode, 'manual');
    assert.equal(legacy.device.config.brand, 'elecraft', '规范化不该丢掉原厂参数');

    // 非 control 域不因 manual 变成 none，也不产出 manual。
    const radio = model.normalizeDevice({id: 'rad-1', name: 'TR', type: 'radio'},
        {devices: [{id: 'rad-1', type: 'radio', name: 'TR', access_mode: 'manual', access_method: 'n1mm', config: {}}]});
    assert.equal(radio.ok, true);
    assert.equal(radio.device.access_method, 'n1mm');
    assert.equal(radio.device.access_mode, 'auto');
});

/* ------------------------------------------------------------ 旧配置推断 */

test('inferLegacy reproduces the pre-migration behaviour for every type', () => {
    const radio = deviceRow({id: 'r1', type: 'radio', config_json: JSON.stringify({
        computer: 'PC1', model: '7300', radio_nr: 2, seat: 'seat1'
    })});
    const inferred = access.inferLegacy(radio);
    assert.equal(inferred.access_method, 'n1mm');
    assert.deepEqual(inferred.access_json.identity, {
        computer: 'PC1', radio_name: '7300', station_name: '', callsign: '', radio_nr: 2, seat: 'seat1'
    });
    // 显式身份优先于电台配置，呼号统一大写。
    assert.deepEqual(access.radioIdentity('hrd', {callsign: 'bg7tv', station_name: 'ST1', radio_nr: 99}, {}), {
        logger: 'hrd',
        identity: {computer: '', radio_name: '', station_name: 'ST1', callsign: 'BG7TV', radio_nr: 0, seat: ''}
    });

    // 无源设备固定 none，且不带任何协议定义。
    for (const type of ['antenna', 'combiner', 'bpf']) {
        assert.equal(access.inferLegacy(deviceRow({id: 'p', type})).access_method, 'none', type);
    }
    // 摄像头 / 串口服务器留空，由各自既有分支处理。
    assert.equal(access.inferLegacy(deviceRow({id: 'c', type: 'camera'})).access_method, '');
    assert.equal(access.inferLegacy(deviceRow({id: 's', type: 'serial'})).access_method, '');

    // 功放：型号命中描述表才算原厂，未知型号/`other` 仍是通用 MQTT 兼容路径（custom）。
    assert.equal(access.inferLegacy(ampRow('a1', {brand: 'elecraft', model: 'kpa500'})).access_method, 'vendor');
    assert.equal(access.inferLegacy(ampRow('a2', {brand: 'elecraft', model: 'other'})).access_method, 'custom');
    assert.equal(access.inferLegacy(ampRow('a3', {})).access_method, 'custom');
    assert.equal(access.inferLegacy(ampRow('a4', {brand: 'generic', model: 'x'})).access_method, 'custom');

    assert.equal(access.inferLegacy(deviceRow({id: 'r', type: 'rotator', config_json: '{}'})).access_method, 'vendor');
    assert.equal(access.inferLegacy(deviceRow({id: 'w', type: 'swr', config_json: '{}'})).access_method, 'custom');
    assert.equal(access.inferLegacy(deviceRow({id: 't', type: 'tower', config_json: '{}'})).access_method, 'custom');

    // 切换器/矩阵：型号命中目录且不是通用继电器板才算原厂（型号按类型收敛，串型不算）。
    const known = storage.devices.toDevice(deviceRow({id: 'sw', type: 'switch', config_json: '{}'}));
    const switchModels = require('../lib/devices/switch-models.js');
    const catalog = switchModels.catalog();
    function findModel(kind, wantGeneric) {
        for (const brand of catalog.brands || []) {
            for (const item of brand.models || []) {
                const definition = switchModels.resolve(kind, brand.id, item.id);
                if (definition && (definition.id === 'relay-board') === wantGeneric) return [brand.id, definition.id];
            }
        }
        return null;
    }
    const swVendor = findModel('switch', false);
    const mxVendor = findModel('matrix', false);
    assert.ok(swVendor && mxVendor, 'catalog must offer vendor models for switch and matrix');
    assert.equal(access.inferLegacy(deviceRow({id: 'sw1', type: 'switch',
        config_json: JSON.stringify({brand: swVendor[0], model: swVendor[1]})})).access_method, 'vendor');
    assert.equal(access.inferLegacy(deviceRow({id: 'mx1', type: 'matrix',
        config_json: JSON.stringify({brand: mxVendor[0], model: mxVendor[1]})})).access_method, 'vendor');
    // 型号属于另一个类型 → resolve 落空 → 仍按自定义走旧的继电器/switch-link 路径。
    assert.equal(access.inferLegacy(deviceRow({id: 'sw2', type: 'matrix',
        config_json: JSON.stringify({brand: swVendor[0], model: swVendor[1]})})).access_method, 'custom');
    const relay = findModel('switch', true);
    if (relay) {
        assert.equal(access.inferLegacy(deviceRow({id: 'sw4', type: 'switch',
            config_json: JSON.stringify({brand: relay[0], model: relay[1]})})).access_method, 'custom');
    }
    assert.equal(access.inferLegacy(deviceRow({id: 'sw3', type: 'switch', config_json: '{}'})).access_method, 'custom');
    assert.equal(access.inferLegacy(deviceRow({id: 'mx', type: 'matrix', config_json: '{}'})).access_method, 'custom');
    assert.equal(known.access_method, '', 'toDevice must not invent a value before the column is filled');
});

test('backfillPlan writes only rows without an access method and never touches updated_ts', () => {
    const rows = [
        ampRow('a1', {brand: 'elecraft', model: 'kpa500'}),
        deviceRow({id: 'ant', type: 'antenna'}),
        deviceRow({id: 'done', type: 'amp', access_method: 'none', access_json: '{}'}),
        {id: '', type: 'amp', config_json: '{}'}
    ];
    const plan = access.backfillPlan(rows);
    assert.equal(plan.written, 2, 'the already-filled row is skipped, the id-less one fails');
    assert.equal(plan.skipped, 1);
    assert.equal(plan.failed, 1);
    assert.deepEqual(plan.items.map(item => item.access_method), ['vendor', 'none']);
    // 没有 id 的行只能计数，报不出是谁。
    assert.deepEqual(plan.failedIds, []);
    assert.equal(access.backfillPlan(null).items.length, 0);

    const statements = storage.devices.accessBackfillUpdates(plan.items);
    assert.equal(statements.length, 2);
    for (const sql of statements) {
        assert.match(sql, /SET access_method = /);
        assert.match(sql, /AND access_method = ''/);
        assert.doesNotMatch(sql, /updated_ts/);
    }
    assert.deepEqual(storage.devices.accessBackfillUpdates(null), []);
});

test('backfillPlan converges so every boot does not rewrite the same empty rows', () => {
    const rows = [
        deviceRow({id: 'cam', type: 'camera', name: 'Cam'}),
        deviceRow({id: 'ser', type: 'serial', name: 'Serial'}),
        ampRow('a1', {brand: 'elecraft', model: 'kpa500'})
    ];
    const first = access.backfillPlan(rows);
    // camera/serial 推不出接入方式，写空串等于没写，只能算 skipped。
    assert.equal(first.written, 1);
    assert.equal(first.skipped, 2);

    const filled = rows.map(row => {
        const hit = first.items.find(item => item.id === row.id);
        return hit ? Object.assign({}, row, {access_method: hit.access_method}) : row;
    });
    const second = access.backfillPlan(filled);
    assert.equal(second.written, 0, 'the second boot must be silent');
    assert.equal(second.skipped, 3);
    assert.deepEqual(storage.devices.accessBackfillUpdates(second.items), []);
});

/* --------------------------------------------------------------- 校验分支 */

function submit(input, context) {
    return access.normalizeAccess(input, Object.assign({devices: [], existing: null, serialAvailable: false}, context || {}));
}

test('none clears the protocol definition, vendor keeps only the resolved model', () => {
    const cleared = submit({id: 'x', type: 'switch', access_method: 'none',
        access: {protocol: 'modbus-tcp', fields: [], commands: []}, config: {}});
    assert.equal(cleared.ok, true);
    assert.equal(cleared.access_method, 'none');
    assert.deepEqual(cleared.access_json, {});

    const vendor = submit({id: 'x', type: 'switch', access_method: 'vendor',
        access: {model: 'yaesu-8800', protocol_override: 'vendor-ethernet', commands: ['a'], notes: 'x'}, config: {}});
    assert.deepEqual(vendor.access_json, {model: 'yaesu-8800', protocol_override: 'vendor-ethernet'});
    assert.deepEqual(submit({id: 'x', type: 'switch', access_method: 'vendor', config: {}}).access_json, {});

    const radio = submit({id: 'x', type: 'radio', access_method: 'tr4w', config: {}});
    assert.equal(radio.access_method, 'tr4w');
    assert.equal(radio.access_json.logger, 'tr4w', 'logger 恒等于接入方式取值');
    assert.deepEqual(Object.keys(radio.access_json.identity).sort(),
        ['callsign', 'computer', 'radio_name', 'radio_nr', 'seat', 'station_name']);
    assert.equal(submit({id: 'x', type: 'radio', access_method: 'vendor', config: {}}).error, 'invalid-access-method');

    // 协议定义读不回来时报错，而不是悄悄清空已保存的定义。
    assert.equal(submit({id: 'x', type: 'swr', access_method: 'custom', access: 'not-an-object'},
        {existing: {id: 'x', type: 'swr', access_method: 'custom', access_json: '{oops'}}).error, 'invalid-access-json');
});

test('custom without a protocol stays on the legacy path', () => {
    const legacy = submit({id: 'x', type: 'swr', access_method: 'custom',
        access: {commands: [{id: 'read', bindings: []}]}, config: {}});
    assert.equal(legacy.ok, true);
    assert.deepEqual(legacy.access_json, {}, 'an empty protocol means amp-link / relay / switch-link as before');
});

test('custom protocol definitions are validated field by field', () => {
    const ok = submit({id: 'x', type: 'swr', access_method: 'custom', config: {}, access: {
        protocol: 'modbus-tcp',
        connection: {host: '10.0.0.5', port: 502, unit_id: 3, timeout_ms: 900, retries: 2},
        fields: [
            {id: 'swr', data_type: 'u16', scale: 10, read: {fc: 3, addr: 40001, count: 1}},
            {id: 'pa_on', data_type: 'bool', writable: true, write: {fc: 5, addr: 10}}
        ],
        commands: [{id: 'read', bindings: [{field: 'pa_on', value: 1}]}]
    }});
    assert.equal(ok.ok, true, ok.error);
    assert.equal(ok.access_json.connection.port, 502);
    assert.equal(ok.access_json.connection.timeout_ms, 900);
    // 默认值在 schema 里补齐一次，前端/适配器读同一份结果。
    assert.equal(ok.access_json.connection.byte_order, 'ABCD');
    assert.equal(ok.access_json.presence.mode, 'poll');
    assert.deepEqual(ok.access_json.commands[0].bindings, [{field: 'pa_on', value: 1}]);

    assert.equal(submit({id: 'x', type: 'swr', access_method: 'custom', config: {},
        access: {protocol: 'ble'}}).error, 'invalid-access-protocol');
    // 逐协议必填项在 schema 里深校验：host / base_url 缺失就是存不下来。
    assert.equal(submit({id: 'x', type: 'swr', access_method: 'custom', config: {},
        access: {protocol: 'modbus-tcp', connection: {}}}).error, 'access-missing-host');
    assert.equal(submit({id: 'x', type: 'swr', access_method: 'custom', config: {},
        access: {protocol: 'http', connection: {}}}).error, 'access-missing-host');
    assert.equal(submit({id: 'x', type: 'swr', access_method: 'custom', config: {},
        access: {protocol: 'serial-server', connection: {host: 'h', port: 26}}}).ok, true);
    assert.equal(submit({id: 'x', type: 'swr', access_method: 'custom', config: {},
        access: {protocol: 'modbus-tcp', connection: {host: 'h'}, fields: [{id: 'Bad', type: 'number'}]}})
        .error, 'invalid-access-field');
    assert.equal(submit({id: 'x', type: 'swr', access_method: 'custom', config: {},
        access: {protocol: 'modbus-tcp', connection: {host: 'h'}, fields: [{id: 'a'}, {id: 'a'}]}})
        .error, 'invalid-access-field');
    assert.equal(submit({id: 'x', type: 'swr', access_method: 'custom', config: {},
        access: {protocol: 'modbus-tcp', connection: {host: 'h'}, commands: 'nope'}})
        .error, 'invalid-access-command');
    // 官方 A 档保留 `<type>/device/<id>/<action>`（§4B 裁定 2），自定义不得占用这段命名空间。
    assert.equal(submit({id: 'x', type: 'swr', access_method: 'custom', config: {},
        access: {protocol: 'mqtt', connection: {broker: 'mqtt://h', topic_prefix: 'switch/device/1'}}})
        .error, 'access-topic-prefix-reserved');
    // 绑定只能引用已声明的字段。
    assert.equal(submit({id: 'x', type: 'swr', access_method: 'custom', config: {},
        access: {protocol: 'udp', connection: {host: 'h'}, fields: [{id: 'f', data_type: 'bits'}],
            commands: [{id: 'a', bindings: [{field: 'nope'}]}]}}).error, 'access-field-unbound');
    assert.equal(submit({id: 'x', type: 'swr', access_method: 'custom', config: {},
        access: {protocol: 'udp', connection: {host: 'h'}, commands: [{id: 'a'}, {id: 'a'}]}})
        .error, 'invalid-access-command');
    assert.equal(submit({id: 'x', type: 'swr', access_method: 'custom', config: {},
        access: {protocol: 'udp', connection: {host: 'h'},
            commands: [{id: 'a', bindings: [{field: 'f'}, {field: 'f'}, {field: 'f'}, {field: 'f'},
                {field: 'f'}, {field: 'f'}, {field: 'f'}, {field: 'f'}, {field: 'f'}]}],
            fields: [{id: 'f', data_type: 'bits', writable: true}]}}).error, 'invalid-access-command');
    assert.equal(submit({id: 'x', type: 'swr', access_method: 'custom', config: {},
        access: {protocol: 'http', connection: {url: 'http://10.0.0.9:1880/api/status'}}})
        .error, 'access-url-self-reference');
    assert.equal(submit({id: 'x', type: 'swr', access_method: 'custom', config: {},
        access: {protocol: 'udp', connection: {host: 'h'}, commands: [{id: 'go', route: {type: 'matrix'}}]}})
        .error, 'access-route-type-reserved');
    assert.equal(submit({id: 'x', type: 'swr', access_method: 'custom', config: {},
        access: 'not-an-object'}).error, 'invalid-access-json');
    // 指向只读字段的命令在保存期就拒绝，不留到下发时才 409。
    assert.equal(submit({id: 'x', type: 'swr', access_method: 'custom', config: {},
        access: {protocol: 'udp', connection: {host: 'h'}, fields: [{id: 'f', data_type: 'bits'}],
            commands: [{id: 'a', bindings: [{field: 'f', value: 1}]}]}}).error, 'access-field-not-writable');
    // 未知占位符与非法脚本在保存期就拦下（决议 11：绝不留到运行期求值）。
    assert.equal(submit({id: 'x', type: 'swr', access_method: 'custom', config: {},
        access: {protocol: 'udp', connection: {host: 'h'},
            commands: [{id: 'a', frame: 'AA {evil}', bindings: []}]}}).error, 'access-template-unknown');
    assert.equal(submit({id: 'x', type: 'swr', access_method: 'custom', config: {},
        access: {protocol: 'mqtt', connection: {host: 'h'}, fields: [
            {id: 'f', data_type: 'u16', writable: true, expr: 'process.exit(1)'}]}}).error,
        'access-expr-unknown-symbol');
    assert.equal(submit({id: 'x', type: 'swr', access_method: 'custom', config: {},
        access: {protocol: 'udp', connection: {host: 'h'}, notes: 'y'.repeat(access.MAX_ACCESS_JSON)}})
        .error, 'access-too-large');
});

test('local COM ports need the probe, a value and a free port', () => {
    const base = () => ({id: 'x', type: 'switch', access_method: 'custom', config: {},
        access: {protocol: 'serial-server', connection: {via: 'local', serial_port: 'COM7'}}});
    assert.equal(submit(base(), {serialAvailable: false}).error, 'access-serial-unavailable');
    assert.equal(submit(base(), {serialAvailable: true}).ok, true);

    const missing = base();
    missing.access.connection = {via: 'local'};
    assert.equal(submit(missing, {serialAvailable: true}).error, 'access-serial-port-required');

    const taken = [{id: 'other', type: 'switch', access_method: 'custom',
        access_json: {protocol: 'serial-server', connection: {via: 'local', serial_port: 'COM7'}}}];
    assert.equal(submit(base(), {serialAvailable: true, devices: taken}).error, 'access-serial-port-in-use');
    // 同一台设备自己占的口不算冲突。
    const selfDevice = {id: 'x', type: 'switch', access_method: 'custom',
        access_json: {protocol: 'serial-server', connection: {via: 'local', serial_port: 'COM7'}}};
    assert.equal(submit(base(), {serialAvailable: true, devices: [selfDevice], existing: selfDevice}).ok, true);
    const reuses = base();
    reuses.access.connection.serial_port = 'COM7 ';
    assert.equal(submit(reuses, {serialAvailable: true, devices: taken}).error, 'access-serial-port-in-use');
});

test('custom port counts fall back to catalog defaults and only reject illegal values', () => {
    const plain = {out_count: 4, channels: {}};
    const filled = access.normalizePortCounts('matrix', plain, 'custom');
    assert.equal(filled.errors.length, 0);
    assert.equal(filled.changed, true, 'a missing count is filled from defaultPortCounts');
    assert.equal(plain.in_count, 2, 'generic matrix defaults to 2 in');

    const oneIn = {in_count: 1, out_count: 6};
    const kept = access.normalizePortCounts('switch', oneIn, 'custom');
    assert.equal(kept.errors.length, 0);
    assert.equal(kept.changed, false, 'already-valid counts are left alone');

    const twoIn = {in_count: 2, out_count: 6};
    assert.equal(access.normalizePortCounts('switch', twoIn, 'custom').errors[0].error, 'access-port-in-immutable');
    assert.equal(access.normalizePortCounts('matrix', {in_count: 1, out_count: 999}, 'custom').errors[0].error,
        'access-port-count-too-large');
    assert.equal(access.normalizePortCounts('matrix', {in_count: 1, out_count: 16}, 'vendor'), null);
    assert.equal(access.normalizePortCounts('amp', {}, 'custom'), null);
});

test('publicAccess masks every credential without changing the definition', () => {
    const masked = access.publicAccess({
        protocol: 'http',
        connection: {url: 'http://h/api2', username: 'op', password: 'p@ss',
            headers: {Authorization: 'Bearer abc', 'X-Note': 'keep'}},
        commands: [{id: 'set', bindings: [{field: 'a', value: 'literal-secret'}]}]
    });
    assert.equal(masked.access.connection.password, '', '秘钥下发到前端一律清空');
    assert.equal(masked.access.connection.username, 'op');
    assert.equal(masked.access.connection.headers.Authorization, '');
    assert.equal(masked.access.connection.headers['X-Note'], 'keep');
    assert.equal(masked.has_secret, true);
    assert.equal(masked.access.commands[0].bindings[0].value, 'literal-secret', 'bindings are not credentials');
    assert.deepEqual(access.publicAccess(null), {access: {}, has_secret: false});
    assert.deepEqual(access.publicAccess('junk'), {access: {}, has_secret: false});
    assert.equal(access.publicAccess({protocol: 'udp', connection: {}}).has_secret, false);
});

/* -------------------------------------------------------------- 存储两列 */

test('devices table carries exactly two new columns and round-trips them', () => {
    const ddl = storage.devices.createSchema().join('\n');
    assert.match(ddl, /access_method TEXT NOT NULL DEFAULT ''/);
    assert.match(ddl, /access_json TEXT NOT NULL DEFAULT '\{\}'/);
    const names = storage.devices.COLUMNS.devices.map(pair => pair[0]);
    assert.deepEqual(names.filter(name => name.startsWith('access_')), ['access_mode', 'access_method', 'access_json']);
    for (const pair of storage.devices.COLUMNS.devices) {
        if (pair[0] === 'access_method') assert.equal(pair[1], "TEXT NOT NULL DEFAULT ''");
        if (pair[0] === 'access_json') assert.equal(pair[1], "TEXT NOT NULL DEFAULT '{}'");
    }
    // 缺列的旧库只补这两列。
    const missing = storage.devices.addMissingColumns([
        {tbl: 'devices', col: 'id'}, {tbl: 'devices', col: 'access_mode'}
    ]);
    assert.equal(missing.filter(sql => sql.includes('access_method')).length, 1);
    assert.equal(missing.filter(sql => sql.includes('access_json')).length, 1);
});

/* 回归（0.4.18 现场事故）：sqlite 节点的 batch 模式走 `db.exec()`，整段文本按分号
 * 切语句。缺列的旧库曾拼出没有分号的 ALTER，exec 报 near "ALTER": syntax error，
 * 迁移一句都不执行，schema 探针 30s 后把整个站点判成 schema-init-failed。 */
test('device migration batch is semicolon-separated so db.exec can run it', () => {
    const rows = [
        {tbl: 'devices', col: 'id'},
        {tbl: 'devices', col: 'access_mode'},
        {tbl: 'tx_sources', col: 'source_id'}
    ];
    const statements = storage.devices.addMissingColumns(rows)
        .concat(storage.devices.legacyMigrations(rows));
    assert.ok(statements.some(sql => sql.includes('access_method')), '缺列时必须生成 access_method 的 ALTER');
    assert.ok(statements.some(sql => sql.includes('access_json')));
    for (const sql of statements) {
        assert.match(sql.trim(), /;$/, '每条迁移语句都要以分号结尾，否则 batch 拼出来的 SQL 无法执行：' + sql);
    }
    const batch = statements.join('\n');
    for (const line of batch.split('\n')) {
        if (line.trim()) assert.match(line.trim(), /;$/, 'batch 的每一行都必须能独立结束');
    }
});

test('insert, update and read keep access_method and access_json aligned', () => {
    const device = {
        id: 'sw-1', name: 'Switch', type: 'switch', bands: '',
        access_mode: 'auto', access_method: 'custom',
        access_json: {protocol: 'modbus-rtu', commands: [{id: 'a', bindings: []}]},
        config: {}, created_ts: '2026-01-01T00:00:00.000Z', updated_ts: '2026-01-01T00:00:00.000Z'
    };
    const insert = storage.devices.insertDevice(device);
    assert.match(insert, /access_method, access_json/);
    assert.match(insert, /'custom'/);
    assert.match(insert, /modbus-rtu/);
    const update = storage.devices.updateDevice(Object.assign({}, device, {access_method: 'none', access_json: {}}));
    assert.match(update, /access_method = 'none'/);
    assert.match(update, /access_json = '\{\}'/);

    const row = storage.devices.toDevice({kind: 'device', id: 'sw-1', type: 'switch', name: 'Switch',
        access_method: 'vendor', access_json: JSON.stringify({model: 'yaesu-8800'})});
    assert.equal(row.access_method, 'vendor');
    assert.deepEqual(row.access_json, {model: 'yaesu-8800'});

    const broken = storage.devices.toDevice({kind: 'device', id: 'sw-2', type: 'switch', name: 'x',
        access_method: 'custom', access_json: '{oops'});
    assert.deepEqual(broken.access_json, {}, 'a truncated cell degrades to empty, not a crash');

    // 设备对象直接进 SQL 时 access_json 是对象，必须序列化而不是变成 [object Object]。
    assert.doesNotMatch(insert, /\[object Object\]/);
    // 非字符串的接入方式与空协议串退化成默认值，绝不写出 undefined。
    const empty = storage.devices.insertDevice({id: 'z', type: 'amp', name: 'z', access_method: 42, access_json: ''});
    assert.match(empty, /, '', '\{\}',/);
    assert.doesNotMatch(empty, /undefined/);
});

test('snapshot branches stay column-aligned and expose the two new fields', () => {
    const sql = storage.devices.snapshotQuery();
    const counts = [];
    for (const chunk of sql.split('UNION ALL')) {
        const select = chunk.slice(chunk.toUpperCase().indexOf('SELECT') + 6, chunk.toUpperCase().indexOf(' FROM'));
        let depth = 0;
        let columns = 1;
        for (const char of select) {
            if (char === '(') depth++;
            else if (char === ')') depth--;
            else if (char === ',' && depth === 0) columns++;
        }
        counts.push(columns);
    }
    assert.equal(counts.length, 4);
    assert.equal(new Set(counts).size, 1, 'every branch must select the same columns: ' + counts.join('/'));
    assert.ok(counts[0] > 20);
    assert.match(sql, /d\.access_mode, d\.access_method, d\.access_json/);
    assert.match(storage.devices.deviceSeedQuery(), /\btype\b/);
    assert.match(storage.devices.deviceSeedQuery(), /access_method/);
});

test('tower seed migration refuses to touch non-tower rows', () => {
    const settings = {towerLimitType: 'NC', towerPulseWidthMs: 700};
    const result = storage.devices.towerSeedMigrations([
        {id: 'tw', type: 'tower', config_json: JSON.stringify({relay_port: 'RY1'})},
        {id: 'am', type: 'amp', config_json: JSON.stringify({brand: 'kethley'})},
        {id: 'legacy', config_json: '{}'}
    ], settings, '2026-01-01T00:00:00.000Z');
    assert.equal(result.written, 2, 'the tower plus the type-less legacy row are the only writers');
    assert.equal(result.skipped, 1);
    assert.equal(result.statements.length, 2);
    assert.doesNotMatch(result.statements.join('\n'), /'am'/);
});

/* ------------------------------------------------------- model 与 service */

test('normalizeDevice validates the access block and forces manual for none', () => {
    const devices = [deviceRow({id: 'existing', type: 'switch', access_method: 'custom'})];
    const other = Object.assign(deviceRow({id: 'other', type: 'switch', access_method: 'custom'}),
        {access_json: {protocol: 'serial-server', connection: {via: 'local', serial_port: 'COM3'}}});
    const taken = devices.concat([other]);

    const bad = model.normalizeDevice({id: 'sw-9', type: 'switch', name: 'S', access_method: 'wat'},
        {devices: taken});
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'invalid-access-method');

    const none = model.normalizeDevice({id: 'sw-9', type: 'switch', name: 'S',
        access_method: 'none', access_mode: 'auto'}, {devices: taken});
    assert.equal(none.ok, true);
    assert.equal(none.device.access_method, 'none');
    assert.equal(none.device.access_mode, 'manual', 'a device the platform must never touch is manual by definition');
    assert.deepEqual(none.device.access_json, {});

    // 不提交 access_method 时沿用 existing，改个名字不会把已回填的方式丢掉。
    const kept = model.normalizeDevice({id: 'existing', name: 'Renamed'}, {devices});
    assert.equal(kept.ok, true);
    assert.equal(kept.device.access_method, 'custom');

    const local = model.normalizeDevice({id: 'sw-8', type: 'switch', name: 'S', access_method: 'custom',
        access: {protocol: 'serial-server', connection: {via: 'local', serial_port: 'COM3'}}},
    {devices: taken, serialAvailable: true});
    assert.equal(local.ok, false);
    assert.equal(local.error, 'access-serial-port-in-use');

    const pub = model.publicDevice(none.device);
    assert.equal(pub.access_method, 'none');
    assert.deepEqual(pub.access, {});
    assert.equal(pub.has_secret, undefined);
});

test('service exposes the access contract in the snapshot and persists it on save', () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const globalCtx = makeContext();
    const created = service.handle(globalCtx, [], {
        action: 'save',
        device: {name: 'Relay', type: 'switch', access_method: 'none', config: {}}
    }, now);
    assert.equal(created.status, 201, JSON.stringify(created.payload));
    assert.equal(created.payload.device.access_method, 'none');
    assert.equal(created.payload.device.access_mode, 'manual');
    assert.match(created.sql[0], /'none'/);

    const snap = service.snapshot(globalCtx, [created.payload.device], now);
    assert.ok(snap.access, 'snapshot must publish the access contract');
    assert.deepEqual(snap.access.control_methods, access.CONTROL_METHODS);
    assert.deepEqual(snap.access.radio_methods, access.RADIO_METHODS);
    assert.deepEqual(snap.access.protocols, access.PROTOCOLS);
    for (const key of ['serial_available', 'serial_error', 'serial_ports', 'serial_checked_at']) {
        assert.ok(Object.prototype.hasOwnProperty.call(snap.access.serial, key), key);
    }

    // 旧行没有 access_method：读出来就带上推导值，界面与下发链路不会退化成「空 = 未知」。
    // 这里必须传数据库原始行（只有 config_json 字符串），snapshot 内部还会再 toDevice 一次。
    const legacyRow = {
        kind: 'device', id: 'legacy', type: 'amp', name: 'Legacy Amp', parent_id: null,
        access_method: '', access_json: '', config_json: JSON.stringify({brand: 'elecraft', model: 'kpa500'})
    };
    const inferred = service.snapshot(globalCtx, [legacyRow], now);
    assert.equal(inferred.devices[0].access_method, 'vendor');
});

/* ----------------------------------------------------------- 串口探测 */

function fakeLoad(list) {
    let calls = 0;
    return {
        load() {
            calls++;
            return {available: true, SerialPort: {list: () => Promise.resolve(typeof list === 'function' ? list() : list)}};
        },
        get calls() { return calls; }
    };
}

test('probe reports an unavailable serial stack without throwing', () => {
    const probe = localSerial.createProbe({load: () => ({available: false, error: 'MODULE_NOT_FOUND'})});
    const first = probe.status();
    assert.equal(first.serial_available, false);
    assert.equal(first.serial_error, 'MODULE_NOT_FOUND');
    assert.deepEqual(first.serial_ports, []);
    assert.equal(typeof first.serial_checked_at, 'number');
    assert.equal(probe.portCount(), 0);
});

test('probe caches within the TTL, deduplicates and re-checks on demand', async () => {
    let clock = 1000;
    const fake = fakeLoad([{path: 'COM3', manufacturer: 'FTDI', pnpId: 'FTDI1'}, {comName: 'COM4'}, {path: ''}]);
    const probe = localSerial.createProbe({load: fake.load, now: () => clock});
    const done = await probe.refresh();
    assert.equal(done.serial_available, true);
    assert.deepEqual(done.serial_ports, [
        {path: 'COM3', manufacturer: 'FTDI', pnp_id: 'FTDI1'},
        {path: 'COM4', manufacturer: '', pnp_id: ''}
    ], 'serialport 字段名（path/comName、pnpId）被归一化，无路径的条目丢弃');
    assert.equal(probe.portCount(), 2);

    clock += localSerial.TTL_MS - 1;
    await probe.refresh();
    assert.equal(fake.calls, 1, 'within the TTL the cached result is reused');
    clock += 2;
    await probe.refresh();
    assert.equal(fake.calls, 2);
    await probe.refresh(true);
    assert.equal(fake.calls, 3, 'force re-detects immediately');

    // 并发只跑一次枚举。
    const slow = {load: () => ({available: true, SerialPort: {list: () => new Promise(resolve => setTimeout(() => resolve([]), 5))}})};
    const p2 = localSerial.createProbe(slow);
    const before = p2.refresh();
    const during = p2.refresh();
    assert.equal(before, during);
    await before;
});

test('a failed enumeration keeps the previous port list and says why', async () => {
    let broken = false;
    const probe = localSerial.createProbe({
        load: () => ({available: true, SerialPort: {list: () => {
            if (broken) return Promise.reject(new Error('busy'));
            return Promise.resolve([{path: 'COM9'}]);
        }}})
    });
    await probe.refresh();
    assert.deepEqual(probe.status().serial_ports.map(p => p.path), ['COM9']);
    broken = true;
    const after = await probe.refresh(true);
    assert.deepEqual(after.serial_ports.map(p => p.path), ['COM9'], 'a failed scan never wipes the table');
    assert.equal(after.serial_error, 'busy');
    assert.equal(after.serial_available, true);

    // 加载失败后仍可 force 重测：一次失败不能把探测永久挂住。
    let ok = false;
    const p2 = localSerial.createProbe({load: () => (ok
        ? {available: true, SerialPort: {list: () => Promise.resolve([{path: 'COM1'}])}}
        : {available: false, error: 'ENOENT'})});
    assert.equal(p2.status().serial_available, false);
    ok = true;
    const recovered = await p2.refresh(true);
    assert.equal(recovered.serial_available, true);
    assert.deepEqual(recovered.serial_ports.map(p => p.path), ['COM1']);
});

test('ACK settings survive an edit that omits them; explicit null disables them', () => {
    const definition = {
        protocol: 'mqtt',
        connection: {host: 'h', topic_prefix: 'test/switch'},
        fields: [{id: 'ant', data_type: 'u8', writable: true}],
        commands: [{id: 'select', bindings: [{field: 'ant', arg: 'outlet'}]}],
        ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 15000}
    };
    const existing = {
        id: 'x', type: 'switch', access_method: 'custom',
        access_json: JSON.stringify(definition)
    };
    const submitAccess = extra => access.normalizeAccess({
        id: 'x', type: 'switch', access_method: 'custom', config: {out_count: 5},
        access: Object.assign({}, definition, {ack: undefined}, extra || {})
    }, {devices: [], existing, serialAvailable: true});

    // 设备页表单没有 ack 编辑项：回传里缺这个键时必须沿用库里那份。
    const omitted = submitAccess();
    assert.equal(omitted.ok, true, omitted.error);
    assert.deepEqual(omitted.access_json.ack,
        {topic: 'heartbeat', match: 'msg_id', timeout_ms: 15000});

    // 显式 ack:null = 现场设备不回执，明确关闭等待；持久化为 false 便于后续保存区分。
    const disabled = submitAccess({ack: null});
    assert.equal(disabled.ok, true, disabled.error);
    assert.equal(disabled.access_json.ack, false);
});

test('preset devices honour explicit ack:null and only fill ACK when omitted', () => {
    const base = {
        protocol: 'mqtt', preset: 'dx-json-switch',
        connection: {host: 'h', topic_prefix: 'test/switch'}
    };
    const submitPreset = extra => access.normalizeAccess({
        id: 'x', type: 'switch', access_method: 'custom', config: {out_count: 5},
        access: Object.assign({}, base, extra || {})
    }, {devices: [], existing: null, serialAvailable: true});

    // 没提交 ack：套预设默认值（15s 等 heartbeat）。
    const omitted = submitPreset();
    assert.equal(omitted.ok, true, omitted.error);
    assert.deepEqual(omitted.access_json.ack,
        {topic: 'heartbeat', match: 'msg_id', timeout_ms: 15000});

    // 显式 ack:null：现场设备不回执，必须保持关闭，不能被预设填回。
    const disabled = submitPreset({ack: null});
    assert.equal(disabled.ok, true, disabled.error);
    assert.equal(disabled.access_json.ack, false);

    // 界面只勾 ACK（true）：套协议默认 heartbeat/msg_id/15s。
    const enabled = submitPreset({ack: true});
    assert.equal(enabled.ok, true, enabled.error);
    assert.deepEqual(enabled.access_json.ack,
        {topic: 'heartbeat', match: 'msg_id', timeout_ms: 15000});

    // 关闭过 ACK 的设备，后续普通保存（表单仍不带 ack）也要保持关闭。
    const existingNull = {
        id: 'x', type: 'switch', access_method: 'custom',
        access_json: JSON.stringify(Object.assign({}, base, {
            fields: omitted.access_json.fields,
            commands: omitted.access_json.commands,
            ack: false
        }))
    };
    const stillOff = access.normalizeAccess({
        id: 'x', type: 'switch', access_method: 'custom', config: {out_count: 5},
        access: Object.assign({}, base)
    }, {devices: [], existing: existingNull, serialAvailable: true});
    assert.equal(stillOff.ok, true, stillOff.error);
    assert.equal(stillOff.access_json.ack, false);
});

test('re-enabling ACK restores the previous spec instead of the 15s default', () => {
    const definition = {
        protocol: 'mqtt',
        connection: {host: 'h', topic_prefix: 'test/switch'},
        fields: [{id: 'ant', data_type: 'u8', writable: true}],
        commands: [{id: 'select', bindings: [{field: 'ant', arg: 'outlet'}]}],
        // 现场把回执超时调到 1500ms 的那份配置。
        ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 1500}
    };
    const submit = (existing, extra) => access.normalizeAccess({
        id: 'x', type: 'switch', access_method: 'custom', config: {out_count: 5},
        access: Object.assign({protocol: 'mqtt', connection: definition.connection}, extra || {})
    }, {devices: [], existing, serialAvailable: true});
    const row = accessJson => ({
        id: 'x', type: 'switch', access_method: 'custom',
        access_json: JSON.stringify(accessJson)
    });

    // 关闭 ACK：ack 落 false，原来那份 spec 存进 ack_off 供恢复。
    const off = submit(row(definition), {ack: false});
    assert.equal(off.ok, true, off.error);
    assert.equal(off.access_json.ack, false);
    assert.deepEqual(off.access_json.ack_off,
        {topic: 'heartbeat', match: 'msg_id', timeout_ms: 1500});

    // 重新勾选（界面提交 ack:true）：恢复 1500ms，不能退回预设默认 15000ms。
    const on = submit(row(off.access_json), {ack: true});
    assert.equal(on.ok, true, on.error);
    assert.deepEqual(on.access_json.ack,
        {topic: 'heartbeat', match: 'msg_id', timeout_ms: 1500});

    // 客户端自带的 ack_off 一律忽略，只认服务端存过的那份。
    const forged = submit(row(off.access_json), {
        ack: false,
        ack_off: {topic: 'evil', match: 'msg_id', timeout_ms: 200}
    });
    assert.equal(forged.ok, true, forged.error);
    assert.deepEqual(forged.access_json.ack_off,
        {topic: 'heartbeat', match: 'msg_id', timeout_ms: 1500});
});

test('explicit ACK off survives repeated real save round-trips', () => {
    const now = new Date('2026-03-01T12:00:00.000Z');
    const ctx = makeContext();
    const connection = {host: '10.10.100.123', topic_prefix: 'test/switch'};
    const created = service.handle(ctx, [], {
        action: 'save',
        device: {
            id: 'sw-ack-save', name: 'SW', type: 'switch', access_method: 'custom',
            config: {out_count: 5},
            access: {protocol: 'mqtt', preset: 'dx-json-switch', connection, ack: null}
        }
    }, now);
    assert.equal(created.status, 201, JSON.stringify(created.payload));
    assert.equal(created.payload.device.access.ack, false, '关闭状态要落库为 false');

    // 模拟数据库行，再走一次普通保存（界面表单不会带 ack）。
    const stored = {
        kind: 'device', id: 'sw-ack-save', name: 'SW', type: 'switch', parent_id: null,
        access_method: 'custom', access_mode: 'auto',
        access_json: JSON.stringify(created.payload.device.access),
        config_json: JSON.stringify(created.payload.device.config),
        created_ts: now.toISOString(), updated_ts: now.toISOString()
    };
    const again = service.handle(ctx, [stored], {
        action: 'save',
        device: {
            id: 'sw-ack-save', name: 'SW', type: 'switch', access_method: 'custom',
            config: {out_count: 5},
            access: {protocol: 'mqtt', preset: 'dx-json-switch', connection}
        }
    }, now);
    assert.equal(again.status, 200, JSON.stringify(again.payload));
    assert.equal(again.payload.device.access.ack, false,
        '普通保存不能把显式关闭的 ACK 又填回 15000ms');
});

test('credentials survive a save that omits or blanks them', () => {
    const existing = {
        id: 'x', type: 'swr', access_method: 'custom',
        access_json: JSON.stringify({protocol: 'mqtt', connection: {host: 'h', username: 'u', password: 'p'}})
    };
    const submitAccess = accessJson => access.normalizeAccess({
        id: 'x', type: 'swr', access_method: 'custom', config: {}, access: accessJson
    }, {devices: [], existing, serialAvailable: true});

    // 客户端根本不提交密码字段：沿用库里那份，不能因为界面上没这一栏就清空。
    const omitted = submitAccess({protocol: 'mqtt', connection: {host: 'h2'}});
    assert.equal(omitted.ok, true, omitted.error);
    assert.equal(omitted.access_json.connection.host, 'h2');
    assert.equal(omitted.access_json.connection.password, 'p');
    assert.equal(omitted.access_json.connection.username, 'u');

    // 提交空串同样视为「没改」。
    const blank = submitAccess({protocol: 'mqtt', connection: {host: 'h', password: ''}});
    assert.equal(blank.access_json.connection.password, 'p');

    // 显式改密码必须生效。
    const changed = submitAccess({protocol: 'mqtt', connection: {host: 'h', password: 'new'}});
    assert.equal(changed.access_json.connection.password, 'new');

    // 回显：秘钥置空串并标记 has_secret。
    const pub = access.publicAccess(changed.access_json);
    assert.equal(pub.access.connection.password, '');
    assert.equal(pub.has_secret, true);
});
