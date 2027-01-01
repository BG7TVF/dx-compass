/**
 * Devices view: a global Node-RED style canvas.
 *
 * The canvas is a single global topology: devices and RF links are not
 * partitioned by seat. A radio owns the seat it belongs to (derived from
 * ComputerName + radio model reported by N1MM), not the other way round.
 *
 * Port semantics are fixed:
 *   - square  = RF port, connectable; `in` sits on the bottom edge
 *     and `out` on the top edge so wiring follows signal direction;
 *   - circle  = control / status port, never connectable to an RF wire.
 *
 * Palette drags out drafts; several drafts may coexist and saving is an
 * explicit action. Positions are layout-only data in SQLite.
 */
import {$, escapeHtml as esc, showToast, showConfirm} from '../ui.mjs';
import {
    getDevicesSnapshot,
    saveDevice,
    deleteDevice,
    saveDeviceLayouts,
    saveRfLink,
    deleteRfLink,
    saveControlLink,
    deleteControlLink,
    discoverCameras,
    previewDrafts,
    saveDraftBatch,
    sendDeviceCommand
} from '../../shared/data/devices.mjs?v=2.4.1';
import {getSeatIdentities} from '../../shared/data/station.mjs';
/*
 * 字段分组语义与取值域的唯一真值源（docs/device-field-matrix.md §2 §3 §7.1）。
 * 本文件不再维护第二份清单：接入方式取值域、接入模式适用类型、分组是否产出、
 * 协议×连接项描述符全部从这里取（修缺陷 U1 / U2 / U4 / U6）。
 */
import {
    CUSTOM_PROTOCOLS,
    BAND_TYPES,
    OFFSET_TYPES,
    TRAVEL_TYPES,
    methodOptions,
    resolveMethod,
    deriveAccessMode,
    groupVisible,
    protocolKind,
    customConnectionFields
} from '../../shared/device-field-matrix.mjs?v=2.4.11';
/* config 区的格子一律由服务端字段表渲染（§1.4 / D1），页面不再手写控件，也不再自持取值域。 */
import {renderConfigFields} from '../../shared/field-table-render.mjs?v=2.4.12';

const POLL_MS = 2000;
// 弱网优化：轮询读超时收紧（默认 15s 会让 busy 卡死太久、连接被占满），失败后指数退避，
// 但设备配置变更仍由 WS 的 devices 事件即时推送（refresh(true) 绕过退避），实时性不受影响。
const POLL_TIMEOUT_MS = 8000;
const POLL_MAX_BACKOFF_MS = 8000;
const NODE_W = 210;
const NODE_H = 84;
const CANVAS_MIN_W = 1600;
const CANVAS_MIN_H = 1000;
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 2.5;
// 面板提供这十二种可拖出的设备；前五种是射频链路组成部分，其余是机械、射频路由、控制支撑与画面采集。
// 无 divider：合路器（§8）没有消费者也无接入语义，新建路径已封死；
// 库里已有的 divider 行仍由 TYPE_BADGE / i18n dev.type.divider 只读渲染。
const PALETTE_TYPES = ['radio', 'swr', 'bpf', 'amp', 'antenna', 'tower', 'rotator', 'switch', 'matrix', 'combiner', 'serial', 'camera'];
const TYPE_BADGE = {
    radio: 'RIG', swr: 'SW', bpf: 'BP', amp: 'PA', antenna: 'AN', tower: 'TW', rotator: 'RT',
    switch: 'CX', matrix: 'MX', divider: 'DV', combiner: 'CB', serial: 'SS', camera: 'CAM', other: 'OT'
};
// 唯一波段来源与 lib/radio/bands.js 保持一致；一律勾选，不允许手输。
const BAND_OPTIONS = ['160m', '80m', '60m', '40m', '30m', '20m', '17m', '15m', '12m', '10m', '6m', '2m', '70cm'];
// 哪些类型有波段 / 安装偏移 / 行程超时 = 共享矩阵的 BAND_TYPES / OFFSET_TYPES / TRAVEL_TYPES
// （唯一真值源，与后端 model.js 同表，由门禁 T14 对账；本文件不再自持副本）。
const RELAY_TYPES = ['switch', 'matrix', 'tower'];
const STATUS_KEYS = {
    online: 'dev.status.online',
    offline: 'dev.status.offline',
    unknown: 'dev.status.unknown',
    'no-source': 'dev.status.noSource',
    unbound: 'dev.status.unbound',
    awaiting: 'dev.status.awaiting',
    unverified: 'dev.status.unverified',
    manual: 'dev.status.manual'
};
/* 接入方式的取值域一律来自 device-field-matrix.mjs 与后端快照（U2/U6）。
 * 电台的四个取值就是报文来源，与 dev.logger.* 复用同一份文案，不再出第二个控件。 */
const ACCESS_METHOD_LABELS = {
    none: 'dev.access.none',
    vendor: 'dev.access.vendor',
    custom: 'dev.access.custom',
    n1mm: 'dev.logger.n1mm',
    hrd: 'dev.logger.hrd',
    dxlog: 'dev.logger.dxlog',
    tr4w: 'dev.logger.tr4w'
};

/**
 * 读取表单里所有具名控件的当前值（§8.3）。
 * 同名控件（波段复选框、自定义字段行）按文档顺序保存，重绘后按同序回填。
 */
export function readFormValues(form) {
    const values = new Map();
    if (!form) return values;
    for (const element of form.querySelectorAll('input, select, textarea')) {
        const name = element.name;
        if (!name) continue;
        const list = values.get(name) || [];
        if (element.type === 'checkbox' || element.type === 'radio') {
            list.push({checked: Boolean(element.checked)});
        } else if (element.tagName === 'SELECT' && element.multiple) {
            list.push({selected: Array.from(element.selectedOptions || [], option => option.value)});
        } else {
            list.push({value: element.value});
        }
        values.set(name, list);
    }
    return values;
}

/** 合并两批表单快照：后一批覆盖同名控件，前一批独有的字段保留。 */
export function mergeFormValues(target, source) {
    const merged = target || new Map();
    for (const [name, list] of source || []) merged.set(name, list);
    return merged;
}

/**
 * 把 pendingForm 回填到重绘后的表单：只写仍然存在的控件，返回实际回填数量。
 * 不触发 input/change，避免回填本身把表单再次标脏或触发二次重绘。
 */
export function writeFormValues(form, values) {
    if (!form || !values) return 0;
    const grouped = new Map();
    for (const element of form.querySelectorAll('input, select, textarea')) {
        const name = element.name;
        if (!name) continue;
        const list = grouped.get(name) || [];
        list.push(element);
        grouped.set(name, list);
    }
    let applied = 0;
    for (const [name, saved] of values) {
        const controls = grouped.get(name) || [];
        controls.forEach((element, index) => {
            const entry = saved[index];
            if (!entry) return;
            if (entry.checked !== undefined) {
                element.checked = entry.checked;
            } else if (entry.selected) {
                const selected = new Set(entry.selected);
                for (const option of Array.from(element.options || [])) {
                    option.selected = selected.has(option.value);
                }
            } else if (element.tagName === 'SELECT') {
                const exists = Array.from(element.options || []).some(option => option.value === entry.value);
                if (exists) element.value = entry.value;
            } else {
                element.value = entry.value;
            }
            applied += 1;
        });
    }
    return applied;
}

/**
 * 采集旋转器配置区当前值，供切换型号/协议/接入方式后重绘使用。
 * `link_access`（网络 / 本地 COM）、波特率等控件都是 `<select>`：只采 input 会让
 * 「本地 COM」在重绘后弹回「网络（串口服务器）」。
 */
export function readRotatorConfigValues(box) {
    const values = {};
    if (!box) return values;
    for (const field of box.querySelectorAll('input[name^="cfg_"], select[name^="cfg_"], textarea[name^="cfg_"]')) {
        if (field.type === 'password') continue;
        const key = field.name.slice(4);
        // 品牌/型号/协议在控件名里带 rotator_ 前缀，回填对象仍用矩阵的通用键。
        const mapped = key === 'rotator_brand' ? 'brand'
            : key === 'rotator_model' ? 'model'
                : key === 'rotator_protocol' ? 'protocol' : key;
        values[mapped] = field.value;
    }
    return values;
}

/**
 * 旋转器字段的必填随物理链路切换：
 * 本地 COM 不需要地址/端口（它们是网络链路参数），改为要求串口路径；
 * 网络（串口服务器）仍要求地址/端口，串口路径不参与校验。
 */
export function rotatorFieldRows(rows, linkAccess) {
    const local = String(linkAccess || '') === 'local';
    return (rows || []).map(row => {
        if (row.key === 'host' || row.key === 'port') {
            return Object.assign({}, row, {required: local ? false : row.required});
        }
        if (row.key === 'serial_port') {
            return Object.assign({}, row, {
                required: local,
                placeholder: 'dev.config.serialPortPlaceholder'
            });
        }
        return row;
    });
}

/** 草稿编辑写回：切换选中/新建草稿前调用，避免只保存当前选中草稿的改动。 */
export function applyDraftFormValues(draft, values) {
    if (!draft || !draft.device || !values || typeof values !== 'object') return draft;
    Object.assign(draft.device, values);
    return draft;
}

/**
 * 自定义区「当前协议」的草稿态覆盖（修问题 5.4 的弹回）：
 * 存的是用户在下拉里选的**协议名**，只作用于当前选中设备/草稿，切换选中对象即清空。
 * 渲染函数不再回写任何模块级状态（现函数内原先的 currentCustomKind 赋值已删除）。
 */
let customDraftKindOverride = '';
/* 自定义设备切到本地 COM 后 host/port 不再渲染，但它们的值要留到切回网络/保存时使用。 */
let customHiddenConn = {};
/* pending 归属的选中对象，换设备/换草稿时清空，避免地址串台。 */
let customHiddenOwner = '';
/**
 * 接入方式 / 接入模式的草稿覆盖（事故 0a）：{method, mode}，只作用于当前选中对象。
 * 分组门控靠「不产出 DOM」实现，所以改这两个下拉必须重画表单；重画的取值来自 DOM
 * 而不是快照，否则下拉会被快照里的旧值弹回去。切换选中对象时清空。
 */
let accessDraftOverride = null;
/** 上面两项草稿覆盖归属的选中对象 key；选中对象一变，覆盖自动失效（问题 5.4 的「立即清空」）。 */
let draftOverrideOwner = '';
const SWITCH_STATE_KEYS = {
    verified: 'dev.switch.stateVerified',
    acked: 'dev.switch.stateAcked',
    pending: 'dev.switch.statePending',
    unverified: 'dev.switch.stateUnverified',
    waiting: 'dev.switch.stateWaiting',
    'no-source': 'dev.switch.stateNoSource',
    unknown: 'dev.switch.stateUnknown'
};
const SWITCH_SOURCE_KEYS = {
    device: 'dev.switch.sourceDevice',
    topology: 'dev.switch.sourceTopology',
    manual: 'dev.switch.sourceManual',
    none: 'dev.switch.sourceNone'
};
const TOWER_KEYS = {
    erected: 'dev.tower.erected',
    retracted: 'dev.tower.retracted',
    moving: 'dev.tower.moving',
    fault: 'dev.tower.fault',
    offline: 'dev.tower.offline',
    unknown: 'dev.tower.unknown',
    manual: 'dev.tower.manual'
};
const COLOR_KEYS = {red: 'dev.color.red', yellow: 'dev.color.yellow', green: 'dev.color.green'};
const ORIGIN_KEYS = {internal: 'dev.tx.origin.internal', external: 'dev.tx.origin.external'};
const MOTION_KEYS = {
    moving: 'dev.motion.moving',
    settled: 'dev.motion.settled',
    unknown: 'dev.motion.unknown'
};
const ERROR_KEYS = {
    'has-children': 'dev.error.has-children',
    cycle: 'dev.error.cycle',
    'antenna-band-required': 'dev.error.antenna-band-required',
    'invalid-offset': 'dev.error.invalid-offset',
    'unknown-device': 'dev.error.unknown-device',
    'unknown-port': 'dev.error.unknown-port',
    'unknown-link': 'dev.error.unknown-link',
    'invalid-link': 'dev.error.invalid-link',
    'unknown-parent': 'dev.error.unknown-parent',
    'combiner-band-required': 'dev.error.combiner-band-required',
    'bpf-band-required': 'dev.error.bpf-band-required',
    'invalid-config-ports': 'dev.error.invalid-config-ports',
    'invalid-config-port-key': 'dev.error.invalid-config-port-key',
    'invalid-config-port-dir': 'dev.error.invalid-config-port-dir',
    'invalid-config-port-band': 'dev.error.invalid-config-port-band',
    'invalid-config-out_count': 'dev.error.invalid-config-out_count',
    'invalid-config-in_count': 'dev.error.invalid-config-in_count',
    'invalid-config-baud': 'dev.error.invalid-config-baud',
    'invalid-config-databits': 'dev.error.invalid-config-databits',
    'invalid-config-stopbits': 'dev.error.invalid-config-stopbits',
    'invalid-config-parity': 'dev.error.invalid-config-parity',
    'unknown-control-port': 'dev.error.unknown-control-port',
    'invalid-control-port': 'dev.error.invalid-control-port',
    'serial-server-required': 'dev.error.serial-server-required',
    'control-port-busy': 'dev.error.control-port-busy',
    'rf-port-busy': 'dev.error.rf-port-busy',
    'too-many-links': 'dev.error.too-many-links',
    'invalid-band': 'dev.error.invalid-band',
    'device-locked': 'dev.error.device-locked',
    'device-manual': 'dev.error.device-manual',
    'ports-in-use': 'dev.error.ports-in-use',
    'invalid-access-mode': 'dev.error.invalid-access-mode',
    'invalid-access-method': 'dev.error.invalid-access-method',
    'invalid-access-json': 'dev.error.invalid-access-json',
    'invalid-access-protocol': 'dev.error.invalid-access-protocol',
    'invalid-access-field': 'dev.error.invalid-access-field',
    'invalid-access-command': 'dev.error.invalid-access-command',
    'access-field-unbound': 'dev.error.access-field-unbound',
    'access-route-type-reserved': 'dev.error.access-route-type-reserved',
    'access-topic-prefix-reserved': 'dev.error.access-topic-prefix-reserved',
    'access-url-self-reference': 'dev.error.access-url-self-reference',
    'access-serial-unavailable': 'dev.error.access-serial-unavailable',
    'access-serial-port-required': 'dev.error.access-serial-port-required',
    'access-serial-port-in-use': 'dev.error.access-serial-port-in-use',
    'access-port-in-immutable': 'dev.error.access-port-in-immutable',
    'access-port-count-too-large': 'dev.error.access-port-count-too-large',
    'access-too-large': 'dev.error.access-too-large',
    'device-busy': 'dev.error.device-busy',
    'device-transmitting': 'dev.error.device-transmitting',
    'device-countdown': 'dev.error.device-countdown',
    'invalid-state': 'dev.error.invalid-state',
    'rotator-moving': 'dev.error.rotator-moving',
    'rotator-settling': 'dev.error.rotator-settling',
    'rate-limited': 'dev.error.rate-limited',
    'invalid-azimuth': 'dev.error.invalid-azimuth',
    'transport-error': 'dev.error.transport-error',
    'transport-timeout': 'dev.error.transport-timeout',
    'transport-connect': 'dev.error.transport-connect',
    'transport-protocol': 'dev.error.transport-protocol',
    'transport-not-configured': 'dev.error.transport-not-configured',
    'ack-timeout': 'dev.error.ack-timeout',
    'ack-id-missing': 'dev.error.ack-id-missing',
    'tx-active': 'dev.error.tx-active',
    'invalid-config': 'dev.error.invalid-config',
    'invalid-amp-brand': 'dev.error.invalid-amp-brand',
    'invalid-amp-model': 'dev.error.invalid-amp-model',
    'invalid-config-channels': 'dev.error.invalid-config-channels',
    'invalid-switch-brand': 'dev.error.invalid-switch-brand',
    'invalid-switch-model': 'dev.error.invalid-switch-model',
    'unsupported-switch-model': 'dev.error.unsupported-switch-model',
    'unsupported-control': 'dev.error.unsupported-control',
    'protocol-undetermined': 'dev.error.protocol-undetermined',
    'invalid-config-radio': 'dev.error.invalid-config-radio',
    'invalid-config-antenna-bands': 'dev.error.invalid-config-antenna-bands',
    'invalid-config-key-map': 'dev.error.invalid-config-key-map',
    'invalid-config-status-port': 'dev.error.invalid-config-status-port',
    'invalid-device-type': 'dev.error.invalid-device-type',
    'invalid-port': 'dev.error.invalid-port',
    'invalid-outlet': 'dev.error.invalid-outlet',
    'unknown-channel': 'dev.error.unknown-channel',
    'invalid-direction': 'dev.error.invalid-direction',
    'unknown-command': 'dev.error.unknown-command',
    'direction-switch-too-fast': 'dev.error.direction-switch-too-fast',
    'invalid-layout': 'dev.error.invalid-layout',
    'invalid-layouts': 'dev.error.invalid-layouts',
    'too-many-layouts': 'dev.error.too-many-layouts',
    'seat-required': 'dev.error.seat-required',
    // 席位/天线约束与命令侧错误码：服务端 409 会带这些 code，缺一项就退回「操作失败」。
    'seat-full': 'dev.error.seat-full',
    'seat-offline': 'dev.error.seat-offline',
    'antenna-occupied': 'dev.error.antenna-occupied',
    'band-mismatch': 'dev.error.band-mismatch',
    'antenna-unreachable': 'dev.error.antenna-unreachable',
    'no-spare-antenna': 'dev.error.no-spare-antenna',
    'radio-unbound': 'dev.error.radio-unbound',
    'rf-graph-missing': 'dev.error.rf-graph-missing',
    'spare-route-failed': 'dev.error.spare-route-failed',
    'access-not-custom': 'dev.error.access-not-custom',
    'invalid-action': 'dev.error.invalid-action',
    'invalid-arg': 'dev.error.invalid-arg',
    'invalid-command-param': 'dev.error.invalid-command-param',
    'mixed-ports': 'dev.error.mixed-ports'
};

/**
 * 业务错误码：传输层把服务端返回的 {error} 放在 HttpError.body 里，
 * error.message 只是 HTTP 状态描述。两者都认，body 优先，
 * 这样 409 之类的失败会落到具体文案而不是通用「操作失败」。
 */
export function deviceErrorCode(error) {
    const body = error && error.body;
    const fromBody = body && typeof body.error === 'string' ? body.error : '';
    if (fromBody) return fromBody;
    // 兼容旧抛法：错误码直接塞在 message 里。
    const legacy = error && error.message ? String(error.message) : '';
    return ERROR_KEYS[legacy] ? legacy : '';
}

