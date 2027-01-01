'use strict';

/**
 * 自定义设备内核（§7.1）：把「一条命令」翻译成一次协议调用。
 *
 * 分工：
 *   convert  绑定取值、scale/offset/enum
 *   templates 帧/请求体占位符
 *   modbus   Modbus 编解码
 *   registry 协议 → 物理链路
 *   本文件   组装请求、解析回包、维护乐观值
 *
 * 这里不做权限、租约、互锁与审计——那是 commands.js 的职责，内核只负责 I/O。
 */

const convert = require('./convert.js');
const templates = require('./templates.js');
const modbus = require('./modbus.js');
const registry = require('./registry.js');
const framing = require('./framing.js');
const ack = require('./ack.js');
const {pickPath} = require('./http.js');

/** 需要跨两个寄存器拼装的数值类型。 */
const WIDE_TYPES = ['u32', 'i32', 'f32'];
const WIDE_BYTES = 4;

function text(value) {
    return String(value === undefined || value === null ? '' : value).trim();
}

function isObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

/* -------------------------------------------------------------- 设备视图 */

function accessOf(device) {
    if (!device) return {};
    const raw = device.access_json !== undefined ? device.access_json : device.access;
    return isObject(raw) ? raw : {};
}

function protocolOf(device) {
    return text(accessOf(device).protocol).toLowerCase();
}

function connectionOf(device) {
    const connection = accessOf(device).connection;
    return isObject(connection) ? connection : {};
}

function fieldsOf(device) {
    const fields = accessOf(device).fields;
    return Array.isArray(fields) ? fields.filter(isObject) : [];
}

function commandsOf(device) {
    const commands = accessOf(device).commands;
    return Array.isArray(commands) ? commands.filter(isObject) : [];
}

function defsOf(device) {
    const defs = {};
    for (const field of fieldsOf(device)) {
        if (text(field.id)) defs[field.id] = field;
    }
    return defs;
}

/** 只有「自定义 + 有协议」才走内核；custom 但没协议 = legacy fallback，交给旧链路。 */
function isCustom(device) {
    return !!device && device.access_method === 'custom' && !!protocolOf(device);
}

function topicFor(connection, deviceId, kind) {
    const prefix = text(connection.topic_prefix).replace(/\/+$/, '');
    if (prefix) return prefix + '/' + kind;
    return 'dx/' + text(deviceId || 'device') + '/' + kind;
}

/**
 * 主题解析：预设里的主题写成相对段（heartbeat / json_command），落到连接项上
 * 必须展开成 `<topic_prefix>/<段>`；带 `/` 的按用户填的绝对主题原样使用。
 */
function resolveTopic(connection, deviceId, topic) {
    const raw = text(topic);
    if (!raw) return '';
    return raw.includes('/') ? raw : topicFor(connection, deviceId, raw);
}

/* -------------------------------------------------------------- 请求组装 */

/** 需要转成线上数值的类型：enum 发原始码、bool 发 1/0、数值保持数字。 */
const WIRE_TYPES = ['bool', 'u8', 'u16', 'i16', 'u32', 'i32', 'f32', 'enum'];

function wireValue(field, value) {
    if (!field || !WIRE_TYPES.includes(text(field.data_type).toLowerCase())) return value;
    return convert.encode(field, value);
}

function contextOf(writes, values) {
    const fields = Object.assign({}, values || {});
    for (const write of writes) fields[write.field.id] = wireValue(write.field, write.value);
    return {
        value: writes.length ? wireValue(writes[0].field, writes[0].value) : undefined,
        fields
    };
}

function payloadOf(writes, command) {
    const template = command.payload_template !== undefined ? command.payload_template : command.body_template;
    if (template !== undefined && text(template) !== '') {
        const rendered = templates.renderText(template, contextOf(writes, command.values));
        if (!rendered.ok) return rendered;
        return {ok: true, payload: rendered.text};
    }
    if (writes.length === 1) {
        const wire = wireValue(writes[0].field, writes[0].value);
        // 单绑定默认直接发线上值；bool 发 1/0，enum 发原始码。
        return {ok: true, payload: String(typeof wire === 'boolean' ? (wire ? 1 : 0) : wire)};
    }
    const body = {};
    for (const write of writes) body[write.field.id] = wireValue(write.field, write.value);
    return {ok: true, payload: JSON.stringify(body)};
}

