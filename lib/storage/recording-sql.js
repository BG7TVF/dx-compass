'use strict';

const {esc, num} = require('./sql.js');

function insert(s) {
    return `INSERT INTO recording_spots (date, time, call, de, band, freq, mode, detail, snr, signal, distance_km, comment) VALUES (${esc(s.date)}, ${esc(s.time)}, ${esc(s.monitored_call)}, ${esc(s.de)}, ${esc(s.band)}, ${num(s.freq)}, ${esc(s.mode)}, ${esc(s.detail)}, ${num(s.snr)}, ${esc(s.signal)}, ${num(s.distance_km)}, ${esc(s.comment)});`;
}

function query(call, rawLimit) {
    const limit = parseInt(rawLimit) || 1000;
    let sql = 'SELECT * FROM recording_spots';
    if (call) sql += ' WHERE call = ' + esc(String(call).toUpperCase());
    return sql + ' ORDER BY id DESC LIMIT ' + limit;
}

function purge(rawMonths) {
    const months = parseInt(rawMonths, 10);
    const value = Number.isFinite(months) && months > 0 ? Math.min(months, 120) : 2;
    return "DELETE FROM recording_spots WHERE date < date('now', '-" + value + " months');";
}

function clear() {
    return 'DELETE FROM recording_spots;';
}

/**
 * 录制运行时状态（是否在录、手动/定时、定时窗口）落库成单行。
 * 只存一份快照，重启时读回来恢复，不参与录制明细查询。
 */
function stateUpsert(rec) {
    const r = rec || {};
    const schedule = r.schedule
        ? JSON.stringify({start: r.schedule.start, end: r.schedule.end, repeat: r.schedule.repeat || null})
        : null;
    return 'INSERT OR REPLACE INTO recording_state (id, active, manual, started_at, schedule, updated_at) VALUES (1, ' +
        (r.active ? 1 : 0) + ', ' + (r.manual ? 1 : 0) + ', ' + esc(r.startedAt) + ', ' +
        esc(schedule) + ', ' + esc(new Date().toISOString()) + ');';
}

function stateQuery() {
    return 'SELECT active, manual, started_at, schedule FROM recording_state WHERE id = 1;';
}

/** 恢复出厂：状态快照一并清空，否则重启后又会把旧的录制计划读回来。 */
function clearState() {
    return 'DELETE FROM recording_state;';
}

module.exports = {insert, query, purge, clear, stateUpsert, stateQuery, clearState};
