'use strict';

const n1mm = require('./n1mm.js');
const storage = require('../storage');
const seatIdentity = require('./seat-identity.js');
const n1mmLog = require('./n1mm-log.js');
const derive = require('./derive.js');
const {saveRadioState, saveScore, placeholderSync} = require('./service.js');

const KIND_LABELS = {qso: 'ContactInfo', delete: 'ContactDelete', radio: 'RadioInfo',
    score: 'Score', class: 'Class'};

/** HTTP relay 收到的报文也进近期缓冲；原始体原样保留（对象转 JSON）。 */
function recordPacket(payload, result, at, meta) {
    const event = result && result.event ? result.event : {};
    try {
        n1mmLog.record({
            at,
            ip: meta && meta.ip,
            port: meta && meta.port,
            kind: KIND_LABELS[result && result.kind] || 'unrecognized',
            raw: payload,
            fields: {
                computerName: event.computerName,
                radioName: event.radioName,
                radioNr: event.radioNr,
                call: event.call,
                stationName: event.stationName,
                opCall: event.opCall,
                contest: event.contest
            }
        });
    } catch (error) {
        // 留存失败不影响入库。
    }
}

const TOKEN_HEADER = 'x-dx-token';
const MAX_TOKEN_LEN = 200;

function headerValue(headers, name) {
    const h = headers || {};
    const want = String(name).toLowerCase();
    for (const key of Object.keys(h)) {
        if (String(key).toLowerCase() === want) return String(h[key] === undefined || h[key] === null ? '' : h[key]);
    }
    return '';
}

/** HTTP relay 的令牌：优先 X-DX-Token 头，其次 ?token=。 */
function tokenFrom(req) {
    const q = (req && req.query) || {};
    return headerValue(req && req.headers, TOKEN_HEADER) || String(q.token || '');
}

/** 定长比较，避免按字符提前返回泄露令牌长度。 */
function authorized(given, expected) {
    const a = String(given === undefined || given === null ? '' : given);
    const b = String(expected === undefined || expected === null ? '' : expected);
    if (!b || !a || a.length > MAX_TOKEN_LEN || b.length > MAX_TOKEN_LEN) return false;
    let diff = a.length ^ b.length;
    for (let i = 0; i < b.length; i++) {
        diff |= (a.charCodeAt(i) || 0) ^ b.charCodeAt(i);
    }
    return diff === 0;
}

/**
 * 归一化 + 落库 SQL。UDP 与 HTTP 都调用这一个函数。
 * 电台/分数同时写内存状态，前端与规则引擎无需等到下一次轮询。
 * meta 用于实例身份：{station, ip}。
 */
function ingest(global, payload, now, meta) {
    const at = now || new Date();
    const input = Object.assign({}, meta || {});
    // 解析层只拿到报文；席位判定统一走识别链，避免 UDP / HTTP 两套规则。
    if (typeof input.resolveSeat !== 'function') {
        input.resolveSeat = fields => seatIdentity.resolveSeat(global, fields, at);
    }
    const result = n1mm.normalize(payload, at, input);
    recordPacket(payload, result, at, input);
    // 报文自带 <class> 时，先记下声明的组别（整场比赛有效，优先于拓扑推断）。
    if (result.contestClass) derive.observeClass(global, result.contestClass, at);
    if (result.kind === 'qso') {
        // 组别/波段/模式/角色一律从报文派生，设置页不再提供这些手工项。
        derive.observe(global, result.event, at, 'qso');
        return {ok: true, kind: 'qso', event: result.event,
            sql: placeholderSync(global, storage.qso.upsert(result.event))};
    }
    if (result.kind === 'delete') {
        const removed = result.event;
        return {
            ok: true,
            kind: 'delete',
            event: removed.qso,
            sql: placeholderSync(global, storage.qso.remove(removed.id, removed.call, removed.timestamp))
        };
    }
    if (result.kind === 'radio') {
        const radio = saveRadioState(global, result.event);
        derive.observe(global, radio, at, 'radio');
        return {
            ok: true,
            kind: 'radio',
            event: radio,
            sql: storage.n1mm.radioUpsert(radio),
            sessionSql: storage.n1mm.sessionInsert(radio)
        };
    }
    if (result.kind === 'score') {
        const score = saveScore(global, payload, at);
        return {ok: true, kind: 'score', event: score,
            sql: placeholderSync(global, storage.n1mm.scoreUpsert(score))};
    }
    if (result.kind === 'class') {
        // 组别声明包本身不落库，返回无害的空查询让 relay 正常回执。
        return {ok: true, kind: 'class', event: result.event, sql: 'SELECT 1;'};
    }
    return {ok: false, statusCode: 400, error: result.error || 'unrecognized-packet'};
}

