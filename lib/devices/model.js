'use strict';

/**
 * 统一节点模型的纯函数：单父、无环、删除保护、天线波段与安装偏移。
 *
 * 类型不做白名单：任何类型都可以当父，也可以当子；校验只保留
 * “单父（字段天然保证）+ 无环 + 有子节点禁止删除”三条。
 *
 * 属性按设备类型白名单收敛：每台设备只保存它物理上真正拥有的字段，
 * 不存在“所有类型共用一套表单 / 一套列”的兜底路径。
 */

const ampModels = require('./amp-models.js');
const rotatorModels = require('./rotator-models.js');
const switchModels = require('./switch-models.js');
const access = require('./access.js');
const schema = require('./custom/schema.js');

const TYPE_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
/* 波段标识：米波（20m…160m）与厘米波（70cm、23cm）。界面早就把 70cm 列进
 * 可选波段，只认米波会把合法选择判成「波段格式无效」。 */
const BAND_PATTERN = /^\d{1,3}(?:m|cm)$/;
const MAX_NAME = 60;
const MAX_BANDS = 16;
const MAX_NOTES = 200;
const DEFAULT_TRAVEL_TIMEOUT_SEC = 120;
const MAX_CONFIG = 4096;
const MAX_CHANNELS = 64;

/**
 * 哪些类型真正拥有该字段；其余类型一律存 0 / 空。
 * 这三组常量与前端共享矩阵 `public/shared/device-field-matrix.mjs` 的
 * BAND_TYPES / OFFSET_TYPES / TRAVEL_TYPES 必须逐格同表（B3 收口，
 * 由 tests/device-field-matrix.test.mjs 门禁 T14 断言）；
 * 界面按共享矩阵产出控件，本模块负责落库时的按类型清零。
 */
const BAND_TYPES = ['amp', 'bpf', 'antenna', 'combiner', 'tuner', 'notch'];
const OFFSET_TYPES = ['antenna'];
const TRAVEL_TYPES = ['tower', 'rotator'];

/**
 * 存在接入通道、因而 `access_mode` 有意义的类型（docs/device-field-matrix.md §3 §8）：
 * 取值域唯一真值源是 `access.ACCESS_MODE_TYPES`，与本表的对账由
 * tests/device-field-matrix.test.mjs（门禁 T9）守住。
 *
 * 界面已不再产出「自动/手动」选择器：该列由接入方式纯派生（none→manual，其余→auto），
 * 判定的唯一入口是 `access.isManual()`。radio（不做 CAT）、serial（不轮询不下发）、
 * bpf（无源件）三者不在本表内，库里残留的 access_mode='manual' 读出来一律投影为 auto。
 */
const ACCESS_TYPES = access.ACCESS_MODE_TYPES;

function supportsAccessMode(type) {
    return ACCESS_TYPES.includes(type);
}

/**
 * config 白名单：类型 → 允许的键。
 *
 * 电台只留 seat（席位归属在电台属性里直接绑定）：ComputerName / 电台型号的真值源已迁到
 * `access_json.identity`（docs/device-field-matrix.md §4，消除 identity 双真值源），
 * 表单不再写 config.computer / config.model。存量库里的旧值仍由 `access.radioIdentity()`
 * 的 config 兜底读出（见 normalizeAccess 的 radio 分支），所以这里收窄不会让旧设备丢身份。
 *
 * 摄像头不再有 brand / model（§8 U5：全 lib 无消费者，config.brand 的消费者只有
 * amp / rotator / switch）。
 */
const CONFIG_ALLOWED = {
    radio: ['seat'],
    // 天线两个属性：优先天线开关 + 绑定的摄像头（OP 视图视频监控按它换源）。
    antenna: ['preferred', 'camera'],
    // swr 保留 port 只为兼容存量数据不报错：界面已不再产出该控件（§5 cfg_port）。
    swr: ['host', 'port'],
    // 摄像头是无源之外的纯输入设备：只有取流地址，没有接入通道。
    camera: ['host', 'port', 'protocol', 'username', 'password',
        'snapshot_url', 'stream_url', 'fps'],
    amp: ['brand', 'model', 'host', 'port', 'protocol', 'device_id', 'topic_prefix', 'username', 'password',
        'hamlib_model', 'hamlib_backend'],
    // 旋转器：link_access=local 时走本地 COM（§5.8），serial_port 与串口参数随之生效。
    rotator: ['brand', 'model', 'host', 'port', 'protocol', 'link_access', 'serial_port',
        'baud', 'data_bits', 'stop_bits', 'parity', 'hamlib_model', 'hamlib_backend'],
    serial: ['host', 'port', 'port_count', 'baud', 'data_bits', 'stop_bits', 'parity'],
    switch: ['brand', 'model', 'protocol', 'host', 'port', 'status_port', 'switch_id', 'radio',
        'antenna_bands', 'key_map', 'topic_prefix', 'username', 'password',
        'relay_url', 'relay_token', 'channels', 'pulse_ms', 'out_count'],
    matrix: ['brand', 'model', 'protocol', 'host', 'port', 'status_port', 'switch_id', 'radio',
        'antenna_bands', 'key_map', 'topic_prefix', 'username', 'password',
        'relay_url', 'relay_token', 'channels', 'pulse_ms', 'in_count', 'out_count'],
    tower: ['relay_url', 'relay_token', 'channels', 'pulse_ms', 'up_channel', 'down_channel',
        'limit_switch_type']
};
/** 布尔属性开关：接受 true / 1 / '1' / 'true'，其余（含 undefined、false、0）一律为关。 */
function isFlagOn(value) {
    return value === true || value === 1 || value === '1' || value === 'true';
}

