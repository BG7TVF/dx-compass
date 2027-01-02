'use strict';

/**
 * 设备接入第一阶段的读层服务。
 *
 * 只做三件事：
 *   1. 设备树/天线波段/安装偏移的配置读写（配置本身不是设备写操作）；
 *   2. 只读状态投影：设备在线状态、TX 上报源、席位→天线归属三色、塔二态；
 *   3. 通用 TX / 设备状态上报入口（用户自研装置 → 本项目，只接收不驱动）。
 *
 * 明确不做：任何设备控制指令、自动归属写回、型号/厂商适配。
 */

const storage = require('../storage');
const model = require('./model.js');
const batch = require('./batch.js');
const layout = require('./layout.js');
const rf = require('./rf.js');
const control = require('./control.js');
const ownership = require('./ownership.js');
const runtime = require('./runtime.js');
const tower = require('./tower.js');
const tx = require('./tx.js');
const commands = require('./commands.js');
const events = require('./events.js');
const rotatorLink = require('./rotator-link.js');
const ampLink = require('./amp-link.js');
const ampModels = require('./amp-models.js');
const rotatorModels = require('./rotator-models.js');
const relay = require('./relay.js');
const towerHold = require('./tower-hold.js');
const switchModels = require('./switch-models.js');
const switchLink = require('./switch-link.js');
// 快捷转向预设：按“席位 + 旋转器”存服务端，换浏览器不丢。
const rotatorPresets = require('./rotator-presets.js');
// 12 类设备的预置字段表（B1）：装载即与 model.js 的白名单自检，快照原样下发给界面渲染。
const fieldTables = require('./field-tables.js');
// 字段表是静态数据，算一次常驻；自检有问题说明表与白名单已经对不上，直接抛在启动期。
if (fieldTables.SELF_CHECK_PROBLEMS.length) {
    throw new Error(`设备字段表与 config 白名单不一致：${fieldTables.SELF_CHECK_PROBLEMS.join('；')}`);
}
const FIELD_TABLES = fieldTables.fieldTableContract();
const bandLink = require('./band-link.js');
const access = require('./access.js');
const localSerial = require('./custom/local.js');
const customKernel = require('./custom/index.js');
const customPoll = require('./custom/poll.js');
const customPresets = require('./custom/presets/index.js');
const customSchema = require('./custom/schema.js');
const customVendor = require('./custom/vendor.js');
/*
 * 连接项与字段/命令编辑器的取值域（B2）：装载时从归一化用的同一份常量算一次，随快照下发。
 * 界面不得再自持任何上限数字 —— 后端对连接项超长是静默截断，界面写小了用户填不满，
 * 写大了用户以为存下了、实际尾部被吃掉。
 */
const CONNECTION_FIELD_CONTRACT = customSchema.connectionFieldContract();
const CUSTOM_FIELD_CONTRACT = customSchema.fieldContract();
const cameras = require('../cameras');
/* 手动塔的方向靠按住帧续命：客户端每 500ms 续一次，1.5 秒（三帧）没有新
 * hold 就视为已松手。没有这条兜底时，丢失 mouseup / 关闭页面会把方向留在
 * 库里，刷新后的首屏就显示上一次的「上升中」。阈值与真实继电器塔的看门狗
 * 一致，慢链路上两条续期帧没到也不会误判成松手。 */
const MANUAL_TOWER_HOLD_MS = 1500;

commands.setTransports({
    rotate: context => rotatorLink.rotate(context.device, context.azimuth,
        {devices: context.devices, links: context.links}),
    stop: context => rotatorLink.stop(context.device, {devices: context.devices, links: context.links}),
    select: context => relay.pulse(context.device, context.channel, context.pulseMs),
    switchSelect: context => switchLink.select(context.global, context.device, context.port,
        context.outlet, context.now, {devices: context.devices, links: context.links}),
    towerHold: context => towerHold.hold(context.global, context.device, context.direction, context.seat, context.now),
    towerRelease: context => towerHold.release(context.global, context.device, context.now),
    ampSet: context => ampLink.publish(context.device, context.delta, context.now, context.global)
});

const DEVICE_REPORT_TIMEOUT_MS = 10000;
const SOURCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/**
 * 主动广播出口：flow 的广播节点把 `node.send` 注册进来，lib 才能在下发确认
 * （markSwitchVerified）那一刻推一条，而不是等页面下一次拉快照。
 * 没有注册时静默丢弃，独立测试与脚本照常跑。
 */
function setBroadcastSink(fn) {
    events.setSink(fn);
}

function asRows(rows) {
    return Array.isArray(rows) ? rows : [];
}

function splitRows(rows) {
    const devices = [];
    const sources = [];
    const links = [];
    const controlLinks = [];
    for (const row of asRows(rows)) {
        if (!row || typeof row !== 'object') continue;
        const kind = String(row.kind === undefined || row.kind === null ? 'device' : row.kind).toLowerCase();
        if (kind === 'tx') sources.push(storage.devices.toTxSource(row));
        else if (kind === 'rf') links.push(storage.devices.toRfLink(row));
        else if (kind === 'ctl') controlLinks.push(storage.devices.toControlLink(row));
        else {
            const device = storage.devices.toDevice(row);
            // 启动回填与读取兜底共用同一份推导：列还没补上的旧库、回填中途失败的行，
            // 读出来也带接入方式，界面与下发链路的判定不会退化成「空 = 未知」。
            if (!device.access_method) {
                const inferred = access.inferLegacy(device);
                device.access_method = inferred.access_method;
                if (!device.access_json || !Object.keys(device.access_json).length) {
                    device.access_json = inferred.access_json;
                }
            }
            // 切换器/矩阵的路数由型号定义派生，读时就统一，避免面板与拓扑各算一套。
            if (device.type === 'switch' || device.type === 'matrix') {
                device.port_plan = switchModels.portPlanFor(device);
            }
            // 电台身份单一真值源后的只读投影（矩阵 §4），详见函数注释。
            if (device.type === 'radio') projectRadioIdentity(device);
            devices.push(device);
        }
    }
    return {devices, sources, links, controlLinks};
}

/**
 * 电台身份只读投影：把 access_json.identity 的 computer / radio_name 映回 config 视图。
 *
 * 矩阵 §4 把 radio 的身份真值源从 config_json 迁到 access_json.identity 后，
 * CONFIG_ALLOWED.radio 收敛为 ['seat']，存量的 config.computer / config.model 在保存时
 * 就不再有值；而席位归属（ownership.js `seatForRadio`）与发射判定（tx.js）这两个消费者
 * 仍按 config 读。这里在**读取路径**做一次投影，让老消费者不改也能拿到身份——
 * 不回写数据库，库里 radio 的 config_json 不再承载身份，真值源只有一个。
 * config 里已有非空值时以 config 为准（未回填的旧库行为不变）。
 */
function projectRadioIdentity(device) {
    const identity = device.access_json && typeof device.access_json === 'object'
        ? device.access_json.identity : null;
    if (!identity || typeof identity !== 'object') return;
    if (!device.config || typeof device.config !== 'object') device.config = {};
    if (!String(device.config.computer || '').trim() && String(identity.computer || '').trim()) {
        device.config.computer = String(identity.computer);
    }
    if (!String(device.config.model || '').trim() && String(identity.radio_name || '').trim()) {
        device.config.model = String(identity.radio_name);
    }
}

function nowDate(value) {
    return value instanceof Date ? value : new Date(value === undefined ? Date.now() : value);
}

/**
 * 哪些类型根本没有状态源：纯 RF 无源部件、没有回读的切换器/矩阵。
 * 这些设备永远不会有遥测，界面应显示「无状态源」而不是「状态未知」。
 */
const NO_STATE_SOURCE_TYPES = new Set([
    'antenna', 'bpf', 'combiner', 'serial', 'camera',
    'tuner', 'notch', 'lna', 'balun', 'spd', 'coupler', 'dummy', 'divider'
]);

/** 通过通用上报接口（POST /api/devices action=report）拿状态的类型。 */
const REPORT_STATE_TYPES = new Set(['swr', 'tower']);

/**
 * 快照下发的「类型 → 接入方式取值域」（docs/device-field-matrix.md §3 契约落地）。
 * 界面只读这份渲染选择器，不再自己按全局 CONTROL_METHODS 拼，
 * 于是没有原厂型号表的 swr / tower 再也拿不到 vendor 这个死选项（缺陷 U2）。
 * 列全 7 个有取值域的类型；camera / serial / 无源件不出键 = 不产出选择器。
 */
const METHOD_OPTION_TYPES = ['radio', 'swr', 'tower', 'amp', 'rotator', 'switch', 'matrix'];

function methodOptionsByType() {
    const out = {};
    for (const type of METHOD_OPTION_TYPES) out[type] = access.methodOptions(type);
    return out;
}

function hasAddress(device) {
    const config = device && device.config && typeof device.config === 'object' ? device.config : {};
    return !!String(config.host || '').trim();
}

function deviceStatus(entry, nowMs) {
    if (!entry) return {state: 'unknown', online: false, last_report: null, age_ms: null};
    const reported = Number.isFinite(entry.last_report_ms) ? entry.last_report_ms : null;
    const attempted = Number.isFinite(entry.comm_error_ms) ? entry.comm_error_ms : null;
    // 最近一次轮询失败且之后没有再成功上报：明确是通信问题，带上原因。
    if (entry.comm_error && (reported === null || attempted > reported)) {
        return {
            state: 'offline',
            online: false,
            last_report: entry.last_report || null,
            age_ms: reported === null ? null : Math.max(0, nowMs - reported),
            error: entry.comm_error
        };
    }
    if (reported === null) return {state: 'unknown', online: false, last_report: null, age_ms: null};
    const age = Math.max(0, nowMs - reported);
    return {
        state: age <= DEVICE_REPORT_TIMEOUT_MS ? 'online' : 'offline',
        online: age <= DEVICE_REPORT_TIMEOUT_MS,
        last_report: entry.last_report || null,
        age_ms: age
    };
}

