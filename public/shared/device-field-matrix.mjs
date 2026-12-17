/**
 * 设备表单字段矩阵 —— docs/device-field-matrix.md 的可执行版本（唯一真值表）。
 *
 * 这里只放**纯数据 + 纯函数**：不碰 DOM、不调用 i18n、不读快照，
 * 因此 `node --test` 可以直接对每一个单元格断言（门禁 T1/T4/T8/T9）。
 * 渲染层（devices-page.mjs）与后端校验（lib/devices/access.js）都必须以此为口径；
 * 后端 `lib/devices/access.js` 的 methodOptions 与本文件 §类型表由测试 T9 强制对齐。
 */

/* ------------------------------------------------------- 接入方式 / 接入模式 */

/** 电台的 access_method 取值 = 报文来源（不做 CAT，不产 auto/manual）。 */
export const RADIO_METHODS = ['n1mm', 'hrd', 'dxlog', 'tr4w'];
export const CONTROL_METHODS = ['none', 'vendor', 'custom'];

/** 有原厂型号表的类型（与 lib/devices/*-models.js 的存在性一致）。 */
export const VENDOR_CATALOG_TYPES = ['amp', 'rotator', 'switch', 'matrix'];
/** 只有自定义接入、没有型号表的类型（= lib/devices/access.js 的 CUSTOM_TYPES）。 */
export const CUSTOM_ONLY_TYPES = ['swr', 'tower'];
/** 不产出「不接入 / 原厂协议 / 自定义设备」三选的类型（radio 在同一位置出四选报文来源）。 */
export const NO_METHOD_TYPES = ['radio', 'serial', 'camera', 'antenna', 'bpf', 'combiner', 'divider'];
/**
 * 有「接入模式（auto/manual）」这一维的类型 = 真正存在接入通道的类型（control 域）。
 * 界面上**不再产出该选择器**：access_mode 由后端按接入方式纯派生（none→manual，其余→auto），
 * 本表只用来界定「哪些类型的 access_mode 有意义」，无源件/摄像头/串口服务器/电台恒为 auto，
 * 免得一次无关保存把它们的状态口径翻掉。
 */
export const ACCESS_MODE_TYPES = ['swr', 'amp', 'rotator', 'tower', 'switch', 'matrix'];
/**
 * 有「波段」属性的类型 —— 落 `devices.bands` 独立列（不是 config_json），必须与
 * `lib/devices/model.js:29` 的 BAND_TYPES **逐格同表**（门禁 T9/T11）。
 * 后端另含 tuner / notch 两个存量类型：它们不在界面可拖出枚举（PALETTE_TYPES）里，
 * 但库里已有行需要能读能存波段，所以本表按后端全集取。
 * combiner 必须在此：服务端 model.js:666-668 对 combiner 强制「至少一个波段」
 * （缺 → `combiner-band-required`），界面不产出勾选框就无法合法保存。
 */
export const BAND_TYPES = ['amp', 'bpf', 'antenna', 'combiner', 'tuner', 'notch'];

/**
 * `devices` 表独立列（store='col'）的字段登记表（B3，修 §12.1 #12）。
 * 这些键不进 `config_json`，因此 `CONFIG_ALLOWED` 看不到它们，此前也没进本矩阵，
 * 于是 `model.js:30-31` 的 `OFFSET_TYPES` / `TRAVEL_TYPES` 与前端
 * `devices-page.mjs` 的 `TRAVEL_TYPES` / `type === 'antenna'` 各自写死一份，
 * 没有任何地方断言它们同表 —— 加一类型时必然漂移。
 * 现在这张表是唯一真值源：界面按 `showFor` 决定是否产出控件，
 * 后端 `model.js` 的三组类型常量由门禁 T14 逐格对账。
 *
 * consumer 只登记真实读它的地方（填不出消费者的字段不得出现在界面上）。
 * editor 声明这一列在界面上**怎么改**：
 *   'form'   —— 设置面板产出 `name="<key>"` 的控件；
 *   'canvas' —— 不在表单里产出控件，由画布连线改（界面只出一行只读说明）。
 * 没有 editor 就等于宣称「这一列由表单编辑」，而 parent_id 恰恰不是，
 * 所以必须由门禁按 editor 分别取证，而不是笼统要求每个键都有控件。
 */