/**
 * 取流地址里不留账号密码：摄像头的口令是独立的 username / password 字段，
 * 再把它写进 URL 等于同一份明文存两处，还会让主机名解析带上歧义。
 */
function scrubUrlAuth(value) {
    const raw = text(value);
    const match = /^([a-z][a-z0-9+.-]*:\/\/)[^/?#@]*@(.*)$/i.exec(raw);
    return match ? match[1] + match[2] : raw;
}

const CONFIG_TEXT_LIMITS = {
    computer: 100, brand: 40, model: 100, host: 100, relay_url: 300, relay_token: 200,
    device_id: 100, topic_prefix: 200, username: 100, password: 200, switch_id: 32,
    snapshot_url: 500, stream_url: 500, camera: 64, serial_port: 120, link_access: 10,
    hamlib_backend: 40
};
const CONFIG_TEXT_KEYS = ['computer', 'brand', 'model', 'host', 'relay_url', 'relay_token',
    'device_id', 'topic_prefix', 'username', 'password', 'switch_id',
    'snapshot_url', 'stream_url', 'camera', 'serial_port', 'link_access', 'hamlib_backend'];
/**
 * 只写不回显的 config 键（B2 的读写口径真值源）。
 * 这一份清单同时是三处判定依据，三者必须同源，否则就是「界面留空覆盖真值」
 * 或「口令明文出现在快照里」：
 *   1) `publicDevice()` 投影时删除的键，并派生 `has_password` / `has_relay_token` 标志；
 *   2) 字段表里该格标 `rw:'wo'`（`lib/devices/field-tables.js`）；
 *   3) 界面「留空 = 沿用库里旧值、不能提交空串」的口令控件（`submit:'password'`）。
 */
const WRITE_ONLY_CONFIG_KEYS = ['password', 'relay_token'];
/** 每种类型允许的协议选择；不写协议时各自取默认（rotctld / mqtt）。 */
const CONFIG_PROTOCOLS = {rotator: ['rotctld'], amp: ['mqtt'], camera: ['onvif', 'snapshot', 'rtsp']};
const CONFIG_CHANNEL_KEYS = ['up_channel', 'down_channel'];
const CONFIG_PORT_COUNT_KEYS = ['port_count', 'in_count', 'out_count'];
const SERIAL_BAUD = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];
const SERIAL_PARITY = ['none', 'even', 'odd'];

function text(value) {
    return String(value === undefined || value === null ? '' : value).trim();
}

function fail(status, error, detail) {
    return {ok: false, status, error, detail: detail || ''};
}

/** 0–359 整数；空值按 0 处理，越界拒绝。 */
function parseOffset(value) {
    if (value === undefined || value === null || value === '') return {ok: true, value: 0};
    const n = Number(value);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > 359) return {ok: false};
    return {ok: true, value: n};
}

/** 实际指向 =（物理角度 + 安装偏移）mod 360。 */
function actualAzimuth(physical, offset) {
    if (physical === null || physical === undefined || physical === '') return null;
    const p = Number(physical);
    if (!Number.isFinite(p)) return null;
    const o = Number(offset);
    const shift = Number.isFinite(o) ? o : 0;
    return Math.round((((p + shift) % 360) + 360) % 360 * 10) / 10;
}

/** 指令去重用的角度归一化：360 与 0 视为同一角度。 */
function normalizeAngle(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    return Math.round((((n % 360) + 360) % 360)) % 360;
}

function parseBands(value) {
    const raw = Array.isArray(value) ? value : String(value === undefined || value === null ? '' : value)
        .split(/[,;\s]+/);
    const bands = [];
    const invalid = [];
    for (const item of raw) {
        const band = text(item).toLowerCase();
        if (!band) continue;
        if (!BAND_PATTERN.test(band)) {
            if (!invalid.includes(band)) invalid.push(band);
            continue;
        }
        if (!bands.includes(band)) bands.push(band);
    }
    return {bands: bands.slice(0, MAX_BANDS), invalid};
}