/** 电台在线状态来自绑定的席位（N1MM RadioInfo），不是设备上报。 */
function radioStatus(device, seat, seatView, radio, heartbeatTimeoutMs) {
    if (!seat || !seatView) {
        return {state: 'unbound', online: false, last_report: null, age_ms: null, seat: seat || '', radio: null};
    }
    const online = !!seatView.online;
    return {
        state: online ? 'online' : 'offline',
        online,
        last_report: seatView.last_seen || null,
        age_ms: seatView.age_ms === null || seatView.age_ms === undefined ? null : seatView.age_ms,
        seat,
        timeout_ms: heartbeatTimeoutMs,
        radio: radio ? {
            freq_khz: Number.isFinite(Number(radio.freqKhz)) ? Number(radio.freqKhz) : null,
            mode: radio.mode || '',
            band: seatView.band || '',
            is_transmitting: radio.isTransmitting === true,
            operator: radio.opCall || '',
            radio_nr: radio.radioNr || '',
            ts: radio.ts || null
        } : null
    };
}

/**
 * 功放：MQTT 型号看连接状态；串口/ASCII 型号看解析出的控制地址（直连或经串口服务器）。
 * 两者都不以“最近一次数据时间”判离线，避免心跳去重/低频轮询被误判。
 */
function ampStatus(device, entry, nowMs, address) {
    const transport = ampModels.transportOf((device && device.config) || {});
    const configuredAddress = transport === 'mqtt'
        ? ampLink.configured(device)
        : !!(address && address.mode !== 'unconfigured');
    if (!configuredAddress) {
        const config = (device && device.config) || {};
        const hasAddress = transport === 'mqtt'
            ? !!config.host
            : !!(config.host || (address && address.via));
        return {
            state: hasAddress ? 'awaiting' : 'no-source',
            online: false,
            last_report: null,
            age_ms: null,
            amp: entry && entry.amp ? entry.amp : null
        };
    }
    const reported = Number.isFinite(entry && entry.last_report_ms) ? entry.last_report_ms : null;
    if (entry && entry.amp_connected === true) {
        return {
            state: 'online',
            online: true,
            last_report: entry.last_report || null,
            age_ms: reported === null ? null : Math.max(0, nowMs - reported),
            amp: entry.amp || null
        };
    }
    if (entry && entry.comm_error) {
        return {
            state: 'offline',
            online: false,
            last_report: entry.last_report || null,
            age_ms: reported === null ? null : Math.max(0, nowMs - reported),
            error: entry.comm_error,
            amp: entry.amp || null
        };
    }
    return {state: 'awaiting', online: false, last_report: null, age_ms: null, amp: entry && entry.amp ? entry.amp : null};
}

/** 切换器/矩阵：状态源是型号协议的回读，不是通用上报。 */
function switchConfigured(device, address) {
    const config = (device && device.config) || {};
    /* 自定义内核设备没有品牌/型号，transportOf 会回落成 relay 并要求 relay_url，
     * 于是一台配好 MQTT 协议的切换器被显示成「未配置」。协议存在即算配置完成。 */
    const method = String(device && device.access_method || '').trim().toLowerCase();
    if (method === 'custom' && customKernel.protocolOf(device)) return true;
    if (switchModels.transportOf(config, device.type) === 'relay') return !!(config.relay_url || '').trim();
    return !!(address && address.mode !== 'unconfigured');
}

/** 切换器/矩阵实际使用的传输协议：自定义设备按 access_json，不显示成 relay。 */
function switchProtocol(device) {
    const config = (device && device.config) || {};
    const method = String(device && device.access_method || '').trim().toLowerCase();
    if (method === 'custom') {
        return customKernel.protocolOf(device) || switchModels.protocolOf(config, device.type);
    }
    return switchModels.protocolOf(config, device.type);
}

/**
 * 切换器的回读证据（修「心跳已到仍显示从未上报/未验证」）。
 *
 * 回读时间按三级取：`state.last_readback_ms`（只有带回读的型号才写）→
 * `entry.last_report_ms`（B 档上报 / 心跳直灌）→ `custom.last_report_ms`
 * （轮询读缓存写回）。自定义设备只有后两者，过去投影只读第一项，于是
 * 心跳 2 秒前还在跳，界面上仍是「从未上报」。
 *
 * 心跳同时是「已切换」的证据：下发那一刻只能记 unverified（publish 成功 ≠
 * 设备动过），之后设备把状态报回来才算 verified。判定放在投影侧而不是写入侧：
 * 轮询、B 档上报、以后新增的直灌路径都汇到同一份运行态，投影处判一次就够，
 * 互锁用的 selections 仍然只认带 ports 的真回读，安全口径不变。
 */
/**
 * 回读口位是否与本次下发目标一致。没有下发记录时返回 false：
 * 调用方只在「有目标要核对」的场景用它，不能凭心跳就冒充切换成功。
 * 归一规则（ant4 / ANT04 / 4 / out4、键大小写）在 switch-models 里统一。
 */
function switchPositionsMatch(commanded, ports) {
    return switchModels.positionsMatch(commanded, ports);
}

/**
 * 设备当前的回读口位。
 *
 * 有回读的型号把口位写在 state.ports；dx-json 一类自定义设备没有这条通道，
 * 口位在轮询字段里（预设的 `ports` 字段，形如 {in:'ant4'}）。这里把两种来源
 * 合成一份，否则「回读位置和目标一致」永远无从判断，正常设备会一直停在未回读。
 */
function readbackPorts(state, custom) {
    const fromState = state && state.ports && typeof state.ports === 'object' ? state.ports : null;
    const fromValues = switchModels.portsFromValues(custom && custom.values);
    /* 命令记录的可能是新目标，运行态里还停着上一次的口位；两个来源都要交给
     * 比对判断，不能因为 state.ports 有值就遮住轮询字段里的新回读。 */
    return {fromState, fromValues};
}

/* 命令与回读帧的时间容差：同毫秒/略早于命令时间的帧也要能用于比对。 */
const FRAME_TOLERANCE_MS = 200;

function switchReadback(device, entry, state, nowMs) {
    const custom = entry && entry.custom && typeof entry.custom === 'object' ? entry.custom : null;
    const stamps = [];
    if (entry && Number.isFinite(entry.last_report_ms)) stamps.push(entry.last_report_ms);
    if (custom && Number.isFinite(custom.last_report_ms)) stamps.push(custom.last_report_ms);
    const heartbeat = stamps.length ? Math.max(...stamps) : null;
    const at = state && Number.isFinite(state.last_readback_ms) ? state.last_readback_ms : heartbeat;
    const commanded = entry && Number.isFinite(entry.last_command_ms) ? entry.last_command_ms : null;
    const sources = readbackPorts(state, custom);
    const matchPorts = switchPositionsMatch(state && state.commanded, sources.fromState) ? sources.fromState
        : (switchPositionsMatch(state && state.commanded, sources.fromValues) ? sources.fromValues : null);
    const ports = matchPorts || sources.fromState || sources.fromValues;
    /* 心跳只证明设备在说话。要升级成「回读确认」，口位必须已经和本次目标对上：
     * 命令后有心跳、但设备没动（位置仍是旧值）或根本没有位置回读的设备，
     * 过去会被这里直接判成 verified，OP 就弹绿色「已切换到 …」的假成功。
     * 也不能只认 unverified：dx-json 有回读的设备命令后写的是 pending。 */
    /* 帧的采用只看「帧时间 vs 命令发出时间」，不看 ACK 记账时间：设备常在命令
     * 后第一帧就报新口位，那一帧可能与 ACK 同毫秒甚至早几毫秒到，严格比较会把
     * 它判成命令前的旧帧，于是白等下一拍心跳。给 200ms 容差。 */
    const promoted = !!state && state.state !== 'verified'
        && heartbeat !== null
        && (!Number.isFinite(commanded) || heartbeat >= commanded - FRAME_TOLERANCE_MS)
        && !!matchPorts;
    return {
        custom,
        heartbeat,
        at,
        ports,
        age: at === null ? null : Math.max(0, nowMs - at),
        // 心跳的时效窗口按设备自己的 presence.stale_ms（预设 15s/60s），
        // 用通用 10s 会把心跳较慢的设备误判成离线。
        fresh: heartbeat !== null && nowMs - heartbeat <= heartbeatWindowMs(device),
        verified: !!state && (state.state === 'verified' || promoted),
        /* 设备按 msg_id 确认过这条切换（ACK）：比心跳更强的「它收到了」证据，
         * 但仍不是回读——口位（ports）只能来自设备自己的状态报文。
         * 单独给一个 acked，界面据此把「未回执」改成「已回执·未回读」。 */
        acked: !!state && state.acked === true &&
            (!Number.isFinite(Number(state.acked_ms)) || !Number.isFinite(commanded)
                || Number(state.acked_ms) >= commanded)
    };
}

/** 心跳时效窗口：自定义设备读 presence.stale_ms，其余沿用通用上报超时。 */
function heartbeatWindowMs(device) {
    const presence = device && device.access_json && typeof device.access_json === 'object'
        ? device.access_json.presence : null;
    const raw = Number(presence && presence.stale_ms);
    return Number.isFinite(raw) && raw >= 500 ? raw : DEVICE_REPORT_TIMEOUT_MS;
}

/**
 * 切换器在线口径（status 与 switches 共用，画布卡片与属性面板不能再打架）。
 *
 * `state.online` 只是「上次下发被接受」的旧标记，没有时间戳：broker 断开后
 * 它会一直是 true。设备有轮询/心跳信号时只看信号的时效；完全没有信号源
 * （串口脉冲继电器）才退回命令标记——这类设备本来就没有回读。
 */