/** 该类型是否拥有「安装偏移」这一物理属性（与后端 model.js OFFSET_TYPES 逐格同表）。 */
export const OFFSET_TYPES = ['antenna'];
/** 该类型是否拥有「行程超时」这一物理属性（与后端 model.js TRAVEL_TYPES 逐格同表）。 */
export const TRAVEL_TYPES = ['tower', 'rotator'];

export const COL_FIELDS = [
    {
        key: 'name',
        label: 'dev.form.name',
        group: 'identity',
        showFor: null, // null = 全类型
        required: true,
        unit: '',
        limits: {maxLen: 60},
        editor: 'form',
        consumers: ['lib/storage/devices-sql.js 全链路', 'docs/device-field-matrix.md §4']
    },
    {
        key: 'parent_id',
        label: 'dev.form.parentFixed',
        group: 'identity',
        showFor: null,
        required: false,
        unit: '',
        // 单父关系由画布连线决定（connectNodes → saveDevice({id, parent_id})），
        // 设置面板只出「父节点由连线决定」+ 只读名称，不产出可编辑控件。
        editor: 'canvas',
        consumers: ['lib/devices/model.js wouldCycle/childrenOf', 'lib/devices/rf.js 馈链解析',
            'public/js/pages/devices-page.mjs:3340 connectNodes → :3350 saveDevice({id, parent_id})']
    },
    {
        key: 'bands',
        label: 'dev.form.bands',
        group: 'physical',
        showFor: BAND_TYPES,
        required: false,
        unit: '',
        // 后端 model.js 对 antenna / bpf / combiner 缺波段直接 400（antenna-band-required、
        // bpf-band-required、combiner-band-required），这三类在界面上就是必填。
        requiredFor: ['antenna', 'bpf', 'combiner'],
        editor: 'form',
        consumers: ['lib/devices/model.js parseBands', 'lib/radio/bands.js', 'public/js/pages/op-page.mjs']
    },
    {
        key: 'install_offset_deg',
        label: 'dev.form.offset',
        group: 'physical',
        showFor: OFFSET_TYPES,
        required: false,
        unit: '°',
        limits: {min: 0, max: 359, step: 1},
        editor: 'form',
        consumers: ['lib/devices/ownership.js:303 实际方位 = 旋转器角度 + 天线安装偏移',
            'lib/devices/ownership.js:327 席位归属判定', 'lib/devices/batch.js:50 批量编辑']
    },
    {
        key: 'travel_timeout_sec',
        label: 'dev.form.travel',
        group: 'physical',
        showFor: TRAVEL_TYPES,
        required: false,
        unit: 's',
        limits: {min: 5, max: 3600, step: 1, fallback: 120},
        editor: 'form',
        consumers: ['lib/devices/commands.js:36 转向超时看门狗',
            'lib/devices/tower.js:75 行程状态机', 'lib/devices/service.js:362 行程投影']
    },
    {
        key: 'notes',
        label: 'dev.form.notes',
        group: 'identity',
        showFor: null,
        required: false,
        unit: '',
        limits: {maxLen: 200},
        editor: 'form',
        consumers: ['public/js/pages/devices-page.mjs:1029 节点卡片 title',
            'public/js/pages/devices-page.mjs:2457 详情面板备注行',
            'lib/storage/devices-sql.js:445 读回', 'lib/devices/batch.js:52 批量编辑写入']
    }
];

/** 取某类型在 `devices` 独立列上真正拥有的字段；`showFor=null` 表示全类型恒有。 */
export function colFieldsFor(type) {
    return COL_FIELDS.filter(field => field.showFor === null || field.showFor.includes(type));
}

/** 该列字段在此类型下是否必填：优先看 requiredFor 的按类型例外，再看 required。 */
export function colFieldRequired(field, type) {
    if (field.requiredFor && field.requiredFor.includes(type)) return true;
    return Boolean(field.required);
}
/**
 * divider 只在 `NO_METHOD_TYPES` 出现（存量行只读渲染），不在界面的可拖出枚举
 * `PALETTE_TYPES`（devices-page.mjs:60）里 —— 新建路径已封死；
 * `TYPE_BADGE.divider` / `i18n dev.type.divider` / 服务端 `model.js:41` 保留，
 * 否则库里已有的 divider 行会渲染成无徽标无名称。
 */