function normalizeType(value) {
    const type = text(value).toLowerCase();
    return TYPE_PATTERN.test(type) ? type : '';
}

function normalizeChannel(value) {
    if (value === '' || value === null || value === undefined) return {ok: true, value: null};
    const n = Number(value);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > 255) return {ok: false};
    return {ok: true, value: n};
}

/**
 * 设备协议配置：只保留该类型白名单内的键，未提供的键沿用旧值。
 * host/port 给 rotctld 或驻波表上报；relay_url/token/channels 给继电器；
 * up/down_channel 给塔；pulse_ms 为继电器脉冲宽度；computer/model 给电台。
 */
function normalizeConfig(input, existing, type) {
    const allowed = CONFIG_ALLOWED[String(type || '').toLowerCase()] || [];
    const config = {};
    for (const key of allowed) {
        if (existing && existing[key] !== undefined) config[key] = existing[key];
    }
    if (input === undefined) return {ok: true, config};
    if (!input || typeof input !== 'object' || Array.isArray(input)) return {ok: false, error: 'invalid-config'};

    for (const key of CONFIG_TEXT_KEYS) {
        if (!allowed.includes(key) || input[key] === undefined) continue;
        let value = text(input[key]);
        if (value.length > CONFIG_TEXT_LIMITS[key]) return {ok: false, error: 'invalid-config-' + key};
        if (key === 'relay_url' && value && !/^https?:\/\//i.test(value)) {
            return {ok: false, error: 'invalid-config-relay-url'};
        }
        if ((key === 'snapshot_url' || key === 'stream_url') && value) {
            value = scrubUrlAuth(value);
            const scheme = key === 'snapshot_url' ? /^https?:\/\//i : /^(https?|rtsp|rtmp):\/\//i;
            if (!scheme.test(value)) return {ok: false, error: 'invalid-config-' + key};
        }
        if (value) config[key] = value;
        else delete config[key];
    }

    if (allowed.includes('protocol') && input.protocol !== undefined) {
        const protocol = text(input.protocol).toLowerCase();
        const typeKey = String(type || '').toLowerCase();
        const valid = (CONFIG_PROTOCOLS[typeKey] || [])
            .concat(typeKey === 'amp' ? ampModels.protocols() : [])
            .concat(typeKey === 'rotator' ? rotatorModels.protocols() : [])
            .concat(typeKey === 'switch' || typeKey === 'matrix' ? switchModels.protocols(typeKey) : []);
        if (protocol && !valid.includes(protocol)) return {ok: false, error: 'invalid-config-protocol'};
        if (protocol) config.protocol = protocol;
        else delete config.protocol;
    }

    // 串口服务器：波特率/数据位/停止位/校验都只接受枚举值，避免自由输入。
    if (allowed.includes('baud') && input.baud !== undefined) {
        if (text(input.baud) === '') delete config.baud;
        else {
            const baud = Number(input.baud);
            if (!SERIAL_BAUD.includes(baud)) return {ok: false, error: 'invalid-config-baud'};
            config.baud = baud;
        }
    }
    if (allowed.includes('data_bits') && input.data_bits !== undefined) {
        if (text(input.data_bits) === '') delete config.data_bits;
        else {
            const bits = Number(input.data_bits);
            if (!Number.isInteger(bits) || bits < 5 || bits > 8) return {ok: false, error: 'invalid-config-databits'};
            config.data_bits = bits;
        }
    }
    if (allowed.includes('stop_bits') && input.stop_bits !== undefined) {
        if (text(input.stop_bits) === '') delete config.stop_bits;
        else {
            const bits = Number(input.stop_bits);
            if (bits !== 1 && bits !== 2) return {ok: false, error: 'invalid-config-stopbits'};
            config.stop_bits = bits;
        }
    }
    if (allowed.includes('parity') && input.parity !== undefined) {
        const parity = text(input.parity).toLowerCase();
        if (!parity) delete config.parity;
        else {
            if (!SERIAL_PARITY.includes(parity)) return {ok: false, error: 'invalid-config-parity'};
            config.parity = parity;
        }
    }

    if (allowed.includes('port') && input.port !== undefined) {
        if (text(input.port) === '') delete config.port;
        else {
            const port = Number(input.port);
            if (!Number.isFinite(port) || !Number.isInteger(port) || port < 1 || port > 65535) {
                return {ok: false, error: 'invalid-config-port'};
            }
            config.port = port;
        }
    }

    // 电台所属席位编号：正整数 1..99；留空表示未绑定（由 seatPlan 自动新建席位）。
    // 多台电台填同一个号即共用一个席位。
    if (allowed.includes('seat') && input.seat !== undefined) {
        if (text(input.seat) === '') delete config.seat;
        else {
            const seatNo = Number(input.seat);
            if (!Number.isFinite(seatNo) || !Number.isInteger(seatNo) || seatNo < 1 || seatNo > 99) {
                return {ok: false, error: 'invalid-config-seat'};
            }
            config.seat = seatNo;
        }
    }

    if (allowed.includes('status_port') && input.status_port !== undefined) {
        if (text(input.status_port) === '') delete config.status_port;
        else {
            const statusPort = Number(input.status_port);
            if (!Number.isFinite(statusPort) || !Number.isInteger(statusPort) ||
                statusPort < 1 || statusPort > 65535) {
                return {ok: false, error: 'invalid-config-status-port'};
            }
            config.status_port = statusPort;
        }
    }

    if (allowed.includes('pulse_ms') && input.pulse_ms !== undefined) {
        if (text(input.pulse_ms) === '') delete config.pulse_ms;
        else {
            const pulse = Number(input.pulse_ms);
            if (!Number.isFinite(pulse) || !Number.isInteger(pulse) || pulse < 50 || pulse > 5000) {
                return {ok: false, error: 'invalid-config-pulse'};
            }
            config.pulse_ms = pulse;
        }
    }

    // 摄像头抓帧频率：留空即用服务端默认值，不做无上限的轮询。
    if (allowed.includes('fps') && input.fps !== undefined) {
        if (text(input.fps) === '') delete config.fps;
        else {
            const fps = Number(input.fps);
            if (!Number.isFinite(fps) || !Number.isInteger(fps) || fps < 1 || fps > 30) {
                return {ok: false, error: 'invalid-config-fps'};
            }
            config.fps = fps;
        }
    }

    // 塔的限位开关接线方式属于这台塔本身，不再读全局设置。
    if (allowed.includes('limit_switch_type') && input.limit_switch_type !== undefined) {
        const limit = text(input.limit_switch_type).toUpperCase();
        if (!limit) delete config.limit_switch_type;
        else {
            if (limit !== 'NO' && limit !== 'NC') return {ok: false, error: 'invalid-config-limit-switch'};
            config.limit_switch_type = limit;
        }
    }

    for (const key of CONFIG_CHANNEL_KEYS) {
        if (!allowed.includes(key) || input[key] === undefined) continue;
        const channel = normalizeChannel(input[key]);
        if (!channel.ok) return {ok: false, error: 'invalid-config-' + key};
        if (channel.value === null) delete config[key];
        else config[key] = channel.value;
    }

    for (const key of CONFIG_PORT_COUNT_KEYS) {
        if (!allowed.includes(key) || input[key] === undefined) continue;
        if (text(input[key]) === '') {
            delete config[key];
            continue;
        }
        const value = Number(input[key]);
        if (!Number.isFinite(value) || !Number.isInteger(value) || value < 1 || value > 16) {
            return {ok: false, error: 'invalid-config-' + key};
        }
        config[key] = value;
    }

    // 天线属性里的布尔开关：勾上才落 true，取消就删键，config 里不留 false。
    if (allowed.includes('preferred') && Object.prototype.hasOwnProperty.call(input, 'preferred')) {
        if (isFlagOn(input.preferred)) config.preferred = true;
        else delete config.preferred;
    }

    if (allowed.includes('channels') && input.channels !== undefined) {
        if (!input.channels || typeof input.channels !== 'object' || Array.isArray(input.channels)) {
            return {ok: false, error: 'invalid-config-channels'};
        }
        const entries = Object.keys(input.channels);
        if (entries.length > MAX_CHANNELS) return {ok: false, error: 'invalid-config-channels'};
        const channels = {};
        for (const name of entries) {
            if (!/^[A-Za-z0-9:_-]{1,32}$/.test(name)) return {ok: false, error: 'invalid-config-channel-name'};
            const channel = normalizeChannel(input.channels[name]);
            if (!channel.ok || channel.value === null) return {ok: false, error: 'invalid-config-channel'};
            channels[name] = channel.value;
        }
        config.channels = channels;
    }

    // 功放：型号决定协议与字段集合；品牌/型号必须来自描述表（「其他」除外）。
    // 已下线的型号不再报错，而是回退到「未指定」，避免旧设备变成非法配置。
    if (String(type || '').toLowerCase() === 'amp') {
        const brand = text(config.brand);
        const modelId = text(config.model);
        if (ampModels.retired(brand, modelId)) {
            delete config.brand;
            delete config.model;
            delete config.protocol;
        } else {
            if (brand && brand !== 'other' && !ampModels.brandById(brand)) {
                return {ok: false, error: 'invalid-amp-brand'};
            }
            const definition = ampModels.resolve(brand, modelId);
            if (modelId && modelId !== 'other' && !ampModels.supported(definition)) {
                return {ok: false, error: 'invalid-amp-model'};
            }
            if (ampModels.supported(definition)) config.protocol = definition.protocol;
        }
    }

    // 旋转器：型号决定协议（rotctld 代理或 GS-232 直连），未选型号时保持通用 rotctld。
    if (String(type || '').toLowerCase() === 'rotator') {
        const brand = text(config.brand);
        const modelId = text(config.model);
        if (brand && brand !== 'other' && !rotatorModels.brandById(brand)) {
            return {ok: false, error: 'invalid-rotator-brand'};
        }
        const definition = rotatorModels.resolve(brand, modelId);
        if (modelId && modelId !== 'other' && !rotatorModels.supported(definition)) {
            return {ok: false, error: 'invalid-rotator-model'};
        }
        if (definition) config.protocol = rotatorModels.transportOf(config);
        else if (!config.protocol) config.protocol = 'rotctld';
    }

    // 切换器/矩阵：型号决定协议、端口数与传输；未选型号时退回通用继电器板。
    if (String(type || '').toLowerCase() === 'switch' || String(type || '').toLowerCase() === 'matrix') {
        const typeKey = String(type || '').toLowerCase();
        const brand = text(config.brand);
        const modelId = text(config.model);
        if (brand && brand !== 'other' && !switchModels.brandById(brand)) {
            return {ok: false, error: 'invalid-switch-brand'};
        }
        const definition = switchModels.resolve(typeKey, brand, modelId);
        if (modelId && modelId !== 'other' && !definition) {
            return {ok: false, error: 'invalid-switch-model'};
        }
        if (definition && definition.supported === false) {
            return {ok: false, error: 'unsupported-switch-model'};
        }
        if (definition) {
            config.protocol = definition.protocol;
            const defaults = definition.defaults || {};
            // 只补缺失项，不覆盖用户已保存的路数。
            for (const key of Object.keys(defaults)) {
                if (config[key] === undefined) config[key] = defaults[key];
            }
        } else {
            config.protocol = 'relay';
            const defaults = switchModels.defaultPortCounts(typeKey, config);
            for (const key of Object.keys(defaults)) {
                if (config[key] === undefined) config[key] = defaults[key];
            }
        }

        if (allowed.includes('radio') && input.radio !== undefined) {
            if (text(input.radio) === '') delete config.radio;
            else {
                const radio = Number(input.radio);
                if (!Number.isInteger(radio) || radio < 1 || radio > 4) {
                    return {ok: false, error: 'invalid-config-radio'};
                }
                config.radio = radio;
            }
        }

        if (allowed.includes('antenna_bands') && input.antenna_bands !== undefined) {
            const source = input.antenna_bands;
            if (!source || typeof source !== 'object' || Array.isArray(source)) {
                return {ok: false, error: 'invalid-config-antenna-bands'};
            }
            const keys = Object.keys(source);
            if (keys.length > 32) return {ok: false, error: 'invalid-config-antenna-bands'};
            const table = {};
            for (const key of keys) {
                if (!/^\d{1,2}$/.test(key)) return {ok: false, error: 'invalid-config-antenna-bands'};
                const antenna = Number(key);
                if (antenna < 1 || antenna > 32) return {ok: false, error: 'invalid-config-antenna-bands'};
                const parsed = parseBands(source[key]);
                if (parsed.invalid.length) return {ok: false, error: 'invalid-config-antenna-bands'};
                if (parsed.bands.length) table[String(antenna)] = parsed.bands;
            }
            if (Object.keys(table).length) config.antenna_bands = table;
            else delete config.antenna_bands;
        }

        if (allowed.includes('key_map') && input.key_map !== undefined) {
            const map = input.key_map;
            if (!Array.isArray(map) || map.length > 16) return {ok: false, error: 'invalid-config-key-map'};
            const keys = [];
            for (const item of map) {
                const value = text(item);
                if (!value || value.length > 8) return {ok: false, error: 'invalid-config-key-map'};
                keys.push(value);
            }
            if (keys.length) config.key_map = keys;
            else delete config.key_map;
        }
    }

    if (JSON.stringify(config).length > MAX_CONFIG) return {ok: false, error: 'config-too-large'};
    return {ok: true, config};
}