function switchOnline(device, state, evidence) {
    const hasSignal = !!evidence.custom || evidence.heartbeat !== null;
    if (hasSignal) return !!(evidence.custom && evidence.custom.online) || evidence.fresh;
    return !!(state && state.online === true);
}

function switchStatus(device, entry, nowMs, address) {
    const state = entry && entry.switch && typeof entry.switch === 'object' ? entry.switch : null;
    /* 自定义设备在线与否由轮询写 entry.custom；切换器视图也必须读同一份信号，
     * 否则会出现 customs.online=true 而 switches.online=false 的矛盾口径。 */
    const evidence = switchReadback(device, entry, state, nowMs);
    const custom = evidence.custom;
    const customOnline = !!(custom && custom.online);
    const configured = switchConfigured(device, address);
    const lastReport = evidence.at === null ? null : new Date(evidence.at).toISOString();
    if (!state) {
        /* 还没下发过命令，但设备可能已经在报（轮询/心跳）。这里过去写死
         * awaiting，于是心跳 0.5 秒前刚到的切换器仍显示「等待首次上报」，
         * 同时 online 又是 true —— 两句话互相打架。判定顺序改成：
         * 在线 → 未回读；有历史上报但已过期 → 通信中断；一次都没报过 → 等待首次上报。 */
        const online = customOnline || evidence.fresh;
        if (!online && evidence.at !== null) {
            return {
                state: 'offline',
                online: false,
                last_report: lastReport,
                age_ms: evidence.age,
                error: (custom && custom.last_error) || null
            };
        }
        return {
            state: online ? (evidence.verified ? 'online' : 'unverified')
                : (configured ? 'awaiting' : 'no-source'),
            online,
            last_report: lastReport,
            age_ms: evidence.age,
            error: online ? null : (custom && custom.last_error) || null
        };
    }
    /* state.online 只是「上次下发被接受」的旧标记，没有时间戳，不能当成存活证据：
     * broker 断开后它会一直是 true，画布卡片就永远显示在线。判定收在 switchOnline，
     * 与 switchView 共用同一份口径。 */
    const online = switchOnline(device, state, evidence);
    /* 有信号但已过期 = 通信中断，哪怕历史上回读过（state.state==='verified'）。
     * 过去这里只看 error 才归 offline，没有 error 就落回 'online'，
     * 于是 online=false 与 state='online' 同时出现在界面上。 */
    if (!online) {
        return {
            state: 'offline',
            online: false,
            last_report: lastReport,
            age_ms: evidence.age,
            error: state.error || (custom && custom.last_error) || null,
            switch_state: state.state || 'unknown'
        };
    }
    // 已连上、命令已下发、但设备还没报回状态：这是独立的“未验证”，不是等待回读。
    if (state.state === 'unverified' && !evidence.verified) {
        return {
            state: 'unverified',
            online: true,
            last_report: lastReport,
            age_ms: evidence.age,
            switch_state: 'unverified'
        };
    }
    return {
        state: evidence.verified ? 'online' : 'unverified',
        online: true,
        last_report: lastReport,
        age_ms: evidence.age,
        switch_state: evidence.verified ? 'verified' : (state.state || 'unknown')
    };
}

/** 按“有没有状态源”给出语义，而不是一律 unknown。 */
function statusForDevice(device, entry, nowMs, address) {
    // 手动设备是刻意不接入，和“无状态源”“通信中断”都不是一回事。
    // 无源类型（天线、合路器）没有接入通道，即便存量数据写着 manual 也按无状态源处理。
    /*
     * 判定口径统一走 `access.isManual()`（矩阵 §3 A4）：真值源是接入方式，
     * `access_mode` 只是它的派生列。电台是例外——它只有报文接入这一条路，
     * 存量 access_mode='manual' 的行不再被强制成「手动/离线」徽标，
     * 报文本来就在收，状态继续走下面真实的接入判定。
     */
    if (access.isManual(device)) {
        return {state: 'manual', online: false, last_report: null, age_ms: null, amp: null};
    }
    if (device.type === 'amp') return ampStatus(device, entry, nowMs, address);
    if (device.type === 'switch' || device.type === 'matrix') {
        return switchStatus(device, entry, nowMs, address);
    }
    const base = deviceStatus(entry, nowMs);
    // 真有人上报过（在线、超时或通信失败）就按上报说话。
    if (base.state !== 'unknown') return base;
    if (NO_STATE_SOURCE_TYPES.has(device.type)) {
        return {state: 'no-source', online: false, last_report: null, age_ms: null};
    }
    if (device.type === 'rotator') {
        return hasAddress(device)
            ? {state: 'awaiting', online: false, last_report: null, age_ms: null}
            : {state: 'no-source', online: false, last_report: null, age_ms: null};
    }
    if (REPORT_STATE_TYPES.has(device.type)) {
        // 配置了地址的驻波表走通用上报；塔由继电器上报限位。
        if (device.type === 'swr' && !hasAddress(device)) {
            return {state: 'no-source', online: false, last_report: null, age_ms: null};
        }
        return {state: 'awaiting', online: false, last_report: null, age_ms: null};
    }
    return {state: 'no-source', online: false, last_report: null, age_ms: null};
}

function rotatorView(device, entry, nowMs) {
    /* 手动旋转器没有遥测，但操作员的确认就是位置：
     * state 仍标 manual（区别于在线/中断），角度按确认值原样给出，
     * 罗盘、覆盖扇形、天线指向读的都是这一份，界面才不用等回报。 */
    const manual = access.isManual(device);
    if (!entry) {
        return {
            state: manual ? 'manual' : 'unknown',
            physical_azimuth: null,
            target_azimuth: null,
            motion_state: 'unknown',
            last_commander: null,
            last_report: null,
            age_ms: null
        };
    }
    const status = deviceStatus(entry, nowMs);
    const physical = Number.isFinite(entry.azimuth) ? entry.azimuth : null;
    const target = Number.isFinite(entry.target_azimuth) ? entry.target_azimuth : null;
    let motion = 'unknown';
    if (entry.moving) {
        motion = 'moving';
    } else if (physical !== null && target !== null) {
        const delta = Math.abs(physical - target);
        const difference = Math.min(delta, 360 - delta);
        if (difference <= 1) {
            motion = 'settled';
        } else {
            const travelMs = (Number(device && device.travel_timeout_sec) || 120) * 1000;
            const commanded = Number(entry.last_command_ms);
            motion = Number.isFinite(commanded) && nowMs - commanded <= travelMs ? 'moving' : 'unknown';
        }
    }
    return {
        state: manual ? 'manual' : status.state,
        physical_azimuth: physical,
        target_azimuth: target,
        motion_state: motion,
        last_commander: entry.last_commander || null,
        last_report: status.last_report,
        age_ms: status.age_ms
    };
}

/** 切换器/矩阵视图：状态、已确认通路、已下发通路、映射来源与回读表。 */
function switchView(device, entry, nowMs, address, context) {
    const config = (device && device.config) || {};
    const definition = switchModels.resolve(device.type, config.brand, config.model);
    const state = entry && entry.switch && typeof entry.switch === 'object' ? entry.switch : null;
    const evidence = switchReadback(device, entry, state, nowMs);
    const custom = evidence.custom;
    const customOnline = !!(custom && custom.online);
    const mapping = switchModels.mappingFor(device, entry, context);
    return {
        model: (config.model || ''),
        brand: (config.brand || ''),
        protocol: switchProtocol(device),
        readback: !!(definition && definition.readback),
        protocol_verified: (!definition || definition.verified !== false) &&
            !(definition && definition.id === 'antenna-genius' && state && state.ag_mode === 'legacy'),
        control: !definition || definition.control !== false,
        supported: !definition || definition.supported !== false,
        configured: switchConfigured(device, address),
        // 心跳到达即「已切换」的证据：过去固定停在 unverified，设备报回来也不动。
        // ACK 更早说明设备收到了命令，但口位仍未回读，单列 acked 不冒充 verified。
        state: access.isManual(device) ? 'manual'
            : (state ? (evidence.verified ? 'verified'
                : (evidence.acked ? 'acked' : state.state || 'unknown'))
                : (switchConfigured(device, address) ? 'waiting' : 'no-source')),
        verified: evidence.verified,
        acked: evidence.acked,
        stale: !!((state && state.stale === true) || (custom && custom.stale)),
        // 与 status 同一份在线判定：心跳过期后两边一起转离线。
        online: switchOnline(device, state, evidence),
        // 口位来自 state.ports 或设备轮询字段（dx-json 的 ports），两处合成一份。
        ports: evidence.ports || null,
        commanded: state && state.commanded ? state.commanded : null,
        antenna_bands: mapping,
        port_mapping: mapping.ports,
        conflicts: mapping.conflicts,
        antennas: mapping.antennas,
        bands: mapping.bands,
        error: (state && state.error) || (!customOnline && custom && custom.last_error) || null,
        last_readback: evidence.at === null || evidence.at === undefined
            ? null : new Date(evidence.at).toISOString(),
        age_ms: evidence.age,
        /* 最近一次「等回读」的探针诊断：现场排查「有回读却迟迟不确认」时，
         * 直接看这里就知道探针跑没跑、since 走到哪、读到哪一帧、报什么错。 */
        readback_probe: state && state.readback_probe ? state.readback_probe : null
    };
}

function deviceConfig() {
    return {
        seat_heartbeat_timeout_ms: ownership.SEAT_HEARTBEAT_TIMEOUT_MS,
        device_report_timeout_ms: DEVICE_REPORT_TIMEOUT_MS,
        tx_source_timeout_ms: tx.DEFAULT_TIMEOUT_MS
    };
}

