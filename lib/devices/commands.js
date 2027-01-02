'use strict';

/**
 * 指令骨架：唯一写入口。
 *
 * 负责身份校验、设备租约、按角度幂等、审计与广播；具体下发交给
 * 可插拔 transport（Phase 3 旋转器、Phase 4 切换器、Phase 5 塔）。
 * 本阶段没有 transport 时返回 accepted + dispatched:false，不产生物理输出。
 */

const storage = require('../storage');
const model = require('./model.js');
const rf = require('./rf.js');
const runtime = require('./runtime.js');
const tx = require('./tx.js');
const rotatorModels = require('./rotator-models.js');
const ownership = require('./ownership.js');
const accessRules = require('./access.js');
const customKernel = require('./custom/index.js');
const events = require('./events.js');

/** 停止/到位后的静默期：给桅杆与刹车留出稳定时间，再放行新方向。 */
const ROTATOR_SETTLE_MS = 2000;

function angleDelta(a, b) {
    const delta = Math.abs(Number(a) - Number(b));
    return Math.min(delta, 360 - delta);
}

/**
 * 换向前必须先停止：运动中的旋转器拒绝新方向，操作员要先发 stop；
 * stop 或到位后 2 秒内仍然拒绝，避免刹车/桅杆尚未稳定就反向。
 */
function rotatorBlock(entry, device, nowMs) {
    if (!entry) return null;
    const commanded = Number(entry.last_command_ms);
    const travelMs = (Number(device && device.travel_timeout_sec) || 120) * 1000;
    const withinTravel = !Number.isFinite(commanded) || nowMs - commanded <= travelMs;
    const physical = Number.isFinite(entry.azimuth) ? entry.azimuth : null;
    const target = Number.isFinite(entry.target_azimuth) ? entry.target_azimuth : null;
    const moving = entry.moving === true ||
        (target !== null && physical !== null && angleDelta(physical, target) > 1 && withinTravel);
    if (moving && withinTravel) return 'rotator-moving';
    if (Number.isFinite(Number(entry.arrived_ms)) && nowMs - Number(entry.arrived_ms) < ROTATOR_SETTLE_MS) {
        return 'rotator-settling';
    }
    if (entry.last_command === 'stop' && Number.isFinite(commanded) &&
        nowMs - commanded < ROTATOR_SETTLE_MS) {
        return 'rotator-settling';
    }
    return null;
}

const LEASE_MS = runtime.LEASE_MS;
/* 塔的按住是短动作：租约只守 2.5 秒，每帧 hold 都会续期。松手/停止后邻座
 * 立刻能接；即使释放那一条丢在路上，过期时间也远早于操作员察觉的 4 秒。 */
const TOWER_LEASE_MS = 2500;
const SEAT_PATTERN = /^[A-Za-z0-9:_-]{1,64}$/;
const MAX_ARG_TEXT = 32;
/** 每条指令只对特定设备类型有意义，其余类型直接拒绝。 */
const COMMAND_TYPES = {
    rotate: ['rotator'],
    stop: ['rotator'],
    select: ['matrix', 'switch'],
    // 天线切换：目标是天线，由服务端反推链路上要拨的切换器。
    route: ['antenna'],
    tower_hold: ['tower'],
    tower_release: ['tower'],
    tower_stop: ['tower'],
    amp_set: ['amp']
};

const ampModels = require('./amp-models.js');
const switchModels = require('./switch-models.js');

/**
 * 功放常规操作白名单（国赫 AMP1000 remote_control delta）。
 * 刻意不含 §5.9 工程参数/保护阈值/校准写入字段：校准数据不允许远程改动。
 */
const AMP_FIELD_CHECKS = {
    pa_switch: value => [0, 1].includes(Number(value)),
    tune_mode: value => [0, 1].includes(Number(value)),
    trigger_mode: value => [0, 1, 3].includes(Number(value)),
    work_freq: value => {
        const n = Number(value);
        return Number.isFinite(n) && n >= 1800000 && n <= 1300000000;
    },
    in_antenna_sel: value => [1, 2].includes(Number(value)),
    out_antenna_sel: value => [1, 2, 3, 4].includes(Number(value)),
    attenuator_sel: value => Number.isInteger(Number(value)) && Number(value) >= 0 && Number(value) <= 15,
    freq_band_select: value => Number.isInteger(Number(value)) && Number(value) >= 0 && Number(value) <= 15,
    clear_alarm: value => typeof value === 'boolean'
};
function text(value) {
    return String(value === undefined || value === null ? '' : value).trim();
}

const AMP_IGNORED_ARGS = new Set(['command']);
/** 串口/ASCII 型号只接受这些面板等效动作，具体线命令由型号描述表决定。 */
const AMP_ACTIONS = new Set([
    'power_on', 'power_off', 'operate', 'standby', 'clear_fault', 'autotune',
    'manual_tune', 'tune_step'
]);

/** 只接受白名单字段；出现任何未知字段直接拒绝，避免误下发到设备。 */
function ampDelta(input) {
    const source = input && typeof input === 'object' ? input : {};
    const delta = {};
    for (const key of Object.keys(source)) {
        if (AMP_IGNORED_ARGS.has(key)) continue;
        if (key === 'action') {
            if (!AMP_ACTIONS.has(text(source[key]))) return {ok: false, error: 'invalid-arg'};
            delta.action = text(source[key]);
            continue;
        }
        if (!Object.prototype.hasOwnProperty.call(AMP_FIELD_CHECKS, key)) return {ok: false, error: 'invalid-arg'};
        const value = source[key];
        // 先用同一个口径把值归一成「数」或「布尔」再交给白名单判定：直接 Number(null)
        // 会得到 0 并让 pa_switch 等 0/1 字段被静默写成 0（D2 回归实测同类问题）。
        const normalized = key === 'clear_alarm'
            ? value
            : (typeof value === 'number'
                ? value
                : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN));
        if (!AMP_FIELD_CHECKS[key](normalized)) return {ok: false, error: 'invalid-arg'};
        delta[key] = key === 'clear_alarm' ? value === true : Number(normalized);
    }
    if (!Object.keys(delta).length) return {ok: false, error: 'empty-command'};
    return {ok: true, delta};
}

let counter = 0;
let transports = {};

function setTransports(next) {
    transports = Object.assign({}, transports, next || {});
}

function resetForTests() {
    counter = 0;
    transports = {};
    routeConfirms.clear();
}

function headerValue(headers, name) {
    const source = headers || {};
    const want = String(name).toLowerCase();
    for (const key of Object.keys(source)) {
        if (String(key).toLowerCase() === want) {
            const value = source[key];
            return String(value === undefined || value === null ? '' : value);
        }
    }
    return '';
}

function parseSeat(headers) {
    const raw = headerValue(headers, 'x-dx-seat').trim();
    return SEAT_PATTERN.test(raw) ? raw : '';
}

function parseOperator(headers) {
    return headerValue(headers, 'x-dx-operator').trim().slice(0, 40);
}

function parseIp(headers) {
    const forwarded = headerValue(headers, 'x-forwarded-for').split(',')[0].trim();
    const value = forwarded || headerValue(headers, 'x-real-ip');
    return value.slice(0, 64);
}

function nextCommandId(nowMs) {
    counter = (counter + 1) % 100000;
    return 'cmd-' + nowMs.toString(36) + '-' + counter.toString(36);
}

function textArg(value) {
    const text = String(value === undefined || value === null ? '' : value).trim();
    return text && text.length <= MAX_ARG_TEXT ? text : '';
}

function respond(context, options) {
    const sql = [storage.devices.insertCommandAudit({
        ts: context.at.toISOString(),
        device_id: context.deviceId,
        seat: context.seat,
        operator: context.operator,
        command: context.command,
        args: JSON.stringify(context.args || {}),
        result: options.result,
        error: options.error || '',
        ip: context.ip
    })];
    const payload = Object.assign({
        ok: options.result === 'accepted' || options.result === 'duplicate',
        command_id: context.commandId || null
    }, options.payload || {});
    if (options.error) payload.error = options.error;
    return {
        status: options.status,
        payload,
        sql,
        broadcast: options.broadcast || null
    };
}

function reject(context, status, error, extra) {
    return respond(context, {
        status,
        result: error === 'tx-active' ? 'rejected_tx' : 'rejected',
        error,
        payload: Object.assign({duplicate: false}, extra || {}),
        broadcast: {
            type: 'deviceCommand',
            action: 'rejected',
            device_id: context.deviceId,
            command: context.command,
            seat: context.seat,
            error
        }
    });
}

function channelFor(device, port, outlet) {
    const channels = (device.config && device.config.channels) || {};
    const byPair = channels[port + ':' + outlet];
    if (byPair !== undefined) return byPair;
    const byOutlet = channels[outlet];
    return byOutlet === undefined ? null : byOutlet;
}

/** 切换器端口键 → 物理口位号：in→1、inN→N、antN/outN→N。 */
function portIndex(key) {
    const value = text(key).toLowerCase();
    if (value === 'in') return 1;
    const match = /^(?:in|out|ant)(\d{1,2})$/.exec(value);
    return match ? Number(match[1]) : null;
}

/* 自定义切换器的切换命令里代表「输入口 / 输出口」的参数名。
 * 官方预设用 outlet（切换器）与 in/out（矩阵），手写命令多半沿用这几个词。 */
const CUSTOM_SELECT_IN_ARGS = ['port', 'in', 'inlet', 'input'];
const CUSTOM_SELECT_OUT_ARGS = ['outlet', 'out', 'ant', 'antenna', 'channel', 'position'];

/** 自定义设备（含官方 JSON 预设）走 custom 内核，不能被当成通用继电器板。 */
function customControl(device) {
    return !!device && device.access_method === 'custom' && customKernel.isCustom(device);
}

/** 切换命令：优先 id=select，其次任何带输出口参数的命令。 */
function customSelectCommand(device) {
    const commands = customKernel.commandsOf(device);
    const named = commands.find(item => text(item.id).toLowerCase() === 'select');
    if (named) return named;
    return commands.find(item => (Array.isArray(item.bindings) ? item.bindings : [])
        .some(binding => CUSTOM_SELECT_OUT_ARGS.includes(text(binding && binding.arg).toLowerCase()))) || null;
}

