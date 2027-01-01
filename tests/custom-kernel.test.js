'use strict';

/**
 * 自定义设备内核的单元测试（Phase 2/3/5）。
 *
 * 覆盖的是「翻译链路」而不是真实网络：
 *   expr       受限表达式的语法/白名单/上限
 *   templates  文本与十六进制模板、CRC、未知占位符
 *   convert    读写换算、enum、位打包、绑定取值
 *   modbus     MBAP/PDU/CRC/32 位字节序/异常响应
 *   schema     连接项默认值、字段命令表深校验、请求体探测
 *   protokoll  MQTT/TCP/Modbus 的命令组装与读回（适配器全部用假实现）
 *   poll       轮询的跳过条件、失败保留旧值与离线判定
 *   ack        msg_id 等待、超时、重复回包
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');

const expr = require('../lib/devices/custom/expr.js');
const templates = require('../lib/devices/custom/templates.js');
const convert = require('../lib/devices/custom/convert.js');
const modbus = require('../lib/devices/custom/modbus.js');
const schema = require('../lib/devices/custom/schema.js');
const presets = require('../lib/devices/custom/presets/index.js');
const kernel = require('../lib/devices/custom/index.js');
const mqtt = require('../lib/devices/custom/mqtt.js');
const registry = require('../lib/devices/custom/registry.js');
const poll = require('../lib/devices/custom/poll.js');
const ack = require('../lib/devices/custom/ack.js');
const vendor = require('../lib/devices/custom/vendor.js');
const access = require('../lib/devices/access.js');
const storage = require('../lib/storage');
const service = require('../lib/devices/service.js');

function makeContext(initial) {
    const store = Object.assign({}, initial || {});
    return {
        store,
        get(key) { return store[key]; },
        set(key, value) { store[key] = value; }
    };
}

function rawRow(id, type, accessJson, config) {
    return {
        kind: 'device',
        id,
        type,
        name: id,
        parent_id: null,
        bands: '',
        install_offset_deg: 0,
        travel_timeout_sec: 0,
        notes: '',
        access_method: 'custom',
        access_json: JSON.stringify(accessJson || {}),
        config_json: JSON.stringify(config || {}),
        created_ts: '2026-01-01T00:00:00.000Z',
        updated_ts: '2026-01-01T00:00:00.000Z'
    };
}

function deviceOf(id, type, accessJson, config) {
    return storage.devices.toDevice(rawRow(id, type, accessJson, config));
}

function fakeAdapter(responder) {
    const calls = [];
    return {
        calls,
        async send(connection, request) {
            calls.push({connection, request});
            return typeof responder === 'function' ? responder(connection, request) : responder;
        },
        async read(connection, spec) {
            calls.push({connection, spec});
            return typeof responder === 'function' ? responder(connection, spec) : responder;
        },
        async subscribe() { return () => {}; },
        async probe() { return {ok: true, detail: 'fake'}; },
        close() {},
        closeAll() {}
    };
}

test.afterEach(() => {
    registry.resetForTests();
    ack.resetTrackers();
});

/* ------------------------------------------------------------------ expr */

test('restricted expressions evaluate arithmetic, tables and guards', () => {
    assert.equal(expr.evaluate('1+2*3', {}).value, 7);
    assert.equal(expr.evaluate('(1+2)*3', {}).value, 9);
    assert.equal(expr.evaluate('2**3**2', {}).value, 512);
    assert.equal(expr.evaluate('value > 100 ? 1 : 0', {value: 150}).value, 1);
    assert.equal(expr.evaluate('value > 100 ? 1 : 0', {value: 50}).value, 0);
    assert.equal(expr.evaluate('clamp(value, 1, 10)', {value: 42}).value, 10);
    assert.equal(expr.evaluate('band(value, ["160m","80m","20m"], [1,2,3], 0)', {value: '20m'}).value, 3);
    assert.equal(expr.evaluate('map(value, 0, "off", 1, "on")', {value: 1}).value, 'on');
    assert.equal(expr.evaluate('hex(value, 4)', {value: 48879}).value, 'BEEF');
    assert.equal(expr.evaluate('fields.swr * 10', {fields: {swr: 1.5}}).value, 15);
    // 除零不抛，按 0 处理：设备读数缺失时不该把整条命令打成 500。
    assert.equal(expr.evaluate('value / 0', {value: 9}).value, 0);
});

test('expressions refuse anything outside the whitelist', () => {
    // 决议 11：不用 eval / new Function / node:vm，未知标识符保存期就拒。
    for (const source of ['process.exit(1)', 'require("fs")', 'new Date()', 'value = 1',
        '(() => 1)()', 'globalThis.x', 'value.constructor']) {
        const result = expr.validate(source);
        assert.equal(result.ok, false, source);
    }
    assert.equal(expr.validate('min(1,2)').ok, true);
    assert.equal(expr.validate('').error, 'access-expr-empty');
    assert.equal(expr.validate('x'.repeat(600)).error, 'access-expr-too-complex');
    const long = Array.from({length: 200}, () => '1').join('+');
    assert.equal(expr.validate(long).error, 'access-expr-too-complex');
});

/* ------------------------------------------------------------- templates */

test('text templates render values, fields and escaping', () => {
    const rendered = templates.renderText('{"power":{value:.1f},"id":"{field:callsign}","note":"a b"}',
        {value: 12.34, fields: {callsign: 'BG7TV'}});
    assert.equal(rendered.ok, true);
    assert.equal(rendered.text, '{"power":12.3,"id":"BG7TV","note":"a b"}');
    assert.equal(templates.renderText('{urlencode}', {value: 'a b/c'}).text, 'a%20b%2Fc');
    assert.equal(templates.renderText('{json}', {value: 'a"b'}).text, 'a\\"b');
    // CRC 没有字节边界，文本模板里必须拒绝，而不是算出一个看似合理的数。
    assert.equal(templates.renderText('{crc16:modbus}', {}).error, 'access-template-unknown');
    assert.equal(templates.renderText('{evil}', {}).error, 'access-template-unknown');
    assert.equal(templates.validate('{hex:2:be}', 'text').ok, true);
});

