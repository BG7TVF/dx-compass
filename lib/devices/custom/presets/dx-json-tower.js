'use strict';

/**
 * 官方设备 JSON 协议 · 铁塔升降控制器（协议 §10）。
 * 按住运行：平台每 500 ms 发一条 hold 续期，设备 1500 ms 未收到即断两路。
 * 上限/下限是接点原始电平，NO/NC 取反由平台按站点设置做（既有 tower.js 负责）。
 */

const {stateField, writeField, envelope, preset} = require('./base.js');

module.exports = preset('dx-json-tower', 'tower', [
    stateField('state', '设备状态', 'string', 'data.state'),
    stateField('limit_top', '上限位', 'bool', 'data.limit_top'),
    stateField('limit_bottom', '下限位', 'bool', 'data.limit_bottom'),
    stateField('moving', '运动中', 'bool', 'data.moving'),
    stateField('motor_on', '电机通电', 'bool', 'data.motor_on'),
    stateField('hold_active', '保持中', 'bool', 'data.hold_active'),
    stateField('hardware_interlock', '硬互锁', 'bool', 'data.hardware_interlock'),
    stateField('direction', '方向', 'string', 'data.direction'),
    stateField('fault', '故障', 'string', 'data.fault'),
    writeField('up_cmd', '上升', 'bool'),
    writeField('down_cmd', '下降', 'bool'),
    writeField('stop_cmd', '停止', 'bool')
], [
    envelope('{"device_id":"{field:device_id}","action":"hold","direction":"up"}', {
        id: 'tower_up', label: '上升', mode: 'hold', interlock: true,
        bindings: [{field: 'up_cmd', value: true}]
    }),
    envelope('{"device_id":"{field:device_id}","action":"hold","direction":"down"}', {
        id: 'tower_down', label: '下降', mode: 'hold', interlock: true,
        bindings: [{field: 'down_cmd', value: true}]
    }),
    envelope('{"device_id":"{field:device_id}","action":"stop"}', {
        id: 'tower_stop', label: '停止', mode: 'pulse', interlock: true,
        bindings: [{field: 'stop_cmd', value: true}]
    })
]);
