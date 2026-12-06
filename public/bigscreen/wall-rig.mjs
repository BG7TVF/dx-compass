/* 设备动态：席位铭牌与波段占用。
 *
 * 这一栏回答观众两个问题——「此刻谁在打」和「谁占着哪个波段」。
 * 天线归属与天线指向随 Leaflet 平面地图一起下线：3D 地球只画通联本身，
 * 天线信息在观众眼里不如一张干净的占用带有用。
 * 所有涉及席位的颜色都来自 wall-cards 的 SEAT_COLORS：同一个席位在席位卡、
 * 波段占用格、QSO 流水和地球弧线上永远是同一个颜色。这里不存在
 * 「本席 / 他席」的区分，观众墙没有“我”的视角。 */

import {HF_BANDS, bandOf, normalizeBand, seatColor, seatMark, tr, trimRows} from './wall-cards.mjs';
import {t} from './wall-i18n.mjs';

const esc = value => String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/* normalizeKey 与 lib/qsos/seat.js 保持一致：大写、去首尾空白、竖线与冒号
 * 换成下划线、连续空白压成一个空格、最长 64。席位键 = STATION:NR。 */
function normalizeKey(value) {
    return String(value === undefined || value === null ? '' : value)
        .trim()
        .toUpperCase()
        .replace(/[|:]/g, '_')
        .replace(/\s+/g, ' ')
        .slice(0, 64);
}

function seatKey(station, radioNr) {
    /* 必须再过一遍 normalizeKey：席位计划表里的键也是规范化后的形态（冒号被
     * 换成下划线）。这里若留着一个字面冒号，流水表就永远对不上席位，观众看到的
     * 席位列会整屏是破折号。 */
    return normalizeKey((normalizeKey(station) || 'LOCAL') + ':' + (normalizeKey(radioNr) || '1'));
}

function seatNumber(seat) {
    return Number(String(seat === undefined || seat === null ? '' : seat).replace(/\D/g, '')) || 0;
}

/* 波段展示名：10M/20M… 是全世界 HAM 都认的写法，只有 VHF 需要本地化。 */
function bandLabel(key) {
    return key === 'VHF' ? t('wall.band.vhf') : key;
}

function mhz(freqKhz) {
    const value = Number(freqKhz);
    return isFinite(value) && value > 0 ? (value / 1000).toFixed(3) : '';
}

/**
 * 组装席位模型。
 *
 * 数据来自三处，缺一不可：
 *   devices.seat_plan.seats  — 谁是几号席位（设备属性里绑定的稳定编号）；
 *   station.seats            — 该席位此刻的频率 / 模式 / 是否在发射（N1MM 心跳）；
 *   rows                     — QSO 流水，用来统计每个席位打了多少条。
 * 没有 seat_plan 时退回用 station.seats 自行编号，保证大屏永远有席位可看。
 */
