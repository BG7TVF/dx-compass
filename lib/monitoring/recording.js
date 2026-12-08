'use strict';

const {runtime} = require('../settings/service.js');

function emptyState() {
    return {active: false, manual: false, startedAt: null, schedule: null};
}

function status(global) {
    return global.get('recording') || emptyState();
}

function control(global, body, now = new Date()) {
    body = body || {};
    const rec = global.get('recording') || emptyState();
    const fmt = s => /^\d{1,2}-\d{1,2}\s+\d{1,2}:\d{1,2}$/.test(String(s || '').trim());
    if (body.action === 'start') {
        rec.active = true;
        rec.manual = true;
        rec.startedAt = now.toISOString();
    } else if (body.action === 'stop') {
        rec.active = false;
        rec.manual = false;
        rec.schedule = null;
    } else if (body.action === 'schedule') {
        if (!fmt(body.start) || !fmt(body.end)) {
            return {statusCode: 400,
                payload: {success: false, error: 'start/end must be "MM-DD HH:mm" (UTC)'}};
        }
        rec.schedule = {start: String(body.start).trim(), end: String(body.end).trim()};
        if (['once', 'daily', 'weekly'].includes(body.repeat)) rec.schedule.repeat = body.repeat;
    } else if (body.action === 'unschedule') {
        rec.schedule = null;
    } else {
        return {statusCode: 400, payload: {success: false, error: 'unknown action'}};
    }
    global.set('recording', rec);
    return {payload: {success: true, recording: rec}, recording: rec};
}

function tick(global, now = new Date()) {
    const rec = global.get('recording') || emptyState();
    /* 快照用于判断本次 tick 是否真的改了状态：只有变化才落库，避免每 30 秒
     * 都往 recording_state 写一行同样的内容。 */
    const before = JSON.stringify(rec);
    const finish = warnings => ({warnings, changed: JSON.stringify(rec) !== before, recording: rec});
    if (!rec.schedule) return finish([]);
    const parse = s => {
        const m = String(s).match(/^(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{1,2})$/);
        if (!m) return null;
        return new Date(Date.UTC(now.getUTCFullYear(), +m[1] - 1, +m[2], +m[3], +m[4]));
    };
    const format = date => {
        const pad = n => String(n).padStart(2, '0');
        return `${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ` +
            `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
    };
    let start = parse(rec.schedule.start);
    let end = parse(rec.schedule.end);
    const warnings = [];
    if (!start || !end) {
        rec.schedule = null;
        global.set('recording', rec);
        return finish(warnings);
    }
    if (end <= start) end = new Date(end.getTime() + 365 * 86400000);

    const repeat = rec.schedule.repeat || runtime(global).recordingRepeat;
    const step = repeat === 'daily' ? 86400000 : repeat === 'weekly' ? 7 * 86400000 : 0;
    const roll = () => {
        if (!step) return false;
        const jumps = Math.floor((now.getTime() - end.getTime()) / step) + 1;
        if (jumps < 1) return false;
        start = new Date(start.getTime() + jumps * step);
        end = new Date(end.getTime() + jumps * step);
        rec.schedule.start = format(start);
        rec.schedule.end = format(end);
        return true;
    };

    if (!rec.active) {
        if (now >= end) roll();
        if (now >= start && now < end) {
            rec.active = true;
            rec.manual = false;
            rec.startedAt = now.toISOString();
            warnings.push('Recording started (scheduled)');
        } else if (!step && now >= end) {
            rec.schedule = null;
        }
    } else if (!rec.manual) {
        if (now >= end) {
            rec.active = false;
            warnings.push('Recording stopped (scheduled end)');
            if (!roll()) rec.schedule = null;
        }
    } else if (now >= end) {
        /* a manual session never auto-stops, but the next window must stay valid */
        roll();
    }
    global.set('recording', rec);
    return finish(warnings);
}

/**
 * 重启恢复：把 recording_state 的单行快照读回 global.recording。
 * 与 QSO/电台状态一致，已有实时状态时不覆盖。
 */
function restore(global, rows) {
    if (global.get('recording')) return false;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row || typeof row !== 'object') return false;
    let schedule = null;
    try {
        const parsed = row.schedule ? JSON.parse(row.schedule) : null;
        if (parsed && parsed.start && parsed.end) {
            schedule = {start: String(parsed.start), end: String(parsed.end)};
            if (['once', 'daily', 'weekly'].includes(parsed.repeat)) schedule.repeat = parsed.repeat;
        }
    } catch (e) {
        schedule = null;
    }
    global.set('recording', {
        active: Number(row.active) === 1,
        manual: Number(row.manual) === 1,
        startedAt: row.started_at || null,
        schedule
    });
    return true;
}

function shouldRecord(global) {
    const rec = global.get('recording');
    return !!(rec && rec.active);
}

function prepareSpot(s, rec) {
    if (!rec || !rec.active) return null;
    if (!s || !s.timestamp) return null;
    const iso = new Date(s.timestamp).toISOString();
    const date = iso.substring(0, 10);
    const time = iso.substring(11, 19);
    let detail = null;
    const comment = String(s.comment || '');
    if (s.mode === 'CW') {
        const m = comment.match(/(\d+)\s*WPM/i);
        if (m) detail = m[1] + ' WPM';
    } else if (s.mode === 'DIGI') {
        const m = comment.toUpperCase().match(/CONTESTIA|DOMINO|OLIVIA|THROB|MFSK\d*|FT8|FT4|RTTY|PSK\d+|JT65|JT9|JS8|HELL|THOR/);
        if (m) detail = m[0];
    }
    return {...s, date, time, detail};
}

module.exports = {emptyState, status, control, tick, restore, shouldRecord, prepareSpot};
