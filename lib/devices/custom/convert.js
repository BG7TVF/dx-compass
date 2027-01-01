'use strict';

/**
 * 字段值换算与绑定解析（§6.3 / §6.4）。
 *
 * 声明式管线承担 90% 的换算：clamp → scale → offset → enum → 位打包；
 * 剩下 10% 由高级设置里的受限表达式（expr.js）覆盖，脚本优先于声明式。
 * 这里全部是纯函数，便于单测把每个方向都钉住。
 */

const expr = require('./expr.js');

/** 字段数据类型 → 数值范围（无符号按位宽，有符号按补码）。 */
const RANGES = {
    bool: [0, 1],
    u8: [0, 255],
    u16: [0, 65535],
    i16: [-32768, 32767],
    u32: [0, 4294967295],
    i32: [-2147483648, 2147483647],
    f32: null,
    json: null,
    string: null,
    enum: null,
    bits: null
};

function text(value) {
    return String(value === undefined || value === null ? '' : value).trim();
}

function toNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
}

function fail(error, detail) {
    return {ok: false, error, detail: detail || ''};
}

function clamp(value, range) {
    if (!Array.isArray(range) || range.length !== 2) return value;
    const low = Math.min(toNumber(range[0]), toNumber(range[1]));
    const high = Math.max(toNumber(range[0]), toNumber(range[1]));
    return Math.min(Math.max(toNumber(value), low), high);
}

function scaleOf(field) {
    const source = field || {};
    const scale = Number.isFinite(Number(source.scale)) && Number(source.scale) !== 0
        ? Number(source.scale) : 1;
    const offset = Number.isFinite(Number(source.offset)) ? Number(source.offset) : 0;
    return {scale, offset};
}

/**
 * 原始值 → 工程值（读方向）：raw ÷ scale + offset，再按 enum 映射成文本。
 * scale 的口径是「一个工程单位对应几个原始计数」（如 0.1 W → scale=10），
 * 与写方向的 (engineering - offset) × scale 严格互逆。
 */
function decode(field, raw) {
    const {scale, offset} = scaleOf(field);
    const type = text(field && field.data_type).toLowerCase();
    // JSON 字段（如切换器的 ports 映射）原样返回，不能走数值换算。
    if (type === 'json') return raw;
    /* 字符串字段（如心跳里的 `data.state: "idle"`）同样原样返回：走数值路径会被
     * Number('idle') 兜成 0，界面就显示成「状态 0」，看起来像设备报了故障。 */
    if (type === 'string') return raw;
    const engineering = toNumber(raw) / scale + offset;
    if (type === 'bool') return engineering !== 0;
    if (type === 'enum') {
        const table = field && field.enum && typeof field.enum === 'object' ? field.enum : null;
        if (table && Object.prototype.hasOwnProperty.call(table, String(Math.trunc(engineering)))) {
            return table[String(Math.trunc(engineering))];
        }
    }
    return engineering;
}

/** 工程值 → 原始值（写方向）：先按 enum 反查，再按 (value - offset) × scale 打包。 */
function encode(field, value) {
    const {scale, offset} = scaleOf(field);
    const type = text(field && field.data_type).toLowerCase();
    if (type === 'json') return value;
    let engineering = value;
    if (type === 'bool') {
        engineering = value === true || value === 'true' || value === 1 || value === '1' ? 1 : 0;
    } else if (type === 'enum') {
        engineering = enumCode(field, value);
    }
    const raw = (toNumber(engineering) - offset) * scale;
    const range = RANGES[type];
    const bounded = range ? clamp(raw, range) : raw;
    return type === 'f32' ? bounded : Math.round(bounded);
}

/** enum 表既接受 {0:'off'} 也接受 ['off','on']，反查时两者都认。 */
function enumCode(field, value) {
    const table = field && field.enum;
    if (Array.isArray(table)) {
        const index = table.findIndex(item => String(item) === String(value));
        if (index >= 0) return index;
    } else if (table && typeof table === 'object') {
        for (const key of Object.keys(table)) {
            if (String(table[key]) === String(value)) return Number(key);
        }
    }
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : 0;
}

/** 位打包：把 [{index, on}] 合成一个整数，供 {hex:n:be} 直接渲染。 */
function packBits(list) {
    let out = 0;
    for (const item of Array.isArray(list) ? list : []) {
        const index = Number(item && item.index);
        if (!Number.isInteger(index) || index < 0 || index > 31) continue;
        if (item.on) out |= (1 << index);
    }
    return out >>> 0;
}

/**
 * 单个绑定的取值：常量优先，其次命令参数，再次字段当前值。
 * 脚本存在时脚本优先（§6.2 末条），声明式 transform 不再叠加。
 */
function bindingValue(binding, args, context) {
    const source = binding || {};
    const scope = {
        value: source.value !== undefined ? source.value
            : (source.arg !== undefined && args ? args[source.arg] : undefined),
        args: args || {},
        old: (context && context.old) || 0,
        fields: (context && context.values) || {}
    };
    if (source.expr !== undefined && text(source.expr) !== '') {
        const result = expr.evaluate(source.expr, scope);
        if (!result.ok) return fail(result.error, 'expr');
        return {ok: true, value: result.value};
    }
    if (scope.value === undefined || scope.value === null || scope.value === '') {
        return fail('invalid-arg', text(source.arg) || text(source.field));
    }
    return {ok: true, value: applyTransform(scope.value, source.transform)};
}

/** 声明式 transform：clamp → scale → offset → enum。任何一步缺省就跳过。 */
function applyTransform(value, transform) {
    const spec = transform && typeof transform === 'object' ? transform : null;
    if (!spec) return value;
    let out = value;
    if (spec.clamp !== undefined) out = clamp(out, spec.clamp);
    if (Number.isFinite(Number(spec.scale))) out = toNumber(out) * Number(spec.scale);
    if (Number.isFinite(Number(spec.offset))) out = toNumber(out) + Number(spec.offset);
    if (spec.enum && typeof spec.enum === 'object') {
        out = enumCode({enum: spec.enum}, out);
    }
    return out;
}

/**
 * 命令 → 目标字段值列表（保持绑定顺序 = 发送顺序）。
 * 返回的是**工程值**；Modbus 这类需要原始寄存器的协议由适配器再调 encode()。
 * @returns {{ok: true, values: Array<{field: string, value: *}>}|{ok:false, error: string, detail: string}}
 */
function resolveBindings(command, args, context) {
    const bindings = command && Array.isArray(command.bindings) ? command.bindings : [];
    const defs = (context && context.defs) || {};
    const values = {};
    const out = [];
    for (const binding of bindings) {
        const id = text(binding && binding.field);
        const resolved = bindingValue(binding, args, {old: values[id], values});
        if (!resolved.ok) return resolved;
        values[id] = resolved.value;
        out.push({field: id, value: resolved.value});
    }
    return {ok: true, values: out, by_field: values};
}

/** 字段的取值区间：字段表声明优先，其次按 data_type 的位宽。 */
function rangeOf(field) {
    const source = field || {};
    for (const candidate of [source.range, source.write && source.write.range]) {
        if (Array.isArray(candidate) && candidate.length === 2) {
            return [toNumber(candidate[0]), toNumber(candidate[1])];
        }
    }
    const type = text(source.data_type).toLowerCase();
    return RANGES[type] || null;
}

module.exports = {
    RANGES,
    clamp,
    scaleOf,
    decode,
    encode,
    enumCode,
    packBits,
    applyTransform,
    bindingValue,
    resolveBindings,
    rangeOf
};
