'use strict';

/**
 * 帧边界与编解码的小工具（§5.3、§5.6、§5.7 共用）。
 *
 * 串口服务器透传、私有 TCP/UDP、本地 COM 三条链路用的是同一套参数：
 * 编码（ascii/hex）、终止符（none/CR/LF/CRLF）、帧边界（delimiter/length/silence）。
 * 抽出来一份，避免三个适配器各写一遍还把行为写岔。
 */

const TERMINATORS = {none: '', CR: '\r', LF: '\n', CRLF: '\r\n'};

function text(value) {
    return String(value === undefined || value === null ? '' : value).trim();
}

function terminatorOf(name) {
    const key = text(name) || 'none';
    return Object.prototype.hasOwnProperty.call(TERMINATORS, key) ? TERMINATORS[key] : '';
}

/** 文本/十六进制 → 字节；十六进制允许空格与 0x 前缀。 */
function toBytes(value, encoding) {
    const raw = String(value === undefined || value === null ? '' : value);
    if (text(encoding).toLowerCase() === 'hex') {
        const clean = raw.replace(/0x/gi, '').replace(/[^0-9a-fA-F]/g, '');
        if (clean.length % 2) return {ok: false, error: 'transport-frame', detail: 'hex 长度必须为偶数'};
        const bytes = [];
        for (let i = 0; i < clean.length; i += 2) bytes.push(parseInt(clean.slice(i, i + 2), 16));
        return {ok: true, bytes: Buffer.from(bytes)};
    }
    return {ok: true, bytes: Buffer.from(raw, 'utf8')};
}

function fromBytes(buffer, encoding) {
    const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
    if (text(encoding).toLowerCase() === 'hex') {
        return bytes.toString('hex').toUpperCase().replace(/(..)(?=.)/g, '$1 ');
    }
    return bytes.toString('utf8');
}

/**
 * 尝试从缓冲区里切出一帧。
 * @param {Buffer} buffer 累积的数据
 * @param {object} spec {delimiter, length}
 * @returns {{frame: ?Buffer, rest: Buffer}}
 */
function takeFrame(buffer, spec) {
    const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
    const options = spec || {};
    const delimiter = terminatorOf(options.delimiter);
    if (delimiter) {
        const index = bytes.indexOf(Buffer.from(delimiter, 'utf8'));
        if (index < 0) return {frame: null, rest: bytes};
        return {frame: bytes.slice(0, index), rest: bytes.slice(index + delimiter.length)};
    }
    const length = Number(options.length);
    if (Number.isInteger(length) && length > 0) {
        if (bytes.length < length) return {frame: null, rest: bytes};
        return {frame: bytes.slice(0, length), rest: bytes.slice(length)};
    }
    return {frame: null, rest: bytes};
}

/** 正则匹配回包：自定义协议里最常见的「确认帧」判定。 */
function matches(pattern, value) {
    const raw = text(pattern);
    if (!raw) return true;
    try {
        return new RegExp(raw).test(String(value === undefined || value === null ? '' : value));
    } catch (error) {
        return false;
    }
}

module.exports = {TERMINATORS, terminatorOf, toBytes, fromBytes, takeFrame, matches};