test('hex templates build frames and append a correct CRC', () => {
    const frame = templates.renderHex('AA 01 02 {hex:2:be} {crc16:modbus}', {value: 0x1234});
    assert.equal(frame.ok, true);
    assert.deepEqual([...frame.bytes.slice(0, 5)], [0xaa, 0x01, 0x02, 0x12, 0x34]);
    const crc = templates.crc16Modbus([0xaa, 0x01, 0x02, 0x12, 0x34]);
    // Modbus CRC 线上低字节在前。
    assert.deepEqual([...frame.bytes.slice(5)], [crc & 0xff, (crc >> 8) & 0xff]);
    assert.equal(frame.bytes.length, 7);
    // 逗号分隔与 0x 前缀都认，方便用户从手册直接粘贴。
    assert.deepEqual([...templates.renderHex('0x01,0x02', {}).bytes], [1, 2]);
    // 奇数个十六进制字符无法成字节，保存期就该报错。
    assert.equal(templates.renderHex('ABC', {}).error, 'access-template-invalid');
    assert.equal(templates.renderHex('{crc16:ccitt}', {}).bytes.length, 2);
});

/* --------------------------------------------------------------- convert */

test('field conversion covers scale, offset, enum and bits', () => {
    const field = {id: 'swr', data_type: 'u16', scale: 10, offset: 0};
    assert.equal(convert.decode(field, 15), 1.5);
    assert.equal(convert.encode(field, 1.5), 15);
    const enumField = {id: 'band', data_type: 'enum', enum: {0: 'off', 1: '20m'}};
    assert.equal(convert.decode(enumField, 1), '20m');
    assert.equal(convert.encode(enumField, '20m'), 1);
    assert.equal(convert.encode({id: 'on', data_type: 'bool'}, true), 1);
    assert.equal(convert.encode({id: 'on', data_type: 'bool'}, 'false'), 0);
    assert.equal(convert.packBits([{index: 0, on: true}, {index: 3, on: true}]), 9);
    assert.equal(convert.clamp(120, [0, 100]), 100);
});

test('field conversion keeps string, enum and json values intact', () => {
    /* 心跳里的 `data.state: "idle"` 是字符串：走数值路径会被 Number('idle') 兜成 0，
     * 界面上就成了「状态 0」，看起来像设备报了故障。 */
    assert.equal(convert.decode({id: 'state', data_type: 'string'}, 'idle'), 'idle');
    assert.equal(convert.decode({id: 'state', data_type: 'string'}, 'switching'), 'switching');
    // enum 按表翻译，缺表时保留原数值（不猜）。
    assert.equal(convert.decode({id: 'state', data_type: 'enum', enum: {0: 'idle', 1: 'busy'}}, 1), 'busy');
    assert.equal(convert.decode({id: 'state', data_type: 'enum'}, 1), 1);
    // json（如 ports 映射）原样返回对象，不能被当成 0。
    const ports = {in: 'ant3'};
    assert.equal(convert.decode({id: 'ports', data_type: 'json'}, ports), ports);
    assert.deepEqual(convert.decode({id: 'ports', data_type: 'json'}, ports), {in: 'ant3'});
});

test('command bindings resolve constants, args, transforms and scripts', () => {
    const defs = {
        outlet: {id: 'outlet', data_type: 'u8', writable: true},
        band: {id: 'band', data_type: 'string', writable: true}
    };
    const command = {id: 'select', bindings: [
        {field: 'outlet', arg: 'outlet', transform: {clamp: [1, 6]}},
        {field: 'band', value: '20m'}
    ]};
    const resolved = convert.resolveBindings(command, {outlet: 9}, {defs});
    assert.equal(resolved.ok, true);
    assert.deepEqual(resolved.values, [{field: 'outlet', value: 6}, {field: 'band', value: '20m'}]);
    // 参数缺失且没给常量 → 400 invalid-arg，不发半条命令出去。
    assert.equal(convert.resolveBindings({id: 'x', bindings: [{field: 'outlet', arg: 'outlet'}]},
        {}, {defs}).error, 'invalid-arg');
    // 脚本优先于声明式 transform。
    const scripted = convert.resolveBindings({id: 'x', bindings: [
        {field: 'outlet', arg: 'outlet', expr: 'value * 2'}
    ]}, {outlet: 3}, {defs});
    assert.deepEqual(scripted.values, [{field: 'outlet', value: 6}]);
});

/* ---------------------------------------------------------------- modbus */

test('modbus frames round-trip across TCP, RTU and byte orders', () => {
    const read = modbus.buildTcpRequest({unitId: 3, fc: 3, addr: 0x006b, count: 2});
    // 事务号由内核自增，不参与断言；协议号 0 + 长度 6 + 从站号 3 + PDU 是固定的。
    assert.deepEqual([...read.buffer.slice(2, 12)], [0, 0, 0, 6, 3, 3, 0, 0x6b, 0, 2]);
    assert.equal(read.buffer.length, 12);
    const response = modbus.mbap(Buffer.from([3, 4, 0x00, 0x0a, 0x00, 0x0b]), 3, 1);
    const parsed = modbus.parseTcpResponse(response);
    assert.equal(parsed.ok, true);
    const payload = modbus.parseRead(parsed.pdu, 2);
    assert.deepEqual(payload.registers, [10, 11]);

    const rtu = modbus.buildRtuRequest({unitId: 1, fc: 6, addr: 0x0010, value: 0x0005});
    const rtuParsed = modbus.parseRtuResponse(modbus.rtu(modbus.writeSinglePdu(6, 0x0010, 5), 1));
    assert.equal(rtu.ok, true);
    assert.equal(rtuParsed.ok, true);
    // 改一个字节就应判 CRC 错，不能当成有效回包。
    const broken = Buffer.from(rtu.buffer);
    broken[broken.length - 1] ^= 0xff;
    assert.equal(modbus.parseRtuResponse(broken).error, 'modbus-crc');

    assert.equal(modbus.assemble32([0x1234, 0x5678], 'ABCD'), 0x12345678);
    assert.equal(modbus.assemble32([0x1234, 0x5678], 'CDAB'), 0x56781234);
    assert.equal(modbus.assemble32([0x1234, 0x5678], 'BADC'), 0x34127856);
    assert.equal(modbus.assemble32([0x1234, 0x5678], 'DCBA'), 0x78563412);
    assert.deepEqual(modbus.disassemble32(0x12345678, 'CDAB'), [0x5678, 0x1234]);
    assert.deepEqual(modbus.f32ToRegisters(1.5, 'ABCD'), modbus.disassemble32(0x3fc00000, 'ABCD'));

    // 异常响应：功能码最高位置 1，后面跟异常码。
    const exception = modbus.parseTcpResponse(modbus.mbap(Buffer.from([0x83, 0x02]), 1, 2));
    assert.equal(exception.error, 'modbus-exception');
});

/* ---------------------------------------------------------------- schema */

