'use strict';

/**
 * 席位与天线的归属投影（只计算，不写回）。
 *
 * 归属不是静态绑定：它由“席位当前波段 + 天线波段 + 席位是否在线”派生。
 * 席位心跳 = N1MM 上行报文（经 relay）；60 秒收不到就判定离线，
 * 离线席位不再占用任何天线，天线立刻回到空闲（绿）。
 *
 * 电台属于哪个席位由设备属性里的 seat 编号直接绑定（多台同号即共用一席）；
 * seatPlan 据此派生连续的席位列表，并实时上报（N1MM）回填每席的波段与在线状态。
 * 天线归属仍按 live seat 键（station:nr）投影，project 口径不变。
 *
 * 灯色相对当前席位：红 = 本席可达；黄 = 他席可达；绿 = 无人可达。
 *
 * 同一套连线还派生“本席位链路上的功放”（by_seat[seat].amps）：
 * 功放属于谁不靠手工绑定，只看射频同轴从这台电台走出去能穿过哪些功放；
 * 走到选择未知的共享切换器就停住，绝不越过它去认领邻座的功放。
 * 没有电台节点或没有任何 RF 连线时投影给不出结论，amps 为 null，
 * 由界面自己决定退回什么，而不是假装“这条链路上没有功放”。
 */

const seatModel = require('../radio/bands.js');
const rf = require('./rf.js');
const {actualAzimuth} = require('./model.js');

const SEAT_HEARTBEAT_TIMEOUT_MS = 60000;
const UNIDENTIFIED = 'UNIDENTIFIED';
// 席位号上限：与 model.js 电台 config.seat 校验一致。
const SEAT_PLAN_MAX = 99;

/** 脉冲式通路的回执证据：链路上有切换器被设备按 msg_id 确认、口位还没回读。 */
function ackedOnRoute(deviceStates, ids) {
    const states = deviceStates && typeof deviceStates === 'object' ? deviceStates : {};
    for (const id of ids || []) {
        const entry = states[id];
        const switchState = entry && entry.switch;
        if (!switchState || typeof switchState !== 'object') continue;
        if (switchState.acked !== true) continue;
        // 已经回读确认的不算「未回读」：这条证据只在等口位时才有意义。
        if (switchState.state === 'verified') continue;
        const ackedMs = Number(switchState.acked_ms);
        const commandedMs = Number(entry.last_command_ms);
        if (Number.isFinite(ackedMs) && Number.isFinite(commandedMs) && ackedMs < commandedMs) continue;
        return true;
    }
    return false;
}

function toMs(value) {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    const parsed = Date.parse(String(value));
    return Number.isFinite(parsed) ? parsed : null;
}

function isUnidentified(key) {
    return key === UNIDENTIFIED || String(key).startsWith(UNIDENTIFIED + ':');
}

function bandOfRadio(radio) {
    const raw = radio && radio.band;
    if (raw) return String(raw).toLowerCase();
    const freq = Number(radio && radio.freqKhz);
    return Number.isFinite(freq) ? (seatModel.bandOf(freq) || '') : '';
}

/** 报文来源谱系：RadioInfo 的 app/logger/soft 字段归一（与 qsos/coexist 同口径）。 */
const LOGGER_RULES = [
    [/dxlog/i, 'dxlog'],
    [/tr4w/i, 'tr4w'],
    [/hrd/i, 'hrd'],
    // HRD 在 RadioInfo 里可能写成产品全名，而不只是 HRD 三个字母。
    [/ham\s*radio\s*deluxe/i, 'hrd'],
    [/n1mm/i, 'n1mm']
];
const LOGGER_METHODS = ['n1mm', 'hrd', 'dxlog', 'tr4w'];

function loggerFamily(raw) {
    const value = String(raw === undefined || raw === null ? '' : raw).trim();
    if (!value) return '';
    for (const [pattern, family] of LOGGER_RULES) {
        if (pattern.test(value)) return family;
    }
    return '';
}

/**
 * 电台来源过滤（§4.2「来源选择的作用」）。
 *
 * N1MM 格式报文是四家的共同底线：DXLog 的「Use N1MM QSO format」与 HRD 转发
 * 都自称 app=N1MM，报文里根本区分不出来。因此谱系为 n1mm 的报文允许挂到任何
 * 来源的电台（否则 HRD/DXLog 兼容模式永远绑不上）；反过来，TR4W 原生或
 * DXLog 原生报文只会挂到对应来源的电台。没带来源字段时一律不拦，避免旧数据
 * 全变成「未绑定」。
 */
function loggerMatches(want, family) {
    if (!want || !family) return true;
    return family === want || family === 'n1mm';
}

function loggerOf(radio) {
    const method = String(radio && radio.access_method || '').trim().toLowerCase();
    return LOGGER_METHODS.includes(method) ? method : '';
}

/** 各来源最近一次报文时间与席位键，供快照提示「等待 <来源> 报文」。 */
function loggerSources(radioStates) {
    const map = radioStates && typeof radioStates === 'object' ? radioStates : {};
    const groups = new Map();
    for (const key of Object.keys(map)) {
        const radio = map[key] || {};
        const family = loggerFamily(radio.source);
        if (!family) continue;
        const group = groups.get(family) || {family, seats: [], last_seen: null, count: 0};
        group.seats.push(key);
        group.count += 1;
        if (radio.ts && (!group.last_seen || String(radio.ts) > group.last_seen)) {
            group.last_seen = String(radio.ts);
        }
        groups.set(family, group);
    }
    return [...groups.values()].sort((a, b) => (a.family < b.family ? -1 : 1));
}

