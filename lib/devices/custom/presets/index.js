'use strict';

/**
 * 内置预设注册表（Phase 5）。
 *
 * 预设是「自定义设备内核的一份内置字段/命令包」，不是独立协议实现：
 * 选中后仍然写入 access_json，仍然走同一套 MQTT 传输与 ack 状态机，
 * 差别只是字段表、命令表、主题前缀与在线判定由预设给定。
 */

const switchPreset = require('./dx-json-switch.js');
const matrixPreset = require('./dx-json-matrix.js');
const towerPreset = require('./dx-json-tower.js');
const bpfPreset = require('./dx-json-bpf.js');
const swrPreset = require('./dx-json-swr.js');

const PRESETS = [switchPreset, matrixPreset, towerPreset, bpfPreset, swrPreset];
const BY_ID = new Map(PRESETS.map(item => [item.id, item]));

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function get(id) {
    return BY_ID.get(String(id === undefined || id === null ? '' : id).trim()) || null;
}

/** 某设备类型可用的预设：只暴露同类的，避免把矩阵字段装进切换器。 */
function forType(type) {
    const t = String(type === undefined || type === null ? '' : type).trim().toLowerCase();
    return PRESETS.filter(item => item.device_class === t);
}

function list() {
    return PRESETS.map(item => ({
        id: item.id,
        device_class: item.device_class,
        protocol: item.protocol,
        fields: item.fields.length,
        commands: item.commands.length,
        presence: item.presence.mode,
        ack: !!item.ack
    }));
}

/**
 * 把预设套到一份 access_json 上：只补空缺，不覆盖用户已填的内容。
 * topic_prefix 里的 `<id>` 在这里展开成真实设备 id（协议 §3.4）。
 */
function apply(access, options) {
    const spec = access && typeof access === 'object' ? access : {};
    const preset = get(spec.preset);
    if (!preset) return {ok: false, error: 'unknown-preset', detail: String(spec.preset || '')};
    const deviceId = String(options && options.deviceId || '').trim();
    const out = clone(spec);
    out.protocol = out.protocol || preset.protocol;
    const connection = out.connection && typeof out.connection === 'object' ? out.connection : {};
    if (!connection.topic_prefix) {
        connection.topic_prefix = preset.topic_prefix + (deviceId || 'device');
    }
    out.connection = connection;
    if (!Array.isArray(out.fields) || !out.fields.length) out.fields = clone(preset.fields);
    if (!Array.isArray(out.commands) || !out.commands.length) out.commands = clone(preset.commands);
    if (!out.presence) out.presence = clone(preset.presence);
    /* 只有「没提交 ack」才补预设默认值。显式 ack:null 是用户关闭 ACK 的语义，
     * 不能被 `!out.ack` 当成空值又填回 15000ms。 */
    if (out.ack === undefined && preset.ack) out.ack = clone(preset.ack);
    out.preset = preset.id;
    return {ok: true, value: out};
}

module.exports = {PRESETS, list, get, forType, apply};
