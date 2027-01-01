'use strict';

/**
 * 接入方式（access_method）与协议定义（access_json）的纯函数层。
 *
 * 两件正交的事在这里一次说清：
 *   access_method —— 这台设备到底有没有接进平台、走谁的协议：
 *                    none（只登记，不建链路）/ vendor（原厂协议）/ custom（自定义设备）；
 *                    电台不用这套取值，它存报文来源 n1mm|hrd|dxlog|tr4w，
 *                    因为电台不做 CAT，四种来源对下游都等价于「无可下发的控制链路」；
 *   access_mode   —— 纯派生列，不再是用户选项：control 域内 none→manual、其余→auto，
 *                    由 model.js 写入；下游判定「有没有链路」一律读本文件的 isManual()。
 *
 * 旧库回填只在这一处推导（inferLegacy），服务端读路径同样兜这份推导，
 * 因此「列还没回填」与「回填已完成」两种状态行为一致。
 */

const switchModels = require('./switch-models.js');
const ampModels = require('./amp-models.js');
const schema = require('./custom/schema.js');
const presets = require('./custom/presets/index.js');

/** 可控设备（非电台）的三种接入方式。 */
const CONTROL_METHODS = ['none', 'vendor', 'custom'];
/** 电台的报文来源；恒等于「没有控制链路」。 */
const RADIO_METHODS = ['n1mm', 'hrd', 'dxlog', 'tr4w'];
/** 自定义设备的七种协议（§5）；schema 是唯一真源，这里只做别名。 */
const PROTOCOLS = schema.PROTOCOLS;
/** access_json 单列上限：字段表 + 命令表比 config_json 宽得多。 */
const MAX_ACCESS_JSON = 65536;

/** 电台：只有报文来源，不参与 none/vendor/custom。 */
const RADIO_TYPES = ['radio'];
/** 无源设备：没有数据也没有控制，固定 none，不参与选择。 */
const PASSIVE_TYPES = ['antenna', 'combiner', 'bpf'];
/** 不显示接入方式选择器的类型：摄像头本次不改，串口服务器是基础设施。 */
const NO_CHOICE_TYPES = ['camera', 'serial'];
/** 有原厂型号表的类型：默认 vendor。 */
const VENDOR_TYPES = ['amp', 'rotator', 'switch', 'matrix'];
/** 只有上报/自定义协议的类型：默认 custom。 */
const CUSTOM_TYPES = ['swr', 'tower'];

/**
 * 有原厂型号表可用的类型（`vendor` 取值对它们才真实有效）。
 * 与 `VENDOR_TYPES` 同一份名单（也等于 lib/devices/{amp,rotator,switch}-models.js
 * 的存在性），并作为 public/shared/device-field-matrix.mjs 的 VENDOR_CATALOG_TYPES
 * 由测试双向对齐。
 */
const VENDOR_CATALOG_TYPES = VENDOR_TYPES.slice();
/**
 * 存在接入通道、因此 `access_mode` 有意义的类型（docs/device-field-matrix.md §3 §8）：
 * radio 不做 CAT（问题 1 / U6）、serial 既不被轮询也不被下发、bpf 属无源件，
 * 三者都无接入模式。界面已不再为这六类产出「自动/手动」选择器——该列改由接入方式
 * 纯派生（none→manual，其余→auto），本表只界定派生适用范围，判定入口是 isManual()。
 */
const ACCESS_MODE_TYPES = ['swr', 'amp', 'rotator', 'tower', 'switch', 'matrix'];

/**
 * 类型 → 接入方式取值域（docs/device-field-matrix.md §3 表，修缺陷 U2）。
 *
 * 这里是后端唯一真值源，`supportedMethods()` 只做委托：swr / tower 没有原厂型号表，
 * `vendor` 对它们是死选项，必须裁成 `none | custom`；无源件与摄像头/串口服务器
 * 不产出选择器（空数组 = 服务端不校验、不写值，界面不渲染），因此不出现在表里。
 * 纯函数，可被 `node --test` 逐格断言。
 */
