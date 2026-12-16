'use strict';

/**
 * 自定义设备的协议 schema（§5、§6）：连接项、字段表、命令表的归一化与校验。
 *
 * 只负责「能不能存下来、存得对不对」，不碰 I/O。所有默认值在这里补齐一次，
 * 适配器与前端都读同一份结果，避免三处各有一套缺省规则。
 *
 * 错误码与 §3.3 / §8.6 对齐：
 *   invalid-access-field / invalid-access-command / access-field-unbound /
 *   access-field-not-writable / access-missing-host / access-missing-port /
 *   access-expr-* / access-template-* / invalid-command-param
 */

const expr = require('./expr.js');
const templates = require('./templates.js');
const convert = require('./convert.js');

const PROTOCOLS = ['modbus-tcp', 'modbus-rtu', 'serial-server', 'mqtt', 'http', 'tcp', 'udp'];
const FIELD_TYPES = ['bool', 'u8', 'u16', 'i16', 'u32', 'i32', 'f32', 'string', 'enum', 'bits'];
const COMMAND_MODES = ['set', 'pulse', 'hold'];
const PRESENCE_MODES = ['lwt', 'heartbeat', 'poll'];
const BYTE_ORDERS = ['ABCD', 'BADC', 'CDAB', 'DCBA'];
const WORD_ORDERS = ['big', 'little'];
const ENCODINGS = ['ascii', 'hex'];
const TERMINATORS = ['none', 'CR', 'LF', 'CRLF'];
const BAUD_RATES = [300, 1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];
const SERIAL_PARITY = ['none', 'even', 'odd'];
const FIELD_ID = /^[a-z][a-z0-9_]{0,31}$/;
const MAX_FIELDS = 128;
const MAX_COMMANDS = 64;
const MAX_BINDINGS = 8;
/** 端口类参数名：切换器/矩阵的档位必须落在 port_plan 的区间内（§4C）。 */
const PORT_ARGS = ['outlet', 'port', 'channel', 'in', 'out'];

function text(value) {
    return String(value === undefined || value === null ? '' : value).trim();
}

function fail(error, detail) {
    return {ok: false, status: 400, error, detail: detail || ''};
}

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function intIn(value, low, high) {
    const n = Number(value);
    return Number.isInteger(n) && n >= low && n <= high ? n : null;
}

function pick(raw, keys) {
    for (const key of keys) {
        if (raw[key] !== undefined && raw[key] !== null && text(raw[key]) !== '') return raw[key];
    }
    return undefined;
}

/* -------------------------------------------------------------- 连接项 */

const CONNECTION_DEFAULTS = {
    'modbus-tcp': {port: 502, unit_id: 1, timeout_ms: 2000, retries: 0, byte_order: 'ABCD',
        word_order: 'big', poll_interval_ms: 2000, max_read_registers: 125},
    'modbus-rtu': {via: 'serial_server', unit_id: 1, baud: 9600, data_bits: 8, stop_bits: 1,
        parity: 'none', timeout_ms: 2000, inter_frame_ms: 30, retries: 0, byte_order: 'ABCD',
        encoding: 'hex', poll_interval_ms: 5000},
    'serial-server': {via: 'serial_server', baud: 9600, data_bits: 8, stop_bits: 1, parity: 'none',
        encoding: 'ascii', terminator: 'none', timeout_ms: 2000, poll_interval_ms: 5000},
    mqtt: {port: 1883, tls: false, qos: 0, keepalive: 60, retain: false, timeout_ms: 3000},
    http: {auth: 'none', timeout_ms: 2000, verify_tls: true, poll_interval_ms: 5000, method: 'GET'},
    tcp: {encoding: 'ascii', terminator: 'none', timeout_ms: 2000, retries: 1, reconnect_ms: 3000,
        expect_reply: true},
    udp: {encoding: 'ascii', terminator: 'none', timeout_ms: 2000, retries: 1, expect_reply: true}
};