function frameBytesOf(connection, command, writes, values) {
    const field = writes.length ? writes[0].field : null;
    const frame = command.frame !== undefined ? command.frame
        : (field && field.write && field.write.frame !== undefined ? field.write.frame : '');
    if (text(frame) === '') return {ok: false, error: 'access-frame-required'};
    const encoding = text(connection.encoding).toLowerCase() === 'hex' ? 'hex' : 'ascii';
    const context = contextOf(writes, values);
    if (encoding === 'hex') {
        const rendered = templates.renderHex(frame, context);
        if (!rendered.ok) return rendered;
        return {ok: true, bytes: rendered.buffer, encoding, text: rendered.hex};
    }
    const rendered = templates.renderText(frame, context);
    if (!rendered.ok) return rendered;
    const terminator = framing.terminatorOf(connection.terminator);
    return {ok: true, bytes: Buffer.from(rendered.text + terminator, 'utf8'), encoding, text: rendered.text};
}

/* -------------------------------------------------------------- 写 */

function wideRegisters(field, raw, connection) {
    const order = text(connection.byte_order).toUpperCase() || 'ABCD';
    if (text(field.data_type) === 'f32') return modbus.f32ToRegisters(Number(raw) || 0, order);
    return modbus.disassemble32(Number(raw) >>> 0, order);
}

async function sendModbus(protocol, connection, writes) {
    const adapter = registry.adapterFor(protocol, connection);
    if (!adapter) return {ok: false, error: 'transport-unavailable'};
    const unitId = Number(connection.unit_id) || 1;
    const timeoutMs = Number(connection.timeout_ms) || 2000;
    const results = [];
    for (const write of writes) {
        const field = write.field;
        const spec = field.write;
        if (!spec) return {ok: false, error: 'access-field-not-writable', detail: field.id};
        const raw = convert.encode(field, write.value);
        const fc = Number(spec.fc);
        let request;
        if (fc === 5) {
            request = {fc: 5, addr: spec.addr, value: raw ? 1 : 0};
        } else if (fc === 15) {
            request = {fc: 15, addr: spec.addr, values: [raw ? 1 : 0]};
        } else if (fc === 16) {
            const values = WIDE_TYPES.includes(text(field.data_type))
                ? wideRegisters(field, raw, connection) : [Number(raw) & 0xffff];
            request = {fc: 16, addr: spec.addr, values};
        } else if (fc === 6) {
            if (WIDE_TYPES.includes(text(field.data_type))) {
                // 32 位值写单寄存器会截断：自动升级成 FC16 写两个寄存器。
                request = {fc: 16, addr: spec.addr, values: wideRegisters(field, raw, connection)};
            } else {
                request = {fc: 6, addr: spec.addr, value: Number(raw) & 0xffff};
            }
        } else {
            return {ok: false, error: 'modbus-fc', detail: field.id + ' ' + fc};
        }
        const built = protocol === 'modbus-rtu'
            ? modbus.buildRtuRequest(Object.assign({unitId}, request))
            : modbus.buildTcpRequest(Object.assign({unitId}, request));
        if (!built.ok) return built;
        const sent = await adapter.send(connection, {
            bytes: built.buffer,
            encoding: 'hex',
            silence: true,
            timeoutMs
        });
        if (!sent.ok) return sent;
        const parsed = protocol === 'modbus-rtu'
            ? modbus.parseRtuResponse(sent.bytes)
            : modbus.parseTcpResponse(sent.bytes);
        if (!parsed.ok) return {ok: false, error: parsed.error, detail: parsed.detail};
        results.push({field: field.id, fc: request.fc, addr: spec.addr});
    }
    return {ok: true, dispatched: true, writes: results};
}