/** 按命令自己声明的参数名填口位号；遇到不认识的名字直接报错，不发半截命令。 */
function customSelectArgs(command, inNumber, outNumber) {
    const args = {};
    for (const binding of (Array.isArray(command.bindings) ? command.bindings : [])) {
        const arg = text(binding && binding.arg);
        if (!arg) continue;
        const key = arg.toLowerCase();
        if (CUSTOM_SELECT_IN_ARGS.includes(key)) args[arg] = inNumber;
        else if (CUSTOM_SELECT_OUT_ARGS.includes(key)) args[arg] = outNumber;
        else return {ok: false, error: 'invalid-arg', detail: arg};
    }
    return {ok: true, args};
}

/** 型号决定是否需要继电器通道，以及下发后能否声称“已切换”。 */
function switchSemantics(device) {
    if (customControl(device)) {
        return {
            definition: null,
            transport: 'custom',
            custom: true,
            relay: false,
            readback: false,
            control: true
        };
    }
    const config = (device && device.config) || {};
    const definition = switchModels.resolve(device.type, config.brand, config.model);
    const transport = switchModels.transportOf(config, device.type);
    return {
        definition,
        transport,
        relay: transport === 'relay',
        readback: !!(definition && definition.readback),
        control: !definition || definition.control !== false
    };
}

/* 未回执的两种来源严重程度不同：`ack-timeout` 是「配了 ACK 却没等到」，说明设备或链路
 * 可能有问题；`unverified` 是「本来就没配 ACK」，属于已知常态。多跳 route 聚合时取最严重
 * 的一跳：否则 16ms 就返回的「未回执」会被标成「等超时」，现场按超时方向排障会全部查错。 */
const WARNING_SEVERITY = Object.freeze({'ack-timeout': 3, unverified: 2});
/** 命令等待 ACK 期间，可被一帧匹配的回读提前结束（回读比 ACK 更强）。
 * 现场心跳周期常见 5 秒，窗口必须比它宽，否则永远要等 ACK 超时。 */
const SWITCH_READBACK_WAIT_MS = 8000;
/* 型号链路（非 custom）的回读窗口：命令下发后主动催一拍读取，
 * 不必等全局 2 秒轮询相位，更不该等到下一次设备周期。 */
const MODEL_READBACK_WAIT_MS = 2000;
/* 回读探针的 since 容差：ACK 帧与状态帧可能同毫秒到达，
 * 严格「> since」会把后到的那一帧判成旧帧。 */
const SAME_FRAME_TOLERANCE_MS = 200;

/* 回读等待里的睡眠一律 unref：这条等待最长 8 秒，但它是「等等看」不是工作，
 * 不该把测试进程或待退出的服务吊在这里（现场表现是 npm test 跑完不退出）。 */
function sleep(ms, lazy) {
    return new Promise(resolve => {
        const timer = setTimeout(resolve, ms);
        /* 只给「后台等回读」的睡眠 unref：前台等待要能正常跑完，
         * 后台等待不该把进程（或测试）吊到窗口结束才退出。 */
        if (lazy && timer && typeof timer.unref === 'function') timer.unref();
    });
}

/**
 * 型号/继电器链路的回读等待：命令下发后反复催 `switchLink.poll` 只读这一台，
 * 口位对上就立即返回。过去这条路完全没有等待——只能靠下一轮全局轮询撞上，
 * 现场表现为「点当前口很快（commanded 已对上），真换口要等几十秒」。
 */
async function waitModelReadback(global, device, commanded, timeoutMs, trace, options) {
    const deviceId = String(device && device.id || '');
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
    const switchLink = require('./switch-link.js');
    let lastPoll = 0;
    const persist = () => {
        if (!trace || !deviceId) return;
        const entry = runtime.stateOf(global, deviceId) || {};
        const prev = entry.switch && typeof entry.switch === 'object' ? entry.switch : {};
        runtime.updateEntry(global, deviceId, {
            switch: Object.assign({}, prev, {readback_probe: Object.assign({}, trace, {at: Date.now()})})
        }, new Date());
    };
    for (;;) {
        const entry = runtime.stateOf(global, deviceId);
        const state = entry && entry.switch && typeof entry.switch === 'object' ? entry.switch : null;
        const ports = state && state.ports && typeof state.ports === 'object' ? state.ports : null;
        if (switchModels.positionsMatch(commanded, ports)) {
            if (trace) {
                trace.hit = true;
                trace.source = 'model';
                trace.last_values = ports;
                trace.last_at = state && Number.isFinite(Number(state.last_readback_ms))
                    ? Number(state.last_readback_ms) : Date.now();
                trace.last_at_iso = new Date(Number(trace.last_at)).toISOString();
            }
            persist();
            return ports;
        }
        if (Date.now() - lastPoll >= 250) {
            lastPoll = Date.now();
            if (trace) {
                trace.probes += 1;
                trace.source = 'model';
                trace.since = lastPoll;
                trace.last_ms = 0;
            }
            try {
                switchLink.poll(global, [device], new Date(), options || {});
            } catch (error) { /* 读不到只是没命中，继续等 */ }
        }
        if (Date.now() >= deadline) {
            persist();
            return null;
        }
        await sleep(150);
    }
}

/**
 * 在等待窗口内盯住回读：运行态里有匹配口位就用它；没有就直接向设备读一帧
 * （MQTT 适配器有帧缓存，since 之后的新帧会立即返回），不等 5 秒轮询相位。
 * 命中后把这一帧的字段写回运行态，快照与 OP 下一次请求立刻能看到。
 */
async function waitSwitchReadback(global, device, commanded, timeoutMs, trace, opts) {
    // 也允许直接传设备 id（测试/调用方便），范围只到运行态。
    const deviceObj = device && typeof device === 'object' ? device : null;
    const deviceId = deviceObj ? String(deviceObj.id || '') : String(device || '');
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
    /* 探针间隔按协议分：MQTT 的读只是查适配器帧缓存，短超时不会打扰设备，
     * 心跳落地后 0.4 秒内就能看见；TCP/HTTP 每次读都要真发一帧，用长一点的
     * 超时，避免 8 秒窗口里把设备问烦。 */
    const probeMs = deviceObj && customKernel.protocolOf(deviceObj) === 'mqtt' ? 400 : 1500;
    /* 起始 since 取命令发出的时刻（带同帧容差），而不是 0：从 0 开始的第一读
     * 会立刻把 broker 缓存里的**旧帧**读上来，白占一拍（读 + 150ms 睡眠）才轮到
     * 新帧，现场表现就是「命令后要 0.8–1.0 秒才确认」。直接按命令时间等新帧，
     * 设备报出新口位的那一刻读就返回，确认时刻≈帧到达时刻。 */
    const sinceFloor = Number(opts && opts.since);
    let since = Number.isFinite(sinceFloor) && sinceFloor > 0
        ? Math.max(0, sinceFloor - SAME_FRAME_TOLERANCE_MS) : 0;
    let lastRead = 0;
    const hitRuntime = () => {
        if (!deviceId) return null;
        const entry = runtime.stateOf(global, deviceId);
        const state = entry && entry.switch && typeof entry.switch === 'object' ? entry.switch : null;
        const fromState = state && state.ports && typeof state.ports === 'object' ? state.ports : null;
        const fromValues = switchModels.portsFromValues(entry && entry.custom && entry.custom.values);
        if (switchModels.positionsMatch(commanded, fromState)) return fromState;
        if (switchModels.positionsMatch(commanded, fromValues)) return fromValues;
        return null;
    };
    /* 诊断落在运行态里，快照（/api/devices）能直接看到：无 ACK 设备的 202
     * 早于回读命中，只在响应里带一份会全是空值。 */
    const persistTrace = () => {
        if (!trace || !deviceId) return;
        const entry = runtime.stateOf(global, deviceId) || {};
        const prev = entry.switch && typeof entry.switch === 'object' ? entry.switch : {};
        runtime.updateEntry(global, deviceId, {
            switch: Object.assign({}, prev, {readback_probe: Object.assign({}, trace, {
                at: Date.now(),
                last_at_iso: Number.isFinite(Number(trace.last_at)) && trace.last_at
                    ? new Date(Number(trace.last_at)).toISOString() : null
            })})
        }, new Date());
    };
    const finish = value => { persistTrace(); return value; };
    /* 前台等待是被 race 抢跑的：回读先命中、或 ACK 先回来，这一条等待就该立刻收手。
     * 不收手会留下一条 8 秒的 ref 定时器（测试进程吊着不退，现场白占一个轮询循环）。 */
    const aborted = () => !!(opts && opts.abort && opts.abort.aborted);
    for (;;) {
        if (aborted()) return finish(null);
        const hit = hitRuntime();
        if (hit) {
            if (trace) trace.hit = true;
            return finish(hit);
        }
        /* 正在等 ACK 的设备没有轮询在跑：主动读一帧，避免「有回读却看不见」。 */
        if (deviceObj && customKernel.isCustom(deviceObj) &&
            Date.now() - lastRead > (opts && opts.background ? 80 : 200)) {
            lastRead = Date.now();
            try {
                const probeAt = Date.now();
                /* ACK 回执帧与状态帧常在同一毫秒到达：按 ACK 帧把 since 推到 T 后，
                 * 同毫秒的 ports 帧会因 cached.at > since 不成立被跳过，只能等下一拍
                 * 心跳（现场偶发多等 4–5 秒）。给 200ms 容差，让同毫秒的这一帧仍能
                 * 读出；缓存命中是零成本，重复读到没有值的帧也不会误判。
                 * 轮询侧的 since 语义不动（它要防的是老帧续命）。 */
                const read = await customKernel.read({device: deviceObj, values: {},
                    since: Math.max(0, since - SAME_FRAME_TOLERANCE_MS),
                    /* 前 2 秒用短探针（120ms）：空转等 400ms 会把「帧刚到」
                     * 白等掉半拍，现场就是命令后第一帧要 1 秒才被采纳。
                     * 之后回到常规预算，别把连接读占满。 */
                    timeoutMs: Math.min(deadline - Date.now() > 2500 ? probeMs : 120,
                        Math.max(120, deadline - Date.now()))});
                if (trace) {
                    const first = read && read.errors && read.errors[0];
                    trace.probes += 1;
                    trace.last_ms = Date.now() - probeAt;
                    trace.last_at = read && Number.isFinite(Number(read.at)) ? Number(read.at) : null;
                    trace.last_at_iso = trace.last_at === null ? null : new Date(trace.last_at).toISOString();
                    trace.last_error = first ? text(first.error) : null;
                    trace.cached = !!(read && read.ok && Number.isFinite(Number(read.at)) &&
                        Date.now() - Number(read.at) > 500);
                    trace.last_values = read && read.values ? read.values : {};
                    trace.since = since;
                }
                if (read && read.ok && read.at !== null && read.at !== undefined && Number.isFinite(Number(read.at))) {
                    since = Number(read.at);
                }
                if (trace) trace.since = since;
                if (read && read.ok && read.values && Object.keys(read.values).length) {
                    const entry = runtime.stateOf(global, deviceId) || {};
                    const custom = entry.custom && typeof entry.custom === 'object' ? entry.custom : {};
                    runtime.updateEntry(global, deviceId, {
                        custom: Object.assign({}, custom, {
                            values: Object.assign({}, custom.values || {}, read.values),
                            last_report_ms: Number(read.at) || Date.now()
                        })
                    }, new Date());
                }
            } catch (error) { /* 读不到只是没命中，继续等 */ }
            const again = hitRuntime();
            if (again) {
                if (trace) trace.hit = true;
                return finish(again);
            }
        }
        if (Date.now() >= deadline) return finish(null);
        /* 后台等待是「盯着帧」，不是前台操作：帧一到就要立刻再读一次，
         * 150ms 的轮询节流只会把确认时刻往后推，这里用更短的间隔。 */
        await sleep(opts && opts.background ? 60 : 150, !!(opts && opts.background));
        if (aborted()) return finish(null);
    }
}