function numberField(out, raw, key, low, high, label) {
    const value = raw[key];
    if (value === undefined || value === null || text(value) === '') return null;
    const n = intIn(value, low, high);
    if (n === null) return fail('invalid-access-field', (label || key) + ' ' + low + '-' + high);
    out[key] = n;
    return null;
}

function enumField(out, raw, key, allowed, label) {
    const value = text(raw[key]);
    if (!value) return null;
    if (!allowed.includes(value)) return fail('invalid-access-field', (label || key) + ' ' + allowed.join('|'));
    out[key] = value;
    return null;
}

function boolField(out, raw, key) {
    if (raw[key] === undefined) return;
    out[key] = raw[key] === true || raw[key] === 'true' || raw[key] === 1 || raw[key] === '1';
}

/** 连接项归一化：协议默认值 → 用户值 → 必填项检查。 */
function normalizeConnection(protocol, rawInput) {
    const raw = isPlainObject(rawInput) ? rawInput : {};
    const defaults = CONNECTION_DEFAULTS[protocol] || {};
    const out = Object.assign({}, defaults);

    // host 的三个别名：mqtt 里叫 broker，http 里叫 base_url/url，其余叫 host。
    const host = pick(raw, ['host', 'broker']);
    if (host !== undefined) out.host = text(host).slice(0, 200);
    const url = pick(raw, protocol === 'http' ? ['base_url', 'url'] : ['url']);
    if (url !== undefined) out.url = text(url).slice(0, 500);

    for (const key of ['username', 'password', 'token', 'client_id', 'topic_prefix', 'poll_path',
        'status_topic', 'state_topic', 'serial_port', 'serial_device_id', 'encoding', 'terminator',
        'parity', 'byte_order', 'word_order', 'auth', 'presence', 'method']) {
        if (raw[key] === undefined) continue;
        const value = text(raw[key]);
        if (value) out[key] = value.slice(0, 300);
        else delete out[key];
    }

    const numeric = [
        ['port', 1, 65535], ['local_port', 0, 65535], ['unit_id', 1, 247], ['timeout_ms', 100, 60000],
        ['retries', 0, 3], ['poll_interval_ms', 200, 600000], ['max_read_registers', 1, 125],
        ['inter_frame_ms', 10, 500], ['keepalive', 10, 300], ['qos', 0, 2], ['reconnect_ms', 500, 60000],
        ['data_bits', 5, 8], ['stop_bits', 1, 2], ['baud', 300, 921600], ['read_timeout_ms', 100, 30000]
    ];
    for (const [key, low, high] of numeric) {
        const error = numberField(out, raw, key, low, high);
        if (error) return error;
    }
    if (raw.baud !== undefined && text(raw.baud) !== '' && !BAUD_RATES.includes(Number(raw.baud))) {
        return fail('invalid-access-field', 'baud');
    }
    for (const [key, allowed] of [['parity', SERIAL_PARITY], ['encoding', ENCODINGS],
        ['terminator', TERMINATORS], ['byte_order', BYTE_ORDERS], ['word_order', WORD_ORDERS]]) {
        const error = enumField(out, raw, key, allowed);
        if (error) return error;
    }
    for (const key of ['tls', 'retain', 'verify_tls', 'expect_reply']) boolField(out, raw, key);

    const via = text(raw.via).toLowerCase();
    if (via) {
        if (!['serial_server', 'serial_bound', 'local'].includes(via)) {
            return fail('invalid-access-field', 'via ' + via);
        }
        out.via = via;
    }

    const auth = text(raw.auth).toLowerCase();
    if (auth) {
        if (!['none', 'basic', 'bearer'].includes(auth)) return fail('invalid-access-field', 'auth ' + auth);
        out.auth = auth;
    }

    const headers = raw.headers;
    if (headers !== undefined) {
        if (!isPlainObject(headers)) return fail('invalid-access-field', 'headers');
        if (Object.keys(headers).length > 20) return fail('invalid-access-field', 'headers>20');
        out.headers = {};
        for (const key of Object.keys(headers)) {
            out.headers[String(key).slice(0, 100)] = text(headers[key]).slice(0, 500);
        }
    }

    // 必填项：本地 COM 不需要 host/port，其余协议都要。
    const local = out.via === 'local';
    if (!local) {
        if (protocol === 'http') {
            if (!out.url) return fail('access-missing-host', 'base_url');
            if (!/^https?:\/\//i.test(out.url)) return fail('access-missing-host', 'base_url scheme');
        } else if (!out.host) {
            return fail('access-missing-host', protocol);
        }
    }
    if (protocol === 'http' && !out.poll_path && raw.poll_path !== undefined) delete out.poll_path;
    if (local) {
        if (!out.serial_port) return fail('access-serial-port-required', 'local');
        for (const key of ['baud', 'data_bits', 'stop_bits', 'parity']) {
            if (out[key] === undefined) out[key] = CONNECTION_DEFAULTS['serial-server'][key];
        }
    }
    if (out.topic_prefix && !out.topic_prefix.includes('/')) {
        return fail('invalid-access-field', 'topic_prefix 至少两段');
    }
    return {ok: true, connection: out};
}

/* -------------------------------------------------------------- 字段表 */

function normalizeField(raw, protocol, seen) {
    if (!isPlainObject(raw)) return fail('invalid-access-field', '不是对象');
    const id = text(raw.id);
    if (!FIELD_ID.test(id)) return fail('invalid-access-field', id || '(空 id)');
    if (seen.has(id)) return fail('invalid-access-field', '重复 ' + id);
    seen.add(id);

    const dataType = text(raw.data_type || raw.type).toLowerCase();
    if (!FIELD_TYPES.includes(dataType)) return fail('invalid-access-field', id + ' data_type ' + dataType);

    const field = {
        id,
        label: text(raw.label).slice(0, 60) || id,
        data_type: dataType,
        unit: text(raw.unit).slice(0, 16),
        scale: Number.isFinite(Number(raw.scale)) ? Number(raw.scale) : 1,
        offset: Number.isFinite(Number(raw.offset)) ? Number(raw.offset) : 0,
        // readonly 是旧写法，一并认；默认只读，写字段必须显式 writable。
        writable: raw.writable === true || raw.writable === 'true' || raw.readonly === false,
        stale_ms: intIn(raw.stale_ms, 0, 3600000) || 0
    };
    if (raw.enum !== undefined) {
        if (!isPlainObject(raw.enum) && !Array.isArray(raw.enum)) return fail('invalid-access-field', id + ' enum');
        field.enum = raw.enum;
    }
    if (raw.expr !== undefined && text(raw.expr) !== '') {
        const checked = expr.validate(raw.expr);
        if (!checked.ok) return fail(checked.error, id);
        field.expr = text(raw.expr);
    }
    if (raw.read !== undefined) {
        if (!isPlainObject(raw.read)) return fail('invalid-access-field', id + ' read');
        if (protocol.startsWith('modbus')) {
            const fc = intIn(raw.read.fc, 1, 4);
            const addr = intIn(raw.read.addr, 0, 65535);
            const count = intIn(raw.read.count, 1, 125);
            if (fc === null || addr === null || count === null) {
                return fail('invalid-access-field', id + ' read fc/addr/count');
            }
            field.read = {fc, addr, count};
            if (raw.read.type !== undefined) field.read.type = text(raw.read.type).slice(0, 16);
        } else {
            const readTemplate = readTemplateError(raw.read, id);
            if (readTemplate) return readTemplate;
            field.read = cloneShallow(raw.read);
        }
    }
    if (raw.write !== undefined) {
        if (!isPlainObject(raw.write)) return fail('invalid-access-field', id + ' write');
        if (!field.writable) return fail('access-field-not-writable', id);
        if (protocol.startsWith('modbus')) {
            const fc = intIn(raw.write.fc, 5, 16);
            const addr = intIn(raw.write.addr, 0, 65535);
            if (fc === null || addr === null || ![5, 6, 15, 16].includes(fc)) {
                return fail('invalid-access-field', id + ' write fc/addr');
            }
            field.write = {fc, addr};
            if (Array.isArray(raw.write.range) && raw.write.range.length === 2) {
                const low = intIn(raw.write.range[0], -2147483648, 4294967295);
                const high = intIn(raw.write.range[1], -2147483648, 4294967295);
                if (low !== null && high !== null) field.write.range = [low, high];
            }
        } else {
            field.write = cloneShallow(raw.write);
        }
        for (const key of ['frame', 'request', 'payload_template', 'body_template', 'path', 'body']) {
            const value = field.write[key];
            if (value === undefined || text(value) === '') continue;
            const encoding = key === 'frame' ? 'hex' : 'text';
            const checked = templates.validate(value, encoding);
            if (!checked.ok) return fail(checked.error, id + '.' + key);
        }
    }
    return {ok: true, field};
}

function normalizeFields(protocol, raw) {
    if (raw === undefined) return {ok: true, fields: [], byId: {}};
    if (!Array.isArray(raw)) return fail('invalid-access-field', '数组');
    if (raw.length > MAX_FIELDS) return fail('invalid-access-field', '数量> ' + MAX_FIELDS);
    const seen = new Set();
    const fields = [];
    for (const item of raw) {
        const result = normalizeField(item, protocol, seen);
        if (!result.ok) return result;
        fields.push(result.field);
    }
    const byId = {};
    for (const field of fields) byId[field.id] = field;
    return {ok: true, fields, byId};
}

/* -------------------------------------------------------------- 命令表 */

const COMMAND_EXTRA_KEYS = ['frame', 'request', 'command_topic', 'payload_template', 'method', 'path',
    'body_template', 'success_status', 'success_path', 'expect_reply', 'success_match', 'state_topic',
    'preset'];

function normalizeBinding(raw, byId, commandId) {
    if (!isPlainObject(raw)) return fail('invalid-access-command', commandId + ' binding');
    const field = text(raw.field);
    if (!byId[field]) return fail('access-field-unbound', commandId + ' -> ' + field);
    if (!byId[field].writable) return fail('access-field-not-writable', commandId + ' -> ' + field);
    const binding = {field};
    if (raw.value !== undefined) binding.value = raw.value;
    if (raw.arg !== undefined) {
        const arg = text(raw.arg);
        if (!FIELD_ID.test(arg)) return fail('invalid-access-command', commandId + ' arg ' + arg);
        binding.arg = arg;
    }
    if (raw.transform !== undefined) {
        if (!isPlainObject(raw.transform)) return fail('invalid-access-command', commandId + ' transform');
        if (raw.transform.clamp !== undefined && !Array.isArray(raw.transform.clamp)) {
            return fail('invalid-access-command', commandId + ' clamp');
        }
        binding.transform = cloneShallow(raw.transform);
    }
    if (raw.expr !== undefined && text(raw.expr) !== '') {
        const checked = expr.validate(raw.expr);
        if (!checked.ok) return fail(checked.error, commandId + ' binding');
        binding.expr = text(raw.expr);
    }
    if (binding.value === undefined && binding.arg === undefined && binding.expr === undefined) {
        return fail('invalid-access-command', commandId + ' 缺少 value/arg');
    }
    return {ok: true, binding};
}

function normalizeCommands(protocol, raw, byId, type) {
    if (raw === undefined) return {ok: true, commands: []};
    if (!Array.isArray(raw)) return fail('invalid-access-command', '数组');
    if (raw.length > MAX_COMMANDS) return fail('invalid-access-command', '数量> ' + MAX_COMMANDS);
    const names = new Set();
    const commands = [];
    for (const item of raw) {
        if (!isPlainObject(item)) return fail('invalid-access-command', '不是对象');
        const id = text(item.id);
        if (!FIELD_ID.test(id)) return fail('invalid-access-command', id || '(空 id)');
        if (names.has(id)) return fail('invalid-access-command', '重复 ' + id);
        names.add(id);

        const mode = text(item.mode).toLowerCase();
        const command = {
            id,
            label: text(item.label).slice(0, 60) || id,
            mode: mode ? mode : 'set',
            // 切换器/矩阵/塔的动作默认进 TX 互锁，与手动设备的既有语义一致。
            interlock: item.interlock === undefined
                ? ['switch', 'matrix', 'tower'].includes(text(type).toLowerCase())
                : item.interlock === true || item.interlock === 'true',
            confirm_ms: intIn(item.confirm_ms, 0, 60000) || 0
        };
        if (!COMMAND_MODES.includes(command.mode)) {
            return fail('invalid-access-command', id + ' mode ' + command.mode);
        }
        const bindings = item.bindings === undefined ? [] : item.bindings;
        if (!Array.isArray(bindings)) return fail('invalid-access-command', id + ' bindings');
        if (bindings.length > MAX_BINDINGS) return fail('invalid-access-command', id + ' bindings> ' + MAX_BINDINGS);
        command.bindings = [];
        for (const binding of bindings) {
            const parsed = normalizeBinding(binding, byId, id);
            if (!parsed.ok) return parsed;
            command.bindings.push(parsed.binding);
        }
        for (const key of COMMAND_EXTRA_KEYS) {
            if (item[key] === undefined || text(item[key]) === '') continue;
            if (key === 'interlock' || key === 'confirm_ms') continue;
            const encoding = key === 'frame' ? 'hex' : 'text';
            if (typeof item[key] === 'string' && key !== 'success_status' && key !== 'expect_reply') {
                const checked = templates.validate(item[key], encoding);
                if (!checked.ok) return fail(checked.error, id + '.' + key);
            }
            command[key] = item[key];
        }
        if (item.protocol !== undefined) {
            const override = text(item.protocol).toLowerCase();
            if (!PROTOCOLS.includes(override)) return fail('invalid-access-command', id + ' protocol');
            command.protocol = override;
        }
        // 自定义设备统一走 type='custom' 路由，不允许声明平台保留域（§4B #1）。
        if (item.route !== undefined) {
            if (!isPlainObject(item.route) || text(item.route.type).toLowerCase() !== 'custom') {
                return fail('access-route-type-reserved', id);
            }
            command.route = {domain: 'custom', command_id: id};
        }
        commands.push(command);
    }
    return {ok: true, commands};
}

function cloneShallow(value) {
    return JSON.parse(JSON.stringify(value));
}

/** 读侧帧/请求模板也必须在保存期解析一遍，别等轮询时才发现占位符写错。 */
function readTemplateError(read, id) {
    for (const [key, encoding] of [['request', 'text'], ['frame', 'hex'], ['cmd', 'text']]) {
        const value = read && read[key];
        if (value === undefined || text(value) === '') continue;
        const checked = templates.validate(value, encoding);
        if (!checked.ok) return fail(checked.error, id + '.read.' + key);
    }
    return null;
}

/* -------------------------------------------------------------- 汇总 */

function normalizePresence(raw, protocol) {
    const source = isPlainObject(raw) ? raw : {};
    const mode = text(source.mode).toLowerCase();
    // 自定义设备通常只能靠心跳或轮询；官方 A 档预设显式给 lwt。
    const resolved = PRESENCE_MODES.includes(mode) ? mode : (protocol === 'mqtt' ? 'heartbeat' : 'poll');
    const out = {mode: resolved};
    out.stale_ms = intIn(source.stale_ms, 500, 3600000) || (resolved === 'poll' ? 15000 : 60000);
    return out;
}

function normalizeAck(raw) {
    if (raw === undefined || raw === null) return {ok: true, ack: null};
    if (!isPlainObject(raw)) return fail('invalid-access-command', 'ack');
    const topic = text(raw.topic);
    if (!topic) return fail('invalid-access-command', 'ack.topic');
    return {
        ok: true,
        ack: {
            topic: topic.slice(0, 300),
            match: text(raw.match) === 'seq' ? 'seq' : 'msg_id',
            timeout_ms: intIn(raw.timeout_ms, 200, 60000) || 15000
        }
    };
}

/**
 * 自定义分支的总入口。protocol 为空时返回空对象（legacy fallback，行为不变）。
 * @returns {{ok: true, value: object}|{ok:false, status: number, error: string, detail: string}}
 */
function normalize(accessInput, options) {
    const raw = isPlainObject(accessInput) ? accessInput : {};
    const protocol = text(raw.protocol).toLowerCase();
    if (!protocol) return {ok: true, value: {}};
    if (!PROTOCOLS.includes(protocol)) return fail('invalid-access-protocol', PROTOCOLS.join('|'));

    const connection = normalizeConnection(protocol, raw.connection);
    if (!connection.ok) return connection;

    const fields = normalizeFields(protocol, raw.fields);
    if (!fields.ok) return fields;

    const commands = normalizeCommands(protocol, raw.commands, fields.byId, options && options.type);
    if (!commands.ok) return commands;

    const ack = normalizeAck(raw.ack);
    if (!ack.ok) return ack;

    const value = {
        protocol,
        connection: connection.connection,
        fields: fields.fields,
        commands: commands.commands,
        presence: normalizePresence(raw.presence, protocol)
    };
    if (ack.ack) value.ack = ack.ack;
    if (raw.preset !== undefined && text(raw.preset) !== '') value.preset = text(raw.preset);
    if (raw.notes !== undefined) value.notes = text(raw.notes);
    return {ok: true, value};
}

/**
 * 命令参数的端口区间校验（§4C）：切换器/矩阵的 outlet/port/channel 必须落在
 * 当前 port_plan 内。放在保存期做，避免下发时才 400。
 */
function commandRangeErrors(value, config, type) {
    const t = text(type).toLowerCase();
    if (t !== 'switch' && t !== 'matrix') return [];
    const access = value && value.commands ? value : null;
    if (!access) return [];
    const inCount = Number(config && config.in_count);
    const outCount = Number(config && config.out_count);
    const errors = [];
    for (const command of access.commands) {
        // 内置预设的区间由 port_plan 在**下发时**按实际端口数校验，
        // 保存期只拦用户自建命令的区间声明（预设引用的是型号/上报的端口数）。
        if (command.preset) continue;
        for (const binding of command.bindings || []) {
            if (!PORT_ARGS.includes(text(binding.arg))) continue;
            const isIn = text(binding.arg) === 'in' || text(binding.arg) === 'selected_in';
            const range = isIn ? [1, inCount] : [1, outCount];
            if (!Number.isFinite(range[1])) continue;
            const declared = binding.transform && Array.isArray(binding.transform.clamp)
                ? binding.transform.clamp : null;
            if (!declared) {
                errors.push(fail('invalid-command-param', command.id + '.' + binding.arg + ' 需要 range'));
                continue;
            }
            if (Number(declared[1]) > range[1] || Number(declared[0]) < range[0]) {
                errors.push(fail('invalid-command-param', command.id + '.' + binding.arg +
                    ' 超出 ' + range[0] + '-' + range[1]));
            }
        }
    }
    return errors;
}

module.exports = {
    PROTOCOLS,
    FIELD_TYPES,
    COMMAND_MODES,
    PRESENCE_MODES,
    CONNECTION_DEFAULTS,
    FIELD_ID,
    MAX_FIELDS,
    MAX_COMMANDS,
    MAX_BINDINGS,
    PORT_ARGS,
    normalize,
    normalizeConnection,
    normalizeFields,
    normalizeCommands,
    normalizePresence,
    commandRangeErrors,
    rangeOf: convert.rangeOf
};
