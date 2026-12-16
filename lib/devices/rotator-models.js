'use strict';

/**
 * 旋转器型号描述表。
 *
 * 与功放型号表同一套结构：型号决定协议、地址字段与可控制项。
 * 新增型号只加一条定义，不在传输层按品牌写分支。
 *
 * 协议只有两种，都有公开依据：
 *   rotctld  Hamlib 标准代理（TCP 4533，p / P az el / S），覆盖绝大多数品牌；
 *   gs232    Yaesu GS-232 文本（C2 查询、Mxxx 转向、S 停止）。
 *
 * 明确不做：Yaesu 二进制、AlfaSpid 私有文本、Green Heron DCU-1、PST Rotator UDP。
 * 依据见 docs/rf-component-spec.md §15。
 *
 * ## hamlib_model / hamlib_backend 的取值依据（C1，2026-12-16 实测）
 *
 * 不猜编号：下列全部 `hamlib_model` / `hamlib_backend` 逐条来自测试服
 * `103.82.54.63` 上 `apt-get install libhamlib-utils` 后 `rotctl -l` 的原样输出
 * （Hamlib 4.3.1，SHA=c2ed3d，共 47 条），已存档为
 * [tests/fixtures/hamlib-4.3.1-rotctl-list.txt](../../tests/fixtures/hamlib-4.3.1-rotctl-list.txt)，
 * 由 tests/hamlib-model-map.test.js 逐条对账（编号不存在即失败）。
 * 后端名取 `rotctl -vvvvv -m <编号>` 实际加载的 `initrotsN_<backend>` 模块名。
 *
 * 实测推翻的两条旧登记（原为凭印象填写）：
 *   - `g-2800dxa` 原写 hamlib_model=20002 → `rotctl -l` 无 20002，
 *     `rotctl -m 20002 get_info` 返回 `Unknown rot num 20002, or initialization error.`；
 *   - `g-5500` 原写 hamlib_model=20001 → 同样 `Unknown rot num 20001`。
 *   4.3.1 的 Yaesu 旋转器后端只有 gs232a 一族（601/602/603/605/606/609–612），
 *   没有专门的 G-2800 / G-5500 编号，故 G-2800DXA 改登记为 GS-232 通用件 606
 *   （本表已按 GS-232 文本驱动它，606 是其 rotctld 等价物）；
 *   G-5500（二进制帧）与 Hy-Gain HAM IV / T2X 在 4.3.1 中无对应后端，
 *   一律不填 hamlib_model（`support_level` 降为 unverified），
 *   宁缺勿错——用户自建 rotctld 时自行选号，平台不代出错误命令行。
 */

function text(value) {
    return String(value === undefined || value === null ? '' : value).trim();
}

const HOST_FIELD = {
    key: 'host', type: 'text', label: 'dev.config.host', maxlength: 100, required: true
};

const PORT_FIELD = {
    key: 'port', type: 'number', label: 'dev.config.port', min: 1, max: 65535, step: 1
};

const CONTROLS = [
    {action: 'rotate', label: 'dev.control.rotate'},
    {action: 'stop', label: 'dev.control.stop'}
];

/* 本地 COM 直连（§5.8）：GS-232 原生机型可以不开串口服务器，直接接本机串口。
 * 只有 gs232 协议需要这两个字段；rotctld 是 TCP 代理，选了本地也没有意义。 */
const LINK_ACCESS_FIELD = {
    key: 'link_access',
    type: 'select',
    label: 'dev.config.linkAccess',
    default: 'tcp',
    options: [
        {value: 'tcp', label: 'dev.config.linkAccessTcp'},
        {value: 'local', label: 'dev.config.linkAccessLocal'}
    ]
};

const SERIAL_PORT_FIELD = {
    key: 'serial_port', type: 'text', label: 'dev.config.serialPort', maxlength: 120
};