test('schema fills protocol defaults and rejects incomplete connections', () => {
    const tcp = schema.normalize({protocol: 'modbus-tcp', connection: {host: '10.0.0.5'}});
    assert.equal(tcp.ok, true);
    assert.equal(tcp.value.connection.port, 502);
    assert.equal(tcp.value.connection.unit_id, 1);
    assert.equal(tcp.value.presence.mode, 'poll');

    assert.equal(schema.normalize({protocol: 'modbus-tcp', connection: {}}).error, 'access-missing-host');
    assert.equal(schema.normalize({protocol: 'http', connection: {}}).error, 'access-missing-host');
    assert.equal(schema.normalize({protocol: 'http', connection: {url: 'https://h/api'}}).ok, true);
    assert.equal(schema.normalize({protocol: 'udp', connection: {host: 'h'}, fields: [
        {id: 'f', data_type: 'number'}]}).error, 'invalid-access-field');
    assert.equal(schema.normalize({protocol: 'tcp', connection: {host: 'h'}, fields: [
        {id: 'f', data_type: 'u16', read: {request: 'AA {evil}'}}]}).error, 'access-template-unknown');
    // 本地 COM 不需要 host，但必须有 serial_port。
    assert.equal(schema.normalize({protocol: 'serial-server', connection: {via: 'local'}})
        .error, 'access-serial-port-required');
    assert.equal(schema.normalize({protocol: 'serial-server',
        connection: {via: 'local', serial_port: 'COM3'}}).ok, true);
});

test('switch port ranges are enforced at save time and at dispatch', () => {
    const value = {
        commands: [{id: 'select', bindings: [{field: 'out', arg: 'outlet'}]}]
    };
    const missing = schema.commandRangeErrors(value, {in_count: 1, out_count: 6}, 'switch');
    assert.equal(missing[0].error, 'invalid-command-param');
    const tooWide = {commands: [{id: 'select', bindings: [
        {field: 'out', arg: 'outlet', transform: {clamp: [1, 12]}}]}]};
    assert.equal(schema.commandRangeErrors(tooWide, {in_count: 1, out_count: 6}, 'switch')[0].error,
        'invalid-command-param');
    // 预设命令的区间由下发时按 port_plan 校验，保存期不拦。
    const presetCommand = {commands: [{id: 'select', preset: true,
        bindings: [{field: 'out', arg: 'outlet', transform: {clamp: [1, 64]}}]}]};
    assert.deepEqual(schema.commandRangeErrors(presetCommand, {in_count: 1, out_count: 6}, 'switch'), []);
});

/* --------------------------------------------------------------- presets */

test('official JSON presets reuse the MQTT kernel and keep the reserved namespace', () => {
    const preset = presets.get('dx-json-switch');
    assert.ok(preset, 'switch preset must exist');
    assert.equal(preset.protocol, 'mqtt');
    assert.equal(presets.forType('switch').length, 1);
    assert.equal(presets.forType('matrix')[0].id, 'dx-json-matrix');
    // swr 是纯上报设备：没有命令，控制面板不出现按钮。
    assert.deepEqual(presets.get('dx-json-swr').commands, []);

    const saved = access.normalizeAccess({
        id: 'switch-1', type: 'switch', access_method: 'custom', config: {},
        access: {protocol: 'mqtt', preset: 'dx-json-switch',
            connection: {host: 'broker.local', port: 1883}}
    }, {devices: [], existing: null, serialAvailable: true});
    assert.equal(saved.ok, true, saved.error);
    assert.equal(saved.access_json.preset, 'dx-json-switch');
    // 预设自带 A 档命名空间，保留域检查只能对用户自定义前缀生效。
    assert.equal(saved.access_json.connection.topic_prefix, 'switch/device/switch-1');
    assert.ok(saved.access_json.fields.some(field => field.id === 'position'));
    assert.ok(saved.access_json.commands.some(command => command.id === 'select'));
    assert.equal(saved.access_json.presence.mode, 'lwt');
    assert.equal(saved.access_json.ack.match, 'msg_id');

    assert.equal(access.normalizeAccess({id: 'x', type: 'switch', access_method: 'custom', config: {},
        access: {protocol: 'mqtt', preset: 'nope', connection: {host: 'h'}}},
    {devices: [], serialAvailable: true}).error, 'invalid-access-preset');
});

/* ----------------------------------------------------------------- 内核 */

test('the kernel turns a custom action into an MQTT publish', async () => {
    const mqtt = fakeAdapter({ok: true});
    registry.setAdapters({mqtt});
    const accessJson = {
        protocol: 'mqtt',
        connection: {host: 'broker.local', port: 1883, topic_prefix: 'amp/device/a1'},
        fields: [
            {id: 'band', data_type: 'enum', writable: true, enum: {0: '80m', 1: '20m'}},
            {id: 'power', data_type: 'u16', writable: true}
        ],
        commands: [{id: 'set_band', bindings: [{field: 'band', arg: 'band'}]}],
        presence: {mode: 'poll'}
    };
    const device = deviceOf('a1', 'amp', accessJson);
    const result = await kernel.execute({device, action: 'set_band', args: {band: '20m'}});
    assert.equal(result.ok, true, result.error);
    assert.equal(result.dispatched, true);
    assert.equal(mqtt.calls.length, 1);
    assert.equal(mqtt.calls[0].request.topic, 'amp/device/a1/command');
    // enum 写方向反查成协议里的原始码，而不是把中文/文本发给设备。
    assert.equal(mqtt.calls[0].request.payload, '1');
    assert.equal(result.values.band, '20m');

    const unknown = await kernel.execute({device, action: 'nope', args: {}});
    assert.equal(unknown.error, 'unknown-command');
    // custom 但没有协议 = legacy fallback，内核不接。
    assert.equal(kernel.isCustom(deviceOf('a2', 'amp', {})), false);
    assert.equal((await kernel.execute({device: deviceOf('a2', 'amp', {}), action: 'x'})).error,
        'access-not-custom');
});

