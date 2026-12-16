'use strict';

/**
 * 官方设备 JSON 协议 · 矩阵切换器（协议 §9）。
 * 一次只改一个输入，`ports` 按键增量；输出互斥由设备执行。
 */

const {stateField, writeField, envelope, preset} = require('./base.js');

module.exports = preset('dx-json-matrix', 'matrix', [
    stateField('state', '设备状态', 'string', 'data.state'),
    stateField('in_count', '输入数', 'u8', 'data.in_count'),
    stateField('out_count', '输出数', 'u8', 'data.out_count'),
    stateField('switching', '切换中', 'bool', 'data.switching'),
    stateField('rf_detected', '检测到 RF', 'bool', 'data.rf_detected'),
    stateField('tx_active', '发射中', 'bool', 'data.tx_active'),
    writeField('selected_in', '输入', 'u8'),
    writeField('selected_out', '输出', 'u8')
], [
    envelope('{"device_id":"{field:device_id}","ports":{"in{field:selected_in}":"out{field:selected_out}"}}', {
        id: 'select',
        label: '切换通路',
        mode: 'set',
        interlock: true,
        bindings: [
            {field: 'selected_in', arg: 'in', transform: {clamp: [1, 16]}},
            {field: 'selected_out', arg: 'out', transform: {clamp: [1, 32]}}
        ]
    })
]);