function seatViews(radioStates, nowMs, heartbeatTimeoutMs) {
    const map = radioStates && typeof radioStates === 'object' ? radioStates : {};
    return Object.keys(map).sort().map(key => {
        const radio = map[key] || {};
        const lastSeen = toMs(radio.ts);
        const age = lastSeen === null ? null : nowMs - lastSeen;
        const online = age !== null && age <= heartbeatTimeoutMs && age >= -5000;
        return {
            seat: key,
            band: bandOfRadio(radio),
            online,
            last_seen: radio.ts || null,
            age_ms: age === null ? null : Math.max(0, age),
            operator: radio.opCall || '',
            radio_nr: radio.radioNr || '',
            station_name: radio.stationName || '',
            computer_name: radio.computerName || '',
            radio_name: radio.radioName || '',
            // 报文来源谱系；界面据此判定「这台电台等的是哪家的报文」。
            logger: loggerFamily(radio.source)
        };
    }).filter(view => !isUnidentified(view.seat));
}

function norm(value) {
    return String(value === undefined || value === null ? '' : value)
        .trim()
        .replace(/\s+/g, ' ')
        .toLowerCase();
}

/**
 * 电台节点 → 席位键。
 * 依据设备属性里的计算机标识（ComputerName 或 StationName）与电台型号，
 * 与实时上报记录逐项匹配；两项都为空则不归属任何席位（宁可显式未绑定，也不猜）。
 */
function seatForRadio(radio, seats) {
    const config = radio && radio.config && typeof radio.config === 'object' ? radio.config : {};
    const computer = norm(config.computer);
    const model = norm(config.model);
    if (!computer && !model) return '';
    // 电台选了报文来源时只挂对应谱系的席位；未选来源（旧数据）保持原行为。
    const want = loggerOf(radio);
    const hit = (seats || []).find(view => {
        if (!loggerMatches(want, view.logger)) return false;
        if (computer) {
            const names = [norm(view.computer_name), norm(view.station_name)].filter(Boolean);
            if (!names.includes(computer)) return false;
        }
        if (model && norm(view.radio_name) !== model) return false;
        return true;
    });
    return hit ? hit.seat : '';
}

function colorFor(owners, seat) {
    const list = Array.isArray(owners) ? owners : [];
    if (seat && list.includes(seat)) return 'red';
    return list.length ? 'yellow' : 'green';
}

function rotatorAzimuthFor(devices, antenna, rotatorAzimuths) {
    const byId = new Map((devices || []).map(device => [device.id, device]));
    const seen = new Set([antenna.id]);
    let cursor = antenna.parent_id || null;
    while (cursor && !seen.has(cursor)) {
        seen.add(cursor);
        const node = byId.get(cursor);
        if (!node) break;
        if (node.type === 'rotator') {
            const raw = rotatorAzimuths && rotatorAzimuths[node.id];
            return {rotator_id: node.id, physical: Number.isFinite(Number(raw)) ? Number(raw) : null};
        }
        cursor = node.parent_id || null;
    }
    return {rotator_id: null, physical: null};
}

/**
 * @param {object} input
 * @param {Array} input.devices 全部设备
 * @param {object} input.radioStates global.radioStates
 * @param {Date} input.now
 * @param {number} [input.heartbeatTimeoutMs]
 * @param {object} [input.rotatorAzimuths] {rotatorId: physical_azimuth}
 */