export function buildSeats(station, devices, rows) {
    const plan = (devices && devices.seat_plan) || {};
    const planSeats = Array.isArray(plan.seats) ? plan.seats : [];
    const live = station && Array.isArray(station.seats) ? station.seats : [];
    const byNo = new Map();
    const keyToNo = new Map();

    const ensure = no => {
        if (!byNo.has(no)) {
            byNo.set(no, {
                no, color: seatColor(no), keys: [], operator: '', stationName: '',
                radioName: '', computerName: '', band: '', online: false,
                freqKhz: 0, txFreqKhz: 0, mode: '', isRunning: false,
                /* lastHour 是该席位最近 60 分钟内的 QSO 条数，口径与头栏 KPI 的
                 * 「速率」完全一致，席位行里直接读得出「这位现在打得快不快」。 */
                isTransmitting: false, qsos: 0, points: 0, mults: 0, lastHour: 0
            });
        }
        return byNo.get(no);
    };

    planSeats.forEach(seat => {
        const no = seatNumber(seat && seat.no);
        if (!no) return;
        const entry = ensure(no);
        entry.online = !!seat.online;
        entry.band = normalizeBand(seat.band);
        entry.operator = String(seat.operator || '').trim();
        entry.stationName = String(seat.station_name || '').trim();
        entry.computerName = String(seat.computer_name || '').trim();
        entry.radioName = String(seat.radio_name || '').trim();
        (Array.isArray(seat.keys) ? seat.keys : []).forEach(key => {
            const normalized = normalizeKey(key);
            if (!normalized) return;
            entry.keys.push(normalized);
            keyToNo.set(normalized, no);
        });
        (Array.isArray(seat.radio_ids) ? seat.radio_ids : []).forEach(id => {
            const normalized = normalizeKey(id);
            if (normalized) keyToNo.set('RADIO:' + normalized, no);
        });
    });

    /* station.seats 的键就是 STATION:NR；没有计划表时按键顺序补出编号。 */
    live.forEach(state => {
        const key = normalizeKey(state && state.seat);
        if (!key) return;
        let no = keyToNo.get(key);
        if (!no) {
            no = seatNumber(state.radioNr) || (byNo.size + 1);
            keyToNo.set(key, no);
        }
        const entry = ensure(no);
        if (!entry.keys.includes(key)) entry.keys.push(key);
        entry.online = true;
        entry.freqKhz = Number(state.freqKhz) || entry.freqKhz;
        entry.txFreqKhz = Number(state.txFreqKhz) || entry.txFreqKhz;
        entry.mode = String(state.mode || entry.mode || '').toUpperCase();
        entry.isRunning = state.isRunning !== false;
        entry.isTransmitting = !!state.isTransmitting;
        entry.operator = String(state.operator || entry.operator || '').trim();
        entry.stationName = entry.stationName || String(state.stationName || '').trim();
        entry.computerName = entry.computerName || String(state.computerName || '').trim();
        entry.radioName = entry.radioName || String(state.radioName || '').trim();
        if (!entry.band) entry.band = bandOf(entry.freqKhz);
    });

    const txKeys = new Set();
    byNo.forEach(entry => {
        if (!entry.isTransmitting) return;
        entry.keys.forEach(key => txKeys.add(key));
    });

    /* QSO 行落到席位：先按「台站:电台号」精确匹配，再退回只认电台号。
     * 日志里偶尔只有 radionr（或者台站名写法与席位表不一致），此时若不兜底，
     * 流水表的席位列就整屏空白，观众再也无法用颜色把同一台机器串起来。 */
    const seatOfRow = row => {
        if (!row) return null;
        const key = seatKey(row.stationname, row.radionr);
        const radio = normalizeKey(row.radionr);
        const no = keyToNo.get(key)
            || (radio && (keyToNo.get('RADIO:' + radio) || keyToNo.get('STATION_' + radio)))
            || 0;
        return no ? {no, key, color: seatColor(no)} : null;
    };

    const list = [...byNo.values()].sort((a, b) => a.no - b.no);
    const hourAgo = Date.now() - 60 * 60 * 1000;
    (rows || []).forEach(row => {
        const seat = seatOfRow(row);
        if (!seat) return;
        const entry = byNo.get(seat.no);
        if (!entry) return;
        entry.qsos += 1;
        entry.points += Number(row.points) || 0;
        if (row.is_mult) entry.mults += 1;
        const time = new Date(row.timestamp).getTime();
        if (isFinite(time) && time > hourAgo) entry.lastHour += 1;
    });

    return {seats: list, seatOfRow, keyToNo, txKeys, byNo};
}

/**
 * 席位铭牌就是这一栏的主角：色条 + 形状 + 「席位 N」 + 当前操作员呼号 +
 * 频率/模式/波段，右侧再挂这一席自己的四个短读数（QSO 数 / 分数 / 倍率 /
 * 速率）。原先单独一张「各操作员」卡把呼号和条数重复了一遍，合并后删掉。
 * 没人打的席位仍然占一行（压暗），观众能看出这套台子有几台机器在闲着。
 *
 * 宽度只有换行和整行删除两种解法：中间文字列允许折行，右侧读数排成 2×2，
 * 纵向真放不下时交给 trimRows 整行删掉并在末尾标 +N。
 */
