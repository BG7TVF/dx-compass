'use strict';

/**
 * 设备字段矩阵门禁（docs/dev-sop.md 阶段 4 · T1/T4/T5/T8/T9/T10）。
 *
 * 存在的理由：本次事故（docs/incident-2026-12-16-device-settings.md）不是「某个字段写错」，
 * 而是**表单产出的字段与后端消费、与用户所选接入方式都不对账**。人眼看不出「HTTP 有串口」
 * 这种事，只有把这些单元格变成断言才不会再次跑偏。
 *
 * 因此本文件只做三件事：
 *   T1 / T9  —— 13 个设备类型的「接入方式取值域 / 是否产出接入模式」在前端矩阵、后端
 *               access.js、model.js、快照契约四处必须同表；
 *   T4 / T8  —— 协议 × 接入通道的连接项键集（含三条用户质问的直接答案）与分组可见性语义；
 *               以及界面确实以矩阵为唯一真值源（不出现第二份清单）。
 *   T5       —— 用户可见文案里不得残留写死的日志软件名（白名单见下）。
 *
 * 证据等级：E1（纯函数 + 后端真实调用 + 源码静态扫描）。界面渲染与真机链路由
 * docs/device-field-matrix.md §11 的阶段 6 验收补 E3/E4。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';

import * as matrix from '../public/shared/device-field-matrix.mjs';
import {renderConfigFields, renderFieldRow} from '../public/shared/field-table-render.mjs';

const require = createRequire(import.meta.url);
const access = require('../lib/devices/access.js');
const model = require('../lib/devices/model.js');
const service = require('../lib/devices/service.js');
const schema = require('../lib/devices/custom/schema.js');
/** 服务端下发的连接项取值域（B2）：界面矩阵必须能按它填出每一格的上限。 */
const CONTRACT = schema.connectionFieldContract();
const ampModels = require('../lib/devices/amp-models.js');
const rotatorModels = require('../lib/devices/rotator-models.js');
const switchModels = require('../lib/devices/switch-models.js');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const PAGE = 'public/js/pages/devices-page.mjs';
const SHARED = 'public/shared/device-field-matrix.mjs';

/** 取某个类型分支的源码片段：到下一个类型分支为止，避免把邻支的控件算进来。 */
function branch(source, marker) {
    const start = source.indexOf(marker);
    assert.notEqual(start, -1, `界面里找不到分支 ${marker}`);
    const next = source.indexOf('if (value.type ===', start + marker.length);
    return source.slice(start, next === -1 ? start + 3000 : next);
}

/* ---------------------------------------------------- D1：真实渲染产物（替代源码正则）
 *
 * config 区的格子自 D1 起由服务端字段表经 public/shared/field-table-render.mjs 产出，
 * 页面源码里不再有这些控件的字面量。继续用「源码里搜得到 name="cfg_xxx"」当门禁会假绿：
 * 表改一个字段，页面源码搜不到却仍能渲染出来；页面偷偷写回一格，源码搜得到却不再渲染。
 * 因此这里用**同一个渲染模块 + 同一份字段表**在 node 里产出真实 HTML，再对它断言。
 * 组合件（品牌/型号/协议选择器、电台身份控件）不在表里，仍按源码扫描。
 */
const FT = require('../lib/devices/field-tables.js');
const RENDER_SRC = fs.readFileSync(path.join(ROOT, 'public/shared/field-table-render.mjs'), 'utf8');
const RENDER_CODE = stripComments(RENDER_SRC);
const GROUP_ALLOWED = ['identity', 'physical', 'conn', 'vendor', 'custom', 'report'];

/**
 * 原厂类型里由「型号目录」决定候选值的格（品牌/型号/协议）：
 * 字段表登记了控件名却没登记候选值（协议候选来自型号表的 protocols），
 * 渲染模块无从产出，所以它们在页面上是组合件，按改造前的 markup 手写。
 */
function compositeRow(row) {
    return row.derived === 'vendor_catalog' && row.control;
}

/** 与页面 renderRows 同构的默认 ctx；t 直接回显键名，断言时按键名而非译文比对。 */
function renderCtx(extra) {
    return Object.assign({
        t: key => key,
        esc: text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
        values: {}, options: {}, widgets: {'camera-discover': '<div data-cam-discover="1"></div>'},
        literals: {}, defaults: {}, labelOverrides: {},
        requiredKeys: new Set(), activeKeys: null, manual: false
    }, extra || {});
}

/** 按表渲染某个类型的 config 区（activeKeys=null 即「表里没有型号覆盖」的默认口径）。 */
function renderType(type, extra) {
    return renderConfigFields(FT.fieldsFor(type), renderCtx(extra));
}

/** 表里应当产出的控件名：input 非 none、不是型号表专属格、不是事件钩子 widget（顺序即表序）。 */
function expectedControls(type) {
    return FT.fieldsFor(type)
        .filter(field => field.input !== 'none' && field.submit !== 'vendor-field' && field.input !== 'widget')
        .map(field => field.control)
        .filter(Boolean);
}

/* ==================================================== T1：类型 × 取值域全表 */

/** 矩阵 §3 的可执行副本 —— 这里是「期望值」，改动本表必须同时改文档并说明理由。 */
const EXPECTED_METHOD_OPTIONS = {
    radio: ['n1mm', 'hrd', 'dxlog', 'tr4w'],
    swr: ['none', 'custom'],
    tower: ['none', 'custom'],
    amp: ['none', 'vendor', 'custom'],
    rotator: ['none', 'vendor', 'custom'],
    switch: ['none', 'vendor', 'custom'],
    matrix: ['none', 'vendor', 'custom'],
    serial: [],
    camera: [],
    antenna: [],
    bpf: [],
    combiner: [],
    divider: [],
    tuner: [],
    notch: [],
    other: []
};

test('T1 接入方式取值域：13 类型逐格对齐矩阵 §3（swr/tower 无 vendor，无源件不产出）', () => {
    for (const type of Object.keys(EXPECTED_METHOD_OPTIONS)) {
        assert.deepEqual(matrix.methodOptions(type), EXPECTED_METHOD_OPTIONS[type],
            `methodOptions('${type}') 与矩阵 §3 不一致`);
    }
    // 大小写与空值健壮性：类型来源是数据库列，不能被格式差异绕过。
    assert.deepEqual(matrix.methodOptions('SWR'), ['none', 'custom']);
    assert.deepEqual(matrix.methodOptions(''), []);
    assert.deepEqual(matrix.methodOptions(undefined), []);
});

test('T1 接入模式：只有真的存在接入通道的类型才产出 auto/manual（问题 1 / U6）', () => {
    const expected = {
        swr: true, amp: true, rotator: true, tower: true, switch: true, matrix: true,
        radio: false, serial: false, camera: false, antenna: false, bpf: false,
        combiner: false, divider: false, other: false
    };
    for (const type of Object.keys(expected)) {
        assert.equal(matrix.hasAccessMode(type), expected[type], `hasAccessMode('${type}')`);
    }
    assert.deepEqual(matrix.ACCESS_MODE_TYPES.slice().sort(),
        Object.keys(expected).filter(key => expected[key]).sort());
});

test('T1 越界取值回落默认而不是原样透出（存量脏行不得把界面搞崩）', () => {
    assert.equal(matrix.resolveMethod('swr', 'vendor'), 'custom', 'swr 的 vendor 是死选项');
    assert.equal(matrix.resolveMethod('tower', 'vendor'), 'custom');
    assert.equal(matrix.resolveMethod('amp', 'n1mm'), 'vendor');
    assert.equal(matrix.resolveMethod('radio', 'custom'), 'n1mm');
    assert.equal(matrix.resolveMethod('rotator', ''), 'vendor');
    assert.equal(matrix.resolveMethod('swr', 'none'), 'none', '取值域内的值必须原样保留');
    assert.equal(matrix.resolveMethod('serial', 'vendor'), '', '不产出选择器的类型返回空');
});

test('T1 默认接入方式与 §3.3 一致：有型号表走 vendor，否则 custom', () => {
    assert.deepEqual(matrix.METHOD_DEFAULTS, {
        radio: 'n1mm', swr: 'custom', tower: 'custom',
        amp: 'vendor', rotator: 'vendor', switch: 'vendor', matrix: 'vendor'
    });
    for (const [type, value] of Object.entries(matrix.METHOD_DEFAULTS)) {
        assert.ok(matrix.methodOptions(type).includes(value), `${type} 的默认值必须在自己取值域内`);
        assert.equal(access.defaultMethod(type), value, `access.defaultMethod('${type}')`);
    }
});

/* ==================================== T9：后端与共享矩阵四处同源（防二次漂移） */

test('T9 后端 access.methodOptions 与前端共享矩阵同表', () => {
    for (const type of Object.keys(EXPECTED_METHOD_OPTIONS)) {
        assert.deepEqual(access.methodOptions(type), matrix.methodOptions(type),
            `access.methodOptions('${type}') 与 public/shared/device-field-matrix.mjs 不一致`);
        assert.deepEqual(access.supportedMethods(type), matrix.methodOptions(type),
            `access.supportedMethods('${type}')`);
    }
});

test('T9 model.supportsAccessMode 必须委托同一份取值域（serial/bpf/radio 已移除）', () => {
    for (const type of Object.keys(EXPECTED_METHOD_OPTIONS)) {
        assert.equal(model.supportsAccessMode(type), matrix.hasAccessMode(type),
            `supportsAccessMode('${type}') 与矩阵 §3 不一致`);
    }
});

test('T9 型号表 / 仅自定义 / 无接入方式三份名单前后端一致', () => {
    assert.deepEqual(access.VENDOR_CATALOG_TYPES.slice(), matrix.VENDOR_CATALOG_TYPES.slice());
    assert.deepEqual(access.CUSTOM_TYPES.slice(), matrix.CUSTOM_ONLY_TYPES.slice());
    assert.deepEqual(access.ACCESS_MODE_TYPES.slice(), matrix.ACCESS_MODE_TYPES.slice());
    // 名单之间不得重叠：一个类型只能属于一种接入形态。
    const overlap = matrix.VENDOR_CATALOG_TYPES.filter(type =>
        matrix.CUSTOM_ONLY_TYPES.includes(type) || matrix.NO_METHOD_TYPES.includes(type));
    assert.deepEqual(overlap, [], `类型归属重叠：${overlap.join(', ')}`);
    // 有型号表 ⇒ 后端 catalog 里真的有型号，否则 vendor 又是一个死选项（本次事故的原始形态）。
    const ampModels = require('../lib/devices/amp-models.js');
    const rotatorModels = require('../lib/devices/rotator-models.js');
    const switchModels = require('../lib/devices/switch-models.js');
    const models = (catalog, type) => (catalog.brands || []).flatMap(brand => (brand.models || [])
        .filter(item => !type || !item.type || item.type === type));
    const catalogs = {
        amp: models(ampModels.catalog()),
        rotator: models(rotatorModels.catalog()),
        switch: models(switchModels.catalog('switch'), 'switch'),
        matrix: models(switchModels.catalog('matrix'), 'matrix')
    };
    for (const type of matrix.VENDOR_CATALOG_TYPES) {
        assert.ok((catalogs[type] || []).length > 0, `${type} 提供 vendor 取值却没有任何原厂型号`);
    }
});

/* ================================== T10：快照契约与前端读取点对账（修 U2 机理） */

function makeContext(initial) {
    const store = Object.assign({}, initial || {});
    return {store, get(key) { return store[key]; }, set(key, value) { store[key] = value; }};
}