/**
 * 一次 route 展开成多跳 select：只有每一跳都回读确认，才算「已切到这副天线」。
 * 联动没有响应可等，所以把本次 route 的待确认跳登记在这里，markSwitchVerified
 * 每确认一跳勾一笔，全中即广播一条 switch-verified 给页面（绿字就绑在这一刻，
 * 不再等下一次快照或补刷）。60 秒还没凑齐的登记直接作废，避免旧链路串到新一轮。
 */
const ROUTE_CONFIRM_TTL_MS = 60000;
const routeConfirms = new Map();

function trackRoute(antennaId, seat, steps, antennaName) {
    const id = String(antennaId || '');
    if (!id || !Array.isArray(steps) || !steps.length) return null;
    const entry = {
        seat: seat || '',
        /* 天线名跟着登记走：确认广播要带上它，页面才不用先拉一次快照。 */
        name: text(antennaName),
        /* 记账时间用本机时钟：TTL 只跟「这条登记活了多久」有关，
         * 与命令体里带的业务时间（可能来自报文）无关。 */
        at: Date.now(),
        hops: steps.map(step => ({
            device_id: String(step.device_id || ''),
            port: String(step.port || ''),
            outlet: String(step.outlet || '')
        })),
        done: new Set()
    };
    routeConfirms.set(id, entry);
    return entry;
}

/** 设备回执过本次命令（只用于文案分档，不是回读证据）。 */
function hopAcked(global, deviceId) {
    const entry = runtime.stateOf(global, deviceId);
    const state = entry && entry.switch && typeof entry.switch === 'object' ? entry.switch : null;
    return !!state && state.acked === true;
}

function emitSwitchVerified(global, antennaId, seat, hops, antennaName) {
    const acked = hops.length > 0 && hops.every(hop => hopAcked(global, hop.device_id));
    events.emit({
        type: 'devices',
        action: 'switch-verified',
        device_id: hops.length ? hops[hops.length - 1].device_id : '',
        antenna_id: String(antennaId),
        /* 结论所需的数据直接放进广播：页面收到就能写绿字，不必等快照。 */
        antenna_name: text(antennaName),
        seat: seat || '',
        acked,
        state: 'verified',
        at: new Date().toISOString()
    });
}

/**
 * 用一次回读结果给在途 route 记账：对上的跳勾掉，全中就广播。
 * 返回已完成的天线 id 列表（测试与日志直接看它）。
 */
function confirmRouteHop(global, deviceId, ports) {
    const id = String(deviceId || '');
    if (!id) return [];
    const nowMs = Date.now();
    const finished = [];
    for (const [antennaId, entry] of Array.from(routeConfirms.entries())) {
        if (nowMs - entry.at > ROUTE_CONFIRM_TTL_MS) {
            routeConfirms.delete(antennaId);
            continue;
        }
        let touched = false;
        entry.hops.forEach((hop, index) => {
            if (hop.device_id !== id || entry.done.has(index)) return;
            if (!switchModels.positionsMatch({[hop.port]: hop.outlet}, ports)) return;
            entry.done.add(index);
            touched = true;
        });
        if (!touched || entry.done.size !== entry.hops.length) continue;
        routeConfirms.delete(antennaId);
        emitSwitchVerified(global, antennaId, entry.seat, entry.hops, entry.name);
        finished.push(antennaId);
    }
    return finished;
}

/**
 * 在跑的后台回读等待。后台等待最长 8 秒，反复探设备；测试（或诊断）需要能一次
 * 全部收手，否则用例结束后它还在探，装了真适配器就会留 socket、进程退不出去。
 */
const liveReadbacks = new Set();

/** 收掉所有还在等的后台回读（测试收尾与诊断用；现场不需要调用）。 */
function abortPendingReadbacks() {
    for (const token of liveReadbacks) token.aborted = true;
    liveReadbacks.clear();
}

/** 回读命中后把运行态推进到已确认，供后续快照/OP 直接使用。 */
function markSwitchVerified(global, deviceId, ports) {
    const entry = runtime.stateOf(global, deviceId) || {};
    const prev = entry.switch && typeof entry.switch === 'object' ? entry.switch : {};
    /* 晚到的回读不能冒充新结果：联动连续换波段时不阻塞下发，上一轮的后台等待
     * 可能在新命令之后才命中。与「当前目标口位」对不上的确认直接丢掉，
     * 否则 state='verified' 会让投影短路，界面把旧通路画成已确认。 */
    if (!switchModels.positionsMatch(prev.commanded, ports)) return;
    runtime.updateEntry(global, deviceId, {
        switch: Object.assign({}, prev, {
            state: 'verified',
            ports: Object.assign({}, prev.ports || {}, ports || {}),
            stale: false,
            error: null,
            last_readback_ms: Date.now()
        })
    }, new Date());
    /* 确认这一刻就是页面该出绿字的时刻：主动推一条，别让操作员等下一次快照。 */
    confirmRouteHop(global, deviceId, ports);
}

function worstWarning(list) {
    let worst = '';
    for (const warning of Array.isArray(list) ? list : []) {
        if (!warning) continue;
        if (!worst || (WARNING_SEVERITY[warning] || 1) > (WARNING_SEVERITY[worst] || 1)) worst = warning;
    }
    return worst;
}

function towerChannel(device, direction) {
    const config = device.config || {};
    const channel = direction === 'up' ? config.up_channel : config.down_channel;
    return Number.isInteger(channel) ? channel : null;
}

/**
 * 自定义切换器/矩阵的档位参数必须落在当前端口数内（§4C）。
 * 保存期已经拦过一道，这里按**当前** config 再拦：端口数改小之后旧命令不会越界下发。
 */
function portRangeError(device, commandSpec, args) {
    const type = String(device && device.type || '').toLowerCase();
    if (type !== 'switch' && type !== 'matrix') return '';
    const config = (device && device.config) || {};
    const limits = {in: Number(config.in_count), out: Number(config.out_count)};
    for (const binding of (commandSpec && commandSpec.bindings) || []) {
        const arg = String(binding.arg || '');
        if (!['outlet', 'port', 'channel', 'in', 'out'].includes(arg)) continue;
        const raw = args && args[arg];
        if (raw === undefined || raw === null || String(raw).trim() === '') continue;
        const value = Number(raw);
        const limit = arg === 'in' ? limits.in : limits.out;
        if (!Number.isFinite(limit) || limit < 1) continue;
        if (!Number.isInteger(value) || value < 1 || value > limit) {
            return arg + ' 1-' + limit;
        }
    }
    return '';
}

async function dispatch(kind, payload) {
    const fn = transports[kind];
    if (typeof fn !== 'function') return {ok: true, dispatched: false};
    try {
        const result = await fn(payload);
        if (result && result.ok === false) {
            return {ok: false, status: result.status || 502, error: result.error || 'transport-error'};
        }
        // 心跳续期等场景 transport 会明确回报“没有产生新的物理输出”。
        const dispatched = result && result.dispatched === false ? false : true;
        return {ok: true, dispatched, detail: result && result.detail};
    } catch (error) {
        return {ok: false, status: 502, error: 'transport-error', detail: String(error && error.message || error)};
    }
}

/**
 * 自定义切换器/矩阵的切换：把口位号交给设备自己的命令表，由 custom 内核下发。
 * 与 `command:'custom'` 同一条链路，只是参数由服务端的射频走线反推后填入。
 * 返回值额外带上内核写回的值，供运行态合并（切换器状态仍按“只写下发”记账）。
 */