function nextId(devices, type) {
    const prefix = (type || 'device') + '-';
    let max = 0;
    for (const device of devices || []) {
        const id = text(device && device.id);
        if (!id.startsWith(prefix)) continue;
        const suffix = parseInt(id.slice(prefix.length), 10);
        if (Number.isFinite(suffix) && suffix > max) max = suffix;
    }
    return prefix + (max + 1);
}

function indexById(devices) {
    const map = new Map();
    for (const device of devices || []) {
        if (device && device.id) map.set(device.id, device);
    }
    return map;
}

/** 从 parentId 沿父链上溯，遇到 id 本身即判定成环。 */
function wouldCycle(devices, id, parentId) {
    const map = indexById(devices);
    const seen = new Set();
    let cursor = parentId || null;
    while (cursor) {
        if (cursor === id) return true;
        if (seen.has(cursor)) return true;
        seen.add(cursor);
        const parent = map.get(cursor);
        if (!parent) return false;
        cursor = parent.parent_id || null;
    }
    return false;
}

function childrenOf(devices, id) {
    return (devices || []).filter(device => device && device.parent_id === id);
}

/** 一期策略：禁止删除有子节点的设备，先移走或删除子树。 */
function deleteBlockReason(devices, id) {
    const node = indexById(devices).get(id);
    if (!node) return fail(404, 'unknown-device');
    const children = childrenOf(devices, id);
    if (children.length) return fail(409, 'has-children', children.map(child => child.id).join(','));
    return {ok: true, device: node};
}

