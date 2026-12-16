'use strict';

/**
 * 官方设备 JSON 协议 · 驻波/功率表（协议 §12）。
 * 纯上报设备：只有字段表，没有命令，控制面板不出现按钮。
 */

const {stateField, preset} = require('./base.js');

module.exports = preset('dx-json-swr', 'swr', [
    stateField('state', '设备状态', 'string', 'data.state'),
    stateField('fwd_power', '正向功率', 'f32', 'data.fwd_power', {unit: 'W'}),
    stateField('swr', '驻波比', 'f32', 'data.swr'),
    stateField('freq', '频率', 'u32', 'data.freq_hz', {unit: 'Hz'}),
    stateField('tx_active', '发射中', 'bool', 'data.tx_active'),
    stateField('temperature', '温度', 'f32', 'data.temperature_c', {unit: '°C'})
], []);