test('T10 快照 access 下发契约，且与共享矩阵同值', () => {
    const snapshot = service.snapshot(makeContext(), [], new Date('2026-12-16T12:00:00.000Z'));
    const contract = snapshot.access;
    assert.ok(contract, 'snapshot.access 缺失');
    for (const key of ['method_options', 'access_mode_types', 'vendor_catalog_types',
        'connection_fields', 'field_contract']) {
        assert.ok(Object.prototype.hasOwnProperty.call(contract, key), `snapshot.access.${key} 缺失`);
    }
    for (const type of Object.keys(EXPECTED_METHOD_OPTIONS)) {
        if (!matrix.methodOptions(type).length) {
            assert.equal(contract.method_options[type], undefined,
                `不产出接入方式的类型 ${type} 不应出现在 method_options`);
            continue;
        }
        assert.deepEqual(contract.method_options[type], matrix.methodOptions(type),
            `snapshot.access.method_options.${type}`);
    }
    assert.deepEqual(contract.access_mode_types.slice().sort(), matrix.ACCESS_MODE_TYPES.slice().sort());
    assert.deepEqual(contract.vendor_catalog_types.slice().sort(), matrix.VENDOR_CATALOG_TYPES.slice().sort());
    // 既有键一个没动（U2 是新增契约，不是替换契约）。
    for (const key of ['control_methods', 'radio_methods', 'protocols', 'protocol_defaults',
        'field_types', 'command_modes', 'presence_modes', 'presets', 'vendor', 'logger_sources', 'serial']) {
        assert.ok(Object.prototype.hasOwnProperty.call(contract, key), `既有契约 snapshot.access.${key} 丢失`);
    }
    // B2：两份取值域是真的随快照下发（不是只存在于源码里），且与 schema 导出的那份逐字相同。
    assert.deepEqual(contract.connection_fields, schema.connectionFieldContract(),
        'snapshot.access.connection_fields 与 schema.connectionFieldContract() 不同源');
    assert.deepEqual(contract.field_contract, schema.fieldContract(),
        'snapshot.access.field_contract 与 schema.fieldContract() 不同源');
    // 抽样：连接项的文本裁剪长度 / 秘钥标记 / 数值区间，以及字段编辑器的 id 长度。
    assert.equal(contract.connection_fields.password.maxlength, 300);
    assert.equal(contract.connection_fields.password.secret, true);
    assert.equal(contract.connection_fields.host.maxlength, 200);
    assert.equal(contract.connection_fields.baud.min, 300);
    assert.equal(contract.connection_fields.baud.max, 921600);
    assert.equal(contract.field_contract.id.maxlength, 32);
});

test('T10 前端只读快照契约，不再维护第二份类型/协议清单（U2 的机理）', () => {
    const page = read(PAGE);
    // 静态扫描只看代码：注释里「某某清单已删除」的说明不得被当成第二份清单命中。
    const code = stripComments(page);
    assert.match(page, /access\.method_options/, '前端未读取 method_options');
    // 接入模式不再是用户可选项，前端不得读取 access_mode_types 去产出那个下拉。
    assert.equal(code.includes('access_mode_types'), false, '前端仍按 access_mode_types 产出接入模式下拉');
    // 允许带缓存位（`?v=`）—— 模块裸导入无法被 index.html 的 ?v= 击穿，见 T12。
    assert.match(page, /from '\.\.\/\.\.\/shared\/device-field-matrix\.mjs(\?v=[\d.]+)?'/, '前端未 import 共享矩阵');
    // 第二份清单一旦出现，就会重演「界面一套、后端一套」。
    assert.equal(code.includes('ACCESS_METHOD_TYPES'), false, '前端仍有自己的类型清单 ACCESS_METHOD_TYPES');
    assert.equal(code.includes('ACCESS_METHOD_DEFAULTS'), false, '前端仍有自己的默认值清单 ACCESS_METHOD_DEFAULTS');
    assert.match(code, /\bCUSTOM_PROTOCOLS\b/, '前端兜底未使用共享矩阵的协议清单');
    assert.equal(/\[\s*'modbus-tcp'\s*,\s*'modbus-rtu'/.test(code), false, '前端自己列了协议清单');
    assert.doesNotMatch(code, /\[\s*'none'\s*,\s*'vendor'\s*,\s*'custom'\s*\]/, '前端自己列了接入方式清单');
});

/* ============================ T4：协议 × 接入通道 → 连接项键集（问题 5.1/5.2） */

const SERIAL_KEYS = ['serial_port', 'baud', 'data_bits', 'stop_bits', 'parity'];
const NET_KEYS = ['host', 'port'];

/** 用户三条质问的直接答案，任何一条失败都说明「协议区不随协议裁剪」复发。 */
test('T4 硬断言：HTTP 不长串口项、modbus-tcp 不长串口项、modbus-rtu 走本机不长 IP/端口', () => {
    for (const via of ['serial_server', 'local']) {
        const http = matrix.customConnectionFields('http', via, CONTRACT).map(item => item.key);
        for (const banned of NET_KEYS.concat(SERIAL_KEYS, ['unit_id', 'byte_order', 'via'])) {
            assert.equal(http.includes(banned), false, `http(via=${via}) 产出了 ${banned}`);
        }
        assert.ok(http.includes('url'), 'http 必须产出 base url');

        const tcpModbus = matrix.customConnectionFields('modbus-tcp', via, CONTRACT).map(item => item.key);
        for (const banned of SERIAL_KEYS.concat(['via', 'serial_device_id', 'encoding', 'terminator'])) {
            assert.equal(tcpModbus.includes(banned), false, `modbus-tcp(via=${via}) 产出了 ${banned}`);
        }
        assert.ok(tcpModbus.includes('host') && tcpModbus.includes('port'), 'modbus-tcp 必须产出 host/port');
    }

    const local = matrix.customConnectionFields('modbus-rtu', 'local', CONTRACT).map(item => item.key);
    for (const banned of NET_KEYS.concat(['serial_device_id'])) {
        assert.equal(local.includes(banned), false, `modbus-rtu via=local 产出了 ${banned}`);
    }
    assert.ok(local.includes('serial_port'), 'modbus-rtu via=local 必须产出本机串口');
});

test('T4 串口项只在有串口形态的协议上出现，且本机串口与网络互斥', () => {
    for (const protocol of matrix.CUSTOM_PROTOCOLS) {
        const serialCapable = matrix.SERIAL_CAPABLE_PROTOCOLS.includes(protocol);
        const net = matrix.customConnectionFields(protocol, 'serial_server', CONTRACT).map(item => item.key);
        const local = matrix.customConnectionFields(protocol, 'local', CONTRACT).map(item => item.key);
        assert.equal(local.includes('serial_port'), serialCapable, `${protocol} via=local 的 serial_port`);
        assert.equal(net.includes('serial_port'), false, `${protocol} via=serial_server 不该有 serial_port`);
        if (serialCapable) {
            // 走本机就不再要网络地址；走串口服务器就不该出现本机串口号。
            assert.equal(local.includes('host'), false, `${protocol} via=local 仍有 host`);
            assert.equal(local.includes('port'), false, `${protocol} via=local 仍有 port`);
            assert.equal(net.includes('serial_port'), false, `${protocol} via=serial_server 仍有 serial_port`);
        } else {
            // 无串口形态的协议：via 传什么都不该改变键集（modbus-tcp/mqtt/http 只有一种形态）。
            assert.deepEqual(local, net, `${protocol} 不应受 via 影响`);
        }
    }
});

test('T4 描述符自洽：name 前缀、必填来自 req、端口标签按协议取键、秘钥项标 secret', () => {
    for (const protocol of matrix.CUSTOM_PROTOCOLS) {
        for (const via of ['serial_server', 'local']) {
            for (const field of matrix.customConnectionFields(protocol, via, CONTRACT)) {
                assert.equal(field.name, 'custom_conn_' + field.key, `${protocol}/${field.key} 的 name`);
                assert.ok(field.label, `${protocol}/${field.key} 缺 label 键`);
                assert.equal(typeof field.required, 'boolean');
                if (field.key === 'port') {
                    assert.equal(field.label, matrix.portLabelKey(protocol), '端口标签未走 portLabelKey');
                    if (protocol !== 'http') {
                        // U3：modbus/mqtt/tcp/udp/串口服务器的端口都各有专名键，
                        // 不得再落回被 rotctld 厂商表占用的通用 dev.config.port。
                        assert.notEqual(field.label, 'dev.config.port',
                            `${protocol} 的端口标签仍复用通用键`);
                    }
                }
                if (field.input === 'select') assert.ok(Array.isArray(field.options) && field.options.length,
                    `${protocol}/${field.key} select 没有候选值`);
                if (field.secret) assert.ok(['password', 'token'].includes(field.key), `${field.key} 不该标 secret`);
            }
        }
    }
    // U3：五种端口各有专名键，杜绝「rotctld 端口」出现在 HTTP/串口服务器表单上。
    const labels = ['modbus-tcp', 'modbus-rtu', 'mqtt', 'tcp', 'udp', 'serial-server'].map(matrix.portLabelKey);
    assert.deepEqual(labels, ['dev.config.modbusPort', 'dev.config.modbusPort', 'dev.config.mqttPort',
        'dev.config.tcpPort', 'dev.config.udpPort', 'dev.config.serialServerPort']);
});

test('T4 未知协议回落而不是抛错（后端取值域是协议真值源，前端只做兜底）', () => {
    assert.deepEqual(matrix.customConnectionFields('rotctld', 'serial_server', CONTRACT).map(item => item.key),
        matrix.customConnectionFields('modbus-tcp', 'serial_server', CONTRACT).map(item => item.key));
    assert.deepEqual(matrix.CUSTOM_PROTOCOLS.slice(), schema.PROTOCOLS.slice(),
        '前端协议清单与 lib/devices/custom/schema.js 不一致');
});

/** 每个 UI 产出的键，后端 schema 必须真的收下（否则用户填了被静默丢弃 = 本次事故的翻版）。 */
test('T4 连接项前后端闭环：界面能填的，后端 normalizeConnection 一定收得到', () => {
    const VALUES = {
        url: 'http://10.0.0.5:8080', host: '10.0.0.5', port: 5020, via: 'serial_server',
        serial_port: 'COM3', serial_device_id: 'dev-1', baud: 9600, data_bits: 8, stop_bits: 1,
        parity: 'none', encoding: 'ascii', terminator: 'CR', unit_id: 3, byte_order: 'ABCD',
        word_order: 'big', max_read_registers: 100, inter_frame_ms: 40, topic_prefix: 'custom/dev/state',
        client_id: 'dx-compass', username: 'u', password: 'p', state_topic: 'custom/dev/state',
        status_topic: 'custom/dev/status', qos: 1, retain: true, keepalive: 60, presence: 'lwt',
        tls: false, auth: 'basic', token: 't', method: 'GET', poll_path: '/api/state',
        verify_tls: true, reconnect_ms: 3000, local_port: 0, expect_reply: true, timeout_ms: 1500,
        retries: 1, poll_interval_ms: 1000
    };
    for (const protocol of matrix.CUSTOM_PROTOCOLS) {
        for (const via of ['serial_server', 'local']) {
            const fields = matrix.customConnectionFields(protocol, via, CONTRACT);
            const raw = {};
            for (const field of fields) {
                if (field.key === 'via') raw.via = via; else raw[field.key] = VALUES[field.key];
            }
            const result = schema.normalizeConnection(protocol, raw);
            assert.equal(result.ok, true,
                `${protocol}/${via} 的界面连接项被后端拒绝：${result.error} ${result.detail || ''}`);
            for (const field of fields) {
                if (field.key === 'via' && !raw.via) continue;
                assert.notEqual(result.connection[field.key], undefined,
                    `${protocol}/${via}：界面产出 ${field.key}，后端 normalizeConnection 丢弃了它`);
            }
        }
    }
});

/* ======================================== T8：分组语义与「不产出 DOM」的门禁 */

test('T8 分组可见性真值表（§2）：只看接入方式，mode 维度已删除不得影响任何一格', () => {
    const ctxs = [
        {method: '', mode: 'auto'}, {method: 'none', mode: 'auto'}, {method: 'none', mode: 'manual'},
        {method: 'vendor', mode: 'auto'}, {method: 'vendor', mode: 'manual'},
        {method: 'custom', mode: 'auto'}, {method: 'custom', mode: 'manual'},
        {method: 'n1mm', mode: 'auto'}
    ];
    /* conn / report 同进同退：只有真的建链路（原厂、自定义）才产出连接项与入站上报项。
     * 「手动」不再是独立一维（= none），所以 vendor+manual 与 vendor+auto 必须同格；
     * 电台的 n1mm 是报文来源，不在控制链路取值域内，两组都不产出。 */
    const expected = {
        identity: [true, true, true, true, true, true, true, true],
        physical: [true, true, true, true, true, true, true, true],
        conn: [false, false, false, true, true, true, true, false],
        report: [false, false, false, true, true, true, true, false],
        vendor: [false, false, false, true, true, false, false, false],
        custom: [false, false, false, false, false, true, true, false]
    };
    for (const [group, want] of Object.entries(expected)) {
        ctxs.forEach((ctx, index) => {
            assert.equal(matrix.groupVisible(group, ctx), want[index],
                `groupVisible('${group}', method=${ctx.method} mode=${ctx.mode}) 第 ${index} 格`);
        });
    }
    assert.equal(matrix.groupVisible('unknown', {method: 'custom', mode: 'auto'}), false,
        '未知分组必须默认不产出，而不是默认显示');
});

test('T8 界面标注的分组只允许矩阵里的六个值，且确实交给 pruneFieldGroups 剔除', () => {
    const page = read(PAGE);
    // 分组标注有两处来源：页面里的组合件（品牌/型号/协议/身份）与渲染模块按表产出的格子。
    // 只数页面字面量会在 D1 之后假红（格子已不在源码里），只数渲染产物又测不到组合件漏标。
    const rendered = FT.FIELD_TABLE_TYPES
        .map(type => renderType(type, {activeKeys: null}).html).join('');
    const groups = Array.from((page + rendered).matchAll(/data-group="([a-z]+)"/g)).map(hit => hit[1]);
    assert.ok(groups.length >= 40, `界面标注的分组过少（${groups.length}），可能漏标回退到全显`);
    const illegal = Array.from(new Set(groups)).filter(item => !GROUP_ALLOWED.includes(item));
    assert.deepEqual(illegal, [], `界面出现了矩阵外的分组：${illegal.join(', ')}`);
    assert.match(page, /configFields\(value, ctx\)[\s\S]{0,200}pruneFieldGroups/,
        'configFields 未走「不产出 DOM」的剔除路径');
    assert.match(page, /querySelectorAll\('\[data-group\]'\)|querySelectorAll\("\[data-group\]"\)/,
        'pruneFieldGroups 未按 data-group 摘除节点');
});

test('T8 无消费者的字段不得出现在界面上（问题 4 / U5）', () => {
    const code = stripComments(read(PAGE));
    assert.equal(code.includes('custom_notes'), false, '界面仍产出无人消费的备注字段（问题 4）');
    // swr 的 config.port 在 lib 内零消费者（§5 已查实）：字段表把它登记成 input='none'，
    // 渲染模块必须真的不产出这一格，否则驻波表又会多出一个没人读的端口输入框。
    const swr = renderType('swr').html;
    assert.equal(swr.includes('name="cfg_port"'), false, '驻波表仍产出端口输入框');
    assert.match(swr, /dev\.config\.reportHost/, '驻波表上报地址未改用域内标签（U4）');
    assert.match(swr, /name="cfg_host"/, '驻波表连上报地址都不产出了');
    // 摄像头品牌/型号无消费者（§8）：表里没登记，渲染产物里就不该出现，页面也不该再手写。
    const camera = renderType('camera').html;
    for (const control of ['cfg_brand', 'cfg_amp_brand', 'cfg_model']) {
        assert.equal(camera.includes(`name="${control}"`), false, `摄像头仍产出 ${control}`);
        assert.equal(swr.includes(`name="${control}"`), false, `驻波表仍产出 ${control}`);
    }
});

test('T8 电台不再产出 auto/manual，且身份字段落在 access.identity', () => {
    const page = read(PAGE);
    // 电台的报文来源与接入方式共用同一个 access_method 控件（见 T13），
    // 这里确认该控件按类型取值域产出，不允许再长出一个只给 radio 的第二控件。
    assert.match(page, /const methodSelect = methods\.length/, '接入方式下拉未按类型取值域产出');
    /* D1 之后电台的 config 格只剩表里登记的 seat，其余身份控件搬进 radioIdentityHtml：
     * 字段表登记的是 config_json 的键，而身份控件落库到 access_json.identity，
     * 把它们塞进 config 表等于造假登记表，所以这一段仍按源码扫描函数体。 */
    const start = page.indexOf('function radioIdentityHtml');
    assert.notEqual(start, -1, '电台身份控件已无归属（radioIdentityHtml 不存在）');
    const radioBranch = page.slice(start, start + 4000);
    assert.match(radioBranch, /name="radio_callsign"/, '电台身份覆盖控件缺失');
    assert.match(radioBranch, /source === 'n1mm'/, '电台序号未按来源收口（问题 2）');
    // config 区按表渲染后只剩 cfg_seat；computer/model 属身份段，不算 config 控件。
    const seatCell = renderType('radio', {values: {}}).html;
    assert.match(seatCell, /name="cfg_seat"/, '电台席位格未由字段表产出');
    assert.equal(seatCell.includes('name="cfg_computer"'), false, '身份控件混进了 config 字段表');
    // 双真值源消除：config.computer / config.model 不再入库，身份只走 access_json.identity，
    // radio 的 config 白名单只剩 seat。
    const radio = model.normalizeDevice({
        id: 'radio-cfg', type: 'radio', name: 'A rig',
        config: {computer: 'PC1', model: 'FTDX101', radio_nr: 3}
    }, {devices: []});
    assert.equal(radio.ok, true, radio.error);
    assert.equal(radio.device.config.computer, undefined, 'config.computer 仍在入库（双真值源未消除）');
    assert.equal(radio.device.config.model, undefined, 'config.model 仍在入库（双真值源未消除）');
    assert.equal(radio.device.config.radio_nr, undefined, 'config.radio_nr 仍在入库（问题 2）');
});

/* ============================================== T5：用户可见文案的中性化白名单 */

/** 剥掉注释后的代码；注释里提 N1MM 是允许的（协议名本身要写清楚）。 */
function stripComments(source) {
    return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

test('T5 设备页代码（非注释）里不再出现写死的日志软件名', () => {
    const code = stripComments(read(PAGE));
    const hits = code.split('\n').filter(line => /\bN1MM\b/.test(line));
    assert.deepEqual(hits, [], `设备页仍有写死 N1MM 的用户可见文案：\n${hits.join('\n')}`);
});

test('T5 i18n 的 dev.*/settings.* 文案只允许两种 N1MM 出现形态', () => {
    // 1) 报文来源的产品名选项本身（dev.logger.n1mm）；
    // 2) 同时列出四种来源的中性枚举文案（如 settings.field.n1mmPorts.label）。
    // 其余「等待 N1MM 报文」一类把单一软件写死成系统前提的文案，一律 fail（问题 3）。
    for (const file of ['public/js/i18n.js', 'public/js/i18n-gap.js']) {
        for (const line of read(file).split('\n')) {
            const hit = /^\s*'((?:dev|settings)\.[^']+)':/.exec(line);
            if (!hit || !/\bN1MM\b/.test(line)) continue;
            const key = hit[1];
            const enumeration = /HRD/.test(line) && /DXLog/.test(line);
            const productLabel = /^dev\.logger\./.test(key);
            assert.ok(enumeration || productLabel,
                `${file} 的 ${key} 把 N1MM 写死成系统前提：${line.trim()}`);
        }
    }
});