/** 新建时的默认接入方式，与 access.js defaultMethod 同口径。 */
export const METHOD_DEFAULTS = {
    radio: 'n1mm', swr: 'custom', tower: 'custom',
    amp: 'vendor', rotator: 'vendor', switch: 'vendor', matrix: 'vendor'
};

/**
 * 类型 → 可选接入方式。空数组表示界面不产出该选择器。
 * swr / tower 没有型号表，vendor 是死选项，必须裁掉（U2）。
 */
export function methodOptions(type) {
    const key = normalizeType(type);
    if (key === 'radio') return RADIO_METHODS.slice();
    if (NO_METHOD_TYPES.includes(key)) return [];
    if (CUSTOM_ONLY_TYPES.includes(key)) return ['none', 'custom'];
    if (VENDOR_CATALOG_TYPES.includes(key)) return CONTROL_METHODS.slice();
    return [];
}

/** 该类型的 `access_mode` 有没有意义（= control 域）；界面不再为它产出控件，值由后端派生。 */
export function hasAccessMode(type) {
    return ACCESS_MODE_TYPES.includes(normalizeType(type));
}

/**
 * 接入模式的唯一算法：不接入 ⇒ manual，其余 ⇒ auto。
 * 界面上没有第二个下拉，前后端都从这里取，杜绝「接入方式=原厂、接入模式=手动」这种
 * 自相矛盾的组合（v0.4.11 的「手动」与本表的「不接入」在旧版 i18n 里就是同一句话）。
 */
export function deriveAccessMode(method) {
    return String(method || '') === 'none' ? 'manual' : 'auto';
}

/** 类型来自数据库列，大小写/空格差异不得让取值域静默变空（否则界面直接不产出选择器）。 */
function normalizeType(type) {
    return String(type === undefined || type === null ? '' : type).trim().toLowerCase();
}

/** 取值域内归一化：越界值回落到默认，而不是原样透出（前端渲染用）。 */
export function resolveMethod(type, stored) {
    const options = methodOptions(type);
    if (!options.length) return '';
    const value = String(stored || '');
    if (options.includes(value)) return value;
    const fallback = METHOD_DEFAULTS[type] || '';
    return options.includes(fallback) ? fallback : options[0];
}

/* ------------------------------------------------------------- 可见性分组 */

/**
 * 分组语义（§2）：门控靠「不产出 DOM」实现，CSS 只做视觉辅助。
 *   identity 恒显示 / physical 恒显示 / conn 需真的建链路 /
 *   report 入站上报参数（同样只在有链路时产出，手动=不接入时后端 409 拒收，
 *   旧版「report 手动仍保留」与后端自相矛盾，已随 access_mode 纯派生一并收口）/
 *   vendor 仅原厂 / custom 仅自定义。
 * `ctx.mode` 维度已删除：接入模式不再是用户可选项，manual ⟺ method='none' 是同一条规则的
 * 两个名字，留在上下文里只会让「原厂/自定义 + 手动」这类界面能选、后端拒收的组合有藏身之处。
 */
export function groupVisible(group, ctx) {
    const method = ctx && ctx.method ? String(ctx.method) : '';
    switch (group) {
        case 'identity':
        case 'physical':
            return true;
        case 'conn':
        case 'report':
            return method === 'vendor' || method === 'custom';
        case 'vendor':
            return method === 'vendor';
        case 'custom':
            return method === 'custom';
        default:
            return false;
    }
}

/* -------------------------------------------------- 自定义设备：协议 × 连接项 */

export const CUSTOM_PROTOCOLS = ['modbus-tcp', 'modbus-rtu', 'serial-server', 'mqtt', 'http', 'tcp', 'udp'];
/** 有串口形态（可本机 COM 直连 / 经串口服务器）的协议。 */
export const SERIAL_CAPABLE_PROTOCOLS = ['modbus-rtu', 'serial-server', 'tcp', 'udp'];

export function protocolKind(protocol) {
    const value = String(protocol || '');
    if (value.startsWith('modbus')) return 'modbus';
    if (value === 'mqtt') return 'mqtt';
    if (value === 'http') return 'http';
    return 'stream';
}