async function sendMqtt(device, connection, command, writes, values) {
    const adapter = registry.get('mqtt');
    if (!adapter) return {ok: false, error: 'transport-unavailable'};
    const topic = resolveTopic(connection, device.id, text(command.command_topic)) ||
        topicFor(connection, device.id, 'command');
    const payloadOfResult = payloadOf(writes, Object.assign({values}, command));
    if (!payloadOfResult.ok) return payloadOfResult;
    const spec = accessOf(device).ack;
    let tracker = null;
    let unsubscribe = null;
    let waitPromise = null;
    if (spec && text(spec.topic)) {
        tracker = ack.trackerFor(device.id);
        const msgId = text(command.msg_id) || (device.id + '-' + Date.now().toString(36));
        unsubscribe = await adapter.subscribe(connection,
            resolveTopic(connection, device.id, text(spec.topic)), payload => {
                tracker.push(payload);
            });
        waitPromise = tracker.wait(msgId, Number(spec.timeout_ms) || ack.DEFAULT_TIMEOUT_MS);
        payloadOfResult.payload = injectMsgId(payloadOfResult.payload, msgId);
    }
    const sent = await adapter.send(connection, {
        topic,
        payload: payloadOfResult.payload,
        qos: command.qos,
        retain: command.retain,
        timeoutMs: Number(connection.timeout_ms) || 3000
    });
    if (!sent.ok) {
        if (waitPromise) tracker.push({msg_id: 'never'});
        if (unsubscribe) unsubscribe();
        return sent;
    }
    if (!waitPromise) return {ok: true, dispatched: true, topic, payload: payloadOfResult.payload};
    const confirmed = await waitPromise;
    if (unsubscribe) unsubscribe();
    if (confirmed.ok) {
        return {ok: true, dispatched: true, topic, payload: payloadOfResult.payload, ack: true};
    }
    /*
     * 命令已 publish 成功、只是设备没回执：不能按「没发出去」报失败。
     * 现场设备可能根本没实现 heartbeat/ack，平台不能把「未回执」当成 5xx，
     * 否则 OP 页会把一次已经生效的切换显示成「指令发送失败」并回滚界面。
     * 返回未验证结果由上层记 unverified，真正的发布失败仍是错误。
     */
    if (confirmed.error === 'ack-timeout') {
        return {
            ok: true,
            dispatched: true,
            topic,
            payload: payloadOfResult.payload,
            ack: false,
            warning: 'ack-timeout'
        };
    }
    return {ok: false, error: confirmed.error || 'ack-timeout', topic};
}

/** ACK 模式下把 msg_id 塞进 JSON 载荷；非 JSON 载荷原样返回，由设备自己校验。 */
function injectMsgId(payload, msgId) {
    const raw = text(payload);
    if (!raw.startsWith('{')) return payload;
    try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && parsed.msg_id === undefined) {
            parsed.msg_id = msgId;
            return JSON.stringify(parsed);
        }
    } catch (error) {
        /* 不是 JSON：保持原样 */
    }
    return payload;
}

async function sendHttp(connection, command, writes, values) {
    const adapter = registry.get('http');
    if (!adapter) return {ok: false, error: 'transport-unavailable'};
    const path = text(command.path) || (writes.length && writes[0].field.write && writes[0].field.write.path) || '';
    const body = payloadOf(writes, Object.assign({values}, command));
    if (!body.ok) return body;
    // 单值命令沿用模板；多值命令发 JSON 对象，避免把两个值拼成无意义的字符串。
    const payload = writes.length === 1 && command.body_template === undefined
        ? body.payload : (command.body_template === undefined && writes.length > 1
            ? JSON.stringify(Object.fromEntries(writes.map(item => [item.field.id, item.value])))
            : body.payload);
    const sent = await adapter.send(connection, {
        method: text(command.method) || 'POST',
        path,
        body: payload,
        timeoutMs: Number(connection.timeout_ms) || 2000
    });
    if (!sent.ok) return sent;
    const expected = command.success_status === undefined ? null : Number(command.success_status);
    if (expected !== null && Number(sent.status) !== expected) {
        return {ok: false, error: 'transport-status', detail: String(sent.status)};
    }
    if (command.success_path !== undefined && text(command.success_path) !== '') {
        const value = pickPath(sent.json, command.success_path);
        if (value === undefined || value === null || value === false) {
            return {ok: false, error: 'transport-status', detail: text(command.success_path)};
        }
    }
    return {ok: true, dispatched: true, status: sent.status, raw: String(sent.raw || '').slice(0, 200)};
}

