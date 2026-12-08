'use strict';

/**
 * 比赛画像派生（contest profile）。
 *
 * 设置页不再提供「发射功率 / 竞赛组别 / 功率组别 / 允许模式 / 允许波段 / 多人台角色」
 * 这些手工项。组别由 N1MM+ 报文的 <class ops="…" transmitter="…"> 直接声明（见
 * lib/qsos/n1mm.js 的 parseContestClass）；其余事实来自报文本身——ContactInfo 有
 * band/mode/IsRunQSO/mycall，RadioInfo 有 ComputerName/RadioNr/OpCall/Mode/Freq/
 * IsRunning。这里把这些报文事实累积成画像，供 lib/advice、lib/contest 与前端直接
 * 消费，用户无需也无法手工干预。
 *
 * 派生口径：
 *   功率组别  报文 <class power="…"> 声明的报名功率组：HIGH→HP、LOW→LP、QRP→QRP，
 *             没有声明就是 UNKNOWN。它与可通研判无关，也不由瓦特数反推——
 *             邻台/远方台的 50W 标称假设属于 lib/analysis/paths.js。
 *   允许模式  报文里出现过的模式，归一到规则书词表（CW/SSB/RTTY/DIGI）。
 *   允许波段  报文里出现过的波段（QSO 的 band + 电台 Freq 换算）。
 *   竞赛组别  优先取 <class> 声明的 ops × transmitter：多人×MULTI=MM、
 *             多人×TWO=M2、多人×(ONE|SWITCHING)=MS、单人×TWO=SO2R、
 *             单人×其余=SO1R。没有声明时才退回报文拓扑：mycall 多台=MM；
 *             多操作员且多实例（计算机）=M2；多操作员或 ≥3 台在用电台=MS；
 *             2 台在用电台=SO2R；否则 SO1R。
 *   多人台角色 该席位 QSO 的 IsRunQSO 多数票，其次 RadioInfo.IsRunning；
 *             单操作员组别下恒为 none。
 */

const {normalizeBand, bandOf, BANDS} = require('../radio');
const {normalizeKey, seatKeyFrom} = require('./seat.js');

/** 画像归属的比赛名变化时清空累积，避免把上一场的波段/模式带进下一场。 */
const STATE_KEY = 'contestObserved';
/** 只保留最近 N 个波段/模式/呼号，防止长跑比赛把 global 撑大。 */
const MAX_KEYS = 40;

/* Cabrillo / N1MM 的组别词表。ops 只分单人与多人，发射机数才有区分度：
 * ARRL 系列常见 MULTI-ONE / MULTI-TWO / MULTI-MULTI 这类组合写法，必须先整体
 * 剥掉 MULTI- 前缀，否则 MULTI-ONE 会被误读成 MULTI。 */
function operatorCount(value) {
    const ops = String(value || '').toUpperCase();
    if (/CHECK/.test(ops)) return 'CHECK';
    if (/MULTI/.test(ops)) return 'MULTI';
    if (/SINGLE/.test(ops)) return 'SINGLE';
    return '';
}

function transmitterCount(value) {
    const tx = String(value || '').toUpperCase();
    if (!tx || /^N\s*\/?\s*A$/.test(tx)) return '';
    if (/MULTI-ONE|SINGLE-ONE/.test(tx)) return 'ONE';
    if (/MULTI-TWO|SINGLE-TWO/.test(tx)) return 'TWO';
    if (/MULTI-MULTI/.test(tx)) return 'MULTI';
    if (/SWITCH/.test(tx)) return 'SWITCHING';
    if (/TWO/.test(tx)) return 'TWO';
    if (/ONE/.test(tx)) return 'ONE';
    if (/MULTI/.test(tx)) return 'MULTI';
    return '';
}