/** 切换器/矩阵的两份通路口径：verified 用于互锁，commanded ∪ verified 用于归属。 */
function switchSelectionViews(entries) {
    const selections = {};
    const intentSelections = {};
    for (const id of Object.keys(entries || {})) {
        const state = entries[id] && entries[id].switch;
        if (!state || typeof state !== 'object') continue;
        // 只有设备回读确认的通路才参与 RF 可达与互锁；只写设备按“选择未知”处理。
        const verified = state.state === 'verified'
            && state.ports && typeof state.ports === 'object' ? state.ports : null;
        if (verified) selections[id] = verified;
        const commanded = state.commanded && typeof state.commanded === 'object' ? state.commanded : null;
        if (verified || commanded) intentSelections[id] = Object.assign({}, commanded, verified);
    }
    return {selections, intentSelections};
}

function snapshot(global, rows, now) {
    const at = nowDate(now);
    const nowMs = at.getTime();
    const {devices, sources, links, controlLinks} = splitRows(rows);
    const entries = runtime.read(global);
    const leases = runtime.pruneLeases(global, nowMs);
    const config = deviceConfig();
    /* 天线切换的归属另用一份口径：下发过但还没被回读证实的通路（commanded）
     * 也传给投影。共享矩阵常常没有读回，只认回读的话按钮点下去谁都不算占用，
     * 画面永远是绿的。互锁与 RF 可达告警照旧只用上面这份 verified，
     * 安全口径不松，只是“这段同轴归谁”改看操作员要求接通的那一路。 */
    const switchViews = switchSelectionViews(entries);
    const selections = switchViews.selections;
    const intentSelections = switchViews.intentSelections;

    const addresses = control.addressMap(devices, controlLinks);
    const statuses = {};
    const towers = {};
    const rotators = {};
    const switches = {};
    const controls = {};
    const customs = {};
    const rotatorAzimuths = {};
    for (const device of devices) {
        const entry = entries[device.id] || null;
        statuses[device.id] = statusForDevice(device, entry, nowMs, addresses[device.id]);
        const lease = leases[device.id] || null;
        const switchState = entry && entry.switch && typeof entry.switch === 'object' ? entry.switch : null;
        /* 手动塔：最后一条 hold 超过 1 秒没续期就当已松手，不再对外报方向。
         * 自动塔的方向由看门狗维护，这里不动。 */
        let towerDirection = (entry && entry.tower_direction) || null;
        if (towerDirection && access.isManual(device) && entry.last_command === 'tower_hold') {
            const heldAt = Number(entry.last_command_ms) || 0;
            if (!heldAt || nowMs - heldAt > MANUAL_TOWER_HOLD_MS) towerDirection = null;
        }
        controls[device.id] = {
            lease: lease ? {seat: lease.seat, expires_ms: lease.expires_ms} : null,
            last_commander: (entry && entry.last_commander) || null,
            last_command: (entry && entry.last_command) || null,
            last_command_id: (entry && entry.last_command_id) || null,
            target_azimuth: entry && Number.isFinite(entry.target_azimuth) ? entry.target_azimuth : null,
            ports: switchState && switchState.state === 'verified' ? switchState.ports : null,
            commanded_ports: switchState ? switchState.commanded || null : null,
            switch_state: switchState ? switchState.state || null : null,
            tower_direction: towerDirection
        };
        /* 自定义设备的运行态：乐观值 + 在线/陈旧/最近错误。
         * 与 deviceRuntime 分开存放，避免遥测整帧替换把它清空（§3.4）。 */
        const customState = entry && entry.custom && typeof entry.custom === 'object' ? entry.custom : null;
        if (customState || customKernel.isCustom(device)) {
            customs[device.id] = {
                online: !!(customState && customState.online),
                stale: customState ? customState.stale !== false : true,
                values: (customState && customState.values) || {},
                last_action: (customState && customState.last_action) || null,
                last_action_ms: (customState && customState.last_action_ms) || null,
                last_report: (customState && customState.last_report) || null,
                last_error: (customState && customState.last_error) || null
            };
        }
        if (device.type === 'switch' || device.type === 'matrix') {
            switches[device.id] = switchView(device, entry, nowMs, addresses[device.id],
                {devices, links});
        } else if (device.type === 'rotator') {
            rotators[device.id] = rotatorView(device, entry, nowMs);
            // 旋转器离线后不再把旧角度当作当前位置传给天线；
            // 手动旋转器的角度来自操作员确认，本身就是当前位置，照常传下去。
            if ((statuses[device.id].online || access.isManual(device)) &&
                Number.isFinite(entry && entry.azimuth)) {
                rotatorAzimuths[device.id] = entry.azimuth;
            }
        } else if (device.type === 'tower') {
            // 手动塔没有限位回读，也不该显示成“断线/未知”。
            towers[device.id] = access.isManual(device)
                ? {
                    state: 'manual', reason: 'manual', alert: null, limit_top: null, limit_bottom: null,
                    moving: false, last_report: null, age_ms: null
                }
                : tower.resolve({
                device,
                entry,
                now: at,
                limitSwitchType: device.config && device.config.limit_switch_type,
                offlineTimeoutMs: DEVICE_REPORT_TIMEOUT_MS
            });
        }
    }

    const radioStates = (global && typeof global.get === 'function' ? global.get('radioStates') : null) || {};
    /* 回读确认（含「命令后收到心跳」的等价确认）必须同步给归属投影：
     * 设备页已写「回读已确认」时，OP 不能还挂着「已回执·未回读」。
     * 口位确认也可能来自轮询字段（dx-json 的 ports）而不是运行态的 state.ports，
     * 这种情况要把这份口位补进 selections，否则归属投影永远看不到它。 */
    const verifiedSwitches = {};
    for (const id of Object.keys(switches)) {
        verifiedSwitches[id] = switches[id].verified === true;
        if (switches[id].verified && switches[id].ports) {
            selections[id] = Object.assign({}, intentSelections[id] || {}, switches[id].ports);
            intentSelections[id] = Object.assign({}, intentSelections[id] || {}, switches[id].ports);
        }
    }
    const ownershipView = ownership.project({
        devices,
        links,
        selections,
        intentSelections,
        radioStates,
        // TX 源的最近上报时间参与席位离线判定（UDP 与 TX 源都静默才算离线）。
        deviceStates: entries,
        verifiedSwitches,
        now: at,
        heartbeatTimeoutMs: config.seat_heartbeat_timeout_ms,
        txTimeoutMs: config.seat_heartbeat_timeout_ms,
        rotatorAzimuths
    });

    // 电台：状态源是绑定席位的 N1MM RadioInfo（频率/模式/发射），不是设备上报。
    const radioSeats = {};
    for (const device of devices) {
        if (device.type !== 'radio') continue;
        const seat = ownership.seatForRadio(device, ownershipView.seats);
        radioSeats[device.id] = seat;
        const view = seat ? ownershipView.seats.find(item => item.seat === seat) : null;
        statuses[device.id] = radioStatus(
            device, seat, view, seat ? radioStates[seat] || null : null,
            config.seat_heartbeat_timeout_ms
        );
    }

    // 席位计划：按电台属性里的 seat 编号归组（含未绑定自动新建、空白席位自动删除）。
    const seatPlan = ownership.seatPlan({
        devices,
        seats: ownershipView.seats,
        now: at,
        heartbeatTimeoutMs: config.seat_heartbeat_timeout_ms
    });

    // 电台归属席位由 ComputerName + 电台型号派生（seat_no 取电台属性里的席位编号）。
    const publicDevices = layout.withLayouts(devices).map(device => {
        const pub = model.publicDevice(device);
        if (pub.type === 'radio') {
            pub.seat = radioSeats[device.id] || '';
            pub.seat_no = seatPlan.radio_to_no[device.id] || null;
        }
        return pub;
    });

    /* 摄像头登记表跟着设备快照走：设备页增删改摄像头、天线换绑，
     * 全都只经过这一条路径，不必再开一条轮询。摄取子系统起了 ffmpeg、
     * 发了 HTTP 请求，任何异常都不能把设备接口带崩，所以就地吞掉。 */
    try {
        cameras.sync(devices);
    } catch (e) {
        // 忽略：下一份快照再同步。
    }

    return {
        ok: true,
        server_ts: at.toISOString(),
        config,
        devices: publicDevices,
        tree: model.buildTree(devices),
        status: statuses,
        towers,
        rotators,
        switches,
        controls,
        customs,
        ownership: ownershipView,
        seat_plan: seatPlan,
        // 路由记录：天线 → 哪个席位/哪台电台把它接了过来。
        routes: runtime.routes(global),
        // 快捷转向预设：seats[S1][rotator_id] = [null|{label,azimuth} × 8]
        rotator_presets: rotatorPresets.view(global),
        rf: {
            links: links.map(rf.publicLink),
            ports: rf.portMap(devices),
            control: rf.controlPortMap(devices),
            warnings: rf.warnings(devices, links)
        },
        control_links: controlLinks.map(control.publicLink),
        control_addresses: addresses,
        control_warnings: control.warnings(devices, controlLinks),
        // 功放品牌/型号描述表：页面按型号渲染字段、可控制项与状态映射。
        amp_models: ampModels.catalog(),
        // 旋转器品牌/型号描述表：协议、地址字段与可控制项。
        rotator_models: rotatorModels.catalog(),
        // 切换器/矩阵品牌/型号描述表：协议、回读能力与可控制项。
        switch_models: switchModels.catalog(),
        // 12 类设备的 config_json 预置字段表（B1）：界面按它产出控件与提交体，不再手写类型分支。
        field_tables: FIELD_TABLES,
        /* 接入方式的取值域与本机串口能力：表单按它渲染选择器，
         * 串口探测是异步的，这里只读缓存（没探测过会顺手起一次）。 */
        access: {
            radio_methods: access.RADIO_METHODS.slice(),
            control_methods: access.CONTROL_METHODS.slice(),
            // 类型 → 可选接入方式（矩阵 §3）：选择器只能渲染这份，服务端 normalizeAccess 同源校验。
            method_options: methodOptionsByType(),
            // 仍产出「自动/手动」选择器的类型（矩阵 §3 §8）：radio / serial / bpf 已移除。
            access_mode_types: access.ACCESS_MODE_TYPES.slice(),
            // 有原厂型号表的类型：vendor 取值只对它们有效，前端与测试对账用。
            vendor_catalog_types: access.VENDOR_CATALOG_TYPES.slice(),
            protocols: access.PROTOCOLS.slice(),
            protocol_defaults: customSchema.CONNECTION_DEFAULTS,
            field_types: customSchema.FIELD_TYPES.slice(),
            command_modes: customSchema.COMMAND_MODES.slice(),
            presence_modes: customSchema.PRESENCE_MODES.slice(),
            // 连接项取值域（B2）：键 → {maxlength|min|max|options|boolean|secret}，界面照它出控件。
            connection_fields: CONNECTION_FIELD_CONTRACT,
            // 字段/命令编辑器取值域（B2）：id 长度与模式、类型下拉同样只有这一个出处。
            field_contract: CUSTOM_FIELD_CONTRACT,
            // 官方设备 JSON 协议预设：选完就得到一套字段/命令表，跑同一套内核。
            presets: customPresets.list(),
            // 原厂型号的 Hamlib 对照（只做内部元数据与测试断言，界面不渲染徽标）。
            vendor: customVendor.catalog(),
            /* 电台报文来源：四种来源的实时谱系，界面据此提示「等待 <来源> 报文」。 */
            logger_sources: {
                methods: access.RADIO_METHODS.slice(),
                live: ownership.loggerSources(radioStates)
            },
            serial: localSerial.status()
        },
        // 频率联动的开关与最近一次判定，界面据此渲染电台卡片。
        band_link: bandLink.view(global),
        tx: tx.snapshot(global, sources, at, devices)
    };
}