const METHOD_OPTIONS = {
    radio: RADIO_METHODS.slice(),
    swr: ['none', 'custom'],
    tower: ['none', 'custom'],
    amp: CONTROL_METHODS.slice(),
    rotator: CONTROL_METHODS.slice(),
    switch: CONTROL_METHODS.slice(),
    matrix: CONTROL_METHODS.slice()
};

/**
 * 秘钥字段：publicDevice 一律不外泄，只回 has_secret（名单与协议 schema 同源，
 * 连接项契约里的 `secret` 标记走的是同一份，见 custom/schema.js ACCESS_SECRET_KEYS）。
 */
const SECRET_KEYS = schema.ACCESS_SECRET_KEYS;
/** 保存时随秘钥一起「缺省即沿用」的连接项：改地址不该顺手把账号也清掉。 */
const PRESERVED_CONNECTION_KEYS = ['username', 'client_id'];
/** 沿用旧配置时前端回显的占位符，与 model.js 的 MASK 同义。 */
const MASK = '******';

/** 官方设备 JSON 协议保留的主题前缀（§4B 裁定 2）。 */
const RESERVED_TOPIC_PREFIX = /^(switch|matrix|tower|bpf|swr|amplifier|rotator|radio)\/device(\/|$)/;
/** 自定义命令不得声明的路由类型（§4B 裁定 1）。 */
const RESERVED_ROUTE_TYPES = ['switch', 'matrix', 'antenna'];
const FIELD_ID_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;

function text(value) {
    return String(value === undefined || value === null ? '' : value).trim();
}

function fail(status, error, detail) {
    return {ok: false, status, error, detail: detail || ''};
}