function legacyProject(input) {
    const opts = input || {};
    const at = opts.now instanceof Date ? opts.now : new Date(opts.now === undefined ? Date.now() : opts.now);
    const nowMs = at.getTime();
    const timeout = Number.isFinite(Number(opts.heartbeatTimeoutMs))
        ? Number(opts.heartbeatTimeoutMs) : SEAT_HEARTBEAT_TIMEOUT_MS;
    const devices = Array.isArray(opts.devices) ? opts.devices : [];
    const links = Array.isArray(opts.links) ? opts.links : [];
    const selections = opts.selections && typeof opts.selections === 'object' ? opts.selections : {};
    /* 天线切换看的是“操作员要把哪一路接通”：设备没有读回时，
     * 已经下发的通路（commanded）照样参与归属，否则共享矩阵永远切不动。
     * 互锁不看这里，只看设备回读确认的通路。 */
    const intent = opts.intentSelections && typeof opts.intentSelections === 'object'
        ? opts.intentSelections : selections;
    const seats = seatViews(opts.radioStates, nowMs, timeout);
    const onlineSeats = seats.filter(view => view.online && view.band);
    const antennas = devices.filter(device => device && device.type === 'antenna');
    const radios = devices.filter(device => device && device.type === 'radio');
    const deviceById = new Map(devices.filter(device => device && device.id).map(device => [device.id, device]));

    // 配置了电台节点与 RF 连线的席位走链路可达；否则逐席位回退到旧的波段匹配。
    const reach = new Map();
    const ampReach = new Map();
    const topoReach = new Map();
    const routedReach = new Map();
    const confirmedReach = new Map();
    const boundRadios = new Map();
    for (const view of seats) {
        const bound = radios.filter(radio => seatForRadio(radio, seats) === view.seat);
        boundRadios.set(view.seat, bound);
        if (!bound.length || !links.length) continue;
        const set = new Set();
        if (view.band) {
            for (const radio of bound) {
                for (const hit of rf.reachableAntennas({
                    devices,
                    links,
                    selections,
                    startDeviceId: radio.id,
                    band: view.band
                })) {
                    set.add(hit.device.id);
                }
            }
        }
        reach.set(view.seat, set);
        /* 功放归属看的是同轴走线，不是当前波段是否已配好天线：从本席位的
         * 电台出发沿 TX 方向走这条链路，只留功放。
         * 这里刻意不用 txLockPorts：那是互锁口径，切换器/矩阵选择未知时
         * 铺满全部端口（宁可多锁），于是会跨过共享矩阵倒着把邻座的功放
         * 认领成本席位在用。归属要求唯一，链路走到选择未知的多输出切换器
         * 就停住——越过它之后这台功放归谁都说不准，不如不认。
         * 功放自己声明了波段却不覆盖当前波段的，不算这条链路在用。 */
        const amps = new Set();
        for (const radio of bound) {
            const chain = rf.chainDevices({devices, links, selections, startDeviceId: radio.id});
            for (const id of chain) {
                const device = deviceById.get(id);
                if (!device || String(device.type || '').toLowerCase() !== 'amp') continue;
                if (!rf.deviceAllowsBand(device, view.band)) continue;
                amps.add(device.id);
            }
        }
        ampReach.set(view.seat, amps);

        /* 天线切换容器一次算出三个集合，口径各管一件事：
         *   物理可达 = 忽略切换器当前指向、也不按波段筛，同轴接得到就算，
         *              这就是能点的那些按钮；
         *   已接通   = 按“回读确认 ∪ 已下发”的通路走一遍、不筛波段，
         *              这一路归本席位，别的席位据此显示黄色；
         *   已确认   = 只看设备回读确认的通路，用来告诉界面
         *              “接通是命令推出来的，还没被硬件证实”。 */
        const topo = new Set();
        const routed = new Set();
        const confirmed = new Set();
        for (const radio of bound) {
            for (const hit of rf.reachableAntennas({
                devices, links, startDeviceId: radio.id, topology: true
            })) topo.add(hit.device.id);
            for (const hit of rf.reachableAntennas({
                devices, links, startDeviceId: radio.id, selections: intent
            })) routed.add(hit.device.id);
            for (const hit of rf.reachableAntennas({
                devices, links, startDeviceId: radio.id, selections
            })) confirmed.add(hit.device.id);
        }
        topoReach.set(view.seat, topo);
        routedReach.set(view.seat, routed);
        confirmedReach.set(view.seat, confirmed);
    }

    const ownersOf = antenna => onlineSeats.filter(view => {
        const reachable = reach.get(view.seat);
        if (reachable) return reachable.has(antenna.id);
        const bands = (antenna.bands || []).map(band => String(band).toLowerCase());
        return bands.includes(view.band);
    }).map(view => view.seat);

    const routedOwnersOf = antenna => onlineSeats.filter(view => {
        const routed = routedReach.get(view.seat);
        return !!routed && routed.has(antenna.id);
    }).map(view => view.seat);

    const antennaViews = antennas.map(antenna => {
        const bands = (antenna.bands || []).map(band => String(band).toLowerCase());
        const owners = ownersOf(antenna);
        const rotator = rotatorAzimuthFor(devices, antenna, opts.rotatorAzimuths || {});
        const actual = rotator.physical === null || rotator.physical === undefined
            ? null
            : actualAzimuth(rotator.physical, antenna.install_offset_deg || 0);
        const colors = {};
        for (const view of seats) {
            colors[view.seat] = colorFor(owners, view.seat);
        }
        /* 天线切换按钮的配色：谁把通路切到这天线上就是它的占用者，
         * 判色规则与波段占用完全一致（红=本席、黄=他席、绿=无人），
         * 差别只在“可达”换成了“已接通”。 */
        const routedBy = routedOwnersOf(antenna);
        const switchColors = {};
        for (const view of seats) {
            switchColors[view.seat] = colorFor(routedBy, view.seat);
        }
        return {
            id: antenna.id,
            name: antenna.name,
            bands,
            /* 优先天线（天线属性里的开关）：频率联动在同频段有多副可选天线时按它裁决。 */
            preferred: !!(antenna.config && antenna.config.preferred === true),
            owners,
            color_by_seat: colors,
            routed_by: routedBy,
            switch_color_by_seat: switchColors,
            rotator_id: rotator.rotator_id,
            install_offset_deg: antenna.install_offset_deg || 0,
            physical_azimuth: rotator.physical,
            actual_azimuth: actual
        };
    });

    const bySeat = {};
    for (const view of seats) {
        const colors = {};
        const assigned = [];
        for (const antenna of antennaViews) {
            const color = antenna.color_by_seat[view.seat] || 'green';
            colors[antenna.id] = color;
            if (color === 'red') assigned.push(antenna.id);
        }
        const reachable = reach.get(view.seat);
        const candidates = reachable
            ? antennaViews.filter(antenna => reachable.has(antenna.id)).map(antenna => antenna.id)
            : (view.band
                ? antennaViews.filter(antenna => antenna.bands.includes(view.band)).map(antenna => antenna.id)
                : []);
        /* 天线切换面板的数据源。reachable=null 表示投影给不出结论
         * （席位没绑电台节点、或整张图没有 RF 连线），界面据此退回提示，
         * 而不是假装“这个席位一副天线都接不到”。
         * unconfirmed=通路只来自下发的命令，设备还没有回读证实。 */
        const topoSet = topoReach.get(view.seat);
        const routedSet = routedReach.get(view.seat);
        const confirmedSet = confirmedReach.get(view.seat);
        /* 旧投影没有链路 DTO，回执证据按「本席电台 → 已接通天线」反推路径上的
         * 切换器/矩阵：这些设备回了 ack_msg_id 才说明命令确实被设备收下了。 */
        const routeIds = new Set();
        if (routedSet && routedSet.size) {
            for (const radio of boundRadios.get(view.seat) || []) {
                for (const antennaId of routedSet) {
                    const found = rf.routeToAntenna({
                        devices, links, selections: intent,
                        startDeviceId: radio.id, antennaId
                    });
                    if (!found.ok) continue;
                    for (const id of found.device_ids || []) {
                        const device = deviceById.get(id);
                        const type = String((device && device.type) || '').toLowerCase();
                        if (type === 'switch' || type === 'matrix') routeIds.add(id);
                    }
                }
            }
        }
        const routeVerified = [...routeIds]
            .some(id => !!(opts.verifiedSwitches && opts.verifiedSwitches[id]));
        const sortIds = set => antennaViews
            .filter(antenna => set.has(antenna.id))
            .map(antenna => antenna.id)
            .sort((a, b) => String(a).localeCompare(String(b)));
        bySeat[view.seat] = {
            seat: view.seat,
            band: view.band,
            online: view.online,
            last_seen: view.last_seen,
            age_ms: view.age_ms,
            source: reachable ? 'rf' : 'band-fallback',
            radios: (boundRadios.get(view.seat) || []).map(radio => radio.id),
            // 本席位链路上的功放；null = 投影无结论（未配电台节点或没有 RF 连线）。
            amps: ampReach.has(view.seat)
                ? [...ampReach.get(view.seat)].sort((a, b) => String(a).localeCompare(String(b)))
                : null,
            colors,
            ant_switch: topoSet ? {
                reachable: sortIds(topoSet),
                routed: routedSet ? sortIds(routedSet) : [],
                confirmed: confirmedSet ? sortIds(confirmedSet) : [],
                // 这一路经过的切换器/矩阵：界面据此核对回读口位与本次目标。
                route_ids: [...routeIds].sort(),
                unconfirmed: !!routedSet && routedSet.size > 0
                    && (!confirmedSet || confirmedSet.size === 0) && !routeVerified,
                // 未回读时再分一层：设备已按 msg_id 回执才有「已回执·未回读」。
                acked: !!routedSet && routedSet.size > 0
                    && (!confirmedSet || confirmedSet.size === 0) && !routeVerified
                    && ackedOnRoute(opts.deviceStates, [...routeIds])
            } : null,
            assigned,
            candidates,
            // 该波段没有配置任何天线：保持无归属，界面明确提示。
            unassigned: !!view.band && candidates.length === 0,
            // 仅旧回退模式下有“多副天线覆盖同一波段”的提示意义；RF 可达是操作员自己的集合。
            ambiguous: !reachable && candidates.length > 1
        };
    }

    return {
        heartbeat_timeout_ms: timeout,
        // 没有绑定席位时也保持与新投影同一份对外字段，避免消费方读到 undefined。
        offline_lock_ms: OFFLINE_LOCK_MS,
        seats,
        antennas: antennaViews,
        by_seat: bySeat
    };
}

