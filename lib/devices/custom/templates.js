'use strict';

/**
 * 报文模板（§6.4）：**只认白名单占位符，不做任何代码求值**。
 *
 * 自定义设备的帧/主题/请求体都由用户在表单里写成模板，例如
 *   "AA 01 02 {hex:2:be} {crc16:modbus}"
 *   '{"out":{value},"id":"{field:device_id}"}'
 * 这里负责把它们渲染成文本或字节，并在保存期就把未知占位符挡下来。
 */

const MAX_TEMPLATE = 1024;

/** 可用占位符：名字 + 允许的附加参数个数。 */
const TOKENS = {
    value: {args: 0, format: true},
    field: {args: 1},
    hex: {args: 2},
    bcd: {args: 1},
    crc16: {args: 1},
    urlencode: {args: 0},
    json: {args: 0}
};

const CRC_KINDS = ['modbus', 'ccitt'];
const BYTE_ORDERS = ['be', 'le'];

function text(value) {
    return String(value === undefined || value === null ? '' : value).trim();
}

function fail(error, detail) {
    return {ok: false, error, detail: detail || ''};
}

/** 32 位以内用 BigInt 取模，负值按补码处理，避免溢出成 NaN。 */
function intBytes(value, size, order) {
    const count = Math.max(1, Math.min(8, Number(size) || 2));
    const mod = 1n << BigInt(count * 8);
    let n = BigInt(Math.trunc(Number(value) || 0));
    n = ((n % mod) + mod) % mod;
    const bytes = [];
    for (let i = 0; i < count; i++) {
        bytes.push(Number((n >> BigInt(8 * i)) & 0xffn));
    }
    return order === 'le' ? bytes : bytes.reverse();
}

function bcdBytes(value, digits) {
    const width = Math.max(1, Math.min(8, Number(digits) || 2));
    const number = Math.abs(Math.trunc(Number(value) || 0)) % Math.pow(10, width);
    const padded = String(number).padStart(width, '0');
    const bytes = [];
    for (let i = 0; i < padded.length; i += 2) {
        const high = Number(padded[i]) || 0;
        const low = i + 1 < padded.length ? (Number(padded[i + 1]) || 0) : 0;
        bytes.push((high << 4) | low);
    }
    return bytes;
}

/** Modbus CRC16：多项式 A001，初值 FFFF，低位先行。 */
function crc16Modbus(bytes) {
    let crc = 0xffff;
    for (const byte of bytes) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) {
            crc = (crc & 1) ? ((crc >> 1) ^ 0xa001) : (crc >> 1);
        }
    }
    return crc & 0xffff;
}

/** CCITT-FALSE CRC16：多项式 1021，初值 FFFF，高位先行。 */
function crc16Ccitt(bytes) {
    let crc = 0xffff;
    for (const byte of bytes) {
        crc ^= byte << 8;
        for (let bit = 0; bit < 8; bit++) {
            crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
            crc &= 0xffff;
        }
    }
    return crc & 0xffff;
}

function hexOf(bytes) {
    return bytes.map(byte => byte.toString(16).toUpperCase().padStart(2, '0')).join(' ');
}

function bytesOf(hex) {
    const clean = String(hex || '').replace(/0x/gi, '').replace(/[^0-9a-fA-F]/g, '');
    if (!clean.length) return [];
    if (clean.length % 2) return null;
    const out = [];
    for (let i = 0; i < clean.length; i += 2) out.push(parseInt(clean.slice(i, i + 2), 16));
    return out;
}

/**
 * 把模板切成「常量文本」与「占位符」两段，保存期与运行期共用同一份解析。
 *
 * 花括号在 JSON 里到处都是，不能见 `{` 就当占位符：
 * 只有 `{name}` / `{name:arg}` 这种**占位符形状**才解析，其余一律当普通文本。
 * `{evil}` 仍是占位符形状 → 未知占位符报错，不会被悄悄当成字面量。
 */
function parseTemplate(template) {
    const raw = String(template === undefined || template === null ? '' : template);
    if (raw.length > MAX_TEMPLATE) return fail('access-template-too-long', String(raw.length));
    const parts = [];
    let literal = '';
    let index = 0;
    while (index < raw.length) {
        const start = raw.indexOf('{', index);
        if (start < 0) {
            literal += raw.slice(index);
            break;
        }
        const end = raw.indexOf('}', start + 1);
        const body = end < 0 ? '' : raw.slice(start + 1, end).trim();
        if (!end || !/^[a-zA-Z][a-zA-Z0-9_]*(:[^{}]*)?$/.test(body)) {
            // 不是占位符形状：把这个 `{` 当字面量，继续从下一个字符找（里面的 {value} 还要认）。
            literal += raw.slice(index, start + 1);
            index = start + 1;
            continue;
        }
        literal += raw.slice(index, start);
        if (literal) {
            parts.push({type: 'text', value: literal});
            literal = '';
        }
        const segments = body.split(':').map(item => item.trim());
        const name = segments[0];
        const token = TOKENS[name];
        if (!token) return fail('access-template-unknown', body);
        let args = segments.slice(1);
        let format = '';
        if (token.format && args.length && /^\.\d+f$/.test(args[0])) {
            format = args[0];
            args = args.slice(1);
        }
        if (args.length !== token.args) return fail('access-template-unknown', body);
        if (name === 'hex') {
            if (!/^\d$/.test(args[0])) return fail('access-template-unknown', body);
            if (!BYTE_ORDERS.includes(args[1].toLowerCase())) return fail('access-template-unknown', body);
        }
        if (name === 'bcd' && !/^\d$/.test(args[0])) return fail('access-template-unknown', body);
        if (name === 'crc16' && !CRC_KINDS.includes(args[0].toLowerCase())) {
            return fail('access-template-unknown', body);
        }
        if (name === 'field' && !/^[a-z][a-z0-9_]{0,31}$/.test(args[0])) {
            return fail('access-template-unknown', body);
        }
        parts.push({type: 'token', name, args, format, raw: body});
        index = end + 1;
    }
    if (literal) parts.push({type: 'text', value: literal});
    return {ok: true, parts};
}