function parseObject(raw) {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
    const value = text(raw);
    if (!value || value === '{}') return {};
    try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

/** 严格的对象判定：数组与 null 都不算，用于区分「没提交这个键」和「提交了对象」。 */
function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** 类型落在哪个接入域，决定它有哪些取值、界面显示哪个选择器。 */
function domainOf(type) {
    const t = text(type).toLowerCase();
    if (RADIO_TYPES.includes(t)) return 'radio';
    if (PASSIVE_TYPES.includes(t)) return 'passive';
    if (VENDOR_TYPES.includes(t) || CUSTOM_TYPES.includes(t)) return 'control';
    return 'none';
}

/**
 * 类型 → 可选接入方式（取值域），真值源是 `METHOD_OPTIONS`（docs §3 表）。
 * 空数组 = 该类型不产出接入方式：服务端既不校验也不写值，界面不渲染选择器。
 */
function methodOptions(type) {
    return (METHOD_OPTIONS[text(type).toLowerCase()] || []).slice();
}

/**
 * 既有调用方（含测试与界面）用的名字，保留导出避免断裂，实现委托 `methodOptions()`。
 * 之前这里只按 `domainOf()` 分域，把 `CONTROL_METHODS` 全量发给 swr / tower，
 * 于是没有原厂型号表的类型也拿到 `vendor` 这个死选项（缺陷 U2）；无源件此前返回
 * `['none']` 同样与 §3「不产出」矛盾，现统一由取值域表决定。
 */
function supportedMethods(type) {
    return methodOptions(type);
}

/** 新建未传时的默认取值（§3.3 第 2 条）：有型号表走 vendor，否则 custom。 */
function defaultMethod(type) {
    const t = text(type).toLowerCase();
    if (RADIO_TYPES.includes(t)) return 'n1mm';
    if (PASSIVE_TYPES.includes(t)) return 'none';
    if (VENDOR_TYPES.includes(t)) return 'vendor';
    if (CUSTOM_TYPES.includes(t)) return 'custom';
    return '';
}

/** 存在控制链路：电台恒为 false（决议 1），none 与无源/基础设施同样为 false。 */
function hasControlLink(method, type) {
    const m = text(method).toLowerCase();
    if (domainOf(type) === 'radio') return false;
    return m === 'vendor' || m === 'custom';
}

/** 电台身份：access_json 优先、config 兜底（§3.2 C）。 */
function radioIdentity(logger, identity, config) {
    const src = identity && typeof identity === 'object' ? identity : {};
    const cfg = config && typeof config === 'object' ? config : {};
    const out = {
        logger: text(logger).toLowerCase(),
        identity: {
            computer: text(src.computer !== undefined ? src.computer : cfg.computer).slice(0, 100),
            radio_name: text(src.radio_name !== undefined ? src.radio_name : cfg.model).slice(0, 100),
            station_name: text(src.station_name).slice(0, 100),
            callsign: text(src.callsign).toUpperCase().slice(0, 20),
            radio_nr: radioNr(src.radio_nr !== undefined ? src.radio_nr : cfg.radio_nr),
            seat: text(src.seat !== undefined ? src.seat : cfg.seat).slice(0, 60)
        }
    };
    return out;
}

function radioNr(value) {
    const n = Number(value);
    return Number.isInteger(n) && n >= 1 && n <= 16 ? n : 0;
}

/** 电台的 access_json：logger 恒等于接入方式取值，身份字段按类型收敛。 */
function radioAccess(method, identity, config) {
    const built = radioIdentity(method, identity, config);
    built.logger = text(method).toLowerCase();
    return built;
}

/**
 * 旧配置推断（§3.5 回填表）。
 * 判定顺序与表一致：先排除无源/基础设施，再按类型的协议痕迹分 vendor / custom。
 * custom 一律留空 access_json，由 legacy fallback 继续走现有实现，行为不变。
 *
 * 但「手动」优先于一切协议痕迹：库里 access_mode='manual' 的控制类设备是人工登记的，
 * 它 config 里留着 host/protocol 只说明**以前**接过，不代表现在还要建链路。不先短路这一条，
 * 回填/读取兜底会把 manual 行推成 vendor/custom，链路照建、上报照收，与它自己的 manual 打架。
 */
function inferLegacy(row) {
    const type = text(row && row.type).toLowerCase();
    const config = parseObject(row && (row.config !== undefined ? row.config : row.config_json)) || {};
    if (text(row && row.access_mode) === 'manual' && domainOf(type) === 'control') {
        return {access_method: 'none', access_json: {}};
    }
    if (domainOf(type) === 'radio') {
        return {access_method: 'n1mm', access_json: radioAccess('n1mm', null, config)};
    }
    if (domainOf(type) === 'passive') return {access_method: 'none', access_json: {}};
    if (NO_CHOICE_TYPES.includes(type) || domainOf(type) === 'none') {
        return {access_method: '', access_json: {}};
    }
    if (type === 'amp') {
        // 判定口径与下发链路一致：commands.js 用 resolve()/transportOf() 决定走型号协议
        // 还是通用 MQTT 兼容路径，回填只有跟着同一条件走，才算「行为完全不变」。
        const known = !!ampModels.resolve(config.brand, config.model);
        return {access_method: known ? 'vendor' : 'custom', access_json: {}};
    }
    if (type === 'rotator') return {access_method: 'vendor', access_json: {}};
    if (type === 'switch' || type === 'matrix') {
        const definition = switchModels.resolve(type, config.brand, config.model);
        const generic = !definition || text(definition.id) === 'relay-board';
        return {access_method: generic ? 'custom' : 'vendor', access_json: {}};
    }
    return {access_method: 'custom', access_json: {}};
}

/** 递归脱敏：命中秘钥键名就替换为空串并计数，供 publicDevice 使用。 */
function scrubSecrets(value, state) {
    if (Array.isArray(value)) {
        for (const item of value) scrubSecrets(item, state);
        return value;
    }
    if (!value || typeof value !== 'object') return value;
    for (const key of Object.keys(value)) {
        const child = value[key];
        if (SECRET_KEYS.includes(key.toLowerCase())) {
            if (text(child) !== '' && child !== MASK) state.has_secret = true;
            value[key] = '';
            continue;
        }
        scrubSecrets(child, state);
    }
    return value;
}

/** 返回给前端的 access_json 与「是否已存秘钥」标记（§3.3 第 5 条）。 */
function publicAccess(access) {
    const copy = JSON.parse(JSON.stringify(access && typeof access === 'object' ? access : {}));
    const state = {has_secret: false};
    scrubSecrets(copy, state);
    return {access: copy, has_secret: state.has_secret};
}

/** 前端回填时秘钥是空串或占位符，一律沿用库里那份。 */
function restoreSecrets(incoming, existing) {
    if (!incoming || typeof incoming !== 'object') return;
    if (Array.isArray(incoming)) {
        incoming.forEach((item, index) => restoreSecrets(item, Array.isArray(existing) ? existing[index] : null));
        return;
    }
    for (const key of Object.keys(incoming)) {
        const child = incoming[key];
        const fromExisting = existing ? existing[key] : undefined;
        if (SECRET_KEYS.includes(key.toLowerCase())) {
            if ((child === '' || child === undefined || child === MASK) && text(fromExisting) !== '') {
                incoming[key] = fromExisting;
            }
            continue;
        }
        if (child && typeof child === 'object') restoreSecrets(child, fromExisting);
    }
}

function sizeError(access) {
    const bytes = Buffer.byteLength(JSON.stringify(access), 'utf8');
    if (bytes > MAX_ACCESS_JSON) {
        return fail(400, 'access-too-large', bytes + ' > ' + MAX_ACCESS_JSON);
    }
    return null;
}

/** 原厂分支只留覆盖项，自定义字段表/命令表一概不接受（§3.3 第 3 条）。 */
function normalizeVendorAccess(access) {
    const out = {};
    const model = text(access.model);
    if (model) out.model = model.slice(0, 100);
    if (access.protocol_override !== undefined) {
        const override = access.protocol_override;
        if (typeof override === 'string' && override.trim()) out.protocol_override = override.trim().slice(0, 40);
        else if (override === null || override === '') out.protocol_override = null;
        else return null;
    }
    return out;
}

function idList(list, limit) {
    if (!Array.isArray(list)) return null;
    if (list.length > limit) return null;
    const seen = new Set();
    for (const item of list) {
        const id = text(item && item.id);
        if (!FIELD_ID_PATTERN.test(id) || seen.has(id)) return null;
        seen.add(id);
    }
    return seen;
}

/**
 * 自定义分支校验：形状/边界（这里）+ 逐协议深校验（custom/schema.js）。
 *
 * 顺序是刻意的：保留边界与串口占用这类「一眼能看出错」的先报，
 * 幂等的大小检查在深校验之前跑，深校验补齐默认值后再确认一次大小。
 */
function normalizeCustomAccess(access, context) {
    const protocol = text(access.protocol).toLowerCase();
    if (!protocol) return {ok: true, value: {}};
    if (!PROTOCOLS.includes(protocol)) {
        return fail(400, 'invalid-access-protocol', PROTOCOLS.join('|'));
    }
    let out = JSON.parse(JSON.stringify(access));
    out.protocol = protocol;

    // 官方 JSON 协议预设：先套内置字段/命令包，再按自定义设备的同一套规则校验，
    // 保证预设与手工配置在库里是同一种形状（§4B 补充结论）。
    if (text(out.preset)) {
        if (!presets.get(out.preset)) {
            return fail(400, 'invalid-access-preset', text(out.preset));
        }
        const applied = presets.apply(out, {deviceId: text(context.id)});
        if (!applied.ok) return fail(400, applied.error, applied.detail);
        out = applied.value;
    }

    const fields = idList(out.fields, 128, 'field');
    if (out.fields !== undefined && fields === null) return fail(400, 'invalid-access-field', 'id/数量');
    const commands = out.commands;
    if (commands !== undefined && !Array.isArray(commands)) return fail(400, 'invalid-access-command', '数组');
    if (Array.isArray(commands) && commands.length > 64) return fail(400, 'invalid-access-command', '数量>64');
    if (Array.isArray(commands)) {
        const names = new Set();
        for (const command of commands) {
            const id = text(command && command.id);
            if (!FIELD_ID_PATTERN.test(id) || names.has(id)) return fail(400, 'invalid-access-command', id);
            names.add(id);
            const bindings = command.bindings;
            if (bindings !== undefined && !Array.isArray(bindings)) {
                return fail(400, 'invalid-access-command', id + ' bindings');
            }
            if (Array.isArray(bindings) && bindings.length > 8) {
                return fail(400, 'invalid-access-command', id + ' bindings>8');
            }
            if (Array.isArray(bindings) && fields) {
                for (const binding of bindings) {
                    const field = text(binding && binding.field);
                    if (!fields.has(field)) return fail(400, 'access-field-unbound', id + ' -> ' + field);
                }
            }
            const route = command.route;
            if (route && RESERVED_ROUTE_TYPES.includes(text(route.type).toLowerCase())) {
                return fail(400, 'access-route-type-reserved', text(route.type));
            }
        }
    }

    const connection = out.connection && typeof out.connection === 'object' ? out.connection : {};
    const prefix = text(connection.topic_prefix);
    // 预设必须占用官方命名空间，这正是它存在的意义；只有用户自定义前缀才查保留域。
    if (prefix && !out.preset && RESERVED_TOPIC_PREFIX.test(prefix)) {
        return fail(400, 'access-topic-prefix-reserved', prefix);
    }
    const url = text(connection.url || connection.base_url);
    if (url && isSelfUrl(url)) return fail(400, 'access-url-self-reference', url);

    if (text(connection.via) === 'local') {
        if (context.serialAvailable === false) {
            return fail(400, 'access-serial-unavailable', 'serialport 未安装或系统不支持');
        }
        const port = text(connection.serial_port);
        if (!port) return fail(400, 'access-serial-port-required', 'local');
        const taken = (context.devices || []).some(other => {
            if (!other || text(other.id) === text(context.id)) return false;
            const raw = other.access_json !== undefined ? other.access_json : other.access;
            const parsed = parseObject(raw) || {};
            const conn = parsed.connection;
            return conn && text(conn.via) === 'local' && text(conn.serial_port) === port;
        });
        if (taken) return fail(400, 'access-serial-port-in-use', port);
        out.connection.serial_port = port;
    }

    // 目标地址变了要能保存，但地址里的秘钥不能被「界面上没这一栏」冲掉。
    const previous = parseObject(context.existing && context.existing.access_json) || {};
    const previousConnection = previous.connection && typeof previous.connection === 'object'
        ? previous.connection : {};
    if (out.connection && typeof out.connection === 'object') {
        for (const key of SECRET_KEYS.concat(PRESERVED_CONNECTION_KEYS)) {
            if (out.connection[key] === undefined && previousConnection[key] !== undefined) {
                out.connection[key] = previousConnection[key];
            }
        }
    }

    const initialSize = sizeError(out);
    if (initialSize) return initialSize;

    // 逐协议深校验：连接项默认值、字段/命令 schema、模板与脚本编译。
    const deep = schema.normalize(out, {type: context.type, deviceId: context.id});
    if (!deep.ok) return {ok: false, status: deep.status || 400, error: deep.error, detail: deep.detail};
    const finalSize = sizeError(deep.value);
    if (finalSize) return finalSize;
    return {ok: true, value: deep.value};
}

/** 自定义 HTTP 不许回打平台自身，否则与官方 B 档入站接口成环（§4B 裁定 7）。 */
function isSelfUrl(value) {
    let parsed;
    try {
        parsed = new URL(value);
    } catch {
        return false;
    }
    if (parsed.pathname === '/api' || parsed.pathname.startsWith('/api/')) return true;
    const self = text(process.env.DX_SELF_ORIGIN).toLowerCase();
    if (!self) return false;
    return parsed.origin.toLowerCase() === self.toLowerCase();
}

/**
 * 射频端口数（§4C）：custom 的切换器/矩阵必须有几进几出。
 * 存量设备没填时按 defaultPortCounts() 同源默认补齐（迁移要求），
 * 只有显式提交了越界值或与切换器「1 进」冲突才拒绝。
 */
function normalizePortCounts(type, config, method) {
    const t = text(type).toLowerCase();
    if (method !== 'custom' || (t !== 'switch' && t !== 'matrix')) return null;
    const defaults = switchModels.defaultPortCounts(t, config) || {};
    // defaultPortCounts 用的是列名风格（in_count/out_count），历史调用方也可能给 in/out。
    const defaultIn = Number.isInteger(defaults.in_count) ? defaults.in_count : defaults.in;
    const defaultOut = Number.isInteger(defaults.out_count) ? defaults.out_count : defaults.out;
    const errors = [];
    let changed = false;
    const inRaw = config.in_count;
    const outRaw = config.out_count;
    if (inRaw === undefined || inRaw === null || inRaw === '') {
        if (Number.isInteger(defaultIn)) {
            config.in_count = defaultIn;
            changed = true;
        }
    } else if (t === 'switch' && Number(inRaw) !== 1) {
        errors.push(fail(400, 'access-port-in-immutable', '切换器固定 1 进'));
    } else if (!Number.isInteger(Number(inRaw)) || Number(inRaw) < 1 || Number(inRaw) > 16) {
        errors.push(fail(400, 'access-port-count-too-large', 'in_count 1-16'));
    }
    if (outRaw === undefined || outRaw === null || outRaw === '') {
        if (Number.isInteger(defaultOut)) {
            config.out_count = defaultOut;
            changed = true;
        }
    } else {
        const out = Number(outRaw);
        const max = t === 'switch' ? 64 : 32;
        if (!Number.isInteger(out) || out < 1 || out > max || out * Number(config.in_count || 1) > 256) {
            errors.push(fail(400, 'access-port-count-too-large', t === 'switch' ? 'out_count 1-64' : 'in×out≤256'));
        }
    }
    return {errors, changed};
}

/**
 * 接入方式与协议定义的统一入口。
 * existing 提供「未提交就沿用」的基线，避免只改名字的保存把协议定义清空。
 */
function normalizeAccess(input, context) {
    const type = text(input && input.type).toLowerCase();
    const domain = domainOf(type);
    const existing = context && context.existing ? context.existing : null;
    const methods = supportedMethods(type);
    if (!methods.length) {
        return {ok: true, access_method: '', access_json: {}, domain};
    }
    const submitted = text(input && (input.access_method !== undefined ? input.access_method
        : existing && existing.access_method)).toLowerCase();
    const fallback = existing && existing.access_method ? text(existing.access_method).toLowerCase() : '';
    let method = submitted || fallback || defaultMethod(type);
    /*
     * 越界值处理（docs/device-field-matrix.md §3「存量兼容」，修缺陷 U2）：
     * 库里确实存在 swr / tower 的 `vendor` 行——那是旧界面把全量 CONTROL_METHODS
     * 发给没有原厂型号表的类型留下的历史脏值。这一种按「存量降级」改写为 custom，
     * 并在 access_json 上挂 `degraded` 标记供快照/界面提示，绝不能让旧设备一保存就失败；
     * 其余越界值仍按原错误码 `invalid-access-method` 拒绝。
     */
    let degraded = '';
    if (!methods.includes(method)) {
        if (method === 'vendor' && CUSTOM_TYPES.includes(text(type).toLowerCase())) {
            method = 'custom';
            degraded = 'vendor-catalog-missing';
        } else {
            return fail(400, 'invalid-access-method', methods.join('|'));
        }
    }

    if (domain === 'radio') {
        const raw = parseObject(input && input.access !== undefined ? input.access : input && input.access_json);
        if (raw === null) return fail(400, 'invalid-access-json', '不是对象');
        const identity = raw.identity || (raw.identity === undefined && existing
            ? (parseObject(existing.access_json) || {}).identity : null);
        /*
         * 身份兜底顺序 = access_json.identity → 本次提交的 config → 存量库的 config
         * （矩阵 §4「identity = access_json.identity ?? config_json」）。radioIdentity() 只在
         * identity 里**没有**这个键时才读 config，所以显式提交空串仍然是「用户清空」的语义。
         */
        const legacyConfig = Object.assign({}, existing && existing.config,
            input.raw_config, input.config);
        return {
            ok: true,
            access_method: method,
            access_json: radioAccess(method, identity, legacyConfig),
            domain,
            degraded
        };
    }

    if (method === 'none') return {ok: true, access_method: 'none', access_json: {}, domain, degraded};

    const incoming = input.access !== undefined ? input.access : input.access_json;
    const parsed = parseObject(incoming !== undefined && incoming !== null ? incoming
        : existing && existing.access_json);
    if (parsed === null) return fail(400, 'invalid-access-json', '不是对象');
    // 克隆一份再补缺：不能改动调用方传进来的对象。
    const raw = Object.assign({}, parsed);
    /*
     * 界面没有 ack 编辑项，表单回传的 access 里也没有这个键。若不在这里补回，
     * 一次普通保存就会把预设的 ACK 配置（以及「等 15s 回执」的语义）无声清掉。
     * 显式提交 `ack: null` 仍然表示「关闭 ACK」，并在此后各次保存里保持关闭。
     */
    const previous = parseObject(existing && existing.access_json) || {};
    if (raw.ack === undefined && previous.ack !== undefined) {
        raw.ack = previous.ack;
    }
    /*
     * 关闭 ACK 时把原来那份 spec（topic/match/timeout_ms）留在 ack_off 里，重新勾选时
     * 恢复它，而不是退化成协议默认的 15000ms。现场把超时改成 1500ms 的人，开关一次
     * ACK 就丢配置，属于「界面没说、结果悄悄变了」。ack_off 只认服务端存的这份，
     * 客户端提交的同名键一律丢弃，避免用它伪造一个没校验过的 spec。
     */
    delete raw.ack_off;
    const lastAckSpec = isPlainObject(previous.ack) ? previous.ack
        : (isPlainObject(previous.ack_off) ? previous.ack_off : null);
    if (raw.ack === true && lastAckSpec) raw.ack = JSON.parse(JSON.stringify(lastAckSpec));

    if (method === 'vendor') {
        const value = normalizeVendorAccess(raw);
        if (value === null) return fail(400, 'invalid-access-json', 'protocol_override');
        const tooLarge = sizeError(value);
        if (tooLarge) return tooLarge;
        return {ok: true, access_method: 'vendor', access_json: value, domain, degraded};
    }

    restoreSecrets(raw, existing ? parseObject(existing.access_json) : null);
    const custom = normalizeCustomAccess(raw, Object.assign({}, context, {id: input.id, type}));
    if (!custom.ok) return custom;
    /* degraded 只在本次真的发生降级时存在：它是服务端标记，不是用户可编辑字段，
     * 前端把 existing.access_json 原样回传时不能让它粘在记录上或伪造出来。 */
    if (degraded) custom.value.degraded = degraded;
    else delete custom.value.degraded;
    // 关闭态只留 ack:false + ack_off（关闭前的 spec），重新勾选才有东西可恢复。
    if (lastAckSpec && custom.value.ack === false) {
        custom.value.ack_off = JSON.parse(JSON.stringify(lastAckSpec));
    }
    const tooLarge = sizeError(custom.value);
    if (tooLarge) return tooLarge;
    return {ok: true, access_method: 'custom', access_json: custom.value, domain, degraded};
}

/**
 * 回填计划（§3.5）：只处理 access_method 为空且能推出有效值的设备，已有值一律不动，
 * 因此可以随启动重复执行并收敛到 written=0。SQL 由 storage 层拼，这里只出判定结果。
 */
function backfillPlan(rows) {
    const result = {items: [], written: 0, skipped: 0, failed: 0, failedIds: []};
    for (const row of Array.isArray(rows) ? rows : []) {
        const id = text(row && (row.id || row.device_id));
        if (!id) {
            result.failed++;
            continue;
        }
        if (text(row.access_method) !== '') {
            result.skipped++;
            continue;
        }
        let inferred;
        try {
            inferred = inferLegacy(row);
        } catch (error) {
            result.failed++;
            result.failedIds.push(id);
            continue;
        }
        // camera/serial 这类没有接入方式域的类型推不出值，写空串等于没写，
        // 每次开机都重播一遍 UPDATE 会让回填永远收敛不到 0。
        if (!text(inferred.access_method)) {
            result.skipped++;
            continue;
        }
        result.items.push({id, access_method: inferred.access_method, access_json: inferred.access_json});
        result.written++;
    }
    return result;
}

/** 无控制链路时 access_mode 强制 manual；只作用于有型号表/自定义链路的类型。 */
function forcesManual(method, type) {
    const domain = domainOf(type);
    if (domain !== 'control') return false;
    return text(method) === 'none';
}

/**
 * 「这台设备没有链路，一切按人工登记处理」的唯一判定。
 *
 * `access_mode` 已从用户选项退化成纯派生列（none→manual，其余→auto，且只在 control 域
 * 可能为 manual），真值源是 `access_method`，所以下游（轮询、建链、下发、上报、徽标）
 * 一律读本函数，不再各自比 `access_mode`：
 *   - 非 control 域（电台 / 无源件 / 摄像头 / 串口服务器）恒 false——它们本来就没有
 *     接入通道，库里残留的 manual 不该把电台的报文状态或无源件的徽标翻成「手动/离线」，
 *     与 `model.publicDevice` 的投影同一口径（门禁 T9 对账）；
 *   - 有接入方式：manual ⟺ `access_method='none'`，与 `forcesManual` 同一条规则；
 *   - 接入方式还没回填（''）的存量行：退回读旧的 `access_mode`，升级前后行为一致。
 */
function isManual(device) {
    if (!device || domainOf(device.type) !== 'control') return false;
    const method = text(device.access_method).toLowerCase();
    return method ? method === 'none' : text(device.access_mode) === 'manual';
}

module.exports = {
    CONTROL_METHODS,
    RADIO_METHODS,
    PROTOCOLS,
    MAX_ACCESS_JSON,
    MASK,
    // 秘钥名单（B2 门禁对账用）：值由 custom/schema.js 的 ACCESS_SECRET_KEYS 提供，此处不再另写一份。
    SECRET_KEYS,
    PASSIVE_TYPES,
    NO_CHOICE_TYPES,
    CUSTOM_TYPES,
    VENDOR_CATALOG_TYPES,
    ACCESS_MODE_TYPES,
    METHOD_OPTIONS,
    RESERVED_TOPIC_PREFIX,
    RESERVED_ROUTE_TYPES,
    domainOf,
    methodOptions,
    supportedMethods,
    defaultMethod,
    hasControlLink,
    forcesManual,
    isManual,
    inferLegacy,
    backfillPlan,
    radioIdentity,
    normalizeAccess,
    normalizePortCounts,
    publicAccess,
    parseObject
};