test('T8 共享矩阵是纯数据模块（不碰 DOM、不含样式），可被 node --test 直接断言', () => {
    const source = read(SHARED);
    for (const forbidden of ['document.', 'querySelector', 'display: none', 'window.']) {
        assert.equal(source.includes(forbidden), false, `共享矩阵出现了 ${forbidden}`);
    }
});

test('T5 rotctld 这类厂商协议名不得当作通用标签串用到别的设备族（U3）', () => {
    const zh = read('public/js/i18n.js');
    const portLine = /^\s*'dev\.config\.port':\s*'([^']*)',/gm.exec(zh);
    assert.ok(portLine, '找不到 dev.config.port');
    const values = zh.split('\n').filter(line => /^\s*'dev\.config\.(host|port)':/.test(line));
    for (const line of values) {
        assert.equal(/rotctld/.test(line), false, `通用键仍带厂商专名：${line.trim()}`);
    }
});

/* 接入方式只有一个下拉，且不存在第二个「自动/手动」控件：v0.4.11 那个叫「接入方式」的
 * 下拉给的就是自动/手动，其中「手动」== 今天的「不接入」，两者不是正交的两维。
 * 用户已验收的界面是「一个下拉三选（电台四选）」，多出一个控件等于把已验收的界面改掉。 */