/**
 * 连接项定义（B2 之后只管**形态**，不再管**取值域**）。
 *   protocols：协议 → 'req'（该协议必填）| 'opt'（选填）| 缺省（**不产出该控件**）；
 *   scope：'any' 恒产出 | 'net' 仅 via≠local | 'local' 仅 via=local；
 *   advanced：收进「高级」折叠区，主区域只留该协议真正需要的项。
 *
 * 这里刻意**不写** maxlength / min / max / secret / 后端枚举 options：连接项超长是后端
 * `normalizeConnection` 的静默截断（`lib/devices/custom/schema.js` 的 CONNECTION_TEXT_LIMITS），
 * 数值越界才是 400。界面自持一份数字（旧版写的是 60/100/200/300，与后端的 300/200/500 已漂）
 * 就等于宣称一套后端并不执行的取值域，用户看到「能填」却存不下。
 * 全部上限由快照 `access.connection_fields` 下发，`customConnectionFields(protocol, via, limits)`
 * 按 `key` 合并进来；`method` 是唯一例外 —— 后端对 poll method 只裁文本、不校验枚举
 * （`schema.js` 的 CONNECTION_TEXT_KEYS 含 method），候选值因此留在界面并在此登记差异。
 */
const CONNECTION_FIELDS = [
    {key: 'url', input: 'text', label: 'dev.config.baseUrl', scope: 'net',
        protocols: {http: 'req'}},
    {key: 'host', input: 'text', label: 'dev.config.host', scope: 'net',
        protocols: {'modbus-tcp': 'req', 'modbus-rtu': 'opt', 'serial-server': 'opt', mqtt: 'req', tcp: 'req', udp: 'req'}},
    {key: 'port', input: 'number', label: null, scope: 'net',
        protocols: {'modbus-tcp': 'req', 'modbus-rtu': 'opt', 'serial-server': 'opt', mqtt: 'opt', tcp: 'req', udp: 'req'}},
    {key: 'via', input: 'via', label: 'dev.custom.via', scope: 'any',
        protocols: {'modbus-rtu': 'opt', 'serial-server': 'opt', tcp: 'opt', udp: 'opt'}},
    {key: 'serial_port', input: 'serial_port', label: 'dev.custom.serialPort', scope: 'local',
        protocols: {'modbus-rtu': 'req', 'serial-server': 'req', tcp: 'req', udp: 'req'}},
    {key: 'serial_device_id', input: 'text', label: 'dev.config.serialDeviceId', scope: 'net',
        protocols: {'modbus-rtu': 'opt', 'serial-server': 'opt'}},
    {key: 'baud', input: 'select', label: 'dev.config.baud', scope: 'any',
        protocols: {'modbus-rtu': 'opt', 'serial-server': 'opt', tcp: 'opt', udp: 'opt'}},
    {key: 'data_bits', input: 'select', label: 'dev.config.dataBits', scope: 'any',
        protocols: {'modbus-rtu': 'opt', 'serial-server': 'opt', tcp: 'opt', udp: 'opt'}},
    {key: 'stop_bits', input: 'select', label: 'dev.config.stopBits', scope: 'any',
        protocols: {'modbus-rtu': 'opt', 'serial-server': 'opt', tcp: 'opt', udp: 'opt'}},
    {key: 'parity', input: 'select', label: 'dev.config.parity', scope: 'any',
        protocols: {'modbus-rtu': 'opt', 'serial-server': 'opt', tcp: 'opt', udp: 'opt'}},
    {key: 'encoding', input: 'select', label: 'dev.custom.encoding', scope: 'any',
        protocols: {'modbus-rtu': 'opt', 'serial-server': 'opt', tcp: 'opt', udp: 'opt'}},
    {key: 'terminator', input: 'select', label: 'dev.custom.terminator', scope: 'any',
        protocols: {'serial-server': 'opt', tcp: 'opt', udp: 'opt'}},
    {key: 'unit_id', input: 'number', label: 'dev.custom.unitId', scope: 'any',
        protocols: {'modbus-tcp': 'req', 'modbus-rtu': 'req'}},
    {key: 'byte_order', input: 'select', label: 'dev.custom.byteOrder', scope: 'any',
        protocols: {'modbus-tcp': 'opt', 'modbus-rtu': 'opt'}},
    {key: 'word_order', input: 'select', label: 'dev.config.wordOrder', scope: 'any', advanced: true,
        protocols: {'modbus-tcp': 'opt', 'modbus-rtu': 'opt'}},
    {key: 'max_read_registers', input: 'number', label: 'dev.config.maxReadRegisters', scope: 'any', advanced: true,
        protocols: {'modbus-tcp': 'opt'}},
    {key: 'inter_frame_ms', input: 'number', label: 'dev.config.interFrameMs', scope: 'any', advanced: true,
        protocols: {'modbus-rtu': 'opt'}},
    {key: 'topic_prefix', input: 'text', label: 'dev.custom.topicPrefix', scope: 'any',
        protocols: {mqtt: 'req'}},
    {key: 'client_id', input: 'text', label: 'dev.config.mqttClientId', scope: 'any', advanced: true,
        protocols: {mqtt: 'opt'}},
    {key: 'username', input: 'text', label: 'dev.custom.username', scope: 'any',
        protocols: {mqtt: 'opt', http: 'opt'}},
    {key: 'password', input: 'password', label: 'dev.custom.password', scope: 'any',
        protocols: {mqtt: 'opt', http: 'opt'}},
    {key: 'state_topic', input: 'text', label: 'dev.custom.stateTopic', scope: 'any', advanced: true,
        protocols: {mqtt: 'opt'}},
    {key: 'status_topic', input: 'text', label: 'dev.custom.statusTopic', scope: 'any', advanced: true,
        protocols: {mqtt: 'opt'}},
    {key: 'qos', input: 'number', label: 'dev.config.mqttQos', scope: 'any', advanced: true,
        protocols: {mqtt: 'opt'}},
    {key: 'retain', input: 'checkbox', label: 'dev.config.mqttRetain', scope: 'any', advanced: true,
        protocols: {mqtt: 'opt'}},
    {key: 'keepalive', input: 'number', label: 'dev.config.mqttKeepalive', scope: 'any', advanced: true,
        protocols: {mqtt: 'opt'}},
    {key: 'presence', input: 'select', label: 'dev.config.presence', scope: 'any', advanced: true,
        protocols: {mqtt: 'opt'}},
    {key: 'tls', input: 'checkbox', label: 'dev.config.mqttTls', scope: 'any', advanced: true,
        protocols: {mqtt: 'opt'}},
    {key: 'auth', input: 'select', label: 'dev.custom.auth', scope: 'any',
        protocols: {http: 'opt'}},
    {key: 'token', input: 'password', label: 'dev.custom.token', scope: 'any',
        protocols: {http: 'opt'}},
    {key: 'method', input: 'select', label: 'dev.config.httpMethod', scope: 'any',
        options: ['GET', 'POST', 'PUT', 'PATCH'],
        protocols: {http: 'opt'}},
    {key: 'poll_path', input: 'text', label: 'dev.config.httpPollPath', scope: 'any',
        protocols: {http: 'opt'}},
    {key: 'verify_tls', input: 'checkbox', label: 'dev.config.httpVerifyTls', scope: 'any', advanced: true,
        protocols: {http: 'opt'}},
    {key: 'reconnect_ms', input: 'number', label: 'dev.config.tcpReconnectMs', scope: 'any', advanced: true,
        protocols: {tcp: 'opt'}},
    {key: 'local_port', input: 'number', label: 'dev.config.tcpLocalPort', scope: 'any', advanced: true,
        protocols: {tcp: 'opt'}},
    {key: 'expect_reply', input: 'checkbox', label: 'dev.config.expectReply', scope: 'any', advanced: true,
        protocols: {tcp: 'opt', udp: 'opt'}},
    {key: 'timeout_ms', input: 'number', label: 'dev.custom.timeoutMs', scope: 'any', advanced: true,
        protocols: {'modbus-tcp': 'opt', 'modbus-rtu': 'opt', 'serial-server': 'opt', mqtt: 'opt', http: 'opt', tcp: 'opt', udp: 'opt'}},
    {key: 'retries', input: 'number', label: 'dev.custom.retries', scope: 'any', advanced: true,
        protocols: {'modbus-tcp': 'opt', 'modbus-rtu': 'opt', 'serial-server': 'opt', tcp: 'opt', udp: 'opt'}},
    {key: 'poll_interval_ms', input: 'number', label: 'dev.custom.pollInterval', scope: 'any',
        protocols: {'modbus-tcp': 'opt', 'modbus-rtu': 'opt', 'serial-server': 'opt', mqtt: 'opt', http: 'opt', tcp: 'opt', udp: 'opt'}}
];