/* ------------------------------------------------------------------ *
 * 席位号身份与离线门闩（0.4.22 OP 联动改造）
 *
 * 设备电台 → 席位由管理员在电台属性里显式填 config.seat，稳定、不随报文变化；
 * 未绑定电台不参与 OP，只保留“自动生成一个空席”的占位行为。
 * 所有对外身份用稳定键 S<no>（S1、S2…），实时键只在解析请求时反查回席位号。
 * ------------------------------------------------------------------ */

/* 离线门闩默认 1 小时；联调环境可用 DX_OFFLINE_LOCK_MS 注入更短的阈值
 * 验证「超时禁止操作 / 可接管」两条路径，生产不设置该变量即保持 1 小时。 */
const OFFLINE_LOCK_ENV = Number(process.env.DX_OFFLINE_LOCK_MS);
const OFFLINE_LOCK_MS = Number.isFinite(OFFLINE_LOCK_ENV) && OFFLINE_LOCK_ENV > 0
    ? OFFLINE_LOCK_ENV : 60 * 60 * 1000;

function seatKeyOf(no) {
    return 'S' + no;
}

/** 设备最近一次上报时间（遥测帧与轮询写回都落在这个字段）。 */
function lastReportMs(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const raw = entry.last_report_ms !== undefined && entry.last_report_ms !== null
        ? entry.last_report_ms : entry.reported_ms;
    const ms = Number(raw);
    return Number.isFinite(ms) ? ms : null;
}

function maxOf(list) {
    let out = null;
    for (const value of list) {
        if (!Number.isFinite(value)) continue;
        if (out === null || value > out) out = value;
    }
    return out;
}

/** 天线父链（最近的在前）：只用于机械挂载推导，不做 RF 遍历。 */
function parentNodes(devices, antenna) {
    const byId = new Map((devices || []).map(device => [device.id, device]));
    const out = [];
    const seen = new Set([antenna.id]);
    let cursor = antenna.parent_id || null;
    while (cursor && !seen.has(cursor)) {
        seen.add(cursor);
        const node = byId.get(cursor);
        if (!node) break;
        out.push(node);
        cursor = node.parent_id || null;
    }
    return out;
}

/** 当前接通天线的最近塔祖先；一塔多天线只会推导出同一台塔。 */
function resolveTower(devices, antenna) {
    if (!antenna) return null;
    return parentNodes(devices, antenna).find(node =>
        String(node.type || '').toLowerCase() === 'tower') || null;
}