function fieldsFor(protocol) {
    const port = Object.assign({}, PORT_FIELD);
    if (protocol === 'rotctld') port.default = 4533;
    const fields = [HOST_FIELD, port];
    if (protocol === 'gs232') fields.push(Object.assign({}, LINK_ACCESS_FIELD), Object.assign({}, SERIAL_PORT_FIELD));
    return fields;
}

/**
 * @param {object} [meta] 可选元数据：support_level / hamlib_model / hamlib_backend / link_access
 */
function model(id, name, protocols, defaultProtocol, hint, meta) {
    return Object.assign({
        id,
        name,
        protocol: defaultProtocol,
        protocols,
        supported: true,
        support_level: 'official',
        hint,
        fields: fieldsFor(defaultProtocol),
        controls: CONTROLS,
        // 方位限位：0–359.999；转向超时使用设备属性 travel_timeout_sec。
        limits: {azimuth: [0, 360]}
    }, meta || {});
}

function gs232(id, name, meta) {
    return model(id, name, ['gs232', 'rotctld'], 'gs232', 'dev.config.rotatorGs232Hint', meta);
}

/** Hamlib 代理型号：本平台只管 host/port，rotctld 由用户自己起（§4A.4）。 */
function proxy(id, name, meta) {
    return model(id, name, ['rotctld'], 'rotctld', 'dev.config.rotatorProxyHint',
        Object.assign({support_level: 'hamlib', link_access: 'tcp'}, meta || {}));
}

const BRANDS = [
    {
        id: 'yaesu',
        name: 'Yaesu',
        models: [
            // 601 GS-232A / 602 GS-232 Generic / 603 GS-232B / 606 GS-232 同属 gs232a 后端模块。
            gs232('g-800dxa', 'G-800DXA', {hamlib_model: 601, hamlib_backend: 'gs232a'}),
            gs232('g-1000dxa', 'G-1000DXA', {hamlib_model: 602, hamlib_backend: 'gs232a'}),
            // 603 由 gs232a 后端模块注册（原写 gs232b 是按型号名猜的模块名，已按实测更正）。
            gs232('gs-232b', 'GS-232B', {hamlib_model: 603, hamlib_backend: 'gs232a'}),
            // 4.3.1 无 G-2800 专用编号（原登记 20002 不存在），按 GS-232 通用件 606 登记。
            gs232('g-2800dxa', 'G-2800DXA', {hamlib_model: 606, hamlib_backend: 'gs232a'}),
            gs232('g-450a', 'G-450A / G-650A', {hamlib_model: 606, hamlib_backend: 'gs232a'}),
            // G-5500 的原生帧是二进制、与 GS-232 不同，Hamlib 4.3.1 没有对应后端编号
            // （原登记 20001 经 `rotctl -m 20001` 实测为 Unknown rot num），故不给 hamlib_model：
            // 只保留 rotctld 代理入口，由用户自行决定实机用哪个编号起 daemon。
            proxy('g-5500', 'G-5500', {support_level: 'unverified'})
        ]
    },
    {
        id: 'k3ng',
        name: 'K3NG',
        models: [
            // K3NG 固件即 GS-232 仿制 → 602「Various GS-232 Generic」。
            gs232('gs232', 'Arduino（GS-232 模拟）', {hamlib_model: 602, hamlib_backend: 'gs232a'})
        ]
    },
    {
        id: 'greenheron',
        name: 'Green Heron',
        models: [
            // 405 Green Heron RT-21（rotorez 后端，Stable）。
            proxy('rt-21', 'RT-21', {hamlib_model: 405, hamlib_backend: 'rotorez'})
        ]
    },
    {
        id: 'm2',
        name: 'M2',
        models: [
            // 1001 M2 RC2800（m2 后端，Stable）；Orion 2800 与该指令集兼容。
            proxy('orion-2800', 'Orion 2800', {hamlib_model: 1001, hamlib_backend: 'm2'})
        ]
    },
    {
        id: 'prosistel',
        name: 'Prosistel',
        models: [
            // 1701 D azimuth / 1703 Combi-Track az+el（prosistel 后端，Stable）。
            proxy('d', 'D 系列', {hamlib_model: 1701, hamlib_backend: 'prosistel'}),
            proxy('pro', 'PRO 系列', {hamlib_model: 1703, hamlib_backend: 'prosistel'})
        ]
    },
    {
        id: 'alfaspid',
        name: 'AlfaSpid',
        models: [
            // 901 SPID Rot2Prog（spid 后端，Stable）；Rot1Prog=902、MD-01/02=903。
            proxy('ras', 'RAK / RAS', {hamlib_model: 901, hamlib_backend: 'spid'})
        ]
    },
    {
        id: 'hygain',
        name: 'Hy-Gain',
        models: [
            // HAM IV / T2X 在 4.3.1 中无后端（403 是 DCU-1，指令集不同），不登记编号。
            proxy('ham-iv', 'HAM IV', {support_level: 'unverified'}),
            proxy('t2x', 'T2X', {support_level: 'unverified'})
        ]
    },
    {
        id: 'erc',
        name: 'ERC',
        models: [
            // 404 DF9GR ERC（rotorez 后端，Alpha）。
            proxy('erc-4', 'ERC-4', {hamlib_model: 404, hamlib_backend: 'rotorez'})
        ]
    }
];