/** 某副天线由哪台旋转器控制：沿父链找最近的 rotator 祖先。 */
function resolveRotator(devices, id) {
    const map = indexById(devices);
    const self = map.get(id);
    if (!self) return null;
    const seen = new Set([id]);
    let cursor = self.parent_id || null;
    while (cursor && !seen.has(cursor)) {
        seen.add(cursor);
        const node = map.get(cursor);
        if (!node) return null;
        if (node.type === 'rotator') return node;
        cursor = node.parent_id || null;
    }
    return null;
}

/** 树形输出：roots 与已按 name 排序的子节点。 */
function buildTree(devices) {
    const map = indexById(devices);
    const children = new Map();
    const roots = [];
    for (const device of devices || []) {
        const key = device.parent_id && map.has(device.parent_id) ? device.parent_id : null;
        if (key === null) roots.push(device);
        else {
            if (!children.has(key)) children.set(key, []);
            children.get(key).push(device);
        }
    }
    const byName = (a, b) => text(a.name).localeCompare(text(b.name)) || text(a.id).localeCompare(text(b.id));
    const seen = new Set();
    const build = (device, depth) => {
        if (seen.has(device.id)) return null;
        seen.add(device.id);
        const kids = (children.get(device.id) || []).slice().sort(byName);
        return {
            id: device.id,
            name: device.name,
            type: device.type,
            parent_id: device.parent_id,
            depth,
            children: kids.map(child => build(child, depth + 1)).filter(Boolean)
        };
    };
    return roots.slice().sort(byName).map(root => build(root, 0));
}