async function sendStream(protocol, connection, command, writes, values) {
    const adapter = registry.adapterFor(protocol, connection);
    if (!adapter) return {ok: false, error: 'transport-unavailable'};
    const frame = frameBytesOf(connection, command, writes, values);
    if (!frame.ok) return frame;
    const expectReply = command.expect_reply === undefined
        ? connection.expect_reply !== false : command.expect_reply !== false;
    const sent = await adapter.send(connection, {
        bytes: frame.bytes,
        encoding: frame.encoding,
        framing: {
            delimiter: connection.terminator === 'none' ? undefined : connection.terminator,
            length: Number(connection.frame_length) || undefined
        },
        expectReply,
        timeoutMs: Number(connection.timeout_ms) || 2000
    });
    if (!sent.ok) return sent;
    if (command.success_match !== undefined && text(command.success_match) !== '') {
        if (!framing.matches(command.success_match, sent.raw)) {
            return {ok: false, error: 'transport-status', detail: String(sent.raw || '').slice(0, 80)};
        }
    }
    return {ok: true, dispatched: true, raw: String(sent.raw || '').slice(0, 200)};
}

/* -------------------------------------------------------------- 对外接口 */

/**
 * 执行一条自定义命令。
 * @param {{device: object, action: string, args?: object, values?: object, now?: Date}} input
 * @returns {Promise<{ok: boolean, dispatched?: boolean, values?: object, error?: string, detail?: string}>}
 */
async function execute(input) {
    const opts = input || {};
    const device = opts.device;
    if (!isCustom(device)) return {ok: false, error: 'access-not-custom'};
    const action = text(opts.action);
    const command = commandsOf(device).find(item => text(item.id) === action);
    if (!command) return {ok: false, error: 'unknown-command', detail: action};
    const defs = defsOf(device);
    const resolved = convert.resolveBindings(command, opts.args || {}, {
        defs,
        values: opts.values || {}
    });
    if (!resolved.ok) return resolved;
    const writes = resolved.values.map(item => ({field: defs[item.field], value: item.value}))
        .filter(item => !!item.field);
    const protocol = text(command.protocol).toLowerCase() || protocolOf(device);
    const connection = connectionOf(device);
    const values = opts.values || {};
    /* 模板里的 {field:device_id} 需要设备 id；预设有 ack 时 msg_id 由 injectMsgId 注入。 */
    const templateValues = Object.assign({device_id: device.id}, values);

    let result;
    if (protocol === 'modbus-tcp' || protocol === 'modbus-rtu') {
        result = await sendModbus(protocol, connection, writes);
    } else if (protocol === 'mqtt') {
        result = await sendMqtt(device, connection, command, writes, templateValues);
    } else if (protocol === 'http') {
        result = await sendHttp(connection, command, writes, templateValues);
    } else if (protocol === 'tcp' || protocol === 'udp' || protocol === 'serial-server') {
        result = await sendStream(protocol, connection, command, writes, templateValues);
    } else {
        result = {ok: false, error: 'invalid-access-protocol', detail: protocol};
    }
    if (!result.ok) return result;
    const next = {};
    for (const write of writes) next[write.field.id] = write.value;
    return Object.assign({}, result, {ok: true, dispatched: true, values: next});
}

/* -------------------------------------------------------------- 读 */

function decodeValue(field, raw, values) {
    if (field.expr !== undefined && text(field.expr) !== '') {
        const expr = require('./expr.js');
        const evaluated = expr.evaluate(field.expr, {value: raw, fields: values || {}, args: {}});
        return evaluated.ok ? {ok: true, value: evaluated.value} : {ok: false, error: evaluated.error};
    }
    return {ok: true, value: convert.decode(field, raw)};
}