/**
 * ops 有时被写成 MULTI-ONE / MULTI-TWO / MULTI-MULTI 这类组合值（Cabrillo 的
 * <category-multi> 口径），transmitter 缺字段时从这里补发射机数。
 * 只认组合写法，不能直接复用 transmitterCount：否则 MULTI-OP 会被尾部的
 * /MULTI/ 误读成多发射机。
 */
function transmitterFromCombined(value) {
    const combined = String(value || '').toUpperCase();
    if (/MULTI-ONE|SINGLE-ONE/.test(combined)) return 'ONE';
    if (/MULTI-TWO|SINGLE-TWO/.test(combined)) return 'TWO';
    if (/MULTI-MULTI/.test(combined)) return 'MULTI';
    return '';
}

/**
 * 报文声明的组别：<class ops="…" transmitter="…">。这是台站报名时填的类别，
 * 优先级高于拓扑推断；组合不明确时返回空串，交回拓扑推断。
 */
function categoryFromDeclared(declared) {
    if (!declared) return '';
    const ops = operatorCount(declared.ops);
    const tx = transmitterCount(declared.transmitter) || transmitterFromCombined(declared.ops);
    if (!ops || ops === 'CHECK') return '';
    if (ops === 'MULTI') {
        if (tx === 'MULTI') return 'MM';
        if (tx === 'TWO') return 'M2';
        if (tx === 'ONE' || tx === 'SWITCHING') return 'MS';
        return '';
    }
    if (tx === 'TWO') return 'SO2R';
    if (!tx || tx === 'ONE' || tx === 'SWITCHING') return 'SO1R';
    return '';
}
/** 席位判定组别时只看仍在用的电台（RadioInfo 至少每 10 秒一发，见官方规范）。 */
const SEAT_FRESH_MS = 10 * 60 * 1000;

/** N1MM 的 logging mode → 规则书词表（与 op-page 的 modeFamily 同一口径）。 */
function modeFamily(value) {
    const mode = String(value || '').trim().toUpperCase();
    if (!mode) return '';
    if (/\bCW\b/.test(mode)) return 'CW';
    if (/\b(SSB|USB|LSB|AM|FM|PHONE)\b/.test(mode)) return 'SSB';
    if (/\bRTTY\b/.test(mode)) return 'RTTY';
    if (/FT8|FT4|PSK|JT65|JT9|JS8|MFSK|OLIVIA|CONTESTIA|DOMINO|HELL|THOR|THROB|DIGI|DATA/.test(mode)) return 'DIGI';
    return '';
}

/**
 * 功率组别：<class power="…">，即台站报名时选的功率组（HP/LP/QRP）。
 * 这是独立的一项报名类别，不由发射瓦特数反推：报文里的瓦特数（可通研判用的
 * 50W 标称）说的是邻台与远方台，不是本台报名组别。
 * Cabrillo 的 A/B/C 分档一并认：A≤5W=QRP、B≤50W=LP、C≤500W=HP。
 */
function powerClassFromDeclared(declared) {
    const raw = String((declared && declared.power) || '').toUpperCase().trim();
    if (!raw || raw === 'N/A') return 'UNKNOWN';
    if (/^(HIGH|HI|HP|QRO|FULL|C)$/.test(raw)) return 'HP';
    if (/^(LOW|LO|LP|B)$/.test(raw)) return 'LP';
    if (/^(QRP|A|Q)$/.test(raw)) return 'QRP';
    return 'UNKNOWN';
}

/** 波段按频率从低到高排（160m→70cm），与频段表同序。 */
const BAND_ORDER = (() => {
    const seen = new Set();
    const out = [];
    for (const b of BANDS) {
        if (!seen.has(b[2])) {
            seen.add(b[2]);
            out.push(b[2]);
        }
    }
    return out;
})();

function sortBands(set) {
    const list = [...set].filter(Boolean);
    return list.sort((a, b) => {
        const ia = BAND_ORDER.indexOf(a);
        const ib = BAND_ORDER.indexOf(b);
        if (ia < 0 && ib < 0) return String(a).localeCompare(String(b));
        if (ia < 0) return 1;
        if (ib < 0) return -1;
        return ia - ib;
    });
}