test('T13 界面不得再产出「接入模式（自动/手动）」控件，也不得用 CSS 兜隐藏', () => {
    const css = read('public/css/devices.css');
    const code = stripComments(read(PAGE));
    assert.equal(/name=["']access_mode["']/.test(code), false, '界面仍产出 access_mode 控件');
    assert.equal(/name=["']access_mode["']/.test(css), false, 'devices.css 仍在隐藏 access_mode 控件');
    assert.equal(/\[data-method\]/.test(css), false, 'devices.css 仍用 CSS 隐藏接入模式控件');
    assert.equal(code.includes("'dev.form.accessMode'"), false, '界面仍引用已删除的接入模式文案键');
    // 唯一真值源：模式由接入方式派生，前后端共用同一函数。
    assert.equal(matrix.deriveAccessMode('none'), 'manual');
    assert.equal(matrix.deriveAccessMode('vendor'), 'auto');
    assert.equal(matrix.deriveAccessMode('custom'), 'auto');
    assert.equal(matrix.deriveAccessMode(''), 'auto');
    assert.equal(matrix.deriveAccessMode(undefined), 'auto');
    assert.ok(code.includes('deriveAccessMode('), '界面仍按 access_mode 判定手动，未由接入方式派生');
    assert.equal(/const ctx = \{[^}]*\bmode:/.test(code), false, '门控上下文仍携带 mode 维度');
});

/* 接入方式只有一个下拉：控制件三选、电台四选（报文来源折进同一控件，消除双真值源）。 */
test('T13 接入方式回原位单控件：控制件三选 + 电台四选，不再有第二个同名/同义控件', () => {
    const code = stripComments(read(PAGE));
    assert.equal((code.match(/<select name=["']access_method["']/g) || []).length, 1,
        'access_method 控件必须只有一个（多产出即双真值源）');
    assert.equal(code.includes('name="radio_source"'), false, '电台仍在另出一个报文来源控件');
    assert.equal(code.includes("'dev.form.loggerSource'"), false, '界面仍引用已删除的报文来源文案键');
    // 该控件必须落在「名称」之后——用户已验收的那一列位置。
    assert.match(read(PAGE), /name="name"[^\n]*<\/label>\s*\n\s*\$\{methodSelect\}/,
        '接入方式控件不在名称之后的原位');
    // 取值域完全来自共享矩阵 / 快照，界面不写死选项数。
    assert.match(code, /const methods = accessMethodsFor\(value\.type\)/);
    assert.match(code, /methods\.map\(item => `<option value="/, '接入方式选项未按取值域渲染');
});

/* 不接入（== 旧的手动）时除身份项外不产出任何接入设置项，靠「不产出 DOM」而非隐藏实现。 */
test('T13 不接入时 conn/report/vendor/custom 四组一律不产出 DOM', () => {
    for (const group of ['conn', 'report', 'vendor', 'custom']) {
        assert.equal(matrix.groupVisible(group, {method: 'none'}), false,
            `不接入仍产出 ${group} 组控件`);
    }
    for (const group of ['identity', 'physical']) {
        assert.equal(matrix.groupVisible(group, {method: 'none'}), true,
            `不接入把 ${group} 组也摘掉了（名称/波段无法维护）`);
    }
    // 有链路时 conn/report 一起恢复，杜绝「出上报项但后端 409」那对矛盾。
    for (const method of ['vendor', 'custom']) {
        assert.equal(matrix.groupVisible('report', {method}), true, `${method} 仍收不到上报项`);
        assert.equal(matrix.groupVisible('conn', {method}), true, `${method} 仍不产出连接项`);
    }
    /* mode 维度已从分组里删掉：传一个自相矛盾的 mode（原厂 + 手动）也不得改变结果，
     * 否则「界面出控件、后端 409 拒收」那对矛盾会随第二个下拉一起回来。 */
    for (const mode of ['manual', 'auto', '']) {
        assert.equal(matrix.groupVisible('conn', {method: 'vendor', mode}), true, `conn 仍被 mode=${mode} 左右`);
        assert.equal(matrix.groupVisible('report', {method: 'none', mode}), false, `report 仍被 mode=${mode} 左右`);
    }
    // 后端同样按 none 收口：409 的判定与界面一致（service.js / commands.js 走 isManual 口径）。
    assert.equal(access.forcesManual('none', 'tower'), true);
    assert.equal(access.forcesManual('custom', 'tower'), false);
});

/* E3 真机回归：改下拉后整张表单重画，分组门控与 CSS 类必须取下拉当前值（含草稿覆盖），
 * 不能读库里的旧值，否则控件显示一套、分组收起一套（事故 0a 的同一机理）。 */
test('T13 重画后接入方式的选中态与门控同源，取草稿覆盖而不是库里的旧值', () => {
    const code = stripComments(read(PAGE));
    assert.match(code,
        /const method = methods\.includes\(draft\.method\) \? draft\.method : accessMethodOf\(value\)/,
        '接入方式的 selected 未优先取草稿覆盖，重画后会弹回库里那份');
    assert.equal(code.includes('<option value="${esc(item)}"${item === value.access_method'), false,
        '仍按 value.access_method 渲染选中态，改下拉重画后分组与控件会自相矛盾');
    // manual 只能由 noAccess（== method==='none'）推出，不得再读 value.access_mode 决定分组。
    assert.match(code, /const manual = noAccess;/, '门控用的 manual 未与接入方式同源');
    assert.equal(code.includes('value.access_mode === '), false,
        '分组门控仍按 value.access_mode 判定，改下拉后 conn 组不会收起');
});

/* ============ T11：2026-12-16 十一条残留待拍板项的落地（§12.1 裁定表） */

// #2 divider：新建路径封死（不在可拖出枚举），但存量行必须仍能只读渲染。
test('T11 divider 已从可新增枚举摘除，但保留只读渲染链（§8 / 拍板 #2）', () => {
    const page = read(PAGE);
    const palette = page.match(/const PALETTE_TYPES = \[([^\]]*)\]/);
    assert.ok(palette, '找不到 PALETTE_TYPES 枚举');
    assert.equal(palette[1].includes("'divider'"), false, 'divider 仍可被拖出新建（§8 要求只能只读）');
    const badge = page.match(/const TYPE_BADGE = \{([\s\S]*?)\};/);
    assert.ok(badge && /divider:\s*'DV'/.test(badge[1]), 'TYPE_BADGE 丢了 divider，存量 divider 行会没有徽标');
    assert.ok(matrix.NO_METHOD_TYPES.includes('divider'), 'divider 必须仍在不产出接入方式的枚举里');
    assert.deepEqual(matrix.methodOptions('divider'), [], 'divider 仍会产出接入方式选择器');
    assert.equal(matrix.hasAccessMode('divider'), false, 'divider 仍会产出接入模式选择器');
    // 服务端类型表保留 divider —— 存量行读取不得报错（§12.1 #2 兼容口径）。
    const legacy = model.normalizeDevice({id: 'div-1', type: 'divider', name: '存量合路器'});
    assert.equal(legacy.ok, true, `存量 divider 行读取失败：${legacy.error}`);
    // i18n 主字典 zh + en 齐备，否则存量行显示成原始键。
    const i18n = read('public/js/i18n.js');
    assert.equal((i18n.match(/'dev\.type\.divider'/g) || []).length, 2,
        'dev.type.divider 必须在 zh 与 en 两个主字典块各有一次定义');
});

// #3 tower 六个继电器项：留在 conn，不得迁到 custom（翻案，理由见 §2.1）。
test('T11 tower 继电器六项归 conn 而非 custom：conn 按接入方式收口（§2.1 / 拍板 #3、#10）', () => {
    /* 拍板 #10 当初要求 conn 按 mode 收口，是为了让「手动」也能摘掉这六项。
     * 接入模式退成纯派生列后，手动 == method='none' 是同一条规则，mode 维度已从
     * groupVisible 删除（§12.1 #10 随之作废），收口改由 method 独立承担——
     * 结论不变：这六项仍归 conn，且 custom 组不看任何模式维度。 */
    assert.equal(matrix.groupVisible('custom', {method: 'custom'}), true,
        '前提失效：custom 组不再只看接入方式');
    assert.equal(matrix.groupVisible('conn', {method: 'none'}), false,
        '前提失效：不接入仍产出 conn，塔控六项无法摘除');
    assert.equal(matrix.groupVisible('conn', {method: 'none', mode: 'auto'}), false,
        'mode 维度未删除：none + auto 仍被翻成可见');
    assert.equal(matrix.groupVisible('conn', {method: 'custom', mode: 'manual'}), true,
        'mode 维度未删除：原厂/自定义 + 手动仍在左右 conn');
    /* 塔控六项的分组标注现在由字段表决定（§1.4 / D1）：断言真实渲染产物，
     * 而不是页面源码里的字面量——表里把 group 写错，源码扫描是看不见的。 */
    const towerHtml = renderType('tower').html;
    for (const name of ['cfg_relay_url', 'cfg_relay_token', 'cfg_pulse_ms',
        'cfg_up_channel', 'cfg_down_channel', 'cfg_limit_switch_type']) {
        const at = towerHtml.indexOf(`name="${name}"`);
        assert.notEqual(at, -1, `塔控渲染缺少 ${name}`);
        const head = towerHtml.slice(Math.max(0, at - 160), at);
        assert.match(head, /data-group="conn"/, `${name} 未标在 conn 组（手动态将无法摘除）`);
    }
    // 塔控格不得再由页面手写：页面里出现 cfg_pulse_ms 的字面量就是回退到第二份真值源。
    assert.equal(stripComments(read(PAGE)).includes('name="cfg_pulse_ms"'), false,
        '页面仍手写塔控格（config 区应全部由字段表渲染）');
});

// #4 优先天线取消勾选 = 显式清除，而不是"FormData 没带键"导致旧值粘住。
test('T11 cfg_preferred 取消勾选必须显式提交 false（U5 / 拍板 #5）', () => {
    const code = stripComments(read(PAGE));
    assert.match(code, /readFlag\(form, 'cfg_preferred'\)/, '仍按 FormData 判勾选，取消勾选不会清库');
    assert.equal(code.includes("if (data.get('cfg_preferred')) config.preferred = true"), false,
        '仍只在勾选时写 true（取消勾选后库里 preferred 永久粘住）');
    assert.match(code, /device\.config = formConfig\(data, type, form\)/, 'formConfig 未拿到 form，无法判定控件是否存在');
    // 服务端语义：false 走 delete，键不会落库；true 保留。
    const on = model.normalizeDevice(
        {id: 'an-on', type: 'antenna', name: 'A', bands: ['20m'], config: {preferred: true}});
    assert.equal(on.ok, true, on.error);
    assert.equal(on.device.config.preferred, true);
    const off = model.normalizeDevice(
        {id: 'an-off', type: 'antenna', name: 'A', bands: ['20m'], config: {preferred: false}});
    assert.equal(off.ok, true, off.error);
    assert.equal('preferred' in off.device.config, false, '服务端未把 preferred:false 收敛为清除');
});

// #8 品牌控件命名统一为 cfg_<type>_brand（amp 是唯一例外，纯界面侧键名）。
test('T11 amp 品牌控件改名 cfg_amp_brand，落库键仍是 config.brand（§12.1 #8）', () => {
    const code = stripComments(read(PAGE));
    assert.equal(/name="cfg_brand"/.test(code), false, '界面仍产出无设备族的 cfg_brand');
    assert.ok((code.match(/cfg_amp_brand/g) || []).length >= 3,
        'cfg_amp_brand 的渲染/提交/联动三处未同时改名');
    // 落库键仍是 config.brand（服务端白名单），改名只影响界面控件名。
    const src = read('lib/devices/model.js');
    const ampAllow = src.match(/const CONFIG_ALLOWED = \{([\s\S]*?)\n\};/);
    assert.ok(ampAllow, '找不到 CONFIG_ALLOWED');
    const ampLine = ampAllow[1].match(/\n\s*amp:\s*\[([^\]]*)\]/);
    assert.ok(ampLine && /'brand'/.test(ampLine[1]), '服务端 amp 白名单丢了 brand（落库键被误改）');
});

// #10 combiner 波段必须落 devices.bands 独立列；服务端对 combiner 强制非空。
test('T11 combiner 波段落库到 bands 列，前后端 BAND_TYPES 同表（§8 / 拍板 #4）', () => {
    assert.ok(matrix.BAND_TYPES.includes('combiner'), '共享矩阵的 BAND_TYPES 缺 combiner');
    const src = read('lib/devices/model.js');
    const backend = src.match(/const BAND_TYPES = \[([^\]]*)\]/);
    assert.ok(backend, '找不到后端 BAND_TYPES');
    const backendList = backend[1].split(',').map(item => item.trim().replace(/'/g, '')).filter(Boolean);
    assert.deepEqual(matrix.BAND_TYPES, backendList, '前后端波段类型表不同源');
    const page = read(PAGE);
    assert.match(page, /import \{[\s\S]*?BAND_TYPES[\s\S]*?\} from '\.\.\/\.\.\/shared\/device-field-matrix\.mjs(\?v=[\d.]+)?'/,
        '界面仍在自建波段类型表（第二真值源）');
    assert.equal(page.includes("const BAND_TYPES = ['"), false, '界面仍保留本地 BAND_TYPES 常量');
    assert.match(page, /device\.bands = checkedBands\(form\)/, '界面未按 BAND_TYPES 产出 bands 列');
    const ok = model.normalizeDevice({id: 'cb-1', type: 'combiner', name: '合路器', bands: ['20m', '15m']});
    assert.equal(ok.ok, true, ok.error);
    assert.deepEqual(ok.device.bands, ['20m', '15m'], 'combiner 波段未落 bands 列');
    const missing = model.normalizeDevice({id: 'cb-2', type: 'combiner', name: '合路器', bands: []});
    assert.equal(missing.ok, false, 'combiner 缺波段竟被接受');
    assert.equal(missing.error, 'combiner-band-required', `combiner 缺波段的错误码异常：${missing.error}`);
});

// #6 transport-not-configured 的文案口径必须覆盖全部触发点（不止"设备地址"）。
test('T11 dev.error.transport-not-configured 文案已按真实触发点改写，11 语言齐备（§9 / 拍板 #6）', () => {
    const main = read('public/js/i18n.js');
    assert.match(main, /'dev\.error\.transport-not-configured': '该设备尚未配置接入通道，无法下发命令'/,
        'zh 主字典仍是旧文案（触发点不止设备地址）');
    assert.match(main, /'dev\.error\.transport-not-configured': 'No access channel is configured/,
        'en 主字典仍是旧文案');
    assert.equal(main.includes("'未配置设备地址'"), false, '旧 zh 文案仍残留');
    assert.equal(main.includes("'Device address is not configured'"), false, '旧 en 文案仍残留');
    const gap = read('public/js/i18n-gap.js');
    assert.equal((gap.match(/"dev\.error\.transport-not-configured"/g) || []).length, 9,
        '回落语言缺口条目不足 9 个（须与 GAP_LANGS 同数）');
    assert.equal(gap.includes('Не настроен адрес устройства'), false, 'ru 仍是旧译文，未随主字典重生成');
    assert.match(gap, /не настроен канал доступа/, 'ru 未改成「接入通道」口径');
});

// #7 i18n 缺口生成器已入库，且不含任何环境口令。
test('T11 tools/i18n-gap-gen.mjs 已落库且无敏感串（§12.1 #7）', () => {
    const gen = read('tools/i18n-gap-gen.mjs');
    assert.ok(gen.includes("path.join(ROOT, 'public/js/i18n-gap.js')"), '生成器目标文件不是 i18n-gap.js');
    assert.ok(gen.includes("path.join(ROOT, 'public/js/i18n.js')"), '生成器主字典路径异常');
    assert.ok(gen.includes("process.argv.includes('--check')"), '生成器缺少 --check 干跑模式（SOP 3.4 要求先查再写）');
    for (const needle of ['dxctest', 'passwd', 'StrictHostKeyChecking', '103.82.54.63', 'BEGIN OPENSSH']) {
        assert.equal(gen.includes(needle), false, `生成器含环境相关串：${needle}`);
    }
});

// #11 回落链是「当前语言 → en → 原键」，不是「zh → en → 原键」（本条为翻案）。
test('T11 i18n 回落链 = 当前语言 → en → 原键（§12.1 #11 更正）', () => {
    const legacy = read('public/js/legacy-i18n.mjs');
    assert.match(legacy, /const fallback = i18n\.dictionary\('en'\) \|\| \{\};/, '旧 i18n 路径没有英文回落表');
    assert.match(legacy, /current\[key\] !== undefined \? current\[key\] : fallback\[key\]/, '旧 i18n 路径回落顺序异常');
    assert.match(legacy, /if \(value === undefined\) return key;/, '旧 i18n 路径未以原键收尾');
    const core = read('public/shared/core/i18n.mjs');
    assert.match(core, /fallback = 'en',/, '共享核心默认回落语言不是 en');
    assert.match(core, /let value = table\[key\];/, '共享核心先查当前语言表——顺序须为 当前 → 回落 → 原键');
    assert.match(core, /if \(value === undefined\) value = fallbackTable\[key\];/, '共享核心缺少回落表兜底');
    assert.match(core, /if \(value === undefined\) return key;/, '共享核心未以原键收尾');
    // 回落链不经过 zh，所以缺口表里不应出现 zh 串。
    assert.equal(read('public/js/i18n-gap.js').includes('未配置设备地址'), false,
        '缺口表回填了 zh 串（§12.1 #11 记录的现象）');
});

/* ============================ T14：`devices` 独立列字段登记表（B3，修 §12.1 #12） */

/**
 * `travel_timeout_sec` / `install_offset_deg` 这类不进 `config_json` 的列，
 * 此前只在 `model.js:30-31` 与界面里各写死一份类型清单，没有任何对账：
 * 加一个拥有行程超时的类型，两侧就会静默漂移。
 * 现在两侧必须来自同一张表，且界面真的按表产出控件。
 */

/** `devices` 表的真实列名（唯一能落库的独立列），从建表语句里取。 */
function deviceColumns() {
    const sql = read('lib/storage/devices-sql.js');
    const block = /CREATE TABLE IF NOT EXISTS devices \(([\s\S]*?)\);/.exec(sql);
    assert.ok(block, '找不到 devices 建表语句');
    return block[1].split('\n')
        .map(line => /^\s*([a-z_]+)\s+[A-Z]/.exec(line.trim()))
        .filter(Boolean)
        .map(match => match[1]);
}

test('T14.1 COL_FIELDS 每个键都是 devices 表的真实列，且分组/消费者/单位齐备', () => {
    const columns = deviceColumns();
    const groups = ['identity', 'physical', 'conn', 'vendor', 'custom', 'report'];
    for (const field of matrix.COL_FIELDS) {
        assert.ok(columns.includes(field.key), `${field.key} 不是 devices 表的列（store=col 却不落库）`);
        assert.ok(groups.includes(field.group), `${field.key} 分组越界：${field.group}`);
        assert.ok(field.consumers.length > 0, `${field.key} 填不出消费者，不得出现在界面上`);
        assert.ok(typeof field.label === 'string' && field.label.includes('.'),
            `${field.key} 的 label 必须是 i18n 键`);
        // label 写了就必须真存在于 zh 文案表里，否则界面渲染出的是键名本身（§12.1 #11 的同族病）。
        assert.ok(read('public/js/i18n.js').includes(`'${field.label}':`),
            `${field.key} 的 label ${field.label} 不在 i18n.js 里`);
        // editor 声明这一列在界面上怎么改：不登记就等于宣称由表单编辑，必须能取证。
        assert.ok(['form', 'canvas'].includes(field.editor),
            `${field.key} 的 editor 只能是 form / canvas（实际：${field.editor}）`);
        assert.ok(typeof field.unit === 'string', `${field.key} 缺单位声明`);
        assert.ok(field.showFor === null || Array.isArray(field.showFor),
            `${field.key} 的 showFor 只能是 null 或类型数组`);
        for (const type of field.showFor || []) {
            assert.ok(model.TYPE_PATTERN.test(type), `${field.key} 引用了非法类型名 ${type}`);
        }
    }
    // 每张表都要有出处：consumer 写成 `文件:行/说明`，防止退化成凭描述填空。
    const travel = matrix.COL_FIELDS.find(field => field.key === 'travel_timeout_sec');
    const offset = matrix.COL_FIELDS.find(field => field.key === 'install_offset_deg');
    assert.ok(travel && offset, 'B3 要求的两个独立列字段必须登记进矩阵');
    assert.ok(travel.consumers.some(item => /commands\.js|tower\.js|service\.js/.test(item)));
    assert.ok(offset.consumers.some(item => /ownership\.js/.test(item)));
});

test('T14.2 类型归属与后端 model.js 逐格同表（波段/偏移/行程三组常量不再各存副本）', () => {
    assert.deepEqual(matrix.BAND_TYPES, model.BAND_TYPES, 'BAND_TYPES 前后端不同表');
    assert.deepEqual(matrix.OFFSET_TYPES, model.OFFSET_TYPES, 'OFFSET_TYPES 前后端不同表');
    assert.deepEqual(matrix.TRAVEL_TYPES, model.TRAVEL_TYPES, 'TRAVEL_TYPES 前后端不同表');
    // 界面不得再自持这三组常量的第二份副本（§12.1 #12 的病根）。
    const page = read(PAGE);
    assert.equal(/^const\s+(BAND_TYPES|OFFSET_TYPES|TRAVEL_TYPES)\s*=\s*\[/m.test(page), false,
        '界面里还有独立的类型常量副本，说明它没有按共享矩阵产出控件');
    assert.match(page, /import\s*\{[\s\S]*?OFFSET_TYPES[\s\S]*?TRAVEL_TYPES[\s\S]*?\}\s*from\s*'\.\.\/\.\.\/shared\/device-field-matrix\.mjs/);
});

test('T14.3 按类型取列字段：每格的期望集合逐格写死', () => {
    const keysOfType = type => matrix.colFieldsFor(type).map(field => field.key);
    // 恒有：name / parent_id / notes；bands 只在波段类型；offset 只在天线；travel 只在塔与旋转器。
    // 顺序即 COL_FIELDS 的登记顺序，界面按它排控件。
    const base = ['name', 'parent_id', 'notes'];
    assert.deepEqual(keysOfType('radio'), base);
    assert.deepEqual(keysOfType('serial'), base);
    assert.deepEqual(keysOfType('camera'), base);
    assert.deepEqual(keysOfType('switch'), base);
    assert.deepEqual(keysOfType('matrix'), base);
    assert.deepEqual(keysOfType('swr'), base);
    assert.deepEqual(keysOfType('amp'), ['name', 'parent_id', 'bands', 'notes']);
    assert.deepEqual(keysOfType('bpf'), ['name', 'parent_id', 'bands', 'notes']);
    assert.deepEqual(keysOfType('combiner'), ['name', 'parent_id', 'bands', 'notes']);
    assert.deepEqual(keysOfType('antenna'),
        ['name', 'parent_id', 'bands', 'install_offset_deg', 'notes']);
    assert.deepEqual(keysOfType('tower'), ['name', 'parent_id', 'travel_timeout_sec', 'notes']);
    assert.deepEqual(keysOfType('rotator'), ['name', 'parent_id', 'travel_timeout_sec', 'notes']);
});

test('T14.4 必填口径与后端拒绝码一致：波段对 antenna/bpf/combiner 必填，其余不必填', () => {
    const bands = matrix.COL_FIELDS.find(field => field.key === 'bands');
    const modelSource = read('lib/devices/model.js');
    // 后端每一个 `xxx-band-required` 拒绝码，都必须在矩阵里被声明为该类型必填。
    const rejected = [...modelSource.matchAll(/'([a-z]+)-band-required'/g)].map(match => match[1]);
    assert.deepEqual([...new Set(rejected)].sort(), ['antenna', 'bpf', 'combiner']);
    for (const type of rejected) {
        assert.equal(matrix.colFieldRequired(bands, type), true,
            `后端对 ${type} 缺波段返回 400，界面却把它标成选填`);
    }
    for (const type of ['amp', 'tuner', 'notch']) {
        assert.equal(matrix.colFieldRequired(bands, type), false, `${type} 的波段不该变成必填`);
    }
    // name 恒必填；其余列字段一律选填（避免界面拦人而后端不拦）。
    assert.equal(matrix.colFieldRequired(matrix.COL_FIELDS.find(f => f.key === 'name'), 'amp'), true);
    for (const field of matrix.COL_FIELDS) {
        if (['name'].includes(field.key)) continue;
        if (field.key === 'bands') continue;
        assert.equal(matrix.colFieldRequired(field, field.showFor?.[0] || 'radio'), false,
            `${field.key} 在后端没有对应的必填拒绝码，界面不得拦人`);
    }
});

test('T14.5 数值边界与后端校验常量同值（矩阵写了就必须是后端真会用的数）', () => {
    const field = key => matrix.COL_FIELDS.find(item => item.key === key);
    assert.equal(field('name').limits.maxLen, 60);
    assert.equal(field('notes').limits.maxLen, 200);
    assert.equal(field('install_offset_deg').limits.min, 0);
    assert.equal(field('install_offset_deg').limits.max, 359);
    assert.equal(field('travel_timeout_sec').limits.min, 5);
    assert.equal(field('travel_timeout_sec').limits.max, 3600);
    assert.equal(field('travel_timeout_sec').limits.fallback, model.DEFAULT_TRAVEL_TIMEOUT_SEC);
    // 后端源码里的同值常量（改了后端忘了改表，这里就红）。
    const modelSource = read('lib/devices/model.js');
    assert.match(modelSource, /const MAX_NAME = 60;/);
    assert.match(modelSource, /const MAX_NOTES = 200;/);
    assert.match(modelSource, /const DEFAULT_TRAVEL_TIMEOUT_SEC = 120;/);
    assert.match(modelSource, /travel < 5 \|\| travel > 3600/);
});

test('T14.6 界面确实按表产出这些控件，且不再有写死的类型判断（DOM 级）', () => {
    const page = read(PAGE);
    /* COL_FIELDS 的类型归属只能来自共享矩阵：安装偏移此前在渲染处写死 `value.type === 'antenna'`、
     * 提交处写死 `type === 'antenna'`，行程超时此前用本地 TRAVEL_TYPES 常量，两侧都必须改为按表判定。
     * 但「整页不得出现 === 'antenna'」是错的断言 —— config_json 的字段（cfg_preferred / cfg_camera、
     * 节点角标的实际方位）本来就只属于天线，那些分支由 CONFIG_ALLOWED 管辖，不在 COL_FIELDS 范围内。
     * 因此按位置取证：只看产出这两个控件的那两处判定窗口。 */
    const code = stripComments(page);
    const windowBefore = (anchor, size) => {
        const at = code.indexOf(anchor);
        assert.notEqual(at, -1, `界面里找不到锚点 ${anchor}`);
        return code.slice(Math.max(0, at - size), at);
    };
    assert.equal(windowBefore('<input name="install_offset_deg"', 300).includes("=== 'antenna'"), false,
        '渲染安装偏移仍写死 === \'antenna\'（应改用 OFFSET_TYPES.includes）');
    assert.equal(windowBefore('device.install_offset_deg = offsetDeg', 300).includes("=== 'antenna'"), false,
        '提交安装偏移仍写死 === \'antenna\'（应改用 OFFSET_TYPES.includes）');
    // 类型常量必须是共享矩阵的导入，界面不得再自持副本。
    assert.equal(/^const (OFFSET|TRAVEL|BAND)_TYPES\s*=/m.test(page), false, '界面仍有本地类型常量副本');
    assert.match(page, /OFFSET_TYPES\.includes\(value\.type\)/);
    assert.match(page, /OFFSET_TYPES\.includes\(type\)/);
    assert.match(page, /TRAVEL_TYPES\.includes\(value\.type\)/);
    assert.match(page, /BAND_TYPES\.includes\(value\.type\)/);
    assert.match(page, /BAND_TYPES\.includes\(type\)/);
    // 控件名必须与表里的列名一字不差（提交体直接按 name 读键）；editor=canvas 的列不产出控件。
    for (const field of matrix.COL_FIELDS) {
        if (field.editor !== 'form') continue;
        /* notes 仍是矩阵里的列字段、也仍由服务端保存，但属性面板按需求不再产出备注输入框；
         * 因此这里反向取证：界面不得出现该控件，且提交侧必须在控件缺失时不写这个键。 */
        if (field.key === 'notes') {
            assert.equal(page.includes('name="notes"'), false, '属性面板已移除备注输入框');
            assert.match(page, /const notes = readInput\(data, 'notes'\);/);
            assert.match(page, /if \(notes !== null\) device\.notes = notes;/);
            continue;
        }
        assert.ok(new RegExp(`name="${field.key}"`).test(page), `界面没有产出 ${field.key} 控件`);
    }
    // canvas 编辑的列：界面只出只读说明，改值走连线保存，不得凭空多出一个可编辑控件。
    for (const field of matrix.COL_FIELDS.filter(item => item.editor === 'canvas')) {
        assert.equal(page.includes(`name="${field.key}"`), false,
            `${field.key} 由画布连线编辑，表单里不该出现同名控件`);
        /* 父节点由连线决定，属性面板里那条「父节点由连线决定 · （根节点）」摘要按需求去掉；
         * 其余 canvas 列仍保留只读说明。 */
        if (field.key === 'parent_id') {
            assert.equal(page.includes("t('dev.form.parentFixed')"), false,
                '属性面板已移除父节点摘要');
        } else {
            assert.match(page, new RegExp(`t\\('${field.label}'\\)`), `${field.key} 的只读说明没渲染`);
        }
        assert.match(page, new RegExp(`saveDevice\\(\\{id: childId, ${field.key}: parentId\\}\\)`),
            `${field.key} 没有连线保存路径`);
    }
    // 控件不产出时不得写键（否则一次保存就把库里的列清回 0）。
    assert.match(page, /const offsetDeg = readInput\(data, 'install_offset_deg'\);/);
    assert.match(page, /if \(travelSec !== null\) device\.travel_timeout_sec = travelSec;/);
});

/* 缓存击穿链：`index.html` 的 `main.mjs?v=` 只能 bust main.mjs 本身，
 * ES module 的裸导入是独立缓存键，所以页面模块必须自带 `?v=`，
 * 否则改了 devices-page.mjs 部署后浏览器仍在跑旧的那一份。 */
test('T12 模块链缓存位必须逐级递增（index.html → main.mjs → devices-page → 共享矩阵）', () => {
    const html = stripComments(read('public/index.html'));
    const main = stripComments(read('public/js/main.mjs'));
    const page = stripComments(read(PAGE));
    const vOf = (src, re) => {
        const m = src.match(re);
        assert.ok(m, `找不到版本位：${re}`);
        return m[1];
    };
    const htmlV = vOf(html, /js\/main\.mjs\?v=([\d.]+)/);
    const mainV = vOf(main, /pages\/devices-page\.mjs\?v=([\d.]+)/);
    const pageV = vOf(page, /shared\/device-field-matrix\.mjs\?v=([\d.]+)/);
    const semver = v => v.split('.').map(Number);
    const notOlder = (a, b) => {
        const x = semver(a), y = semver(b);
        for (let i = 0; i < 3; i += 1) {
            if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
        }
        return false;
    };
    // 共享矩阵是设备页的地基：它变则设备页缓存位必须一起变，设备页变则 main 必须一起变。
    assert.equal(notOlder(mainV, '2.4.5'), true, `devices-page 缓存位未递增：?v=${mainV}`);
    assert.equal(notOlder(pageV, '2.4.5'), true, `共享矩阵缓存位未递增：?v=${pageV}`);
    assert.equal(notOlder(htmlV, '2.4.5'), true, `index.html 的 main.mjs 缓存位未递增：?v=${htmlV}`);
    assert.equal(main.match(/\.\/pages\/devices-page\.mjs(?!\?v=)/), null,
        'main.mjs 仍有裸导入 devices-page（旧模块会被浏览器复用）');
});

/* ============ T15：12 类设备预置字段表（B1，docs §12.1 · 阶段 2） */

const fieldTables = require('../lib/devices/field-tables.js');

/** 探后端真校验器：该类型是否接受这个 config 取值（数字/长度/枚举一律走 normalizeConfig）。 */
function accepts(type, key, value) {
    return model.normalizeConfig({[key]: value}, {}, type).ok === true;
}

/**
 * 造一个「刚好 n 个字符」的合法取值：取流地址要先过 scheme 校验才轮到长度校验，
 * 直接塞 n 个裸字符会在 scheme 那一步就被拒，探到的就不是长度边界了。
 */
const URL_KEYS = {snapshot_url: 'https://', stream_url: 'rtsp://', relay_url: 'http://'};

function textOfLength(key, n) {
    const scheme = URL_KEYS[key];
    if (!scheme) return 'x'.repeat(n);
    return scheme + 'x'.repeat(Math.max(1, n - scheme.length));
}

/** 表里所有需要渲染的登记行（widget 不是 config 键，存量行界面不产出）。 */
function registeredFields(type) {
    return fieldTables.fieldsFor(type).filter(field => field.input !== 'widget' && field.key);
}

test('T15 字段表覆盖的类型集 = config 白名单类型集，且装载自检零问题（白名单改了表没改就该炸在启动期）', () => {
    assert.deepEqual(fieldTables.SELF_CHECK_PROBLEMS, [],
        `字段表自检未过：${fieldTables.SELF_CHECK_PROBLEMS.join('；')}`);
    const allowed = Object.keys(model.CONFIG_ALLOWED);
    for (const type of allowed) {
        assert.ok(fieldTables.FIELD_TABLE_TYPES.includes(type),
            `model.CONFIG_ALLOWED 有 ${type}，字段表却没这一类`);
    }
    // 表可以比白名单多：多出来的必须是无 config 键的无源件（bpf / combiner），
    // 它们在界面上仍有席位归属等列字段，表里出空数组就是「一格都不产出」的书面声明。
    for (const type of fieldTables.FIELD_TABLE_TYPES) {
        if (allowed.includes(type)) continue;
        assert.deepEqual(model.CONFIG_ALLOWED[type], undefined,
            `字段表多出 ${type}，白名单却给了它 config 键`);
        assert.deepEqual(fieldTables.fieldsFor(type), [], `${type} 无 config 键，表里必须为空`);
    }
    assert.equal(fieldTables.FIELD_TABLE_TYPES.length, 12, 'B1 要覆盖 12 类设备');
});

test('T15 键集合双向对账：表里的键白名单真允许，白名单里界面能填的键不得漏登记（防静默字段）', () => {
    for (const type of fieldTables.FIELD_TABLE_TYPES) {
        const allowed = model.CONFIG_ALLOWED[type] || [];
        const registered = fieldTables.fieldsFor(type).filter(field => field.input !== 'widget' && field.key);
        const seen = new Set();
        for (const field of registered) {
            assert.ok(allowed.includes(field.key),
                `${type}.${field.key} 不在 model.CONFIG_ALLOWED 里，界面却产出控件`);
            assert.equal(seen.has(field.key), false, `${type}.${field.key} 重复登记`);
            seen.add(field.key);
        }
        const derived = registered.some(field => field.derived === 'vendor_catalog');
        if (derived) {
            // 随原厂型号定义产出连接项的类型：brand/model 必须在表里，否则连原厂下拉都不出。
            for (const key of ['brand', 'model']) {
                assert.ok(seen.has(key), `${type} 提供 vendor 取值却未登记 ${key}`);
            }
        }
        // 型号表连接项已在 field-tables 里从 `*-models.js` 派生并入本表，
        // 所以四类原厂设备同样要求全覆盖 —— 白名单放行却没人认领的键一个都不留。
        assert.deepEqual(allowed.filter(key => !seen.has(key)), [],
            `${type} 白名单里有键未登记进字段表：界面产不出，落库路径却通着`);
    }
});

test('T15 文本长度逐格探后端：表的 maxlength 就是校验上界，越界一字后端真拒（界面不再自持数字）', () => {
    let probed = 0;
    for (const type of fieldTables.FIELD_TABLE_TYPES) {
        for (const field of registeredFields(type)) {
            if (field.input === 'none' || typeof field.maxlength !== 'number') continue;
            probed += 1;
            assert.equal(field.maxlength, model.CONFIG_TEXT_LIMITS[field.key],
                `${type}.${field.key} 的长度与 model.CONFIG_TEXT_LIMITS 不符`);
            assert.equal(accepts(type, field.key, textOfLength(field.key, field.maxlength)), true,
                `${type}.${field.key} 的上界值 ${field.maxlength} 被后端拒绝`);
            assert.equal(accepts(type, field.key, textOfLength(field.key, field.maxlength + 1)), false,
                `${type}.${field.key} 越过上界后端却放行（字段表写了假边界）`);
        }
    }
    assert.ok(probed >= 12, `探到的文本字段过少（${probed}），说明字段表没带上界`);
});

test('T15 数值边界逐格探后端：min/max 是后端真会用的数，不是界面自己想的数', () => {
    let probed = 0;
    for (const type of fieldTables.FIELD_TABLE_TYPES) {
        for (const field of registeredFields(type)) {
            if (field.input === 'none' || field.input !== 'number') continue;
            if (typeof field.min !== 'number' || typeof field.max !== 'number') continue;
            probed += 1;
            assert.equal(accepts(type, field.key, field.min), true,
                `${type}.${field.key} 下界 ${field.min} 被后端拒绝`);
            assert.equal(accepts(type, field.key, field.min - 1), false,
                `${type}.${field.key} 低于下界后端却放行（字段表 ${field.min} 是假的）`);
            assert.equal(accepts(type, field.key, field.max), true,
                `${type}.${field.key} 上界 ${field.max} 被后端拒绝`);
            assert.equal(accepts(type, field.key, field.max + 1), false,
                `${type}.${field.key} 越过上界后端却放行（字段表 ${field.max} 是假的）`);
        }
    }
    assert.ok(probed >= 10, `探到的数值字段过少（${probed}）`);
});

test('T15 下拉取值域 = 后端枚举：表里写的每个选项后端都真接受，表外的值真拒绝', () => {
    const enums = {
        'serial.baud': model.SERIAL_BAUD,
        'serial.parity': model.SERIAL_PARITY,
        'camera.protocol': model.CONFIG_PROTOCOLS.camera
    };
    const lookup = new Map();
    for (const type of fieldTables.FIELD_TABLE_TYPES) {
        for (const field of registeredFields(type)) {
            lookup.set(`${type}.${field.key}`, field);
        }
    }
    for (const [name, domain] of Object.entries(enums)) {
        const [type, key] = name.split('.');
        const field = lookup.get(name);
        assert.ok(field, `字段表缺 ${name}，后端却按这份枚举校验`);
        // 下拉的 value 在 DOM 里天然是字符串，比对按字符串口径，取值域本身必须同表。
        assert.deepEqual(field.options.map(String), domain.map(String),
            `${name} 的取值域与后端常量不同表`);
        for (const option of domain) {
            assert.equal(accepts(type, key, option), true, `${name} 的选项 ${option} 被后端拒绝`);
        }
        assert.equal(accepts(type, key, 'not-a-choice'), false, `${name} 的非法值后端却放行`);
    }
});

test('T15 消费者出处必须落在真实文件且行号不越界（§9 的教训：出处不许编）', () => {
    const PATH_REF = /^((?:lib|public)\/[\w./-]+\.(?:js|mjs))(?::(\d+))?/;
    const cache = new Map();
    const lineCount = file => {
        if (!cache.has(file)) {
            cache.set(file, read(file).split(/\r?\n/).length);
        }
        return cache.get(file);
    };
    let anchored = 0;
    for (const type of fieldTables.FIELD_TABLE_TYPES) {
        for (const field of fieldTables.fieldsFor(type)) {
            const name = `${type}.${field.key || field.control || 'widget'}`;
            assert.ok(Array.isArray(field.consumers) && field.consumers.length > 0,
                `${name} 没有消费者出处（§12.1 #2：每格都要注明消费者）`);
            let matched = 0;
            for (const ref of field.consumers) {
                const hit = PATH_REF.exec(ref);
                if (!hit) continue;
                matched += 1;
                assert.ok(fs.existsSync(path.join(ROOT, hit[1])), `${name} 的消费者 ${hit[1]} 不存在`);
                if (hit[2]) {
                    assert.ok(Number(hit[2]) <= lineCount(hit[1]),
                        `${name} 的消费者 ${hit[1]}:${hit[2]} 行号越界`);
                }
            }
            // 存量/自定义控件行允许只写说明，其余必须至少锚定一处真实代码。
            if (field.input !== 'none' && !String(field.consumers[0]).startsWith('§')) {
                assert.ok(matched > 0, `${name} 的消费者全是口头说明，没有可核的出处`);
            }
            anchored += matched;
        }
    }
    assert.ok(anchored >= 60, `可核出处过少（${anchored}），字段表没有真正对上消费者`);
});

test('T15 控件名双向对账：表里登记的控件界面真产出，界面产出的控件表里真登记', () => {
    const page = read(PAGE);
    const registered = new Map();
    for (const type of fieldTables.FIELD_TABLE_TYPES) {
        for (const field of fieldTables.fieldsFor(type)) {
            if (field.control) registered.set(field.control, {type, input: field.input});
        }
    }
    /* D1 之后 config 格的产出地是渲染模块，「界面真产出」只能按渲染产物算：
     * 页面源码里搜得到 cfg_host 反而说明有人绕过表手写了一格。
     * 型号表专属格（submit='vendor-field'）在界面上要等选中型号才出现，
     * 这里把 activeKeys 摆成「该型号声明了这些键」，等价于选中具体型号时的界面。 */
    const renderedAll = fieldTables.FIELD_TABLE_TYPES.map(type => {
        const rows = fieldTables.fieldsFor(type);
        /* 型号表专属格要等选中型号才出现，这里摆成「该型号声明了这些键」的界面；
         * 但 brand/model 两格是页面里的组合件（候选值来自型号目录，不是字段表），
         * 强行让表渲染它们只会产出一个没有候选值的空下拉，所以按 activeKeys 排除在外。 */
        const vendor = rows.some(row => row.submit === 'vendor-field');
        const out = renderType(type, vendor
            ? {activeKeys: new Set(rows.filter(row => row.key && !compositeRow(row))
                .map(row => row.key))}
            : {});
        assert.deepEqual(out.problems, [], `${type} 的字段表渲染报告了问题，格子会被静默丢掉`);
        return out.html;
    }).join('');
    const produced = page + renderedAll;
    for (const [control, field] of registered) {
        // widget 行登记的是界面挂事件的钩子（data-*），不是表单控件名。
        const hook = field.input === 'widget' ? control : `name="${control}"`;
        assert.ok(produced.includes(hook),
            `字段表给 ${field.type} 登记了 ${hook}，界面却没有它`);
    }
    // cfg_computer / cfg_model 是电台身份，落 access_json.identity 而不是 config_json（§4）。
    const IDENTITY_CONTROLS = ['cfg_computer', 'cfg_model'];
    /* 反向对账要把渲染产物也算进来。控件名的命名口径与渲染模块一致：
     * 表里显式登记 control 的用它（cfg_amp_brand 这类不叫 cfg_brand），没登记的走 cfg_<key>。 */
    const declared = new Set();
    for (const type of fieldTables.FIELD_TABLE_TYPES) {
        for (const field of fieldTables.fieldsFor(type)) declared.add(field.control || `cfg_${field.key}`);
    }
    const names = new Set([
        ...[...page.matchAll(/name="(cfg_[a-z0-9_]+)"/g)].map(item => item[1]),
        ...[...renderedAll.matchAll(/name="(cfg_[a-z0-9_]+)"/g)].map(item => item[1])
    ]);
    for (const control of names) {
        if (IDENTITY_CONTROLS.includes(control)) continue;
        assert.ok(declared.has(control),
            `界面产出 ${control} 却未在字段表登记 —— 又一份没人认领的字段`);
    }
});

test('T15 界面不再自持 config 文本长度，长度一律取服务端字段表契约', () => {
    const page = read(PAGE);
    assert.match(page, /snapshot\.field_tables/, '界面未读取 field_tables 契约');
    assert.equal(/name="cfg_[a-z0-9_]+"[^>]*maxlength="\d+"/.test(page), false,
        '界面仍给 config 控件写死 maxlength（第二份长度真值源）');
});

test('T15 快照下发字段表契约：12 类齐全、不外泄消费者出处、table_driven 名单如实', () => {
    const snapshot = service.snapshot(makeContext(), [], new Date('2026-12-17T12:00:00.000Z'));
    const tables = snapshot.field_tables;
    assert.ok(tables, 'snapshot.field_tables 缺失');
    assert.deepEqual(Object.keys(tables).sort(),
        fieldTables.FIELD_TABLE_TYPES.concat(['table_driven']).sort());
    assert.deepEqual(tables.table_driven.slice().sort(),
        fieldTables.FIELD_TABLE_TYPES.filter(type => fieldTables.isTableDriven(type)).sort(),
        'table_driven 名单与字段表判定不同表');
    for (const type of fieldTables.FIELD_TABLE_TYPES) {
        assert.equal(tables[type].length, fieldTables.fieldsFor(type).length, `${type} 的下发行数不符`);
        for (const field of tables[type]) {
            assert.equal(field.consumers, undefined, `${type} 的下发表不得带消费者出处`);
        }
    }
    const username = tables.camera.find(field => field.key === 'username');
    assert.equal(username.maxlength, model.CONFIG_TEXT_LIMITS.username,
        '摄像头口令长度未随契约下发（界面曾自持 60）');
});


test('T15 原厂型号表的连接项全部并进字段表，界面不再自持兜底长度（B1 摘掉第三份真值源）', () => {
    const catalogs = {
        amp: ampModels.catalog(),
        rotator: rotatorModels.catalog(),
        switch: switchModels.catalog('switch'),
        matrix: switchModels.catalog('matrix')
    };
    for (const [type, catalog] of Object.entries(catalogs)) {
        const rows = new Map(fieldTables.fieldsFor(type)
            .filter(field => field.derived === 'vendor_catalog' && field.key)
            .map(field => [field.key, field]));
        const seen = new Set();
        for (const field of fieldTables.catalogFieldsFor(type)) {
            if (seen.has(field.key)) continue;
            seen.add(field.key);
            const row = rows.get(field.key);
            assert.ok(row, `${type} 型号表产出 ${field.key}，字段表却没登记（界面有控件、契约无此格）`);
            assert.ok(model.CONFIG_ALLOWED[type].includes(field.key),
                `${type} 型号表产出 ${field.key}，白名单却不收（保存即静默丢弃）`);
            if (['text', 'password'].includes(field.type)) {
                // 型号表声明的长度必须等于后端常量，界面才能只有一份数。
                assert.equal(field.maxlength, model.CONFIG_TEXT_LIMITS[field.key],
                    `型号表 ${type}.${field.key}.maxlength 与 model.CONFIG_TEXT_LIMITS 不同表`);
                assert.equal(row.maxlength, model.CONFIG_TEXT_LIMITS[field.key],
                    `${type}.${field.key} 下发契约里的长度不是后端那份`);
            }
        }
        assert.ok(rows.size >= 5, `${type} 派生的连接项过少（${rows.size}）`);
    }
    const page = read(PAGE);
    assert.equal(page.includes('field.maxlength || 100'), false,
        '界面仍给型号表字段兜一个自持长度（第二份真值源）');
});

/* ================================== T16：连接项取值域同源（B2 缺陷 13 第 2 项） */

/** 取 CONNECTION_FIELDS 字面量本体：静态扫描只看这张表，不牵连其它导出。 */
function connectionBlock(source) {
    const start = source.indexOf('const CONNECTION_FIELDS = [');
    assert.notEqual(start, -1, '矩阵里找不到 CONNECTION_FIELDS');
    const end = source.indexOf('\n];', start);
    assert.notEqual(end, -1, 'CONNECTION_FIELDS 没有收尾');
    return source.slice(start, end);
}

test('T16 矩阵声明的每个连接项，服务端契约都给出真实取值域', () => {
    const declared = matrix.connectionDeclaredKeys();
    assert.ok(declared.length >= 39, `连接项定义缩水为 ${declared.length} 项`);
    for (const key of declared) {
        const cell = CONTRACT[key];
        assert.ok(cell, `界面会产出 ${key}，快照契约却没有这一格 —— 界面只能自持上限`);
        const domain = Number.isFinite(cell.maxlength)
            || (Number.isFinite(cell.min) && Number.isFinite(cell.max))
            || Array.isArray(cell.options) || cell.boolean === true;
        assert.ok(domain, `契约里 ${key} 一个取值域都没有`);
    }
});

test('T16 描述符每项上限 = 后端归一化用的那份数字（逐协议 × 逐通道）', () => {
    for (const protocol of matrix.CUSTOM_PROTOCOLS) {
        for (const via of ['serial_server', 'local', '']) {
            for (const field of matrix.customConnectionFields(protocol, via, CONTRACT)) {
                const cell = CONTRACT[field.key];
                if (['text', 'password'].includes(field.input)) {
                    assert.equal(field.maxlength, schema.connectionTextLimit(field.key),
                        `${protocol}/${via} ${field.key} 的长度不是后端那份`);
                }
                if (field.input === 'number') {
                    const [low, high] = schema.CONNECTION_NUMERIC_LIMITS[field.key];
                    assert.equal(field.min, low, `${field.key} 下界`);
                    assert.equal(field.max, high, `${field.key} 上界`);
                }
                if (field.input === 'select') {
                    assert.ok(Array.isArray(field.options) && field.options.length,
                        `${protocol}/${via} ${field.key} 是下拉却没有候选值`);
                }
                if (field.input === 'checkbox') {
                    assert.equal(cell.boolean, true, `${field.key} 出复选框，后端却不按布尔归一`);
                }
                if (field.input === 'password') {
                    assert.equal(cell.secret, true,
                        `${field.key} 用口令控件，却不在秘钥名单里（会被投影成明文回显）`);
                }
                assert.equal(field.secret, cell.secret === true, `${field.key} secret 标记不同源`);
            }
        }
    }
});

test('T16 契约里的数字是后端真实行为：超长静默截断、越界拒收（实证）', () => {
    // 文本：后端是 .slice() 截断，不是报错 —— 所以界面必须持同一份长度，否则用户以为存下了。
    const long = schema.normalizeConnection('http', {
        base_url: 'https://example.test', username: 'u'.repeat(900), password: 'p'.repeat(900),
        poll_path: '/x'.repeat(500)
    });
    assert.equal(long.ok, true, '连接项归一化失败');
    assert.equal(long.connection.username.length, CONTRACT.username.maxlength);
    assert.equal(long.connection.password.length, CONTRACT.password.maxlength);
    assert.equal(long.connection.poll_path.length, CONTRACT.poll_path.maxlength);
    const host = schema.normalizeConnection('mqtt',
        {host: 'h'.repeat(900), topic_prefix: 'dx/dash'});
    assert.equal(host.connection.host.length, CONTRACT.host.maxlength);
    const url = schema.normalizeConnection('http', {base_url: 'https://' + 'e'.repeat(900)});
    assert.equal(url.connection.url.length, CONTRACT.url.maxlength);

    // 数值：越界是 400（invalid-access-field），所以 min/max 必须原样交给界面。
    const badPort = schema.normalizeConnection('modbus-tcp', {host: '127.0.0.1', port: 70000});
    assert.equal(badPort.ok, false);
    assert.equal(badPort.error, 'invalid-access-field');
    const badUnit = schema.normalizeConnection('modbus-tcp', {host: '127.0.0.1', unit_id: 248});
    assert.equal(badUnit.ok, false, 'unit_id 上界不是契约里那份');

    // 枚举：strict 的键后端拒收；presence / method 后端只裁文本，契约不得谎称强校验。
    for (const key of schema.CONNECTION_ENUMS_STRICT) {
        assert.equal(CONTRACT[key].options_enforced, true, `${key} 后端会拒收，契约却没标`);
    }
    const badParity = schema.normalizeConnection('serial-server', {host: 'x', parity: 'mark'});
    assert.equal(badParity.ok, false, 'parity 越界竟被接受');
    assert.equal(CONTRACT.presence.options_enforced, false);
    assert.equal(CONTRACT.method.options_enforced === undefined, true,
        '后端对 poll method 只裁文本，契约不得冒充枚举校验');
    const oddPresence = schema.normalizeConnection('mqtt',
        {host: 'x', topic_prefix: 'dx/dash', presence: 'whatever'});
    assert.equal(oddPresence.ok, true, 'presence 其实被后端拒了，options_enforced:false 是假话');
});

test('T16 界面矩阵不得再自持任何上限数字 / 秘钥标记', () => {
    const block = connectionBlock(read(SHARED));
    for (const token of ['maxlength:', 'min:', 'max:', 'secret:']) {
        assert.equal(block.includes(token), false,
            `CONNECTION_FIELDS 里仍写着 ${token}（第二份真值源，必然与后端漂移）`);
    }
    // 下拉候选只允许留后端不校验取值的那一个（poll method），其余一律来自契约。
    const optionLines = block.split('\n').filter(line => line.includes('options:'));
    assert.equal(optionLines.length, 1, `矩阵里还有 ${optionLines.length} 处自持候选值`);
    assert.equal(optionLines[0].includes('GET'), true, '唯一允许自持候选值的是 poll method');
});

test('T16 页面确实按契约出控件：三参调用、无兜底数字', () => {
    // 先剥掉注释：文档里提到 `customConnectionFields(protocol, via)` 不是调用点。
    const page = read(PAGE).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const calls = (page.match(/customConnectionFields\([^)]*\)/g) || [])
        .filter(call => call.includes(','));   // 去掉 import 列表与函数定义本身
    assert.ok(calls.length >= 4, `页面里 customConnectionFields 调用只有 ${calls.length} 处`);
    for (const call of calls) {
        assert.equal(call.includes('connectionLimits()'), true,
            `调用没有把服务端契约传进去：${call}`);
    }
    assert.equal(page.includes('field.maxlength || 200'), false,
        '连接项仍给长度兜一个自持默认值（界面以为能填、后端却截断）');
    assert.equal(page.includes('field.min)'), true, '数字项没有按契约出 min');
    assert.equal(/name="field_id" maxlength="\d+"/.test(page), false, '字段 id 长度仍是页面写死');
    assert.equal(/name="command_label" maxlength="\d+"/.test(page), false, '命令名长度仍是页面写死');
});

/* ================= T17：字段/命令编辑器的 id·类型·读写 同源（B2 缺陷 13 第 1、3 项） */

test('T17 字段编辑器取值域来自后端契约，且与归一化实证一致', () => {
    const contract = schema.fieldContract();
    const fc = read(SHARED);
    assert.ok(fc.includes('customConnectionFields'), '矩阵导出被误删');
    // id：FIELD_ID = /^[a-z][a-z0-9_]{0,31}$/ 的总长度就是契约里的 maxlength。
    assert.equal(contract.id.maxlength, 32);
    const ok32 = schema.normalizeField({id: 'a' + 'b'.repeat(31), data_type: 'u16'}, 'modbus-tcp', new Set());
    assert.equal(ok32.ok, true, '32 字符 id 后端应放行');
    assert.equal(ok32.field.id.length, contract.id.maxlength);
    const bad33 = schema.normalizeField({id: 'a' + 'b'.repeat(32), data_type: 'u16'}, 'modbus-tcp', new Set());
    assert.equal(bad33.ok, false, '33 字符 id 后端应拒收');
    assert.equal(bad33.error, 'invalid-access-field');
    // label：超长截断（不是报错），所以 maxlength 必须等于后端裁剪长度。
    const label = schema.normalizeField({id: 'f1', data_type: 'u16',
        label: '标'.repeat(200)}, 'modbus-tcp', new Set());
    assert.equal(label.field.label.length, contract.label.maxlength);
    // 类型下拉与写入口径：界面拿的就是后端认的那份。
    assert.deepEqual(contract.data_types, schema.FIELD_TYPES);
    assert.deepEqual(contract.command_modes, schema.COMMAND_MODES);
    assert.equal(contract.writable_default, false);
    const plain = schema.normalizeField({id: 'f2', data_type: 'u16'}, 'modbus-tcp', new Set());
    assert.equal(plain.field.writable, contract.writable_default,
        '不勾「可写」时后端默认口径与契约不一致');
    // unit / stale_ms：后端归一化，但界面不得为它们产出控件（零消费者，§1.3 裁定）。
    const page = read(PAGE);
    for (const name of ['field_unit', 'field_stale', 'cmd_stale_ms']) {
        assert.equal(page.includes(`name="${name}"`), false, `界面为 ${name} 产出了零消费者控件`);
    }
});

test('T17 秘钥名单一份：投影脱敏、连接项契约、schema 常量同表', () => {
    assert.deepEqual(access.SECRET_KEYS, schema.ACCESS_SECRET_KEYS);
    assert.deepEqual(schema.CONNECTION_SECRET_KEYS,
        schema.CONNECTION_TEXT_KEYS.filter(key => schema.ACCESS_SECRET_KEYS.includes(key)));
    for (const key of schema.CONNECTION_SECRET_KEYS) {
        assert.equal(CONTRACT[key].secret, true, `${key} 在脱敏名单里，契约却没标`);
    }
    for (const key of Object.keys(CONTRACT)) {
        if (CONTRACT[key].secret) {
            assert.equal(schema.isAccessSecretKey(key), true, `契约把 ${key} 当秘钥，名单里却没有`);
        }
    }
});

test('T17 config_json 的读写口径由投影代码派生，且逐格自洽', () => {
    const tables = require('../lib/devices/field-tables.js');
    assert.deepEqual(tables.SELF_CHECK_PROBLEMS, []);
    const contract = tables.fieldTableContract();
    const wo = [];
    for (const type of tables.FIELD_TABLE_TYPES) {
        for (const field of contract[type] || []) {
            if (model.WRITE_ONLY_CONFIG_KEYS.includes(field.key)) {
                assert.equal(field.rw, 'wo', `${type}.${field.key} 是只写键却标成 ${field.rw}`);
                wo.push(`${type}.${field.key}`);
            }
            if (field.input === 'none') assert.equal(field.rw, 'ro', `${type}.${field.key} 只读格`);
        }
    }
    assert.ok(wo.length >= 2, `只写不回显的格子为 ${wo.length}，与 WRITE_ONLY_CONFIG_KEYS 不符`);
    // 实证：publicDevice 确实把这些键删掉并派生 has_*，所以界面只能走「留空=沿用旧值」。
    const pub = model.publicDevice({id: 'd1', type: 'switch', name: 'X', enabled: true,
        config: {relay_token: 'secret-token', port_count: 4}});
    assert.equal(pub.config.relay_token, undefined, '投影没删只写键（界面上会回显明文）');
    assert.equal(pub.has_relay_token, true);
    const pub2 = model.publicDevice({id: 'd2', type: 'amp', name: 'Y', enabled: true,
        config: {password: 'pw'}});
    assert.equal(pub2.config.password, undefined);
    assert.equal(pub2.has_password, true);
});

/* ============================================================================
 * T18：config 区改为按服务端字段表渲染（D1）
 *
 * 这一段测的是**渲染产物**而不是页面源码：D1 之后界面上那些格子的 HTML
 * 由 public/shared/field-table-render.mjs 现场产出，源码里搜不到字面量。
 * 继续扫源码会出现两种假象——表改了取值域而源码没动（该红的没红），
 * 或有人偷偷写回一格而它根本不再被渲染（该挂的没挂）。
 * ========================================================================== */

const TABLE_DRIVEN_TYPES = ['radio', 'swr', 'serial', 'camera', 'antenna', 'tower', 'bpf', 'combiner'];

test('T18 逐类型渲染 = 表：控件集合、格子顺序、分组标注、required 计数全部与表一致', () => {
    for (const type of TABLE_DRIVEN_TYPES) {
        const rows = fieldTables.fieldsFor(type);
        const out = renderType(type);
        assert.deepEqual(out.problems, [],
            `${type} 渲染报告了问题，这些格子会被静默丢掉：${out.problems.join('；')}`);
        const produced = [...out.html.matchAll(/name="(cfg_[a-z0-9_]+)"/g)].map(item => item[1]);
        assert.deepEqual(produced, expectedControls(type),
            `${type} 渲染出的控件与表里登记的不一致（多了自持的格，或少了表里的格）`);
        for (const field of rows) {
            if (field.input === 'none' || field.submit === 'vendor-field') continue;
            if (field.input === 'widget') {
                assert.ok(out.html.includes(field.control), `${type} 的钩子 ${field.control} 没产出`);
                continue;
            }
            const at = out.html.indexOf(`name="${field.control}"`);
            assert.notEqual(at, -1, `${type} 丢了表里登记的 ${field.control}`);
            const head = out.html.slice(Math.max(0, at - 200), at);
            assert.ok(head.includes(`data-group="${field.group}"`),
                `${type} 的 ${field.control} 没带上表里的分组 ${field.group}（分组门控会失效）`);
        }
        const wanted = rows.filter(field => field.required && field.input !== 'none'
            && field.submit !== 'vendor-field').length;
        assert.equal((out.html.match(/ required>/g) || []).length, wanted,
            `${type} 的 required 格数与表不符（表说必填却没标，或表没说要必填却拦了提交）`);
    }
    // bpf / combiner 的表是空的：config 区一个控件都不该有（§8）。
    for (const type of ['bpf', 'combiner']) {
        const out = renderType(type);
        assert.equal(out.html, '', `${type} 的表为空却仍产出了 config 区`);
        assert.equal(/name="(cfg_|radio_)/.test(out.html), false, `${type} 仍产出控件`);
    }
});

test('T18 取值域只在表里：渲染产物的 maxlength/min/max 与表逐格对账，秘钥格按 wo 空值回显', () => {
    for (const type of TABLE_DRIVEN_TYPES) {
        const html = renderType(type).html;
        for (const field of fieldTables.fieldsFor(type)) {
            if (!field.control || field.input === 'none' || field.input === 'widget') continue;
            const at = html.indexOf(`name="${field.control}"`);
            if (at === -1) continue;
            const tag = html.slice(at, html.indexOf('>', at) + 1);
            const attrs = field.input === 'number' ? ['min', 'max', 'step']
                : ['text', 'textarea', 'password'].includes(field.input) ? ['maxlength'] : [];
            for (const attr of attrs) {
                const hit = tag.match(new RegExp(` ${attr}="([^"]*)"`));
                if (field[attr] === undefined) {
                    assert.equal(hit, null,
                        `${type} 的 ${field.control} 凭空多出 ${attr}="${hit && hit[1]}"——界面又兜了一份表里没有的取值域`);
                    continue;
                }
                assert.ok(hit && hit[1] === String(field[attr]),
                    `${type} 的 ${field.control} 的 ${attr} 应为 ${field[attr]}，产物是 ${hit && hit[1]}`);
            }
        }
    }
    for (const [html, name, placeholder] of [
        [renderType('camera').html, 'cfg_password', 'dev.config.keepPassword'],
        [renderType('tower').html, 'cfg_relay_token', 'dev.config.keepToken']
    ]) {
        const at = html.indexOf(`name="${name}"`);
        assert.notEqual(at, -1, `渲染产物缺少 ${name}`);
        const tag = html.slice(at, html.indexOf('>', at) + 1);
        assert.match(tag, /type="password"/, `${name} 不是密码框`);
        assert.match(tag, /value=""/, `${name} 回显了已存的秘钥（rw=wo 要求空值 + placeholder）`);
        assert.ok(tag.includes(`placeholder="${placeholder}"`), `${name} 缺少占位提示`);
    }
});

test('T18 页面不再手写 config 格：自持清单删净，configFieldsHtml 里没有控件字面量', () => {
    const page = stripComments(read(PAGE));
    assert.equal(page.includes('SERIAL_BAUD'), false,
        '页面仍自持波特率清单——它是表之外的第二份取值域，改表不会生效');
    assert.equal(page.includes('cfgLimit('), false,
        '页面仍用自持上限助手，长度不再由表决定');
    assert.equal(page.includes('configLimit('), false, '页面仍存在 configLimit 助手');
    assert.equal(page.includes('CAMERA_PROTOCOLS'), false, '页面仍自持摄像头协议清单');
    /* 改造前这五段是手写 HTML，各自带着 maxlength/min/max/step 的字面量；
     * 它们回到页面上就意味着这一类又变成「界面说了算」，表改了没人知道。 */
    for (const literal of [
        'name="cfg_host"${cfgLimit(\'swr\', \'host\')}',
        'option(SERIAL_BAUD, baud)',
        '<input name="cfg_password" type="password" autocomplete="off" placeholder=',
        '<input name="cfg_pulse_ms" type="number" min="50" max="5000" step="1"',
        '<input class="set-check" type="checkbox" name="cfg_preferred"'
    ]) {
        assert.equal(page.includes(literal), false, `页面仍手写了改造前的控件：${literal}`);
    }
    const start = page.indexOf('function configFieldsHtml');
    const end = page.indexOf('function radioIdentityHtml');
    assert.notEqual(start, -1, 'configFieldsHtml 不存在（config 区的唯一入口被拆掉了）');
    assert.notEqual(end, -1, 'radioIdentityHtml 不存在（电台身份段没有归属）');
    const body = page.slice(start, end);
    assert.equal(body.includes('`<label'), false, 'configFieldsHtml 仍在自己写 label');
    assert.equal(body.includes('<input'), false, 'configFieldsHtml 仍在自己写 input');
    assert.match(body, /renderRows\(/, 'configFieldsHtml 未走渲染模块（renderRows 是唯一入口）');
    assert.equal(body.includes('cfg_computer'), false, '身份控件混进了 config 字段表入口');
    assert.match(page, /function radioIdentityHtml\(value, seatBlock\)/, '身份段的席位格未由表传入');
});

test('T18 渲染模块纯净：不碰 DOM、不带样式、不自持数字取值域，未知控件必须报告', () => {
    for (const banned of ['document.', 'querySelector', 'window.', 'style=', '<style', 'innerHTML',
        'addEventListener']) {
        assert.equal(RENDER_CODE.includes(banned), false,
            `渲染模块出现了 ${banned}——它必须能在 node 里跑出与浏览器等价的产物，门禁才测得到真东西`);
    }
    assert.equal(/^import /m.test(RENDER_CODE), false,
        '渲染模块引入了依赖（t/esc 等一律由 ctx 注入，否则测试环境跑不起来）');
    for (const banned of ['maxlength="', 'min="', 'max="', 'step="']) {
        assert.equal(new RegExp(`${banned}\\d`).test(RENDER_SRC), false,
            `渲染模块自持了 ${banned} 数字——取值域只能来自字段表`);
    }
    assert.equal(RENDER_SRC.includes('|| 100'), false, '渲染模块兜了默认长度');
    assert.equal(typeof renderConfigFields, 'function', '未导出 renderConfigFields');
    assert.equal(typeof renderFieldRow, 'function', '未导出 renderFieldRow');
    const bare = renderFieldRow({key: 'host', label: 'l', group: 'physical', input: 'text'}, renderCtx());
    assert.match(bare.html, /name="cfg_host"/, 'renderFieldRow 未产出这一格');
    assert.equal(bare.html.includes('devConfigFields'), false,
        'renderFieldRow 自己包了容器——外壳由 renderConfigFields 负责，否则原厂类型会套两层 div');
    const unknown = renderFieldRow({key: 'x', control: 'cfg_x', label: 'l', group: 'physical',
        input: 'toggle'}, renderCtx());
    assert.ok(unknown.problem, '未知控件类型没有报告问题（表写错会被静默丢格）');
    assert.equal(unknown.html, '', '未知控件类型仍产出了 HTML');
});