const GENERIC = {
    id: 'generic',
    name: '通用',
    protocol: 'rotctld',
    protocols: ['rotctld', 'gs232'],
    supported: true,
    fields: [HOST_FIELD, PORT_FIELD],
    controls: CONTROLS,
    limits: {azimuth: [0, 360]}
};

function brandById(brandId) {
    const id = text(brandId);
    if (!id) return null;
    return BRANDS.find(brand => brand.id === id) || null;
}

function resolve(brandId, modelId) {
    const brand = brandById(brandId);
    const id = text(modelId);
    if (!brand || !id || id === 'other') return null;
    return brand.models.find(item => item.id === id) || null;
}

function supported(definition) {
    return !!(definition && definition.supported !== false && definition.protocol);
}

/** 型号允许的协议集合；未选型号时两种都允许，默认 rotctld。 */
function protocolsOf(config) {
    const definition = resolve(config && config.brand, config && config.model);
    if (definition) return definition.protocols || [definition.protocol];
    return GENERIC.protocols;
}

/** 实际使用的协议：显式选择优先，否则用型号默认值。 */
function transportOf(config) {
    const source = config || {};
    const definition = resolve(source.brand, source.model);
    const allowed = definition ? (definition.protocols || [definition.protocol]) : GENERIC.protocols;
    const protocol = text(source.protocol).toLowerCase();
    if (protocol && allowed.includes(protocol)) return protocol;
    return definition ? definition.protocol : GENERIC.protocol;
}

function protocols() {
    const list = new Set(GENERIC.protocols);
    for (const brand of BRANDS) {
        for (const item of brand.models) {
            for (const protocol of item.protocols || [item.protocol]) list.add(protocol);
        }
    }
    return [...list];
}

function catalog() {
    return {
        brands: BRANDS.map(brand => ({
            id: brand.id,
            name: brand.name,
            models: brand.models.map(item => ({
                id: item.id,
                name: item.name,
                protocol: item.protocol,
                protocols: item.protocols,
                supported: item.supported,
                support_level: item.support_level,
                hamlib_model: item.hamlib_model,
                hamlib_backend: item.hamlib_backend,
                link_access: item.link_access,
                hint: item.hint,
                fields: item.fields,
                controls: item.controls,
                limits: item.limits
            }))
        })),
        generic: GENERIC
    };
}

module.exports = {
    GENERIC,
    brandById,
    resolve,
    supported,
    protocolsOf,
    transportOf,
    protocols,
    catalog
};