test('preset relative topics expand with the connection prefix', async () => {
    const mqtt = {
        calls: [],
        topics: [],
        reads: [],
        handler: null,
        async subscribe(connection, topic, handler) {
            this.topics.push(topic);
            this.handler = handler;
            return () => {};
        },
        async send(connection, request) {
            this.calls.push({connection, request});
            // 协议 §4.10：设备在 heartbeat 上回 ack，关联 id 放在 data.ack_msg_id。
            const parsed = JSON.parse(request.payload);
            if (this.handler) {
                this.handler(JSON.stringify({msg_id: 'sw-a-ack-1', cmd: 'remote_control',
                    result: 'ok', data: {ack_msg_id: parsed.msg_id, seq: 1}}));
            }
            return {ok: true};
        },
        async read(connection, spec) {
            this.reads.push(spec);
            return {ok: true, raw: '{"data":{"position":3}}'};
        },
        close() {}
    };
    registry.setAdapters({mqtt});
    const preset = presets.apply({
        protocol: 'mqtt', preset: 'dx-json-switch',
        connection: {host: 'broker.local', port: 1883, topic_prefix: 'test'}
    }, {deviceId: 'sw-1'});
    assert.equal(preset.ok, true, preset.error);
    const device = deviceOf('sw-1', 'switch', preset.value);

    const sent = await kernel.execute({device, action: 'select', args: {outlet: 3}});
    assert.equal(sent.ok, true, sent.error);
    assert.equal(sent.ack, true);
    assert.equal(mqtt.calls[0].request.topic, 'test/command');
    // 相对段 heartbeat 必须展开成 <topic_prefix>/heartbeat，否则 ack 永远等不到。
    assert.equal(mqtt.topics[0], 'test/heartbeat');
    const payload = JSON.parse(mqtt.calls[0].request.payload);
    assert.deepEqual(payload.data.ports, {in: 'ant3'});
    assert.ok(payload.msg_id);

    const read = await kernel.read({device});
    assert.equal(mqtt.reads[0].topic, 'test/heartbeat');
    assert.equal(read.values.position, 3);

    // 带斜杠的绝对主题原样使用，不被前缀改写。
    assert.equal(kernel.resolveTopic({topic_prefix: 'test'}, 'sw-1', 'other/cmd'), 'other/cmd');
    assert.equal(kernel.resolveTopic({topic_prefix: 'test'}, 'sw-1', 'status'), 'test/status');
    registry.resetForTests();
});

test('ACK msg_id recognises ack_msg_id in data and on the root', () => {
    // 协议正文：data.ack_msg_id；现场设备：根上的 ack_msg_id。两处都必须认。
    assert.equal(ack.msgIdOf({data: {ack_msg_id: 'dxc-1', seq: 42}}), 'dxc-1');
    assert.equal(ack.msgIdOf({ack_msg_id: 'switch-1-myd7ttcb'}), 'switch-1-myd7ttcb');
    assert.equal(ack.msgIdOf({ackMsgId: 'dxc-2'}), 'dxc-2');
    // ack 帧自己的 msg_id 不能盖过关联字段，否则永远匹配不到待确认项。
    assert.equal(ack.msgIdOf({msg_id: 'sw-a-ack-1', data: {ack_msg_id: 'dxc-3'}}), 'dxc-3');
    // 老的回显形态保持兼容。
    assert.equal(ack.msgIdOf({msg_id: 'dxc-4'}), 'dxc-4');
    assert.equal(ack.msgIdOf('dxc-5'), 'dxc-5');
});

test('switch heartbeat parses position/switching/out_count/ports', async () => {
    const raw = JSON.stringify({
        cmd: 'heartbeat',
        // 现场心跳只有这些字段：没有 rf_detected/tx_active/temperature_c。
        // 缺的字段按「设备没报」跳过，不写值也不让整次读取失败。
        data: {device_id: 'switch-1', device_class: 'switch', state: 'idle', position: 5,
            ports: {in: 'ant5'}, switching: false, out_count: 5},
        result: 'ok',
        ack_msg_id: 'switch-1-myd7ttcb'
    });
    registry.setAdapters({mqtt: fakeAdapter({ok: true, raw})});
    const preset = presets.apply({
        protocol: 'mqtt', preset: 'dx-json-switch',
        connection: {host: 'broker.local', topic_prefix: 'test/switch'}
    }, {deviceId: 'switch-1'});
    assert.equal(preset.ok, true, preset.error);
    const device = deviceOf('switch-1', 'switch', preset.value);

    const read = await kernel.read({device});
    assert.equal(read.ok, true, read.error);
    // data.state 是字符串："idle" 不能被 Number() 兜成 0。
    assert.equal(read.values.state, 'idle');
    assert.equal(read.values.position, 5);
    assert.equal(read.values.switching, false);
    assert.equal(read.values.out_count, 5);
    assert.deepEqual(read.values.ports, {in: 'ant5'});
    // 设备没报的字段不能按 0/false 写回：那是「不知道」，不是「没有」。
    assert.equal(read.values.rf_detected, undefined);
    assert.equal(read.values.tx_active, undefined);
    assert.deepEqual(read.absent.sort(), ['rf_detected', 'temperature', 'tx_active']);
    registry.resetForTests();
});

test('an ack-only frame never overwrites the last real readings', async () => {
    let frame = JSON.stringify({
        cmd: 'heartbeat',
        data: {state: 'idle', out_count: 5, position: 5, temperature_c: 31.5},
        result: 'ok'
    });
    registry.setAdapters({mqtt: fakeAdapter(() => ({ok: true, raw: frame}))});
    const preset = presets.apply({
        protocol: 'mqtt', preset: 'dx-json-switch',
        connection: {host: 'broker.local', topic_prefix: 'test/switch'}
    }, {deviceId: 'switch-2'});
    const device = deviceOf('switch-2', 'switch', preset.value);

    const first = await kernel.read({device});
    assert.equal(first.ok, true, first.error);
    assert.equal(first.values.position, 5);
    assert.equal(first.values.out_count, 5);
    assert.equal(first.values.temperature, 31.5);

    /* 设备收到命令后只在 heartbeat 上回一条 data.ack_msg_id：这一帧没有任何
     * 状态字段。过去每个字段都会走 Number(undefined) → 0，出口数/口位/温度
     * 被一条回执清零，界面还写着「回读已确认」。 */
    frame = JSON.stringify({cmd: 'heartbeat', data: {ack_msg_id: 'switch-2-abc'}, result: 'ok'});
    const second = await kernel.read({device, values: first.values});
    assert.equal(second.ok, true, second.error);
    assert.deepEqual(second.values, {}, '回执帧不能写任何状态字段');
    assert.ok(second.absent.includes('position') && second.absent.includes('temperature'));
});