function resolveRotator(devices, antenna) {
    if (!antenna) return null;
    return parentNodes(devices, antenna).find(node =>
        String(node.type || '').toLowerCase() === 'rotator') || null;
}

/**
 * 请求头里的席位身份 → 稳定席位键。
 * 认三种写法：S1（新格式）、纯数字 1（内部调用）、旧实时键（BG7TVF-1:1，反查计划表）。
 * 都认不出来时保留原值作为一个不稳定键，避免旧客户端被一刀切断。
 */
function resolveSeat(raw, plan) {
    const value = String(raw === undefined || raw === null ? '' : raw).trim();
    if (!value) return {key: '', no: null};
    const prefixed = /^S(\d{1,2})$/i.exec(value);
    if (prefixed) {
        const no = Number(prefixed[1]);
        if (Number.isInteger(no) && no >= 1 && no <= SEAT_PLAN_MAX) return {key: seatKeyOf(no), no};
    }
    const plain = Number(value);
    if (Number.isInteger(plain) && plain >= 1 && plain <= SEAT_PLAN_MAX) {
        return {key: seatKeyOf(plain), no: plain};
    }
    const mapped = plan && plan.key_to_no ? Number(plan.key_to_no[value]) : NaN;
    if (Number.isInteger(mapped) && mapped >= 1) return {key: seatKeyOf(mapped), no: mapped};
    return {key: value, no: null};
}

/** 席位描述：按计划表（radio_ids 非空）建，placeholders 与未绑定电台不进来。 */
function seatDescriptors(plan) {
    return (plan && Array.isArray(plan.seats) ? plan.seats : [])
        .filter(seat => Array.isArray(seat.radio_ids) && seat.radio_ids.length)
        .map(seat => ({
            key: seatKeyOf(seat.no),
            no: seat.no,
            radio_ids: seat.radio_ids.slice(),
            keys: (seat.keys || []).slice(),
            band: seat.band || '',
            operator: seat.operator || '',
            radio_nr: seat.radio_nr || '',
            station_name: seat.station_name || '',
            computer_name: seat.computer_name || '',
            radio_name: seat.radio_name || ''
        }));
}

/**
 * 席位级链路投影：链路、TX 源、离线门闩、旋转器/塔归属。
 * 只做计算，不写回任何设备配置。
 */
