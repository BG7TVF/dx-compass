'use strict';

/**
 * 官方设备 JSON 协议预设的公共构造器（§4B 补充结论、Phase 5）。
 *
 * 五类设备的字段表与命令表都跑在**自定义设备内核**的同一条 MQTT 传输与
 * ack 状态机上，不另开链路。预设只提供：协议 = mqtt、主题前缀、字段表、
 * 命令表、presence=lwt + ack=heartbeat。
 *
 * 主题约定（协议 §3.4）：`<class>/device/<device_id>/{heartbeat,status,json_command}`。
 * 这里的 state_topic / command_topic 写成**相对段**（heartbeat / json_command），
 * 由内核按设备 id 展开成绝对主题，避免预设里硬编码设备 id。
 */

/** 只读状态字段：从 heartbeat 的 JSON 里按路径取值。 */
function stateField(id, label, dataType, path, extra) {
    return Object.assign({
        id,
        label,
        data_type: dataType,
        writable: false,
        read: {state_topic: 'heartbeat', json_path: path}
    }, extra || {});
}

/** 可写字段：没有 read 映射，只作为命令绑定的目标。 */
function writeField(id, label, dataType, extra) {
    return Object.assign({id, label, data_type: dataType, writable: true}, extra || {});
}

/** 官方信封：msg_id 由内核在 ack 模式下注入。 */
function envelope(payload, command) {
    return Object.assign({
        payload_template: '{"cmd":"remote_control","data":' + payload + '}',
        preset: true
    }, command || {});
}

function preset(id, deviceClass, fields, commands) {
    return {
        id,
        device_class: deviceClass,
        protocol: 'mqtt',
        topic_prefix: deviceClass + '/device/',
        presence: {mode: 'lwt', stale_ms: 15000},
        ack: {topic: 'heartbeat', match: 'msg_id', timeout_ms: 15000},
        fields,
        commands
    };
}

module.exports = {stateField, writeField, envelope, preset};