test('MQTT 订阅 heartbeat 后既能收 ack，也能被轮询缓存命中', async () => {
    const client = new EventEmitter();
    client.subscribed = [];
    client.published = [];
    client.subscribe = (topic, options, callback) => {
        client.subscribed.push(topic);
        if (callback) callback(null);
    };
    client.publish = (topic, payload, options, callback) => {
        client.published.push({topic, payload});
        if (callback) callback(null);
        // 设备收到命令后在 heartbeat 上回状态 + ack（协议 §4.10 的 data.ack_msg_id）。
        const sent = JSON.parse(payload);
        setTimeout(() => client.emit('message', 'test/switch/heartbeat', Buffer.from(JSON.stringify({
            cmd: 'heartbeat',
            data: {device_id: 'switch-int', device_class: 'switch', position: 5,
                ports: {in: 'ant5'}, switching: false, out_count: 5,
                ack_msg_id: sent.msg_id},
            result: 'ok'
        }))), 5);
    };
    client.end = () => {};
    setTimeout(() => client.emit('connect'), 0);

    const adapter = mqtt.createMqttAdapter({connect: () => client});
    registry.setAdapters({mqtt: adapter});
    const preset = presets.apply({
        protocol: 'mqtt', preset: 'dx-json-switch',
        connection: {host: 'broker.local', port: 1883, topic_prefix: 'test/switch'}
    }, {deviceId: 'switch-int'});
    const device = deviceOf('switch-int', 'switch', preset.value);

    const sent = await kernel.execute({device, action: 'select', args: {outlet: 5}});
    assert.equal(sent.ok, true, sent.error);
    assert.equal(sent.ack, true, '必须认 data.ack_msg_id');
    assert.equal(client.published[0].topic, 'test/switch/command');
    assert.ok(client.subscribed.includes('test/switch/heartbeat'),
        '平台必须真正订阅设备心跳主题');

    // 同一帧已被全局 message 处理器缓存：poll 不必再等下一个心跳。
    const read = await kernel.read({device});
    assert.equal(read.ok, true, read.error);
    assert.equal(read.values.position, 5);
    assert.deepEqual(read.values.ports, {in: 'ant5'});
    adapter.closeAll();
    registry.resetForTests();
});


test('同一主题上 ACK 帧后到也不挤掉带 ports 的状态帧', async () => {
    const client = new EventEmitter();
    client.subscribed = [];
    client.subscribe = (topic, options, callback) => { client.subscribed.push(topic); if (callback) callback(null); };
    client.publish = (topic, payload, options, callback) => { if (callback) callback(null); };
    client.end = () => {};
    setTimeout(() => client.emit('connect'), 0);

    const adapter = mqtt.createMqttAdapter({connect: () => client});
    const connection = {host: 'broker.local', port: 1883, topic_prefix: 'test/switch'};
    const topic = 'test/switch/heartbeat';
    // 先把连接建起来（message 监听在 clientFor 里挂），再让设备说话。
    assert.equal((await adapter.probe(connection)).ok, true);
    // 同毫秒：先状态帧（带 ports），紧接着只带 ack_msg_id 的回执帧。
    const at = Date.now();
    client.emit('message', topic, Buffer.from(JSON.stringify({data: {ports: {in: 'ant4'}}})));
    client.emit('message', topic, Buffer.from(JSON.stringify({data: {ack_msg_id: 'm-1'}})));

    /* 只保留最后一条时，这里拿到的是 ack-only 帧 → 无 ports → absent，
     * 回读只能等下一拍心跳。按主题留多帧后必须挑到带 ports 的那一条。 */
    const read = await adapter.read(connection, {topic, since: at - 5, path: 'data.ports', timeoutMs: 200});
    assert.equal(read.ok, true, read.error);
    assert.deepEqual(JSON.parse(read.raw).data.ports, {in: 'ant4'});

    // since 语义不变：消费过的那一帧（含同毫秒的两条）不能再当新上报。
    const again = await adapter.read(connection, {topic, since: read.at, path: 'data.ports', timeoutMs: 120});
    assert.equal(again.ok, false);
    assert.equal(again.error, 'transport-timeout');
    adapter.closeAll();
});

test('missing ACK is reported as delivered-unverified, not as a send failure', async () => {
    const mqtt = {
        calls: [],
        async subscribe() { return () => {}; },
        async send(connection, request) {
            this.calls.push({connection, request});
            return {ok: true};
        },
        async read() { return {ok: false}; },
        close() {}
    };
    registry.setAdapters({mqtt});
    const preset = presets.apply({
        protocol: 'mqtt', preset: 'dx-json-switch',
        connection: {host: 'broker.local', port: 1883, topic_prefix: 'test/switch'}
    }, {deviceId: 'sw-9'});
    assert.equal(preset.ok, true, preset.error);
    // 现场设备不回 heartbeat：把等待压到 20ms，验证「已发出但无回执」的语义。
    preset.value.ack.timeout_ms = 20;
    const device = deviceOf('sw-9', 'switch', preset.value);

    const sent = await kernel.execute({device, action: 'select', args: {outlet: 3}});
    assert.equal(sent.ok, true, sent.error);
    assert.equal(sent.dispatched, true);
    assert.equal(sent.ack, false);
    assert.equal(sent.warning, 'ack-timeout');
    assert.equal(mqtt.calls.length, 1);
    assert.equal(mqtt.calls[0].request.topic, 'test/switch/command');
    registry.resetForTests();
});

test('publish failure stays a hard error even when ACK is configured', async () => {
    const mqtt = {
        async subscribe() { return () => {}; },
        async send() { return {ok: false, error: 'transport-connect'}; },
        async read() { return {ok: false}; },
        close() {}
    };
    registry.setAdapters({mqtt});
    const preset = presets.apply({
        protocol: 'mqtt', preset: 'dx-json-switch',
        connection: {host: 'broker.local', port: 1883, topic_prefix: 'test/switch'}
    }, {deviceId: 'sw-10'});
    preset.value.ack.timeout_ms = 20;
    const device = deviceOf('sw-10', 'switch', preset.value);

    const sent = await kernel.execute({device, action: 'select', args: {outlet: 3}});
    assert.equal(sent.ok, false);
    assert.equal(sent.error, 'transport-connect');
    registry.resetForTests();
});

test('the kernel writes Modbus registers with the configured byte order', async () => {
    const tcp = fakeAdapter(() => ({ok: true, bytes: modbus.mbap(Buffer.from([16, 0, 0, 0, 2]), 1, 1)}));
    registry.setAdapters({tcp});
    const device = deviceOf('m1', 'swr', {
        protocol: 'modbus-tcp',
        connection: {host: '10.0.0.5', port: 502, unit_id: 1, byte_order: 'CDAB'},
        fields: [{id: 'limit', data_type: 'u32', writable: true, write: {fc: 6, addr: 100}}],
        commands: [{id: 'set_limit', bindings: [{field: 'limit', value: 0x12345678}]}]
    });
    const result = await kernel.execute({device, action: 'set_limit', args: {}});
    assert.equal(result.ok, true, result.error);
    // 32 位值写 FC6 会截断，内核自动升级成 FC16 写两个寄存器。
    const sent = tcp.calls[0].request.bytes;
    const transactionId = sent.readUInt16BE(0);
    const parsed = modbus.parseTcpResponse(sent);
    assert.equal(parsed.ok, true);
    assert.ok(transactionId > 0);
    assert.equal(parsed.pdu[0], 16);
    // CDAB：C D 在前（低字），寄存器 0 是 0x5678、寄存器 1 是 0x1234。
    assert.equal(parsed.pdu.readUInt16BE(6), 0x5678);
    assert.equal(parsed.pdu.readUInt16BE(8), 0x1234);
});