/** 频率（kHz）→ 米波名。bandOf 认频段表，normalizeBand 兜住表外的写法。 */
function bandFromFreq(freqKhz) {
    const f = Number(freqKhz);
    if (!isFinite(f) || f <= 0) return '';
    return bandOf(f) || normalizeBand(f) || '';
}

function num(value) {
    const n = Number(value);
    return isFinite(n) ? n : 0;
}

function ms(value, fallback) {
    const t = Date.parse(String(value || ''));
    return isNaN(t) ? fallback : t;
}

/* 空桶：updatedAt 只有在真正收到报文后才写值，
 * 否则 profile() 每被调用一次就会刷新一次时间戳，派生画像不再是状态的纯函数。 */
function empty() {
    return {
        contest: '',
        updatedAt: '',
        bands: {},
        modes: {},
        mycalls: {},
        operators: {},
        computers: {},
        seats: {},
        // 报文声明的 <class>；一场比赛内不变，所以不做新鲜度过滤，只随比赛/重置清空。
        declared: null
    };
}

function current(global) {
    const raw = global && typeof global.get === 'function' ? global.get(STATE_KEY) : null;
    if (!raw || typeof raw !== 'object' || !raw.bands) return empty();
    return raw;
}

/** 记录一个键的最后出现时间，并按 MAX_KEYS 截断最旧的。 */
function note(store, key, atIso) {
    if (!key) return;
    store[key] = atIso;
    const keys = Object.keys(store);
    if (keys.length <= MAX_KEYS) return;
    keys.sort((a, b) => String(store[a] || '').localeCompare(String(store[b] || '')));
    while (keys.length > MAX_KEYS) delete store[keys.shift()];
}

/**
 * 席位键必须与 global.radioStates 的键一致，否则画像里的席位与电台对不上。
 * 优先用事件自带的 seat；ContactInfo 常常不带 RadioNr，此时若该实例只有一个
 * 已知电台席位，就归到那个席位，避免误写成 INSTANCE:1。
 */
function seatKeyFor(global, event, nowMs) {
    if (event.seat) return event.seat;
    const instance = event.instance || event.computerName || '';
    if (event.radioNr) return seatKeyFrom(instance, event.radioNr);
    const radios = (global && global.get('radioStates')) || {};
    const base = normalizeKey(instance) || 'LOCAL';
    const owned = Object.keys(radios).filter(key => {
        if (key.split(':')[0] !== base) return false;
        const r = radios[key] || {};
        return ms(r.ts, 0) >= nowMs - SEAT_FRESH_MS;
    });
    if (owned.length === 1) return owned[0];
    return seatKeyFrom(instance, '');
}

function touchSeat(state, key, atIso, fields) {
    let seat = state.seats[key];
    if (!seat || typeof seat !== 'object') {
        seat = {instance: '', radioNr: '', run: 0, sp: 0, ts: atIso};
        state.seats[key] = seat;
    }
    seat.ts = atIso;
    if (fields && fields.instance) seat.instance = normalizeKey(fields.instance);
    if (fields && fields.radioNr) seat.radioNr = normalizeKey(fields.radioNr);
    return seat;
}

/**
 * 观察一条报文。kind 由调用方给（'qso' | 'radio'），event 是 n1mm 解析结果。
 * 只做累积，不判定；判定统一在 profile() 里做，便于测试与回放。
 */
