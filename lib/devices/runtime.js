'use strict';

/**
 * 设备运行态（服务端唯一状态源）。
 *
 * 只存内存、只由设备上报驱动：没有上报就是 unknown，绝不从配置或
 * 上一次会话里补一个“看起来合理”的值。服务重启后运行态为空，
 * 设备重新上报前一律 unknown。
 */

const KEY = 'deviceRuntime';
const LEASE_KEY = 'deviceLeases';
const ROUTES_KEY = 'deviceRoutes';
const LEASE_MS = 30000;

function read(global) {
    const value = global && typeof global.get === 'function' ? global.get(KEY) : null;
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function write(global, value) {
    if (global && typeof global.set === 'function') global.set(KEY, value);
}

function toMs(value) {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    const parsed = Date.parse(String(value));
    return Number.isFinite(parsed) ? parsed : null;
}

function clear(global, deviceId) {
    const all = read(global);
    if (!Object.prototype.hasOwnProperty.call(all, deviceId)) return false;
    delete all[deviceId];
    write(global, all);
    return true;
}

/** 最近一次上报（无则为 null）。 */
function stateOf(global, deviceId) {
    return read(global)[deviceId] || null;
}

/**
 * 写入一帧设备上报。整帧替换，不做字段合并：
 * 上报方声明的是当前完整状态，旧值不得残留。
 */
function record(global, deviceId, report, now) {
    const at = now instanceof Date ? now : new Date(now === undefined ? Date.now() : now);
    const atMs = at.getTime();
    const body = report && typeof report === 'object' ? report : {};
    const all = read(global);
    const prev = all[deviceId] || null;

    const entry = {
        device_id: deviceId,
        reported_ts: at.toISOString(),
        reported_ms: atMs,
        last_report: at.toISOString(),
        last_report_ms: atMs,
        seq: Number.isFinite(Number(body.seq)) ? Number(body.seq) : prev ? prev.seq : null,
        online: body.online !== false,
        tower: null,
        azimuth: null,
        // 指令侧状态（目标角、最近发起席位）不随遥测帧重置。
        target_azimuth: prev ? prev.target_azimuth : null,
        last_commander: prev ? prev.last_commander || null : null,
        last_command: prev ? prev.last_command || null : null,
        last_command_id: prev ? prev.last_command_id || null : null,
        last_command_ms: prev ? prev.last_command_ms || null : null,
        // 到位时间戳也属于指令/运动状态，不随遥测帧重置。
        arrived_ms: prev ? prev.arrived_ms || null : null,
        arrived_target: prev ? prev.arrived_target === undefined ? null : prev.arrived_target : null,
        ports: prev ? prev.ports || null : null,
        tower_direction: prev ? prev.tower_direction || null : null,
        port: null,
        moving: body.moving === true,
        motion_started_ms: prev ? prev.motion_started_ms || null : null,
        // 发射判定要用的两个字段：驻波表自带的 tx_active 与正向功率。
        tx_active: typeof body.tx_active === 'boolean' ? body.tx_active : null,
        fwd_power_w: Number.isFinite(Number(body.fwd_power_w)) ? Number(body.fwd_power_w) : null
    };

    if (body.tower && typeof body.tower === 'object') {
        entry.tower = {
            limit_top: typeof body.tower.limit_top === 'boolean' ? body.tower.limit_top : null,
            limit_bottom: typeof body.tower.limit_bottom === 'boolean' ? body.tower.limit_bottom : null,
            moving: body.tower.moving === true || entry.moving
        };
        entry.moving = entry.tower.moving;
        if (entry.moving) {
            if (!entry.motion_started_ms) entry.motion_started_ms = atMs;
        } else {
            entry.motion_started_ms = null;
        }
    }

    if (body.azimuth !== undefined && body.azimuth !== null) {
        const value = Number(body.azimuth);
        if (Number.isFinite(value)) entry.azimuth = ((value % 360) + 360) % 360;
    }
    if (body.target_azimuth !== undefined && body.target_azimuth !== null) {
        const value = Number(body.target_azimuth);
        if (Number.isFinite(value)) entry.target_azimuth = ((value % 360) + 360) % 360;
    }
    if (body.port !== undefined && body.port !== null) entry.port = String(body.port);

    all[deviceId] = entry;
    write(global, all);
    return entry;
}

/** 测试与配置删除时清空。 */
function reset(global) {
    write(global, {});
}

function leaseBook(global) {
    const value = global && typeof global.get === 'function' ? global.get(LEASE_KEY) : null;
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function saveLeases(global, value) {
    if (global && typeof global.set === 'function') global.set(LEASE_KEY, value);
}

function pruneLeases(global, nowMs) {
    const all = leaseBook(global);
    let changed = false;
    for (const id of Object.keys(all)) {
        if (!all[id] || all[id].expires_ms <= nowMs) {
            delete all[id];
            changed = true;
        }
    }
    if (changed) saveLeases(global, all);
    return all;
}

function leaseOf(global, deviceId, nowMs) {
    const all = pruneLeases(global, nowMs);
    return all[deviceId] || null;
}

/**
 * 设备写租约：同一时刻只允许一个席位持有，30 秒无新指令自动释放。
 * 返回 {ok:true, lease} 或 {ok:false, owner}。
 */
function acquireLease(global, deviceId, seat, nowMs, ttlMs) {
    const all = pruneLeases(global, nowMs);
    const held = all[deviceId];
    if (held && held.seat !== seat) return {ok: false, owner: held.seat, expires_ms: held.expires_ms};
    const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : LEASE_MS;
    const lease = {seat, expires_ms: nowMs + ttl};
    all[deviceId] = lease;
    saveLeases(global, all);
    return {ok: true, lease};
}

function releaseLease(global, deviceId) {
    const all = leaseBook(global);
    if (!Object.prototype.hasOwnProperty.call(all, deviceId)) return false;
    delete all[deviceId];
    saveLeases(global, all);
    return true;
}

/**
 * 只交还「本席位自己持有」的租约。
 *
 * 塔的按住是短动作：松手/停止后就该把塔让出来，不能再占满 30 秒，否则邻座
 * 0.5 秒内接手会撞上「被占用」，过几秒又自己好了——就是操作员看到的间歇失败。
 * 带 owner 判断是为了让一条晚到的释放不会顺手清掉刚换手那个席位的租约。
 */
function releaseLeaseIfOwner(global, deviceId, seat) {
    const all = leaseBook(global);
    const held = all[deviceId];
    if (!held || String(held.seat) !== String(seat)) return false;
    delete all[deviceId];
    saveLeases(global, all);
    return true;
}

/** 合并一帧指令状态，不覆盖遥测字段。 */
function updateEntry(global, deviceId, patch, now) {
    const all = read(global);
    const at = now instanceof Date ? now : new Date(now === undefined ? Date.now() : now);
    const prev = all[deviceId] || {
        device_id: deviceId,
        last_report: null,
        last_report_ms: null,
        tower: null,
        azimuth: null,
        target_azimuth: null,
        port: null,
        moving: false,
        motion_started_ms: null
    };
    all[deviceId] = Object.assign({}, prev, patch, {updated_ms: at.getTime()});
    write(global, all);
    return all[deviceId];
}

/**
 * 路由记录：天线 → 谁在什么时候把哪台电台接了过来。
 *
 * 物理通路仍以 RF 连线与切换器选择为准，这里只补一份“这根同轴归谁”的
 * 可追溯记录：接管离线席位时要先把对方改到备用天线，就靠它证明改过。
 */
function readRoutes(global) {
    const value = global && typeof global.get === 'function' ? global.get(ROUTES_KEY) : null;
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function saveRoutes(global, value) {
    if (global && typeof global.set === 'function') global.set(ROUTES_KEY, value);
}

function setRoute(global, antennaId, record) {
    const id = String(antennaId || '').trim();
    if (!id) return null;
    const all = readRoutes(global);
    all[id] = Object.assign({antenna_id: id}, record || {});
    saveRoutes(global, all);
    return all[id];
}

function clearRoute(global, antennaId) {
    const id = String(antennaId || '').trim();
    const all = readRoutes(global);
    if (!id || !Object.prototype.hasOwnProperty.call(all, id)) return false;
    delete all[id];
    saveRoutes(global, all);
    return true;
}

function routes(global) {
    const all = readRoutes(global);
    const out = {};
    for (const id of Object.keys(all)) out[id] = Object.assign({}, all[id]);
    return out;
}

module.exports = {
    KEY,
    LEASE_KEY,
    ROUTES_KEY,
    LEASE_MS,
    readRoutes,
    setRoute,
    clearRoute,
    routes,
    read,
    write,
    toMs,
    clear,
    stateOf,
    record,
    reset,
    leaseBook,
    pruneLeases,
    leaseOf,
    acquireLease,
    releaseLease,
    releaseLeaseIfOwner,
    updateEntry
};
