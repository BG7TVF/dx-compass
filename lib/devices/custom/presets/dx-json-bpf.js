'use strict';

/**
 * 官方设备 JSON 协议 · 带通滤波器（协议 §11）。
 * 能力集 `supported_bands` 由设备上报，平台不猜。
 */

const {stateField, writeField, envelope, preset} = require('./base.js');

module.exports = preset('dx-json-bpf', 'bpf', [
    stateField('state', '设备状态', 'string', 'data.state'),
    stateField('supported_bands', '支持波段', 'string', 'data.supported_bands'),
    stateField('selected_band', '当前波段', 'enum', 'data.selected_band'),
    stateField('bypass', '旁路', 'bool', 'data.bypass'),
    stateField('temperature', '温度', 'f32', 'data.temperature_c', {unit: '°C'}),
    writeField('target_band', '目标波段', 'enum'),
    writeField('bypass_cmd', '旁路开关', 'bool')
], [
    envelope('{"device_id":"{field:device_id}","band":"{value}"}', {
        id: 'select_band', label: '选择波段', mode: 'set', interlock: false,
        bindings: [{field: 'target_band', arg: 'band'}]
    }),
    envelope('{"device_id":"{field:device_id}","bypass":{value}}', {
        id: 'set_bypass', label: '旁路', mode: 'set', interlock: false,
        bindings: [{field: 'bypass_cmd', arg: 'bypass'}]
    })
]);