test('the kernel reads fields back over MQTT and Modbus', async () => {
    const mqtt = fakeAdapter({ok: true, raw: '{"data":{"swr":1.8,"freq_hz":14074000}}'});
    registry.setAdapters({mqtt});
    const swr = deviceOf('s1', 'swr', {
        protocol: 'mqtt',
        connection: {host: 'broker.local', topic_prefix: 'swr/device/s1'},
        fields: [
            {id: 'swr', data_type: 'f32', read: {state_topic: 'heartbeat', json_path: 'data.swr'}},
            {id: 'freq', data_type: 'u32', read: {state_topic: 'heartbeat', json_path: 'data.freq_hz'}}
        ],
        presence: {mode: 'lwt'}
    });
    const read = await kernel.read({device: swr});
    assert.equal(read.ok, true);
    assert.equal(read.values.swr, 1.8);
    assert.equal(read.values.freq, 14074000);

    const tcp = fakeAdapter(() => ({
        ok: true,
        bytes: modbus.mbap(Buffer.from([3, 2, 0x00, 0x64]), 1, 1)
    }));
    registry.setAdapters({tcp});
    const analog = deviceOf('s2', 'swr', {
        protocol: 'modbus-tcp',
        connection: {host: '10.0.0.5', port: 502},
        fields: [{id: 'swr', data_type: 'u16', scale: 10, read: {fc: 3, addr: 200, count: 1}}]
    });
    const scaled = await kernel.read({device: analog});
    assert.equal(scaled.ok, true);
    assert.equal(scaled.values.swr, 10, '100 / 10');
});

test('probe only reports connectivity and never writes', async () => {
    const tcp = fakeAdapter({ok: true, raw: ''});
    registry.setAdapters({tcp});
    const device = deviceOf('s3', 'swr', {
        protocol: 'tcp',
        connection: {host: '10.0.0.7', port: 9000},
        fields: []
    });
    const result = await kernel.probe({device});
    assert.equal(result.ok, true);
    assert.equal(tcp.calls.length, 0, 'probe 不应发出任何请求');
});

test('service probeAccess answers with a latency instead of throwing', async () => {
    /* 真机回归：started 变量漏定义会让「测试连接」直接 ReferenceError，
     * flow 的 function 节点抛错后不发响应，浏览器只能等到超时。 */
    registry.setAdapters({tcp: fakeAdapter({ok: true, raw: 'PONG'})});
    const device = deviceOf('p1', 'swr', {
        protocol: 'tcp',
        connection: {host: '10.0.0.9', port: 9000},
        fields: [{id: 'ping', data_type: 'string', read: {frame: 'PING'}}]
    });
    const result = await service.probeAccess([device], 'p1',
        {protocol: 'tcp', connection: {host: '10.0.0.9', port: 9000}},
        new Date('2026-06-01T00:00:00.000Z'));
    assert.equal(result.status, 200);
    assert.equal(result.payload.ok, true);
    assert.equal(Number.isFinite(result.payload.latency_ms), true,
        'latency_ms must be a number, got ' + JSON.stringify(result.payload));
    assert.equal(result.payload.latency_ms >= 0, true);

    const missing = await service.probeAccess([device], 'nope', {}, new Date());
    assert.equal(missing.status, 404);
    assert.equal(missing.payload.error, 'unknown-device');
});

/* ----------------------------------------------------------------- 轮询 */

test('polling skips report-only devices and keeps old values while offline', async () => {
    const global = makeContext();
    let mode = 'ok';
    const mqtt = fakeAdapter(() => (mode === 'ok'
        ? {ok: true, raw: '{"data":{"swr":1.2}}'}
        : {ok: false, error: 'transport-timeout'}));
    registry.setAdapters({mqtt});
    const reporting = deviceOf('r1', 'swr', {
        protocol: 'mqtt', connection: {host: 'h', poll_interval_ms: 200},
        fields: [{id: 'swr', data_type: 'f32', read: {state_topic: 'heartbeat', json_path: 'data.swr'}}],
        presence: {mode: 'lwt'}
    });
    const reportOnly = deviceOf('r2', 'swr', {
        protocol: 'mqtt', connection: {host: 'h'},
        fields: [{id: 'state', data_type: 'string'}], presence: {mode: 'lwt'}
    });
    const start = new Date('2026-05-01T00:00:00.000Z');
    const first = await poll.pollCustoms(global, [reporting, reportOnly], start);
    assert.equal(first.polled, 1);
    const entry = global.get('deviceRuntime')['r1'];
    assert.equal(entry.custom.online, true);
    assert.equal(entry.custom.values.swr, 1.2);
    // 纯上报设备不轮询：字段表里没有 read 就没有请求。
    assert.equal(global.get('deviceRuntime').r2, undefined);

    mode = 'fail';
    const later = new Date(start.getTime() + 1000);
    await poll.pollCustoms(global, [reporting, reportOnly], later);
    const afterOne = global.get('deviceRuntime').r1;
    assert.equal(afterOne.custom.online, true, '一次失败还不算离线');
    assert.equal(afterOne.custom.stale, true);
    assert.equal(afterOne.custom.values.swr, 1.2, '旧值保留，读数断了不等于读数消失');
    assert.equal(afterOne.comm_error, 'transport-timeout');

    await poll.pollCustoms(global, [reporting], new Date(start.getTime() + 2000));
    await poll.pollCustoms(global, [reporting], new Date(start.getTime() + 3000));
    assert.equal(global.get('deviceRuntime').r1.custom.online, false, '连续三次失败判离线');
});