async function sendCustomSelect(globalCtx, device, commandSpec, args, at) {
    const entry = runtime.stateOf(globalCtx, device.id);
    const custom = entry && entry.custom && typeof entry.custom === 'object' ? entry.custom : {};
    const sent = await customKernel.execute({
        device,
        action: commandSpec.id,
        args,
        values: custom.values || {},
        now: at
    });
    if (!sent.ok) {
        // 参数/命令声明类错误是调用方的问题，链路类错误才按 502 上报。
        const clientError = ['invalid-arg', 'invalid-command-param', 'unknown-command',
            'access-not-custom', 'invalid-access-protocol', 'access-frame-required'].includes(sent.error);
        return {
            ok: false,
            status: clientError ? 400 : 502,
            error: sent.error || 'transport-error',
            detail: sent.detail,
            values: sent.values
        };
    }
    return {
        ok: true,
        dispatched: sent.dispatched !== false,
        // ack:false = 已下发但设备没回执；调用方据此在界面上写「未回执」而不是失败。
        ack: sent.ack,
        warning: sent.warning,
        values: sent.values || {}
    };
}

/* 下发失败必须在运行态留痕：界面与现场排障都靠 custom.last_error 判断是「链路没通」
 * 还是「参数被拒」。之前 502 直接 reject，运行态停在 last_error:null，界面上只剩一个
 * 没有上下文的错误码，只能靠猜。成功路径已经在写回时置 null，这里只负责写失败。 */
function noteCustomFailure(globalCtx, deviceId, error, at) {
    const entry = runtime.stateOf(globalCtx, deviceId) || {};
    const previous = entry.custom && typeof entry.custom === 'object' ? entry.custom : {};
    runtime.updateEntry(globalCtx, deviceId, {
        custom: Object.assign({}, previous, {last_error: text(error) || 'transport-error'})
    }, at);
}

/* 联动（后台）派发失败：链路没通要留痕，但**不回滚 commanded** ——
 * 设备恢复后第一帧对号仍能推进成已确认，界面也能说出失败原因。 */
function noteDispatchFailure(globalCtx, deviceId, error, at) {
    const entry = runtime.stateOf(globalCtx, deviceId) || {};
    const previous = entry.switch && typeof entry.switch === 'object' ? entry.switch : {};
    runtime.updateEntry(globalCtx, deviceId, {
        switch: Object.assign({}, previous, {
            state: 'unverified',
            stale: true,
            error: text(error) || 'transport-error'
        })
    }, at);
}

/** 取当前所有“可用且正在发射”的源；未绑定设备的旧源仍按全局互锁处理。 */
function activeTxSources(globalCtx, sources, at, devices) {
    const snapshot = tx.snapshot(globalCtx, sources, at, devices);
    return snapshot.sources.filter(source => source.health === 'ok' && source.tx_active === true);
}

function selectionsOf(globalCtx) {
    const entries = runtime.read(globalCtx);
    const selections = {};
    for (const id of Object.keys(entries)) {
        const ports = entries[id] && entries[id].ports;
        if (ports && typeof ports === 'object') selections[id] = ports;
    }
    return selections;
}

/**
 * 互锁只锁这条 TX 链路上的天线切换动作。
 * 源绑定到设备实例时按 RF 链路反查端口；未绑定的旧源保持全局互锁。
 */
function interlockBlock(context, devices, links, active, port) {
    if (!active.length) return null;
    const selections = selectionsOf(context.global);
    for (const source of active) {
        if (!source.device_id) return {source, scope: 'global'};
        const lock = rf.txLockPorts({
            devices,
            links,
            selections,
            sourceDeviceId: source.device_id
        });
        if (!lock.devices.has(context.deviceId)) continue;
        const ports = lock.ports.get(context.deviceId);
        if (!ports || !ports.size || ports.has(port)) return {source, scope: 'path'};
    }
    return null;
}

function leaseFor(context, ttlMs) {
    const nowMs = context.at.getTime();
    /* 离线超过 1 小时的席位不再占用设备：它的租约在别人要用时直接释放，
     * 这正是“其他席位可接管其设备/天线”的落地方式。 */
    const held = runtime.leaseOf(context.global, context.deviceId, nowMs);
    if (held && held.seat !== context.seat && context.lockedSeats &&
        context.lockedSeats.has(held.seat)) {
        runtime.releaseLease(context.global, context.deviceId);
    }
    const result = runtime.acquireLease(context.global, context.deviceId, context.seat,
        nowMs, Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : LEASE_MS);
    if (!result.ok) {
        return {
            ok: false,
            response: reject(context, 409, 'device-locked', {
                owner: result.owner,
                lease_expires_ms: result.expires_ms
            })
        };
    }
    return {ok: true};
}

/**
 * 手动设备的“确认即生效”回执。
 *
 * 不下发、不等回报：把操作员的意图同时写成目标与当前状态，再按
 * accepted 广播出去，界面与邻座读到的是同一份既成事实。
 * patch 只补该命令特有的状态字段，审计字段在这里统一带上。
 */
function manualAck(context, patch, payload, broadcast) {
    runtime.updateEntry(context.global, context.deviceId, Object.assign({
        last_commander: context.seat,
        last_command: context.command,
        last_command_id: context.commandId,
        last_command_ms: context.at.getTime()
    }, patch || {}), context.at);
    return respond(context, {
        status: 202,
        result: 'accepted',
        payload: Object.assign({
            duplicate: false,
            command_id: context.commandId,
            manual: true,
            dispatched: false
        }, payload || {}),
        broadcast: Object.assign({
            type: 'deviceCommand',
            action: 'accepted',
            device_id: context.deviceId,
            command: context.command,
            seat: context.seat,
            command_id: context.commandId,
            manual: true
        }, broadcast || {})
    });
}

/**
 * 归属口径的切换器选择：回读确认的通路优先，没有确认时退回已经下发的通路。
 * 必须与快照投影那份同口径——界面显示、占用判定、指令冲突检查用的是同一张图，
 * 否则会出现“按钮显示空闲、服务端却说被谁占着”这种对不上的情况。
 */
function intentSelections(globalCtx) {
    const entries = runtime.read(globalCtx) || {};
    const out = {};
    for (const id of Object.keys(entries)) {
        const sw = entries[id] && entries[id].switch;
        if (!sw || typeof sw !== 'object') continue;
        const verified = sw.state === 'verified' && sw.ports && typeof sw.ports === 'object'
            ? sw.ports : null;
        const commanded = sw.commanded && typeof sw.commanded === 'object' ? sw.commanded : null;
        if (verified || commanded) out[id] = Object.assign({}, commanded, verified);
    }
    return out;
}

/**
 * 给离线席位找一副“空闲且对它可达”的备用天线。
 * 优先同波段的空闲天线；一副都没有时退回任意空闲可达天线（宁可不完美，
 * 也不能把原席位的链路留在目标天线上）。routed_by_all 把离线席位自己
 * 已经占着的天线也算进来，避免把 A 席改到自己正在用的另一副天线上。
 */
function spareAntenna(view, holderKey, excludeId) {
    const holder = (view && view.by_seat ? view.by_seat[holderKey] : null) || null;
    if (!holder) return null;
    const ids = Array.isArray(holder.reachable) ? holder.reachable
        : ((holder.ant_switch || {}).reachable || []);
    const pool = ids
        .filter(id => id !== excludeId)
        .map(id => (view.antennas || []).find(antenna => antenna.id === id))
        .filter(antenna => antenna && !(antenna.routed_by_all || []).length);
    const band = String(holder.band || '').toLowerCase();
    const compatible = pool.filter(antenna => !band || !antenna.bands.length
        || antenna.bands.includes(band));
    return compatible[0] || pool[0] || null;
}

/**
 * @param {object} input
 * @param {object} input.global
 * @param {Array} input.devices
 * @param {Array} input.sources
 * @param {string} input.deviceId
 * @param {object} input.body
 * @param {object} input.headers
 * @param {Date} [input.now]
 * @param {boolean} [input.auto] 系统自动发起（频段联动）；手动设备不接受这种确认。
 */