function project(input) {
    const opts = input || {};
    const at = opts.now instanceof Date ? opts.now : new Date(opts.now === undefined ? Date.now() : opts.now);
    const nowMs = at.getTime();
    const timeout = Number.isFinite(Number(opts.heartbeatTimeoutMs))
        ? Number(opts.heartbeatTimeoutMs) : SEAT_HEARTBEAT_TIMEOUT_MS;
    const txTimeout = Number.isFinite(Number(opts.txTimeoutMs))
        ? Number(opts.txTimeoutMs) : timeout;
    const lockMs = Number.isFinite(Number(opts.offlineLockMs))
        ? Number(opts.offlineLockMs) : OFFLINE_LOCK_MS;
    const devices = Array.isArray(opts.devices) ? opts.devices : [];
    const links = Array.isArray(opts.links) ? opts.links : [];
    const selections = opts.selections && typeof opts.selections === 'object' ? opts.selections : {};
    const intent = opts.intentSelections && typeof opts.intentSelections === 'object'
        ? opts.intentSelections : selections;
    const deviceStates = opts.deviceStates && typeof opts.deviceStates === 'object'
        ? opts.deviceStates : {};
    const liveSeats = seatViews(opts.radioStates, nowMs, timeout);
    const byLiveKey = new Map(liveSeats.map(view => [view.seat, view]));
    const plan = seatPlan({
        devices,
        seats: liveSeats,
        now: at,
        heartbeatTimeoutMs: timeout
    });
    const descriptors = seatDescriptors(plan);
    // 一个绑定席位都没有（纯 N1MM 部署 / 电台尚未建节点）：保留旧投影。
    if (!descriptors.length) return legacyProject(input);

    const deviceById = new Map(devices.filter(device => device && device.id)
        .map(device => [device.id, device]));
    const antennas = devices.filter(device => device && device.type === 'antenna');

    for (const desc of descriptors) {
        const radios = desc.radio_ids.map(id => deviceById.get(id)).filter(Boolean);
        const views = desc.keys.map(key => byLiveKey.get(key)).filter(Boolean);
        const udpLast = maxOf(views.map(view => toMs(view.last_seen)));
        const sourceIds = new Set();
        for (const radio of radios) {
            for (const id of rf.txSourceDevices({
                devices, links, selections, startDeviceId: radio.id
            })) sourceIds.add(id);
        }
        const txLast = maxOf([...sourceIds].map(id => lastReportMs(deviceStates[id])));
        const lastEvidence = maxOf([udpLast, txLast]);
        desc.tx_sources = [...sourceIds].sort();
        desc.udp_last = udpLast;
        desc.tx_last = txLast;
        desc.offline_ms = lastEvidence === null ? null : Math.max(0, nowMs - lastEvidence);
        desc.locked = desc.offline_ms !== null && desc.offline_ms > lockMs;
        desc.online = (udpLast !== null && nowMs - udpLast <= timeout) ||
            (txLast !== null && nowMs - txLast <= txTimeout);
        desc.last_seen_ms = udpLast;
        desc.age_ms = udpLast === null ? null : Math.max(0, nowMs - udpLast);

        const reach = new Set();
        const topo = new Set();
        const routed = new Set();
        const confirmed = new Set();
        const hasGraph = radios.length > 0 && links.length > 0;
        /* SO2R：每台电台单独留一份可达/接通集合，后面按各自当前路由分别建链路。 */
        const perRadio = [];
        if (hasGraph) {
            for (const radio of radios) {
                const own = {
                    radio,
                    reach: new Set(),
                    topo: new Set(),
                    routed: new Set(),
                    confirmed: new Set()
                };
                if (desc.band) {
                    for (const hit of rf.reachableAntennas({
                        devices, links, selections, startDeviceId: radio.id, band: desc.band
                    })) {
                        own.reach.add(hit.device.id);
                        reach.add(hit.device.id);
                    }
                }
                for (const hit of rf.reachableAntennas({
                    devices, links, startDeviceId: radio.id, topology: true
                })) {
                    own.topo.add(hit.device.id);
                    topo.add(hit.device.id);
                }
                for (const hit of rf.reachableAntennas({
                    devices, links, selections: intent, startDeviceId: radio.id
                })) {
                    own.routed.add(hit.device.id);
                    routed.add(hit.device.id);
                }
                for (const hit of rf.reachableAntennas({
                    devices, links, selections, startDeviceId: radio.id
                })) {
                    own.confirmed.add(hit.device.id);
                    confirmed.add(hit.device.id);
                }
                perRadio.push(own);
            }
        }
        desc.reach = hasGraph ? reach : null;
        desc.topo = hasGraph ? topo : null;
        desc.routed = hasGraph ? routed : null;
        desc.confirmed = hasGraph ? confirmed : null;

        /* 「切换器之前」的功放：从电台沿 TX 走到切换器/矩阵即停，
         * 越过它之后这段同轴归谁不唯一，不再往功放卡里认领。 */
        const amps = new Set();
        if (hasGraph) {
            for (const radio of radios) {
                for (const id of rf.txSourceDevices({
                    devices, links, selections, startDeviceId: radio.id
                })) {
                    const device = deviceById.get(id);
                    if (!device || String(device.type || '').toLowerCase() !== 'amp') continue;
                    if (!rf.deviceAllowsBand(device, desc.band)) continue;
                    amps.add(id);
                }
            }
        }
        desc.amps = hasGraph ? [...amps].sort((a, b) => String(a).localeCompare(String(b))) : null;

        const sortedIds = set => [...set].sort((a, b) => String(a).localeCompare(String(b)));
        const chain = [];
        const chainSeen = new Set();
        const rotatorIds = [];
        const towerIds = [];
        const cameraIds = [];
        const pushDevice = id => {
            if (!id || chainSeen.has(id)) return;
            chainSeen.add(id);
            const device = deviceById.get(id) || {};
            const type = String(device.type || '').toLowerCase();
            chain.push({
                device_id: id,
                type,
                name: device.name || id,
                role: type === 'radio' ? 'radio'
                    : (type === 'switch' || type === 'matrix') ? 'route' : type
            });
        };
        let primaryId = '';
        /* SO2R：每台电台按自己的当前 route 建一条链路，再按 device id 去重合并。
         * 两台接同一天线时同一批设备只出现一次；共用塔也只留一张卡。 */
        for (const own of perRadio) {
            const antennaId = sortedIds(own.routed)[0] || sortedIds(own.confirmed)[0]
                || sortedIds(own.reach)[0] || '';
            if (!antennaId) continue;
            if (!primaryId) primaryId = antennaId;
            let found = rf.routeToAntenna({
                devices, links, selections: intent,
                startDeviceId: own.radio.id, antennaId
            });
            if (!found.ok) {
                found = rf.routeToAntenna({
                    devices, links, selections,
                    startDeviceId: own.radio.id, antennaId
                });
            }
            if (!found.ok) continue;
            found.device_ids.forEach(pushDevice);
            const antenna = deviceById.get(antennaId);
            if (antenna) {
                const cameraId = antenna.config && antenna.config.camera
                    ? String(antenna.config.camera) : '';
                if (cameraId && !cameraIds.includes(cameraId)) cameraIds.push(cameraId);
                for (const node of parentNodes(devices, antenna)) {
                    const type = String(node.type || '').toLowerCase();
                    if (type !== 'rotator' && type !== 'tower') continue;
                    pushDevice(node.id);
                    const bucket = type === 'rotator' ? rotatorIds : towerIds;
                    if (!bucket.includes(node.id)) bucket.push(node.id);
                }
            }
        }
        desc.chain = chain;
        desc.rotator_ids = rotatorIds;
        desc.tower_ids = towerIds;
        desc.camera_ids = cameraIds;
        desc.primary_antenna_id = primaryId || null;
        desc.rotator = rotatorIds.length ? (deviceById.get(rotatorIds[0]) || null) : null;
        desc.tower = towerIds.length ? (deviceById.get(towerIds[0]) || null) : null;
        desc.camera_id = cameraIds.length ? cameraIds[0] : null;
    }

    const ownersOf = antenna => descriptors.filter(desc => {
        if (!desc.online || desc.locked) return false;
        if (desc.reach) return desc.reach.has(antenna.id);
        const bands = (antenna.bands || []).map(band => String(band).toLowerCase());
        return !!desc.band && bands.includes(desc.band);
    }).map(desc => desc.key);

    const routedOwnersOf = antenna => descriptors.filter(desc =>
        desc.online && !desc.locked && desc.routed && desc.routed.has(antenna.id)).map(desc => desc.key);

    const routedOwnersAll = antenna => descriptors.filter(desc =>
        desc.routed && desc.routed.has(antenna.id)).map(desc => desc.key);

    const antennaViews = antennas.map(antenna => {
        const bands = (antenna.bands || []).map(band => String(band).toLowerCase());
        const owners = ownersOf(antenna);
        const rotator = rotatorAzimuthFor(devices, antenna, opts.rotatorAzimuths || {});
        const actual = rotator.physical === null || rotator.physical === undefined
            ? null
            : actualAzimuth(rotator.physical, antenna.install_offset_deg || 0);
        const colors = {};
        for (const desc of descriptors) colors[desc.key] = colorFor(owners, desc.key);
        const routedBy = routedOwnersOf(antenna);
        const switchColors = {};
        for (const desc of descriptors) switchColors[desc.key] = colorFor(routedBy, desc.key);
        const tower = resolveTower(devices, antenna);
        return {
            id: antenna.id,
            name: antenna.name,
            bands,
            preferred: !!(antenna.config && antenna.config.preferred === true),
            owners,
            color_by_seat: colors,
            routed_by: routedBy,
            routed_by_all: routedOwnersAll(antenna),
            switch_color_by_seat: switchColors,
            rotator_id: rotator.rotator_id,
            tower_id: tower ? tower.id : null,
            camera_id: antenna.config && antenna.config.camera ? String(antenna.config.camera) : null,
            install_offset_deg: antenna.install_offset_deg || 0,
            physical_azimuth: rotator.physical,
            actual_azimuth: actual
        };
    });

    const bySeat = {};
    for (const desc of descriptors) {
        const colors = {};
        const assigned = [];
        for (const antenna of antennaViews) {
            const color = antenna.color_by_seat[desc.key] || 'green';
            colors[antenna.id] = color;
            if (color === 'red') assigned.push(antenna.id);
        }
        const candidates = desc.reach
            ? antennaViews.filter(antenna => desc.reach.has(antenna.id)).map(antenna => antenna.id)
            : (desc.band
                ? antennaViews.filter(antenna => antenna.bands.includes(desc.band)).map(antenna => antenna.id)
                : []);
        const sortIds = set => antennaViews.filter(antenna => set && set.has(antenna.id))
            .map(antenna => antenna.id)
            .sort((a, b) => String(a).localeCompare(String(b)));
        /* 链路上的切换器是否已被回读确认（含「命令后收到心跳」的等价口径）。
         * 设备页已写「回读已确认」时，OP 不能再显示「已回执·未回读」。 */
        const routeIds = (desc.chain || [])
            .filter(item => item.role === 'route').map(item => item.device_id);
        const routeVerified = routeIds.some(id => !!(opts.verifiedSwitches && opts.verifiedSwitches[id]));
        bySeat[desc.key] = {
            seat: desc.key,
            seat_key: desc.key,
            seat_no: desc.no,
            radio_ids: desc.radio_ids.slice(),
            keys: desc.keys.slice(),
            band: desc.band,
            operator: desc.operator,
            radio_nr: desc.radio_nr,
            station_name: desc.station_name,
            computer_name: desc.computer_name,
            radio_name: desc.radio_name,
            online: desc.online,
            offline_ms: desc.offline_ms,
            locked: desc.locked,
            // 兼容旧消费方：last_seen/age_ms 仍按 UDP 心跳口径。
            last_seen: desc.last_seen_ms === null ? null : new Date(desc.last_seen_ms).toISOString(),
            age_ms: desc.age_ms,
            tx_sources: desc.tx_sources,
            source: desc.reach ? 'rf' : 'band-fallback',
            radios: desc.radio_ids.slice(),
            reachable: desc.topo ? sortIds(desc.topo) : [],
            amps: desc.amps,
            chain: desc.chain,
            primary_antenna_id: desc.primary_antenna_id,
            rotator_id: desc.rotator ? desc.rotator.id : null,
            tower_id: desc.tower ? desc.tower.id : null,
            // 双链路：两副天线各自的旋转器/塔都列出来，同一设备只出现一次。
            rotator_ids: (desc.rotator_ids || []).slice(),
            tower_ids: (desc.tower_ids || []).slice(),
            camera_ids: (desc.camera_ids || []).slice(),
            camera_id: desc.camera_id,
            colors,
            ant_switch: desc.topo ? {
                reachable: sortIds(desc.topo),
                routed: sortIds(desc.routed),
                confirmed: sortIds(desc.confirmed),
                /* 这一路经过的切换器/矩阵：界面据此核对回读口位与本次目标是否一致。 */
                route_ids: routeIds.slice(),
                unconfirmed: !!desc.routed && desc.routed.size > 0
                    && (!desc.confirmed || desc.confirmed.size === 0) && !routeVerified,
                /* 未回读时再分一层：设备已按 msg_id 回执（acked）比只有下发命令
                 * 更强，OP 据此常驻显示「已回执·未回读」而不是一闪的提示。 */
                acked: !!desc.routed && desc.routed.size > 0
                    && (!desc.confirmed || desc.confirmed.size === 0) && !routeVerified
                    && ackedOnRoute(opts.deviceStates, routeIds)
            } : null,
            assigned,
            candidates,
            unassigned: !!desc.band && candidates.length === 0,
            ambiguous: !desc.reach && candidates.length > 1
        };
    }

    return {
        heartbeat_timeout_ms: timeout,
        offline_lock_ms: lockMs,
        tx_timeout_ms: txTimeout,
        seats: liveSeats,
        seat_plan: plan,
        antennas: antennaViews,
        by_seat: bySeat
    };
}

