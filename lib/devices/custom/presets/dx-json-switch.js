'use strict';

/**
 * 官方设备 JSON 协议 · 天线切换器（协议 §8）。
 * 平台 → `switch/device/<id>/json_command`，设备 → `…/heartbeat`，LWT → `…/status`。
 */

const {stateField, writeField, envelope, preset} = require('./base.js');

module.exports = preset('dx-json-switch', 'switch', [
    stateField('state', '设备状态', 'string', 'data.state'),
    stateField('out_count', '出口数', 'u8', 'data.out_count'),
    stateField('position', '当前口位', 'u8', 'data.position'),
    stateField('ports', '端口映射', 'json', 'data.ports'),
    stateField('switching', '切换中', 'bool', 'data.switching'),
    stateField('rf_detected', '检测到 RF', 'bool', 'data.rf_detected'),
    stateField('tx_active', '发射中', 'bool', 'data.tx_active'),
    stateField('temperature', '温度', 'f32', 'data.temperature_c', {unit: '°C'}),
    writeField('selected_out', '出口', 'u8')
], [
    envelope('{"device_id":"{field:device_id}","ports":{"in":"ant{value}"},"action":"select"}', {
        id: 'select',
        label: '选择天线口',
        mode: 'set',
        interlock: true,
        bindings: [{field: 'selected_out', arg: 'outlet', transform: {clamp: [1, 64]}}]
    })
]);