async function execute(input) {
    const opts = input || {};
    const at = opts.now instanceof Date ? opts.now : new Date(opts.now === undefined ? Date.now() : opts.now);
    const nowMs = at.getTime();
    const globalCtx = opts.global;
    const devices = Array.isArray(opts.devices) ? opts.devices : [];
    const sources = Array.isArray(opts.sources) ? opts.sources : [];
    const links = Array.isArray(opts.links) ? opts.links : [];
    // 控制连线（串口服务器 ↔ 设备）与 RF 连线分开，旋转器等靠它继承地址。
    const controlLinks = Array.isArray(opts.controlLinks) ? opts.controlLinks : [];
    const deviceId = String(opts.deviceId || '').trim();
    const body = opts.body && typeof opts.body === 'object' ? opts.body : {};
    const headers = opts.headers || {};
    const seatRaw = parseSeat(headers);
    const command = String(body.command || '').trim().toLowerCase();
    const commandId = nextCommandId(nowMs);
    /* 席位身份统一成稳定键：请求头写 S1，服务端解析成席位号；
     * 旧实时键（BG7TVF-1:1）按席位计划反查回同一个号。审计、租约、
     * 占频与 band-link 从此都看到同一个身份。 */
    /* 席位计划必须带实时席位，才能把旧实时键反查回席位号（设备电台靠
     * computer+RadioName 与实时报文的匹配关系挂到席位键上）。 */
    const radioStates = (globalCtx && typeof globalCtx.get === 'function'
        ? globalCtx.get('radioStates') : null) || {};
    const plan = ownership.seatPlan({devices, radioStates, now: at});
    const resolved = ownership.resolveSeat(seatRaw, plan);
    const context = {
        global: globalCtx,
        at,
        deviceId,
        seat: resolved.key || seatRaw,
        seat_no: resolved.no,
        operator: parseOperator(headers),
        command,
        args: body.args && typeof body.args === 'object' ? body.args : body,
        ip: parseIp(headers),
        commandId,
        lockedSeats: new Set()
    };

    // 后续下发与审计统一使用解析后的稳定席位键。
    const seat = context.seat;

    const device = devices.find(item => item.id === deviceId);
    if (!device) return reject(context, 404, 'unknown-device');
    if (!seatRaw) return reject(context, 401, 'seat-required');

    /* 席位离线门闩：UDP 与全部 TX 源都没有上报超过 1 小时，禁止一切控制；
     * 同一份投影顺带给出其他席位的锁定状态，租约据此释放被离线席位占着的设备。 */
    let seatView = null;
    if (resolved.no !== null) {
        const confirmed = intentSelections(globalCtx);
        const view = ownership.project({
            devices,
            links,
            selections: confirmed,
            intentSelections: confirmed,
            radioStates,
            deviceStates: runtime.read(globalCtx),
            now: at,
            offlineLockMs: opts.offlineLockMs,
            txTimeoutMs: opts.txTimeoutMs
        });
        for (const key of Object.keys(view.by_seat || {})) {
            if (view.by_seat[key] && view.by_seat[key].locked) context.lockedSeats.add(key);
        }
        seatView = (view.by_seat || {})[resolved.key] || null;
        context.seat_view = seatView;
        context.view = view;
        if (seatView && seatView.locked && opts.allowOffline !== true) {
            return reject(context, 409, 'seat-offline', {offline_ms: seatView.offline_ms});
        }
    }
    /* 手动设备没有链路，操作员的动作就是唯一事实来源：
     * 校验照做，下发跳过，结果直接当成“已完成”写进设备状态并广播，
     * 其他席位看到的是同一份既成事实——这是手动设备的团队协作口径。
     * 「不接入」（access_method=none）等价于手动：只登记，不建链路（决议 9）。 */
    const manual = accessRules.isManual(device);
    // 但这条口径只对人类有效：频段联动不是操作员的手，
    // 让它替全组“按下”一个没人碰过的开关，等于凭空造出一份假状态。
    if (manual && opts.auto === true) return reject(context, 409, 'device-manual');

    const allowedTypes = COMMAND_TYPES[command];
    if (allowedTypes && !allowedTypes.includes(device.type)) {
        return reject(context, 400, 'invalid-device-type');
    }

    // 旋转器动作以型号描述表的 controls 为准；未选型号时用通用定义。
    if (device.type === 'rotator' && (command === 'rotate' || command === 'stop')) {
        const config = device.config || {};
        const definition = rotatorModels.resolve(config.brand, config.model) || rotatorModels.GENERIC;
        const controls = definition.controls || [];
        if (!controls.some(item => item.action === command)) {
            return reject(context, 400, 'invalid-action');
        }
    }

    const runtimeEntry = runtime.stateOf(globalCtx, deviceId);

    /* 自定义设备：命令 id 来自该设备的命令表，交给 custom 内核下发（§7.1）。
     * 「自定义但没协议」是 legacy fallback，继续落到下面的既有 rotate/select/tower_hold。 */
    if (command === 'custom') {
        if (device.access_method !== 'custom' || !customKernel.isCustom(device)) {
            return reject(context, 400, 'access-not-custom');
        }
        const action = String(body.action || (body.args && body.args.action) || '').trim().toLowerCase();
        if (!action) return reject(context, 400, 'invalid-action');
        const spec = customKernel.commandsOf(device).find(item => item.id === action);
        if (!spec) return reject(context, 400, 'unknown-command', {detail: action});
        const args = body.args && typeof body.args === 'object' ? body.args : body;

        // 不接入 / 手动：只登记操作员确认了什么，不建链路（§8.5）。
        if (manual) {
            return manualAck(context, {custom_action: action, custom_action_ms: nowMs},
                {action, dispatched: false}, {action});
        }

        const outOfRange = portRangeError(device, spec, args);
        if (outOfRange) return reject(context, 400, 'invalid-command-param', {detail: outOfRange});

        // 切换器/矩阵/塔的自定义动作默认进 TX 互锁，复用既有 423 TX_ACTIVE。
        if (spec.interlock) {
            const active = activeTxSources(globalCtx, sources, at, devices);
            const blocked = interlockBlock(context, devices, links, active, '__custom__');
            if (blocked) {
                return reject(context, 423, 'tx-active', {
                    interlock: 'tx-active',
                    scope: blocked.scope,
                    source_id: blocked.source ? blocked.source.source_id : null
                });
            }
        }

        const lease = leaseFor(context);
        if (!lease.ok) return lease.response;

        const previousCustom = runtimeEntry && runtimeEntry.custom && typeof runtimeEntry.custom === 'object'
            ? runtimeEntry.custom : {};
        const sent = await customKernel.execute({
            device,
            action,
            args,
            values: previousCustom.values || {},
            now: at
        });
        if (!sent.ok) {
            noteCustomFailure(globalCtx, deviceId, sent.error || 'transport-error', at);
            return reject(context, sent.status || 502, sent.error || 'transport-error', {detail: sent.detail});
        }

        const nextValues = Object.assign({}, previousCustom.values || {}, sent.values || {});
        runtime.updateEntry(globalCtx, deviceId, {
            custom: Object.assign({}, previousCustom, {
                values: nextValues,
                last_action: action,
                last_action_ms: nowMs,
                online: true,
                stale: false,
                last_error: null
            }),
            last_commander: seat,
            last_command: action,
            last_command_id: commandId,
            last_command_ms: nowMs
        }, at);

        return respond(context, {
            status: 202,
            result: 'accepted',
            payload: {
                duplicate: false,
                command_id: commandId,
                dispatched: true,
                action,
                values: sent.values || {}
            },
            broadcast: {
                type: 'deviceCommand',
                action: 'accepted',
                device_id: deviceId,
                command: action,
                seat,
                command_id: commandId,
                dispatched: true
            }
        });
    }

    if (command === 'rotate') {
        const raw = body.azimuth !== undefined ? body.azimuth : (body.args && body.args.azimuth);
        // 不能直接 Number(raw)：Number(null) / Number('') / Number(false) 都是 0，
        // 会把「没给方位」当成「转到正北」真的下发 M000;（D2 回归实测发现）。
        const azimuth = typeof raw === 'number'
            ? raw
            : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN);
        if (!Number.isFinite(azimuth) || azimuth < 0 || azimuth > 360) {
            return reject(context, 400, 'invalid-azimuth');
        }
        const target = model.normalizeAngle(azimuth);
        if (target === null) return reject(context, 400, 'invalid-azimuth');

        const lease = leaseFor(context);
        if (!lease.ok) return lease.response;

        const currentTarget = runtimeEntry && runtimeEntry.target_azimuth !== undefined
            && runtimeEntry.target_azimuth !== null
            ? model.normalizeAngle(runtimeEntry.target_azimuth) : null;
        if (currentTarget !== null && currentTarget === target) {
            context.commandId = runtimeEntry.last_command_id || commandId;
            return respond(context, {
                status: 200,
                result: 'duplicate',
                payload: {
                    duplicate: true,
                    command_id: context.commandId,
                    target_azimuth: target
                },
                broadcast: {
                    type: 'deviceCommand',
                    action: 'duplicate',
                    device_id: deviceId,
                    command,
                    seat,
                    command_id: context.commandId,
                    target_azimuth: target
                }
            });
        }

        /* 手动旋转器：操作员说到位就是到位。
         * 物理角度直接写成目标角，moving 归零、arrived 打时间戳，
         * 罗盘与覆盖扇形按已到位显示；没有桅杆刹车，也就不存在静默期。 */
        if (manual) {
            return manualAck(context, {
                azimuth: target,
                target_azimuth: target,
                moving: false,
                arrived_ms: nowMs,
                arrived_target: target
            }, {target_azimuth: target, motion_state: 'settled'}, {target_azimuth: target});
        }

        // 转向中屏蔽新方向；stop 或到位后还要等静默期结束。
        const blocked = rotatorBlock(runtimeEntry, device, nowMs);
        if (blocked) return reject(context, 409, blocked);

        const sent = await dispatch('rotate', {
            global: globalCtx,
            device,
            devices,
            links: controlLinks,
            seat,
            commandId,
            azimuth: target,
            now: at
        });
        if (!sent.ok) return reject(context, sent.status, sent.error, {detail: sent.detail});

        runtime.updateEntry(globalCtx, deviceId, {
            target_azimuth: target,
            moving: true,
            arrived_ms: null,
            arrived_target: null,
            last_commander: seat,
            last_command: 'rotate',
            last_command_id: commandId,
            last_command_ms: nowMs
        }, at);

        return respond(context, {
            status: 202,
            result: 'accepted',
            payload: {
                duplicate: false,
                command_id: commandId,
                dispatched: sent.dispatched,
                target_azimuth: target
            },
            broadcast: {
                type: 'deviceCommand',
                action: 'accepted',
                device_id: deviceId,
                command,
                seat,
                command_id: commandId,
                target_azimuth: target,
                dispatched: sent.dispatched
            }
        });
    }

    if (command === 'stop') {
        // 手动旋转器：停在哪就是哪，清掉目标角，物理角保持操作员最后确认的值。
        if (manual) {
            return manualAck(context, {
                target_azimuth: null,
                moving: false,
                arrived_ms: null,
                arrived_target: null
            });
        }
        const sent = await dispatch('stop', {
            global: globalCtx,
            device,
            devices,
            links: controlLinks,
            seat,
            commandId,
            now: at
        });
        if (!sent.ok) return reject(context, sent.status, sent.error, {detail: sent.detail});
        runtime.updateEntry(globalCtx, deviceId, {
            target_azimuth: null,
            moving: false,
            arrived_ms: null,
            arrived_target: null,
            last_commander: seat,
            last_command: 'stop',
            last_command_id: commandId,
            last_command_ms: nowMs
        }, at);
        return respond(context, {
            status: 202,
            result: 'accepted',
            payload: {duplicate: false, command_id: commandId, dispatched: sent.dispatched},
            broadcast: {
                type: 'deviceCommand',
                action: 'accepted',
                device_id: deviceId,
                command,
                seat,
                command_id: commandId,
                dispatched: sent.dispatched
            }
        });
    }

    if (command === 'route') {
        /* 天线切换：把本席位的电台接到这副天线上。
         * 界面只交出一个目标天线，中间该拨哪几档由这条同轴走线自己算——
         * 端口名、矩阵路数、共享输入口都不该让操作员背。
         * 判定与界面同口径：通路用“回读确认 ∪ 已下发”，
         * 所以没有读回的矩阵照样切得动，切完邻座立刻看到黄色。
         * 目标天线的波段必须覆盖本席当前波段；跨波段的手动选择直接拒绝。 */
        const confirmed = intentSelections(globalCtx);
        const view = context.view || ownership.project({
            devices,
            links,
            selections: confirmed,
            intentSelections: confirmed,
            radioStates,
            deviceStates: runtime.read(globalCtx),
            now: at
        });
        const mine = (view.by_seat || {})[context.seat] || null;
        if (!mine) return reject(context, 409, 'radio-unbound');
        if (!mine.ant_switch) return reject(context, 409, 'rf-graph-missing');
        const reachable = Array.isArray(mine.reachable) ? mine.reachable : mine.ant_switch.reachable;
        if (!reachable.includes(device.id)) return reject(context, 409, 'antenna-unreachable');
        const target = view.antennas.find(item => item.id === device.id) || null;
        const targetBands = target ? target.bands.map(band => String(band).toLowerCase()) : [];
        if (mine.band && targetBands.length && !targetBands.includes(String(mine.band).toLowerCase())) {
            return reject(context, 409, 'band-mismatch', {
                band: mine.band,
                antenna_bands: targetBands
            });
        }

        /* 接管：原席位离线超过 1 小时才允许；先把它的当前路由改到一副
         * “空闲且对它可达”的天线，再把自己接到目标天线，绝不让原链路悬空。 */
        const allowTakeover = opts.noTakeover !== true;
        const preempted = [];
        const holders = Object.keys(view.by_seat || {}).filter(key => key !== context.seat &&
            (((view.by_seat[key] || {}).ant_switch || {}).routed || []).includes(device.id));
        for (const key of holders) {
            const holder = view.by_seat[key];
            if (!holder.locked || !allowTakeover) {
                return reject(context, 409, 'antenna-occupied', {owner: holder.seat});
            }
            const spare = spareAntenna(view, key, device.id);
            if (!spare) {
                return reject(context, 409, 'no-spare-antenna', {
                    owner: holder.seat, antenna_id: device.id
                });
            }
            const relocated = await execute(Object.assign({}, opts, {
                deviceId: spare.id,
                body: {command: 'route', device_id: spare.id},
                headers: Object.assign({}, headers, {'x-dx-seat': key}),
                allowOffline: true,
                noTakeover: true
            }));
            if (!relocated.payload || relocated.payload.ok !== true) {
                return reject(context, 409, 'spare-route-failed', {
                    owner: holder.seat,
                    antenna_id: spare.id,
                    detail: (relocated.payload && relocated.payload.error) || ''
                });
            }
            preempted.push({seat: holder.seat, antenna_id: spare.id, from: device.id});
        }

        const selections = preempted.length ? intentSelections(globalCtx) : confirmed;

        // 一台席位可能绑了多个电台节点，取第一个真能通到这天线的走线。
        let steps = null;
        let usedRadioId = '';
        const radioIds = Array.isArray(mine.radio_ids) ? mine.radio_ids
            : (Array.isArray(mine.radios) ? mine.radios : []);
        for (const radioId of radioIds) {
            const found = rf.routeToAntenna({
                devices, links, selections, startDeviceId: radioId, antennaId: device.id
            });
            if (found.ok) {
                steps = found.steps;
                usedRadioId = radioId;
                break;
            }
        }
        if (!steps) return reject(context, 409, 'antenna-unreachable');

        const applied = [];
        const unacked = [];
        /* 逐跳的回读诊断：route 是 select 的聚合，202 里不带下来的话，
         * 现场按 route 换口就完全看不到「回读探针跑没跑、读到哪一帧」。 */
        let readbackProbe = null;
        // 每跳的 warning 原样收下来，最后由 worstWarning 取最严重的一跳透传。
        const hopWarnings = [];
        /* 先把本次 route 的跳登记下来：命中回读的那一跳（不论在响应里当场命中，
         * 还是稍后由后台等待/轮询推进）都会给这条登记勾账，凑齐即广播绿字。 */
        trackRoute(device.id, context.seat, steps, device.name);
        for (const hop of steps) {
            const step = await execute(Object.assign({}, opts, {
                deviceId: hop.device_id,
                body: {command: 'select', port: hop.port, outlet: hop.outlet}
            }));
            // 逐跳的成败看下发响应本身：respond() 只在 accepted/duplicate 时置 ok。
            if (!step.payload || step.payload.ok !== true) {
                // 半途失败不做“回滚”：矩阵已经拨过去的档位不能假设还能倒回去，
                // 把已经生效的档位原样报出来，让操作员知道链路停在哪一台。
                // 这条 route 再也不会凑齐：登记立刻作废，免得残留到下一轮。
                routeConfirms.delete(String(device.id));
                return respond(context, {
                    status: step.status,
                    result: 'rejected',
                    payload: {
                        ok: false,
                        error: (step.payload && step.payload.error) || 'select-failed',
                        failed_device_id: hop.device_id,
                        applied: applied
                    },
                    broadcast: {
                        type: 'deviceCommand',
                        device_id: deviceId,
                        command: 'route',
                        command_id: commandId,
                        ok: false
                    }
                });
            }
            applied.push({
                device_id: hop.device_id, port: hop.port, outlet: hop.outlet, status: step.status,
                verified: step.payload.verified === true
            });
            /* 某一跳在响应窗口里就已经回读命中：顺手给 route 登记勾账，
             * 后面几跳落定时整条链路立刻广播，不必等下一次快照。 */
            if (step.payload.verified === true) {
                confirmRouteHop(globalCtx, hop.device_id, {[hop.port]: hop.outlet});
            }
            if (step.payload.readback_probe) {
                applied[applied.length - 1].readback_probe = step.payload.readback_probe;
                // 没命中的那一跳比命中的更有诊断价值：优先带它。
                if (!readbackProbe || (readbackProbe.hit === true && step.payload.readback_probe.hit !== true)) {
                    readbackProbe = step.payload.readback_probe;
                }
            }
            // 命令已下发但设备没回执：路由本身成功，把「未验证」带到响应里给 OP 提示。
            // 跳级 warning 必须原样保留（未配 ACK 是 unverified，配了 ACK 没等到才是
            // ack-timeout），否则聚合层硬编码的超时会盖掉真实原因。
            const hopWarning = step.payload.warning || (step.payload.ack === false ? 'unverified' : '');
            if (hopWarning) {
                applied[applied.length - 1].warning = hopWarning;
                hopWarnings.push(hopWarning);
            }
            if (step.payload.ack === false) unacked.push(hop.device_id);
        }
        const routeWarning = worstWarning(hopWarnings);
        // 路由记录：这根同轴归谁、是哪台电台接过来的，接管与事后追溯都看它。
        runtime.setRoute(globalCtx, device.id, {
            seat: context.seat,
            seat_no: context.seat_no,
            radio_id: usedRadioId,
            ts: at.toISOString()
        });
        return respond(context, {
            status: 202,
            result: 'accepted',
            payload: Object.assign({
                ok: true,
                target_antenna_id: device.id,
                // steps 为空表示这台天线就挂在电台后面，本来就不需要拨任何切换器。
                steps: applied,
                preempted,
                readback_probe: readbackProbe
            }, unacked.length ? {ack: false, warning: routeWarning || 'unverified', unacked} : {}),
            broadcast: {
                type: 'deviceCommand',
                device_id: deviceId,
                command: 'route',
                command_id: commandId,
                seat: context.seat,
                ok: true,
                preempted
            }
        });
    }

    if (command === 'select') {
        const port = textArg(body.port !== undefined ? body.port : (body.args && body.args.port));
        const outlet = textArg(body.outlet !== undefined ? body.outlet : (body.args && body.args.outlet));
        if (!port) return reject(context, 400, 'invalid-port');
        if (!outlet) return reject(context, 400, 'invalid-outlet');
        // 端口必须真实存在且方向正确：切换器 in→antN，矩阵 inN→outM。
        const portDef = rf.findPort(device, port);
        const outletDef = rf.findPort(device, outlet);
        if (!portDef || !outletDef) return reject(context, 400, 'unknown-port');
        if (portDef.role !== 'in' || outletDef.role !== 'out') {
            return reject(context, 400, 'invalid-direction');
        }

        /* 手动切换器/矩阵：人已经把线拨过去了，这条指令只是把事实登记下来。
         * 型号能不能控制、有没有回读、继电器通道映射在这里都没有意义，
         * 一律按“已确认”写通路——顶层 ports 供互锁与走线计算，
         * switch 子状态供快照投影与界面显示，两处必须是同一份。 */
        if (manual) {
            const entry = runtime.stateOf(globalCtx, deviceId);
            const previous = entry && entry.switch && typeof entry.switch === 'object' ? entry.switch : {};
            const config = device.config || {};
            const ports = Object.assign({}, previous.ports || {}, {[port]: outlet});
            return manualAck(context, {
                ports,
                switch: Object.assign({}, previous, {
                    model: config.model || '',
                    protocol: config.protocol || 'serial',
                    readback: true,
                    state: 'verified',
                    ports,
                    stale: false,
                    error: null,
                    last_readback_ms: nowMs,
                    commanded: Object.assign({}, previous.commanded || {}, {[port]: outlet})
                })
            }, {port, outlet, state: 'verified', verified: true}, {port, outlet, state: 'verified'});
        }

        const semantics = switchSemantics(device);
        if (semantics.definition && semantics.definition.supported === false) {
            return reject(context, 501, 'unsupported-switch-model');
        }
        if (!semantics.control) return reject(context, 501, 'unsupported-control');
        const channel = semantics.relay ? channelFor(device, port, outlet) : null;
        if (semantics.relay && channel === null) return reject(context, 400, 'unknown-channel');
        /* 自定义（含官方 JSON 预设）切换器没有继电器通道表：口位号交给设备命令表。
         * 找不到切换命令时明确报 unknown-command，而不是让它继续掉进继电器分支。 */
        let customCommand = null;
        let customArgs = null;
        if (semantics.custom) {
            customCommand = customSelectCommand(device);
            if (!customCommand) return reject(context, 400, 'unknown-command', {detail: 'select'});
            const inNumber = portIndex(port);
            const outNumber = portIndex(outlet);
            if (!inNumber || !outNumber) return reject(context, 400, 'unknown-port');
            const resolvedArgs = customSelectArgs(customCommand, inNumber, outNumber);
            if (!resolvedArgs.ok) {
                return reject(context, 400, resolvedArgs.error, {detail: resolvedArgs.detail});
            }
            customArgs = resolvedArgs.args;
        }

        const interlockEnabled = tx.selectSource(globalCtx, sources, at, devices).available;
        const active = activeTxSources(globalCtx, sources, at, devices);
        const blocked = interlockBlock(context, devices, links, active, port);
        if (blocked) {
            return reject(context, 423, 'tx-active', {
                interlock: 'tx-active',
                scope: blocked.scope,
                source_id: blocked.source ? blocked.source.source_id : null
            });
        }

        const lease = leaseFor(context);
        if (!lease.ok) return lease.response;

        /* 等待 ACK 可能要 15 秒，命中一帧回读却可能只要 1 秒。
         * 回读比 ACK 更强：先把本次目标写进运行态，等待期间收到与目标一致的口位
         * 就立即判成已确认并结束等待，不让操作员干等 ACK 超时。 */
        const previousSwitchEarly = runtimeEntry && runtimeEntry.switch &&
            typeof runtimeEntry.switch === 'object' ? runtimeEntry.switch : {};
        const previewCommanded = Object.assign({}, previousSwitchEarly.commanded || {}, {[port]: outlet});
        runtime.updateEntry(globalCtx, deviceId, {
            switch: Object.assign({}, previousSwitchEarly, {commanded: previewCommanded, state: 'pending'}),
            last_command_ms: nowMs
        }, at);

        let sent = null;
        let readbackPorts = null;
        /* 回读探针诊断：把「探了几次、since 走到哪、读到的是哪一帧、有没有报错」
         * 一并带回 202，现场排「有回读却要等半分钟」时不用再猜。 */
        const readbackTrace = {probes: 0, since: 0, last_at: null, last_at_iso: null,
            last_error: null, cached: false, last_values: {}, last_ms: 0,
            source: semantics.custom ? 'custom' : 'model'};
        if (semantics.custom) {
            const pending = sendCustomSelect(globalCtx, device, customCommand, customArgs, at);
            // 回读命中和 ACK 谁先到用谁；回读命中后不取消进行中的等待，只不再阻塞响应。
            pending.catch(() => {});
            if (opts.auto === true) {
                /* 频率联动是后台动作：派发出去就返回，不等 ACK，也不等回读。
                 * 设备静默时 ACK 要等满 ack.timeout（现场 15 秒），把 tick 挂在这里
                 * 会让后面的换波段全被串行链挡住（现场 tick=15004ms）。
                 * 运行态已经写下 commanded，口位确认交给下面的后台等待推进：
                 * 命中即 verified，读不到就停在「已发送，设备未回执」。 */
                sent = {ok: true, dispatched: true, readback: true, background: true};
                pending.then(value => {
                    if (value && value.ok === false) {
                        noteCustomFailure(globalCtx, deviceId, value.error, at);
                    }
                }).catch(error => noteCustomFailure(globalCtx, deviceId,
                    (error && error.message) || 'transport-error', at));
            } else {
                /* 前台等待（手动点击）：ACK 与回读谁先到用谁，定下来的那一刻把
                 * 落败的那条等待停掉——否则它会一路跑到 8 秒窗口结束，
                 * 测试进程吊着不退，现场也白占一个循环。 */
                const raceOpen = {aborted: false};
                const winner = await Promise.race([
                    pending.then(value => ({sent: value})),
                    waitSwitchReadback(globalCtx, device, previewCommanded, SWITCH_READBACK_WAIT_MS,
                        readbackTrace, {abort: raceOpen}).then(ports => ({ports}))
                ]);
                raceOpen.aborted = true;
                if (winner.ports) {
                    readbackPorts = winner.ports;
                    sent = {ok: true, dispatched: true, ack: true, readback: true};
                } else {
                    /* 窗口内没命中：继续按原语义等 ACK 结果，不能把这里当成失败。 */
                    sent = winner.sent || await pending;
                }
            }
        } else if (semantics.relay) {
            /* 继电器脉冲本身是物理动作（默认 400ms）：联动同样不等它跑完，
             * 否则一次换波段就把 tick 占住，后面的换波段全排队。 */
            if (opts.auto === true) {
                sent = {ok: true, dispatched: true, readback: false, background: true};
                dispatch('select', {
                    global: globalCtx,
                    device,
                    seat,
                    commandId,
                    port,
                    outlet,
                    channel,
                    pulseMs: device.config && device.config.pulse_ms,
                    now: at
                }).then(value => {
                    if (value && value.ok === false) {
                        noteDispatchFailure(globalCtx, deviceId, value.error, at);
                    }
                }).catch(error => noteDispatchFailure(globalCtx, deviceId,
                    (error && error.message) || 'transport-error', at));
            } else {
                sent = await dispatch('select', {
                    global: globalCtx,
                    device,
                    seat,
                    commandId,
                    port,
                    outlet,
                    channel,
                    pulseMs: device.config && device.config.pulse_ms,
                    now: at
                });
            }
        } else if (opts.auto === true) {
            /* 联动（auto）走到型号链路也必须「派发即返回」：这条路上一次下发要等
             * 设备 ACK（现场 ack.timeout 1.5 秒），把 tick 挂在这里会让后面的换波段
             * 全部排队（复测用例实测 1501ms）。目标口位上面已经写进运行态，
             * ACK/回读交给回读等待与轮询推进；下发失败只写运行态，不回滚 commanded。 */
            sent = {ok: true, dispatched: true, readback: semantics.readback, background: true};
            dispatch('switchSelect', {
                global: globalCtx,
                device,
                devices,
                links: controlLinks,
                seat,
                commandId,
                port,
                outlet,
                now: at
            }).then(value => {
                if (value && value.ok === false) {
                    noteDispatchFailure(globalCtx, deviceId, value.error, at);
                }
            }).catch(error => noteDispatchFailure(globalCtx, deviceId,
                (error && error.message) || 'transport-error', at));
        } else {
            sent = await dispatch('switchSelect', {
                global: globalCtx,
                device,
                devices,
                links: controlLinks,
                seat,
                commandId,
                port,
                outlet,
                now: at
            });
        }
        if (!sent.ok) {
            // 命令没发出去：把预写的目标撤回，别让界面把它当成已下发。
            runtime.updateEntry(globalCtx, deviceId, {
                // 预写前没有切换器运行态就恢复成空，别留下一条「已下发」的假记录。
                switch: Object.keys(previousSwitchEarly).length
                    ? Object.assign({}, previousSwitchEarly) : null,
                last_command_ms: Number.isFinite(runtimeEntry && runtimeEntry.last_command_ms)
                    ? runtimeEntry.last_command_ms : null
            }, at);
            // 只有自定义链路才归 custom.last_error；继电器/型号链路没有这份运行态。
            if (semantics.custom) noteCustomFailure(globalCtx, deviceId, sent.error, at);
            return reject(context, sent.status, sent.error, {detail: sent.detail});
        }

        /* 型号/继电器链路（非 custom）：命令下发后主动催读这一台，
         * 在 2 秒窗口内确认，不再等下一轮全局轮询。
         * 联动（auto）不等这一窗口：它是后台动作，等回读会把 tick 拖住；
         * 口位由全局轮询在后台推进，快照照旧会从「未回读」跳到「已确认」。 */
        if (!readbackPorts && !semantics.custom && semantics.readback && opts.auto !== true) {
            readbackPorts = await waitModelReadback(globalCtx, device, previewCommanded,
                MODEL_READBACK_WAIT_MS, readbackTrace, {devices, links: controlLinks});
        } else if (!readbackPorts && !semantics.custom) {
            // 没有回读的型号：写清「不是没等到，是没得读」；联动则标注交给后台。
            readbackTrace.skipped = semantics.readback && opts.auto === true
                ? 'background' : 'no-readback';
        }
        // 只写型号永远不写 ports；有回读的型号也要等回读确认后才写。
        const state = readbackPorts ? 'verified' : (semantics.readback ? 'pending' : 'unverified');
        const previousSwitch = runtimeEntry && runtimeEntry.switch && typeof runtimeEntry.switch === 'object'
            ? runtimeEntry.switch : {};
        /* ACK 是「设备确实收下并执行了这条切换」的直接证据，比心跳更强：
         * 只写进响应不写运行态，快照投影就永远看不到它，设备回了 ack_msg_id
         * 界面仍停在「未回执」。回读（ports）仍然只认设备自己的状态报文。
         * 联动（background）还没等到 ACK，不能写 ack:false —— 那会把「为什么切」
         * 的结论顶成 unacked；回执与口位交给运行态投影表达（黄字就在那里）。 */
        const ackState = sent.background === true
            ? undefined
            : (sent.ack !== undefined ? sent.ack : (semantics.custom ? false : undefined));
        const switchPatch = Object.assign({}, previousSwitch, {
            model: (device.config && device.config.model) || '',
            protocol: semantics.custom
                ? (customKernel.protocolOf(device) || 'custom')
                : (semantics.definition ? semantics.definition.protocol : 'relay'),
            readback: semantics.readback,
            // 自定义设备 publish 成功即视为链路在线：否则 unverified 会被投影成等待。
            online: semantics.custom ? true : previousSwitch.online,
            state,
            stale: false,
            error: null,
            commanded: Object.assign({}, previousSwitch.commanded || {}, {[port]: outlet}),
            // 回执证据：true=设备按 msg_id 确认了这条命令；false/undefined=没配 ACK 或没等到。
            acked: ackState === true,
            acked_ms: ackState === true ? nowMs : null
        });
        /* 不等 ACK 的设备会立刻返回：回读继续在后台盯着，命中就推进成已确认，
         * 这样 OP 的近距离刷新就能在 1–2 秒内看到绿色，不必等下一轮轮询。
         * since 用命令时刻：只认命令之后的新帧，旧帧不占一拍。 */
        if (!readbackPorts && semantics.custom) {
            const pendingReadback = {aborted: false};
            liveReadbacks.add(pendingReadback);
            waitSwitchReadback(globalCtx, device, previewCommanded, SWITCH_READBACK_WAIT_MS,
                readbackTrace, {background: true, since: nowMs, abort: pendingReadback})
                .then(ports => { if (ports) markSwitchVerified(globalCtx, deviceId, ports); })
                .catch(() => {})
                .then(() => liveReadbacks.delete(pendingReadback));
        }
        /* 等待期间已经收到与目标一致的口位：直接落成已回读确认。 */
        if (readbackPorts) {
            switchPatch.ports = Object.assign({}, previousSwitch.ports || {}, readbackPorts);
            switchPatch.last_readback_ms = nowMs;
            switchPatch.acked = true;
            switchPatch.acked_ms = switchPatch.acked_ms || nowMs;
            /* 命中那一次的探针诊断要落进运行态，否则这一笔被 switchPatch 覆盖掉，
             * 现场在快照里永远看不到「探了几次、读到哪一帧」。 */
            if (readbackTrace) switchPatch.readback_probe = Object.assign({}, readbackTrace, {at: Date.now()});
        }

        const patch = {
            switch: switchPatch,
            last_commander: seat,
            last_command: 'select',
            last_command_id: commandId,
            last_command_ms: nowMs
        };
        /* 自定义设备另有一份运行态：Online、最近动作与字段值都归它，
         * 快照投影与设备面板读的是同一处。 */
        if (semantics.custom) {
            /* 用**当前**运行态合并：命令等待期间回读/心跳可能刚写进新口位，
             * 拿命令开始时的快照会把它们覆盖回去（日志里 confirmed 后立刻变 {}）。 */
            const liveCustom = (runtime.stateOf(globalCtx, deviceId) || {}).custom;
            const previousCustom = liveCustom && typeof liveCustom === 'object'
                ? liveCustom : (runtimeEntry && runtimeEntry.custom && typeof runtimeEntry.custom === 'object'
                    ? runtimeEntry.custom : {});
            patch.custom = Object.assign({}, previousCustom, {
                values: Object.assign({}, previousCustom.values || {}, sent.values || {}),
                last_action: customCommand.id,
                last_action_ms: nowMs,
                online: true,
                stale: false,
                last_error: null
            });
        }
        runtime.updateEntry(globalCtx, deviceId, patch, at);

        /* 自定义设备没有配 ACK 时，publish 成功只证明「命令发出去了」，
         * 不证明设备执行。必须按「已发送，设备未回执」返回，否则现场会看到
         * 一句普通成功，而操作员无法判断切换器到底动没动。 */
        const ackPatch = ackState === undefined
            ? {}
            : {ack: ackState, warning: sent.warning || (ackState === false ? 'unverified' : null)};

        return respond(context, {
            status: 202,
            result: 'accepted',
            payload: Object.assign({
                duplicate: false,
                command_id: commandId,
                dispatched: sent.dispatched,
                /* 联动（auto）一律后台派发：把这件事写进响应，现场与用例都能直接看出
                 * 这一次走的是「派发即返回」而不是把 tick 挂在 ACK 上。 */
                dispatched_background: sent.background === true,
                port,
                outlet,
                channel,
                /* verified 按实际回读结果返回：写死 false 会让 route 的
                 * steps[].verified 永远是假，OP 也就看不出这一跳确认了没有。 */
                verified: state === 'verified',
                state,
                protocol_verified: sent.protocol_verified !== false,
                interlock: interlockEnabled ? 'enabled' : 'not-enabled',
                readback_probe: readbackTrace ? Object.assign({}, readbackTrace, {
                    last_at_iso: Number.isFinite(readbackTrace.last_at)
                        ? new Date(readbackTrace.last_at).toISOString() : null,
                    window_ms: SWITCH_READBACK_WAIT_MS
                }) : null
            }, ackPatch),
            broadcast: {
                type: 'deviceCommand',
                action: 'accepted',
                device_id: deviceId,
                command,
                seat,
                command_id: commandId,
                port,
                outlet,
                state,
                interlock: interlockEnabled ? 'enabled' : 'not-enabled'
            }
        });
    }

    if (command === 'tower_hold') {
        const direction = String(body.direction || '').trim().toLowerCase();
        if (direction !== 'up' && direction !== 'down') return reject(context, 400, 'invalid-direction');
        // 手动升降塔由人在现场按按钮，不需要继电器通道映射。
        const channel = manual ? null : towerChannel(device, direction);
        if (!manual && channel === null) return reject(context, 400, 'unknown-channel');

        const lease = leaseFor(context, TOWER_LEASE_MS);
        if (!lease.ok) return lease.response;

        // 手动塔：按下即生效，方向记下来给全场看，不等任何回报。
        if (manual) return manualAck(context, {tower_direction: direction}, {direction}, {direction});

        const sent = await dispatch('towerHold', {
            global: globalCtx,
            device,
            seat,
            commandId,
            direction,
            channel,
            now: at
        });
        if (!sent.ok) return reject(context, sent.status, sent.error, {detail: sent.detail});

        runtime.updateEntry(globalCtx, deviceId, {
            tower_direction: direction,
            last_commander: seat,
            last_command: 'tower_hold',
            last_command_id: commandId,
            last_command_ms: nowMs
        }, at);

        return respond(context, {
            status: 202,
            result: 'accepted',
            payload: {duplicate: false, command_id: commandId, dispatched: sent.dispatched, direction},
            broadcast: {
                type: 'deviceCommand',
                action: 'accepted',
                device_id: deviceId,
                command,
                seat,
                command_id: commandId,
                direction,
                dispatched: sent.dispatched
            }
        });
    }

    if (command === 'tower_release' || command === 'tower_stop') {
        /* 松手/停止就是一次按住动作的结束：本席位自己持有的租约当场交还，
         * 邻座立刻能接手动塔，不必等 30 秒租约自然过期。手动塔也要走到这里，
         * 所以释放放在手动分支之前。 */
        runtime.releaseLeaseIfOwner(globalCtx, deviceId, seat);
        // 手动塔：松开即生效，方向清空、不再标记为运动中。
        if (manual) return manualAck(context, {tower_direction: null, moving: false});

        const sent = await dispatch('towerRelease', {global: globalCtx, device, seat, commandId, now: at});
        if (!sent.ok) return reject(context, sent.status, sent.error, {detail: sent.detail});
        runtime.updateEntry(globalCtx, deviceId, {
            tower_direction: null,
            moving: false,
            last_commander: seat,
            last_command: command,
            last_command_id: commandId,
            last_command_ms: nowMs
        }, at);
        return respond(context, {
            status: 202,
            result: 'accepted',
            payload: {duplicate: false, command_id: commandId, dispatched: sent.dispatched},
            broadcast: {
                type: 'deviceCommand',
                action: 'accepted',
                device_id: deviceId,
                command: 'tower_release',
                seat,
                command_id: commandId,
                dispatched: sent.dispatched
            }
        });
    }

    if (command === 'amp_set') {
        const raw = body.args && typeof body.args === 'object' ? body.args : body;
        const parsed = ampDelta(raw);
        if (!parsed.ok) return reject(context, 400, parsed.error);
        // 型号决定可用动作：串口型号只接受描述表里列出的动作，MQTT 型号不接受动作。
        const ampConfig = (device && device.config) || {};
        const transport = ampModels.transportOf(ampConfig);
        const definition = ampModels.resolve(ampConfig.brand, ampConfig.model);
        const actions = ((definition && definition.controls) || [])
            .map(control => control.delta && control.delta.action)
            .filter(Boolean);
        if (transport === 'mqtt') {
            if (parsed.delta.action) return reject(context, 400, 'invalid-arg');
        } else if (!actions.includes(parsed.delta.action) ||
            Object.keys(parsed.delta).some(key => key !== 'action')) {
            return reject(context, 400, 'invalid-arg');
        }
        /* 手动功放：人在面板上按完了，这里只登记“谁在什么时候确认了什么”。
         * 没有链路就没有遥测，档位读数仍然为空，但审计与广播一样不缺。 */
        if (manual) {
            return manualAck(context, {amp_delta: parsed.delta}, {delta: parsed.delta}, {delta: parsed.delta});
        }
        const sent = await dispatch('ampSet', {
            global: globalCtx,
            device,
            seat,
            commandId,
            delta: parsed.delta,
            now: at
        });
        if (!sent.ok) return reject(context, sent.status, sent.error, {detail: sent.detail});
        runtime.updateEntry(globalCtx, deviceId, {
            last_commander: seat,
            last_command: 'amp_set',
            last_command_id: commandId,
            last_command_ms: nowMs
        }, at);
        return respond(context, {
            status: 202,
            result: 'accepted',
            payload: {duplicate: false, command_id: commandId, dispatched: sent.dispatched, delta: parsed.delta},
            broadcast: {
                type: 'deviceCommand',
                action: 'accepted',
                device_id: deviceId,
                command,
                seat,
                command_id: commandId,
                dispatched: sent.dispatched,
                delta: parsed.delta
            }
        });
    }

    return reject(context, 400, 'unknown-command');
}

module.exports = {
    LEASE_MS,
    SEAT_PATTERN,
    setTransports,
    resetForTests,
    parseSeat,
    parseIp,
    nextCommandId,
    channelFor,
    towerChannel,
    ampDelta,
    portRangeError,
    waitSwitchReadback,
    markSwitchVerified,
    abortPendingReadbacks,
    // 供测试与诊断：登记一条在途 route、用一次回读给各跳勾账。
    trackRoute,
    confirmRouteHop,
    SWITCH_READBACK_WAIT_MS,
    execute
};