function publicSource(source) {
    return {
        source_id: source.source_id,
        name: source.name || source.source_id,
        priority: source.priority,
        timeout_ms: source.timeout_ms,
        device_id: source.device_id || null,
        has_token: !!source.token,
        created_ts: source.created_ts || null,
        updated_ts: source.updated_ts || null
    };
}

function normalizeSource(input, existing, now, devices) {
    const body = input && typeof input === 'object' ? input : {};
    const id = String(body.source_id === undefined && existing ? existing.source_id : body.source_id || '')
        .trim();
    if (!id) return {ok: false, status: 400, error: 'source-id-required'};
    if (!SOURCE_ID_PATTERN.test(id)) return {ok: false, status: 400, error: 'invalid-source-id'};

    const name = String(body.name === undefined && existing
        ? existing.name : body.name || id).trim().slice(0, tx.MAX_NAME) || id;

    const priorityRaw = body.priority === undefined && existing ? existing.priority : body.priority;
    const priority = priorityRaw === undefined || priorityRaw === null || priorityRaw === ''
        ? 100 : Number(priorityRaw);
    if (!Number.isFinite(priority) || !Number.isInteger(priority) || priority < 0 || priority > 10000) {
        return {ok: false, status: 400, error: 'invalid-priority'};
    }

    const timeoutRaw = body.timeout_ms === undefined && existing ? existing.timeout_ms : body.timeout_ms;
    const timeoutMs = timeoutRaw === undefined || timeoutRaw === null || timeoutRaw === ''
        ? tx.DEFAULT_TIMEOUT_MS : Number(timeoutRaw);
    if (!Number.isFinite(timeoutMs) || !Number.isInteger(timeoutMs) ||
        timeoutMs < 100 || timeoutMs > 60000) {
        return {ok: false, status: 400, error: 'invalid-timeout'};
    }

    let token = existing ? existing.token || '' : '';
    if (Object.prototype.hasOwnProperty.call(body, 'token')) {
        token = String(body.token === undefined || body.token === null ? '' : body.token)
            .slice(0, tx.MAX_TOKEN);
    }

    // 发射状态源绑定到具体设备实例；沿设备所在 RF 链路反查互锁范围。
    // 没显式指定时，source_id 命中台账里的设备 id 就自动绑到该设备，零配置获得路径级互锁。
    const deviceIdRaw = body.device_id === undefined && existing ? existing.device_id : body.device_id;
    const knownDevices = Array.isArray(devices) ? devices : [];
    const deviceId = String(deviceIdRaw === undefined || deviceIdRaw === null ? '' : deviceIdRaw).trim() ||
        (knownDevices.some(device => device && device.id === id) ? id : '');
    if (deviceId && !knownDevices.some(device => device && device.id === deviceId)) {
        return {ok: false, status: 400, error: 'unknown-device', detail: deviceId};
    }

    const iso = nowDate(now).toISOString();
    return {
        ok: true,
        created: !existing,
        source: {
            source_id: id,
            name,
            priority,
            timeout_ms: timeoutMs,
            device_id: deviceId,
            token,
            created_ts: existing ? existing.created_ts || iso : iso,
            updated_ts: iso
        }
    };
}

function validateReport(device, body) {
    if (body.online !== undefined && typeof body.online !== 'boolean') {
        return {ok: false, error: 'invalid-online'};
    }
    if (body.seq !== undefined && body.seq !== null && !Number.isFinite(Number(body.seq))) {
        return {ok: false, error: 'invalid-seq'};
    }
    if (body.tower !== undefined) {
        if (!body.tower || typeof body.tower !== 'object' || Array.isArray(body.tower)) {
            return {ok: false, error: 'invalid-tower-payload'};
        }
        for (const key of ['limit_top', 'limit_bottom', 'moving']) {
            if (body.tower[key] !== undefined && typeof body.tower[key] !== 'boolean') {
                return {ok: false, error: 'invalid-tower-' + key.replace('_', '-')};
            }
        }
    }
    for (const key of ['azimuth', 'target_azimuth']) {
        const value = body[key];
        if (value === undefined || value === null) continue;
        const n = Number(value);
        if (!Number.isFinite(n) || n < 0 || n > 360) return {ok: false, error: 'invalid-' + key};
    }
    if (body.port !== undefined && body.port !== null && typeof body.port !== 'string') {
        return {ok: false, error: 'invalid-port'};
    }
    if (device && device.type === 'tower' && body.tower === undefined && body.moving === undefined) {
        return {ok: true};
    }
    return {ok: true};
}

function fail(status, error, detail) {
    return {
        status,
        payload: {ok: false, error, detail: detail || ''},
        sql: [],
        broadcast: null
    };
}

/** 删除或改配置时释放塔输出：尽力而为，不阻塞配置写入。 */
function releaseQuietly(global, device, at) {
    if (!device || device.type !== 'tower') return;
    towerHold.forget(global, device.id);
    towerHold.releaseDevice(global, device, at).catch(() => {});
}

/**
 * 设备配置快照缓存：频率联动每拍都要一份「设备 + TX 源 + RF 连线 + 控制连线」，
 * 而现场 89 个 sqlite 节点共用同一条连接（flow 的 mydb 都指向 dxc0000000000027），
 * 语句在连接上排队执行。一次 spots 批量写就能把这条读挡在后面（本机实测：
 * 空闲 0.2ms，排在 1200 行批量写后面 7ms，写得越多等得越久），而设备配置只在
 * /api/devices 的写路径上变化，没有任何理由每拍都去读一次全表。
 *
 * 失效靠 handle() 的写 SQL 判定；代数校验解决「写还没落地、下次读先跑」的竞态：
 * 读之前记下代数，回来时代数变了就不入缓存（这一拍照常用刚读到的数据）。
 * TTL 只是外部直接改库（手工 SQL / 恢复备份）时的兜底，正常路径永远不靠它。
 */
