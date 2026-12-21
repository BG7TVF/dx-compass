'use strict';

/**
 * 快捷转向预设（按“席位 + 旋转器”分开，存服务端）。
 *
 * 操作员自己填名称与角度：空槽就是空槽，没有内置八方位默认值，
 * 也不会在换机器后凭空恢复一批“看起来能用”的方位。
 *
 * 存在 Node-RED global（settings.js 的 localfilesystem 持久化）：
 * 浏览器清缓存、换机器、页面关掉都不丢；写入仍然只有 POST /api/devices
 * 的 rotator-presets 一个入口。
 */

const STATE_KEY = 'rotatorPresets';
const SEAT_PATTERN = /^[A-Za-z0-9:_-]{1,64}$/;
const ROTATOR_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
const MAX_LABEL = 24;
const SLOT_COUNT = 8;

function text(value, max) {
    return String(value === undefined || value === null ? '' : value).trim().slice(0, max);
}

function normalizeSeat(value) {
    const seat = text(value, 64);
    return SEAT_PATTERN.test(seat) ? seat : '';
}

function normalizeRotator(value) {
    const id = text(value, 64);
    return ROTATOR_PATTERN.test(id) ? id : '';
}

function normalizeAngle(value) {
    const raw = Number(value);
    if (!Number.isFinite(raw)) return null;
    return ((Math.round(raw) % 360) + 360) % 360;
}

/** 一个槽位：null 表示空槽；有名称或角度任一即保留，角度是必填项。 */
function normalizeSlot(raw) {
    if (raw === null || raw === undefined) return null;
    if (typeof raw !== 'object' || Array.isArray(raw)) return null;
    const azimuth = normalizeAngle(raw.azimuth);
    if (azimuth === null) return null;
    return {label: text(raw.label, MAX_LABEL), azimuth};
}

function normalizeSlots(raw) {
    const list = Array.isArray(raw) ? raw.slice(0, SLOT_COUNT) : [];
    const out = [];
    for (let i = 0; i < SLOT_COUNT; i += 1) out.push(normalizeSlot(list[i]));
    return out;
}

function emptyState() {
    return {version: 1, seats: {}};
}

function readState(global) {
    const raw = global && typeof global.get === 'function' ? global.get(STATE_KEY) : null;
    const state = emptyState();
    if (!raw || typeof raw !== 'object' || !raw.seats || typeof raw.seats !== 'object') return state;
    for (const seatKey of Object.keys(raw.seats)) {
        const seat = normalizeSeat(seatKey);
        if (!seat) continue;
        const rotators = raw.seats[seatKey] && typeof raw.seats[seatKey] === 'object'
            ? raw.seats[seatKey] : {};
        const clean = {};
        for (const rotatorKey of Object.keys(rotators)) {
            const id = normalizeRotator(rotatorKey);
            if (!id) continue;
            const entry = rotators[rotatorKey] && typeof rotators[rotatorKey] === 'object'
                ? rotators[rotatorKey] : {};
            clean[id] = {
                presets: normalizeSlots(entry.presets),
                updated_ts: text(entry.updated_ts, 40) || null
            };
        }
        state.seats[seat] = clean;
    }
    return state;
}

function writeState(global, state) {
    if (global && typeof global.set === 'function') global.set(STATE_KEY, state);
    return state;
}

/** 快照形态：{seats: {S1: {rot-1: [slot...]}}}，界面按席位 + 旋转器查表。 */
function view(global) {
    const state = readState(global);
    const seats = {};
    for (const seat of Object.keys(state.seats)) {
        seats[seat] = {};
        for (const rotator of Object.keys(state.seats[seat])) {
            seats[seat][rotator] = state.seats[seat][rotator].presets.slice();
        }
    }
    return {slot_count: SLOT_COUNT, seats};
}

/**
 * 保存某个席位某台旋转器的整排预设。
 * @returns {{ok: boolean, status?: number, error?: string, seat?: string,
 *            rotator_id?: string, presets?: Array}}
 */
function save(global, input, now) {
    const body = input && typeof input === 'object' ? input : {};
    const seat = normalizeSeat(body.seat);
    const rotatorId = normalizeRotator(body.rotator_id);
    if (!seat) return {ok: false, status: 400, error: 'seat-required'};
    if (!rotatorId) return {ok: false, status: 400, error: 'rotator-required'};
    const at = now instanceof Date ? now : new Date(now === undefined ? Date.now() : now);
    const presets = normalizeSlots(body.presets);
    const state = readState(global);
    if (!state.seats[seat]) state.seats[seat] = {};
    state.seats[seat][rotatorId] = {presets, updated_ts: at.toISOString()};
    writeState(global, state);
    return {ok: true, status: 200, seat, rotator_id: rotatorId, presets, updated_ts: at.toISOString()};
}

function reset(global) {
    writeState(global, emptyState());
}

module.exports = {
    STATE_KEY,
    SLOT_COUNT,
    MAX_LABEL,
    normalizeSeat,
    normalizeRotator,
    normalizeSlots,
    readState,
    view,
    save,
    reset
};