function observe(global, event, at, kind) {
    if (!global || typeof global.get !== 'function' || typeof global.set !== 'function') return null;
    if (!event || typeof event !== 'object') return null;
    const when = at instanceof Date ? at : new Date(at || Date.now());
    const atIso = when.toISOString();
    const want = kind || event.type;
    if (want !== 'qso' && want !== 'radio') return null;

    const state = current(global);
    // 报文里带比赛名的一律取比赛名（ContactInfo 是 contestname，RadioInfo 没有该字段）。
    const contest = String(event.contest || '').trim();
    // 比赛名变了就重新开始（未挂比赛名时保持同一个累积桶）。
    if (contest && state.contest && contest !== state.contest) Object.assign(state, empty());
    if (contest) state.contest = contest;

    const instance = event.instance || event.computerName || '';
    const key = seatKeyFor(global, event, when.getTime());
    const seat = touchSeat(state, key, atIso, {instance, radioNr: event.radioNr});

    if (want === 'qso') {
        const band = normalizeBand(event.band) || bandFromFreq(event.freqKhz);
        note(state.bands, band, atIso);
        note(state.modes, modeFamily(event.mode), atIso);
        note(state.mycalls, normalizeKey(event.mycall), atIso);
        note(state.operators, normalizeKey(event.operator), atIso);
        note(state.computers, normalizeKey(instance), atIso);
        if (Number(event.isRun) === 1) seat.run += 1; else seat.sp += 1;
    } else {
        // RadioInfo 的 Freq 是接收频率（kHz），发射频率在 TXFreq，两者任取其一换算波段。
        note(state.bands, bandFromFreq(event.freqKhz || event.txFreqKhz), atIso);
        note(state.modes, modeFamily(event.mode), atIso);
        note(state.operators, normalizeKey(event.opCall), atIso);
        // 计算机身份统一用 instance（席位前缀），不掺 ComputerName，否则同一台机被数两次。
        note(state.computers, normalizeKey(instance), atIso);
        if (event.opCall) seat.operator = normalizeKey(event.opCall);
    }

    state.updatedAt = atIso;
    global.set(STATE_KEY, state);
    return state;
}

/**
 * 记录报文声明的竞赛类别（n1mm.parseContestClass 的结果）。
 * 组别声明属于整场比赛的事实，不像波段/模式那样需要按新鲜度衰减，
 * 因此只在收到新的 <class> 时覆盖，比赛名变化或 reset 时清空。
 */
function observeClass(global, declared, at) {
    if (!global || typeof global.get !== 'function' || typeof global.set !== 'function') return null;
    if (!declared || (!declared.ops && !declared.transmitter)) return null;
    // 组别与功率组别只要能判出任意一项就值得记下来。
    if (!categoryFromDeclared(declared) && powerClassFromDeclared(declared) === 'UNKNOWN') return null;
    const when = at instanceof Date ? at : new Date(at || Date.now());
    const atIso = when.toISOString();
    const state = current(global);
    state.declared = Object.assign({}, declared, {at: atIso});
    state.updatedAt = atIso;
    global.set(STATE_KEY, state);
    return state;
}

/** 取最近 SEAT_FRESH_MS 内出现过的键。 */
function recentKeys(store, cutoff) {
    return Object.keys(store || {}).filter(key => ms(store[key], 0) >= cutoff);
}

/** 只算「仍在用」的席位：有 QSO 证据，或 RadioInfo 仍在刷新。 */
function activeSeats(state, radios, cutoff) {
    const fromPackets = Object.keys(state.seats || {}).filter(key => ms(state.seats[key].ts, 0) >= cutoff);
    const live = Object.keys(radios || {});
    const withEvidence = fromPackets.filter(key => {
        const seat = state.seats[key];
        return seat && (num(seat.run) + num(seat.sp)) > 0;
    });
    if (withEvidence.length) return withEvidence;
    if (live.length) return live;
    return fromPackets;
}

/**
 * 生成画像。pure：只读 global，不写。
 * @returns {{category:string, powerClass:string, modes:string, bands:string[],
 *            msRole:string, seatRoles:Object, evidence:Object}}
 */