/** 重启后把落库的电台/分数恢复到 global（已有实时状态时不覆盖）。 */
function restore(global, rows) {
    const list = Array.isArray(rows) ? rows : [];
    const radios = {};
    let score = null;
    const opHistory = [];
    const latestSession = {};
    for (const row of list) {
        if (!row || typeof row !== 'object') continue;
        if (row.kind === 'radio') {
            const seat = row.id || 'LOCAL:1';
            radios[seat] = {
                type: 'radio',
                ts: row.ts,
                seat,
                instance: row.instance || '',
                radioNr: row.radio_nr || '1',
                freqKhz: row.freq_khz === null ? null : Number(row.freq_khz),
                txFreqKhz: row.tx_freq_khz === null ? null : Number(row.tx_freq_khz),
                mode: row.mode || '',
                isRunning: !!row.is_running,
                isTransmitting: !!row.is_transmitting,
                isSplit: !!row.is_split,
                opCall: row.op_call || '',
                radioName: row.radio_name || '',
                stationName: row.station_name || '',
                functionKeyCaption: row.function_key_caption || '',
                source: row.source || ''
            };
        } else if (row.kind === 'score') {
            score = {
                type: 'score',
                ts: row.ts,
                contest: row.contest || '',
                qsos: Number(row.qsos) || 0,
                mults: Number(row.mults) || 0,
                points: Number(row.points) || 0,
                score: Number(row.score) || 0,
                source: row.source || ''
            };
        } else if (row.kind === 'operator') {
            // 操作员轮换历史：重建“谁在何时值守哪席”的记录列表与每席当前操作员。
            const seatKey = row.id || '';
            const operator = String(row.op_call || '').trim().toUpperCase();
            if (!seatKey || !operator) continue;
            opHistory.push({seat: seatKey, operator, radio_nr: row.radio_nr || '', start_ts: row.ts || null});
            const prev = latestSession[seatKey];
            if (!prev || String(prev.startTs || '') < String(row.ts || '')) {
                latestSession[seatKey] = {seat: seatKey, operator, radioNr: row.radio_nr || '', startTs: row.ts || null};
            }
        }
    }

    let changed = false;
    const current = global.get('radioStates');
    if (!current || !Object.keys(current).length) {
        const keys = Object.keys(radios);
        if (keys.length) {
            keys.sort();
            global.set('radioStates', radios);
            global.set('radioState', radios[keys[0]]);
            changed = true;
        }
    }
    if (score && !global.get('scoreState')) {
        global.set('scoreState', score);
        changed = true;
    }
    if (score && score.contest) global.set('lastContest', String(score.contest).trim());
    // 操作员记录列表：与内存已累积历史合并、按开始时间去重，环形保留最新 200 条。
    if (opHistory.length) {
        const merged = [...opHistory, ...(global.get('operatorHistory') || [])];
        const seen = new Set();
        const dedup = [];
        for (let i = merged.length - 1; i >= 0; i--) {
            const item = merged[i];
            const sig = `${item.seat}|${item.operator}|${item.start_ts}`;
            if (seen.has(sig)) continue;
            seen.add(sig);
            dedup.unshift(item);
        }
        while (dedup.length > 200) dedup.shift();
        global.set('operatorHistory', dedup);
    }
    if (Object.keys(latestSession).length) {
        const sessions = global.get('operatorSessions') || {};
        let touched = false;
        for (const key of Object.keys(latestSession)) {
            if (!sessions[key]) {
                sessions[key] = latestSession[key];
                touched = true;
            }
        }
        if (touched) global.set('operatorSessions', sessions);
    }
    return changed;
}

module.exports = {TOKEN_HEADER, headerValue, tokenFrom, authorized, ingest, restore};
