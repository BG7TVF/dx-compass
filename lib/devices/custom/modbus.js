'use strict';

/**
 * Modbus TCP / RTU 编解码（§5.1、§5.2、Phase 3）。
 *
 * 只做字节层：MBAP、PDU、CRC16、FC 1–6/15/16、32 位拼装与字节序。
 * 连接、重试、队列在适配器里；这里保持纯函数，帧编码可以逐条对表。
 *
 * 术语：PDU = 功能码 + 数据，ADU = MBAP + PDU（TCP）或 从站号 + PDU + CRC（RTU）。
 */

const {crc16Modbus} = require('./templates.js');

const FUNCTION_CODES = [1, 2, 3, 4, 5, 6, 15, 16];
const READ_FUNCTIONS = [1, 2, 3, 4];
const WRITE_FUNCTIONS = [5, 6, 15, 16];
const BYTE_ORDERS = ['ABCD', 'BADC', 'CDAB', 'DCBA'];

function fail(error, detail) {
    return {ok: false, error, detail: detail || ''};
}

function u16(value) {
    const n = Math.trunc(Number(value) || 0);
    return Buffer.from([(n >> 8) & 0xff, n & 0xff]);
}

function number(bytes, index) {
    return (bytes[index] << 8) | bytes[index + 1];
}

function swap16(value) {
    const n = value & 0xffff;
    return ((n & 0xff) << 8) | ((n >> 8) & 0xff);
}

/* ------------------------------------------------------------------ PDU */

/** 读请求 PDU：FC1/2 读线圈与离散量，FC3/4 读保持/输入寄存器，单位都是「个数」。 */
function readPdu(fc, addr, count) {
    return Buffer.concat([Buffer.from([fc & 0xff]), u16(addr), u16(count)]);
}

/** 写单个：FC5 用 0xFF00/0x0000 表示通断，FC6 直接写寄存器值。 */
function writeSinglePdu(fc, addr, value) {
    const raw = fc === 5 ? (value ? 0xff00 : 0x0000) : (Number(value) || 0);
    return Buffer.concat([Buffer.from([fc & 0xff]), u16(addr), u16(raw)]);
}

/** 写多个：FC15 位图按字节左对齐，FC16 寄存器逐个 16 位。 */
function writeMultiplePdu(fc, addr, values) {
    const list = Array.isArray(values) ? values : [values];
    if (fc === 15) {
        const count = list.length;
        const byteCount = Math.ceil(count / 8);
        const bytes = Buffer.alloc(byteCount);
        list.forEach((value, index) => {
            if (value) bytes[index >> 3] |= (1 << (index % 8));
        });
        return Buffer.concat([Buffer.from([15, (addr >> 8) & 0xff, addr & 0xff,
            (count >> 8) & 0xff, count & 0xff, byteCount]), bytes]);
    }
    const body = Buffer.alloc(list.length * 2);
    list.forEach((value, index) => {
        body[index * 2] = (Number(value) >> 8) & 0xff;
        body[index * 2 + 1] = Number(value) & 0xff;
    });
    return Buffer.concat([Buffer.from([16, (addr >> 8) & 0xff, addr & 0xff,
        (list.length >> 8) & 0xff, list.length & 0xff, list.length * 2]), body]);
}

/* ------------------------------------------------------------------ ADU */

let transaction = 0;

function nextTransactionId() {
    transaction = (transaction + 1) & 0xffff;
    return transaction || 1;
}

/** MBAP：事务号 + 协议号(0) + 后续长度 + 从站号。 */
function mbap(pdu, unitId, transactionId) {
    const head = Buffer.alloc(7);
    const tx = transactionId === undefined ? nextTransactionId() : transactionId & 0xffff;
    head.writeUInt16BE(tx, 0);
    head.writeUInt16BE(0, 2);
    head.writeUInt16BE(pdu.length + 1, 4);
    head.writeUInt8(unitId & 0xff, 6);
    return Buffer.concat([head, pdu]);
}

/** RTU：从站号 + PDU + CRC16（低字节在前）。 */
function rtu(pdu, unitId) {
    const body = Buffer.concat([Buffer.from([unitId & 0xff]), pdu]);
    const crc = crc16Modbus([...body]);
    return Buffer.concat([body, Buffer.from([crc & 0xff, (crc >> 8) & 0xff])]);
}

function buildTcpRequest(request) {
    const spec = request || {};
    const unitId = Number.isFinite(Number(spec.unitId)) ? Number(spec.unitId) : 1;
    let pdu;
    if (READ_FUNCTIONS.includes(spec.fc)) pdu = readPdu(spec.fc, spec.addr, spec.count);
    else if (spec.fc === 5 || spec.fc === 6) pdu = writeSinglePdu(spec.fc, spec.addr, spec.value);
    else if (spec.fc === 15 || spec.fc === 16) pdu = writeMultiplePdu(spec.fc, spec.addr, spec.values);
    else return fail('modbus-fc', String(spec.fc));
    return {ok: true, buffer: mbap(pdu, unitId, spec.transactionId), transaction_id: spec.transactionId};
}

function buildRtuRequest(request) {
    const spec = request || {};
    const unitId = Number.isFinite(Number(spec.unitId)) ? Number(spec.unitId) : 1;
    let pdu;
    if (READ_FUNCTIONS.includes(spec.fc)) pdu = readPdu(spec.fc, spec.addr, spec.count);
    else if (spec.fc === 5 || spec.fc === 6) pdu = writeSinglePdu(spec.fc, spec.addr, spec.value);
    else if (spec.fc === 15 || spec.fc === 16) pdu = writeMultiplePdu(spec.fc, spec.addr, spec.values);
    else return fail('modbus-fc', String(spec.fc));
    return {ok: true, buffer: rtu(pdu, unitId)};
}