export function renderSeatRoster(box, model) {
    if (!box) return;
    const seats = (model && model.seats) || [];
    if (!seats.length) {
        box.innerHTML = '<div class="opp-empty">' + esc(t('wall.empty.waitingStation')) + '</div>';
        return;
    }
    /* 四个标签都压在两三个字，2×2 才站得稳。分数是这一席自己的累计分，
     * 不能借头栏「总分」那个键，所以走 tr 的中文兜底。 */
    const statLabels = [
        ['qsos', t('wall.qso.col.qsos')],
        ['points', tr('wall.rig.seatPoints', '分数')],
        ['mults', t('wall.kpi.mults')],
        ['rate', t('wall.kpi.rate')]
    ];
    box.innerHTML = seats.map(seat => {
        const classes = ['seat'];
        if (seat.isTransmitting) classes.push('tx');
        else if (!seat.online || seat.isRunning === false) classes.push('idle');
        const operator = seat.operator ||
            '<em>' + esc(t('wall.rig.unattended')) + '</em>';
        const frequency = mhz(seat.freqKhz);
        const details = [
            frequency ? frequency + ' MHz' : '—',
            seat.mode || '—',
            bandLabel(normalizeBand(seat.band, seat.freqKhz) || '')
        ].join(' · ');
        const stats = statLabels.map(([field, label]) =>
            '<span class="ss s-' + field + '"><b>' + Number(seat[field] || 0) +
            '</b><i>' + esc(label) + '</i></span>').join('');
        return '<div class="' + classes.join(' ') + '" style="--seat:' + seat.color + '">' +
            '<div class="seat-marks"><i class="seat-dot"></i>' + seatMark(seat.no) + '</div>' +
            '<div class="seat-text"><b><i>' + esc(tr('wall.rig.seatNo', 'Seat {n}', {n: seat.no})) +
            '</i>' + operator + '</b><span>' + esc(details) + '</span></div>' +
            '<div class="seat-stats">' + stats + '</div>' +
            '</div>';
    }).join('') + '<div class="rows-more" hidden></div>';
    trimRows(box, {rowClass: 'seat'});
}


/**
 * 波段占用：OP 视图 `#opBandOcc` 那一根横带的大屏版。
 *
 * 口径完全跟着 OP 走，不再统计"这个波段通了多少条"：
 *   free       —— 没有席位占着这个波段；
 *   occupied   —— 有席位占着，格子里列出是谁；
 *   preempted  —— 不止一个席位报同一个波段，且确实有天线矩阵在仲裁
 *                 （没有矩阵时天线不会真被切走，OP 视图同样不标抢占）。
 *
 * 归属来源有两层：台站状态的 claims（波段仲裁器的第一手信息）优先，席位自己的
 * 发射频率兜底。只有 claims 时，一台没上报频率的收音机占着 20M 也会亮；只有
 * 席位时，仲裁器还没同步也不至于整根带子空白。
 *
 * 名字用操作员呼号（`seat.operator`），拿不到就退回「席位 N」——大屏的席位身份
 * 一直是色条 + 编号，操作员呼号只是它的注脚。
 */
const OCC_FREE = 'free';
const OCC_HELD = 'occupied';
const OCC_PREEMPT = 'preempted';

/** 台站状态里的电台号 → 席位编号：先精确到「台站:电台」，再退回只认电台号。 */
function claimSeatNo(model, radioNr, stationName) {
    const map = model && model.keyToNo;
    if (!map) return 0;
    const key = seatKey(stationName, radioNr);
    const radio = normalizeKey(radioNr);
    return map.get(key)
        || (radio && (map.get('RADIO:' + radio) || map.get('STATION_' + radio)))
        || 0;
}

/** 现场有没有天线矩阵在仲裁（决定要不要标「抢占」）。 */
function hasAntennaMatrix(devices) {
    const list = devices && Array.isArray(devices.devices) ? devices.devices : [];
    return list.some(item => item && item.device_type === 'antenna_matrix' && item.enabled !== false);
}