const SNAPSHOT_TTL_MS = 5 * 60 * 1000;
const SNAPSHOT_TABLES = /(?:^|[\s(,;])(?:devices|rf_links|control_links|device_layout|tx_sources)\b/i;
let snapshotRows = null;
let snapshotAt = 0;
let snapshotGeneration = 0;

function invalidateSnapshot() {
    snapshotRows = null;
    snapshotAt = 0;
    snapshotGeneration += 1;
}

/** 读缓存：命中给 rows，未命中给 null 与当前代数（读回来按这一代存）。 */
function snapshotCache(now) {
    const at = now === undefined || now === null ? Date.now() : nowDate(now).getTime();
    if (snapshotRows && at - snapshotAt <= SNAPSHOT_TTL_MS) {
        return {rows: snapshotRows, generation: snapshotGeneration, cached: true};
    }
    return {rows: null, generation: snapshotGeneration, cached: false};
}

/** 存缓存：代数对不上说明读的这段时间里配置被改过，这批行不能留下。 */
function rememberSnapshotRows(rows, generation, now) {
    if (!Array.isArray(rows) || !rows.length) return null;
    if (generation !== undefined && generation !== null && Number(generation) !== snapshotGeneration) {
        return null;
    }
    snapshotRows = rows;
    snapshotAt = now === undefined || now === null ? Date.now() : nowDate(now).getTime();
    return snapshotRows;
}

/**
 * POST /api/devices 的统一分发：配置增删改、TX 源配置、设备遥测上报。
 * 返回 sql 由 flow 的 sqlite 节点执行；响应体与广播消息分开返回。
 */
function handle(global, rows, body, now) {
    const result = handleRequest(global, rows, body, now);
    /* 配置写一律经过这里：返回的 SQL 一旦碰到设备/连线表，就说明下一拍联动看到的
     * 拓扑可能已经变了，把缓存作废。写库是 sqlite 节点异步落地的，作废之后立刻
     * 进来的一轮读可能仍读到写之前的行 —— 代数校验拦住它（见 rememberSnapshotRows）。 */
    if (result && Array.isArray(result.sql) &&
        result.sql.some(statement => SNAPSHOT_TABLES.test(statement))) {
        invalidateSnapshot();
    }
    return result;
}

function handleRequest(global, rows, body, now) {
    const at = nowDate(now);
    const {devices, sources, links, controlLinks} = splitRows(rows);
    const input = body && typeof body === 'object' ? body : {};
    const action = String(input.action || '').trim().toLowerCase();

    if (action === 'save') {
        const result = model.normalizeDevice(input.device,
            {devices, now: at, serialAvailable: localSerial.status().serial_available});
        if (!result.ok) return fail(result.status, result.error, result.detail);
        if (result.device.type === 'switch' || result.device.type === 'matrix') {
            result.device.port_plan = switchModels.portPlanFor(result.device);
        }
        // 手填路数与型号不符：以型号为准，但要在日志和界面说明，不能静默改写配置。
        if (result.device.port_plan && result.device.port_plan.mismatch) {
            const plan = result.device.port_plan;
            console.warn('[devices] 端口数按型号重算: ' + result.device.id +
                ' model=' + plan.model + ' in=' + plan.in + ' out=' + plan.out +
                ' stored_in=' + plan.manual_in + ' stored_out=' + plan.manual_out);
        }
        const sql = [result.created
            ? storage.devices.insertDevice(result.device)
            : storage.devices.updateDevice(result.device)];
        // 端口构成变化后，指向已不存在端口的连线不再有意义；先报给使用者确认再删。
        const ports = new Set(rf.portsFor(result.device).map(port => port.key));
        const staleLinks = links.filter(link =>
            (link.a_device === result.device.id && !ports.has(link.a_port)) ||
            (link.b_device === result.device.id && !ports.has(link.b_port)));
        const confirmPorts = input.confirm_ports === true ||
            !!(input.device && input.device.confirm_ports === true);
        if (staleLinks.length && !confirmPorts) {
            const nameOf = id => {
                const found = devices.find(item => item.id === id);
                return found ? found.name : id;
            };
            return {
                status: 409,
                payload: {
                    ok: false,
                    error: 'ports-in-use',
                    device_id: result.device.id,
                    stale_links: staleLinks.map(link => ({
                        link_id: link.link_id,
                        device_id: result.device.id,
                        device_name: result.device.name,
                        port: link.a_device === result.device.id ? link.a_port : link.b_port,
                        peer_device_id: link.a_device === result.device.id ? link.b_device : link.a_device,
                        peer_name: nameOf(link.a_device === result.device.id ? link.b_device : link.a_device),
                        peer_port: link.a_device === result.device.id ? link.b_port : link.a_port
                    }))
                },
                sql: [],
                broadcast: null
            };
        }
        for (const link of staleLinks) sql.push(storage.devices.deleteRfLink(link.link_id));
        const controlPorts = new Set(rf.controlPorts(result.device).map(port => port.key));
        const staleControlLinks = controlLinks.filter(link =>
            (link.a_device === result.device.id && !controlPorts.has(link.a_port)) ||
            (link.b_device === result.device.id && !controlPorts.has(link.b_port)));
        for (const link of staleControlLinks) sql.push(storage.devices.deleteControlLink(link.link_id));
        const previous = devices.find(device => device.id === result.device.id);
        if (previous && previous.type !== result.device.type) runtime.clear(global, result.device.id);
        // 接入方式或协议定义变了就重建链路：旧连接留着只会往错误的地址发帧。
        if (previous && (previous.access_method !== result.device.access_method ||
            JSON.stringify(previous.access_json || {}) !== JSON.stringify(result.device.access_json || {}))) {
            customKernel.release(previous);
        }
        if (result.device.access_method === 'none') customKernel.release(result.device);
        if (previous && (previous.type !== result.device.type
            || JSON.stringify(previous.config || {}) !== JSON.stringify(result.device.config || {}))) {
            releaseQuietly(global, previous, at);
        }
        return {
            status: result.created ? 201 : 200,
            payload: {
                ok: true,
                created: result.created,
                device: model.publicDevice(result.device),
                removed_links: staleLinks.length,
                removed_control_links: staleControlLinks.length
            },
            sql,
            broadcast: {type: 'devices', action: 'save', id: result.device.id}
        };
    }

    if (action === 'delete') {
        const id = String(input.id || '').trim();
        if (!id) return fail(400, 'id-required');
        const guard = model.deleteBlockReason(devices, id);
        if (!guard.ok) return fail(guard.status, guard.error, guard.detail);
        customKernel.release(devices.find(item => item.id === id));
        releaseQuietly(global, devices.find(item => item.id === id), at);
        runtime.clear(global, id);
        return {
            status: 200,
            payload: {ok: true, deleted: id},
            sql: [
                storage.devices.deleteDevice(id),
                storage.devices.deleteLayout(id),
                storage.devices.deleteRfLinksForDevice(id),
                storage.devices.deleteControlLinksForDevice(id)
            ],
            broadcast: {type: 'devices', action: 'delete', id}
        };
    }

    if (action === 'layout') {
        const result = layout.normalizeLayouts(input.layouts, devices);
        if (!result.ok) return fail(result.status, result.error);
        const iso = at.toISOString();
        return {
            status: 200,
            payload: {ok: true, saved: result.layouts},
            sql: result.layouts.map(item => storage.devices.upsertLayout(item.id, item.x, item.y, iso)),
            broadcast: {type: 'devices', action: 'layout'}
        };
    }

    if (action === 'rf-link') {
        const result = rf.normalizeLink(input.link || input, {devices, links});
        if (!result.ok) return fail(result.status, result.error, result.detail);
        if (result.existing) {
            return {
                status: 200,
                payload: {ok: true, duplicate: true, link: rf.publicLink(result.link)},
                sql: [],
                broadcast: {type: 'devices', action: 'rf-link', link_id: result.link.link_id}
            };
        }
        const link = Object.assign({created_ts: at.toISOString()}, result.link);
        return {
            status: 201,
            payload: {ok: true, duplicate: false, link: rf.publicLink(link)},
            sql: [storage.devices.insertRfLink(link)],
            broadcast: {type: 'devices', action: 'rf-link', link_id: link.link_id}
        };
    }

    if (action === 'rf-unlink') {
        const id = String(input.link_id || '').trim();
        let linkId = id && links.some(link => link.link_id === id) ? id : '';
        if (!linkId) {
            const located = rf.normalizeLink(input.link || input, {devices, links});
            if (located.ok && links.some(link => link.link_id === located.link.link_id)) {
                linkId = located.link.link_id;
            }
        }
        if (!linkId) return fail(404, 'unknown-link');
        return {
            status: 200,
            payload: {ok: true, deleted: linkId},
            sql: [storage.devices.deleteRfLink(linkId)],
            broadcast: {type: 'devices', action: 'rf-unlink', link_id: linkId}
        };
    }

    if (action === 'ctl-link') {
        const result = control.normalizeLink(input.link || input, {devices, links: controlLinks});
        if (!result.ok) return fail(result.status, result.error, result.detail);
        if (result.existing) {
            return {
                status: 200,
                payload: {ok: true, duplicate: true, link: control.publicLink(result.link)},
                sql: [],
                broadcast: {type: 'devices', action: 'ctl-link', link_id: result.link.link_id}
            };
        }
        const link = Object.assign({created_ts: at.toISOString()}, result.link);
        return {
            status: 201,
            payload: {ok: true, duplicate: false, link: control.publicLink(link)},
            sql: [storage.devices.insertControlLink(link)],
            broadcast: {type: 'devices', action: 'ctl-link', link_id: link.link_id}
        };
    }

    if (action === 'ctl-unlink') {
        const id = String(input.link_id || '').trim();
        const linkId = id && controlLinks.some(link => link.link_id === id) ? id : '';
        if (!linkId) return fail(404, 'unknown-link');
        return {
            status: 200,
            payload: {ok: true, deleted: linkId},
            sql: [storage.devices.deleteControlLink(linkId)],
            broadcast: {type: 'devices', action: 'ctl-unlink', link_id: linkId}
        };
    }

    if (action === 'preview') {
        const result = batch.preview({
            devices,
            links,
            controlLinks,
            drafts: input.devices,
            rfLinks: input.rf_links,
            ctlLinks: input.control_links
        });
        if (!result.ok) return fail(result.status || 400, result.error, result.detail);
        return {
            status: 200,
            payload: Object.assign({ok: true}, result),
            sql: []
        };
    }

    if (action === 'save-batch') {
        const result = batch.save({
            devices,
            links,
            controlLinks,
            input,
            now: at
        });
        if (!result.ok) return fail(result.status || 400, result.error, result.detail);
        return {
            status: 201,
            payload: Object.assign({ok: true}, result.payload),
            sql: result.sql,
            broadcast: {type: 'devices', action: 'save-batch'}
        };
    }

    if (action === 'tx-source') {
        const existing = sources.find(source => source.source_id === String(
            (input.source && input.source.source_id) || input.source_id || ''
        ).trim()) || null;
        const result = normalizeSource(input.source || input, existing, at, devices);
        if (!result.ok) return fail(result.status, result.error);
        const sql = [result.created
            ? storage.devices.insertTxSource(result.source)
            : storage.devices.updateTxSource(result.source)];
        return {
            status: result.created ? 201 : 200,
            payload: {ok: true, created: result.created, source: publicSource(result.source)},
            sql,
            broadcast: {type: 'devices', action: 'tx-source', source_id: result.source.source_id}
        };
    }

    if (action === 'tx-source-delete') {
        const id = String(input.id || input.source_id || '').trim();
        if (!id) return fail(400, 'source-id-required');
        if (!sources.some(source => source.source_id === id)) return fail(404, 'unknown-source');
        tx.forget(global, id);
        return {
            status: 200,
            payload: {ok: true, deleted: id},
            sql: [storage.devices.deleteTxSource(id)],
            broadcast: {type: 'devices', action: 'tx-source-delete', source_id: id}
        };
    }

    if (action === 'report') {
        const id = String(input.device_id || '').trim();
        if (!id) return fail(400, 'device-id-required');
        const device = devices.find(item => item.id === id);
        if (!device) return fail(404, 'unknown-device');
        // 手动设备不接受任何回传数据：它本身就是人读表、人操作的那一类。
        // 「不接入」（access_method=none）同理：没有链路，谁上报都不该落到这台设备上。
        if (access.isManual(device)) {
            return fail(409, 'device-manual');
        }
        const check = validateReport(device, input);
        if (!check.ok) return fail(400, check.error);
        const previous = runtime.stateOf(global, id);
        const seq = input.seq === undefined || input.seq === null ? null : Number(input.seq);
        if (seq !== null && previous && Number.isFinite(previous.seq) && seq <= previous.seq) {
            return {
                status: 200,
                payload: {ok: true, ignored: 'stale-seq', device_id: id, last_seq: previous.seq},
                sql: [],
                broadcast: null
            };
        }
        const entry = runtime.record(global, id, input, at);
        if (device.type === 'rotator') noteRotatorArrival(global, id, at);
        return {
            status: 200,
            payload: {
                ok: true,
                device_id: id,
                status: deviceStatus(entry, at.getTime()).state,
                last_report: entry.last_report
            },
            sql: [],
            broadcast: null
        };
    }

    if (action === 'rotator-presets') {
        /* 快捷转向：操作员自定义名称/角度，按“席位 + 旋转器”存服务端。
         * 空槽原样保留为空，没有内置方位默认值。 */
        const result = rotatorPresets.save(global, {
            seat: input.seat,
            rotator_id: input.rotator_id,
            presets: input.presets
        }, at);
        if (!result.ok) return fail(result.status, result.error);
        return {
            status: 200,
            payload: {
                ok: true,
                seat: result.seat,
                rotator_id: result.rotator_id,
                presets: result.presets,
                updated_ts: result.updated_ts
            },
            sql: [],
            broadcast: {
                type: 'devices', action: 'rotator-presets',
                seat: result.seat, rotator_id: result.rotator_id
            }
        };
    }

    if (action === 'band-link') {
        /* 频率联动开关：按席位存到 global，浏览器换机器、页面关掉都不影响。
         * 开关本身不产生 RF 动作，真正的切换由周期 tick 判出来再走 route。 */
        const seat = bandLink.normalizeSeat(input.seat);
        if (!seat) return fail(400, 'seat-required');
        const result = bandLink.setEnabled(global, {
            seat,
            enabled: input.enabled === true || input.enabled === 'true' || input.enabled === 1,
            operator: input.operator,
            now: at
        });
        if (!result.ok) return fail(result.status, result.error);
        return {
            status: 200,
            payload: {ok: true, seat: result.seat, enabled: result.enabled},
            sql: [],
            broadcast: {
                type: 'devices', action: 'band-link',
                seat: result.seat, updated_ts: result.entry.updated_ts
            }
        };
    }

    return fail(400, 'unknown-action', action);
}

/** TX 上报入口：校验、记录、未知源自动登记（低优先级，后续可改）。 */
function ingestTx(global, sources, body, headers, now) {
    const result = tx.ingest(global, sources, body, headers, now);
    const sql = result.newSource ? [storage.devices.insertTxSourceIfMissing(result.newSource)] : [];
    return {status: result.status, payload: result.payload, sql, broadcast: null};
}

/** 旋转器到位/离位的统一判定：到位打时间戳，界面与指令闸门共用。 */
function angleDelta(a, b) {
    const delta = Math.abs(Number(a) - Number(b));
    return Math.min(delta, 360 - delta);
}

function noteRotatorArrival(global, deviceId, at) {
    const entry = runtime.stateOf(global, deviceId);
    if (!entry) return null;
    const target = Number.isFinite(entry.target_azimuth) ? entry.target_azimuth : null;
    const physical = Number.isFinite(entry.azimuth) ? entry.azimuth : null;
    if (target === null || physical === null) return entry;
    if (angleDelta(physical, target) > 1) {
        if (entry.arrived_ms !== null && entry.arrived_ms !== undefined) {
            return runtime.updateEntry(global, deviceId, {arrived_ms: null, arrived_target: null}, at);
        }
        return entry;
    }
    if (entry.arrived_target === target && Number.isFinite(Number(entry.arrived_ms))) return entry;
    return runtime.updateEntry(global, deviceId, {
        moving: false,
        arrived_ms: at.getTime(),
        arrived_target: target
    }, at);
}

/** 轮询 rotctld 位置，成功即视为一次真实上报。 */
async function pollRotators(global, rows, now) {
    const at = nowDate(now);
    const {devices, controlLinks} = splitRows(rows);
    const errors = [];
    let polled = 0;
    for (const device of devices) {
        if (device.type !== 'rotator') continue;
        // 手动（= 接入方式「不接入」）设备不建链路；顺手关掉切手动之前遗留的常驻连接。
        if (access.isManual(device)) {
            rotatorLink.release(device.id);
            continue;
        }
        // 直连或经串口服务器继承地址，取不到才算未配置。
        if (!rotatorLink.addressFor(device, {devices, links: controlLinks})) continue;
        const result = await rotatorLink.read(device, {devices, links: controlLinks});
        if (result.ok) {
            polled += 1;
            const previous = runtime.stateOf(global, device.id);
            const target = previous && Number.isFinite(previous.target_azimuth) ? previous.target_azimuth : null;
            const patch = {
                azimuth: result.azimuth,
                last_report: at.toISOString(),
                last_report_ms: at.getTime(),
                reported_ms: at.getTime(),
                last_attempt_ms: at.getTime(),
                comm_error: null,
                comm_error_ms: null
            };
            if (target !== null) patch.moving = angleDelta(result.azimuth, target) > 1;
            runtime.updateEntry(global, device.id, patch, at);
            noteRotatorArrival(global, device.id, at);
        } else {
            errors.push({device_id: device.id, error: result.error});
            // 轮询失败要留痕，界面才能显示「通信中断 + 原因」，而不是继续 unknown。
            runtime.updateEntry(global, device.id, {
                last_attempt_ms: at.getTime(),
                comm_error: result.error || 'transport-error',
                comm_error_ms: at.getTime()
            }, at);
        }
    }
    return {ok: true, polled, errors};
}

/** 维持功放链路：MQTT 订阅 + 串口/ASCII 型号的轮询；控制连线决定串口服务器地址。 */
function pollAmps(global, rows, now) {
    const at = nowDate(now);
    const {devices, controlLinks} = splitRows(rows);
    return ampLink.pollAmps(global, devices, at, {devices, links: controlLinks});
}

/** 维持切换器/矩阵链路：有回读的型号轮询状态，只写型号只维护连接。 */
function pollSwitches(global, rows, now) {
    const at = nowDate(now);
    const {devices, controlLinks} = splitRows(rows);
    /* 串口枚举跟着这一拍刷新：TTL 内直接复用缓存，装了 serialport 也不会
     * 每拍都去开句柄，界面上的端口列表又不会长期陈旧。 */
    localSerial.refresh().catch(() => {});
    return switchLink.poll(global, devices, at, {devices, links: controlLinks});
}

/**
 * 自定义设备的轮询读回（§7.4）：只处理 custom + 有协议的设备，
 * legacy fallback 仍由 amp-link / switch-link / relay 维持。
 */
function pollCustoms(global, rows, now) {
    const at = nowDate(now);
    const {devices} = splitRows(rows);
    return customPoll.pollCustoms(global, devices, at);
}

/** 统一指令入口：鉴权、租约、幂等、审计与 transport 下发。 */
function handleCommand(global, rows, deviceId, body, headers, now) {
    const {devices, sources, links, controlLinks} = splitRows(rows);
    const input = body && typeof body === 'object' ? body : {};
    // 联调入口（§7.6）：保存前只读探测，不建链路、不写审计、不需要席位。
    if (String(input.command || '').trim().toLowerCase() === 'probe-access') {
        return probeAccess(devices, deviceId, input, now);
    }
    return commands.execute({global, devices, sources, links, controlLinks, deviceId, body, headers, now});
}

/**
 * 保存前的「测试连接」（§7.6）。
 * 用草稿配置覆盖已存配置，只做一次只读探测；结果不写审计。
 */
async function probeAccess(devices, deviceId, body, now) {
    const started = nowDate(now).getTime();
    const existing = (devices || []).find(device => device.id === deviceId) || null;
    if (!existing) return {status: 404, payload: {ok: false, error: 'unknown-device'}, sql: [], broadcast: null};
    const draft = body.access && typeof body.access === 'object' ? body.access : null;
    const connection = Object.assign({},
        existing.access_json && existing.access_json.connection || {},
        draft && draft.connection || {},
        body.connection && typeof body.connection === 'object' ? body.connection : {});
    const target = Object.assign({}, existing, {
        access_json: draft ? draft : existing.access_json
    });
    const result = await customKernel.probe({
        device: target,
        protocol: body.protocol || (draft && draft.protocol) || '',
        connection
    });
    return {
        status: 200,
        payload: Object.assign({ok: result.ok, latency_ms: Date.now() - started}, result),
        sql: [],
        broadcast: null
    };
}

/** 塔按住心跳看门狗：1500ms 未续期即断开输出。 */
async function towerWatchdog(global, rows, now) {
    const at = nowDate(now);
    const {devices} = splitRows(rows);
    const result = await towerHold.watchdog(global, devices, at);
    for (const item of result.released) {
        runtime.updateEntry(global, item.device_id, {
            tower_direction: null,
            moving: false,
            last_report: at.toISOString(),
            last_report_ms: at.getTime()
        }, at);
    }
    return result;
}

/** 启动 / 重载：默认释放所有塔输出。 */
function towerReleaseAll(global, rows, now) {
    const {devices} = splitRows(rows);
    return towerHold.releaseAll(global, devices, nowDate(now));
}

/* 频率联动判定的串行闸门：N1MM 事件触发与 1 秒安全网可能同时进来，两轮若读到
 * 同一份旧状态，会对同一波段各下发一次 route（切换器慢的时候现场能看到
 * ant-15 连着被下发两次）。排队执行后，后一轮在前一轮写完 seen_band 之后才读
 * 状态，同一波段自然只剩一次下发；排队期间只保留一轮，因为运行时读的是最新
 * 电台状态，丢掉的那轮不会漏掉新波段。 */
let bandLinkChain = Promise.resolve();
let bandLinkQueued = false;

async function bandLinkTick(global, rows, now) {
    if (bandLinkQueued) {
        return {ok: true, actions: [], sql: [], broadcast: null, skipped: 'queued'};
    }
    bandLinkQueued = true;
    const run = bandLinkChain.then(() => {
        bandLinkQueued = false;
        return runBandLinkTick(global, rows, now);
    });
    bandLinkChain = run.then(() => {}, () => {});
    return run;
}

/**
 * 频率联动轮询：席位换到新频段就把天线跟过去。
 *
 * 只在有人开了开关时才做投影与判定；没有开启的席位连状态都不读第二次。
 * 切换仍走 commands.execute 的 route，占用互锁、TX 互锁、逐跳下发、
 * 审计流水全部复用，界面手动点天线与联动切天线在服务器上是同一条路。
 */
async function runBandLinkTick(global, rows, now) {
    const at = nowDate(now);
    const state = bandLink.readState(global);
    const result = {ok: true, actions: [], sql: [], broadcast: null, skipped: null};
    if (!bandLink.anyEnabled(state)) {
        result.skipped = 'disabled';
        return result;
    }
    const {devices, sources, links, controlLinks} = splitRows(rows);
    const switchViews = switchSelectionViews(runtime.read(global));
    const radioStates = (global && typeof global.get === 'function' ? global.get('radioStates') : null) || {};
    const view = ownership.project({
        devices,
        links,
        selections: switchViews.selections,
        intentSelections: switchViews.intentSelections,
        radioStates,
        now: at,
        heartbeatTimeoutMs: deviceConfig().seat_heartbeat_timeout_ms
    });
    /* 开关按稳定席位键存（S1）；旧实时键也在这里反查回同一个席位号，
     * 于是同一席无论从哪个浏览器打开都读到同一份偏好。 */
    const seats = [];
    for (const key of Object.keys(state.seats)) {
        const entry = state.seats[key];
        if (!entry || entry.enabled !== true) continue;
        const resolved = ownership.resolveSeat(key, view.seat_plan || {});
        const seatView = (view.by_seat || {})[resolved.key] || null;
        if (!seatView || seatView.locked) continue;
        const antSwitch = seatView.ant_switch;
        // 拓扑给不出结论（没配电台节点或整张图没 RF 连线）：联动不动手，
        // 否则只会撞在 route 的 rf-graph-missing 上，白白留一条失败的审计。
        if (!antSwitch) continue;
        seats.push({
            seat: key,
            band: seatView.band,
            online: seatView.online,
            operator: seatView.operator || entry.operator || '',
            reachable: antSwitch.reachable
        });
    }
    if (!seats.length) return result;

    /* tick 会就地写 last/seen_band：先记下每个席位这一轮之前的结论标记，
     * 之后用它判断「状态到底变没变」。 */
    const beforeMarks = bandLinkSeatMarks(state);
    const ticked = await bandLink.tick({
        now: at,
        state,
        seats,
        antennas: view.antennas.map(antenna => ({
            id: antenna.id,
            name: antenna.name,
            bands: antenna.bands,
            preferred: antenna.preferred === true,
            routed_by: antenna.routed_by
        })),
        route: async item => commands.execute({
            global,
            devices,
            sources,
            links,
            controlLinks,
            deviceId: item.antenna_id,
            body: {command: 'route', device_id: item.antenna_id},
            // 联动是系统在动手，不是操作员点按钮：手动设备据此拒绝“人工已确认”。
            auto: true,
            headers: {
                'x-dx-seat': item.seat,
                'x-dx-operator': item.operator || 'band-link',
                'x-dx-source': 'band-link'
            },
            now: at
        })
    });
    bandLink.writeState(global, ticked.state);
    result.actions = ticked.actions;
    result.sql = ticked.sql;
    /* 联动下发是后台动作：OP 端没有 HTTP 响应可等，只能靠这一条广播去补刷快照、
     * 认出「未回读 → 已确认」的跳变。带上目标天线，页面对上号才给绿字，
     * 避免把上一次仍然接通的旧天线当成这次切换的结果。 */
    const dispatched = ticked.actions.find(item => item.executed === true && !item.error) || null;
    /* 只要本轮对某个席位做过判定（哪怕没动手），状态就变了，让其它浏览器重新拉快照。
     * 拒绝轮（no-antenna / occupied / ambiguous）过去靠 actions 非空才广播，
     * 一旦某条判定路径没有产出 action，页面就永远收不到刷新，提示也就不会出现——
     * 这里改看「席位结论有没有变」，与 actions 解耦。 */
    const changed = bandLinkSeatMarksChanged(beforeMarks, ticked.state);
    /* 拒绝轮（no-antenna / occupied / ambiguous）没有下发，页面过去只能等 3 秒快照
     * 才看得到原因；把结论本身放进广播体，页面收到即可画黄字 + toast。 */
    const concluded = ticked.actions.find(item => item.reason) || ticked.actions[0] || null;
    const concludedSeat = concluded && concluded.seat ? String(concluded.seat) : '';
    const concludedState = concludedSeat && ticked.state.seats ? ticked.state.seats[concludedSeat] : null;
    const concludedLast = concludedState && concludedState.last ? concludedState.last : null;
    const antennaDevice = dispatched
        ? devices.find(item => String(item.id) === String(dispatched.antenna_id)) : null;
    const antennaName = antennaDevice ? String(antennaDevice.name || '') : '';
    result.broadcast = (ticked.actions.length || changed)
        ? {
            type: 'devices', action: 'band-link-tick', updated_ts: at.toISOString(),
            switch_follow_up: !!dispatched,
            antenna_id: dispatched ? dispatched.antenna_id : null,
            antenna_name: antennaName,
            seat: concludedSeat || null,
            last: concludedLast ? {
                ts: concludedLast.ts || null,
                band: concludedLast.band || '',
                reason: concludedLast.reason || '',
                antenna_id: concludedLast.antenna_id || null,
                /* 结论行写「{原天线} → {目标天线}」要用的两个名字：
                 * 广播里带齐，页面收到即画，不必等下一次快照。 */
                antenna_name: concludedLast.antenna_name || '',
                from_antenna_id: concludedLast.from_antenna_id || null,
                from_antenna_name: concludedLast.from_antenna_name || ''
            } : null
        }
        : null;
    /* 拒绝轮（没下发，switch_follow_up=false）额外走一遍 lib 广播出口：
     * 同一条 `switch-verified` 用的就是这条通道，现场已验证帧能到浏览器；
     * 而 b3 的第二个出口（返回值 → websocket out）在现场这条链上没有帧。
     * 两条都发，页面按结论键去重，不会重复提示。 */
    if (result.broadcast && !result.broadcast.switch_follow_up) {
        events.emit(result.broadcast);
    }
    result.command_broadcasts = ticked.broadcasts;
    return result;
}

/**
 * 联动判定的「结论标记」：每个席位最近一次判定的时间戳 + 见过的波段 + 待重试目标。
 * tick 是就地改 state 的，广播判定必须在调用前后各取一份做对比。
 */
function bandLinkSeatMarks(state) {
    const marks = {};
    const seats = state && state.seats && typeof state.seats === 'object' ? state.seats : {};
    for (const key of Object.keys(seats)) {
        const entry = seats[key] && typeof seats[key] === 'object' ? seats[key] : {};
        const last = entry.last && typeof entry.last === 'object' ? entry.last : {};
        marks[key] = [
            String(last.ts || ''),
            String(entry.seen_band || ''),
            entry.pending ? String(entry.pending.band || '') + ':' + String(entry.pending.attempts || 0) : ''
        ].join('|');
    }
    return marks;
}

function bandLinkSeatMarksChanged(before, state) {
    const after = bandLinkSeatMarks(state);
    const keys = new Set(Object.keys(before || {}).concat(Object.keys(after)));
    for (const key of keys) {
        if ((before || {})[key] !== after[key]) return true;
    }
    return false;
}

/**
 * 旋转器指令去重的判定入口（本阶段没有写指令，供后续阶段直接复用）：
 * 新目标角度与“当前目标角度”相同即丢弃，360 与 0 视为同一角度。
 */
function duplicateTarget(global, deviceId, angle) {
    const entry = runtime.stateOf(global, deviceId);
    const current = entry && entry.target_azimuth;
    if (current === undefined || current === null) return false;
    const a = model.normalizeAngle(current);
    const b = model.normalizeAngle(angle);
    return a !== null && b !== null && a === b;
}

module.exports = {
    DEVICE_REPORT_TIMEOUT_MS,
    SOURCE_ID_PATTERN,
    splitRows,
    deviceStatus,
    deviceConfig,
    snapshot,
    publicSource,
    normalizeSource,
    handle,
    handleCommand,
    pollRotators,
    pollAmps,
    pollSwitches,
    pollCustoms,
    probeAccess,
    towerWatchdog,
    towerReleaseAll,
    bandLinkTick,
    bandLinkSeatMarks,
    bandLinkSeatMarksChanged,
    snapshotCache,
    rememberSnapshotRows,
    invalidateSnapshot,
    setBroadcastSink,
    ingestTx,
    duplicateTarget,
    bandLink,
    commands
};