function profile(global, at) {
    const when = at instanceof Date ? at : new Date(at || Date.now());
    const cutoff = when.getTime() - SEAT_FRESH_MS;
    const stored = (global && global.get('radioStates')) || {};
    const sessions = (global && global.get('operatorSessions')) || {};
    const state = current(global);
    const seats = state.seats || {};

    /* radioStates 只增不删（掉线机器会留下旧键），判定拓扑前必须先按时间过滤，
     * 否则上一场或已下线的电台会把组别误判成 MS/M2。 */
    const radios = {};
    Object.keys(stored).forEach(key => {
        const r = stored[key];
        if (r && typeof r === 'object' && ms(r.ts, 0) >= cutoff) radios[key] = r;
    });

    // 波段/模式：累积桶 + 当前电台快照（重启后桶是空的，靠 RadioInfo 立刻补回）。
    const bands = new Set(recentKeys(state.bands, cutoff));
    const modes = new Set(recentKeys(state.modes, cutoff));
    const operators = new Set(recentKeys(state.operators, cutoff));
    const mycalls = new Set(recentKeys(state.mycalls, cutoff));
    const computers = new Set(recentKeys(state.computers, cutoff));
    Object.keys(radios).forEach(key => {
        const r = radios[key];
        const band = bandFromFreq(r.freqKhz || r.txFreqKhz);
        if (band) bands.add(band);
        const family = modeFamily(r.mode);
        if (family) modes.add(family);
        if (r.opCall) operators.add(normalizeKey(r.opCall));
        if (r.instance) computers.add(normalizeKey(r.instance));
    });
    Object.keys(sessions).forEach(key => {
        const op = normalizeKey((sessions[key] || {}).operator);
        if (op) operators.add(op);
    });
    bands.delete('');
    modes.delete('');

    const used = activeSeats(state, radios, cutoff);
    const opCount = Math.max(operators.size, 1);
    const computerCount = Math.max(computers.size, 1);
    const multiCall = mycalls.size >= 2;

    // 报文声明的 <class ops transmitter> 优先于拓扑推断。
    const declared = state.declared || null;
    const declaredCategory = categoryFromDeclared(declared);

    let category = 'SO1R';
    let source = 'default';
    if (declaredCategory) {
        category = declaredCategory;
        source = 'class';
    } else if (multiCall) {
        category = 'MM';
        source = 'packets';
    } else if (used.length || operators.size || computers.size) {
        source = 'packets';
        if (opCount >= 2 && computerCount >= 2) category = 'M2';
        else if (opCount >= 2 || used.length >= 3) category = 'MS';
        else if (used.length === 2) category = 'SO2R';
    }

    const seatRoles = {};
    Object.keys(seats).forEach(key => {
        const seat = seats[key] || {};
        const radio = radios[key] || {};
        let role = 'none';
        if (category === 'MS' || category === 'M2' || category === 'MM') {
            const run = num(seat.run);
            const sp = num(seat.sp);
            if (run + sp > 0) role = run >= sp ? 'run' : 'mult';
            else if (typeof radio.isRunning === 'boolean') role = radio.isRunning ? 'run' : 'mult';
            else role = 'run';
        }
        seatRoles[key] = role;
    });
    // 本台角色取最近一次 RadioInfo 更新的那个席位；没有电台证据时按组别给默认。
    const latest = (global && global.get('radioState')) || null;
    const primary = latest && latest.seat ? latest.seat : Object.keys(radios)[0];
    const msRole = seatRoles[primary] || (category === 'SO1R' || category === 'SO2R' ? 'none' : 'run');

    return {
        powerClass: powerClassFromDeclared(declared),
        category,
        categorySource: source,
        contestModes: ['CW', 'SSB', 'RTTY', 'DIGI'].filter(m => modes.has(m)).join(', '),
        contestBands: sortBands(bands).join(', '),
        msRole,
        seatRoles,
        evidence: {
            contest: state.contest || '',
            seats: used,
            operators: [...operators],
            computers: [...computers],
            mycalls: [...mycalls],
            updatedAt: state.updatedAt || ''
        }
    };
}

module.exports = {
    powerClassFromDeclared,
    categoryFromDeclared,
    observe,
    observeClass,
    profile
};