/**
 * 席位号归一：只接受 1..SEAT_PLAN_MAX 的整数，其余（含空值、非法）返回 null（未绑定）。
 */
function seatNumber(raw) {
    if (raw === undefined || raw === null || raw === '') return null;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > SEAT_PLAN_MAX) return null;
    return n;
}

/**
 * 席位计划：按电台设备属性里的 seat 编号归组，派生连续的席位列表。
 *
 * 规则（对应需求「席位数根据电台数量生成」）：
 *   - 电台在属性里绑定席位号（config.seat），多台同号 = 共用一席；
 *   - 未绑席位号的电台按「最小未用号」自动新建席位，于是有未绑定电台就多一席；
 *   - 席位只在这些号被电台用到时存在，没电台占用的空号自然消失 = 自动删除空白席位。
 *
 * 每个席位再用既有匹配（seatForRadio：ComputerName/StationName + 电台型号）
 * 找到它对应的实时上报键（live seat 键），任一在线即在线，波段/操作员/电台号取首个有值者。
 *
 * @param {object} input {devices, radioStates?, seats?, now?, heartbeatTimeoutMs?}
 * @returns {{seats: Array, key_to_no: object, radio_to_no: object}}
 */
function seatPlan(input) {
    const opts = input || {};
    const devices = Array.isArray(opts.devices) ? opts.devices : [];
    const at = opts.now instanceof Date ? opts.now : new Date(opts.now === undefined ? Date.now() : opts.now);
    const nowMs = at.getTime();
    const timeout = Number.isFinite(Number(opts.heartbeatTimeoutMs))
        ? Number(opts.heartbeatTimeoutMs) : SEAT_HEARTBEAT_TIMEOUT_MS;
    const liveSeats = Array.isArray(opts.seats)
        ? opts.seats : seatViews(opts.radioStates, nowMs, timeout);
    const liveByKey = new Map(liveSeats.map(view => [view.seat, view]));
    const radios = devices
        .filter(device => device && device.type === 'radio')
        .slice()
        .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')) || String(a.id).localeCompare(String(b.id)));

    const groups = new Map(); // no -> {radio_ids, keys}
    const usedNos = new Set();
    const unbound = [];
    for (const radio of radios) {
        const config = radio.config && typeof radio.config === 'object' ? radio.config : {};
        const no = seatNumber(config.seat);
        if (no === null) {
            unbound.push(radio);
            continue;
        }
        if (!groups.has(no)) groups.set(no, {radio_ids: [], keys: [], placeholder: false});
        const group = groups.get(no);
        group.radio_ids.push(radio.id);
        const key = seatForRadio(radio, liveSeats);
        if (key && !group.keys.includes(key)) group.keys.push(key);
        usedNos.add(no);
    }
    /* 未绑席位号的电台：不写回设备、也不归入任何席位，只按“最小未用号”
     * 留一个空席（有号、无 radio_ids）。OP 只列 radio_ids 非空的席位，
     * 所以空席在画面上不可见；没有未绑定电台时这里自然一个都不生成，
     * 也就等价于“空席自动删除”。 */
    for (const radio of unbound) {
        let no = 1;
        while (usedNos.has(no) && no < SEAT_PLAN_MAX) no++;
        if (usedNos.has(no)) break;
        usedNos.add(no);
        groups.set(no, {radio_ids: [], keys: [], placeholder: true});
    }

    const seats = [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([no, group]) => {
        const views = group.keys.map(key => liveByKey.get(key)).filter(Boolean);
        let band = '';
        let operator = '';
        let radio_nr = '';
        let station_name = '';
        let computer_name = '';
        let radio_name = '';
        let online = false;
        let lastSeenMs = null;
        for (const view of views) {
            if (view.online) online = true;
            if (!band && view.band) band = view.band;
            if (!operator && view.operator) operator = view.operator;
            if (!radio_nr && view.radio_nr) radio_nr = view.radio_nr;
            if (!station_name && view.station_name) station_name = view.station_name;
            if (!computer_name && view.computer_name) computer_name = view.computer_name;
            if (!radio_name && view.radio_name) radio_name = view.radio_name;
            const seen = toMs(view.last_seen);
            if (seen !== null && (lastSeenMs === null || seen > lastSeenMs)) lastSeenMs = seen;
        }
        return {
            no,
            key: seatKeyOf(no),
            placeholder: group.placeholder === true,
            radio_ids: group.radio_ids,
            keys: group.keys,
            online,
            band,
            operator,
            radio_nr,
            station_name,
            computer_name,
            radio_name,
            last_seen: lastSeenMs === null ? null : new Date(lastSeenMs).toISOString(),
            age_ms: lastSeenMs === null ? null : Math.max(0, nowMs - lastSeenMs)
        };
    });

    const keyToNo = {};
    const radioToNo = {};
    for (const seat of seats) {
        for (const key of seat.keys) keyToNo[key] = seat.no;
        for (const id of seat.radio_ids) radioToNo[id] = seat.no;
    }
    return {seats, key_to_no: keyToNo, radio_to_no: radioToNo, heartbeat_timeout_ms: timeout};
}

module.exports = {
    SEAT_HEARTBEAT_TIMEOUT_MS,
    OFFLINE_LOCK_MS,
    UNIDENTIFIED,
    LOGGER_METHODS,
    toMs,
    seatKeyOf,
    resolveSeat,
    resolveTower,
    resolveRotator,
    lastReportMs,
    seatViews,
    seatForRadio,
    seatPlan,
    seatNumber,
    loggerFamily,
    loggerMatches,
    loggerSources,
    colorFor,
    project
};