function publicDevice(device) {
    const d = device || {};
    const config = Object.assign({}, d.config || {});
    const writeOnly = {};
    for (const key of WRITE_ONLY_CONFIG_KEYS) {
        writeOnly[key] = !!config[key];
        delete config[key];
    }
    // 已下线的功放型号：对外投影成「未指定」，并保留一个只读标记供界面提示。
    let ampModelRemoved = false;
    if (String(d.type || '').toLowerCase() === 'amp' && (config.brand || config.model)) {
        const brand = text(config.brand);
        const modelId = text(config.model);
        const removed = ampModels.retired(brand, modelId) ||
            (brand && brand !== 'other' && !ampModels.brandById(brand)) ||
            (modelId && modelId !== 'other' && !ampModels.resolve(brand, modelId));
        if (removed) {
            ampModelRemoved = true;
            delete config.brand;
            delete config.model;
            delete config.protocol;
        }
    }
    const pub = {
        id: d.id,
        name: d.name,
        type: d.type,
        parent_id: d.parent_id || null,
        bands: (d.bands || []).slice(),
        install_offset_deg: d.install_offset_deg || 0,
        access_mode: access.isManual(d) ? 'manual' : 'auto',
        access_method: d.access_method || '',
        travel_timeout_sec: d.travel_timeout_sec || 0,
        notes: d.notes || '',
        config,
        layout: d.layout && Number.isFinite(Number(d.layout.x)) && Number.isFinite(Number(d.layout.y))
            ? {x: Number(d.layout.x), y: Number(d.layout.y)} : null,
        // 切换器/矩阵的路数派生结果：来源、数值以及手填值是否与之不符。
        port_plan: d.port_plan && typeof d.port_plan === 'object' ? d.port_plan : null,
        layout_saved: !!d.layout_saved,
        has_relay_token: writeOnly.relay_token,
        created_ts: d.created_ts || null,
        updated_ts: d.updated_ts || null
    };
    // 只有真的存了密码才暴露这个标志，避免给无源设备平白多一个字段。
    if (writeOnly.password) pub.has_password = true;
    if (ampModelRemoved) pub.amp_model_removed = true;
    // 协议定义原样回显，但秘钥键（口令/令牌/Authorization/Cookie）一律置空，
    // 只留 has_secret 让表单知道「已保存，留空沿用」。
    const projected = access.publicAccess(d.access_json !== undefined ? d.access_json : d.access);
    pub.access = projected.access;
    if (projected.has_secret) pub.has_secret = true;
    return pub;
}