/** 异常响应：功能码最高位是 1，紧跟异常码。 */
function exceptionOf(pdu) {
    if (!pdu.length || !(pdu[0] & 0x80)) return null;
    return {fc: pdu[0] & 0x7f, code: pdu[1] || 0};
}

/** 解析读响应为 16 位寄存器或位数组。 */
function parseRead(pdu, count) {
    if (!pdu.length) return fail('modbus-frame');
    const fc = pdu[0];
    const byteCount = pdu[1];
    const body = pdu.slice(2, 2 + byteCount);
    if (body.length !== byteCount) return fail('modbus-frame', 'byte_count');
    if (fc === 1 || fc === 2) {
        const bits = [];
        for (let i = 0; i < (count || byteCount * 8); i++) {
            bits.push((body[i >> 3] >> (i % 8)) & 1);
        }
        return {ok: true, fc, bits};
    }
    const registers = [];
    for (let i = 0; i + 1 < body.length; i += 2) registers.push(number(body, i));
    return {ok: true, fc, registers, bytes: body};
}

function parseTcpResponse(buffer) {
    const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
    if (bytes.length < 8) return fail('modbus-frame', 'short');
    const transactionId = bytes.readUInt16BE(0);
    const protocolId = bytes.readUInt16BE(2);
    const length = bytes.readUInt16BE(4);
    if (protocolId !== 0) return fail('modbus-frame', 'protocol_id');
    if (length < 2 || bytes.length < 6 + length) return fail('modbus-frame', 'length');
    const unitId = bytes[6];
    const pdu = bytes.slice(7, 6 + length);
    const exception = exceptionOf(pdu);
    if (exception) return {ok: false, error: 'modbus-exception', detail: 'fc ' + exception.fc + ' code ' + exception.code};
    return {ok: true, transaction_id: transactionId, unit_id: unitId, pdu, fc: pdu[0]};
}

function parseRtuResponse(buffer) {
    const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
    if (bytes.length < 5) return fail('modbus-frame', 'short');
    const body = bytes.slice(0, bytes.length - 2);
    const expected = crc16Modbus([...body]);
    const actual = bytes[bytes.length - 2] | (bytes[bytes.length - 1] << 8);
    if (expected !== actual) return fail('modbus-crc', 'crc16');
    const pdu = body.slice(1);
    const exception = exceptionOf(pdu);
    if (exception) return {ok: false, error: 'modbus-exception', detail: 'fc ' + exception.fc + ' code ' + exception.code};
    return {ok: true, unit_id: body[0], pdu, fc: pdu[0]};
}

/**
 * 32 位拼装（§5.1 byte_order）：
 *   ABCD 高字在前 (r0<<16 | r1)；CDAB 低字在前；BADC/DCBA 额外交换每字的两个字节。
 */
function assemble32(registers, order) {
    const list = Array.isArray(registers) ? registers.slice(0, 2) : [];
    if (list.length < 2) return list.length ? list[0] : 0;
    const mode = BYTE_ORDERS.includes(String(order || '').toUpperCase())
        ? String(order).toUpperCase() : 'ABCD';
    const swapWithin = mode === 'BADC' || mode === 'DCBA';
    const lowFirst = mode === 'CDAB' || mode === 'DCBA';
    const a = swapWithin ? swap16(list[0]) : list[0];
    const b = swapWithin ? swap16(list[1]) : list[1];
    const high = lowFirst ? b : a;
    const low = lowFirst ? a : b;
    return ((high << 16) | low) >>> 0;
}

/** 32 位拆成两个寄存器，assemble32 的逆运算。 */
function disassemble32(value, order) {
    const n = Number(value) || 0;
    const high = (n >>> 16) & 0xffff;
    const low = n & 0xffff;
    const mode = BYTE_ORDERS.includes(String(order || '').toUpperCase())
        ? String(order).toUpperCase() : 'ABCD';
    const swapWithin = mode === 'BADC' || mode === 'DCBA';
    const lowFirst = mode === 'CDAB' || mode === 'DCBA';
    const first = lowFirst ? low : high;
    const second = lowFirst ? high : low;
    return [swapWithin ? swap16(first) : first, swapWithin ? swap16(second) : second];
}

/** 浮点（f32）按同样字节序装进两个寄存器。 */
function f32ToRegisters(value, order) {
    const buffer = Buffer.alloc(4);
    buffer.writeFloatBE(Number(value) || 0, 0);
    return disassemble32(buffer.readUInt32BE(0), order);
}

function registersToF32(registers, order) {
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32BE(assemble32(registers, order), 0);
    return buffer.readFloatBE(0);
}

function resetTransaction() {
    transaction = 0;
}

module.exports = {
    FUNCTION_CODES,
    READ_FUNCTIONS,
    WRITE_FUNCTIONS,
    BYTE_ORDERS,
    nextTransactionId,
    mbap,
    rtu,
    readPdu,
    writeSinglePdu,
    writeMultiplePdu,
    buildTcpRequest,
    buildRtuRequest,
    parseTcpResponse,
    parseRtuResponse,
    parseRead,
    assemble32,
    disassemble32,
    f32ToRegisters,
    registersToF32,
    resetTransaction
};