test('polling uses the frame time, not the poll time, for presence', async () => {
    const global = makeContext();
    const start = new Date('2026-05-01T00:00:00.000Z');
    // 适配器每次都报「这一帧是 start 时刻到的」：等价于 broker 断开后只剩一条旧缓存。
    const mqtt = fakeAdapter(() => ({ok: true, raw: '{"data":{"swr":1}}', at: start.getTime()}));
    registry.setAdapters({mqtt});
    const device = deviceOf('r4', 'swr', {
        protocol: 'mqtt', connection: {host: 'h', poll_interval_ms: 200},
        fields: [{id: 'swr', data_type: 'f32', read: {state_topic: 'heartbeat', json_path: 'data.swr'}}],
        presence: {mode: 'lwt', stale_ms: 15000}
    });

    await poll.pollCustoms(global, [device], new Date(start.getTime() + 1000));
    const freshEntry = global.get('deviceRuntime').r4;
    assert.equal(freshEntry.custom.online, true);
    assert.equal(freshEntry.custom.last_report_ms, start.getTime(),
        '最近上报必须是帧时间，不能用本次轮询时间冒充');

    /* 60 秒后同一帧还在缓存里：不能靠「又轮询了一次」续命。 */
    await poll.pollCustoms(global, [device], new Date(start.getTime() + 60000));
    const staleEntry = global.get('deviceRuntime').r4;
    assert.equal(staleEntry.custom.online, false, '超过 presence.stale_ms 的旧帧判离线');
    assert.equal(staleEntry.custom.last_report_ms, start.getTime(), '最近上报不会往前跳');
    assert.equal(staleEntry.custom.stale, true);
});

test('polling honours the per-device interval', async () => {
    const global = makeContext();
    const mqtt = fakeAdapter({ok: true, raw: '{"data":{"swr":1}}'});
    registry.setAdapters({mqtt});
    const device = deviceOf('r3', 'swr', {
        protocol: 'mqtt', connection: {host: 'h', poll_interval_ms: 5000},
        fields: [{id: 'swr', data_type: 'f32', read: {state_topic: 'heartbeat', json_path: 'data.swr'}}],
        presence: {mode: 'poll'}
    });
    const start = new Date('2026-05-01T00:00:00.000Z');
    await poll.pollCustoms(global, [device], start);
    await poll.pollCustoms(global, [device], new Date(start.getTime() + 1000));
    assert.equal(mqtt.calls.length, 1, '间隔未到就不读');
    await poll.pollCustoms(global, [device], new Date(start.getTime() + 6000));
    assert.equal(mqtt.calls.length, 2);
});

test('a stalled device cannot delay the other devices in the same poll', async () => {
    const global = makeContext();
    let stalled = 0;
    /* 适配器故意不守 timeoutMs：模拟一条真的没有响应的链路，
     * 轮询必须靠自己的兜底超时放掉它，而不是让后面排队的设备一起等。 */
    registry.setAdapters({mqtt: {
        async send() { return {ok: true}; },
        async read(connection) {
            if (connection.host === 'dead') {
                await new Promise(resolve => setTimeout(resolve, 1200));
                stalled += 1;
                return {ok: false, error: 'transport-timeout'};
            }
            return {ok: true, raw: '{"data":{"swr":2}}'};
        },
        async subscribe() { return () => {}; },
        async probe() { return {ok: true}; },
        close() {}, closeAll() {}
    }});
    const dead = [];
    for (let index = 0; index < 9; index += 1) {
        dead.push(deviceOf('dead-' + index, 'swr', {
            protocol: 'mqtt', connection: {host: 'dead', poll_interval_ms: 500},
            fields: [{id: 'swr', data_type: 'f32', read: {state_topic: 'heartbeat', json_path: 'data.swr'}}],
            presence: {mode: 'poll'}
        }));
    }
    const healthy = deviceOf('alive', 'swr', {
        protocol: 'mqtt', connection: {host: 'h', poll_interval_ms: 5000},
        fields: [{id: 'swr', data_type: 'f32', read: {state_topic: 'heartbeat', json_path: 'data.swr'}}],
        presence: {mode: 'poll'}
    });
    const started = Date.now();
    const pending = poll.pollCustoms(global, dead.concat([healthy]), new Date(started));
    // 正常设备不该排在 9 台死设备后面：远早于它们的 3 秒挂起就要有读数。
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.equal(global.get('deviceRuntime').alive.custom.values.swr, 2,
        '一台设备超时不能把其它设备的口位/读数一起推迟');
    const result = await pending;
    assert.equal(result.polled, 1);
    assert.equal(result.errors.length, 9);
    assert.equal(stalled, 0, '兜底超时先放掉槽位，不等适配器自己醒来');
    assert.ok(Date.now() - started < 1200, '整轮不能等适配器自己醒来');
});

test('poll deadline follows the device interval and never exceeds the cap', () => {
    const fast = deviceOf('fast', 'swr', {
        protocol: 'mqtt', connection: {host: 'h', poll_interval_ms: 500},
        fields: [{id: 'swr', data_type: 'f32', read: {state_topic: 'heartbeat', json_path: 'data.swr'}}]
    });
    const slow = deviceOf('slow', 'swr', {
        protocol: 'mqtt', connection: {host: 'h', poll_interval_ms: 30000},
        fields: [{id: 'swr', data_type: 'f32', read: {state_topic: 'heartbeat', json_path: 'data.swr'}}]
    });
    assert.equal(poll.pollTimeoutOf(fast), poll.MIN_POLL_TIMEOUT_MS);
    assert.equal(poll.pollTimeoutOf(slow), poll.MAX_POLL_TIMEOUT_MS);
    assert.ok(poll.pollTimeoutOf(slow) < 30000, '单台超时永远短于它自己的轮询周期');
});

test('a slow poll cannot roll back a newer frame already recorded', async () => {
    const global = makeContext();
    const frameNew = Date.now();
    const frameOld = frameNew - 5000;
    /* 轮询本轮开始时的快照是旧口位；读到的又是更旧的一帧：
     * 合并必须以当前运行态为准，并且不许用旧帧把 ant4 退回 ant3。 */
    global.set('deviceRuntime', {
        sw: {custom: {values: {ports: {in: 'ant4'}}, last_frame_ms: frameNew, last_report_ms: frameNew}}
    });
    registry.setAdapters({mqtt: {
        async send() { return {ok: true}; },
        async read() {
            return {ok: true, raw: '{"data":{"ports":{"in":"ant3"}}}', at: frameOld};
        },
        async subscribe() { return () => {}; },
        async probe() { return {ok: true}; },
        close() {}, closeAll() {}
    }});
    const device = deviceOf('sw', 'switch', {
        protocol: 'mqtt', connection: {host: 'h'},
        fields: [{id: 'ports', data_type: 'json', read: {state_topic: 'heartbeat', json_path: 'data.ports'}}]
    });
    await poll.pollCustoms(global, [device], new Date(frameNew + 100));
    const entry = global.get('deviceRuntime').sw;
    assert.deepEqual(entry.custom.values.ports, {in: 'ant4'}, '旧帧不能把已确认的新口位覆盖回去');
    assert.equal(entry.custom.last_frame_ms, frameNew, '帧时间也不许回退');
});