/**
 * 端口标签按协议取键，杜绝 `dev.config.port` = "rotctld 端口" 这类全局串用（U3）。
 */
export function portLabelKey(protocol) {
    switch (String(protocol)) {
        case 'modbus-tcp':
        case 'modbus-rtu': return 'dev.config.modbusPort';
        case 'mqtt': return 'dev.config.mqttPort';
        case 'tcp': return 'dev.config.tcpPort';
        case 'udp': return 'dev.config.udpPort';
        case 'serial-server': return 'dev.config.serialServerPort';
        default: return 'dev.config.port';
    }
}

/**
 * 纯函数（门禁 T4）：返回某协议 + 接入通道下应产出的连接项描述符。
 *
 * 本表只决定「产出哪个控件、什么形态、是否必填、是否收进高级区」；
 * 所有取值域（maxlength / min / max / 枚举候选 / 是否秘钥）一律来自服务端契约，
 * 缺失时**不兜底**：宁可渲染出没有上限的输入框并由门禁报错，也好过再用一套界面自持的
 * 假上限去骗用户（旧版的 60/100/200 就是这么和后端 300/200/500 漂开的）。
 *
 * @param {string} protocol CUSTOM_PROTOCOLS 之一
 * @param {string} via connection.via（'local' | 'serial_server' | 'serial_bound' | ''）
 * @param {Object<string, object>} [limits] 快照 `access.connection_fields`
 */