/**
 * 归一化 + 校验一条设备配置。
 * 更新时以现有行为底，未提供的字段保持不变；类型创建后不可修改。
 */
function normalizeDevice(input, options) {
    const opts = options || {};
    const devices = opts.devices || [];
    const now = opts.now instanceof Date ? opts.now : new Date();
    const iso = now.toISOString();
    const body = input && typeof input === 'object' ? input : {};
    const existing = body.id ? indexById(devices).get(text(body.id)) : null;
    const isUpdate = !!existing;

    const type = existing ? existing.type : normalizeType(body.type);
    if (!type) return fail(400, 'invalid-type');

    const id = existing ? existing.id : (text(body.id) || nextId(devices, type));
    if (!isUpdate && devices.some(device => device.id === id)) return fail(409, 'duplicate-id');

    const name = text(body.name === undefined && existing ? existing.name : body.name).slice(0, MAX_NAME);
    if (!name) return fail(400, 'name-required');

    const parentRaw = body.parent_id === undefined && existing
        ? existing.parent_id
        : body.parent_id;
    const parentId = text(parentRaw) || null;
    if (parentId) {
        if (parentId === id) return fail(409, 'cycle', 'self');
        if (!indexById(devices).has(parentId)) return fail(404, 'unknown-parent', parentId);
        if (wouldCycle(devices, id, parentId)) return fail(409, 'cycle', parentId);
    }

    // 波段只属于真正按波段工作的设备；其余类型即使传了也丢弃。
    const bandsRaw = body.bands === undefined && existing ? existing.bands : body.bands;
    const parsedBands = BAND_TYPES.includes(type) ? parseBands(bandsRaw) : {bands: [], invalid: []};
    if (parsedBands.invalid.length) return fail(400, 'invalid-band', parsedBands.invalid.join(','));
    if (type === 'antenna' && !parsedBands.bands.length) return fail(400, 'antenna-band-required');
    // BPF 没有波段就退化成一段导线，必须显式配置通过波段。
    if (type === 'bpf' && !parsedBands.bands.length) return fail(400, 'bpf-band-required');
    // 合路器一个波段一个 in 口；波段集合就是端口定义，不能为空。
    if (type === 'combiner' && !parsedBands.bands.length) return fail(400, 'combiner-band-required');

    // 安装偏移只对天线有意义（物理朝向与真实方位）。
    let offset = 0;
    if (OFFSET_TYPES.includes(type)) {
        const parsed = parseOffset(body.install_offset_deg === undefined && existing
            ? existing.install_offset_deg : body.install_offset_deg);
        if (!parsed.ok) return fail(400, 'invalid-offset');
        offset = parsed.value;
    }

    // 运行超时只对塔与旋转器有意义。
    let travel = 0;
    if (TRAVEL_TYPES.includes(type)) {
        const travelRaw = body.travel_timeout_sec === undefined && existing
            ? existing.travel_timeout_sec : body.travel_timeout_sec;
        travel = travelRaw === undefined || travelRaw === null || travelRaw === ''
            ? DEFAULT_TRAVEL_TIMEOUT_SEC : Number(travelRaw);
        if (!Number.isFinite(travel) || !Number.isInteger(travel) || travel < 5 || travel > 3600) {
            return fail(400, 'invalid-travel-timeout');
        }
    }

    const notes = text(body.notes === undefined && existing ? existing.notes : body.notes).slice(0, MAX_NOTES);

    /*
     * 接入模式（access_mode）不再是用户可选项，只由接入方式派生：
     * v0.4.11 那个叫「接入方式」的下拉给的是「自动 / 手动」，其中**手动 == 今天的「不接入」**
     * （i18n v0.4.11: accessManual = '手动（人工操作，系统不接入）'），两者不是正交的两维。
     * 因此这里一律忽略请求体里的 access_mode，统一在拿到 projected.access_method 之后推导；
     * 只对 control 域生效（swr/amp/rotator/tower/switch/matrix），无源件、摄像头、
     * 串口服务器与电台恒为 auto，避免一次无关保存把存量行的状态口径翻掉。
     */
    /* 接入模式不再是入参：它在拿到接入方式后纯派生（见下方 accessMode）。 */

    const parsedConfig = normalizeConfig(body.config, existing ? existing.config : {}, type);
    if (!parsedConfig.ok) return fail(400, parsedConfig.error || 'invalid-config');

    /* 一席最多两台电台（SO2R）：同号第三台直接拒绝，不再静默挤进同一席。
     * 两台电台同号是合法的，OP 到时按并集取 TX 源与链路。 */
    if (type === 'radio' && parsedConfig.config.seat) {
        const seatNo = parsedConfig.config.seat;
        const peers = devices.filter(item => item && item.type === 'radio' && item.id !== id &&
            Number(item.config && item.config.seat) === Number(seatNo));
        if (peers.length >= 2) return fail(409, 'seat-full', String(seatNo));
    }

    // 接入方式决定接入模式：none 只登记不建链路，因此落库为 manual（无源/基础设施类型不受约束）。
    const accessInput = body.access !== undefined ? body.access : body.access_json;
    /*
     * 存量「手动」== 今天的「不接入」：库里 access_mode='manual' 的行（v0.4.11 保存的），
     * 只要本次没有显式提交接入方式，读取即推导为 none。库里接入方式还留着 ''（没回填）的
     * 也一并算——否则一次普通的改名保存就会把它按 inferLegacy 推成 vendor/custom，
     * 把人工登记的设备悄悄接进轮询。
     * 与 `lib/storage/devices-sql.js` 的 toDevice 同口径，两条读取路径行为一致，
     * 因此不需要一次性写库迁移，也不会有「迁移跑没跑」的分支差异。
     */
    const legacyManual = !body.access_method && existing && existing.access_mode === 'manual'
        && access.domainOf(type) === 'control';
    const accessMethodRaw = body.access_method !== undefined ? body.access_method
        : (legacyManual ? 'none' : existing && existing.access_method);
    const projected = access.normalizeAccess({
        id,
        type,
        access_method: accessMethodRaw,
        access: accessInput,
        config: parsedConfig.config,
        /*
         * 矩阵 §4 的只读兼容：radio 的身份真值源已从 config_json 迁到
         * access_json.identity，CONFIG_ALLOWED.radio 收敛为 ['seat'] 后，白名单外的
         * computer / model 在这里会被丢掉。把未过滤的原样提交一并交给 normalizeAccess，
         * 让它按 identity → 提交 config → 存量 config 的顺序兜底，避免未升级的客户端
         * 一保存就把席位归属（ownership.js 读 config.computer）的身份洗掉。
         */
        raw_config: body.config && typeof body.config === 'object' ? body.config : null
    }, {
        devices,
        existing,
        serialAvailable: opts.serialAvailable
    });
    if (!projected.ok) return projected;
    const ports = access.normalizePortCounts(type, parsedConfig.config, projected.access_method);
    if (ports && ports.errors.length) return ports.errors[0];
    /* 接入模式纯派生（见上）：control 域内 none → manual，其余 → auto；
     * 其它域没有接入通道，恒 auto，与无源件/摄像头/串口服务器的既有口径一致。 */
    const accessMode = access.domainOf(type) === 'control' && access.forcesManual(projected.access_method, type)
        ? 'manual' : 'auto';
    // 切换器/矩阵的档位参数必须落在实际端口数内（§4C）：保存期先拦一道，
    // 下发时 commands.js 还会按当前 port_plan 再校验一次。
    if (projected.access_method === 'custom') {
        const rangeErrors = schema.commandRangeErrors(projected.access_json, parsedConfig.config, type);
        if (rangeErrors.length) return rangeErrors[0];
    }

    return {
        ok: true,
        created: !isUpdate,
        device: {
            id,
            name,
            type,
            parent_id: parentId,
            bands: parsedBands.bands,
            install_offset_deg: offset,
            access_mode: accessMode,
            access_method: projected.access_method,
            access_json: projected.access_json,
            travel_timeout_sec: travel,
            notes,
            config: parsedConfig.config,
            created_ts: existing ? existing.created_ts || iso : iso,
            updated_ts: iso
        }
    };
}