test('a read budget caps the adapter timeout from the connection item', async () => {
    const seen = [];
    registry.setAdapters({mqtt: {
        async send() { return {ok: true}; },
        async read(connection, spec) {
            seen.push(spec.timeoutMs);
            await new Promise(resolve => setTimeout(resolve, Math.min(Number(spec.timeoutMs) || 0, 200)));
            return {ok: false, error: 'transport-timeout'};
        },
        async subscribe() { return () => {}; },
        async probe() { return {ok: true}; },
        close() {}, closeAll() {}
    }});
    const device = deviceOf('budget', 'swr', {
        protocol: 'mqtt', connection: {host: 'h', timeout_ms: 15000},
        fields: [{id: 'swr', data_type: 'f32', read: {state_topic: 'heartbeat', json_path: 'data.swr'}}]
    });
    const started = Date.now();
    const result = await kernel.read({device, values: {}, timeoutMs: 400});
    assert.equal(result.ok, false);
    assert.ok(seen.length >= 1 && seen[0] <= 400,
        '调用方给了 400ms 预算，不能按连接项的 15 秒去等，实际 ' + seen[0]);
    assert.ok(Date.now() - started < 1200, '一次读的时间要落在预算内');
});

/* -------------------------------------------------------------- service */

test('custom actions run through the command channel and reject out-of-range ports', async () => {
    const tcp = fakeAdapter(() => ({ok: true, raw: 'OK'}));
    registry.setAdapters({tcp});
    const rows = [
        rawRow('sw1', 'switch', {
            protocol: 'tcp', connection: {host: '10.0.0.8', port: 7000, encoding: 'ascii', terminator: 'CRLF'},
            fields: [{id: 'outlet', data_type: 'u8', writable: true}],
            commands: [{id: 'select', bindings: [{field: 'outlet', arg: 'outlet'}], frame: 'OUT {value};'}]
        }, {Brand: 'generic', model: 'relay-board', in_count: 1, out_count: 4})
    ];
    const global = makeContext();
    const now = new Date('2026-06-01T10:00:00.000Z');
    const headers = {'X-DX-Seat': 'OP-A', 'X-DX-Operator': 'Alice'};
    const ok = await service.handleCommand(global, rows, 'sw1',
        {command: 'custom', action: 'select', args: {outlet: 3}}, headers, now);
    assert.equal(ok.status, 202, JSON.stringify(ok.payload));
    assert.equal(ok.payload.dispatched, true);
    assert.equal(tcp.calls.length, 1);
    assert.equal(tcp.calls[0].request.bytes.toString('utf8'), 'OUT 3;\r\n');

    const outOfRange = await service.handleCommand(global, rows, 'sw1',
        {command: 'custom', action: 'select', args: {outlet: 9}}, headers, now);
    assert.equal(outOfRange.status, 400);
    assert.equal(outOfRange.payload.error, 'invalid-command-param');
    assert.match(outOfRange.sql[0], /INSERT INTO device_commands/);

    const unknown = await service.handleCommand(global, rows, 'sw1',
        {command: 'custom', action: 'nope'}, headers, now);
    assert.equal(unknown.payload.error, 'unknown-command');
});

test('a device switched to "no access" only records the operator action', async () => {
    const tcp = fakeAdapter(() => ({ok: true}));
    registry.setAdapters({tcp});
    const row = rawRow('sw2', 'switch', {
        protocol: 'tcp', connection: {host: '10.0.0.8', port: 7000},
        fields: [{id: 'outlet', data_type: 'u8', writable: true}],
        commands: [{id: 'select', bindings: [{field: 'outlet', arg: 'outlet'}], frame: 'OUT {value};'}]
    }, {in_count: 1, out_count: 4});
    row.access_method = 'none';
    row.access_json = '{}';
    const global = makeContext();
    const now = new Date('2026-06-01T10:00:00.000Z');
    const result = await service.handleCommand(global, [row], 'sw2',
        {command: 'custom', action: 'select', args: {outlet: 2}},
        {'X-DX-Seat': 'OP-A'}, now);
    // 不接入没有链路：custom 命令直接以 access-not-custom 拒绝。
    assert.equal(result.payload.error, 'access-not-custom');

    // 不接入的设备走普通指令时按手动处理：校验照做、下发跳过、结果直接落库。
    const rotator = {...row, id: 'rot-1', type: 'rotator', access_method: 'none', access_json: '{}',
        config_json: JSON.stringify({brand: 'yaesu', model: 'g-800dxa', host: '10.0.0.9', port: 4001})};
    const manual = await service.handleCommand(global, [rotator], 'rot-1',
        {command: 'rotate', azimuth: 45}, {'X-DX-Seat': 'OP-A'}, now);
    assert.equal(manual.status, 202, JSON.stringify(manual.payload));
    assert.equal(manual.payload.manual, true);
    assert.equal(manual.payload.dispatched, false);
    assert.equal(tcp.calls.length, 0);
});

test('supports metadata stays internal and Hamlib proxies expose stable numbers', () => {
    const catalog = vendor.catalog();
    // C1 实测更正：20001/20002 是凭印象造的编号，`rotctl -m 20001` 返回 Unknown rot num，
    // 已从型号表撤下（见 tests/hamlib-model-map.test.js）；有出处的是 601 GS-232A。
    assert.ok(catalog.entries.some(entry => entry.kind === 'rotator' && entry.hamlib_model === 601));
    assert.equal(catalog.entries.some(entry => entry.hamlib_model === 20001 || entry.hamlib_model === 20002), false,
        '没有实测出处的 hamlib 编号不得下发');
    assert.ok(catalog.entries.every(entry => vendor.SUPPORT_LEVELS.includes(entry.support_level)));
    assert.equal(catalog.amp_proxy.daemon, 'ampctld');
    assert.equal(catalog.amp_proxy.port, 4531);
    // GS-232B 是原生机型：本地 COM + hamlib 603 两个事实都要能查到。
    const gs232b = vendor.models.rotator.resolve('yaesu', 'gs-232b');
    assert.equal(gs232b.hamlib_model, 603);
    assert.equal(gs232b.link_access, undefined, '原生机型不强制 link_access=tcp');
    assert.ok(gs232b.fields.some(field => field.key === 'link_access'));
    assert.equal(vendor.daemonHint('rotator', {hamlib_model: 603}, 'COM5'), 'rotctld -m 603 -r COM5 -t 4533');
});