export function createDevicesPage(ctx) {
    let active = false;
    let busy = false;
    let snapshot = null;
    let drafts = [];
    let selectedKeys = new Set();
    /* 刚保存的设备 id：旧快照可能还没带上它，轮询清理不得因此清掉选中态（否则属性面板会闪关）。 */
    let keepSelectionId = '';
    /* 刚保存的新名称：旧快照回来时标题不能退回旧名，等快照名称追上后再解除。 */
    let titleOverride = null;
    // 选中的连线：{kind: 'rf'|'ctl'|'parent', id}。画布上同时只选中一条线。
    let selectedWire = null;
    let commandSeat = null;
    let draftSeq = 0;
    let formDirty = false;
    let formSignature = null;
    /* §8.3：接入方式切换前的未保存表单值。合并保存（不是覆盖），
     * 这样 vendor → none → vendor 时，中间态不存在的地址/品牌等字段也不会丢。 */
    let pendingForm = null;
    let pendingFormOwner = '';
    let ctrlSignature = null;
    let canvasSignature = null;
    let wiresSignature = null;
    let timer = null;
    // 弱网降级状态：连续失败计数、是否处于降级（仅影响提示，不清空画布）、下次允许轮询的时间戳。
    let pollFailures = 0;
    let stale = false;
    let nextPollAt = 0;
    let pendingForce = false;
    let towerTimer = null;
    let towerHoldDevice = null;
    let towerDirection = null;
    let dragging = null;
    let marquee = null;
    let wiring = null;
    let rfWiring = null;
    let ctlWiring = null;
    let localLayout = null;
    // 画布缩放：transform-origin 在左上角，所有指针坐标统一除以 zoom 回到画布坐标系。
    let zoom = 1;
    let panning = null;
    let spaceHeld = false;
    // 草稿阶段的端口与连线：只活在页面内存里，保存全部时随设备一起落库。
    let draftPorts = {rf: {}, ctl: {}};
    let draftRfLinks = [];
    let draftCtlLinks = [];
    let draftAddresses = {};
    let draftPreviewSeq = 0;
    // 电台属性下拉的 N1MM 候选：由服务端从已收报文汇聚，失败时保留旧值展示。
    let n1mmCandidate = {status: 'idle', data: null, loadedAt: 0, seq: 0};
    // ONVIF 发现结果：只在当前表单里存在，选中后回填输入框，点保存才会落库。
    let camFound = [];

    function t(key, params) {
        const value = ctx.t(key, params);
        return value === undefined || value === null ? key : value;
    }

    function typeLabel(type) {
        const key = 'dev.type.' + String(type || '').replace(/[^a-z]/g, '');
        const label = ctx.t(key);
        return label === key ? String(type || '') : label;
    }

    /** 电台的身份字段与其它类型走不同落库路径（access_json.identity），渲染入口要分开。 */
    function isRadioType(type) {
        return String(type || '').trim().toLowerCase() === 'radio';
    }

    function errorText(code, params) {
        const key = ERROR_KEYS[code];
        return key ? t(key, params) : t('dev.error.generic');
    }

    /** 状态文案：通信中断时把原因一并说出来，不再只给一个「未知」。 */
    function statusText(status) {
        const value = status || {};
        const label = t(STATUS_KEYS[value.state] || STATUS_KEYS.unknown);
        return value.error ? t('dev.status.withError', {status: label, reason: statusReason(value.error)}) : label;
    }

    /** 去掉句末标点，避免「通信中断（操作失败。）」这种括号内再带句号的文案。 */
    function trimReason(text) {
        return String(text === undefined || text === null ? '' : text).replace(/[。．｡.]+$/u, '').trim();
    }

    /**
     * 连接失败原因：先查已知错误码，再按原始错误文本归类为
     * 地址/端口、串口或设备无响应，彻底避免只给一个「操作失败」。
     */
    function statusReason(code) {
        const raw = String(code === undefined || code === null ? '' : code);
        // 常见链路错误先归到三类可操作原因，避免只显示「设备通信失败」。
        const known = {
            'transport-not-configured': 'dev.status.errAddress',
            'transport-connect': 'dev.status.errAddress',
            'transport-url': 'dev.status.errAddress',
            'transport-timeout': 'dev.status.errTimeout',
            'transport-port-open': 'dev.status.errSerial',
            'transport-port-busy': 'dev.status.errSerial',
            'transport-unavailable': 'dev.status.errSerial'
        }[raw];
        if (known) return t(known);
        const key = ERROR_KEYS[raw];
        if (key) return trimReason(t(key));
        const text = raw.toLowerCase();
        if (/timeout|timedout|ack-timeout/.test(text)) return t('dev.status.errTimeout');
        if (/serial|tty|com\d|no such file|eacces|permission|ebusy|串口/.test(text)) return t('dev.status.errSerial');
        if (/not-configured|econnrefused|ehostunreach|enotfound|network|socket|connect|transport-error/.test(text)) {
            return t('dev.status.errAddress');
        }
        return t('dev.status.errGeneric');
    }

    /** 数值读数格式化：缺失时给 —，避免卡片出现 NaN。 */
    function metric(value, digits = 1) {
        return Number.isFinite(value) ? Number(value).toFixed(digits) : '—';
    }

    // ---- 功放品牌/型号描述表（服务端 amp-models.js 是唯一数据源） ----
    function ampCatalog() {
        return (snapshot && snapshot.amp_models) || {brands: [], generic: null};
    }

    function ampBrands() {
        return ampCatalog().brands || [];
    }

    /** 解析设备配置对应的型号定义；未选或「其他」时用通用定义。 */
    function ampDefinitionFor(config) {
        const source = config || {};
        const brandId = String(source.brand || '');
        const modelId = String(source.model || '');
        const catalog = ampCatalog();
        // 明确选「其他品牌」时按手工填写处理，不再拿型号去猜协议。
        if (modelId && modelId !== 'other' && brandId !== 'other') {
            const brands = ampBrands().filter(item => !brandId || item.id === brandId);
            for (const brand of brands) {
                const found = (brand.models || []).find(item => item.id === modelId);
                if (found) return found;
            }
        }
        return catalog.generic || null;
    }

    function rotatorCatalog() {
        return (snapshot && snapshot.rotator_models) || {brands: [], generic: null};
    }

    function rotatorBrands() {
        return rotatorCatalog().brands || [];
    }

    /** 解析旋转器型号；未选或「其他」时用通用定义（rotctld / GS-232 二选一）。 */
    function rotatorDefinitionFor(config) {
        const source = config || {};
        const brandId = String(source.brand || '');
        const modelId = String(source.model || '');
        if (modelId && modelId !== 'other' && brandId !== 'other') {
            const brands = rotatorBrands().filter(item => !brandId || item.id === brandId);
            for (const brand of brands) {
                const found = (brand.models || []).find(item => item.id === modelId);
                if (found) return found;
            }
        }
        return rotatorCatalog().generic || null;
    }

    function rotatorProtocols(definition) {
        if (!definition) return ['rotctld'];
        return definition.protocols || [definition.protocol || 'rotctld'];
    }

    function rotatorConfigFields(config) {
        const merged = Object.assign({}, config || {});
        const brandId = String(merged.brand || '');
        const modelId = String(merged.model || '');
        const brandOptions = [`<option value="">${esc(t('dev.config.brandNone'))}</option>`]
            .concat(rotatorBrands().map(brand =>
                `<option value="${esc(brand.id)}"${brandId === brand.id ? ' selected' : ''}>${esc(brand.name)}</option>`))
            .concat([`<option value="other"${brandId === 'other' ? ' selected' : ''}>${esc(t('dev.config.brandOther'))}</option>`]);
        const brand = rotatorBrands().find(item => item.id === brandId);
        const models = brand ? (brand.models || []) : [];
        const modelValue = modelId === 'other' || models.some(item => item.id === modelId) ? modelId : '';
        const modelOptions = [`<option value="">${esc(t('dev.config.modelNone'))}</option>`]
            .concat(models.map(model =>
                `<option value="${esc(model.id)}"${modelValue === model.id ? ' selected' : ''}>${esc(model.name)}</option>`))
            .concat([`<option value="other"${modelValue === 'other' ? ' selected' : ''}>${esc(t('dev.config.modelOther'))}</option>`]);
        const chosen = Boolean(brandId && modelValue);
        const definition = chosen ? rotatorDefinitionFor(Object.assign({}, merged, {model: modelValue})) : null;
        const protocols = rotatorProtocols(definition);
        const current = protocols.includes(String(merged.protocol || '')) ? String(merged.protocol) : protocols[0];
        const protocolOptions = protocols.map(item =>
            `<option value="${esc(item)}"${item === current ? ' selected' : ''}>${esc(item.toUpperCase())}</option>`).join('');
        const fields = (definition && definition.fields) || [];
        const scope = vendorRowScope(fields, merged);
        // 本地 COM：型号表声明的 host/port 必填要一并撤掉，改为要求串口路径。
        if (String(merged.link_access || '') === 'local') {
            scope.requiredKeys.delete('host');
            scope.requiredKeys.delete('port');
            scope.requiredKeys.add('serial_port');
        } else {
            scope.requiredKeys.delete('serial_port');
        }
        /* 品牌/型号/协议三个选择器与 hint 段落是组合件（协议在只有一个候选时降级为只读提示），
         * 不是「某个 config 键的一格」，留在渲染模块之外；其余格按表序产出。
         * 未选全品牌与型号时只出这两个目录选择器，避免先展示通用 rotctld 端口。 */
        return renderRows('rotator', rotatorFieldRows(fieldRows('rotator'), merged.link_access), Object.assign(scope, {
            values: merged,
            prefix: `<label data-group="vendor">${t('dev.config.brand')}<select name="cfg_rotator_brand">${brandOptions.join('')}</select></label>
            <label data-group="vendor">${t('dev.config.rotatorModel')}<select name="cfg_rotator_model">${modelOptions.join('')}</select></label>` +
                (chosen
                    ? (protocols.length > 1
                        ? `<label data-group="vendor" data-conn="1">${t('dev.config.protocol')}<select name="cfg_rotator_protocol">${protocolOptions}</select></label>`
                        : `<p class="dev-note" data-group="vendor" data-conn="1">${t('dev.config.resolvedProtocol', {protocol: current.toUpperCase()})}</p>`)
                    : `<p class="dev-note" data-group="vendor">${esc(t('dev.vendor.modelHint'))}</p>`) +
                (String(merged.link_access || '') === 'local'
                    ? `<p class="dev-note" data-group="vendor">${esc(t('dev.config.localNoAddress'))}</p>` : '') +
                (definition && definition.hint ? `<p class="dev-note" data-group="vendor">${esc(t(definition.hint))}</p>` : '') +
                (chosen ? `<p class="dev-note" data-group="vendor">${esc(t('dev.vendor.diagnose'))}</p>` : '')
        }));
    }

    /**
     * 只重绘旋转器配置字段：切型号保留已填写的地址与本地 COM，协议回到该型号默认值。
     */
    function refreshRotatorConfigFields() {
        const box = document.getElementById('devConfigFields');
        if (!box) return;
        // 下拉（品牌/型号/协议/物理链路/波特率）必须一起采集，否则本地 COM 会回到网络。
        const values = readRotatorConfigValues(box);
        if (!Object.prototype.hasOwnProperty.call(values, 'protocol')) delete values.protocol;
        box.outerHTML = rotatorConfigFields(values);
        applyRotatorLocalState(document.getElementById('devFormEl'));
        formDirty = true;
    }

    // ---- 切换器/矩阵品牌型号（服务端 switch-models.js 是唯一数据源） ----
    function switchCatalog() {
        return (snapshot && snapshot.switch_models) || {brands: [], generic: {}};
    }

    /** 只列出真正有该类型型号的品牌，避免 switch 品牌下出现纯矩阵型号。 */
    function switchBrands(type) {
        return (switchCatalog().brands || []).filter(brand =>
            (brand.models || []).some(item => item.type === type));
    }

    function switchDefinitionFor(type, config) {
        const source = config || {};
        const brandId = String(source.brand || '');
        const modelId = String(source.model || '');
        if (modelId && modelId !== 'other' && brandId !== 'other') {
            const brand = switchBrands(type).find(item => item.id === brandId);
            const found = brand && (brand.models || []).find(item => item.id === modelId);
            if (found) return found;
        }
        const generic = switchCatalog().generic || {};
        return generic[type] || null;
    }

    /** 切换器/矩阵配置：型号决定字段；通用继电器板保留 relay/channels。 */
    function switchConfigFields(value, method) {
        const type = value.type;
        const config = value.config || {};
        const brandId = String(config.brand || '');
        const modelId = String(config.model || '');
        const brands = switchBrands(type);
        const brandOptions = [`<option value="">${esc(t('dev.config.brandNone'))}</option>`]
            .concat(brands.map(brand =>
                `<option value="${esc(brand.id)}"${brandId === brand.id ? ' selected' : ''}>${esc(brand.name)}</option>`))
            .concat([`<option value="other"${brandId === 'other' ? ' selected' : ''}>${esc(t('dev.config.brandOther'))}</option>`]);
        const brand = brands.find(item => item.id === brandId);
        const models = brand ? (brand.models || []).filter(item => item.type === type) : [];
        const modelValue = modelId === 'other' || models.some(item => item.id === modelId) ? modelId : '';
        const modelOptions = [`<option value="">${esc(t('dev.config.modelNone'))}</option>`]
            .concat(models.map(item =>
                `<option value="${esc(item.id)}"${modelValue === item.id ? ' selected' : ''}>${esc(item.name)}</option>`))
            .concat([`<option value="other"${modelValue === 'other' ? ' selected' : ''}>${esc(t('dev.config.modelOther'))}</option>`]);
        /* 自定义分支的端口数由用户填写（§4C），与库里残留的品牌/型号无关；
         * 原厂分支必须先选全品牌和型号，才按型号能力显示设置。 */
        const custom = method === 'custom';
        const chosen = Boolean(brandId && modelValue);
        const definition = (custom || chosen)
            ? switchDefinitionFor(type, {brand: brandId, model: modelValue})
            : null;
        const generic = custom || (chosen && (!definition || definition.id === 'relay-board'));
        const fields = (!custom && chosen && !generic && definition) ? (definition.fields || []) : [];
        const plan = value.port_plan && value.port_plan.source === 'model' ? value.port_plan : null;
        // 有型号时路数由型号定义给出，面板只读展示；未选型号或选「其他」才允许手填。
        const planned = !custom && chosen && definition && definition.ports ? definition.ports : null;
        /* 固定路数提示 / 端口重算告警不是控件，是只读段落，留在渲染模块之外。 */
        const notes = (!custom && chosen && !generic
            ? `<p class="dev-note" data-group="vendor">${t('dev.switch.fixedPorts', {
                in: planned ? planned.in : (config.in_count === undefined ? '—' : config.in_count),
                out: planned ? planned.out : (config.out_count === undefined ? '—' : config.out_count)
            })}</p>`
            : '') +
            (!custom && chosen && !generic && plan && plan.mismatch
                ? `<p class="dev-note dev-warn">${esc(t('dev.switch.portsRecalculated', {
                        manual_in: plan.manual_in === null ? '—' : plan.manual_in,
                        manual_out: plan.manual_out === null ? '—' : plan.manual_out,
                        in: plan.in,
                        out: plan.out
                    }))}</p>`
                : '');
        const scope = vendorRowScope(fields, config);
        /* 「哪些格该出现」字段表答不了：路数与通道映射取决于是否按型号固定端口，
         * 键名映射只有 station-genius 才有。页面把这个条件翻译成 activeKeys 交给渲染模块，
         * 但仍然不自己写任何一格 HTML。 */
        if (generic && (custom || chosen)) {
            scope.activeKeys.add('out_count');
            if (type === 'matrix') scope.activeKeys.add('in_count');
            scope.activeKeys.add('channels');
        } else if (!custom && chosen) {
            scope.activeKeys.add('antenna_bands');
            if (definition && definition.id === 'station-genius') scope.activeKeys.add('key_map');
        }
        return renderRows(type, fieldRows(type), Object.assign(scope, {
            values: config,
            containerId: 'devSwitchConfigFields',
            literals: {antenna_bands: '{"1":["20m","15m"]}', key_map: '["7","8","9","/","*","-","0"]'},
            prefix: `<label data-group="vendor">${t('dev.config.brand')}<select name="cfg_switch_brand">${brandOptions.join('')}</select></label>
            <label data-group="vendor">${t('dev.config.switchModel')}<select name="cfg_switch_model">${modelOptions.join('')}</select></label>` +
                (!custom && !chosen ? `<p class="dev-note" data-group="vendor">${esc(t('dev.vendor.modelHint'))}</p>` : '') +
                (!custom && chosen && definition && definition.protocol
                    ? `<p class="dev-note" data-group="vendor" data-conn="1">${t('dev.config.resolvedProtocol', {protocol: definition.protocol.toUpperCase()})}</p>`
                    : '') +
                (!custom && chosen && definition && definition.hint
                    ? `<p class="dev-note" data-group="vendor">${esc(t(definition.hint))}</p>`
                    : '') +
                (!custom && chosen ? `<p class="dev-note" data-group="vendor">${esc(t('dev.vendor.diagnose'))}</p>` : ''),
            suffix: notes
        }));
    }

    /** 切换型号时保留已填写的地址，按新型号重绘字段。 */
    function refreshSwitchConfigFields() {
        const box = document.getElementById('devSwitchConfigFields');
        if (!box) return;
        const values = {};
        for (const input of box.querySelectorAll('input[name^="cfg_"]')) {
            if (input.type === 'password') continue;
            values[input.name.slice(4)] = input.value;
        }
        for (const area of box.querySelectorAll('textarea[name^="cfg_"]')) {
            const value = area.value.trim();
            if (!value) continue;
            try { values[area.name.slice(4)] = JSON.parse(value); } catch (error) { values[area.name.slice(4)] = value; }
        }
        const brandSelect = box.querySelector('select[name="cfg_switch_brand"]');
        const modelSelect = box.querySelector('select[name="cfg_switch_model"]');
        values.brand = brandSelect ? brandSelect.value : '';
        values.model = modelSelect ? modelSelect.value : '';
        const selected = selectedValue();
        const form = document.getElementById('devFormEl');
        const methodSelect = form ? form.querySelector('select[name="access_method"]') : null;
        const method = methodSelect ? String(methodSelect.value || '') : accessMethodOf(selected);
        box.outerHTML = switchConfigFields(Object.assign({}, selected || {}, {config: values}), method);
        formDirty = true;
    }

    function ampStatusItems(config, cardOnly) {
        const definition = ampDefinitionFor(config);
        const items = (definition && definition.status) || [];
        return cardOnly ? items.filter(item => item.card) : items;
    }

    /** 一项状态按描述表里的 kind 读出可展示文本；没有读数时留空。 */
    function ampItemText(item, amp) {
        if (!item || !amp) return '';
        const value = amp[item.key];
        if (item.kind === 'freq') {
            return Number.isFinite(value) ? (value / 1e6).toFixed(3) + ' MHz' : '';
        }
        if (item.kind === 'band') return amp.band || '';
        if (item.kind === 'state') {
            if (value === 1) return t(item.on);
            if (value === 0) return t(item.off);
            return '';
        }
        if (item.kind === 'flag') return value === item.when ? t(item.label) : '';
        if (item.kind === 'enum') {
            const key = item.values && item.values[value];
            return key ? t(key) : '';
        }
        if (item.kind === 'metric') {
            const digits = Number.isInteger(item.digits) ? item.digits : 1;
            const text = metric(value, digits);
            return `${t(item.label)} ${text}${item.unit ? ' ' + item.unit : ''}`;
        }
        if (item.kind === 'alarm') {
            return value ? `${t(item.label)} 0x${Number(amp.alarm_word || 0).toString(16).toUpperCase()}` : '';
        }
        if (item.kind === 'fault') {
            return value ? `${t(item.label)} ${amp.fault_code || amp.alarm_word}` : '';
        }
        if (item.kind === 'text') {
            if (!value) return '';
            return item.label ? `${t(item.label)} ${value}` : String(value);
        }
        return '';
    }

    /**
     * 原厂类型的格子范围由型号表决定：`definition.fields` 给「这个型号有哪些键」、
     * 默认值、必填与标签，字段表给「控件类型与取值域」，两者都来自服务端，页面不兜任何一份。
     * §6 标签域隔离（T3）：同一个 host/port 键在 rotctld 与 mqtt 下要用不同标签，
     * 真值是已经解析出的 config.protocol，这里算好交给 ctx.labelOverrides。
     */
    function vendorRowScope(fields, config) {
        const protocol = String((config && config.protocol) || '');
        const activeKeys = new Set();
        const requiredKeys = new Set();
        const defaults = {};
        const labelOverrides = {};
        for (const field of fields || []) {
            activeKeys.add(field.key);
            if (field.required) requiredKeys.add(field.key);
            if (field.default !== undefined) defaults[field.key] = field.default;
            const keyed = (protocol === 'rotctld' && field.key === 'host') ? 'dev.config.rotctldHost'
                : (protocol === 'rotctld' && field.key === 'port') ? 'dev.config.rotctldPort'
                    : (protocol === 'mqtt' && field.key === 'host') ? 'dev.config.mqttHost'
                        : (protocol === 'mqtt' && field.key === 'port') ? 'dev.config.mqttPort'
                            : field.label;
            if (keyed) labelOverrides[field.key] = keyed;
        }
        return {activeKeys, requiredKeys, defaults, labelOverrides};
    }

    /** 型号决定字段集合；values 是当前表单里已填的内容（切换型号时原样带入）。 */
    function ampConfigFields(config, values, removed) {
        const merged = Object.assign({}, config || {}, values || {});
        const brandId = String(merged.brand || '');
        const modelId = String(merged.model || '');
        const brandOptions = [`<option value="">${esc(t('dev.config.brandNone'))}</option>`]
            .concat(ampBrands().map(brand =>
                `<option value="${esc(brand.id)}"${brandId === brand.id ? ' selected' : ''}>${esc(brand.name)}</option>`))
            .concat([`<option value="other"${brandId === 'other' ? ' selected' : ''}>${esc(t('dev.config.brandOther'))}</option>`]);
        const brand = ampBrands().find(item => item.id === brandId);
        const models = brand ? (brand.models || []) : [];
        // 品牌换了以后，旧型号不再属于当前品牌，按「未指定」处理。
        const modelValue = modelId === 'other' || models.some(item => item.id === modelId) ? modelId : '';
        const modelOptions = [`<option value="">${esc(t('dev.config.modelNone'))}</option>`]
            .concat(models.map(model =>
                `<option value="${esc(model.id)}"${modelValue === model.id ? ' selected' : ''}>${esc(model.name)}</option>`))
            .concat([`<option value="other"${modelValue === 'other' ? ' selected' : ''}>${esc(t('dev.config.modelOther'))}</option>`]);
        /* 「选定品牌和型号后才显示该型号支持的设置」：未选全时只渲染两个目录选择器，
         * 不把通用型号（MQTT 兼容路径）的参数提前当成该型号的能力。 */
        const chosen = Boolean(brandId && modelValue);
        const definition = chosen ? ampDefinitionFor(Object.assign({}, merged, {model: modelValue})) : null;
        const protocol = definition ? String(definition.protocol || 'mqtt') : '';
        const fields = definition ? (definition.fields || []) : [];
        /* 品牌/型号选择器、型号下架提示、协议只读提示、hint 段落都是组合件，
         * 由页面按原样拼在容器头部；型号表登记的键一律交给渲染模块。 */
        return renderRows('amp', fieldRows('amp'), Object.assign(vendorRowScope(fields, merged), {
            values: merged,
            prefix: `<label data-group="vendor">${t('dev.config.brand')}<select name="cfg_amp_brand">${brandOptions.join('')}</select></label>
            <label data-group="vendor">${t('dev.config.ampModel')}<select name="cfg_amp_model">${modelOptions.join('')}</select></label>` +
                (!chosen ? `<p class="dev-note" data-group="vendor">${esc(t('dev.vendor.modelHint'))}</p>` : '') +
                (chosen && removed ? `<p class="dev-note" data-group="vendor">${esc(t('dev.config.ampModelRemoved'))}</p>` : '') +
                (chosen ? `<p class="dev-note" data-group="vendor" data-conn="1">${t('dev.config.resolvedProtocol', {protocol: protocol.toUpperCase()})}</p>` : '') +
                (definition && definition.hint ? `<p class="dev-note" data-group="vendor">${esc(t(definition.hint))}</p>` : '') +
                (chosen ? `<p class="dev-note" data-group="vendor">${esc(t('dev.vendor.diagnose'))}</p>` : '')
        }));
    }

    /** 只重绘功放配置字段：切型号不重置已填写的地址与凭据。 */
    function refreshAmpConfigFields() {
        const box = document.getElementById('devConfigFields');
        if (!box) return;
        const values = {};
        for (const input of box.querySelectorAll('input[name^="cfg_"]')) {
            values[input.name.slice(4)] = input.value;
        }
        const brandSelect = box.querySelector('select[name="cfg_amp_brand"]');
        const modelSelect = box.querySelector('select[name="cfg_amp_model"]');
        values.brand = brandSelect ? brandSelect.value : '';
        values.model = modelSelect ? modelSelect.value : '';
        box.outerHTML = ampConfigFields(values, values);
        formDirty = true;
    }

    function radioLiveText(status) {        const radio = status && status.radio;
        if (!radio || !Number.isFinite(radio.freq_khz)) return '';
        return t('dev.radio.live', {
            freq: (radio.freq_khz / 1000).toFixed(3),
            mode: radio.mode || '—',
            tx: t(radio.is_transmitting ? 'dev.radio.txOn' : 'dev.radio.txOff')
        });
    }

    function clock(iso) {
        if (!iso) return '—';
        const date = new Date(iso);
        if (Number.isNaN(date.getTime())) return '—';
        return date.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit', second: '2-digit'});
    }

    function lastReportText(iso) {
        return iso ? t('dev.lastReport', {time: clock(iso)}) : t('dev.never');
    }

    function realDevices() {
        return snapshot ? snapshot.devices : [];
    }

    function deviceById(id) {
        if (!snapshot) return null;
        return snapshot.devices.find(device => device.id === id) || null;
    }

    function draftByKey(key) {
        return drafts.find(item => item.key === key) || null;
    }

    function isDraftKey(key) {
        return !!draftByKey(key);
    }

    function selectedValue() {
        if (selectedKeys.size !== 1) return null;
        const key = [...selectedKeys][0];
        const draft = draftByKey(key);
        if (draft) return Object.assign({}, draft.device, {layout: draft.layout});
        return deviceById(key);
    }

    function positionOf(device) {
        if (!device) return {x: 80, y: 80};
        if (localLayout && localLayout[device.id]) return localLayout[device.id];
        return device.layout || {x: 80, y: 80};
    }

    function rfView() {
        return snapshot && snapshot.rf ? snapshot.rf : {links: [], ports: {}, control: {}, warnings: []};
    }

    function rfPorts(deviceId) {
        const ports = rfView().ports || {};
        if (Array.isArray(ports[deviceId])) return ports[deviceId];
        return Array.isArray(draftPorts.rf[deviceId]) ? draftPorts.rf[deviceId] : [];
    }

    function controlPorts(deviceId) {
        const ports = rfView().control || {};
        if (Array.isArray(ports[deviceId])) return ports[deviceId];
        return Array.isArray(draftPorts.ctl[deviceId]) ? draftPorts.ctl[deviceId] : [];
    }

    /** 已保存设备与草稿共用一套端口/连线渲染，草稿用页面内的临时 key 当 id。 */
    function nodeById(id) {
        const device = deviceById(id);
        if (device) return device;
        const draft = draftByKey(id);
        return draft ? Object.assign({}, draft.device, {id: draft.key}) : null;
    }

    function nodePosition(id) {
        const draft = draftByKey(id);
        if (draft) return draft.layout;
        const device = deviceById(id);
        return device ? positionOf(device) : {x: 0, y: 0};
    }

    /* ---- 画布缩放与平移 ------------------------------------------------ */

    /**
     * 以某个客户端坐标为锚点缩放：先把锚点换算成画布坐标，缩放后再反推滚动位置，
     * 这样光标下的那一点在缩放前后保持不动。
     */
    function applyZoom(next, anchor) {
        const wrap = $('#devCanvasWrap');
        const canvas = $('#devCanvas');
        const stage = $('#devCanvasStage');
        if (!wrap || !canvas || !stage) return;
        const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, next));
        const rect = wrap.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const point = anchor || {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2};
        const localX = point.x - rect.left;
        const localY = point.y - rect.top;
        const contentX = (wrap.scrollLeft + localX) / zoom;
        const contentY = (wrap.scrollTop + localY) / zoom;
        zoom = clamped;
        canvas.style.transform = `scale(${zoom})`;
        stage.style.width = `${canvas.offsetWidth * zoom}px`;
        stage.style.height = `${canvas.offsetHeight * zoom}px`;
        wrap.scrollLeft = contentX * zoom - localX;
        wrap.scrollTop = contentY * zoom - localY;
        const label = $('#devZoomValue');
        if (label) label.textContent = `${Math.round(zoom * 100)}%`;
        // 命中宽度依赖缩放比例，缩放后重画连线命中层。
        if (snapshot) renderWires(canvasNodes());
    }

    function zoomBy(factor, anchor) {
        applyZoom(zoom * factor, anchor);
    }

    /** 适应全部：把所有卡片（含草稿）框进视口，最大回到 150%，避免单台设备被放得过大。 */
    function fitAll() {
        const wrap = $('#devCanvasWrap');
        if (!wrap) return;
        const nodes = canvasNodes();
        if (!nodes.length) {
            applyZoom(1);
            wrap.scrollLeft = 0;
            wrap.scrollTop = 0;
            return;
        }
        const pad = 80;
        const minX = Math.min(...nodes.map(node => node.layout.x));
        const minY = Math.min(...nodes.map(node => node.layout.y));
        const maxX = Math.max(...nodes.map(node => node.layout.x + NODE_W));
        const maxY = Math.max(...nodes.map(node => node.layout.y + NODE_H));
        const width = Math.max(1, maxX - minX) + pad * 2;
        const height = Math.max(1, maxY - minY) + pad * 2;
        const rect = wrap.getBoundingClientRect();
        const next = Math.min(1.5, rect.width / width, rect.height / height);
        applyZoom(Math.max(MIN_ZOOM, next));
        wrap.scrollLeft = (minX - pad) * zoom;
        wrap.scrollTop = (minY - pad) * zoom;
    }

    function resetZoom() {
        applyZoom(1);
    }

    function beginPan(event) {
        const wrap = $('#devCanvasWrap');
        if (!wrap) return;
        panning = {
            pointerId: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            left: wrap.scrollLeft,
            top: wrap.scrollTop
        };
        wrap.classList.add('panning');
        try { wrap.setPointerCapture(event.pointerId); } catch (error) { /* 捕获失败不影响滚动逻辑 */ }
        event.preventDefault();
    }

    function movePan(event) {
        if (!panning) return;
        const wrap = $('#devCanvasWrap');
        if (!wrap) return;
        wrap.scrollLeft = panning.left - (event.clientX - panning.x);
        wrap.scrollTop = panning.top - (event.clientY - panning.y);
    }

    function endPan() {
        if (!panning) return;
        panning = null;
        $('#devCanvasWrap')?.classList.remove('panning');
    }

    function controlLinks() {
        return Array.isArray(snapshot && snapshot.control_links) ? snapshot.control_links : [];
    }

    /** 已保存连线 + 页面内存里的草稿连线，统一给渲染层用。 */
    function rfLinksForRender() {
        return (rfView().links || []).map(link => Object.assign({}, link, {pending: false}))
            .concat(draftRfLinks.map(link => Object.assign({}, link, {pending: true})));
    }

    function controlLinksForRender() {
        return controlLinks().map(link => Object.assign({}, link, {pending: false}))
            .concat(draftCtlLinks.map(link => Object.assign({}, link, {pending: true})));
    }

    /** 控制口坐标：卡片左缘竖排；圆形只连控制口，不参与 RF。 */
    function controlPortPoint(deviceId, portKey) {
        const device = nodeById(deviceId);
        if (!device) return null;
        const ports = controlPorts(deviceId);
        const index = ports.findIndex(port => port.key === portKey);
        if (index < 0) return null;
        const pos = nodePosition(deviceId);
        return {
            x: pos.x,
            y: pos.y + ((index + 1) / (ports.length + 1)) * NODE_H
        };
    }

    /** RF 端口坐标：in 在下边、out 在上边，同向端口均分。 */
    function rfPortPoint(deviceId, portKey) {
        const device = nodeById(deviceId);
        if (!device) return null;
        const ports = rfPorts(deviceId);
        const port = ports.find(item => item.key === portKey);
        if (!port) return null;
        const same = ports.filter(item => item.dir === port.dir);
        const index = same.indexOf(port);
        const pos = nodePosition(deviceId);
        return {
            x: pos.x + ((index + 1) / (same.length + 1)) * NODE_W,
            y: port.dir === 'out' ? pos.y : pos.y + NODE_H,
            dir: port.dir
        };
    }

    function rfWirePath(from, to) {
        const bend = 46;
        const c1 = from.y + (from.dir === 'out' ? -bend : bend);
        const c2 = to.y + (to.dir === 'in' ? bend : -bend);
        return `M${from.x},${from.y} C${from.x},${c1} ${to.x},${c2} ${to.x},${to.y}`;
    }

    function rfWarningText(warning) {
        const item = warning || {};
        if (item.code === 'antenna-multi-upstream') {
            return t('dev.rf.warn.multiUpstream', {
                name: item.name || item.device_id,
                count: item.count
            });
        }
        if (item.code === 'combiner-antenna-band-uncovered') {
            return t('dev.rf.warn.combinerCoverage', {
                combiner: item.combiner_id,
                antenna: item.antenna_id,
                bands: (item.missing || []).join(', ')
            });
        }
        if (item.code === 'rf-link-orphan') return t('dev.rf.warn.orphan');
        return '';
    }

    function seatsView() {
        return snapshot ? snapshot.ownership : {seats: [], by_seat: {}, antennas: []};
    }

    /**
     * 席位计划：服务端由电台设备派生（席位号、绑定的电台、实时席位键、在线状态）。
     * 快照还没带 seat_plan 时退化成空计划，属性表单和席位面板都不能因此报错。
     */
    function seatPlan() {
        const plan = snapshot && snapshot.seat_plan;
        return plan && Array.isArray(plan.seats)
            ? plan
            : {seats: [], key_to_no: {}, radio_to_no: {}};
    }

    /**
     * 席位下拉的选项：计划里的全部席位号，外加一个空值项（未绑定 = 由服务端自动新建席位）。
     * 当前值哪怕不在计划里（刚填的新号）也要留着，否则一次重绘就把绑定改没了。
     */
    function seatOptions(current) {
        const value = String(current || '');
        const numbers = seatPlan().seats.map(seat => String(seat.no));
        if (value && !numbers.includes(value)) numbers.push(value);
        const unique = [...new Set(numbers)].sort((a, b) => Number(a) - Number(b));
        const blank = `<option value=""${value ? '' : ' selected'}>${esc(t('dev.seat.assignAuto'))}</option>`;
        return blank + unique.map(no =>
            `<option value="${esc(no)}"${no === value ? ' selected' : ''}>${esc(t('dev.seat.no', {no}))}</option>`).join('');
    }

    /** 电台当前的席位绑定：优先服务端投影的席位号，其次用户已保存的配置值。 */
    function seatBindingOf(value) {
        if (value && value.seat_no !== null && value.seat_no !== undefined && value.seat_no !== '') {
            return String(value.seat_no);
        }
        return String((value && value.config ? value.config.seat : '') || '');
    }

    function seatColors() {
        if (!snapshot || !commandSeat) return null;
        const bySeat = snapshot.ownership.by_seat || {};
        /* OP 的 by_seat 按稳定席位键 S1 建；设备页选的是实时席位键，
         * 先按 seat_plan 反查回席位号，再取同一条投影。 */
        if (bySeat[commandSeat]) return bySeat[commandSeat];
        const map = (snapshot.seat_plan && snapshot.seat_plan.key_to_no) || {};
        const no = map[commandSeat];
        return no ? bySeat['S' + no] || null : null;
    }

    function antennaColor(antennaId) {
        const view = seatColors();
        return view && view.colors[antennaId] ? view.colors[antennaId] : 'green';
    }

    function deviceStatus(id) {
        return (snapshot && snapshot.status[id]) || {state: 'unknown', last_report: null};
    }

    function nodeMeta(device) {
        const parts = [];
        if (device.type === 'radio' && device.seat) parts.push(t('dev.node.seat', {seat: device.seat}));
        else if (device.type === 'radio' && device.seat_no !== null && device.seat_no !== undefined && device.seat_no !== '') {
            parts.push(t('dev.seat.autoAssigned', {no: device.seat_no}));
        } else if (device.type === 'radio') parts.push(t('dev.radio.unbound'));
        if (device.type === 'radio' && snapshot) {
            const live = radioLiveText(snapshot.status[device.id]);
            if (live) parts.push(live);
        }
        if (device.bands && device.bands.length) parts.push(t('dev.bands', {bands: device.bands.join(' ')}));
        if (device.type === 'antenna' && snapshot) {
            const antenna = snapshot.ownership.antennas.find(item => item.id === device.id);
            if (antenna && antenna.actual_azimuth !== null && antenna.actual_azimuth !== undefined) {
                parts.push(t('dev.antenna.actual', {deg: antenna.actual_azimuth}));
            }
        }
        if (device.type === 'rotator' && snapshot) {
            const rotator = snapshot.rotators[device.id];
            if (rotator && rotator.physical_azimuth !== null) {
                parts.push(t('dev.rotator.physical', {deg: rotator.physical_azimuth}));
            }
            if (rotator && rotator.target_azimuth !== null) {
                parts.push(t('dev.rotator.target', {deg: rotator.target_azimuth}));
            }
        }
        if (device.type === 'tower' && snapshot) {
            const tower = snapshot.towers[device.id];
            parts.push(t(TOWER_KEYS[tower && tower.state] || TOWER_KEYS.unknown));
        }
        if (device.type === 'amp' && snapshot) {
            const amp = (deviceStatus(device.id) || {}).amp;
            if (amp) {
                for (const item of ampStatusItems(device.config, true)) {
                    const text = ampItemText(item, amp);
                    if (text) parts.push(text);
                }
            }
        }
        return parts.join(' · ');
    }

    function antennaChip(device) {
        if (device.type !== 'antenna' || !snapshot) return '';
        const antenna = snapshot.ownership.antennas.find(item => item.id === device.id);
        const owners = antenna && Array.isArray(antenna.owners) ? antenna.owners.length : 0;
        if (!owners) return `<span class="dev-chip dev-color-green">${t('dev.color.green')}</span>`;
        const color = commandSeat && antenna.color_by_seat[commandSeat] ? antenna.color_by_seat[commandSeat] : 'yellow';
        return `<span class="dev-chip dev-color-${color}">${t('dev.antenna.owners', {n: owners})}</span>`;
    }

    function rfPortsHtml(device) {
        const ports = rfPorts(device.id);
        if (!ports.length) return '';
        const html = ports.filter(port => port.dir !== 'bidir').map(port => {
            const same = ports.filter(item => item.dir === port.dir);
            const index = same.indexOf(port);
            const title = port.band ? `${port.key} · ${port.band}` : port.key;
            return `<span class="dev-rf-port dev-rf-${port.dir}" style="left:${((index + 1) / (same.length + 1)) * 100}%"
                data-rf-device="${esc(device.id)}" data-rf-port="${esc(port.key)}" title="${esc(title)}"></span>`;
        }).join('');
        return html ? `<div class="dev-rf-ports">${html}</div>` : '';
    }

    function controlPortsHtml(device) {
        const ports = controlPorts(device.id);
        if (!ports.length) return '';
        return `<div class="dev-ctl-ports">${ports.map((port, index) => {
            const label = port.kind === 'control' ? t('dev.port.control') : t('dev.port.status');
            const connectable = port.kind === 'control';
            return `<span class="dev-ctl-port dev-ctl-${esc(port.kind)}" style="top:${((index + 1) / (ports.length + 1)) * 100}%"
                ${connectable ? `data-ctl-device="${esc(device.id)}" data-ctl-port="${esc(port.key)}"` : ''}
                title="${esc(port.key)} · ${esc(label)}"></span>`;
        }).join('')}</div>`;
    }

    function nodeHtml(node) {
        const device = node.device;
        const status = node.draft ? {state: 'unknown', last_report: null} : deviceStatus(device.id);
        const classes = ['dev-canvas-node'];
        if (selectedKeys.has(node.key)) classes.push('active');
        if (node.draft) classes.push('draft');
        // devices.notes 的消费者之一（§4）：鼠标停在卡片上就能看到备注，没有备注就不加 title。
        const noteText = String(device.notes || '').trim();
        const tip = noteText ? `${device.name} · ${noteText}` : '';
        return `<div class="${classes.join(' ')}" role="button" tabindex="0" data-node-key="${esc(node.key)}"${node.draft ? '' : ` data-real-id="${esc(device.id)}"`}${tip ? ` title="${esc(tip)}"` : ''}
                style="left:${node.layout.x}px;top:${node.layout.y}px;width:${NODE_W}px;height:${NODE_H}px">
            <span class="dev-mount-handle" title="${esc(t('dev.mount.handle'))}" aria-hidden="true"></span>
            ${controlPortsHtml(device)}
            ${rfPortsHtml(device)}
            <div class="dev-node-head">
                <span class="dev-node-badge">${esc(TYPE_BADGE[device.type] || 'O')}</span>
                <span class="dev-node-name">${esc(device.name)}</span>
            </div>
            <div class="dev-node-meta">${esc(nodeMeta(device))}</div>
            <div class="dev-node-foot">
                <span class="dev-dot dev-dot-${status.state}"></span>
                <span>${node.draft ? t('dev.draft.chip') : statusText(status)}</span>
                ${node.draft ? '' : `<span class="dev-node-report">${esc(lastReportText(status.last_report))}</span>`}
                ${node.draft ? '' : antennaChip(device)}
            </div>
        </div>`;
    }

    function canvasNodes() {
        const nodes = [];
        for (const device of realDevices()) {
            nodes.push({key: device.id, device, layout: positionOf(device), draft: false});
        }
        for (const draft of drafts) {
            nodes.push({
                key: draft.key,
                device: Object.assign({}, draft.device, {id: draft.key}),
                layout: draft.layout,
                draft: true
            });
        }
        return nodes;
    }

    function renderCanvas() {
        const nodesBox = $('#devNodes');
        const canvas = $('#devCanvas');
        if (!nodesBox || !canvas) return;
        const nodes = canvasNodes();
        let maxX = CANVAS_MIN_W;
        let maxY = CANVAS_MIN_H;
        for (const node of nodes) {
            maxX = Math.max(maxX, node.layout.x + NODE_W + 260);
            maxY = Math.max(maxY, node.layout.y + NODE_H + 220);
        }
        canvas.style.width = maxX + 'px';
        canvas.style.height = maxY + 'px';
        const svg = $('#devWires');
        if (svg) {
            svg.setAttribute('viewBox', `0 0 ${maxX} ${maxY}`);
            svg.setAttribute('width', String(maxX));
            svg.setAttribute('height', String(maxY));
        }
        const html = nodes.map(nodeHtml).join('');
        /* 轮询每 2s 跑一次，节点内容没变就别重建 DOM：整段 innerHTML 替换会丢掉焦点和
         * 文本选区，正在进行的拖拽也会被打断（真机验收时点击经常落在重建的缝隙里）。 */
        if (html !== canvasSignature) {
            canvasSignature = html;
            nodesBox.innerHTML = html;
        }
        $('#devCanvasEmpty')?.classList.toggle('hidden', nodes.length > 0);
        renderWires(nodes);
    }

    /**
     * 把卡片滚进画布可视区：新建/保存后卡片可能落在当前视口之外，
     * 用 nearest 只移动必要的滚动量，避免整页跳动。
     */
    function revealNode(key) {
        if (!key) return;
        const find = () => Array.from(document.querySelectorAll('#devNodes [data-node-key]'))
            .find(el => el.dataset.nodeKey === key);
        const run = () => {
            const node = find();
            if (node && typeof node.scrollIntoView === 'function') {
                node.scrollIntoView({block: 'nearest', inline: 'nearest'});
                return true;
            }
            return false;
        };
        if (run()) return;
        // 轮询重建/刷新后节点才出现时补一次。
        window.requestAnimationFrame?.(() => run());
    }

    /** 下一次保存尝试前先收掉上一次的成功提示，失败时不能残留。 */
    function hideToast() {
        const element = $('#toast');
        if (!element) return;
        clearTimeout(element._timer);
        element.classList.remove('show');
        element.textContent = '';
    }

    /** 保存成功后立即把标题换成新名字，旧快照返回时也不退回旧名。 */
    function setInspectorTitle(name, id) {
        const key = id || (selectedKeys.size === 1 ? [...selectedKeys][0] : '');
        titleOverride = (key && !isDraftKey(key) && name) ? {id: key, name} : null;
        const title = $('#devInspectorTitle');
        if (title && name) title.textContent = name;
    }

    /** 从字段所在的 label 里取可见文案，用于表单内必填提示。 */
    function fieldLabelOf(field) {
        const label = field && field.closest ? field.closest('label') : null;
        if (!label) return (field && field.name) || '';
        const text = Array.from(label.childNodes)
            .filter(node => node.nodeType === 3)
            .map(node => node.textContent)
            .join('')
            .trim();
        return text || (field && field.name) || '';
    }

    /** 清掉字段级红框与内联错误，输入修正后立即恢复。 */
    function clearFieldErrors(form) {
        if (!form) return;
        for (const node of form.querySelectorAll('.dev-field-error')) node.remove();
        for (const node of form.querySelectorAll('.is-invalid')) node.classList.remove('is-invalid');
        const box = $('#devFormError');
        if (box) {
            box.textContent = '';
            box.classList.add('hidden');
        }
    }

    /** 在第一个校验失败字段旁显示错误，滚动并聚焦，避免提示落在表单最底部看不到。 */
    function showFieldError(field, message) {
        if (!field) return;
        const form = field.form || $('#devFormEl');
        if (form && form.querySelector('.is-invalid')) return;
        field.classList.add('is-invalid');
        const label = field.closest ? field.closest('label') : null;
        if (label) {
            label.classList.add('is-invalid');
            const note = document.createElement('span');
            note.className = 'dev-field-error';
            note.textContent = message;
            label.appendChild(note);
        }
        field.scrollIntoView?.({block: 'center'});
        try {
            field.focus({preventScroll: true});
        } catch (error) {
            field.focus?.();
        }
    }

    /** 本地 COM 时隐藏地址/端口（只改样式，输入值仍留在 DOM，切回网络可继续用）。 */
    function applyRotatorLocalState(form) {
        if (!form) return;
        const link = form.querySelector('select[name="cfg_link_access"]');
        const local = Boolean(link && link.value === 'local');
        form.classList.toggle('rotator-local', local);
        for (const name of ['cfg_host', 'cfg_port']) {
            const input = form.querySelector(`[name="${name}"]`);
            const label = input && input.closest ? input.closest('label') : null;
            if (label) label.style.display = local ? 'none' : '';
        }
    }

    function wirePath(from, to) {
        const x1 = from.x + NODE_W;
        const y1 = from.y + NODE_H / 2;
        const x2 = to.x;
        const y2 = to.y + NODE_H / 2;
        const mx = (x1 + x2) / 2;
        return `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`;
    }

    function renderWires(nodes) {
        const svg = $('#devWires');
        if (!svg) return;
        const list = nodes || [];
        const byId = new Map();
        for (const node of list) byId.set(node.key, node);
        const parts = [];
        // 命中宽度按屏幕像素折算回画布单位：25% 缩放时线只有 0.5px 粗，也要留出可点区域。
        const hitWidth = px => (px / zoom).toFixed(2);
        const isSelected = (kind, id) => !!selectedWire && selectedWire.kind === kind && selectedWire.id === id;
        let selectionAlive = false;
        for (const node of list) {
            if (node.draft) continue;
            const parentId = node.device.parent_id;
            const parent = parentId ? byId.get(parentId) : null;
            if (!parent) continue;
            const sel = isSelected('parent', node.device.id);
            if (sel) selectionAlive = true;
            const d = wirePath(parent.layout, node.layout);
            parts.push(`<path class="dev-wire${sel ? ' dev-wire-selected' : ''}" d="${d}"></path>`);
            parts.push(`<path class="dev-wire-hit" d="${d}" style="stroke-width:${hitWidth(14)}" data-wire-child="${esc(node.device.id)}"><title>${esc(t('dev.wire.remove'))}</title></path>`);
        }
        for (const link of rfLinksForRender()) {
            if (!byId.has(link.a_device) || !byId.has(link.b_device)) continue;
            const from = rfPortPoint(link.a_device, link.a_port);
            const to = rfPortPoint(link.b_device, link.b_port);
            if (!from || !to) continue;
            const sel = !link.pending && isSelected('rf', link.link_id);
            if (sel) selectionAlive = true;
            const d = rfWirePath(from, to);
            parts.push(`<path class="dev-rf-wire${link.pending ? ' dev-rf-wire-pending' : ''}${sel ? ' dev-wire-selected' : ''}" d="${d}"></path>`);
            parts.push(`<path class="dev-rf-wire-hit" d="${d}" style="stroke-width:${hitWidth(14)}" data-rf-link="${esc(link.link_id)}"${link.pending ? ' data-rf-pending="1"' : ''}><title>${esc(t('dev.rf.remove'))}</title></path>`);
        }
        for (const link of controlLinksForRender()) {
            if (!byId.has(link.a_device) || !byId.has(link.b_device)) continue;
            const from = controlPortPoint(link.a_device, link.a_port);
            const to = controlPortPoint(link.b_device, link.b_port);
            if (!from || !to) continue;
            const sel = !link.pending && isSelected('ctl', link.link_id);
            if (sel) selectionAlive = true;
            const d = controlWirePath(from, to);
            parts.push(`<path class="dev-ctl-wire${link.pending ? ' dev-ctl-wire-pending' : ''}${sel ? ' dev-wire-selected' : ''}" d="${d}"></path>`);
            parts.push(`<path class="dev-ctl-wire-hit" d="${d}" style="stroke-width:${hitWidth(12)}" data-ctl-link="${esc(link.link_id)}"${link.pending ? ' data-ctl-pending="1"' : ''}><title>${esc(t('dev.ctl.remove'))}</title></path>`);
        }
        // 连线被删掉或刷新后不再存在时，清掉过期的选中态。
        if (selectedWire && !selectionAlive) selectedWire = null;
        if (wiring) {
            parts.push(`<path class="dev-wire dev-wire-draft" d="${draftWirePath(wiring.x1, wiring.y1, wiring.x2, wiring.y2)}"></path>`);
        }
        if (ctlWiring) {
            parts.push(`<path class="dev-ctl-wire dev-ctl-wire-draft" d="${draftWirePath(ctlWiring.x1, ctlWiring.y1, ctlWiring.x2, ctlWiring.y2)}"></path>`);
        }
        if (rfWiring) {
            const from = {x: rfWiring.x1, y: rfWiring.y1, dir: rfWiring.dir};
            const to = {x: rfWiring.x2, y: rfWiring.y2, dir: rfWiring.dir === 'out' ? 'in' : 'out'};
            parts.push(`<path class="dev-rf-wire dev-rf-wire-draft" d="${rfWirePath(from, to)}"></path>`);
        }
        const wiresHtml = parts.join('');
        if (wiresHtml !== wiresSignature) {
            wiresSignature = wiresHtml;
            svg.innerHTML = wiresHtml;
        }
    }

    function draftWirePath(x1, y1, x2, y2) {
        const mx = (x1 + x2) / 2;
        return `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`;
    }

    function controlWirePath(from, to) {
        // 控制线绕到卡片左侧，避免与射频线（上/下缘）混在一起。
        const offset = 60;
        const x1 = from.x - 4;
        const x2 = to.x - 4;
        const c1 = x1 - offset;
        const c2 = x2 - offset;
        return `M${x1},${from.y} C${c1},${from.y} ${c2},${to.y} ${x2},${to.y}`;
    }

    function defaultSlot() {
        const count = realDevices().length + drafts.length;
        return {x: 80 + (count % 4) * 250, y: 80 + Math.floor(count / 4) * 150};
    }

    /**
     * 默认名按类型分别递增：已保存设备与草稿一起参与计数，取同类型里最小的未占用序号，
     * 这样连续加草稿不会重名，删掉中间某一台后再新建也不会和现存设备撞名。
     */
    function defaultDraftName(type) {
        const label = typeLabel(type);
        const pattern = new RegExp('^' + label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*(\\d+)$');
        const names = new Set();
        const numbers = new Set();
        for (const device of realDevices().concat(drafts.map(item => item.device))) {
            if (!device || device.type !== type) continue;
            const name = String(device.name || '').trim();
            if (!name) continue;
            names.add(name);
            const match = name.match(pattern);
            if (match) numbers.add(Number(match[1]));
        }
        let index = 1;
        while (numbers.has(index) || names.has(`${label} ${index}`)) index += 1;
        return `${label} ${index}`;
    }

    function createDraft(type, x, y) {
        // 新建会切换选中对象，先把上一份草稿的未保存编辑写回。
        syncSelectedDraftFromForm();
        keepSelectionId = '';
        const slot = defaultSlot();
        const pos = {
            x: Math.max(0, Math.round(Number.isFinite(x) ? x : slot.x)),
            y: Math.max(0, Math.round(Number.isFinite(y) ? y : slot.y))
        };
        const draft = {
            key: 'draft-' + (++draftSeq),
            layout: pos,
            device: {
                id: '',
                name: defaultDraftName(type),
                type,
                parent_id: null,
                bands: [],
                install_offset_deg: 0,
                travel_timeout_sec: TRAVEL_TYPES.includes(type) ? 120 : 0,
                notes: '',
                // 摄像头按 ONVIF/80/2fps 起草，属性面板立刻可改，不用先填一遍再存。
                config: type === 'camera' ? {protocol: 'onvif', port: 80, fps: 2} : {},
                has_relay_token: false
            }
        };
        drafts.push(draft);
        selectedKeys = new Set([draft.key]);
        formDirty = false;
        formSignature = null;
        ctrlSignature = null;
        render();
        revealNode(draft.key);
        void refreshDraftPreview();
    }

    function discardDraft(key) {
        drafts = drafts.filter(item => item.key !== key);
        dropDraftLinksFor(key);
        if (selectedKeys.delete(key)) {
            keepSelectionId = '';
            formDirty = false;
            formSignature = null;
            ctrlSignature = null;
        }
        render();
        void refreshDraftPreview();
    }

    /* ---- 草稿连线：只存在于页面内存，服务端只做校验与最终落库 ---- */

    function draftPayload() {
        return drafts.map(item => Object.assign({}, item.device, {id: item.key}));
    }

    function dropDraftLinksFor(id) {
        draftRfLinks = draftRfLinks.filter(link => link.a_device !== id && link.b_device !== id);
        draftCtlLinks = draftCtlLinks.filter(link => link.a_device !== id && link.b_device !== id);
    }

    /** 单台草稿保存时只带走两端都已存在的连线，另一端还是草稿的先留在内存。 */
    function draftLinksSaveable(key, list) {
        return list.filter(link => {
            if (link.a_device !== key && link.b_device !== key) return false;
            const other = link.a_device === key ? link.b_device : link.a_device;
            return !isDraftKey(other);
        });
    }

    function remapDraftLinks(fromKey, toId) {
        const swap = link => Object.assign({}, link, {
            a_device: link.a_device === fromKey ? toId : link.a_device,
            b_device: link.b_device === fromKey ? toId : link.b_device
        });
        draftRfLinks = draftRfLinks.map(swap);
        draftCtlLinks = draftCtlLinks.map(swap);
    }

    /** 只保留两端都还在画布上的草稿连线，避免删设备后留下悬空线。 */
    function pruneDraftLinks() {
        const alive = new Set(realDevices().map(device => device.id).concat(drafts.map(item => item.key)));
        draftRfLinks = draftRfLinks.filter(link => alive.has(link.a_device) && alive.has(link.b_device));
        draftCtlLinks = draftCtlLinks.filter(link => alive.has(link.a_device) && alive.has(link.b_device));
    }

    function previewError(result) {
        return errorText((result && result.error) || 'generic');
    }

    /** 非 2xx 时 transport 会抛 HttpError，真正的业务错误码在 error.body 里。 */
    function apiFailure(error) {
        const body = error && error.body && typeof error.body === 'object' ? error.body : null;
        if (body && body.error) return body;
        return {ok: false, error: 'generic', message: apiError(error)};
    }

    async function requestBatch(payload) {
        try {
            const result = await saveDraftBatch(payload);
            return result || {ok: false, error: 'generic'};
        } catch (error) {
            return apiFailure(error);
        }
    }

    /**
     * 用服务端的同一套规则校验草稿拓扑，成功后草稿端口/连线/寻址整体换新。
     * 传入 extra 可以临时叠加一条候选连线，用于拖拽当下给出接受或拒绝。
     */
    async function previewState(extra) {
        const seq = ++draftPreviewSeq;
        try {
            const result = await previewDrafts(Object.assign({
                devices: draftPayload(),
                rf_links: draftRfLinks,
                control_links: draftCtlLinks
            }, extra || {}));
            if (seq !== draftPreviewSeq) return null;
            if (!result || !result.ok) return result || {ok: false, error: 'generic'};
            draftPorts = {rf: result.ports || {}, ctl: result.control || {}};
            draftRfLinks = Array.isArray(result.rf_links) ? result.rf_links : [];
            draftCtlLinks = Array.isArray(result.control_links) ? result.control_links : [];
            draftAddresses = result.addresses || {};
            return result;
        } catch (error) {
            if (seq !== draftPreviewSeq) return null;
            return apiFailure(error);
        }
    }

    async function refreshDraftPreview() {
        if (!drafts.length) {
            draftPorts = {rf: {}, ctl: {}};
            draftRfLinks = [];
            draftCtlLinks = [];
            draftAddresses = {};
            render();
            return;
        }
        pruneDraftLinks();
        const result = await previewState();
        if (result && !result.ok) {
            // 已有草稿连线在当前拓扑下不再成立：清掉并给出提示，避免保存时才发现。
            draftRfLinks = [];
            draftCtlLinks = [];
            showToast(previewError(result));
        }
        render();
    }

    /**
     * 把当前属性面板里未保存的编辑写回所选草稿。
     * 切换选中对象、新建其它草稿或框选前调用：表单只服务一个选中对象，
     * 不同步的话「保存全部」只会带上最后一个草稿的改动（A 改名后加 B 会丢 A）。
     */
    function syncSelectedDraftFromForm() {
        const key = selectedKeys.size === 1 ? [...selectedKeys][0] : '';
        const draft = draftByKey(key);
        const form = $('#devFormEl');
        if (!draft || !form) return;
        try {
            applyDraftFormValues(draft, formValues(form));
        } catch (error) {
            // 表单暂时不完整时保留上一次有效值，保存全部仍会再校验当前草稿。
        }
    }

    function selectNode(key, additive) {
        // 选设备会取消连线选择，避免 Delete 落到另一种对象上。
        syncSelectedDraftFromForm();
        keepSelectionId = '';
        selectedWire = null;
        if (additive) {
            if (selectedKeys.has(key)) selectedKeys.delete(key);
            else selectedKeys.add(key);
        } else {
            selectedKeys = new Set([key]);
        }
        stopTower();
        formDirty = false;
        formSignature = null;
        ctrlSignature = null;
        clearPendingForm();
        render();
    }

    /** 全选画布上的全部卡片（草稿与已保存设备），供整组拖动与批量删除使用。 */
    function selectAllNodes() {
        syncSelectedDraftFromForm();
        keepSelectionId = '';
        const keys = new Set(canvasNodes().map(node => node.key));
        if (!keys.size) return;
        selectedWire = null;
        selectedKeys = keys;
        stopTower();
        formDirty = false;
        formSignature = null;
        ctrlSignature = null;
        for (const el of document.querySelectorAll('#devNodes [data-node-key]')) {
            el.classList.toggle('active', keys.has(el.dataset.nodeKey));
        }
        renderWires(canvasNodes());
        renderInspector();
    }

    function bandPicker(value) {
        const chosen = new Set((value.bands || []).map(band => String(band).toLowerCase()));
        return `<fieldset class="dev-bands"><legend>${t('dev.form.bands')}</legend>
            ${BAND_OPTIONS.map(band => `<label class="dev-band">
                <input type="checkbox" name="bands" value="${band}"${chosen.has(band) ? ' checked' : ''}> ${band}
            </label>`).join('')}
        </fieldset>`;
    }

    /* ---- 电台 ComputerName / 型号下拉：候选来自 N1MM 报文 ---------------- */

    const CANDIDATE_TTL_MS = 15000;

    function candidateKey(value) {
        return String(value || '').trim().toLowerCase();
    }

    function candidatePairs() {
        const data = n1mmCandidate.data;
        return data && Array.isArray(data.pairs) ? data.pairs : [];
    }

    function candidateComputers() {
        const data = n1mmCandidate.data;
        return data && Array.isArray(data.computers) ? data.computers : [];
    }

    function candidateRadios() {
        const data = n1mmCandidate.data;
        return data && Array.isArray(data.radios) ? data.radios : [];
    }

    /** 型号候选按所选 ComputerName 过滤；该机器只有 ContactInfo 时回退到全量型号。 */
    function candidateRadiosFor(computerName) {
        const key = candidateKey(computerName);
        if (!key) return candidateRadios();
        const names = new Map();
        for (const pair of candidatePairs()) {
            if (!pair.radioName || candidateKey(pair.computerName) !== key) continue;
            const radioKey = candidateKey(pair.radioName);
            const previous = names.get(radioKey);
            if (!previous || String(pair.lastSeen || '') > String(previous.lastSeen || '')) {
                names.set(radioKey, {name: pair.radioName, lastSeen: pair.lastSeen || null});
            }
        }
        return names.size ? [...names.values()] : candidateRadios();
    }

    function candidateEmpty() {
        return !candidateComputers().length && !candidateRadios().length;
    }

    function candidatePlaceholder(computerName) {
        if (candidateEmpty()) return t('dev.radio.candidates.empty');
        if (computerName && !candidateRadiosFor(computerName).length) return t('dev.radio.candidates.noModel');
        return '—';
    }

    /** 计算机名下拉的占位：报文里只有型号、没有 ComputerName 时要说清楚。 */
    function computerPlaceholder() {
        if (candidateEmpty()) return t('dev.radio.candidates.empty');
        if (!candidateComputers().length) return t('dev.radio.candidates.noComputer');
        return '—';
    }

    function candidateNoteText() {
        const status = n1mmCandidate.status;
        if (status === 'error') return t('dev.radio.candidates.error');
        if (status === 'idle' || status === 'loading') return t('dev.radio.candidates.loading');
        if (candidateEmpty()) return t('dev.radio.candidates.empty');
        const stamp = n1mmCandidate.data && n1mmCandidate.data.updatedAt
            ? clock(n1mmCandidate.data.updatedAt) : '—';
        if (!candidateComputers().length) {
            return t('dev.radio.candidates.partial', {count: candidateRadios().length, time: stamp});
        }
        return t('dev.radio.candidates.ready', {count: candidateComputers().length, time: stamp});
    }

    /**
     * 生成下拉选项：候选值 + 当前值。当前值即使已不在候选集里也必须保留，
     * 否则刷新候选会把已有配置清掉；没有候选时把提示放进下拉，避免空列表。
     */
    function candidateOptions(entries, current, placeholder) {
        const list = [];
        const seen = new Set();
        const push = (name, label) => {
            const key = candidateKey(name);
            if (!name || seen.has(key)) return;
            seen.add(key);
            list.push({name, label: label || name});
        };
        const currentInList = entries.some(entry => candidateKey(entry.name) === candidateKey(current));
        if (current) push(current, currentInList ? current : `${current} ${t('dev.radio.candidates.keep')}`);
        for (const entry of entries) push(entry.name, entry.name);
        if (!list.length) {
            return `<option value="" selected disabled>${esc(placeholder || '—')}</option>`;
        }
        const options = [];
        // 没有当前值时留一个空选项：候选只作建议，不替用户默认选中。
        if (!current) options.push('<option value="" selected>—</option>');
        options.push(...list.map(item =>
            `<option value="${esc(item.name)}"${item.name === current ? ' selected' : ''}>${esc(item.label)}</option>`));
        if (!entries.length && placeholder) {
            // 候选为空时仍把“尚未收到报文”明确写在下拉里。
            const selected = current ? '' : ' selected';
            options.push(`<option value="" disabled${selected}>${esc(placeholder)}</option>`);
        }
        return options.join('');
    }

    function fillCandidateSelect(select, entries, current, placeholder) {
        if (!select) return;
        select.innerHTML = candidateOptions(entries, current, placeholder);
        if (current) select.value = current;
    }

    function candidateMismatch(computerName, radioName) {
        if (!computerName || !radioName || candidateEmpty()) return false;
        const cn = candidateKey(computerName);
        const rn = candidateKey(radioName);
        if (!candidateComputers().some(item => candidateKey(item.name) === cn)) return true;
        return !candidatePairs().some(pair =>
            candidateKey(pair.computerName) === cn && candidateKey(pair.radioName) === rn);
    }

    /** 只重绘两个下拉与提示，不整表重渲染，避免冲掉其他未保存的输入。 */
    function refreshCandidateControls() {
        const form = $('#devFormEl');
        if (!form) return;
        const computerSelect = form.querySelector('select[name="cfg_computer"]');
        const modelSelect = form.querySelector('select[name="cfg_model"]');
        if (!computerSelect || !modelSelect) return;
        const computer = computerSelect.value;
        const model = modelSelect.value;
        fillCandidateSelect(computerSelect, candidateComputers(), computer, computerPlaceholder());
        fillCandidateSelect(modelSelect, candidateRadiosFor(computer), model, candidatePlaceholder(computer));
        // 席位下拉跟着快照里的席位计划走：新绑定的电台可能刚刚多出一个席位号。
        const seatSelect = form.querySelector('select[name="cfg_seat"]');
        if (seatSelect) seatSelect.innerHTML = seatOptions(seatSelect.value);
        const note = $('#devCandidateNote');
        if (note) note.textContent = candidateNoteText();
        const hint = $('#devCandidateHint');
        if (hint) {
            const mismatch = candidateMismatch(computer, model);
            hint.textContent = mismatch ? t('dev.radio.candidates.mismatch') : '';
            hint.classList.toggle('hidden', !mismatch);
        }
    }

    async function loadCandidates(force) {
        const now = Date.now();
        if (!force) {
            if (n1mmCandidate.status === 'loading') return;
            if (n1mmCandidate.status !== 'idle' && now - n1mmCandidate.loadedAt < CANDIDATE_TTL_MS) return;
        }
        n1mmCandidate.seq += 1;
        const seq = n1mmCandidate.seq;
        n1mmCandidate.status = 'loading';
        refreshCandidateControls();
        try {
            const data = await getSeatIdentities();
            if (seq !== n1mmCandidate.seq) return;
            const candidates = data && data.candidates ? data.candidates : null;
            const empty = !candidates ||
                (!(candidates.computers || []).length && !(candidates.radios || []).length);
            n1mmCandidate = {status: empty ? 'empty' : 'ready', data: candidates, loadedAt: Date.now(), seq};
        } catch (error) {
            if (seq !== n1mmCandidate.seq) return;
            // 读取失败保留旧候选，已有配置与可选项不因一次失败消失。
            n1mmCandidate = {status: 'error', data: n1mmCandidate.data, loadedAt: Date.now(), seq};
        }
        refreshCandidateControls();
    }

    /**
     * 类型专属字段。分组门控在这里落地（修 U1）：每个控件标 `data-group`，
     * 由 groupVisible(group, ctx) 决定是否**进入文档**——没进入就不在 FormData 里，
     * 提交路径自然拿不到值，也就不会把另一分支的空串写库。
     * CSS 的 .is-manual/.is-noaccess 保留作视觉辅助，功能真值在“不产出 DOM”。
     */
    function configFields(value, ctx) {
        // radio 的身份控件不在字段表里（它们不写 config_json），拼在表渲染产物外面，
        // 再整体过一次分组剪枝，与改造前的调用口径一致。
        if (isRadioType(value.type)) {
            return pruneFieldGroups(radioIdentityHtml(value, configFieldsHtml(value, ctx)), ctx);
        }
        return pruneFieldGroups(configFieldsHtml(value, ctx), ctx);
    }

    /** 分组裁剪：整组被裁掉的型号表容器一并删掉，不留空壳。 */
    function pruneFieldGroups(html, ctx) {
        if (!html) return '';
        const holder = document.createElement('div');
        holder.innerHTML = html;
        for (const node of Array.from(holder.querySelectorAll('[data-group]'))) {
            if (!groupVisible(node.getAttribute('data-group'), ctx)) node.remove();
        }
        for (const node of Array.from(holder.querySelectorAll('.dev-config-fields'))) {
            if (!node.children.length) node.remove();
        }
        return holder.innerHTML;
    }

    /**
     * config 区不再按类型手写 HTML（D1，docs/device-field-matrix.md §1.4）。
     * 每一格都由服务端字段表 `snapshot.field_tables[type]` 渲染，取值域（maxlength /
     * min / max / options / label / group）只有 field-tables.js 那一份；页面此前自持的
     * cfgLimit()、SERIAL_BAUD、CAMERA_PROTOCOLS 与九段 HTML 字面量已全部删除。
     */
    function fieldRows(type) {
        const tables = snapshot && snapshot.field_tables;
        return tables && Array.isArray(tables[type]) ? tables[type] : [];
    }

    /* 表登记了界面渲染不出来的格子（未知 input、缺 widget），那是表的错，
     * 必须显式暴露，不许静默产出一个空 label 让操作员以为没配。 */
    function reportFieldProblems(type, problems) {
        if (problems && problems.length) console.warn(`[dev-fields] ${type}:`, problems);
    }

    function renderRows(type, rows, extra) {
        const out = renderConfigFields(rows, Object.assign({
            t, esc, values: {}, options: {}, widgets: {}, literals: {},
            defaults: {}, labelOverrides: {}, requiredKeys: new Set(), activeKeys: null,
            manual: false,
        }, extra || {}));
        reportFieldProblems(type, out.problems);
        return out.html;
    }

    /* 席位下拉交给渲染模块的数据形态：{value,label}，label 已是最终显示文本
     * （席位名来自 snapshot.access.seats，不是 i18n 键）。seatOptions() 仍留在原处，
     * 供 refreshCandidateControls 直接改写 innerHTML 时使用。 */
    function seatChoices(current) {
        const value = String(current || '');
        const numbers = seatPlan().seats.map(seat => String(seat.no));
        if (value && !numbers.includes(value)) numbers.push(value);
        const unique = [...new Set(numbers)].sort((a, b) => Number(a) - Number(b));
        return [{value: '', label: t('dev.seat.assignAuto')}]
            .concat(unique.map(no => ({value: no, label: t('dev.seat.no', {no})})));
    }

    /* 摄像头「发现」按钮 + 结果下拉不是 config_json 的键，是一段组合交互。
     * 字段表把它登记成 camera.protocol 之后的 input:'widget' + widget:'camera-discover'，
     * 渲染模块按 ctx.widgets 原样插回表序位置，页面因此不必再手写这一段。 */
    function cameraDiscoverBlock() {
        return `<div class="dev-candidate-row" data-group="physical">
                    <button class="dev-btn" type="button" data-cam-discover="1">${esc(t('dev.cam.discover'))}</button>
                    <select name="cam_found"><option value="">${esc(t('dev.cam.foundPlaceholder'))}</option></select>
                </div>`;
    }

    function configFieldsHtml(value, ctx) {
        const rows = fieldRows(value.type).filter(row => {
            /* 自定义分支已有协议自己的地址/端口；swr 的 legacy「上报来源地址」
             * 与它同屏会让人分不清该填哪个，选定自定义协议后不产出该格。 */
            if (ctx && ctx.method === 'custom' && row.group === 'report') return false;
            return true;
        });
        if (isRadioType(value.type)) {
            return renderRows(value.type, rows, {
                values: Object.assign({}, value.config, {seat: seatBindingOf(value)}),
                options: {seats: seatChoices(seatBindingOf(value))},
                // 席位下拉是「已配置席位」，与页头的在线席位数区分开。
                labelOverrides: {seat: 'dev.seat.configured'}
            });
        }
        // 原厂四类还要先解析型号表：型号表决定「有哪些键」，字段表决定「每格的取值域与标签」。
        if (value.type === 'amp') return ampConfigFields(value.config, null, value.amp_model_removed);
        if (value.type === 'rotator') return rotatorConfigFields(value.config);
        if (value.type === 'switch' || value.type === 'matrix') return switchConfigFields(value, ctx && ctx.method);
        const extra = {values: value.config || {}, options: {devices: realDevices(value.id)}, widgets: {}};
        if (value.type === 'camera') extra.widgets['camera-discover'] = cameraDiscoverBlock();
        return renderRows(value.type, rows, extra);
    }

    /**
     * radio 的身份控件不属于 config_json。
     * 字段表登记的是 config_json 的键，而 cfg_computer / cfg_model / radio_callsign /
     * radio_station / radio_nr 落库到 access_json.identity：lib/devices/model.js:66 的
     * CONFIG_ALLOWED.radio 只放行 seat，白名单外的 config 键会被丢掉；formValues（本文件
     * :2956-2966）收 radio_* 与 cfg_model 后写进 device.access.identity，服务端由
     * access.radioIdentity() 读（access.js:157，声明见 model.js:59）。把这些控件登记进 config 表等于造假登记表，
     * 所以整段留在表外，markup 与改造前的 radio 分支逐属性一致。
     * seatBlock 是渲染模块按表产出的 cfg_seat 一格，按改造前的 DOM 顺序插在
     * 「高级选项」与「候选行」之间。
     */
    function radioIdentityHtml(value, seatBlock) {
        const config = value.config || {};
        // 回显按 identity.x ?? config.x：radio 的计算机名/型号已迁到 access_json.identity，
        // 服务端把老库的 config.computer/model 只读投影回来（§4）。
        const identity = radioIdentityOf(value);
        const computer = String(identity.computer || config.computer || '');
        const model = String(identity.radio_name || config.model || '');
        // 报文来源即接入方式（四选），控件在表单主区，这里只出「等谁的数据」的实况提示。
        // 取草稿覆盖后的值，切换下拉后提示与 radio_nr 的显示条件才会同步变化。
        const source = effectiveMethod(value);
        const live = ((snapshot && snapshot.access && snapshot.access.logger_sources &&
            snapshot.access.logger_sources.live) || []).filter(item => item.family === source);
        // callsign / station 折叠进「高级」小节（§4 第 1 条）：只有日志软件没上报身份时才生效。
        const advanced = `<details class="dev-advanced" data-group="identity">
            <summary>${esc(t('dev.form.identityOverride'))}</summary>
            <label>${t('dev.form.callsign')}<input name="radio_callsign" maxlength="20" value="${esc(identity.callsign || '')}"></label>
            <label>${t('dev.form.stationName')}<input name="radio_station" maxlength="100" value="${esc(identity.station_name || '')}"></label>
        </details>`;
        return `<label data-group="identity">${t('dev.form.computer')}<select name="cfg_computer">${candidateOptions(candidateComputers(), computer, computerPlaceholder())}</select></label>
            <label data-group="identity">${t('dev.form.model')}<select name="cfg_model">${candidateOptions(candidateRadiosFor(computer), model, candidatePlaceholder(computer))}</select></label>
            <p class="dev-note" data-group="identity">${esc(t(live.length ? 'dev.logger.live' : 'dev.logger.waiting', {source: t('dev.logger.' + source)}))}</p>
            <p class="dev-note" data-group="identity">${esc(t('dev.radio.udpNote'))}</p>
            ${source === 'hrd' ? `<p class="dev-note" data-group="identity">${esc(t('dev.radio.hrdNote'))}</p>` : ''}
            ${source === 'n1mm' ? `<label data-group="identity">${t('dev.form.radioNr')}<input name="radio_nr" type="number" min="1" max="16" step="1" value="${esc(identity.radio_nr || '')}"></label>` : ''}
            ${advanced}
            ${seatBlock}
            <div class="dev-candidate-row" data-group="identity">
                <span class="dev-note" id="devCandidateNote">${esc(candidateNoteText())}</span>
                <button class="dev-btn" type="button" id="devCandidateRefresh">${esc(t('dev.radio.candidates.refresh'))}</button>
            </div>
            <p class="dev-note dev-candidate-hint hidden" id="devCandidateHint" data-group="identity"></p>`;
    }

    function cameraInput(form, name) {
        return form.querySelector(`[name="${name}"]`);
    }

    function writeCameraInput(form, name, value) {
        const input = cameraInput(form, name);
        if (input && value !== undefined && value !== null && value !== '') input.value = String(value);
    }

    /** 发现结果的显示名：两步返回的字段不同，各自挑最能认出来的那个。 */
    function camFoundLabel(item) {
        if (item.snapshot_url || item.stream_url) return String(item.name || item.token || item.snapshot_url || item.stream_url);
        if (item.host) return `${item.host}${item.port ? ':' + item.port : ''}`;
        return String(item.xaddrs || item.name || '');
    }

    function fillCamFoundOptions(form, items) {
        const select = cameraInput(form, 'cam_found');
        if (!select) return;
        select.innerHTML = [`<option value="">${esc(t('dev.cam.foundPlaceholder'))}</option>`]
            .concat(items.map((item, index) => `<option value="${index}">${esc(camFoundLabel(item))}</option>`))
            .join('');
        select.value = '';
    }

    /** 选中一条发现结果：把该条能提供的字段写回表单，等待用户点保存。 */
    function applyCameraFound(select) {
        const form = select.form;
        // 占位项的 value 是空串，不能当成第 0 条结果。
        const item = select.value === '' ? null : camFound[Number(select.value)];
        if (!form || !item) return;
        writeCameraInput(form, 'cfg_host', item.host);
        writeCameraInput(form, 'cfg_port', item.port);
        writeCameraInput(form, 'cfg_snapshot_url', item.snapshot_url);
        writeCameraInput(form, 'cfg_stream_url', item.stream_url);
        formDirty = true;
    }

    /**
     * 两步发现的请求体：表单地址为空就是第一步，服务端跑局域网 WS-Discovery；
     * 地址已填（多半是上一步选出来的）就是第二步，带上端口与凭据取 ONVIF profile。
     * 用户名与密码留空表示沿用服务端已存值，这时不能把空串发过去。
     */
    function cameraProbePayload(form) {
        const host = String((cameraInput(form, 'cfg_host') || {}).value || '').trim();
        if (!host) return {};
        const payload = {host};
        const port = Number(String((cameraInput(form, 'cfg_port') || {}).value || '').trim());
        if (Number.isInteger(port)) payload.port = port;
        const username = String((cameraInput(form, 'cfg_username') || {}).value || '');
        const password = String((cameraInput(form, 'cfg_password') || {}).value || '');
        if (username) payload.username = username;
        if (password) payload.password = password;
        return payload;
    }

    async function runCameraDiscovery(button) {
        const form = button.form;
        if (!form) return;
        const errorBox = $('#devFormError');
        if (errorBox) {
            errorBox.textContent = '';
            errorBox.classList.add('hidden');
        }
        const label = button.textContent;
        const payload = cameraProbePayload(form);
        button.disabled = true;
        button.textContent = t('dev.cam.discovering');
        let response = null;
        let failure = '';
        try {
            response = await discoverCameras(payload);
        } catch (error) {
            failure = apiError(error);
        }
        button.disabled = false;
        button.textContent = label;
        // 请求期间属性面板可能被轮询重建，那时结果已经没有落脚点了。
        if (!form.isConnected) return;
        if (!failure && (!response || response.ok !== true)) {
            const detail = response && response.detail ? ` · ${String(response.detail)}` : '';
            failure = errorText(response && response.error) + detail;
        }
        if (failure) {
            if (errorBox) {
                errorBox.textContent = failure;
                errorBox.classList.remove('hidden');
            }
            return;
        }
        camFound = Array.isArray(response.cameras) ? response.cameras : [];
        fillCamFoundOptions(form, camFound);
        if (!camFound.length) {
            showToast(t('dev.cam.foundNone'));
            return;
        }
        showToast(`${t('dev.cam.found', {count: camFound.length})} · ${t('dev.cam.foundHint')}`);
    }

    /**
     * 该类型可选的接入方式列表（U2）：取值域只读后端 snapshot.access.method_options；
     * 后端明确不给该类型出键 = 界面不产出选择器（camera/serial/antenna/bpf/combiner…）。
     * 只有整个表都拿不到（旧服务端）时才退回矩阵兜底，原先硬编码的
     * ['none','vendor','custom'] 兜底已删除——swr/tower 的 vendor 死选项因此不再出现。
     */
    function accessMethodsFor(type) {
        const table = snapshot && snapshot.access ? snapshot.access.method_options : null;
        if (table && typeof table === 'object' && Object.keys(table).length) {
            return Array.isArray(table[type]) ? table[type].slice() : [];
        }
        return methodOptions(type);
    }

    /**
     * 当前生效的接入方式：库里残留的越界脏值（例如 swr/tower 的 vendor）按矩阵回落，
     * 不原样塞进 <option>（U2）。
     */
    function accessMethodOf(value) {
        const type = value && value.type;
        const methods = accessMethodsFor(type);
        if (!methods.length) return '';
        const stored = String((value && value.access_method) || '');
        if (methods.includes(stored)) return stored;
        const resolved = resolveMethod(type, stored);
        return methods.includes(resolved) ? resolved : methods[0];
    }

    /**
     * 表单当前生效的接入方式（含草稿覆盖）。
     * 下拉、字段门控与控制面板必须读同一份结果，否则改下拉后会出现
     * 「表单已收起但控制面板还在」的错位。
     */
    function effectiveMethod(value) {
        const methods = accessMethodsFor(value && value.type);
        if (!methods.length) return '';
        const draft = draftOverlays().access || {};
        const method = methods.includes(draft.method) ? draft.method : accessMethodOf(value);
        return method;
    }

    /** 库里的原值不在取值域内：界面要说明这是回落显示，而不是用户选了这一项。 */
    function accessMethodStale(value) {
        const methods = accessMethodsFor(value && value.type);
        if (!methods.length) return false;
        const stored = String((value && value.access_method) || '');
        return !!stored && !methods.includes(stored);
    }

    /** 服务端脱敏后的协议定义（秘钥已置空，has_secret 单独标记）。 */
    function accessOf(value) {
        const raw = value && value.access;
        return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    }

    function radioIdentityOf(value) {
        const identity = accessOf(value).identity;
        return identity && typeof identity === 'object' ? identity : {};
    }

    function customProtocols() {
        const list = snapshot && snapshot.access && Array.isArray(snapshot.access.protocols)
            ? snapshot.access.protocols : null;
        // 兜底清单同样取自共享矩阵，页面不得再抄一份协议名（T9 静态门禁）。
        return list || CUSTOM_PROTOCOLS.slice();
    }

    function customFieldTypes() {
        const list = snapshot && snapshot.access && Array.isArray(snapshot.access.field_types)
            ? snapshot.access.field_types : null;
        return list || ['bool', 'u8', 'u16', 'i16', 'u32', 'i32', 'f32', 'string', 'enum', 'bits'];
    }

    /**
     * 连接项取值域（B2）：由 `lib/devices/custom/schema.js` 的归一化常量算出、随快照下发。
     * 页面拿不到它就**不写 maxlength/min/max** —— 自持一份数字正是本任务要消灭的东西。
     */
    function connectionLimits() {
        const map = snapshot && snapshot.access && snapshot.access.connection_fields;
        return map && typeof map === 'object' ? map : null;
    }

    /** 字段/命令编辑器取值域（B2）：id 与 label 的长度上限同样只从后端契约取。 */
    function fieldContract() {
        const contract = snapshot && snapshot.access && snapshot.access.field_contract;
        return contract && contract.id ? contract : null;
    }

    function customPresetsFor(type) {
        const list = snapshot && snapshot.access && Array.isArray(snapshot.access.presets)
            ? snapshot.access.presets : [];
        return list.filter(preset => preset.device_class === type);
    }

    /** 串口直连可选时给出端口下拉；探测失败就只留手工输入，不让表单因此不可用。 */
    function serialPortOptions(current) {
        const serial = (snapshot && snapshot.access && snapshot.access.serial) || {};
        const ports = Array.isArray(serial.serial_ports) ? serial.serial_ports : [];
        const head = current
            ? `<option value="${esc(current)}" selected>${esc(current)}</option>`
            : `<option value="">—</option>`;
        return head + ports.filter(port => port.path !== current).map(port =>
            `<option value="${esc(port.path)}">${esc(port.path + (port.manufacturer ? ' · ' + port.manufacturer : ''))}</option>`
        ).join('');
    }

    function serialProbeHint() {
        const serial = (snapshot && snapshot.access && snapshot.access.serial) || {};
        if (serial.serial_available === false) {
            return `<p class="dev-note dev-warn">${esc(t('dev.custom.serialUnavailable', {
                reason: serial.serial_error || '—'
            }))}</p>`;
        }
        const ports = Array.isArray(serial.serial_ports) ? serial.serial_ports : [];
        return ports.length ? '' : `<p class="dev-note">${esc(t('dev.custom.serialEmpty'))}</p>`;
    }

    function accessMethodLabel(method) {
        return t(ACCESS_METHOD_LABELS[method] || method);
    }

    /**
     * 表单的接入状态类名：只由接入方式决定（不接入 == 旧的手动）。
     * 只切换 class，输入值留在 DOM 里，切回去立刻恢复。
     */
    function applyAccessState(form) {
        if (!form) return;
        const method = form.querySelector('select[name="access_method"]');
        const value = method ? method.value : '';
        const noAccess = value === 'none';
        form.classList.toggle('is-noaccess', noAccess);
        form.classList.toggle('is-manual', noAccess);
        // 电台的取值是报文来源，不是链路形态，类名口径仍按「有接入」算。
        form.dataset.access = noAccess ? 'none' : (['vendor', 'custom'].includes(value) ? value : 'auto');
    }

    /* ---------------------------------------------------------- 自定义设备编辑器 */

    /**
     * 字段行。协议不同，读写映射的列不同（Modbus 用寄存器，MQTT/HTTP 用主题与路径，
     * 私有 TCP/UDP/串口用帧模板）；列在这里按协议切换，保存时再拼回 access_json。
     */
    function customFieldRow(field, kind) {
        const item = field || {};
        const read = item.read || {};
        const write = item.write || {};
        const types = customFieldTypes();
        const dataType = types.includes(String(item.data_type)) ? String(item.data_type) : 'u16';
        const value = name => esc(item[name] === undefined || item[name] === null ? '' : item[name]);
        let readCols = '';
        let writeCols = '';
        if (kind === 'modbus') {
            readCols = `<input name="field_read_fc" type="number" min="1" max="4" step="1" placeholder="${esc(t('dev.custom.fc'))}" value="${esc(read.fc === undefined ? '' : read.fc)}">
                <input name="field_read_addr" type="number" min="0" max="65535" step="1" placeholder="${esc(t('dev.custom.addr'))}" value="${esc(read.addr === undefined ? '' : read.addr)}">
                <input name="field_read_count" type="number" min="1" max="125" step="1" placeholder="${esc(t('dev.custom.count'))}" value="${esc(read.count === undefined ? '' : read.count)}">`;
            writeCols = `<input name="field_write_fc" type="number" min="5" max="16" step="1" placeholder="${esc(t('dev.custom.writeFc'))}" value="${esc(write.fc === undefined ? '' : write.fc)}">
                <input name="field_write_addr" type="number" min="0" max="65535" step="1" placeholder="${esc(t('dev.custom.addr'))}" value="${esc(write.addr === undefined ? '' : write.addr)}">`;
        } else if (kind === 'mqtt') {
            readCols = `<input name="field_read_topic" placeholder="${esc(t('dev.custom.stateTopic'))}" value="${esc(read.state_topic || '')}">
                <input name="field_read_path" placeholder="${esc(t('dev.custom.jsonPath'))}" value="${esc(read.json_path || '')}">`;
            writeCols = `<input name="field_write_topic" placeholder="${esc(t('dev.custom.commandTopic'))}" value="${esc(write.command_topic || '')}">`;
        } else if (kind === 'http') {
            readCols = `<input name="field_read_path" placeholder="${esc(t('dev.custom.path'))}" value="${esc(read.path || '')}">
                <input name="field_read_json" placeholder="${esc(t('dev.custom.jsonPath'))}" value="${esc(read.json_path || '')}">`;
            writeCols = `<input name="field_write_path" placeholder="${esc(t('dev.custom.path'))}" value="${esc(write.path || '')}">`;
        } else {
            readCols = `<input name="field_read_request" placeholder="${esc(t('dev.custom.readFrame'))}" value="${esc(read.request || read.frame || '')}">
                <input name="field_read_response" placeholder="${esc(t('dev.custom.response'))}" value="${esc(read.response || '')}">`;
            writeCols = `<input name="field_write_frame" placeholder="${esc(t('dev.custom.writeFrame'))}" value="${esc(write.frame || '')}">`;
        }
        const options = types.map(type =>
            `<option value="${esc(type)}"${type === dataType ? ' selected' : ''}>${esc(type)}</option>`).join('');
        // id 的长度上限走后端契约（B2）：`FIELD_ID` 匹配不上是 400，界面写小了就是白白限制。
        const contract = fieldContract();
        const idLen = contract ? ` maxlength="${esc(String(contract.id.maxlength))}"` : '';
        return `<div class="dev-custom-row" data-kind="field">
            <input name="field_id"${idLen} placeholder="id" value="${value('id')}">
            <select name="field_type">${options}</select>
            <input name="field_scale" type="number" step="any" placeholder="${esc(t('dev.custom.scale'))}" value="${value('scale')}">
            <label class="dev-flag"><input class="set-check" type="checkbox" name="field_writable"${item.writable ? ' checked' : ''}>${esc(t('dev.custom.writable'))}</label>
            ${readCols}
            ${writeCols}
            <button class="dev-btn" type="button" data-remove-row="1" title="${esc(t('dev.custom.removeRow'))}">×</button>
        </div>`;
    }

    /** 命令行：绑定最多 8 个字段，这里用「字段列表 + 参数名列表」按序配对。 */
    function customCommandRow(command, kind) {
        const item = command || {};
        const bindings = Array.isArray(item.bindings) ? item.bindings : [];
        const fields = bindings.map(binding => binding.field).filter(Boolean).join(',');
        const args = bindings.map(binding => binding.arg).filter(Boolean).join(',');
        const script = bindings.length && bindings[0].expr ? bindings[0].expr : '';
        /* 界面没有编辑入口的绑定属性（transform.clamp、预设标记）必须原样带回，
         * 否则保存一次就把「1..5」的区间校验和 preset 身份弄丢，后端会 400。 */
        const transforms = bindings.map(binding =>
            binding && binding.transform && typeof binding.transform === 'object' ? binding.transform : null);
        const hidden = `<input type="hidden" name="cmd_transforms" value="${esc(JSON.stringify(transforms))}">` +
            (item.preset ? '<input type="hidden" name="cmd_preset" value="1">' : '');
        const modes = (snapshot && snapshot.access && snapshot.access.command_modes) || ['set', 'pulse', 'hold'];
        const modeOptions = modes.map(mode =>
            `<option value="${esc(mode)}"${mode === (item.mode || 'set') ? ' selected' : ''}>${esc(mode)}</option>`).join('');
        let output = '';
        if (kind === 'mqtt') {
            output = `<input name="cmd_payload" placeholder="${esc(t('dev.custom.payloadTemplate'))}" value="${esc(item.payload_template || '')}">`;
        } else if (kind === 'http') {
            output = `<input name="cmd_method" placeholder="POST" value="${esc(item.method || '')}">
                <input name="cmd_path" placeholder="${esc(t('dev.custom.path'))}" value="${esc(item.path || '')}">
                <input name="cmd_body" placeholder="${esc(t('dev.custom.bodyTemplate'))}" value="${esc(item.body_template || '')}">`;
        } else if (kind === 'stream') {
            output = `<input name="cmd_frame" placeholder="${esc(t('dev.custom.frame'))}" value="${esc(item.frame || '')}">
                <input name="cmd_success" placeholder="${esc(t('dev.custom.successMatch'))}" value="${esc(item.success_match || '')}">`;
        }
        // 命令 id / label 与字段 id / label 共用后端同一份长度上限（B2），页面不写死 32 / 60。
        const contract = fieldContract();
        const idLen = contract ? ` maxlength="${esc(String(contract.id.maxlength))}"` : '';
        const labelLen = contract ? ` maxlength="${esc(String(contract.label.maxlength))}"` : '';
        return `<div class="dev-custom-row" data-kind="command">
            <input name="command_id"${idLen} placeholder="id" value="${esc(item.id || '')}">
            <input name="command_label"${labelLen} placeholder="${esc(t('dev.form.name'))}" value="${esc(item.label || '')}">
            <select name="command_mode">${modeOptions}</select>
            <input name="cmd_bind_fields" placeholder="${esc(t('dev.custom.bindFields'))}" value="${esc(fields)}">
            <input name="cmd_bind_args" placeholder="${esc(t('dev.custom.bindArgs'))}" value="${esc(args)}">
            ${output}
            ${hidden}
            <label class="dev-flag"><input class="set-check" type="checkbox" name="cmd_interlock"${item.interlock ? ' checked' : ''}>${esc(t('dev.custom.interlock'))}</label>
            <input name="command_expr" placeholder="${esc(t('dev.custom.script'))}" value="${esc(script)}">
            <button class="dev-btn" type="button" data-remove-row="1" title="${esc(t('dev.custom.removeRow'))}">×</button>
        </div>`;
    }

    function accessRowsHtml(list, rows, protocol) {
        const kind = protocolKind(protocol);
        const render = rows === 'field' ? customFieldRow : customCommandRow;
        const body = (Array.isArray(list) ? list : []).map(item => render(item, kind)).join('');
        // 末尾永远留一行空行：想加一条就直接往后填，不用先点按钮。
        return `<div class="dev-custom-rows" data-rows="${rows}">${body}${render(null, kind)}</div>`;
    }

    /** 当前选中对象的 key；多选/未选中时没有归属，草稿覆盖一律不生效。 */
    function currentOwnerKey() {
        return selectedKeys.size === 1 ? [...selectedKeys][0] : '';
    }

    /** 取当前选中对象生效的草稿覆盖（协议 / 接入方式 / 接入模式）。 */
    function draftOverlays() {
        if (!draftOverrideOwner || draftOverrideOwner !== currentOwnerKey()) {
            return {kind: '', access: null};
        }
        return {kind: customDraftKindOverride, access: accessDraftOverride};
    }

    /** 写草稿覆盖同时盖上归属，切换选中设备/草稿即自然失效。 */
    function setDraftOverlays(next) {
        draftOverrideOwner = currentOwnerKey();
        customDraftKindOverride = (next && next.kind) || '';
        accessDraftOverride = (next && next.access) || null;
    }

    /**
     * 自定义区当前生效的协议（修问题 5.4 的「弹回」）：
     * 草稿态覆盖 → 库里 access.protocol → 默认值，且一律按快照 protocols 校验。
     * 覆盖值存协议名而非列集；它带归属 key，切换选中设备/草稿后自动失效。
     */
    function customProtocolOf(value) {
        const protocols = customProtocols();
        const stored = String(accessOf(value).protocol || '');
        for (const candidate of [draftOverlays().kind, stored]) {
            if (candidate && protocols.includes(candidate)) return candidate;
        }
        if (protocols.includes('modbus-tcp')) return 'modbus-tcp';
        return protocols[0] || 'modbus-tcp';
    }

    /**
     * 单个连接项控件：键名、标签键、输入类型、必填、上下限、候选值、是否收进「高级」
     * 全部来自 customConnectionFields() 的描述符（§7.1）——原先按 kind 手写的
     * hostField/portField/modbusFields/localFields/topicField/credentialFields/interval
     * 七段字符串分支已全部删除，HTTP 不可能再长出串口项，modbus-rtu 走本机也不会再要 IP。
     */
    function customConnectionControl(field, connection, value, protocol) {
        const current = connection[field.key];
        const name = `name="${esc(field.name)}"`;
        const required = field.required ? ' required' : '';
        const label = esc(t(field.label || 'dev.config.port'));
        const text0 = current === undefined || current === null ? '' : String(current);
        // 地址/端口给可见示例，避免用户把 swr 的上报地址和协议地址混在一起。
        const placeholder = field.key === 'host'
            ? ' placeholder="192.168.1.50"'
            : (field.key === 'port' ? ` placeholder="${esc(portExample(protocol))}"` : '');
        if (field.input === 'checkbox') {
            return `<label class="dev-flag">${label}<input class="set-check" type="checkbox" ${name}${required}${
                current === true || current === 'true' ? ' checked' : ''}></label>`;
        }
        if (field.input === 'via') {
            const local = text0 === 'local';
            return `<label>${label}<select ${name}${required}>
                <option value=""${local ? '' : ' selected'}>${esc(t('dev.custom.viaNetwork'))}</option>
                <option value="local"${local ? ' selected' : ''}>${esc(t('dev.custom.viaLocal'))}</option>
            </select></label>`;
        }
        if (field.input === 'serial_port') {
            return `<label>${label}<select ${name}${required}>${serialPortOptions(text0)}</select></label>`;
        }
        if (field.input === 'select') {
            return `<label>${label}<select ${name}${required}>${(field.options || []).map(item =>
                `<option value="${esc(String(item))}"${String(item) === text0 ? ' selected' : ''}>${esc(String(item))}</option>`).join('')}</select></label>`;
        }
        /* 取值域属性一律来自描述符（B2：服务端 connection_fields），页面不兜底任何数字。
         * 契约缺项时干脆不产出 maxlength/min/max：少一个限制是可见的退化，
         * 编一个上限则是把「界面以为能填」冒充成「后端允许填」。 */
        const maxLen = Number.isFinite(field.maxlength) ? ` maxlength="${esc(String(field.maxlength))}"` : '';
        const numRange = Number.isFinite(field.min) && Number.isFinite(field.max)
            ? ` min="${esc(String(field.min))}" max="${esc(String(field.max))}"` : '';
        if (field.input === 'password') {
            /* 脱敏后回显为空，留空即沿用库里那份（服务端 restoreSecrets 负责还原）。 */
            return `<label>${label}<input type="password" ${name}${required}${maxLen}`
                + ` autocomplete="new-password" placeholder="${esc(value.has_secret && field.secret ? t('dev.custom.secretSaved') : '')}"></label>`;
        }
        if (field.input === 'number') {
            return `<label>${label}<input type="number" ${name}${required}${numRange}${placeholder}`
                + ` step="1" value="${esc(text0)}"></label>`;
        }
        return `<label>${label}<input type="text" ${name}${required}${maxLen}${placeholder}`
            + ` autocomplete="off" value="${esc(text0)}"></label>`;
    }

    /** 端口示例：按协议给常见默认值，仅作 placeholder，不参与取值。 */
    function portExample(protocol) {
        switch (String(protocol || '')) {
            case 'modbus-tcp':
            case 'modbus-rtu': return '502';
            case 'mqtt': return '1883';
            case 'http': return '80';
            case 'serial-server': return '4001';
            case 'tcp':
            case 'udp': return '9000';
            default: return '1-65535';
        }
    }

    /** 连接项按协议 × via 产出；advanced 项收进 .dev-custom-adv 折叠区，核心项留在主区。 */
    function customConnectionParts(protocol, via, connection, value) {
        const core = [];
        const advanced = [];
        for (const field of customConnectionFields(protocol, via, connectionLimits())) {
            (field.advanced ? advanced : core).push(customConnectionControl(field, connection, value, protocol));
        }
        return {
            core: core.join(''),
            advanced: advanced.length
                ? `<details class="dev-custom-adv">
                    <summary>${esc(t('dev.custom.advanced'))}</summary>
                    <div class="dev-grid">${advanced.join('')}</div>
                </details>`
                : ''
        };
    }

    /** 该协议是否有本机串口形态（用它决定要不要给串口探测提示，不再手列协议名）。 */
    function protocolHasSerial(protocol) {
        return customConnectionFields(protocol, 'local', connectionLimits()).some(field => field.key === 'serial_port');
    }

    /**
     * 协议编辑器：连接项 + 字段表 + 命令表。
     * 渲染函数不回写任何模块级状态；传入 state 时（局部重绘）用它承载未保存的输入。
     */
    function customAccessHtml(value, method, state) {
        if (method !== 'custom' || !accessMethodsFor(value.type).includes('custom')) return '';
        const access = accessOf(value);
        const draft = state || {
            protocol: customProtocolOf(value),
            connection: access.connection && typeof access.connection === 'object' ? access.connection : {},
            preset: String(access.preset || ''),
            fields: access.fields,
            commands: access.commands
        };
        const protocol = draft.protocol;
        const kind = protocolKind(protocol);
        // 物理链路切到本地 COM 时 host/port 不在 DOM 里，用 pending 值补回，切回网络仍可见。
        const connection = Object.assign({}, customHiddenConn, draft.connection || {});
        const protocols = customProtocols();
        const presetList = customPresetsFor(value.type);
        const preset = String(draft.preset || '');
        const protocolOptions = protocols.map(item =>
            `<option value="${esc(item)}"${item === protocol ? ' selected' : ''}>${esc(t('dev.protocol.' + item) || item)}</option>`).join('');
        const presetSelect = presetList.length
            ? `<label>${t('dev.custom.preset')}<select name="custom_preset">
                    <option value="">${esc(t('dev.custom.presetNone'))}</option>
                    ${presetList.map(item => `<option value="${esc(item.id)}"${item.id === preset ? ' selected' : ''}>${esc(item.id)}</option>`).join('')}
                </select></label>`
            : '';
        const parts = customConnectionParts(protocol, String(connection.via || ''), connection, value);
        /* MQTT 设备显式 ACK 开关：不勾 = 发出去即完成；勾选 = 等 heartbeat 回执。
         * 预设默认带 ack，所以现场能直接看到它是开着的。关闭时库里只留 ack:false，
         * 原来的 spec 存在 ack_off 里 —— 隐藏字段要回填它，重新勾选才不会退回默认 15s。 */
        /* 新建走官方预设（dx-json-*）时复选框必须默认勾选：预设自身就带
         * heartbeat+msg_id 回执，不勾会让表单提交 ack:false，报文里连 msg_id
         * 都不注入，设备回了 data.ack_msg_id 平台也无从匹配。 */
        const presetSpec = presetList.find(item => item.id === preset) || null;
        const ackSpec = access.ack && typeof access.ack === 'object' ? access.ack
            : (access.ack_off && typeof access.ack_off === 'object' ? access.ack_off : null);
        const ackOn = access.ack === false || access.ack === null
            ? false
            : (!!ackSpec || !!(presetSpec && presetSpec.ack));
        const ackToggle = protocol === 'mqtt'
            ? `<label class="dev-flag"><input class="set-check" type="checkbox" name="custom_ack"${ackOn ? ' checked' : ''}>ACK</label>
               <input type="hidden" name="custom_ack_json" value="${esc(ackSpec ? JSON.stringify(ackSpec) : '')}">`
            : '';
        const probe = value.id
            ? `<button class="dev-btn" type="button" id="devProbeAccess">${esc(t('dev.custom.probe'))}</button><span class="dev-note" id="devProbeResult"></span>`
            : `<span class="dev-note">${esc(t('dev.custom.probeDraft'))}</span>`;
        return `<section class="dev-custom-block" data-protocol="${esc(protocol)}">
            <h4>${t('dev.custom.title')}</h4>
            <div class="dev-grid" data-conn="1">
                <label>${t('dev.custom.protocol')}<select name="custom_protocol">${protocolOptions}</select></label>
                ${presetSelect}
                ${ackToggle}
                ${parts.core}
            </div>
            <p class="dev-note" data-conn="1">${esc(t('dev.custom.minimumHint'))}</p>
            ${parts.advanced}
            ${protocolHasSerial(protocol) ? serialProbeHint() : ''}
            <h4>${t('dev.custom.fields')}</h4>
            <div class="dev-custom-table">
                ${customFieldHeader(kind)}
                ${accessRowsHtml(draft.fields, 'field', protocol)}
            </div>
            <button class="dev-btn" type="button" data-add-row="field">${esc(t('dev.custom.addField'))}</button>
            <h4>${t('dev.custom.commands')}</h4>
            <div class="dev-custom-table">
                ${accessRowsHtml(draft.commands, 'command', protocol)}
            </div>
            <button class="dev-btn" type="button" data-add-row="command">${esc(t('dev.custom.addCommand'))}</button>
            <details class="dev-advanced">
                <summary>${t('dev.custom.advanced')}</summary>
                <p class="dev-note">${esc(t('dev.custom.scriptHint'))}</p>
            </details>
            <div class="dev-candidate-row">${probe}</div>
        </section>`;
    }

    /** 字段表的列名（纯说明，避免用户对着 8 个输入框猜）。 */
    function customFieldHeader(kind) {
        const labels = kind === 'modbus'
            ? ['id', t('dev.custom.dataType'), t('dev.custom.scale'), t('dev.custom.writable'),
                t('dev.custom.readFc'), t('dev.custom.addr'), t('dev.custom.count'),
                t('dev.custom.writeFc'), t('dev.custom.addr'), '']
            : (kind === 'mqtt'
                ? ['id', t('dev.custom.dataType'), t('dev.custom.scale'), t('dev.custom.writable'),
                    t('dev.custom.stateTopic'), t('dev.custom.jsonPath'), t('dev.custom.commandTopic'), '', '']
                : (kind === 'http'
                    ? ['id', t('dev.custom.dataType'), t('dev.custom.scale'), t('dev.custom.writable'),
                        t('dev.custom.path'), t('dev.custom.jsonPath'), t('dev.custom.path'), '', '']
                    : ['id', t('dev.custom.dataType'), t('dev.custom.scale'), t('dev.custom.writable'),
                        t('dev.custom.readFrame'), t('dev.custom.response'), t('dev.custom.writeFrame'), '', '']));
        return `<div class="dev-custom-head">${labels.map(label => `<span>${esc(label)}</span>`).join('')}</div>`;
    }

    function rowValue(row, name) {
        const input = row.querySelector(`[name="${name}"]`);
        return input ? String(input.value || '').trim() : '';
    }

    function collectFieldRow(row, kind) {
        const id = rowValue(row, 'field_id');
        if (!id) return null;
        const field = {id, data_type: rowValue(row, 'field_type') || 'u16', label: id};
        const scale = rowValue(row, 'field_scale');
        if (scale) field.scale = Number(scale);
        const writable = row.querySelector('[name="field_writable"]');
        if (writable && writable.checked) field.writable = true;
        if (kind === 'modbus') {
            const fc = rowValue(row, 'field_read_fc');
            const addr = rowValue(row, 'field_read_addr');
            if (fc && addr) field.read = {fc: Number(fc), addr: Number(addr), count: Number(rowValue(row, 'field_read_count') || 1)};
            const writeFc = rowValue(row, 'field_write_fc');
            const writeAddr = rowValue(row, 'field_write_addr');
            if (writeFc && writeAddr) field.write = {fc: Number(writeFc), addr: Number(writeAddr)};
        } else if (kind === 'mqtt') {
            const topic = rowValue(row, 'field_read_topic');
            const path = rowValue(row, 'field_read_path');
            if (topic || path) {
                field.read = {state_topic: topic || 'heartbeat'};
                if (path) field.read.json_path = path;
            }
            const writeTopic = rowValue(row, 'field_write_topic');
            if (writeTopic) field.write = {command_topic: writeTopic};
        } else if (kind === 'http') {
            const path = rowValue(row, 'field_read_path');
            const jsonPath = rowValue(row, 'field_read_json');
            if (path) field.read = {path};
            if (jsonPath && field.read) field.read.json_path = jsonPath;
            const writePath = rowValue(row, 'field_write_path');
            if (writePath) field.write = {path: writePath};
        } else {
            const request = rowValue(row, 'field_read_request');
            const response = rowValue(row, 'field_read_response');
            if (request) field.read = {request};
            if (response && field.read) field.read.response = response;
            const frame = rowValue(row, 'field_write_frame');
            if (frame) field.write = {frame};
        }
        return field;
    }

    function collectCommandRow(row, kind) {
        const id = rowValue(row, 'command_id');
        if (!id) return null;
        const fieldList = rowValue(row, 'cmd_bind_fields').split(/[,，\s]+/).filter(Boolean);
        const argList = rowValue(row, 'cmd_bind_args').split(/[,，\s]+/).filter(Boolean);
        // 隐藏字段带回界面上没有编辑入口的绑定属性；解析失败就按没有处理。
        let transforms = [];
        try {
            const parsed = JSON.parse(rowValue(row, 'cmd_transforms') || '[]');
            if (Array.isArray(parsed)) transforms = parsed;
        } catch (error) { transforms = []; }
        const command = {
            id,
            label: rowValue(row, 'command_label') || id,
            mode: rowValue(row, 'command_mode') || 'set',
            bindings: fieldList.slice(0, 8).map((field, index) => {
                const binding = argList[index] ? {field, arg: argList[index]}
                    : (field.startsWith('!') ? {field: field.slice(1), value: true} : {field});
                const transform = transforms[index];
                if (transform && typeof transform === 'object') binding.transform = transform;
                return binding;
            })
        };
        if (rowValue(row, 'cmd_preset') === '1') command.preset = true;
        const writeValue = (name, key) => {
            const value = rowValue(row, name);
            if (value) command[key] = value;
        };
        if (kind === 'mqtt') writeValue('cmd_payload', 'payload_template');
        if (kind === 'http') {
            writeValue('cmd_method', 'method');
            writeValue('cmd_path', 'path');
            writeValue('cmd_body', 'body_template');
        }
        if (kind === 'stream') {
            writeValue('cmd_frame', 'frame');
            writeValue('cmd_success', 'success_match');
        }
        const interlock = row.querySelector('[name="cmd_interlock"]');
        if (interlock) command.interlock = !!interlock.checked;
        const script = rowValue(row, 'command_expr');
        if (script && command.bindings.length) command.bindings[0].expr = script;
        return command;
    }

    /**
     * 表单 → access_json：只提交界面上的协议定义，秘钥空值交给服务端沿用。
     * 连接项收集与渲染用**同一份** customConnectionFields(protocol, via) 键集（§7.1），
     * 控件没产出（不在 DOM 里）就完全不提交该键，因此不会拿空串覆盖库里已存的值。
     */
    function customAccessValues(form) {
        const protocolInput = form.querySelector('[name="custom_protocol"]');
        if (!protocolInput || !String(protocolInput.value || '').trim()) return null;
        const protocol = String(protocolInput.value || '').trim();
        const kind = protocolKind(protocol);
        const access = {protocol};
        const preset = form.querySelector('[name="custom_preset"]');
        if (preset && preset.value) access.preset = preset.value;
        const viaInput = form.querySelector('[name="custom_conn_via"]');
        const via = viaInput ? String(viaInput.value || '') : '';
        const descriptors = via
            ? customConnectionFields(protocol, via, connectionLimits())
            : customConnectionFields(protocol, '', connectionLimits())
                .concat(customConnectionFields(protocol, 'local', connectionLimits()));
        const connection = {};
        for (const field of descriptors) {
            const input = form.querySelector(`[name="${field.name}"]`);
            if (!input) continue;
            if (input.type === 'checkbox') {
                if (input.checked) connection[field.key] = true;
                continue;
            }
            const value = String(input.value || '').trim();
            if (value) connection[field.key] = value;
        }
        // 本地 COM 不渲染 host/port，但提交时仍带上 pending，避免保存本地模式时清掉网络地址。
        for (const key of ['host', 'port']) {
            if (!(key in connection) && customHiddenConn[key]) connection[key] = customHiddenConn[key];
        }
        access.connection = connection;
        access.fields = [...form.querySelectorAll('[data-kind="field"]')]
            .map(row => collectFieldRow(row, kind)).filter(Boolean);
        access.commands = [...form.querySelectorAll('[data-kind="command"]')]
            .map(row => collectCommandRow(row, kind)).filter(Boolean);
        /* ACK 开关：不勾提交 false（持久关闭），勾选沿用原对象或让后端套默认值。 */
        const ackBox = form.querySelector('[name="custom_ack"]');
        if (ackBox && protocol === 'mqtt') {
            if (!ackBox.checked) {
                access.ack = false;
            } else {
                let existingAck = null;
                try {
                    existingAck = JSON.parse(String((form.querySelector('[name="custom_ack_json"]') || {}).value || ''));
                } catch (error) { existingAck = null; }
                access.ack = existingAck && typeof existingAck === 'object' ? existingAck : true;
            }
        }
        return access;
    }

    /**
     * 抓当前自定义区的值（局部重绘用）：连接项按控件名收，字段表/命令表按行收。
     * 协议换了列集对不上的行按 §7 丢弃，退回库里那份，不做跨协议的假映射。
     */
    function captureCustomState(form, oldProtocol) {
        const oldKind = protocolKind(oldProtocol);
        const access = accessOf(selectedValue());
        const protocolInput = form.querySelector('[name="custom_protocol"]');
        const state = {
            protocol: String((protocolInput && protocolInput.value) || oldProtocol),
            connection: {},
            preset: String((form.querySelector('[name="custom_preset"]') || {}).value || ''),
            fields: [],
            commands: []
        };
        for (const el of form.querySelectorAll('[name^="custom_conn_"]')) {
            const key = el.name.replace(/^custom_conn_/, '');
            state.connection[key] = el.type === 'checkbox' ? el.checked : String(el.value || '');
        }
        const sameKind = protocolKind(state.protocol) === oldKind;
        state.fields = sameKind
            ? [...form.querySelectorAll('[data-kind="field"]')].map(row => collectFieldRow(row, oldKind)).filter(Boolean)
            : access.fields;
        state.commands = sameKind
            ? [...form.querySelectorAll('[data-kind="command"]')].map(row => collectCommandRow(row, oldKind)).filter(Boolean)
            : access.commands;
        return state;
    }

    /**
     * 切物理链路前先把 host/port 收进 pending：本地 COM 分支不渲染这两个控件，
     * 不先采集的话切回网络只能拿到空串（问题：地址/端口被清空）。
     */
    function captureCustomHiddenConnection(form) {
        if (!form) return;
        for (const key of ['host', 'port']) {
            const input = form.querySelector(`[name="custom_conn_${key}"]`);
            if (input) customHiddenConn[key] = String(input.value || '');
        }
    }

    /**
     * 换协议 / 换物理链路只重画 .dev-custom-block 内部（问题 5.4）：
     * 不调用 renderInspector()，因此波段、端口、连线、台账与表单滚动位置都不动；
     * 重画前先 captureCustomState，重画后同名控件的值由描述符渲染时回填。
     */
    function repaintCustomBlock(form) {
        const block = form ? form.querySelector('.dev-custom-block') : null;
        const value = selectedValue();
        if (!block || !value) return;
        captureCustomHiddenConnection(form);
        const oldProtocol = String(block.dataset.protocol || customProtocolOf(value));
        const state = captureCustomState(form, oldProtocol);
        Object.assign(state.connection, customHiddenConn);
        setDraftOverlays({kind: state.protocol, access: draftOverlays().access});
        const holder = document.createElement('div');
        holder.innerHTML = customAccessHtml(value, 'custom', state);
        const fresh = holder.querySelector('.dev-custom-block');
        if (fresh) block.replaceWith(fresh);
        applyAccessState(form);
    }

    /** 新增一行：直接复制一份空行模板，不需要先点“添加”再填。 */
    function appendCustomRow(button) {
        const form = button.form;
        const kind = String(button.dataset.addRow || '');
        if (!form) return;
        const box = form.querySelector(`[data-rows="${kind}"]`);
        if (!box) return;
        // 列集由这一行所属的协议决定，不读任何模块级状态。
        const block = form.querySelector('.dev-custom-block');
        const protocolInput = form.querySelector('[name="custom_protocol"]');
        const protocol = String((protocolInput && protocolInput.value) || (block && block.dataset.protocol) || '');
        const rowKind = protocolKind(protocol);
        box.insertAdjacentHTML('beforeend', kind === 'field'
            ? customFieldRow(null, rowKind)
            : customCommandRow(null, rowKind));
        formDirty = true;
    }

    function formHtml() {
        const value = selectedValue();
        if (!value) return '';
        const key = selectedKeys.size === 1 ? [...selectedKeys][0] : '';
        const isDraft = !!draftByKey(key);
        const bands = BAND_TYPES.includes(value.type) ? bandPicker(value) : '';
        /* 独立列字段（name/parent_id/bands/install_offset_deg/travel_timeout_sec/notes）
         * 一律按共享矩阵 COL_FIELDS 的 showFor 决定是否产出控件（B3）：
         * 此前 offset 写死 `type === 'antenna'`、travel 写死本地 TRAVEL_TYPES，
         * 与后端 model.js 的 OFFSET_TYPES/TRAVEL_TYPES 各存一份、无对账。 */
        const offset = OFFSET_TYPES.includes(value.type)
            ? `<label>${t('dev.form.offset')}<input name="install_offset_deg" type="number" min="0" max="359" step="1" value="${esc(value.install_offset_deg || 0)}"></label>`
            : '';
        const travel = TRAVEL_TYPES.includes(value.type)
            ? `<label>${t('dev.form.travel')}<input name="travel_timeout_sec" type="number" min="5" max="3600" step="1" value="${esc(value.travel_timeout_sec || 120)}"></label>`
            : '';
        const methods = accessMethodsFor(value.type);
        // 草稿覆盖优先：刚改过下拉但还没保存时，重画要按界面上的值渲染。
        const method = effectiveMethod(value);
        const noAccess = method === 'none';
        /* 接入方式只有一个下拉（R1），三选：不接入 / 原厂协议 / 自定义设备；
         * 电台在同一位置出四选（N1MM / HRD / DXLog / TR4W 报文，R6），不再另出一个
         * 「日志软件来源」的同义控件——两个控件表达同一件事是多余的。
         * 这里不再产出「自动/手动」：v0.4.11 那个叫「接入方式（自动/手动）」的下拉里，
         * 手动 == 今天的「不接入」，所以 access_mode 完全由接入方式在服务端派生
         * （none→manual，其余→auto），界面上多一个控件只会让人以为两者可以独立选。 */
        const methodSelect = methods.length
            ? `<label>${t('dev.form.accessMethod')}<select name="access_method">${
                methods.map(item => `<option value="${esc(item)}"${item === method ? ' selected' : ''}>${esc(accessMethodLabel(item))}</option>`).join('')
            }</select></label>` : '';
        /* 库里残留的越界接入方式（例如 swr/tower 的 vendor）由矩阵回落，界面必须说明这不是用户选的。 */
        const staleMethod = accessMethodStale(value)
            ? `<p class="dev-note dev-warn">${esc(t('dev.access.noVendorCatalog'))}</p>` : '';
        /* 不接入 = 系统不建链路、不轮询、不下发、不收上报，与旧的「手动」同一套字段收起规则；
         * 门控与 `mode` 都只由接入方式派生，取值必须来自下拉（含草稿覆盖），
         * 不能读 `value.access_mode`，否则改下拉重绘后分组已收起而控件值还留在 DOM 里。 */
        const manual = noAccess;
        // 门控上下文交给 configFields / customAccessHtml：分组不成立就根本不产出 DOM（§2）。
        const ctx = {type: value.type, method};
        /* 不接入时 §8.2 只保留名称/波段/偏移/超时与电台席位：
         * config 区（品牌、型号、协议、地址、端口、通道等）整段不产出。 */
        return `<form id="devFormEl" class="dev-form${manual ? ' is-manual' : ''}${noAccess ? ' is-noaccess' : ''}" data-dev-id="${esc(isDraft ? '' : value.id)}" data-draft="${isDraft ? '1' : '0'}" data-access="${esc(noAccess ? 'none' : (['vendor', 'custom'].includes(method) ? method : 'auto'))}">
            <h3>${t(isDraft ? 'dev.form.new' : 'dev.form.edit')}</h3>
            <div class="dev-form-type"><span class="dev-node-badge">${esc(TYPE_BADGE[value.type] || 'O')}</span>${esc(typeLabel(value.type))}</div>
            <div class="dev-grid">
                <label>${t('dev.form.name')}<input name="name" maxlength="60" required value="${esc(value.name)}"></label>
                ${methodSelect}
                ${noAccess ? '' : configFields(value, ctx)}
                ${bands}
                ${offset}
                ${travel}
            </div>
            ${customAccessHtml(value, method)}
            ${staleMethod}
            <p class="dev-form-error hidden" id="devFormError"></p>
            <div class="dev-form-actions">
                <button class="dev-btn primary" type="submit">${t('save')}</button>
                ${isDraft ? '' : `<button class="dev-btn danger" type="button" id="devDelete">${t('dev.delete')}</button>`}
            </div>
        </form>`;
    }

    function paletteHtml() {
        return PALETTE_TYPES.map(type => `<div class="dev-palette-item" draggable="true" role="button" tabindex="0" data-type="${esc(type)}">
            <span class="dev-node-badge">${esc(TYPE_BADGE[type] || 'O')}</span>
            <span>${esc(typeLabel(type))}</span>
        </div>`).join('');
    }

    function txPaletteHtml() {
        const view = snapshot.tx;
        const head = view.state === 'none'
            ? `<p class="dev-empty">${t('dev.tx.none')}</p>`
            : `<p class="dev-note">${esc(view.current ? view.current.name : t('dev.tx.interrupted'))}</p>`;
        const rows = view.sources.map(source => `<div class="dev-palette-tx-row">
            <span class="dev-dot dev-dot-${source.health === 'ok' ? 'online' : (source.health === 'stale' ? 'unknown' : 'offline')}"></span>
            <span class="dev-palette-tx-name">${esc(source.name)}</span>
            <span class="dev-chip">${t(source.origin === 'internal' ? ORIGIN_KEYS.internal : ORIGIN_KEYS.external)}</span>
            <span class="dev-chip">${source.priority}</span>
        </div>`).join('');
        return head + rows;
    }

    function commandSeatOptions() {
        const seats = seatsView().seats;
        if (!seats.length) return '<option value="">—</option>';
        if (!commandSeat || !seats.some(seat => seat.seat === commandSeat)) {
            const online = seats.find(seat => seat.online);
            commandSeat = online ? online.seat : seats[0].seat;
        }
        return seats.map(seat => `<option value="${esc(seat.seat)}"${seat.seat === commandSeat ? ' selected' : ''}>${esc(seat.seat)}</option>`).join('');
    }

    function controlHtml(device, method) {
        if (!device || !['rotator', 'matrix', 'switch', 'tower', 'amp'].includes(device.type)) return '';
        /* 不接入的设备没有可下发的链路，控制面板整块不渲染（§8.2 / §8.5）。 */
        const effective = method === undefined ? effectiveMethod(device) : String(method || '');
        if (effective === 'none') return '';
        const status = '<p class="dev-ctrl-status" id="devCtrlStatus"></p>';
        const error = '<p class="dev-form-error hidden" id="devCtrlError"></p>';
        const seat = `<label>${t('dev.control.seat')}<select id="devCtrlSeat">${commandSeatOptions()}</select></label>`;
        /* 手动设备的按钮照常可点：点下去不是“下发给设备”，而是把人工操作
         * 登记为已生效，服务端直接写状态并广播给所有席位，所以不置灰。 */
        /* 手动 == 接入方式「不接入」。真值源是 access_method，access_mode 只是它在服务端的
         * 派生列；接入方式还没回填（''）的存量行退回读 access_mode，与 access.isManual() 同口径。 */
        const manual = device.access_method ? deriveAccessMode(device.access_method) === 'manual'
            : device.access_mode === 'manual';
        const manualHint = manual
            ? `<p class="dev-note dev-warn">${esc(t('dev.control.manualHint'))}</p>` : '';
        /* 自定义设备：命令表决定按钮，参数名就是命令绑定里的 arg（§7.1）。
         * 预设（官方 JSON 协议）走的是同一条渲染路径，不另开面板。 */
        const accessSpec = accessOf(device);
        const customCommands = Array.isArray(accessSpec.commands) ? accessSpec.commands : [];
        if (device.access_method === 'custom' && accessSpec.protocol) {
            const runtime = (snapshot.customs && snapshot.customs[device.id]) || null;
            const valueLine = runtime && runtime.values && Object.keys(runtime.values).length
                ? `<p class="dev-note">${esc(customValuesText(runtime))}</p>` : '';
            const stateLine = runtime && runtime.last_error
                ? `<p class="dev-note dev-warn">${esc(t(runtime.stale ? 'dev.custom.staleHint' : 'dev.custom.errorHint',
                    {reason: runtime.last_error}))}</p>` : '';
            if (!customCommands.length) {
                return `<h3>${t('dev.control.title')}</h3>${status}${valueLine}${stateLine}
                    <p class="dev-note">${esc(t('dev.custom.noCommands'))}</p>
                    <div class="dev-ctrl-row">${seat}</div>${manualHint}${error}`;
            }
            const rows = customCommands.map(command => {
                const args = [...new Set((command.bindings || [])
                    .map(binding => binding.arg).filter(Boolean))];
                const inputs = args.map(arg =>
                    `<label>${esc(arg)}<input data-custom-arg="${esc(arg)}" maxlength="32"></label>`).join('');
                return `<div class="dev-ctrl-row">${inputs}
                    <button class="dev-btn${command.mode === 'hold' ? '' : ' primary'}" type="button" data-custom-cmd="${esc(command.id)}">${esc(command.label || command.id)}</button>
                </div>`;
            }).join('');
            return `<h3>${t('dev.control.title')}</h3>${status}${valueLine}${stateLine}${rows}
                <div class="dev-ctrl-row">${seat}</div>
                <p class="dev-note">${esc(t('dev.custom.controlHint'))}</p>${manualHint}${error}`;
        }
        if (device.type === 'rotator') {
            return `<h3>${t('dev.control.title')}</h3>${status}
                <div class="dev-ctrl-row">
                    <label>${t('dev.control.target')}<input id="devCtrlAzimuth" type="number" min="0" max="360" step="1" inputmode="numeric"></label>
                    <button class="dev-btn primary" type="button" data-cmd="rotate">${t('dev.control.rotate')}</button>
                    <button class="dev-btn" type="button" data-cmd="stop">${t('dev.control.stop')}</button>
                </div>
                <div class="dev-ctrl-row">${seat}</div>${manualHint}${error}`;
        }
        if (device.type === 'matrix' || device.type === 'switch') {
            const definition = switchDefinitionFor(device.type, device.config);
            // 手动切换器的通路以人的确认为准，界面上就是“已确认”那一份，不再标成只写。
            const readback = manual || !!(definition && definition.readback);
            const controllable = manual || !definition || definition.control !== false;
            const portHint = device.type === 'switch' ? t('dev.control.switchHint') : t('dev.control.matrixHint');
            const stateHint = !controllable ? t('dev.switch.readOnlyHint')
                : readback ? t('dev.switch.readbackHint') : t('dev.switch.writeOnlyHint');
            const protocolHint = definition && definition.protocol_verified === false
                ? `<p class="dev-note dev-warn">${esc(t('dev.switch.protocolUnverifiedHint'))}</p>` : '';
            const label = readback ? t('dev.control.select') : t('dev.control.selectWriteOnly');
            return `<h3>${t('dev.control.title')}</h3>${status}
                <div class="dev-ctrl-row">
                    <label>${t('dev.control.port')}<input id="devCtrlPort" maxlength="32" placeholder="in"></label>
                    <label>${t('dev.control.outlet')}<input id="devCtrlOutlet" maxlength="32" placeholder="ant1"></label>
                    <button class="dev-btn primary" type="button" data-cmd="select"${controllable ? '' : ' disabled'}>${esc(label)}</button>
                </div>
                <div class="dev-ctrl-row">${seat}</div>
                <p class="dev-note">${esc(portHint)}</p>
                <p class="dev-note">${esc(stateHint)}</p>${manualHint}${protocolHint}${error}`;
        }
        if (device.type === 'amp') {
            const definition = ampDefinitionFor(device.config);
            // 可控制项由型号描述表给出；未选型号时用通用定义（常规操作，不含校准）。
            const buttons = ((definition && definition.controls) || []).map(control =>
                `<button class="dev-btn${control.primary ? ' primary' : ''}" type="button" data-cmd="amp_set"
                    data-amp="${esc(control.action)}" data-amp-delta="${esc(JSON.stringify(control.delta || {}))}">${esc(t(control.label))}</button>`).join('');
            return `<h3>${t('dev.control.title')}</h3>${status}
                <div class="dev-ctrl-row">${buttons}</div>
                <div class="dev-ctrl-row">${seat}</div>
                <p class="dev-note">${esc(t('dev.amp.controlHint'))}</p>${manualHint}${error}`;
        }
        return `<h3>${t('dev.control.title')}</h3>${status}
            <div class="dev-ctrl-row">
                <button class="dev-btn" type="button" data-tower="up">${t('dev.control.up')}</button>
                <button class="dev-btn" type="button" data-tower="down">${t('dev.control.down')}</button>
            </div>
            <div class="dev-ctrl-row">${seat}</div>
            <p class="dev-note">${t('dev.control.holdHint')}</p>${manualHint}${error}`;
    }

    function updateControlStatus(device) {
        const box = $('#devCtrlStatus');
        if (!box) return;
        const parts = [];
        const status = deviceStatus(device.id);
        parts.push(statusText(status));
        /* 自定义设备的读数与在线状态来自 customs 运行态：在线/陈旧/最近错误各一句，
         * 断了也显示最后一次值（服务端保留旧值，不把面板清空）。 */
        const custom = snapshot.customs && snapshot.customs[device.id];
        if (custom) {
            /* 状态行已经写了在线/未回读/通信中断时，不再并排补一句
             * 「在线」/「离线」：同一条状态说两遍，还会出现「在线 · 离线」。
             * 只有状态行本身没有线路结论（未知/无状态源）时才补。 */
            const covered = status.state === 'online' || status.state === 'unverified' ||
                status.state === 'offline' || status.state === 'awaiting';
            if (!covered) parts.push(t(custom.online ? 'dev.custom.online' : 'dev.custom.offline'));
            if (custom.stale) parts.push(t('dev.custom.stale'));
            if (custom.last_error) parts.push(t('dev.custom.errorShort', {reason: custom.last_error}));
            if (custom.values && Object.keys(custom.values).length) parts.push(customValuesText(custom));
        }
        if (device.type === 'rotator') {
            const rotator = (snapshot.rotators && snapshot.rotators[device.id]) || {};
            parts.push(t('dev.rotator.physical', {deg: rotator.physical_azimuth === null || rotator.physical_azimuth === undefined ? '—' : rotator.physical_azimuth}));
            parts.push(t('dev.rotator.target', {deg: rotator.target_azimuth === null || rotator.target_azimuth === undefined ? '—' : rotator.target_azimuth}));
            parts.push(t(MOTION_KEYS[rotator.motion_state] || MOTION_KEYS.unknown));
            parts.push(t('dev.control.lastCommander', {name: rotator.last_commander || '—'}));
        }
        if (device.type === 'amp') {
            const amp = (status && status.amp) || {};
            for (const item of ampStatusItems(device.config, false)) {
                const text = ampItemText(item, amp);
                if (text) parts.push(text);
            }
            if (amp.command_pending) {
                parts.push(t('dev.amp.commandPending', {action: amp.command_pending}));
            }
            if (amp.protocol === 'binary-legacy') {
                parts.push(t('dev.amp.protocolUnverified'));
            }
            if (amp.temperature_calibrated === false && amp.current_temperature_raw !== null &&
                amp.current_temperature_raw !== undefined) {
                parts.push(t('dev.amp.tempUncalibrated'));
            }
        }
        if (device.type === 'switch' || device.type === 'matrix') {
            const view = (snapshot.switches && snapshot.switches[device.id]) || null;
            if (view) {
                parts.push(t('dev.switch.state') + ' ' + t(SWITCH_STATE_KEYS[view.state] || SWITCH_STATE_KEYS.unknown));
                if (view.protocol_verified === false) {
                    parts.push(t('dev.switch.protocolUnverified'));
                }
                if (view.verified && view.ports) {
                    const ports = Object.keys(view.ports).map(port => port + '→' + view.ports[port]).join(' ');
                    if (ports) parts.push(t('dev.switch.verifiedPorts') + ' ' + ports);
                } else if (view.commanded) {
                    const ports = Object.keys(view.commanded).map(port => port + '→' + view.commanded[port]).join(' ');
                    if (ports) parts.push(t('dev.switch.commandedPorts') + ' ' + ports);
                }
                if (view.last_readback) parts.push(t('dev.switch.lastReadback', {ts: view.last_readback}));
                if (view.stale) parts.push(t('dev.switch.stale'));
                const mapping = view.antenna_bands || {};
                parts.push(t('dev.switch.mappingSource') + ' ' +
                    t(SWITCH_SOURCE_KEYS[mapping.source] || SWITCH_SOURCE_KEYS.none));
                const portKeys = Object.keys(mapping.ports || {});
                if (portKeys.length) {
                    parts.push(t('dev.switch.portMapping'));
                    for (const key of portKeys) {
                        const item = mapping.ports[key];
                        const bands = (item.bands || []).join('/') || '—';
                        parts.push(key + ': ' + t(SWITCH_SOURCE_KEYS[item.source] ||
                            SWITCH_SOURCE_KEYS.none) + ' ' + bands);
                    }
                }
                for (const conflict of mapping.conflicts || []) {
                    const names = (conflict.antennas || []).map(antenna => antenna.name || antenna.id)
                        .filter(Boolean).join('、');
                    parts.push(t('dev.switch.conflictDetail', {
                        port: conflict.port,
                        antennas: names || '—',
                        topology: (conflict.topology_bands || []).join('/') || '—',
                        manual: (conflict.manual_bands || []).join('/') || '—'
                    }));
                }
                if (view.error) parts.push(errorText(view.error));
            }
        }
        const control = snapshot.controls && snapshot.controls[device.id];
        if (control && control.lease) parts.push(t('dev.control.lease', {seat: control.lease.seat}));
        if (control && control.ports) {
            const ports = Object.keys(control.ports).map(port => port + '→' + control.ports[port]).join(' ');
            if (ports) parts.push(ports);
        }
        box.textContent = parts.join(' · ');
    }

    function renderControl() {
        const container = $('#devControl');
        if (!container) return;
        const value = selectedValue();
        if (!value || isDraftKey([...selectedKeys][0] || '')) {
            container.innerHTML = selectedKeys.size === 1 ? `<p class="dev-empty">${t('dev.control.draft')}</p>` : '';
            ctrlSignature = null;
            return;
        }
        // 面板按接入方式重画；接入方式是它的派生列，存量未回填的行还要靠 access_mode 兜底，
        // 所以两列都进签名，避免服务端派生后按钮区停在旧口径。
        const method = effectiveMethod(value);
        const signature = [value.id, value.type, method,
            value.access_method || '', value.access_mode || 'auto',
            (value.config && value.config.brand) || '', (value.config && value.config.model) || ''].join('|');
        if (signature !== ctrlSignature) {
            container.innerHTML = controlHtml(value, method);
            ctrlSignature = signature;
        }
        updateControlStatus(value);
    }

    function showCtrlError(text) {
        const box = $('#devCtrlError');
        if (!box) return;
        box.textContent = text;
        box.classList.remove('hidden');
    }

    /** 自定义设备的当前读数摘要：`字段=值`，按字段表顺序拼一行。 */
    function customValuesText(runtime) {
        const values = (runtime && runtime.values) || {};
        return Object.keys(values).map(key => {
            const value = values[key];
            // ports 之类的 JSON 字段是对象，直接拼会显示 [object Object]。
            const shown = value && typeof value === 'object' ? JSON.stringify(value) : value;
            return key + '=' + shown;
        }).join('  ');
    }

    /** 保存前测试连接（§7.6）：只读探测，不改库、不算控制动作。 */
    async function probeCustomAccess(button) {
        const form = button && button.form;
        const value = selectedValue();
        const output = $('#devProbeResult');
        if (!form || !value || !value.id || !output) return;
        const access = customAccessValues(form) || {};
        output.textContent = t('dev.custom.probing');
        try {
            const result = await sendDeviceCommand(value.id, {
                command: 'probe-access',
                protocol: access.protocol,
                connection: access.connection,
                access
            }, {seat: commandSeat || undefined});
            output.textContent = result && result.ok
                ? t('dev.custom.probeOk', {ms: result.latency_ms === undefined ? '—' : result.latency_ms})
                : t('dev.custom.probeFail', {reason: (result && (result.error || result.detail)) || 'generic'});
        } catch (error) {
            const body = error && error.body;
            output.textContent = t('dev.custom.probeFail', {reason: (body && (body.error || 'generic')) || 'generic'});
        }
    }

    async function sendCommand(device, command) {
        const box = $('#devCtrlError');
        if (box) {
            box.textContent = '';
            box.classList.add('hidden');
        }
        if (!commandSeat) {
            showCtrlError(t('dev.error.seat-required'));
            return;
        }
        try {
            const result = await sendDeviceCommand(device.id, command, {seat: commandSeat});
            if (!result || !result.ok) {
                showCtrlError(errorText(result && result.error ? result.error : 'generic'));
                return;
            }
            await refresh({force: true});
        } catch (error) {
            const body = error && error.body;
            showCtrlError(errorText(body && body.error ? body.error : 'generic', {owner: body && body.owner}));
        }
    }

    function startTower(device, direction) {
        if (towerTimer) clearInterval(towerTimer);
        towerHoldDevice = device;
        towerDirection = direction;
        void sendCommand(device, {command: 'tower_hold', direction});
        // 按住期间每 500ms 续一次心跳，服务端 1500ms 收不到就释放。
        towerTimer = setInterval(() => {
            const current = towerHoldDevice;
            if (!current || towerDirection !== direction) {
                stopTower();
                return;
            }
            void sendCommand(current, {command: 'tower_hold', direction});
        }, 500);
    }

    function stopTower() {
        if (towerTimer) {
            clearInterval(towerTimer);
            towerTimer = null;
        }
        towerDirection = null;
        const device = towerHoldDevice;
        towerHoldDevice = null;
        if (device) void sendCommand(device, {command: 'tower_release'});
    }

    function clearPendingForm() {
        pendingForm = null;
        pendingFormOwner = '';
    }

    /** 切换接入方式前抓取当前表单：按字段名合并，保留上一次切换时被折叠掉的字段。 */
    function capturePendingForm(form) {
        if (!form) return;
        pendingForm = mergeFormValues(pendingForm, readFormValues(form));
        pendingFormOwner = currentOwnerKey();
    }

    /** 重绘后回填仍存在的字段；切换了选中对象则直接丢弃上一台的 pendingForm。 */
    function restorePendingForm(form) {
        if (!pendingForm) return 0;
        if (pendingFormOwner !== currentOwnerKey()) {
            clearPendingForm();
            return 0;
        }
        return writeFormValues(form, pendingForm);
    }

    function renderInspector() {
        const value = selectedValue();
        const preserving = !value && keepSelectionId &&
            selectedKeys.size === 1 && [...selectedKeys][0] === keepSelectionId;
        const title = $('#devInspectorTitle');
        const shownName = value && titleOverride && value.id === titleOverride.id ? titleOverride.name : (value ? value.name : '');
        if (title && !preserving) title.textContent = shownName || t('dev.inspector.title');
        const formBox = $('#devForm');
        if (!formBox) return;
        if (!value) {
            /* 刚保存的设备还没进入这一份快照时，保留原表单，避免轮询把面板闪成「未选中」；
             * 下一份快照带上它后再正常重建。 */
            if (preserving) {
                renderControl();
                return;
            }
            formBox.innerHTML = selectedKeys.size > 1
                ? `<p class="dev-empty">${t('dev.inspector.multi', {n: selectedKeys.size})}</p>` +
                    `<p class="dev-note">${t('dev.inspector.deleteHint')}</p>`
                : `<p class="dev-empty">${t('dev.inspector.none')}</p>` +
                    `<p class="dev-note">${t('dev.inspector.deleteHint')}</p>`;
            formSignature = null;
            clearPendingForm();
            renderControl();
            return;
        }
        const signature = [value.id || 'draft', value.type, value.access_method || ''].join('|');
        if (!formDirty && signature !== formSignature) {
            const owner = selectedKeys.size === 1 ? [...selectedKeys][0] : '';
            if (owner !== customHiddenOwner) {
                customHiddenOwner = owner;
                customHiddenConn = {};
            }
            formBox.innerHTML = formHtml();
            // 已保存设备即使当前是本地 COM，也要把库里的 host/port 记下来，切回网络时才能回填。
            const access = accessOf(value);
            if (access && access.connection && typeof access.connection === 'object') {
                for (const key of ['host', 'port']) {
                    if (access.connection[key] !== undefined && access.connection[key] !== null) {
                        customHiddenConn[key] = String(access.connection[key]);
                    }
                }
            }
            // 表单换成另一台设备了，上一台的发现结果不再有落脚点。
            camFound = [];
            formSignature = signature;
            // §8.3：重绘后先回填切换前的未保存值，再做类型相关的候选/型号刷新。
            const restored = restorePendingForm(formBox);
            if (restored) formDirty = true;
            if (value.type === 'radio') {
                // 先用缓存渲染，再异步刷新候选；下拉改由服务端候选集驱动。
                refreshCandidateControls();
                void loadCandidates(false);
            } else if (restored) {
                // 品牌/型号也是未保存值：按回填后的选择重算型号字段，地址/凭据随同名控件保留。
                const method = effectiveMethod(value);
                if (method === 'vendor') {
                    if (value.type === 'amp') refreshAmpConfigFields();
                    else if (value.type === 'rotator') refreshRotatorConfigFields();
                    else if (value.type === 'switch' || value.type === 'matrix') refreshSwitchConfigFields();
                }
            }
        }
        applyRotatorLocalState(formBox);
        renderControl();
    }

    function render() {
        const saveAll = $('#devSaveAll');
        if (saveAll) saveAll.hidden = !drafts.length;
        if (!snapshot) {
            $('#devSummary').textContent = '';
            $('#devNodes').innerHTML = '';
            $('#devWires').innerHTML = '';
            canvasSignature = null;
            wiresSignature = null;
            $('#devCanvasEmpty')?.classList.remove('hidden');
            $('#devForm').innerHTML = `<p class="dev-empty">${t('dev.error.generic')}</p>`;
            $('#devControl').innerHTML = '';
            $('#devInspectorTitle').textContent = t('dev.inspector.title');
            $('#devTxPalette').innerHTML = '';
            formSignature = null;
            ctrlSignature = null;
            return;
        }
        const seats = seatsView().seats;
        // 页头统计只算在线席位；「已配置席位」是属性面板下拉的口径，两者分开说。
        const onlineSeats = seats.filter(seat => seat.online).length;
        $('#devSummary').textContent = t('dev.summaryOnline', {
            devices: snapshot.devices.length,
            seats: onlineSeats,
            antennas: snapshot.ownership.antennas.length
        }) + ' · ' + t('dev.hint.canvas');
        const warnings = (rfView().warnings || []).map(rfWarningText).filter(Boolean);
        // 弱网降级:仍展示上一份快照,但明确告知"非实时",而不是假装一切正常。
        if (stale && snapshot) warnings.unshift(t('dev.hint.stale'));
        $('#devHint').textContent = warnings.length ? warnings.join(' · ') : t('dev.hint.server');
        renderPalette();
        renderCanvas();
        renderInspector();
        $('#devTxPalette').innerHTML = txPaletteHtml();
    }

    function renderPalette() {
        const box = $('#devPalette');
        if (box) box.innerHTML = paletteHtml();
    }

    function applyLayouts(snapshotData) {
        if (!localLayout) return;
        for (const id of Object.keys(localLayout)) {
            const device = snapshotData.devices.find(item => item.id === id);
            const local = localLayout[id];
            if (!device) {
                delete localLayout[id];
                continue;
            }
            if (device.layout_saved && device.layout && device.layout.x === local.x && device.layout.y === local.y) {
                delete localLayout[id];
            }
        }
        if (!Object.keys(localLayout).length) localLayout = null;
    }

    // options.scheduled：来自定时器轮询,受失败退避约束;其它调用(写入后/WS/手动/进页)总是尝试。
    // options.force：连接被卡住(busy)时也记待补刷新,结算后立即再取一次,保证 WS 通知的实时性。
    async function refresh(options) {
        const scheduled = !!options && options.scheduled === true;
        const force = !!options && options.force === true;
        if (dragging || wiring || rfWiring || ctlWiring || marquee) return;
        if (busy) {
            if (force) pendingForce = true;
            return;
        }
        if (scheduled && nextPollAt > Date.now()) return;
        busy = true;
        try {
            const data = await getDevicesSnapshot({timeoutMs: POLL_TIMEOUT_MS});
            const next = data && data.ok ? data : null;
            if (!next) throw new Error('invalid snapshot');
            snapshot = next;
            applyLayouts(snapshot);
            const seats = snapshot.ownership.seats;
            if (commandSeat && !seats.some(seat => seat.seat === commandSeat)) commandSeat = null;
            for (const key of [...selectedKeys]) {
                if (!isDraftKey(key) && !deviceById(key) && key !== keepSelectionId) selectedKeys.delete(key);
            }
            // 新快照已经带上刚保存的设备，保护可以解除；名称追上后标题覆盖也解除。
            if (keepSelectionId && deviceById(keepSelectionId)) keepSelectionId = '';
            if (titleOverride) {
                const saved = deviceById(titleOverride.id);
                if (saved && saved.name === titleOverride.name) titleOverride = null;
            }
            pruneDraftLinks();
            if (stale || pollFailures) { stale = false; pollFailures = 0; }
            nextPollAt = 0;
            render();
        } catch (error) {
            // 读取失败/超时:保留上一份快照,只把页面标记为降级,绝不清空画布——
            // 否则一次弱网抖动就会让已保存设备与刚拖出的草稿一起闪没。
            // 定时轮询按连续失败次数指数退避(封顶 POLL_MAX_BACKOFF_MS),降低连接占用;
            // 设备配置变更仍由 WS 的 devices 事件以 refresh({force:true}) 即时补刷,实时性不受影响。
            pollFailures += 1;
            stale = true;
            nextPollAt = Date.now() + Math.min(POLL_MAX_BACKOFF_MS, POLL_MS * (2 ** Math.min(pollFailures, 3)));
            render();
        } finally {
            busy = false;
            if (pendingForce) {
                pendingForce = false;
                void refresh({force: true});
            }
        }
    }

    function checkedBands(form) {
        return [...form.querySelectorAll('input[name="bands"]:checked')].map(input => input.value);
    }

    function formValues(form) {
        const data = new FormData(form);
        const value = selectedValue();
        const type = value ? value.type : '';
        // 没有接入方式选择器的类型（电台/无源/摄像头/串口服务器）不提交该键，
        // 服务端按 existing 沿用，避免一次改名把已回填的来源或 none 冲掉。
        const method = data.get('access_method') === null ? '' : String(data.get('access_method') || '');
        const device = {type, name: String(data.get('name') || '')};
        /* 属性面板不再产出备注控件：控件缺失时不提交该键，服务端沿用库里的备注，
         * 避免一次保存把已有备注清空。 */
        const notes = readInput(data, 'notes');
        if (notes !== null) device.notes = notes;
        /* 界面不再提交 access_mode：它由服务端按接入方式派生（none→manual，其余→auto）。
         * 电台的 access_method 就是报文来源（四选），与控件同名，直接沿用。 */
        if (method) device.access_method = method;
        if (form.dataset.devId) device.id = form.dataset.devId;
        /* 电台的身份字段写在 access_json 里（§3.2 C）：身份决定席位自动绑定，
         * config 里只保留既有兼容键。 */
        if (type === 'radio') {
            /* 身份字段写进 access_json.identity（§4 双真值源消除）：computer / model
             * 对应 identity.computer / identity.radio_name；控件没产出就不提交该键，
             * 交给服务端按 access_json.identity ?? config_json 兜底。 */
            const identity = {};
            for (const pair of [['computer', 'cfg_computer'], ['radio_name', 'cfg_model'],
                ['callsign', 'radio_callsign'], ['station_name', 'radio_station'], ['radio_nr', 'radio_nr']]) {
                const raw = readInput(data, pair[1]);
                if (raw !== null) identity[pair[0]] = raw;
            }
            device.access = {identity};
        } else if (method === 'custom' && accessMethodsFor(type).includes('custom')) {
            const custom = customAccessValues(form);
            if (custom) device.access = custom;
        }
        if (BAND_TYPES.includes(type)) device.bands = checkedBands(form);
        // 安装偏移属于 COL_FIELDS 的 physical 分组（渲染处按 OFFSET_TYPES 裁剪）：
        // 类型改到没有这个属性时控件不产出，此时不提交该键，交后端 model.js 按类型清零，
        // 与上面 bands / travel 同一条「控件不产出就不写键」的规矩。
        if (OFFSET_TYPES.includes(type)) {
            const offsetDeg = readInput(data, 'install_offset_deg');
            if (offsetDeg !== null) device.install_offset_deg = offsetDeg;
        }
        /* 行程超时的控件属于 conn 分组（渲染处已按 groupVisible 裁剪），不产出时绝不能提交：
         * 写死的 '120' 兜底会在一次保存里把库里已设的超时清回默认值。 */
        const travelSec = readInput(data, 'travel_timeout_sec');
        if (travelSec !== null) device.travel_timeout_sec = travelSec;
        device.config = formConfig(data, type, form);
        return device;
    }

    /**
     * 读取表单值：控件**没产出**（不在 DOM 里）返回 null，控件在但用户留空返回 ''。
     * 分组改成「不产出 DOM」以后，提交侧必须区分这两者——把缺失当空串写回去，
     * 切到「不接入 / 手动」或 custom↔vendor 时就会把库里已存的地址、型号、端口整片清空
     * （事故报告里点名的第二个、最容易漏的 bug）。
     */
    function readInput(data, name) {
        const raw = data.get(name);
        return raw === null ? null : String(raw);
    }

    /**
     * 复选框没有「留空」这种中间态：未勾选时 FormData 里**根本没有这个键**，
     * 与「控件不属于当前分组、压根没产出」在 `data.get()` 上完全同形。
     * 因此必须查 DOM：控件在 → 返回布尔；控件不在 → 返回 null（不提交该键，服务端沿用旧值）。
     */
    function readFlag(form, name) {
        const input = form.querySelector(`input[name="${name}"]`);
        if (!input) return null;
        return input.checked === true;
    }

    /**
     * Protocol settings live under `config`; empty inputs clear the stored key.
     *
     * 本轮（D1）只把 config 区的**渲染**改成按字段表产出，提交侧仍是 per-type：
     * 下面每个分支决定「这一类该收哪些控件、空值算不算清除」，而这些规则不在字段表的
     * `submit` 里（表只有 present/flag/password/json-object/vendor-field 五种口径）。
     * 想彻底按表回收，得先把 submit 语义补全再动这里，属另案（§12.1 裁定里已登记）。
     */
    function formConfig(data, type, form) {
        const config = {};
        if (type === 'antenna') {
            /* 优先天线属 physical 分组（恒产出），所以「取消勾选」必须是一次**显式清除**：
             * 只在勾选时写 true 会让库里旧的 `preferred` 永久粘住（用户点了取消、保存后仍是优先天线）。
             * 写 false 后服务端 `normalizeConfig`（model.js:358-360）走 `delete config.preferred`。 */
            const preferred = readFlag(form, 'cfg_preferred');
            if (preferred !== null) config.preferred = preferred;
            const boundCamera = String(data.get('cfg_camera') || '');
            if (boundCamera) config.camera = boundCamera;
        } else if (type === 'radio') {
            // 双真值源消除（§4）：computer / model 不再由表单写入 config，
            // CONFIG_ALLOWED.radio 只剩 seat；身份改走 access_json.identity（见 formValues）。
            const seat = readInput(data, 'cfg_seat');
            // 席位号留空表示未绑定：服务端 normalizeConfig 会删掉该键，seatPlan 再自动新建席位。
            if (seat !== null) config.seat = seat;
        } else if (type === 'amp') {
            /* 功放的原厂字段整组属于 vendor 分组（§6）：切到 custom / none 时根本不产出，
             * 于是连 brand/model/protocol 都不提交，服务端沿用旧值，不会被默认值覆盖。 */
            const brand = readInput(data, 'cfg_amp_brand');
            if (brand !== null) {
                config.brand = brand;
                const model = readInput(data, 'cfg_amp_model');
                if (model !== null) config.model = model;
                const definition = ampDefinitionFor(config);
                config.protocol = (definition && definition.protocol) || 'mqtt';
                // 只提交该型号真正显示的字段；没显示的键不出现在 config 里，
                // 服务端按“未提供则沿用旧值”处理，切型号不会清掉地址和凭据。
                for (const field of (definition && definition.fields) || []) {
                    const raw = data.get('cfg_' + field.key);
                    if (raw === null) continue;
                    const value = String(raw);
                    if (field.type === 'password') {
                        if (value) config[field.key] = value;
                        continue;
                    }
                    config[field.key] = value;
                }
            }
        } else if (type === 'swr') {
            // cfg_host 属 report 分组：选「不接入」时不产出，此时不能写空串清掉上报来源过滤（§5）。
            const host = readInput(data, 'cfg_host');
            if (host !== null) config.host = host;
            // 原 cfg_port 控件已按 §5 从界面删除（swr 侧 0 消费者），这里不再提交该键。
        } else if (type === 'rotator') {
            const brand = readInput(data, 'cfg_rotator_brand');
            if (brand !== null) {
                config.brand = brand;
                const model = readInput(data, 'cfg_rotator_model');
                if (model !== null) config.model = model;
                const definition = rotatorDefinitionFor(config);
                const protocols = rotatorProtocols(definition);
                const chosen = String(data.get('cfg_rotator_protocol') || '');
                config.protocol = protocols.includes(chosen) ? chosen : protocols[0];
                for (const field of (definition && definition.fields) || []) {
                    const raw = data.get('cfg_' + field.key);
                    if (raw === null) continue;
                    config[field.key] = String(raw);
                }
            }
        } else if (type === 'serial') {
            /* 串口服务器的属性全是 physical（§8：既不被轮询也不被下发，没有接入方式与模式），
             * 恒产出，因此留空仍然是「清空该键」的既有语义。 */
            config.host = String(data.get('cfg_host') || '');
            config.port = String(data.get('cfg_port') || '');
            config.port_count = String(data.get('cfg_port_count') || '');
            config.baud = String(data.get('cfg_baud') || '');
            config.data_bits = String(data.get('cfg_data_bits') || '');
            config.stop_bits = String(data.get('cfg_stop_bits') || '');
            config.parity = String(data.get('cfg_parity') || '');
        } else if (type === 'switch' || type === 'matrix') {
            const brand = readInput(data, 'cfg_switch_brand');
            if (brand !== null) {
                config.brand = brand;
                const model = readInput(data, 'cfg_switch_model');
                if (model !== null) config.model = model;
                const definition = switchDefinitionFor(type, config);
                if (definition) config.protocol = definition.protocol;
                for (const field of (definition && definition.fields) || []) {
                    const raw = data.get('cfg_' + field.key);
                    if (raw === null) continue;
                    const value = String(raw);
                    if (field.type === 'password') {
                        if (value) config[field.key] = value;
                        continue;
                    }
                    config[field.key] = value;
                }
            }
            /* §4C：自定义设备允许用户填写端口数，原厂通用型号同样可填；
             * 控件不在 DOM（原厂具体型号只读）时 readInput 返回 null，不覆盖已存值。 */
            const outCount = readInput(data, 'cfg_out_count');
            if (outCount !== null) config.out_count = outCount;
            if (type === 'matrix') {
                const inCount = readInput(data, 'cfg_in_count');
                if (inCount !== null) config.in_count = inCount;
            }
            // 下面三项的控件在 vendor 分组内：没产出就整块跳过，不能退回 {} / [] 覆盖已存映射。
            const bandsText = readInput(data, 'cfg_antenna_bands');
            if (bandsText !== null) {
                const trimmed = bandsText.trim();
                if (trimmed) {
                    try { config.antenna_bands = JSON.parse(trimmed); } catch (error) {
                        throw new Error('invalid-config-antenna-bands');
                    }
                } else {
                    config.antenna_bands = {};
                }
            }
            const keyMapText = readInput(data, 'cfg_key_map');
            if (keyMapText !== null) {
                const trimmed = keyMapText.trim();
                if (trimmed) {
                    try { config.key_map = JSON.parse(trimmed); } catch (error) {
                        throw new Error('invalid-config-key-map');
                    }
                } else {
                    config.key_map = [];
                }
            }
        } else if (RELAY_TYPES.includes(type)) {
            /* relay_url / pulse_ms / 通道名 / 限位类型 / channels 全属 conn 分组（§6 U4）：
             * 不接入或手动时不产出，因此必须「元素存在才取值」，否则一次保存就把继电器配置清空。 */
            const relayUrl = readInput(data, 'cfg_relay_url');
            if (relayUrl !== null) config.relay_url = relayUrl;
            const relayToken = String(data.get('cfg_relay_token') || '');
            if (relayToken) config.relay_token = relayToken;
            const pulse = readInput(data, 'cfg_pulse_ms');
            if (pulse !== null) config.pulse_ms = pulse;
            if (type === 'switch') {
                const outCount = readInput(data, 'cfg_out_count');
                if (outCount !== null) config.out_count = outCount;
            } else if (type === 'matrix') {
                const inCount = readInput(data, 'cfg_in_count');
                const outCount = readInput(data, 'cfg_out_count');
                if (inCount !== null) config.in_count = inCount;
                if (outCount !== null) config.out_count = outCount;
            } else {
                const up = readInput(data, 'cfg_up_channel');
                const down = readInput(data, 'cfg_down_channel');
                const limit = readInput(data, 'cfg_limit_switch_type');
                if (up !== null) config.up_channel = up;
                if (down !== null) config.down_channel = down;
                if (limit !== null) config.limit_switch_type = limit || 'NO';
            }
            const channelsText = String(data.get('cfg_channels') || '').trim();
            if (type !== 'tower' && channelsText) {
                try {
                    config.channels = JSON.parse(channelsText);
                } catch (error) {
                    throw new Error('invalid-config-channels');
                }
            }
        } else if (type === 'camera') {
            // 品牌/型号控件已按 F7（§8）从界面删除（无消费者），提交侧同步不再产出这两个键，
            // 否则一次保存就会把库里的旧值清成空串。
            config.host = String(data.get('cfg_host') || '');
            config.protocol = String(data.get('cfg_protocol') || 'onvif');
            config.username = String(data.get('cfg_username') || '');
            // 密码投影时被剥掉了，留空提交必须理解为“沿用旧值”，不能写空串覆盖。
            const cameraPassword = String(data.get('cfg_password') || '');
            if (cameraPassword) config.password = cameraPassword;
            config.snapshot_url = String(data.get('cfg_snapshot_url') || '');
            config.stream_url = String(data.get('cfg_stream_url') || '');
            // 端口与帧率交给服务端按协议取默认，清空输入框就是不留该键。
            const cameraPort = String(data.get('cfg_port') || '').trim();
            if (cameraPort) config.port = cameraPort;
            const cameraFps = String(data.get('cfg_fps') || '').trim();
            if (cameraFps) config.fps = cameraFps;
        }
        return config;
    }

    function apiError(error) {
        return errorText(deviceErrorCode(error) || 'generic');
    }

    async function persistDraftLayout(id, layout) {
        try {
            await saveDeviceLayouts([{id, x: layout.x, y: layout.y}]);
        } catch (error) {
            // 位置写失败不影响设备本身，下一次刷新会用自动布局补位。
        }
    }

    async function submitForm(event) {
        event.preventDefault();
        // 本次保存先收掉上一次的「设备已保存」，失败时不会残留成功提示。
        hideToast();
        const form = event.target;
        const errorBox = $('#devFormError');
        if (errorBox) {
            errorBox.textContent = '';
            errorBox.classList.add('hidden');
        }
        const key = selectedKeys.size === 1 ? [...selectedKeys][0] : '';
        const draft = draftByKey(key);
        try {
            const values = formValues(form);
            // 草稿保存要把挂在它身上的草稿连线一起原子落库，不能只写设备。
            if (draft) {
                const batch = await requestBatch({
                    devices: [Object.assign({}, values, {id: draft.key})],
                    layouts: [{id: draft.key, x: draft.layout.x, y: draft.layout.y}],
                    rf_links: draftLinksSaveable(draft.key, draftRfLinks),
                    control_links: draftLinksSaveable(draft.key, draftCtlLinks)
                });
                if (!batch || !batch.ok) {
                    if (errorBox) {
                        errorBox.textContent = errorText(batch && batch.error);
                        errorBox.classList.remove('hidden');
                    }
                    return;
                }
                const savedId = (batch.id_map && batch.id_map[draft.key]) || '';
                drafts = drafts.filter(item => item.key !== draft.key);
                if (savedId) remapDraftLinks(draft.key, savedId);
                selectedKeys = savedId ? new Set([savedId]) : new Set();
                keepSelectionId = savedId;
                formDirty = false;
                formSignature = null;
                ctrlSignature = null;
                clearPendingForm();
                render();
                if (savedId) revealNode(savedId);
                setInspectorTitle(values.name, savedId);
                showToast(t('dev.saved'), 1800);
                await refresh({force: true});
                await refreshDraftPreview();
                return;
            }
            let result = null;
            try {
                result = await saveDevice(values);
            } catch (error) {
                // 改型号导致路数变少：先列出会失效的连线，用户确认后才继续保存。
                if (error && error.body && error.body.error === 'ports-in-use') {
                    const list = (error.body.stale_links || [])
                        .map(item => '· ' + item.port + ' ↔ ' + item.peer_name + ':' + item.peer_port)
                        .join('\n');
                    const ok = await showConfirm(ctx, t('dev.switch.portsInUse', {list}), {danger: true});
                    if (!ok) return;
                    result = await saveDevice(Object.assign({}, values, {confirm_ports: true}));
                } else {
                    throw error;
                }
            }
            if (!result || !result.ok) {
                if (errorBox) {
                    errorBox.textContent = errorText(result && result.error);
                    errorBox.classList.remove('hidden');
                }
                return;
            }
            const id = result.device && result.device.id ? result.device.id : values.id;
            selectedKeys = new Set([id]);
            keepSelectionId = id;
            formDirty = false;
            formSignature = null;
            ctrlSignature = null;
            clearPendingForm();
            setInspectorTitle((result.device && result.device.name) || values.name, id);
            showToast(t('dev.saved'), 1800);
            await refresh({force: true});
            revealNode(id);
        } catch (error) {
            if (errorBox) {
                errorBox.textContent = errorText(deviceErrorCode(error) || 'generic');
                errorBox.classList.remove('hidden');
            }
        }
    }

    /**
     * 一次保存全部草稿：先吸收当前表单编辑，再把设备、布局与草稿连线
     * 作为一个批次提交；服务端整批校验通过后才在同一事务里写库。
     */
    async function saveAllDrafts() {
        if (!drafts.length) return;
        hideToast();
        const key = selectedKeys.size === 1 ? [...selectedKeys][0] : '';
        const current = draftByKey(key);
        const form = $('#devFormEl');
        if (form && current) {
            try {
                Object.assign(current.device, formValues(form));
            } catch (error) {
                showToast(errorText(deviceErrorCode(error) || 'generic'));
                return;
            }
        }
        try {
            const result = await requestBatch({
                devices: drafts.map(item => Object.assign({}, item.device, {id: item.key})),
                layouts: drafts.map(item => ({id: item.key, x: item.layout.x, y: item.layout.y})),
                rf_links: draftRfLinks,
                control_links: draftCtlLinks
            });
            if (!result || !result.ok) {
                showToast(errorText(result && result.error));
                return;
            }
            const savedIds = Object.values(result.id_map || {});
            const firstSaved = drafts.find(item => (result.id_map || {})[item.key] === savedIds[0]);
            const firstSavedName = firstSaved ? firstSaved.device.name : '';
            drafts = [];
            draftRfLinks = [];
            draftCtlLinks = [];
            draftPorts = {rf: {}, ctl: {}};
            draftAddresses = {};
            selectedKeys = savedIds.length ? new Set([savedIds[0]]) : new Set();
            keepSelectionId = savedIds[0] || '';
            formDirty = false;
            formSignature = null;
            ctrlSignature = null;
            clearPendingForm();
            render();
            setInspectorTitle(firstSavedName, savedIds[0]);
            showToast(t('dev.saved'), 1800);
            await refresh({force: true});
            // 批量保存可能产生多张新卡：单张精确 reveal，多张直接按包围盒适应视口。
            if (savedIds.length > 1) fitAll();
            else if (savedIds.length) revealNode(savedIds[0]);
        } catch (error) {
            showToast(apiError(error));
        }
    }

    async function removeSelected() {
        /* 属性面板正摆着某台设备时，「删除设备」必须删它：选择集被轮询清理掉的
         * 那一瞬间按钮仍在 DOM 里，过去这里静默 return，现场看到的就是
         * 「点了没确认框、没提示、设备还在」。 */
        if (!selectedKeys.size) {
            const shown = $('#devFormEl');
            const shownId = shown ? String(shown.dataset.devId || '') : '';
            if (shownId) selectedKeys = new Set([shownId]);
        }
        const realIds = [...selectedKeys].filter(key => !isDraftKey(key));
        const draftKeys = [...selectedKeys].filter(key => isDraftKey(key));
        if (!realIds.length && !draftKeys.length) {
            // 什么都不选就点删除：给一句话，而不是让按钮看起来是坏的。
            showToast(t('dev.deleteNone'));
            return;
        }
        const total = realIds.length + draftKeys.length;
        const only = selectedKeys.size === 1 ? selectedValue() : null;
        const confirmed = await showConfirm(ctx, total > 1
            ? t('dev.confirmDeleteMany', {n: total})
            : t('dev.confirmDeleteNamed', {name: String((only && only.name) || '—')}), {danger: true});
        if (!confirmed) return;
        drafts = drafts.filter(item => !draftKeys.includes(item.key));
        for (const id of draftKeys.concat(realIds)) dropDraftLinksFor(id);
        for (const id of realIds) {
            try {
                const result = await deleteDevice(id);
                if (!result || !result.ok) {
                    showToast(errorText(result && result.error));
                    return;
                }
            } catch (error) {
                showToast(apiError(error));
                return;
            }
        }
        selectedKeys.clear();
        keepSelectionId = '';
        formDirty = false;
        formSignature = null;
        ctrlSignature = null;
        clearPendingForm();
        await refresh({force: true});
        await refreshDraftPreview();
        showToast(t('dev.deleteDone'), 1800);
    }

    function wouldCycleClient(childId, parentId) {
        let cursor = parentId;
        const seen = new Set();
        while (cursor) {
            if (cursor === childId || seen.has(cursor)) return true;
            seen.add(cursor);
            const node = deviceById(cursor);
            cursor = node ? node.parent_id : null;
        }
        return false;
    }

    async function connectNodes(parentId, childId) {
        if (!parentId || !childId || parentId === childId) {
            showToast(t('dev.error.cycle'));
            return;
        }
        if (wouldCycleClient(childId, parentId)) {
            showToast(t('dev.error.cycle'));
            return;
        }
        try {
            const result = await saveDevice({id: childId, parent_id: parentId});
            if (!result || !result.ok) {
                showToast(errorText(result && result.error));
                return;
            }
            await refresh({force: true});
        } catch (error) {
            showToast(apiError(error));
        }
    }

    async function connectRfPorts(from, to) {
        if (!from || !to || !from.deviceId || !to.deviceId) return;
        if (from.deviceId === to.deviceId && from.port === to.port) return;
        const draftInvolved = isDraftKey(from.deviceId) || isDraftKey(to.deviceId);
        try {
            if (draftInvolved) {
                // 草稿连线先走服务端校验，命中规则才留在页面内存里。
                const candidate = {
                    a_device: from.deviceId, a_port: from.port,
                    b_device: to.deviceId, b_port: to.port
                };
                const result = await previewState({rf_links: draftRfLinks.concat(candidate)});
                if (!result) return;
                if (!result.ok) {
                    showToast(previewError(result));
                    return;
                }
                render();
                return;
            }
            const result = await saveRfLink({
                a_device: from.deviceId,
                a_port: from.port,
                b_device: to.deviceId,
                b_port: to.port
            });
            if (!result || !result.ok) {
                showToast(errorText(result && result.error));
                return;
            }
            await refresh({force: true});
        } catch (error) {
            showToast(apiError(error));
        }
    }

    async function removeRfLinkById(linkId) {
        if (!linkId) return;
        const confirmed = await showConfirm(ctx, t('dev.rf.remove'), {danger: true});
        if (!confirmed) return;
        try {
            const result = await deleteRfLink(linkId);
            if (!result || !result.ok) {
                showToast(errorText(result && result.error));
                return;
            }
            await refresh({force: true});
        } catch (error) {
            showToast(apiError(error));
        }
    }

    async function removeControlLinkById(linkId) {
        if (!linkId) return;
        const confirmed = await showConfirm(ctx, t('dev.ctl.remove'), {danger: true});
        if (!confirmed) return;
        try {
            const result = await deleteControlLink(linkId);
            if (!result || !result.ok) {
                showToast(errorText(result && result.error));
                return;
            }
            await refresh({force: true});
        } catch (error) {
            showToast(apiError(error));
        }
    }

    /** 草稿连线只存在于内存，点线即撤，无需服务端往返与确认弹窗。 */
    async function removeDraftLink(kind, linkId) {
        if (!linkId) return;
        if (kind === 'ctl') draftCtlLinks = draftCtlLinks.filter(link => link.link_id !== linkId);
        else draftRfLinks = draftRfLinks.filter(link => link.link_id !== linkId);
        render();
        await refreshDraftPreview();
    }

    async function removeWire(childId) {        const node = deviceById(childId);
        if (!node) return;
        const confirmed = await showConfirm(ctx, t('dev.wire.remove'), {danger: true});
        if (!confirmed) return;
        try {
            const result = await saveDevice({id: childId, parent_id: null});
            if (!result || !result.ok) {
                showToast(errorText(result && result.error));
                return;
            }
            await refresh({force: true});
        } catch (error) {
            showToast(apiError(error));
        }
    }

    /**
     * 点中连线：第一次选中并高亮，再点同一条或按 Delete 走原有的确认删除。
     * 选线时清掉设备选择，避免 Delete 误删设备。
     */
    function pickWire(wire) {
        if (selectedWire && selectedWire.kind === wire.kind && selectedWire.id === wire.id) {
            void deleteSelectedWire();
            return;
        }
        selectedWire = wire;
        if (selectedKeys.size) {
            selectedKeys.clear();
            formDirty = false;
            formSignature = null;
            ctrlSignature = null;
            for (const el of document.querySelectorAll('#devNodes [data-node-key]')) {
                el.classList.remove('active');
            }
            renderInspector();
        }
        renderWires(canvasNodes());
    }

    async function deleteSelectedWire() {
        const wire = selectedWire;
        if (!wire) return;
        selectedWire = null;
        renderWires(canvasNodes());
        if (wire.kind === 'ctl') await removeControlLinkById(wire.id);
        else if (wire.kind === 'rf') await removeRfLinkById(wire.id);
        else await removeWire(wire.id);
    }

    function nodeElement(key) {
        const nodes = document.querySelectorAll('#devNodes [data-node-key]');
        for (const node of nodes) {
            if (node.dataset.nodeKey === key) return node;
        }
        return null;
    }

    /** 拖动成员：草稿取草稿布局，已保存设备取当前生效布局（含未落库的本地覆盖）。 */
    function dragMember(key) {
        const draft = draftByKey(key);
        if (draft) {
            const {x, y} = draft.layout;
            return {key, draft: true, originX: x, originY: y, x, y};
        }
        const device = deviceById(key);
        if (!device) return null;
        const base = positionOf(device);
        return {key, draft: false, originX: base.x, originY: base.y, x: base.x, y: base.y};
    }

    /**
     * 开始拖动：按下的卡片若已在多选集合里，整组一起拖；否则只拖这一张。
     * 组内草稿与已保存设备共用同一个位移，相对位置保持不变。
     */
    function beginDrag(key, event) {
        const keys = selectedKeys.has(key) ? [...selectedKeys] : [key];
        const items = keys.map(dragMember).filter(Boolean);
        if (!items.length) return;
        const before = {};
        for (const item of items) {
            if (item.draft) continue;
            before[item.key] = localLayout && localLayout[item.key]
                ? {x: localLayout[item.key].x, y: localLayout[item.key].y}
                : null;
        }
        dragging = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            moved: false,
            items,
            before
        };
        const node = nodeElement(key);
        try {
            if (node) node.setPointerCapture(event.pointerId);
        } catch (error) {
            // 某些浏览器不支持节点级捕获，window 监听仍可完成拖动。
        }
    }

    function moveDrag(event) {
        if (!dragging) return;
        const dx = (event.clientX - dragging.startX) / zoom;
        const dy = (event.clientY - dragging.startY) / zoom;
        if (!dragging.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
        dragging.moved = true;
        // 整组共用一个整数位移；再按组内最靠左/上的一张做边界夹取，避免个别卡片
        // 先撞到 0 而其它卡片继续走，破坏相对位置。
        const items = dragging.items;
        const minX = Math.min(...items.map(item => item.originX));
        const minY = Math.min(...items.map(item => item.originY));
        const shiftX = Math.max(Math.round(dx), -minX);
        const shiftY = Math.max(Math.round(dy), -minY);
        const live = Object.assign({}, localLayout);
        for (const item of items) {
            const x = item.originX + shiftX;
            const y = item.originY + shiftY;
            item.x = x;
            item.y = y;
            const node = nodeElement(item.key);
            if (node) {
                node.style.left = x + 'px';
                node.style.top = y + 'px';
            }
            if (item.draft) {
                const draft = draftByKey(item.key);
                if (draft) draft.layout = {x, y};
            } else {
                live[item.key] = {x, y};
            }
        }
        // 已保存设备的实时位置写进本地覆盖，canvasNodes()/连线才会跟着指针走。
        localLayout = live;
        renderWires(canvasNodes());
    }

    async function endDrag() {
        if (!dragging) return;
        const drag = dragging;
        dragging = null;
        if (!drag.moved) return;
        // 草稿的 layout 在 moveDrag 里已经更新；已保存设备整组一次落库。
        const layouts = drag.items.filter(item => !item.draft)
            .map(item => ({id: item.key, x: item.x, y: item.y}));
        if (!layouts.length) {
            renderCanvas();
            return;
        }
        try {
            const result = await saveDeviceLayouts(layouts);
            if (!result || !result.ok) throw new Error('layout rejected');
        } catch (error) {
            // 整组回滚到拖动前的本地覆盖，界面不能停在未落库的位置。
            const restored = Object.assign({}, localLayout);
            for (const item of drag.items) {
                if (item.draft) {
                    const draft = draftByKey(item.key);
                    if (draft) draft.layout = {x: item.originX, y: item.originY};
                    continue;
                }
                const before = drag.before[item.key];
                if (before) restored[item.key] = before;
                else delete restored[item.key];
            }
            localLayout = restored;
            showToast(errorText('invalid-layout'));
        }
        renderCanvas();
    }

    function beginWire(node, event) {
        const key = node.dataset.nodeKey;
        if (isDraftKey(key)) {
            showToast(t('dev.wire.firstSave'));
            return;
        }
        const layoutPos = positionOf(deviceById(key));
        const rect = $('#devCanvas').getBoundingClientRect();
        wiring = {
            fromKey: key,
            x1: layoutPos.x + NODE_W,
            y1: layoutPos.y + NODE_H / 2,
            x2: (event.clientX - rect.left) / zoom,
            y2: (event.clientY - rect.top) / zoom
        };
        event.preventDefault();
        renderWires(canvasNodes());
    }

    function beginCtlWire(portEl, event) {
        const deviceId = portEl.dataset.ctlDevice;
        const port = portEl.dataset.ctlPort;
        const point = controlPortPoint(deviceId, port);
        if (!deviceId || !port || !point) return;
        const rect = $('#devCanvas').getBoundingClientRect();
        ctlWiring = {
            fromDevice: deviceId,
            fromPort: port,
            x1: point.x,
            y1: point.y,
            x2: (event.clientX - rect.left) / zoom,
            y2: (event.clientY - rect.top) / zoom
        };
        event.preventDefault();
        event.stopPropagation();
        renderWires(canvasNodes());
    }

    async function endCtlWire(event) {
        if (!ctlWiring) return;
        const from = {device: ctlWiring.fromDevice, port: ctlWiring.fromPort};
        ctlWiring = null;
        const x = event ? event.clientX : 0;
        const y = event ? event.clientY : 0;
        const targetEl = document.elementFromPoint(x, y);
        const portEl = targetEl ? targetEl.closest('[data-ctl-device]') : null;
        renderWires(canvasNodes());
        if (!portEl) {
            // 圆形控制口只能连圆形控制口：拖到射频口要明确拒绝，而不是静默丢弃。
            if (targetEl && targetEl.closest('.dev-rf-port')) showToast(errorText('mixed-ports'));
            return;
        }
        const to = {device: portEl.dataset.ctlDevice, port: portEl.dataset.ctlPort};
        if (!to.device || !to.port) return;
        if (to.device === from.device && to.port === from.port) return;
        const draftInvolved = isDraftKey(from.device) || isDraftKey(to.device);
        try {
            if (draftInvolved) {
                const candidate = {
                    a_device: from.device, a_port: from.port,
                    b_device: to.device, b_port: to.port
                };
                const preview = await previewState({control_links: draftCtlLinks.concat(candidate)});
                if (!preview) return;
                if (!preview.ok) {
                    showToast(previewError(preview));
                    return;
                }
                render();
                return;
            }
            const result = await saveControlLink({a: from, b: to});
            if (!result || !result.ok) {
                showToast(errorText(result && result.error));
                return;
            }
            await refresh({force: true});
        } catch (error) {
            showToast(apiError(error));
        }
    }

    /* 端口热区兜底：只扩「命中判定」，不改布线坐标。
     * 100% 缩放下画布是 1600×1000，端口方块会贴在滚动容器边缘（右侧就是属性面板），
     * 视觉上被切掉一半，点十次也起不来一条线。 */
    function nearestRfPort(event) {
        const nodes = $('#devNodes');
        if (!nodes || !event) return null;
        const limit = 10;
        let best = null;
        let bestDistance = Infinity;
        for (const port of nodes.querySelectorAll('.dev-rf-port')) {
            const rect = port.getBoundingClientRect();
            const dx = Math.max(rect.left - event.clientX, 0, event.clientX - rect.right);
            const dy = Math.max(rect.top - event.clientY, 0, event.clientY - rect.bottom);
            const distance = Math.hypot(dx, dy);
            if (distance <= limit && distance < bestDistance) {
                best = port;
                bestDistance = distance;
            }
        }
        return best;
    }

    /* 落点下的全部卡片，上层的排在前面。两张卡完全重叠时，上层那张会吃掉
     * 所有指针事件，下层永远点不中；已经选中上层时再点一次就轮到下一张。 */
    function nodesAt(event) {
        const canvas = $('#devCanvas');
        if (!canvas || !event) return [];
        const rect = canvas.getBoundingClientRect();
        const x = (event.clientX - rect.left) / zoom;
        const y = (event.clientY - rect.top) / zoom;
        const hits = [];
        for (const node of canvasNodes()) {
            const {x: left, y: top} = node.layout;
            if (x < left || x > left + NODE_W || y < top || y > top + NODE_H) continue;
            hits.push(node.key);
        }
        // canvasNodes 的顺序 = DOM 顺序 = 绘制顺序，后出现的在上层。
        return hits.reverse();
    }

    function beginRfWire(portEl, event) {        const deviceId = portEl.dataset.rfDevice;
        const port = portEl.dataset.rfPort;
        const point = rfPortPoint(deviceId, port);
        if (!deviceId || !port || !point) return;
        const rect = $('#devCanvas').getBoundingClientRect();
        rfWiring = {
            fromDevice: deviceId,
            fromPort: port,
            dir: point.dir,
            x1: point.x,
            y1: point.y,
            x2: (event.clientX - rect.left) / zoom,
            y2: (event.clientY - rect.top) / zoom
        };
        event.preventDefault();
        event.stopPropagation();
        renderWires(canvasNodes());
    }

    function moveWire(event) {
        if (!wiring && !rfWiring && !ctlWiring) return;
        const rect = $('#devCanvas').getBoundingClientRect();
        if (rfWiring) {
            rfWiring.x2 = (event.clientX - rect.left) / zoom;
            rfWiring.y2 = (event.clientY - rect.top) / zoom;
        } else if (ctlWiring) {
            ctlWiring.x2 = (event.clientX - rect.left) / zoom;
            ctlWiring.y2 = (event.clientY - rect.top) / zoom;
        } else if (wiring) {
            wiring.x2 = (event.clientX - rect.left) / zoom;
            wiring.y2 = (event.clientY - rect.top) / zoom;
        }
        renderWires(canvasNodes());
    }

    async function endRfWire(event) {
        if (!rfWiring) return;
        const from = {deviceId: rfWiring.fromDevice, port: rfWiring.fromPort};
        rfWiring = null;
        const x = event ? event.clientX : 0;
        const y = event ? event.clientY : 0;
        const targetEl = document.elementFromPoint(x, y);
        const portEl = targetEl ? targetEl.closest('.dev-rf-port') : null;
        renderWires(canvasNodes());
        if (!portEl) {
            // 方形射频口只能连方形射频口。落在空白处不是「什么都没发生」：
            // 必须提示用户要拖到另一个方形口上松开，否则会反复试十几次。
            if (targetEl && targetEl.closest('[data-ctl-device], .dev-ctl-port')) {
                showToast(errorText('mixed-ports'));
            } else {
                showToast(t('dev.rf.dropHint'));
            }
            return;
        }
        const to = {deviceId: portEl.dataset.rfDevice, port: portEl.dataset.rfPort};
        if (!to.deviceId || !to.port) return;
        if (to.deviceId === from.deviceId && to.port === from.port) {
            showToast(t('dev.rf.dropHint'));
            return;
        }
        await connectRfPorts(from, to);
    }

    async function endWire(event) {
        if (ctlWiring) {
            await endCtlWire(event);
            return;
        }
        if (rfWiring) {
            await endRfWire(event);
            return;
        }
        if (!wiring) return;
        const fromKey = wiring.fromKey;
        wiring = null;
        const x = event ? event.clientX : 0;
        const y = event ? event.clientY : 0;
        const targetEl = document.elementFromPoint(x, y);
        const targetNode = targetEl ? targetEl.closest('[data-node-key]') : null;
        renderWires(canvasNodes());
        if (!targetNode) return;
        const childKey = targetNode.dataset.nodeKey;
        if (childKey === fromKey) return;
        if (isDraftKey(childKey) || isDraftKey(fromKey)) {
            showToast(t('dev.wire.firstSave'));
            return;
        }
        await connectNodes(fromKey, childKey);
    }

    /* ---- Marquee selection --------------------------------------------- */

    function canvasPoint(event) {
        const rect = $('#devCanvas').getBoundingClientRect();
        return {x: (event.clientX - rect.left) / zoom, y: (event.clientY - rect.top) / zoom};
    }

    function startMarquee(event) {
        // 框选会替换选中对象，先把当前草稿的编辑写回。
        syncSelectedDraftFromForm();
        // 在空白处拖框：先取消连线选中，框选只作用于卡片。
        if (selectedWire) {
            selectedWire = null;
            renderWires(canvasNodes());
        }
        const point = canvasPoint(event);
        marquee = {x: point.x, y: point.y, startX: point.x, startY: point.y, moved: false};
        const box = document.createElement('div');
        box.className = 'dev-marquee';
        box.id = 'devMarquee';
        $('#devCanvas').appendChild(box);
        event.preventDefault();
    }

    function moveMarquee(event) {
        if (!marquee) return;
        const point = canvasPoint(event);
        marquee.x = point.x;
        marquee.y = point.y;
        if (Math.abs(point.x - marquee.startX) + Math.abs(point.y - marquee.startY) > 4) marquee.moved = true;
        const box = $('#devMarquee');
        if (!box) return;
        const left = Math.min(marquee.startX, marquee.x);
        const top = Math.min(marquee.startY, marquee.y);
        box.style.left = left + 'px';
        box.style.top = top + 'px';
        box.style.width = Math.abs(marquee.x - marquee.startX) + 'px';
        box.style.height = Math.abs(marquee.y - marquee.startY) + 'px';
        highlightMarquee(left, top, box.style.width, box.style.height);
    }

    function highlightMarquee(left, top, width, height) {
        const right = left + parseFloat(width || '0');
        const bottom = top + parseFloat(height || '0');
        const keys = new Set();
        for (const node of canvasNodes()) {
            const x2 = node.layout.x + NODE_W;
            const y2 = node.layout.y + NODE_H;
            if (node.layout.x < right && x2 > left && node.layout.y < bottom && y2 > top) keys.add(node.key);
        }
        selectedKeys = keys;
        for (const el of document.querySelectorAll('#devNodes [data-node-key]')) {
            el.classList.toggle('active', keys.has(el.dataset.nodeKey));
        }
    }

    function endMarquee() {
        if (!marquee) return;
        const moved = marquee.moved;
        marquee = null;
        $('#devMarquee')?.remove();
        if (moved) {
            formDirty = false;
            formSignature = null;
            ctrlSignature = null;
            renderInspector();
            return;
        }
        // 单击空白：清空选择。
        selectedKeys.clear();
        keepSelectionId = '';
        selectedWire = null;
        render();
    }

    /** 「添加设备」先选类型，不再固定生成天线。 */
    function hideTypeMenu() {
        $('#devTypeMenu')?.classList.add('hidden');
    }

    function toggleTypeMenu() {
        const menu = $('#devTypeMenu');
        if (!menu) return;
        if (!menu.classList.contains('hidden')) {
            hideTypeMenu();
            return;
        }
        menu.innerHTML = `<p class="dev-note">${esc(t('dev.newType'))}</p>` +
            PALETTE_TYPES.map(type => `<button class="dev-type-option" type="button" role="menuitem" data-new-type="${esc(type)}">
                <span class="dev-node-badge">${esc(TYPE_BADGE[type] || 'O')}</span>
                <span>${esc(typeLabel(type))}</span>
            </button>`).join('');
        menu.classList.remove('hidden');
    }

    function applyLabels() {
        $('#devTitle').textContent = t('dev.title');
        $('#devSubtitle').textContent = t('dev.subtitle');
        $('#devRefresh').textContent = t('refresh');
        $('#devNew').textContent = t('dev.add');
        $('#devSaveAll').textContent = t('dev.saveAll');
        $('#devSelectAll').textContent = t('dev.selectAll');
        $('#devHint').textContent = t('dev.hint.server');
        $('#devPaletteTitle').textContent = t('dev.palette.title');
        $('#devPaletteHint').textContent = t('dev.palette.hint');
        $('#devTxPaletteTitle').textContent = t('dev.palette.tx');
        $('#devCanvasEmpty').textContent = t('dev.canvas.empty');
        $('#devInspectorTitle').textContent = t('dev.inspector.title');
        $('#devZoomIn').title = t('dev.zoom.in');
        $('#devZoomOut').title = t('dev.zoom.out');
        $('#devZoomFit').textContent = t('dev.zoom.fit');
        $('#devZoomFit').title = t('dev.zoom.fit');
        $('#devZoomReset').title = t('dev.zoom.reset');
        $('#devZoomValue').title = t('dev.zoom.level');
    }

    function init() {
        applyLabels();
        $('#devRefresh').addEventListener('click', () => { void refresh({force: true}); });
        $('#devNew').addEventListener('click', event => {
            event.stopPropagation();
            toggleTypeMenu();
        });
        $('#devTypeMenu').addEventListener('click', event => {
            const item = event.target.closest('[data-new-type]');
            if (!item) return;
            event.stopPropagation();
            hideTypeMenu();
            createDraft(item.dataset.newType);
        });
        document.addEventListener('click', event => {
            if (!event.target.closest || !event.target.closest('.dev-new-wrap')) hideTypeMenu();
        });
        $('#devSaveAll').addEventListener('click', () => { void saveAllDrafts(); });
        $('#devSelectAll').addEventListener('click', () => selectAllNodes());
        $('#devInspectorClose').addEventListener('click', () => {
            const key = selectedKeys.size === 1 ? [...selectedKeys][0] : '';
            if (isDraftKey(key)) {
                discardDraft(key);
                return;
            }
            selectedKeys.clear();
            keepSelectionId = '';
            formDirty = false;
            formSignature = null;
            ctrlSignature = null;
            render();
        });

        $('#devPalette').addEventListener('dragstart', event => {
            const item = event.target.closest('[data-type]');
            if (!item) return;
            event.dataTransfer.setData('text/plain', item.dataset.type);
            event.dataTransfer.effectAllowed = 'copy';
        });
        $('#devPalette').addEventListener('dblclick', event => {
            const item = event.target.closest('[data-type]');
            if (item) createDraft(item.dataset.type);
        });
        $('#devPalette').addEventListener('keydown', event => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            const item = event.target.closest('[data-type]');
            if (!item) return;
            event.preventDefault();
            createDraft(item.dataset.type);
        });

        const canvas = $('#devCanvas');
        canvas.addEventListener('dragover', event => {
            event.preventDefault();
            event.dataTransfer.dropEffect = 'copy';
        });
        canvas.addEventListener('drop', event => {
            event.preventDefault();
            const type = event.dataTransfer.getData('text/plain');
            if (!PALETTE_TYPES.includes(type)) return;
            const rect = canvas.getBoundingClientRect();
            createDraft(type,
                (event.clientX - rect.left) / zoom - NODE_W / 2,
                (event.clientY - rect.top) / zoom - NODE_H / 2);
        });
        canvas.addEventListener('pointerdown', event => {
            if (event.button !== undefined && event.button !== 0) return;
            if (spaceHeld) return;
            const target = event.target;
            if (target.closest('[data-node-key]') || target.closest('[data-wire-child]') ||
                target.closest('[data-rf-link]') || target.closest('[data-ctl-link]')) return;
            startMarquee(event);
        });

        const wrap = $('#devCanvasWrap');
        wrap.addEventListener('wheel', event => {
            event.preventDefault();
            const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1;
            zoomBy(Math.exp(-event.deltaY * unit * 0.0015), {x: event.clientX, y: event.clientY});
        }, {passive: false});

        // 平移：中键拖动，或按住空格后左键拖动；空出左键给框选。
        wrap.addEventListener('pointerdown', event => {
            if (event.button !== 1 && !(event.button === 0 && spaceHeld)) return;
            beginPan(event);
            event.stopPropagation();
        });
        wrap.addEventListener('pointermove', event => {
            if (!panning || event.pointerId !== panning.pointerId) return;
            movePan(event);
        });
        wrap.addEventListener('pointerup', event => {
            if (!panning || event.pointerId !== panning.pointerId) return;
            endPan();
        });
        wrap.addEventListener('pointercancel', endPan);
        wrap.addEventListener('mousedown', event => {
            if (event.button === 1) event.preventDefault();
        });

        window.addEventListener('keydown', event => {
            if (event.code !== 'Space' || event.repeat) return;
            const element = event.target;
            const typing = element && element.closest &&
                element.closest('input, textarea, select, button, a, [role="button"], [contenteditable="true"]');
            if (typing || $('#devView').classList.contains('hidden')) return;
            spaceHeld = true;
            event.preventDefault();
        });
        window.addEventListener('keyup', event => {
            if (event.code === 'Space') spaceHeld = false;
        });
        window.addEventListener('blur', () => { spaceHeld = false; });

        $('#devZoomIn')?.addEventListener('click', () => zoomBy(1.2));
        $('#devZoomOut')?.addEventListener('click', () => zoomBy(1 / 1.2));
        $('#devZoomFit')?.addEventListener('click', fitAll);
        $('#devZoomReset')?.addEventListener('click', resetZoom);

        $('#devNodes').addEventListener('pointerdown', event => {
            if (spaceHeld) return;
            const ctlPort = event.target.closest('[data-ctl-device]');
            if (ctlPort) {
                beginCtlWire(ctlPort, event);
                return;
            }
            const rfPort = event.target.closest('.dev-rf-port');
            if (rfPort) {
                beginRfWire(rfPort, event);
                return;
            }
            /* 方形口只有 12px，落在卡片边缘或滚动容器切口上时常常点不中：
             * 落点在最近端口 10px 内也按命中处理，避免「拖了 6 次都没反应」。 */
            const nearPort = nearestRfPort(event);
            if (nearPort) {
                beginRfWire(nearPort, event);
                return;
            }
            const mount = event.target.closest('.dev-mount-handle');
            const node = event.target.closest('[data-node-key]');
            if (!node) return;
            if (mount) {
                beginWire(node, event);
                return;
            }
            if (event.button !== undefined && event.button !== 0) return;
            const key = node.dataset.nodeKey;
            // Shift 点击只切换选中；普通点击已选中的卡片保留多选并整组拖动。
            if (event.shiftKey) {
                selectNode(key, true);
                return;
            }
            /* 完全重叠的两张卡：点一次选上层，再点一次循环到下层，
             * 否则下面那张只能靠先拖开上层才点得到。 */
            const stack = nodesAt(event);
            let pick = key;
            if (stack.length > 1 && selectedKeys.size === 1 && selectedKeys.has(key)) {
                const index = stack.indexOf(key);
                pick = stack[(index + 1) % stack.length] || key;
            }
            if (!selectedKeys.has(pick)) selectNode(pick, false);
            if (selectedKeys.has(pick)) beginDrag(pick, event);
        });
        $('#devNodes').addEventListener('keydown', event => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            const node = event.target.closest('[data-node-key]');
            if (!node) return;
            event.preventDefault();
            selectNode(node.dataset.nodeKey, event.shiftKey);
        });
        // 用 pointerdown 而不是 click：轮询重绘会替换 SVG 节点，click 在按下/松开
        // 之间遇到重绘可能丢失；按下即选中，再按同一条线走删除。
        $('#devWires').addEventListener('pointerdown', event => {
            if (event.button !== undefined && event.button !== 0) return;
            const ctlHit = event.target.closest('[data-ctl-link]');
            if (ctlHit) {
                if (ctlHit.dataset.ctlPending) void removeDraftLink('ctl', ctlHit.dataset.ctlLink);
                else pickWire({kind: 'ctl', id: ctlHit.dataset.ctlLink});
                return;
            }
            const rfHit = event.target.closest('[data-rf-link]');
            if (rfHit) {
                if (rfHit.dataset.rfPending) void removeDraftLink('rf', rfHit.dataset.rfLink);
                else pickWire({kind: 'rf', id: rfHit.dataset.rfLink});
                return;
            }
            const hit = event.target.closest('[data-wire-child]');
            if (hit) pickWire({kind: 'parent', id: hit.dataset.wireChild});
        });

        window.addEventListener('pointermove', event => {
            moveDrag(event);
            moveWire(event);
            moveMarquee(event);
        });
        window.addEventListener('pointerup', event => {
            void endDrag();
            void endWire(event);
            endMarquee();
        });

        $('#devControl').addEventListener('click', event => {
            const customButton = event.target.closest('[data-custom-cmd]');
            const device = selectedValue();
            if (customButton) {
                if (!device || !device.id) return;
                // 参数名来自命令绑定里的 arg；空值不提交，交由服务端判定 invalid-arg。
                const args = {};
                const row = customButton.closest('.dev-ctrl-row');
                if (row) {
                    row.querySelectorAll('[data-custom-arg]').forEach(input => {
                        const value = String(input.value || '').trim();
                        if (value !== '') args[input.dataset.customArg] = value;
                    });
                }
                void sendCommand(device, {
                    command: 'custom',
                    action: customButton.dataset.customCmd,
                    args
                });
                return;
            }
            const button = event.target.closest('[data-cmd]');
            if (!button || !device || !device.id) return;
            const cmd = button.dataset.cmd;
            if (cmd === 'rotate') {
                const input = $('#devCtrlAzimuth');
                void sendCommand(device, {command: 'rotate', azimuth: input ? Number(input.value) : NaN});
            } else if (cmd === 'stop') {
                void sendCommand(device, {command: 'stop'});
            } else if (cmd === 'select') {
                const port = $('#devCtrlPort');
                const outlet = $('#devCtrlOutlet');
                void sendCommand(device, {
                    command: 'select',
                    port: port ? port.value : '',
                    outlet: outlet ? outlet.value : ''
                });
            } else if (cmd === 'amp_set') {
                // 下发内容由型号描述表给出，页面不再自带一份命令映射。
                let delta = null;
                try {
                    delta = JSON.parse(button.dataset.ampDelta || '');
                } catch (error) {
                    delta = null;
                }
                if (delta && typeof delta === 'object' && Object.keys(delta).length) {
                    void sendCommand(device, {command: 'amp_set', args: delta});
                }
            }
        });
        $('#devControl').addEventListener('change', event => {
            if (event.target.id !== 'devCtrlSeat') return;
            commandSeat = event.target.value || null;
        });
        $('#devControl').addEventListener('pointerdown', event => {
            const button = event.target.closest('[data-tower]');
            const device = selectedValue();
            if (!button || !device || !device.id) return;
            event.preventDefault();
            startTower(device, button.dataset.tower);
        });
        document.addEventListener('pointerup', stopTower);
        window.addEventListener('blur', stopTower);

        $('#devForm').addEventListener('submit', submitForm);
        // 浏览器原生 required 拦截时，在表单内给出字段级中文提示，而不是只弹「请填写此字段」。
        $('#devForm').addEventListener('invalid', event => {
            event.preventDefault();
            hideToast();
            showFieldError(event.target, t('dev.form.required', {field: fieldLabelOf(event.target)}));
        }, true);
        $('#devForm').addEventListener('input', event => {
            formDirty = true;
            clearFieldErrors(event.target.form);
        });
        $('#devForm').addEventListener('change', event => {
            if (!event.target) return;
            clearFieldErrors(event.target.form);
            // 切手动或切到「不接入」立刻收起只服务于自动接入的字段；只改可见性，输入值原样保留。
            /* 分组改成「不产出 DOM」以后，改这两个下拉必须重画表单——只改 class 不成立（§2 / 事故 0a）。
             * 下拉当前值先抓进草稿覆盖，重建时按覆盖值渲染，否则会弹回库里那份。 */
            if (event.target.matches('select[name="access_method"]')) {
                const methodEl = event.target.form.querySelector('[name="access_method"]');
                // §8.3：先抓当前表单值，重绘后回填名称/备注/波段/地址/电台身份等仍存在的控件。
                capturePendingForm(event.target.form);
                const overlays = draftOverlays();
                setDraftOverlays({
                    // 切出 custom 分支就把协议草稿覆盖清掉，回来时按库里那份渲染（0a 的三分支互斥）。
                    kind: event.target.value !== 'custom' ? '' : overlays.kind,
                    access: {method: methodEl ? String(methodEl.value || '') : ''}
                });
                formDirty = false;
                formSignature = null;
                renderInspector();
                // 接入方式本身仍是未保存修改；重绘只是为了让字段分组立即生效。
                formDirty = true;
                return;
            }
            /* 协议/链路换了，读写映射的列集与连接项集合都变：只重画 .dev-custom-block 内部，
             * 不调 renderInspector()（问题 5.4）——波段、端口、连线、台账与滚动位置都不动，
             * 未保存的连接项按同名回填，列集对不上的字段行按 §7 丢弃。 */
            if (event.target.matches('select[name="custom_protocol"], select[name="custom_preset"], select[name="custom_conn_via"]')) {
                repaintCustomBlock(event.target.form);
                formDirty = true;
                return;
            }
            // 功放品牌/型号决定字段集合；切换时保留已填写的地址与凭据。
            if (event.target.matches('select[name="cfg_amp_brand"], select[name="cfg_amp_model"]')) {
                refreshAmpConfigFields();
                return;
            }
            if (event.target.matches('select[name="cfg_rotator_brand"], select[name="cfg_rotator_model"], select[name="cfg_rotator_protocol"], select[name="cfg_link_access"]')) {
                refreshRotatorConfigFields();
                return;
            }
            if (event.target.matches('select[name="cfg_switch_brand"], select[name="cfg_switch_model"]')) {
                refreshSwitchConfigFields();
                return;
            }
            // 选中一条发现结果只把地址回填进输入框，保存才落库。
            if (event.target.matches('select[name="cam_found"]')) {
                applyCameraFound(event.target);
                return;
            }
            if (!event.target.matches('select[name="cfg_computer"], select[name="cfg_model"]')) return;
            // 切换计算机名时按新机器过滤型号；换型号时同步更新“是否已知组合”的提示。
            refreshCandidateControls();
        });
        $('#devForm').addEventListener('click', event => {
            if (event.target && event.target.id === 'devCandidateRefresh') {
                event.preventDefault();
                void loadCandidates(true);
                return;
            }
            const discover = event.target.closest ? event.target.closest('[data-cam-discover]') : null;
            if (discover) {
                event.preventDefault();
                void runCameraDiscovery(discover);
            }
        });
        $('#devForm').addEventListener('click', event => {
            if (event.target.id === 'devDelete') void removeSelected();
            const addRow = event.target.closest ? event.target.closest('[data-add-row]') : null;
            if (addRow) {
                event.preventDefault();
                appendCustomRow(addRow);
                return;
            }
            const removeRow = event.target.closest ? event.target.closest('[data-remove-row]') : null;
            if (removeRow) {
                event.preventDefault();
                const row = removeRow.closest('.dev-custom-row');
                if (row) row.remove();
                formDirty = true;
                return;
            }
            if (event.target.id === 'devProbeAccess') {
                event.preventDefault();
                void probeCustomAccess(event.target);
            }
        });
        document.addEventListener('keydown', event => {
            if (!active) return;
            const element = document.activeElement;
            const tag = element ? element.tagName : '';
            const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(tag) || !!(element && element.isContentEditable);
            if (event.key === 'Escape') {
                hideTypeMenu();
                return;
            }
            if ((event.ctrlKey || event.metaKey) && !event.altKey && String(event.key).toLowerCase() === 'a') {
                if (typing) return;
                event.preventDefault();
                selectAllNodes();
                return;
            }
            if (event.key !== 'Delete') return;
            if (typing) return;
            if (selectedWire) {
                void deleteSelectedWire();
                return;
            }
            if (selectedKeys.size) void removeSelected();
        });
    }

    function show() {
        active = true;
        applyLabels();
        void refresh({force: true});
        // 提前拉一次 N1MM 候选，选中电台时下拉已就绪。
        void loadCandidates(false);
        if (timer) clearInterval(timer);
        timer = setInterval(() => {
            if (active && !document.hidden) void refresh({scheduled: true});
        }, POLL_MS);
    }

    function hide() {
        active = false;
        stopTower();
        dragging = null;
        selectedWire = null;
        wiring = null;
        rfWiring = null;
        ctlWiring = null;
        marquee = null;
        $('#devMarquee')?.remove();
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
    }

    function resize() {
        renderWires(canvasNodes());
    }

    return {init, show, hide, refresh, resize};
}