module.exports = {
    TYPE_PATTERN,
    BAND_PATTERN,
    // 三组「该类型是否拥有此独立列」的类型表：前端唯一真值源是共享矩阵的同名常量，
    // 两侧对账由 tests/device-field-matrix.test.mjs 门禁 T14 守住（B3）。
    BAND_TYPES,
    OFFSET_TYPES,
    TRAVEL_TYPES,
    DEFAULT_TRAVEL_TIMEOUT_SEC,
    // 字段表（lib/devices/field-tables.js）直接引用这些真实校验源，不再自持副本：
    // 白名单、文本上限、串口取值域、协议取值域改了，字段表装载即自检失败。
    CONFIG_ALLOWED,
    CONFIG_TEXT_LIMITS,
    WRITE_ONLY_CONFIG_KEYS,
    CONFIG_PROTOCOLS,
    SERIAL_BAUD,
    SERIAL_PARITY,
    MAX_NAME,
    MAX_NOTES,
    parseOffset,
    actualAzimuth,
    normalizeAngle,
    parseBands,
    normalizeType,
    normalizeConfig,
    isFlagOn,
    normalizeChannel,
    nextId,
    indexById,
    wouldCycle,
    childrenOf,
    deleteBlockReason,
    resolveRotator,
    buildTree,
    publicDevice,
    supportsAccessMode,
    normalizeDevice
};