/** 占用格里显示的人：操作员呼号优先，没有就写席位号。 */
function holderName(seat, no) {
    const operator = seat && String(seat.operator || '').trim();
    return operator || tr('wall.rig.seatNo', '席位 {n}', {n: no});
}

export function renderBandOccupancy(box, model, station, devices, legendBox) {
    if (!box) return;
    const seats = (model && model.seats) || [];
    const byNo = new Map();
    seats.forEach(seat => byNo.set(Number(seat.no), seat));
    const claims = station && Array.isArray(station.claims) ? station.claims : [];
    const matrix = hasAntennaMatrix(devices);

    /* band → [{no, who, mode}] */
    const holders = new Map();
    const push = (band, entry) => {
        if (!HF_BANDS.includes(band)) return;
        if (!holders.has(band)) holders.set(band, []);
        const list = holders.get(band);
        if (!list.some(item => item.no === entry.no)) list.push(entry);
    };

    claims.forEach(claim => {
        const band = claim && String(claim.band || bandOf(claim.freqKhz)).toUpperCase();
        const no = claimSeatNo(model, claim && claim.radioNr, claim && claim.stationName);
        if (!band || !no) return;
        push(band, {no, who: holderName(byNo.get(no), no), mode: String(claim.mode || '').toUpperCase()});
    });

    /* claims 没覆盖到的波段，用席位自己的发射频率补上：仲裁器偶尔慢一拍，
     * 但收音机确实在这个频率上，格子就该亮。 */
    seats.forEach(seat => {
        if (!seat || !seat.band || seat.band === '—') return;
        if (holders.has(seat.band)) return;
        push(seat.band, {
            no: Number(seat.no),
            who: holderName(seat, seat.no),
            mode: String(seat.mode || '').toUpperCase()
        });
    });

    const usedModes = new Set();
    const cells = HF_BANDS.map(band => {
        const list = holders.get(band) || [];
        list.forEach(item => { if (item.mode) usedModes.add(item.mode); });
        const state = !list.length ? OCC_FREE : (matrix && list.length > 1 ? OCC_PREEMPT : OCC_HELD);
        const label = band.replace('M', '');
        /* 抢占格按 OP 的画法把两个名字叠起来，第三个起收进 title，格子不会被撑破。 */
        const shown = list.slice(0, 2).map(item =>
            '<span class="bandocc-who">' + esc(item.who) + '</span>').join('');
        const rest = list.length > 2
            ? '<span class="bandocc-who muted">+' + (list.length - 2) + '</span>' : '';
        const detail = list.map(item => item.who + (item.mode ? ' · ' + item.mode : '')).join(' / ');
        const tip = band + ' · ' + tr('wall.bandocc.' + state,
            state === OCC_FREE ? '空闲' : (state === OCC_PREEMPT ? '抢占' : '占用')) +
            (detail ? ' — ' + detail : '');
        return '<div class="bandocc-cell is-' + state + '" data-band="' + esc(band) + '" title="' + esc(tip) + '">' +
            '<b class="bandocc-band">' + esc(label) + '</b>' +
            '<div class="bandocc-names">' + (shown || rest) + '</div>' +
            '</div>';
    }).join('');

    box.className = 'bandocc-grid';
    box.innerHTML = cells;

    if (legendBox) {
        const keys = [OCC_FREE, OCC_HELD, OCC_PREEMPT];
        const legend = keys.map(key =>
            '<i class="occ-key is-' + key + '"><b></b>' + esc(tr('wall.bandocc.' + key,
                key === OCC_FREE ? '空闲' : (key === OCC_PREEMPT ? '抢占' : '占用'))) + '</i>').join('');
        /* 模式缩写跟在图例后面：观众扫一眼就知道此刻哪几种模式在天上。 */
        const modes = [...usedModes].sort().join(' · ');
        legendBox.innerHTML = legend + (modes
            ? '<i class="occ-modes">' + esc(tr('wall.bandocc.modes', '在用模式')) + ' ' + esc(modes) + '</i>'
            : '');
    }
}