export function customConnectionFields(protocol, via, limits) {
    const proto = CUSTOM_PROTOCOLS.includes(String(protocol)) ? String(protocol) : 'modbus-tcp';
    const local = String(via || '') === 'local' && SERIAL_CAPABLE_PROTOCOLS.includes(proto);
    const out = [];
    for (const field of CONNECTION_FIELDS) {
        if (!field.protocols[proto]) continue;
        if (field.scope === 'net' && local) continue;
        if (field.scope === 'local' && !local) continue;
        const declared = (limits && limits[field.key]) || {};
        out.push({
            key: field.key,
            name: 'custom_conn_' + field.key,
            input: field.input,
            label: field.key === 'port' ? portLabelKey(proto) : field.label,
            required: field.protocols[proto] === 'req',
            advanced: field.advanced === true,
            maxlength: declared.maxlength,
            min: declared.min,
            max: declared.max,
            // 后端强校验的枚举候选下发在上面；只有后端不校验取值的项（poll method）
            // 才允许留在本表当界面候选值，两者不会同时出现。
            options: declared.options ? declared.options.map(String)
                : (field.options ? field.options.map(String) : null),
            options_enforced: declared.options_enforced === true,
            secret: declared.secret === true
        });
    }
    return out;
}

/** 协议 → 应产出的全部连接项键名（含 via 两种形态的并集），供测试断言。 */
export function connectionKeysFor(protocol) {
    return Array.from(new Set(
        ['serial_server', 'local'].flatMap(via => customConnectionFields(protocol, via).map(item => item.key))
    ));
}

/**
 * 本表声明的全部连接项键名（不依赖快照），供门禁逐键对账服务端契约：
 * 表里出现而契约里没有的键 = 界面拿不到真实上限，等于又回到自持数字。
 */
export function connectionDeclaredKeys() {
    return CONNECTION_FIELDS.map(field => field.key);
}

/** 串口形态无关的固定必缺项清单：这三条是用户质问的直接答案，必须由测试守住。 */
export function serialKeysFor(protocol) {
    return connectionKeysFor(protocol).filter(key =>
        key === 'serial_port' || key === 'baud' || key === 'data_bits' || key === 'stop_bits' || key === 'parity');
}

export default {
    methodOptions,
    hasAccessMode,
    resolveMethod,
    groupVisible,
    customConnectionFields,
    connectionKeysFor,
    serialKeysFor,
    protocolKind,
    portLabelKey,
    BAND_TYPES
};