async function readField(protocol, connection, field, device, values, since, timeoutMs) {
    const spec = field.read;
    if (!spec) return {ok: false, error: 'access-field-unreadable'};
    const adapter = registry.adapterFor(protocol, connection);
    if (!adapter) return {ok: false, error: 'transport-unavailable'};
    /* 调用方（轮询/回读等待）可以给自己的这一拍设上限：取两者较小的那个，
     * 慢设备不会占着槽位用掉连接项里的长超时。 */
    const budget = Number(timeoutMs) > 0 ? Number(timeoutMs) : 0;
    const cap = ms => (budget ? Math.min(Number(ms) || budget, budget) : Number(ms));

    if (protocol === 'modbus-tcp' || protocol === 'modbus-rtu') {
        const request = {fc: Number(spec.fc), addr: Number(spec.addr), count: Number(spec.count) || 1};
        const built = protocol === 'modbus-rtu'
            ? modbus.buildRtuRequest(Object.assign({unitId: Number(connection.unit_id) || 1}, request))
            : modbus.buildTcpRequest(Object.assign({unitId: Number(connection.unit_id) || 1}, request));
        if (!built.ok) return built;
        const sent = await adapter.send(connection, {
            bytes: built.buffer, encoding: 'hex', silence: true,
            timeoutMs: cap(Number(connection.timeout_ms) || 2000)
        });
        if (!sent.ok) return sent;
        const parsed = protocol === 'modbus-rtu'
            ? modbus.parseRtuResponse(sent.bytes)
            : modbus.parseTcpResponse(sent.bytes);
        if (!parsed.ok) return {ok: false, error: parsed.error, detail: parsed.detail};
        const read = modbus.parseRead(parsed.pdu, request.count);
        if (!read.ok) return read;
        let raw;
        if (read.bits) raw = read.bits[0] || 0;
        else if (WIDE_TYPES.includes(text(field.data_type)) && read.registers.length >= 2) {
            raw = text(field.data_type) === 'f32'
                ? modbus.registersToF32(read.registers, connection.byte_order)
                : modbus.assemble32(read.registers, connection.byte_order);
        } else raw = (read.registers && read.registers[0]) || 0;
        return decodeValue(field, raw, values);
    }

    if (protocol === 'mqtt') {
        // 预设有相对主题段（heartbeat），按连接项前缀展开；绝对主题原样使用。
        const configured = text(spec.state_topic || spec.topic) || text(connection.state_topic);
        const topic = configured
            ? resolveTopic(connection, device.id, configured)
            : topicFor(connection, device.id, 'status');
        const read = await adapter.read(connection, {
            topic, timeoutMs: cap(Number(connection.timeout_ms) || 3000),
            // 只接受比上一次消费过的帧更新的缓存：同一帧不能再当成新上报。
            since: Number(since) || 0,
            /* 同一主题上还有 ACK 回执帧：告诉适配器要挑「带这条路径」的那一帧，
             * 否则 ack-only 帧会把同毫秒的状态帧顶掉，回读只能等下一拍心跳。 */
            path: spec.json_path === undefined ? '' : spec.json_path
        });
        if (!read.ok) return read;
        let raw = read.raw;
        if (spec.json_path !== undefined) {
            try {
                raw = pickPath(JSON.parse(read.raw), spec.json_path);
            } catch (error) {
                return {ok: false, error: 'transport-protocol'};
            }
        }
        /* 这一帧里没有该字段（典型是只有 `data.ack_msg_id` 的回执帧）：
         * 不能按「缺省 = 0」解码写回，否则设备回一条 ACK 就把出口数、口位、
         * 温度全清零。按 absent 跳过，保留上一次真读数。 */
        if (raw === undefined || raw === null) {
            return {ok: true, absent: true, at: read.at};
        }
        return Object.assign(decodeValue(field, raw, values), {at: read.at});
    }

    if (protocol === 'http') {
        const path = text(spec.path) || text(connection.poll_path) || '';
        const sent = await adapter.send(connection, {
            method: 'GET', path, timeoutMs: cap(Number(connection.timeout_ms) || 2000)
        });
        if (!sent.ok) return sent;
        let raw = sent.json;
        if (raw === null) {
            try { raw = JSON.parse(sent.raw); } catch (error) { raw = sent.raw; }
        }
        if (spec.json_path !== undefined) raw = pickPath(raw, spec.json_path);
        if (raw === undefined || raw === null) return {ok: true, absent: true};
        return decodeValue(field, raw, values);
    }

    // 私有 TCP / UDP / 串口：发一帧请求，再用正则或 JSON path 取回值。
    const request = spec.request !== undefined ? spec.request
        : (spec.frame !== undefined ? spec.frame : '');
    if (text(request) === '') return {ok: false, error: 'access-frame-required'};
    const encoding = text(connection.encoding).toLowerCase() === 'hex' ? 'hex' : 'ascii';
    const rendered = encoding === 'hex'
        ? templates.renderHex(request, {value: 0, fields: values || {}})
        : templates.renderText(request, {value: 0, fields: values || {}});
    if (!rendered.ok) return rendered;
    const bytes = rendered.buffer || Buffer.from(rendered.text + framing.terminatorOf(connection.terminator), 'utf8');
    const sent = await adapter.send(connection, {
        bytes,
        encoding,
        framing: {
            delimiter: connection.terminator === 'none' ? undefined : connection.terminator,
            length: Number(connection.frame_length) || undefined
        },
        timeoutMs: cap(Number(connection.timeout_ms) || 2000)
    });
    if (!sent.ok) return sent;
    const raw = sent.raw;
    if (spec.response !== undefined && text(spec.response) !== '') {
        let match;
        try {
            match = new RegExp(spec.response).exec(String(raw || ''));
        } catch (error) {
            return {ok: false, error: 'transport-protocol'};
        }
        if (!match) return {ok: false, error: 'transport-protocol'};
        return decodeValue(field, match[1] !== undefined ? match[1] : match[0], values);
    }
    return decodeValue(field, raw, values);
}