function valueOf(context, name, args) {
    const scope = context || {};
    if (name === 'field') {
        const fields = scope.fields && typeof scope.fields === 'object' ? scope.fields : {};
        return fields[args[0]];
    }
    return scope.value;
}

function formatNumber(value, format) {
    if (!format) return String(value === undefined || value === null ? '' : value);
    // 形如 ".2f"：去掉前导点与结尾 f。
    const digits = Number(format.slice(1, -1));
    return (Number(value) || 0).toFixed(Number.isFinite(digits) ? digits : 0);
}

/**
 * 文本模板：MQTT payload、HTTP body、ASCII 串口帧都用它。
 * crc16 在文本里没有意义（文本流没有字节边界），保存期就拒绝。
 */
function renderText(template, context) {
    const parsed = parseTemplate(template);
    if (!parsed.ok) return parsed;
    let out = '';
    for (const part of parsed.parts) {
        if (part.type === 'text') { out += part.value; continue; }
        const value = valueOf(context, part.name, part.args);
        switch (part.name) {
            case 'value': out += formatNumber(value, part.format); break;
            case 'field': out += String(value === undefined || value === null ? '' : value); break;
            case 'hex': out += hexOf(intBytes(value, part.args[0], part.args[1].toLowerCase())); break;
            case 'bcd': out += hexOf(bcdBytes(value, part.args[0])); break;
            case 'urlencode': out += encodeURIComponent(String(value === undefined ? '' : value)); break;
            case 'json': out += JSON.stringify(String(value === undefined || value === null ? '' : value)).slice(1, -1); break;
            case 'crc16': return fail('access-template-unknown', '文本模板不支持 ' + part.raw);
            default: break;
        }
    }
    return {ok: true, text: out};
}

/** 十六进制模板：私有串口/TCP 帧。CRC 覆盖它**之前**已经拼出的全部字节。 */
function renderHex(template, context) {
    const parsed = parseTemplate(template);
    if (!parsed.ok) return parsed;
    let bytes = [];
    for (const part of parsed.parts) {
        if (part.type === 'text') {
            const literal = bytesOf(part.value);
            if (literal === null) return fail('access-template-invalid', part.value.trim());
            bytes = bytes.concat(literal);
            continue;
        }
        const value = valueOf(context, part.name, part.args);
        switch (part.name) {
            case 'value':
            case 'field':
                // 十六进制帧里的数值请用 {hex:n:be}；直接写 {value} 按十进制文本字节处理，
                // 这是「把参数当 ASCII 拼进帧」的唯一合理读法，不做隐式数值打包。
                bytes = bytes.concat(Buffer.from(formatNumber(value, part.format), 'utf8'));
                break;
            case 'hex': bytes = bytes.concat(intBytes(value, part.args[0], part.args[1].toLowerCase())); break;
            case 'bcd': bytes = bytes.concat(bcdBytes(value, part.args[0])); break;
            case 'crc16': {
                const kind = part.args[0].toLowerCase();
                const crc = kind === 'ccitt' ? crc16Ccitt(bytes) : crc16Modbus(bytes);
                // Modbus 的 CRC 线上是低字节在前，CCITT 按常规高字节在前。
                bytes = bytes.concat(kind === 'ccitt' ? [(crc >> 8) & 0xff, crc & 0xff]
                    : [crc & 0xff, (crc >> 8) & 0xff]);
                break;
            }
            case 'json':
            case 'urlencode':
                return fail('access-template-unknown', '十六进制帧不支持 ' + part.raw);
            default: break;
        }
    }
    return {ok: true, bytes, hex: hexOf(bytes), buffer: Buffer.from(bytes)};
}

/** 保存期校验：解析一遍模板，按目标编码分别检查不支持的占位符。 */
function validate(template, encoding) {
    const kind = text(encoding).toLowerCase() === 'hex' ? 'hex' : 'text';
    const rendered = kind === 'hex'
        ? renderHex(template, {value: 0, fields: {}})
        : renderText(template, {value: 0, fields: {}});
    return rendered.ok ? {ok: true} : {ok: false, error: rendered.error, detail: rendered.detail};
}

module.exports = {
    MAX_TEMPLATE,
    TOKENS,
    parseTemplate,
    renderText,
    renderHex,
    validate,
    crc16Modbus,
    crc16Ccitt,
    hexOf,
    bytesOf,
    intBytes,
    bcdBytes
};