/**
 * 轮询读回：按字段表逐个读，任何字段失败只记错误，不影响其它字段。
 *
 * 同一帧里缺失的字段进 `absent`（不是错误、也不写值）：设备可能只回了一条
 * 回执帧，不能把缺失字段当成 0。`at` 是这一帧真正到达的时间（MQTT 才有），
 * 轮询侧用它写 last_report，避免把「这次轮询」当成「设备刚上报」。
 * @returns {Promise<{ok: boolean, values: object, absent: string[], errors: Array, at: number|null}>}
 */
async function read(input) {
    const opts = input || {};
    const device = opts.device;
    if (!isCustom(device)) {
        return {ok: false, values: {}, absent: [], errors: [{error: 'access-not-custom'}], at: null};
    }
    const protocol = protocolOf(device);
    const connection = connectionOf(device);
    const values = Object.assign({}, opts.values || {});
    const since = Number(opts.since) || 0;
    /* 整体预算：一次读含多个字段，上限摊到整台设备，而不是每个字段各给一份。 */
    const budget = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 0;
    const deadline = budget ? Date.now() + budget : 0;
    const fresh = {};
    const absent = [];
    const errors = [];
    let frameAt = null;
    for (const field of fieldsOf(device)) {
        if (!field.read) continue;
        if (deadline && Date.now() >= deadline) {
            errors.push({field: field.id, error: 'transport-timeout'});
            continue;
        }
        const left = deadline ? Math.max(200, deadline - Date.now()) : 0;
        const result = await readField(protocol, connection, field, device, values, since, left);
        if (Number.isFinite(Number(result.at))) {
            frameAt = frameAt === null ? Number(result.at) : Math.max(frameAt, Number(result.at));
        }
        if (result.ok && result.absent) {
            absent.push(field.id);
            continue;
        }
        if (result.ok) {
            fresh[field.id] = result.value;
            values[field.id] = result.value;
        } else {
            errors.push({field: field.id, error: result.error, detail: result.detail});
        }
    }
    return {ok: errors.length === 0, values: fresh, absent, errors, at: frameAt};
}

/** 保存前的「测试连接」：只做只读探测，不写设备、不记审计。 */
async function probe(input) {
    const opts = input || {};
    const device = opts.device || {};
    const protocol = text(opts.protocol).toLowerCase() || protocolOf(device);
    const connection = isObject(opts.connection) ? opts.connection : connectionOf(device);
    const started = Date.now();
    const adapter = registry.adapterFor(protocol, connection);
    if (!adapter) return {ok: false, error: 'invalid-access-protocol', detail: protocol};
    if (typeof adapter.probe === 'function') {
        const result = await adapter.probe(connection);
        return Object.assign({latency_ms: Date.now() - started}, result);
    }
    return {ok: false, error: 'transport-unavailable', latency_ms: Date.now() - started};
}

/** 切 none / 删除 / 改配置时立刻关掉该设备的连接（§7.3）。 */
function release(device) {
    if (!device) return;
    const protocol = protocolOf(device);
    if (!protocol) return;
    const connection = connectionOf(device);
    const adapter = registry.adapterFor(protocol, connection);
    if (!adapter || typeof adapter.close !== 'function') return;
    if (registry.adapterKeyFor(protocol, connection) === 'serial') {
        adapter.close(connection.serial_port);
    } else {
        adapter.close(connection);
    }
}

module.exports = {
    WIDE_TYPES,
    accessOf,
    protocolOf,
    connectionOf,
    fieldsOf,
    commandsOf,
    defsOf,
    isCustom,
    topicFor,
    resolveTopic,
    execute,
    read,
    probe,
    release
};
