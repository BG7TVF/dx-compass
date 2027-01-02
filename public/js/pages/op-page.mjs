/**
 * OP view controller.
 *
 * One page serves every category:
 *   SO1R / SO2R — one radio or two radios on the same page (two visual lanes).
 *   MS / MM     — station tabs at the top switch the radio shown by the page.
 *
 * The centre map is always one fixed, offline Leaflet instance. All numbers
 * come from the existing repositories; nothing is recalculated locally except
 * trivial per-radio rates over the same QSO rows.
 */
import {$, cssVar, escapeHtml as esc} from '../ui.mjs';
import {CONTEST_CATEGORIES, bandLabel, bandOfKhz, dbRowToQso} from '../settings-model.mjs?v=2.4.1';
import {fetchQsos, fetchQsoCount, isPlaceholderQso} from '../../shared/data/qsos.mjs';
import {fetchSpots} from '../../shared/data/spots.mjs';
import {getPropSnapshot, selectForecast} from '../../shared/data/propagation.mjs';
import {fetchPaths} from '../../shared/data/analysis.mjs';
import {fetchMultipliers} from '../../shared/data/multipliers.mjs';
import {fetchCallsigns, checkCallsign} from '../../shared/data/callsigns.mjs';
import {getStationState} from '../../shared/data/station.mjs';
import {drawBars, perMinute} from '../../bigscreen/wall-charts.mjs';
import {fetchAdvice} from '../../shared/data/advice.mjs';
import {createOpponentRenderer} from '../../shared/opponents/opponents.mjs';
import {bandConditionCells, spaceWeatherCells} from '../../bigscreen/wall-cards.mjs';
import {bearing} from '../../shared/geo/coordinates.mjs';
import {gridToLatLon} from '../../shared/geo/maidenhead.mjs';
import {createOpMap, OP_MAP_SOURCES} from '../op/op-map.mjs?v=2.4.35';
/* 标记生命周期与 SPOT 页、大屏同一份实现：改设置里的存活时长，这张地图必须跟着变。 */
import {bornAtOf, dieAtOf, qsoTtlMs, ttlForMode} from '../../shared/map/marker-life.mjs';
import {getDevicesSnapshot, sendDeviceCommand, setBandLink,
    saveRotatorPreset} from '../../shared/data/devices.mjs?v=2.4.1';
import {changeFrequencyClaim} from '../../shared/data/station.mjs';
import {LINK_REJECT_REASONS as LINK_REJECT_REASONS_SHARED, bandBlockedMessage,
    linkNoticeForMessage, nextSuccessNotice, rejectNotice,
    linkSwitchLine, LINK_SWITCH_REASONS as LINK_SWITCH_REASONS_SHARED, successText} from '../../shared/op/link-notice.mjs?v=1.3.0';

const REVIEW_KEY = 'dxcompass-op-call-review';
const SEAT_KEY = 'dxcompass-op-seat';
/* OP 视图单独记住切过的底图源：断网的台位可以切回内置陆地，
 * 但这份选择只影响 OP 地图，不改服务端设置里的「底图」。 */
const MAP_SOURCE_KEY = 'dxcompass-op-map-source';
const RADIO_THEME = {1: 'r1', 2: 'r2', 3: 'r3', 4: 'r4', 5: 'r5', 6: 'r6'};
/* Printed ruler of the amplifier bay: the bar is a meter with a fixed scale,
 * the exact value is always the numeral beside it. */
const AMP_POWER_MAX = 2000;
const AMP_SWR_MIN = 1;
const AMP_SWR_MAX = 3;
const AMP_SWR_LIMIT = 2;
/* Fixed ruler of the band-occupancy strip: the ten HF bands, in band order.
 * VHF and above are out of scope, exactly like the operator's draft. */
const HF_BANDS = ['160M', '80M', '60M', '40M', '30M', '20M', '17M', '15M', '12M', '10M'];

const timeOf = value => {
    const time = new Date(value).getTime();
    return Number.isFinite(time) ? time : 0;
};
/* 波段键统一走米波归一化：QSO 行可能带 N1MM 的 14/21，不能原样当波段名。 */
const bandKey = value => bandLabel(value) || '';
const mini = value => (value === null || value === undefined || value === '' ? '—' : value);

export function createOpPage(ctx) {
    const state = {
        active: false,
        map: null,
        selectedSeat: loadSeat(),
        qsos: new Map(),
        mySpots: [],
        allSpots: [],
        opponentRows: [],
        spotKeys: new Set(),
        monitoredCalls: null,
        stationScore: null,
        qsoCount: null,
        prop: null,
        paths: null,
        multipliers: null,
        multBand: '',
        multExpanded: false,
        suspects: new Map(),
        checked: new Set(),
        review: loadReview(),
        adviceDismissed: new Set(),
        adviceEngine: null,
        adviceStatus: 'idle',
        checking: null,
        multTimer: null,
        adviceTimer: null,
        rotorTarget: null,
        claimFeedback: null,
        devices: null,
        towerHold: null,
        /* 按下的那一刻是哪个席位：松手后切席位也不会把释放/停止记到新席位头上。 */
        towerSeat: null,
        towerTimer: null,
        /* 同一时刻只允许一条塔命令在途：按住帧是心跳，上一帧没回来就跳过，
         * 免得慢链路上排队越积越长，松开/停止要等好几秒才发出去。 */
        towerBusy: false,
        /* 塔的指令串成一条队列：按住的重复帧、停止、释放必须按发出顺序落地，
         * 否则最后到的可能是一条旧 hold，服务端方向会停在“上升/下降”。 */
        towerSend: Promise.resolve(),
        timers: []
    };
    let countTimer = null;

    function t(key, params) {
        const value = ctx.t(key, params);
        return value === undefined || value === null ? key : value;
    }

    /* The wall's opponent panel, unchanged: same aggregation, same cards, same
     * stylesheet. Only the translator is injected so the panel follows the OP
     * page language; the rows come from the single watched-scope request. */
    const opponentPanel = createOpponentRenderer({
        t,
        bearing: (lat1, lon1, lat2, lon2) => bearing(
            {lat: lat1, lon: lon1},
            {lat: lat2, lon: lon2}
        )
    });

    function category() {
        const value = String(ctx.settings.category || 'SO1R').toUpperCase();
        return CONTEST_CATEGORIES.includes(value) ? value : 'SO1R';
    }

    function radios() {
        return ctx.qso && ctx.qso.state && ctx.qso.state.radios || {};
    }


    function radioNrOfKey(key) {
        const value = String(key || '');
        const suffix = value.includes(':') ? value.slice(value.lastIndexOf(':') + 1) : value;
        const n = Number(suffix);
        return Number.isFinite(n) && n > 0 ? n : 1;
    }

    function liveSeats() {
        const station = ctx.qso && ctx.qso.state && ctx.qso.state.station;
        return station && Array.isArray(station.seats) ? station.seats : [];
    }

    /** seat_plan 里已绑定电台的席位（radio_ids 非空）；空席与未绑定电台不进来。 */
    function boundSeatPlan() {
        const snapshot = deviceSnapshot();
        const plan = snapshot && snapshot.seat_plan;
        const seats = plan && Array.isArray(plan.seats) ? plan.seats : [];
        return seats.filter(seat => Array.isArray(seat.radio_ids) && seat.radio_ids.length);
    }

    /** 设备快照里是否存在电台节点：有节点但没绑定时，OP 不再退回实时席位。 */
    function hasRadioDevice() {
        const snapshot = deviceSnapshot();
        return !!(snapshot && Array.isArray(snapshot.devices) &&
            snapshot.devices.some(device => device.type === 'radio'));
    }

    function liveKeysOf(key) {
        const choice = seatChoices().find(item => item.value === String(key));
        if (choice && Array.isArray(choice.keys)) return choice.keys;
        return /^S\d+$/i.test(String(key)) ? [] : [String(key)];
    }

    /** 实时席位键 → 稳定席位键；计划表里没有就返回空串（保留原键由调用方决定）。 */
    function seatKeyForLive(key) {
        const snapshot = deviceSnapshot();
        const plan = snapshot && snapshot.seat_plan;
        const no = plan && plan.key_to_no ? plan.key_to_no[String(key)] : null;
        return no ? 'S' + no : '';
    }

    function radioOf(key) {
        const direct = radios()[String(key)];
        if (direct) return direct;
        for (const live of liveKeysOf(key)) {
            const radio = radios()[String(live)];
            if (radio) return radio;
        }
        return null;
    }

    /* 席位来自服务端 seat_plan（管理员在电台属性里显式绑定 config.seat）。
     * 未绑定电台与空席一律不进 OP；只有“一个电台节点都没有”的旧部署
     * 才退回实时席位，保证纯 N1MM 站点仍可用。 */
    function seatChoices() {
        const plan = boundSeatPlan();
        if (plan.length) {
            return plan.map((seat, index) => ({
                value: String(seat.key || ('S' + seat.no)),
                no: Number(seat.no) || index + 1,
                keys: Array.isArray(seat.keys) ? seat.keys.slice() : [],
                radioIds: Array.isArray(seat.radio_ids) ? seat.radio_ids.slice() : [],
                online: seat.online === true,
                radioNr: seat.radio_nr || '',
                stationName: seat.station_name || '',
                operator: seat.operator || '',
                index
            }));
        }
        // 有电台节点但都没绑定：OP 完全不显示席位，也不再自动认领实时报文。
        if (hasRadioDevice()) return [];
        return liveSeats().map((item, index) => ({
            value: String(item.seat || item.radioNr || index + 1),
            keys: [String(item.seat || '')].filter(Boolean),
            radioIds: [],
            online: item.online === true,
            radioNr: item.radioNr || '',
            stationName: item.stationName || '',
            operator: item.operator || '',
            index
        }));
    }

    /* Seat numbers: canonical order (radio number, then seat key), ranked over
     * the seats that exist right now. The rank never comes from the order N1MM
     * instances happened to report in, so a reconnect or a page reload prints
     * the same numbers for the same seats, and no number is skipped when an
     * earlier placeholder seat gives way to the real ones. The underlying seat
     * keys and every matching rule stay untouched. */
    const seatNumbers = new Map();

    function compareSeatKeys(a, b) {
        return radioNrOfKey(a) - radioNrOfKey(b) || a.localeCompare(b);
    }

    function ensureSeatNumbers(keys) {
        const list = [...new Set(keys.map(String))].sort(compareSeatKeys);
        seatNumbers.clear();
        list.forEach((key, index) => seatNumbers.set(key, index + 1));
    }

    function seatNumber(key) {
        const value = String(key);
        const stable = /^S(\d{1,2})$/i.exec(value);
        if (stable) return Number(stable[1]);
        const known = seatNumbers.get(value);
        if (known) return known;
        /* A seat referenced outside the current list (a claim or a lane from
         * another instance): rank it against the seats that are listed. */
        const list = seatChoices().map(choice => String(choice.value));
        return (list.includes(value) ? list : list.concat(value))
            .sort(compareSeatKeys).indexOf(value) + 1;
    }

    /* Display order always follows the seat number, never the order in which
     * N1MM instances happened to come online. */
    function orderedSeatChoices() {
        const choices = seatChoices();
        ensureSeatNumbers(choices.map(choice => choice.value));
        return choices.slice().sort((a, b) => seatNumber(a.value) - seatNumber(b.value));
    }

    function seatLabel(choice) {
        if (!choice) return '';
        ensureSeatNumbers(seatChoices().map(item => item.value));
        return t('op.seat.n', {n: seatNumber(choice.value)});
    }

    function seatNameOf(key) {
        const stable = seatKeyForLive(String(key)) || String(key);
        const choice = seatChoices().find(item => item.value === stable);
        return choice ? seatLabel(choice) : t('op.seat.n', {n: seatNumber(stable)});
    }

    /* 席位是否绑定，以席位选择列表（在线实例 ∪ 席位计划）为唯一口径：
     * 席位铭牌、功放卡标题、电台格都从这里取名，避免一处显示「尚未绑定席位」、
     * 另一处却凭空出现「席位 1」。 */
    function seatBound() {
        return orderedSeatChoices().length > 0;
    }

    function seatDisplayName(key) {
        return seatBound() ? seatNameOf(key) : t('op.seat.unbound');
    }

    function currentSeat() {
        const choices = orderedSeatChoices();
        /* No seat yet: keep the legacy radio-1 read key so history still has a
         * filter; the seat card itself shows the empty state. */
        if (!choices.length) return '1';
        const values = choices.map(choice => choice.value);
        return values.includes(String(state.selectedSeat))
            ? String(state.selectedSeat) : values[0];
    }

    function visibleSeats() {
        return [currentSeat()];
    }

    /* Empty targets are global alerts and retain the original QSO-page path.
       Seat-targeted alerts are shown only in the matching OP position. */
    function showRuleAlert(alert) {
        const targets = Array.isArray(alert && alert.seats)
            ? alert.seats.map(seat => seatKeyForLive(String(seat)) || String(seat)) : [];
        if (!state.active || !targets.length) return false;
        const visible = new Set(visibleSeats());
        if (!targets.some(target => visible.has(target))) return false;
        ctx.qso.showRuleAlert(alert, {allowOp: true});
        return true;
    }

    function frequencyClaims() {
        const station = ctx.qso && ctx.qso.state && ctx.qso.state.station;
        return station && Array.isArray(station.claims) ? station.claims : [];
    }

    function radioTheme(key) {
        // M2/MM 多台实例可能都报 RadioNr=1，主题色按席位顺序分配才分得清。
        const index = seatChoices().findIndex(choice => choice.value === String(key));
        if (index >= 0) return RADIO_THEME[index + 1] || 'r6';
        return RADIO_THEME[radioNrOfKey(key)] || 'r1';
    }

    /* 席位绑定的电台来自席位计划（seat_plan.radio_ids），设备记录才是平台里
     * 的正式名字（Devices 页显示的那个）。实时 RadioInfo 里的 radioName 是
     * 日志软件自己的叫法，可能与设备名不同；OP 统一以设备名为准，实时/快照
     * 上报名只作兜底，绝不把席位名当电台名。 */
    function boundRadio(key) {
        const snapshot = deviceSnapshot();
        const plan = snapshot && snapshot.seat_plan;
        const seats = plan && Array.isArray(plan.seats) ? plan.seats : [];
        const stable = seatKeyForLive(String(key)) || String(key);
        const seat = seats.find(item => String(item.key) === stable) ||
            seats.find(item => String(item.key) === String(key)) || null;
        const bySeat = ((snapshot || {}).ownership || {}).by_seat || {};
        const view = bySeat[stable] || bySeat[String(key)] || null;
        const ids = seat && Array.isArray(seat.radio_ids) && seat.radio_ids.length
            ? seat.radio_ids
            : (view && Array.isArray(view.radio_ids) ? view.radio_ids : []);
        const devices = ids.map(deviceById).filter(Boolean);
        const name = devices.length
            ? String(devices[0].name || devices[0].id)
            : (seat && seat.radio_name ? String(seat.radio_name)
                : (view && view.radio_name ? String(view.radio_name) : ''));
        return {seat, view, ids: ids.map(String), devices, name};
    }

    /** 本席位是否已经绑定电台设备（用于区分“未绑定”和“已绑定但还没上报”）。 */
    function hasBoundRadio(key) {
        return !!boundRadio(key).name;
    }

    function radioName(key) {
        const bound = boundRadio(key);
        if (bound.name) return bound.name;
        const radio = radioOf(key);
        if (radio && (radio.radioName || radio.name)) return radio.radioName || radio.name;
        /* 有电台节点却查不到这一席的绑定：宁可显示“未绑定”，也不拿席位名冒充电台。 */
        if (hasRadioDevice()) return t('op.station.none');
        return seatDisplayName(key);
    }

    /** 设备名里手写的 (rot)/(fixed) 是现场说明，按界面语言显示，不改设备数据。 */
    function deviceLabel(name) {
        const text = String(name || '').trim();
        const match = /\s*\((rot|fixed)\)\s*$/i.exec(text);
        if (!match) return text;
        const key = match[1].toLowerCase() === 'rot' ? 'op.antenna.turnable' : 'op.antenna.fixed';
        return text.slice(0, match.index).trim() + ' · ' + t(key);
    }

    /* 与服务端 seatOfRow 同口径：优先 n1mm_id 命名空间，回退 stationname。 */
    function seatOfQso(qso) {
        const id = String(qso && qso.n1mmId || '');
        let instance = '';
        if (id.startsWith('DXI|')) {
            const rest = id.slice(4);
            const cut = rest.indexOf('|');
            if (cut >= 0) instance = rest.slice(0, cut);
        }
        if (!instance) {
            instance = String(qso && qso.stationName || '').trim().toUpperCase()
                .replace(/[|:]/g, '_').slice(0, 64) || 'LOCAL';
        }
        const nr = String(qso && qso.radioNr !== null && qso.radioNr !== undefined ? qso.radioNr : '1');
        return instance + ':' + nr;
    }

    /** QSO 的席位归属统一成稳定键；计划表里查不到时保留实时键（旧部署）。 */
    function seatOfQsoKey(qso) {
        const live = seatOfQso(qso);
        return seatKeyForLive(live) || live;
    }

    function myCall() {
        return String(ctx.settings.myCall || '').trim().toUpperCase();
    }

    function homeLatLon() {
        const grid = String(ctx.settings.grid || '').trim();
        const point = grid ? gridToLatLon(grid) : null;
        /* gridToLatLon 给出的是 [lat, lon] 数组，而 op-map 的 setHome 只认
         * {lat, lon}。把数组直接递过去等于告诉地图「本台没有位置」，于是本台
         * 标记、天线波束、每个席位的 QSO 线、本台 spot 一并消失，图上只剩陆地
         * 和国界——地图「什么都不显示」的根因就在这里。 */
        return point ? {lat: point[0], lon: point[1]} : null;
    }

    function qsoKey(qso) {
        if (qso.n1mmId !== null && qso.n1mmId !== undefined) return 'id' + qso.n1mmId;
        return [qso.call, qso.freqKhz, qso.ts].join('|');
    }

    function sortQsos() {
        state.qsos = new Map([...state.qsos.entries()]
            .sort((a, b) => timeOf(a[1].ts) - timeOf(b[1].ts)));
    }

    function addQso(raw) {
        const source = raw && raw.qso ? raw.qso : raw;
        if (!source || !source.call || isPlaceholderQso(source)) return;
        const qso = source.n1mm_id !== undefined || source.radionr !== undefined
            ? dbRowToQso(source) : source;
        if (qso.radioNr === null || qso.radioNr === undefined) {
            qso.radioNr = qso.radionr === undefined ? null : qso.radionr;
        }
        state.qsos.set(qsoKey(qso), qso);
        sortQsos();
    }

    function timeOf(value) {
        const time = new Date(value).getTime();
        return Number.isFinite(time) ? time : 0;
    }

    function spotKeyOf(spot) {
        if (!spot) return '';
        return [spot.de, spot.freq, spot.timestamp].join('|');
    }

    /* Every WS spot is kept in memory: opponents are recomputed from this
       stream every few seconds instead of waiting for a one-minute poll. */
    function ingestSpot(spot) {
        const key = spotKeyOf(spot);
        if (!key || state.spotKeys.has(key)) return false;
        state.spotKeys.add(key);
        state.allSpots.push(spot);
        if (state.allSpots.length > 4000) {
            const dropped = state.allSpots.splice(0, state.allSpots.length - 4000);
            dropped.forEach(row => state.spotKeys.delete(spotKeyOf(row)));
        }
        return true;
    }

    async function loadQsos() {
        try {
            const limit = Math.min(4000, Math.max(300, Number(ctx.settings.qsoMax) || 1500));
            const rows = await fetchQsos({limit});
            state.qsos.clear();
            rows.forEach(addQso);
        } catch (error) {
            // Keep live rows; the QSO page already holds a capped local history.
            const fallback = ctx.qso && ctx.qso.state && ctx.qso.state.qsos || [];
            fallback.forEach(addQso);
            console.warn('op view: qso history unavailable', error);
        }
        renderMap();
        scheduleSuspects();
    }

    function qsosFor(key) {
        const want = String(key);
        const list = [...state.qsos.values()];
        // 统一按稳定席位键比较；没有计划表的旧部署里 seatOfQsoKey 返回实时键。
        return list.filter(qso => seatOfQsoKey(qso) === want);
    }

    function rateFor(key, minutes = 60) {
        const since = Date.now() - minutes * 60000;
        const count = qsosFor(key).filter(qso => timeOf(qso.ts) >= since).length;
        return Math.round(count * 60 / minutes);
    }

    function lastQsoFor(key) {
        const list = qsosFor(key);
        return list.length ? list[list.length - 1] : null;
    }

    function renderSeatOptions() {
        const select = $('#opSeat');
        if (!select) return;
        const choices = orderedSeatChoices();
        ensureSeatNumbers(choices.map(choice => choice.value));
        const empty = !choices.length;
        /* One seat means no dropdown: the nameplate already carries the identity,
         * a picker that repeats it is noise. No seat at all gets an explicit hint
         * in the rig line instead of an empty dropdown. */
        const show = choices.length > 1;
        const current = currentSeat();
        select.classList.toggle('hidden', !show);
        select.setAttribute('aria-label', t('op.seat'));
        select.innerHTML = choices.map(choice => '<option value="' + esc(choice.value) + '">' +
            esc(seatLabel(choice)) + '</option>').join('');
        if (show) select.value = current;
        renderSeatPlate(choices.find(choice => choice.value === current) || null, empty);
    }

    /* opcall-exception:start */
    /* 席位铭牌第二处豁免：本席位的 OP 优先取 N1MM 实时上报的 OpCall；报文里没带
     * 操作员时退回席位名单里带出的 operator（seatChoices 的在线实例或席位计划）。
     * 两处都没有就留 "--"，宁缺毋滥，不拿本机 callsign 顶上。 */
    function seatOperator(active) {
        if (!active) return '';
        const radio = radioOf(active.value) || {};
        const live = String(radio.opCall || '').trim();
        if (live) return live.toUpperCase();
        return String(active.operator || '').trim().toUpperCase();
    }
    /* opcall-exception:end */

    function renderSeatPlate(active, empty) {
        const plate = $('#opSeatPlate');
        const index = $('#opSeatIndex');
        const op = $('#opSeatOp');
        const name = $('#opSeatName');
        const call = seatOperator(active);
        const radio = active ? (radioOf(active.value) || {}) : {};
        /* 首屏还没拿到设备快照/实时席位：这是「正在读」，不是「未绑定」，
         * 先把话说清楚，免得操作员以为席位没配。 */
        const waiting = empty && !deviceSnapshot() && !liveSeats().length;
        if (plate) {
            plate.className = 'op-seat-plate' + (active ? ' ' + radioTheme(active.value) : '');
            /* 席位在报活：电台有频率，或至少上报了操作员。 */
            if (Number(radio.freqKhz || 0) > 0 || call) plate.dataset.live = '1';
            else delete plate.dataset.live;
        }
        if (index) {
            index.textContent = waiting ? '…'
                : active ? String(seatNumber(active.value)).padStart(2, '0') : '--';
        }
        if (op) {
            op.classList.toggle('on', !!call);
            op.textContent = call || '--';
        }
        if (name) {
            name.classList.toggle('empty', empty);
            name.textContent = waiting ? t('op.seat.loading')
                : empty ? t('op.seat.unbound') : seatRigLine(active, radio);
            name.title = empty && !waiting ? t('op.seat.empty') : '';
        }
    }

    /** 铭牌下沿：席位台名 + 电台型号，两者相同就不重复。 */
    function seatRigLine(active, radio) {
        if (!active) return '';
        const station = String(active.stationName || '').trim();
        const bits = [station || t('op.seat.n', {n: seatNumber(active.value)})];
        /* 电台名优先取席位计划绑定的设备名：实时 RadioInfo 还没到也要显示。 */
        const bound = boundRadio(active.value);
        const model = String(bound.name || (radio && (radio.radioName || radio.name)) || '').trim();
        if (model && model !== station && model !== bits[0]) bits.push(model);
        return bits.join(' · ');
    }

    /** QSO 总数一律读库（含占位行）；Score 只用于比分/倍率，不再作为总数口径。
     *  占位行带 *N 提示，图表仍只吃真实 QSO。 */
    function renderScore() {
        const total = $('#opQsoTotal');
        if (total) {
            const count = state.qsoCount;
            const value = count && Number.isFinite(count.total) ? count.total : state.qsos.size;
            const placeholders = count ? Number(count.placeholders) || 0 : 0;
            if (placeholders > 0) {
                total.innerHTML = String(value) + '<sup class="op-placeholder-mark" title="' +
                    esc(`含 ${placeholders} 条占位记录（无通联明细） / ${placeholders} placeholder record(s) without contact details`) +
                    '">*</sup>';
            } else {
                total.textContent = String(value);
            }
        }
        const value = state.stationScore && Number(state.stationScore.score);
        const score = $('#opScore');
        if (score) score.textContent = Number.isFinite(value) ? value : '—';
    }

    /** 从数据库取总数：Score 报文只负责同步占位行，写库是异步的，这里短暂延迟重试。 */
    async function loadQsoCount(delay = 0) {
        if (delay > 0) {
            clearTimeout(countTimer);
            countTimer = setTimeout(() => {
                countTimer = null;
                void loadQsoCount(0);
            }, delay);
            return;
        }
        try {
            state.qsoCount = await fetchQsoCount();
        } catch {
            // 接口失败时保留上一次计数，不清零。
        }
        renderScore();
    }

    /** Bottom data cells: last-hour rate bars and per-band QSO bars, both drawn
     *  with the wall's binning/drawing helpers so the charts match the wall. */
    function renderCharts() {
        const rows = [...state.qsos.values()];
        /* The shared binner reads row.timestamp; QSO rows carry ts. */
        const timed = rows.map(qso => ({timestamp: qso.timestamp || qso.ts}));
        if ($('#opRateChart')) drawBars('#opRateChart', perMinute(timed, 60), cssVar('--op-chart-rate', '#35d6a4'));
        const note = $('#opRateNote');
        if (note) {
            /* No seat bound yet: do not invent a "seat 1" rate line. */
            note.textContent = seatChoices().length
                ? visibleSeats().map(key => radioName(key) + ' ' + rateFor(key)).join(' · ')
                : '—';
        }
        const bands = new Map();
        rows.forEach(qso => {
            const key = bandKey(qso.band || bandLabel(qso.freqKhz));
            if (key) bands.set(key, (bands.get(key) || 0) + 1);
        });
        const entries = [...bands.entries()].sort((a, b) => b[1] - a[1]);
        if ($('#opBandChart')) drawBars('#opBandChart', entries.map(entry => entry[1]), cssVar('--op-chart-band', '#4cc9f0'));
        const labels = $('#opBandLabels');
        if (labels) {
            labels.innerHTML = entries.map(([band, count]) =>
                '<span>' + esc(band) + ' <b>' + count + '</b></span>').join('') ||
                '<span>—</span>';
        }
    }

    function renderBands() {
        const host = $('#opBandGrid');
        if (!state.prop) {
            host.innerHTML = '<div class="op-empty">' + esc(t('op.empty.waiting')) + '</div>';
            return;
        }
        const cells = bandConditionCells(selectForecast(state.prop), new Date());
        host.innerHTML = cells.map(cell =>
            '<div class="op-band ' + cell.className + '"><b>' + esc(cell.band) + '</b>' +
            '<i>' + esc(t('wall.condition.' + cell.className)) + '</i>' +
            '<span class="op-meter">' + [0, 1, 2].map(index =>
                '<u' + (index < cell.level ? ' class="on"' : '') + '></u>').join('') +
            '</span></div>').join('') || '<div class="op-empty">' + esc(t('op.empty.waiting')) + '</div>';
    }

    function renderSpace() {
        const host = $('#opSpaceGrid');
        if (!state.prop) {
            host.innerHTML = '<div class="op-empty">' + esc(t('op.empty.waiting')) + '</div>';
            return;
        }
        /* spaceWeatherCells 的第 3 项已从单档 'bad' 扩成 good/fair/poor 三档，
         * 本视图沿用原有的红字语义（只有 poor 标红）；标签吃第 4 项的国际通用
         * 缩写——这里的标签位只有 9px，塞不进中文全称。 */
        host.innerHTML = spaceWeatherCells(state.prop).map(([key, value, tier, abbr]) =>
            '<div><label>' + esc(abbr || key) + '</label><b class="' +
            (tier === 'poor' ? 'bad' : '') + '">' +
            esc(value) + '</b></div>').join('');
    }

    function contestModes() {
        const declared = String(ctx.settings.contestModes || '').toUpperCase();
        const hasCw = /CW/.test(declared);
        const hasSsb = /SSB|PHONE|SSB\/?/.test(declared);
        if (hasCw && !hasSsb) return ['CW'];
        if (hasSsb && !hasCw) return ['SSB'];
        if (hasCw && hasSsb) return ['CW', 'SSB'];
        const latest = [...state.qsos.values()].slice(-40).map(qso => String(qso.mode || '').toUpperCase());
        if (latest.some(mode => /CW/.test(mode)) && !latest.some(mode => /SSB|PHONE/.test(mode))) return ['CW'];
        if (latest.some(mode => /SSB|PHONE/.test(mode)) && !latest.some(mode => /CW/.test(mode))) return ['SSB'];
        return ['CW', 'SSB'];
    }

    function renderWorkability() {
        const host = $('#opWorkability');
        const modes = contestModes();
        $('#opWorkMode').textContent = modes.length === 1 ? modes[0] : t('op.mode.mixed');
        if (!state.paths) {
            host.innerHTML = '<div class="op-empty">' + esc(t('op.work.loading')) + '</div>';
            return;
        }
        const rows = Array.isArray(state.paths.rows) ? state.paths.rows : [];
        const entries = [];
        for (const row of rows) {
            for (const mode of modes) {
                const summary = row.modes && row.modes[mode];
                if (!summary) continue;
                const a = summary.aToB, b = summary.bToA;
                if (!a && !b) continue;
                // Keep rows without a usable verdict: the operator sees the
                // sample shortage instead of an empty panel.
                if (!(a && a.available) && !(b && b.available) &&
                    !(row.self && row.self.aToB && row.self.bToA)) continue;
                entries.push({row, mode, summary, a, b});
            }
        }
        const bandNow = String(currentBand() || '').toLowerCase();
        entries.sort((x, y) => rank(y.summary.advice) - rank(x.summary.advice) ||
            Number(String(y.row.band || '').toLowerCase() === bandNow) -
            Number(String(x.row.band || '').toLowerCase() === bandNow));
        const top = entries.slice(0, 5);
        host.innerHTML = (top.map(entry => {
            const {row, mode, a, b} = entry;
            const both = Boolean(a && b && a.available && b.available);
            const dirs = [a, b].filter(dir => dir && dir.available);
            const evidence = row.evidence || {};
            const evidenceLevel = evidence.level || (both
                ? 'single-station' : dirs.length ? 'single-direction' : 'none');
            const minStations = dirs.length
                ? Math.min(...dirs.map(dir => Number(dir.stations) || 0)) : 0;
            const single = evidenceLevel === 'single-station';
            const conf = (row.confidence && row.confidence.level) || 'low';
            const samples = evidence.reports
                ? Number(evidence.reports.aToB || 0) + Number(evidence.reports.bToA || 0)
                : Number(a && a.samples || 0) + Number(b && b.samples || 0);
            const tags = [];
            if (evidenceLevel === 'multi-station') tags.push(workTag('multi', t('op.work.multi')));
            else if (evidenceLevel === 'single-station') tags.push(workTag('single', t('op.work.single')));
            else if (evidenceLevel === 'single-direction') tags.push(workTag('single', t('op.work.oneWay')));
            else tags.push(workTag('low', t('op.work.noVerdict')));
            tags.push(workTag(conf, t('op.work.conf.' + conf)));
            return '<div class="op-work-row' + (single ? ' single' : '') +
                (evidenceLevel === 'multi-station' ? '' : ' weak') + '">' +
                '<div><span class="op-work-region">' + esc(row.region.label || row.region.key) + '</span>' +
                '<span class="op-work-band' +
                (String(row.band || '').toLowerCase() === bandNow ? ' current' : '') + '">' +
                esc(String(row.band || '').toUpperCase()) + ' · ' + mode + '</span>' +
                '<span class="op-work-tags">' + tags.join('') + '</span>' +
                '<div class="op-verdict">' +
                verdictChip(t('op.work.aToB'), a) +
                verdictChip(t('op.work.bToA'), b) +
                '</div></div>' +
                '<div class="op-work-dir">' + esc(t('op.work.samples', {n: samples})) +
                (minStations ? '<br>' + esc(t('op.work.stations', {n: minStations})) : '') + '</div>' +
            '</div>';
        }).join('') || '<div class="op-empty">' + esc(t('op.work.empty')) + '</div>') +
        '<div class="op-work-foot">' + esc(t('op.work.footer')) + '</div>';
    }

    function workTag(kind, text) {
        return '<span class="op-work-tag ' + kind + '">' + esc(text) + '</span>';
    }

    function verdictChip(label, dir) {
        if (!dir) return '<span class="unworkable">' + esc(label) + ' —</span>';
        if (!dir.available) {
            return '<span class="unworkable">' + esc(label) + ' ' +
                esc(t('op.work.insufficient')) + '</span>';
        }
        const verdict = dir.verdict;
        const key = ['workable', 'marginal', 'unworkable'].includes(verdict) ? verdict : 'unworkable';
        return '<span class="' + key + '">' + esc(label) + ' ' +
            esc(t('op.work.verdict.' + key)) + '</span>';
    }

    function rank(value) {
        return {workable: 3, marginal: 2, unworkable: 1}[value] || 0;
    }

    /* 本席位当前波段：电台报了频率就按频率判（与服务端 lib/radio/bands.js
     * 同一张 kHz 表，频率联动、天线切换与 route 的波段校验用的也是它），
     * 表外频率返回空串——绝不编一个相邻波段出来。电台没报频率时才看服务端
     * 投影，最后才退回最近一条 QSO 的波段（纯日志站点没有实时电台数据）。 */
    function currentBand() {
        const radio = radioOf(currentSeat());
        const freqKhz = Number(radio && radio.freqKhz);
        if (Number.isFinite(freqKhz) && freqKhz > 0) return bandOfKhz(freqKhz).toLowerCase();
        const hit = seatOwnership();
        const projected = hit && hit.view && hit.view.band ? String(hit.view.band) : '';
        if (projected) return projected.toLowerCase();
        const latest = lastQsoFor(currentSeat());
        return latest ? bandKey(latest.band || bandLabel(latest.freqKhz)).toLowerCase() : '';
    }

    /* A switcher/matrix that is actually wired up is the only thing that can
     * move an antenna to a band the radio is not on, so the strip only shows
     * pre-emption when one exists. A manual switcher still counts: the operator
     * throws it by hand and the system records that as done for every seat. */
    function hasActiveSwitcher() {
        const snapshot = deviceSnapshot();
        if (!snapshot || !Array.isArray(snapshot.devices)) return false;
        return snapshot.devices.some(device => device.type === 'switch' || device.type === 'matrix');
    }

    /* Band-occupancy strip: one cell per HF band.
     *   occupied  — a seat's radio is on this band (bandOfKhz(freqKhz)).
     *   preempted — a seat claimed a frequency on this band while its radio is
     *               still elsewhere; only meaningful with an active switcher.
     *   free      — neither. The operator callsign stacks under the band so the
     *               OP can see who holds it; multiple seats on the same band
     *               are listed together. This is the one sanctioned place where
     *               the operational UI surfaces a callsign (the opcall-exception
     *               markers below are whitelisted by tests/architecture.test.js). */
    /* opcall-exception:start */
    function renderBandOccupancy() {
        const body = $('#opBandOccBody');
        if (!body) return;
        const occupied = new Map();
        for (const key of Object.keys(radios())) {
            const radio = radios()[key] || {};
            const freq = Number(radio.freqKhz);
            if (!Number.isFinite(freq) || freq <= 0) continue;
            const band = bandOfKhz(freq);
            if (!HF_BANDS.includes(band)) continue;
            const list = occupied.get(band) || [];
            const call = String(radio.opCall || '').trim();
            if (call && !list.includes(call)) list.push(call);
            occupied.set(band, list);
        }
        const preempted = new Map();
        if (hasActiveSwitcher()) {
            for (const claim of frequencyClaims()) {
                const freq = Number(claim && claim.freqKhz);
                if (!Number.isFinite(freq) || freq <= 0) continue;
                const band = bandOfKhz(freq);
                if (!HF_BANDS.includes(band)) continue;
                const seatRadio = radioOf(claim.seat) || {};
                const seatFreq = Number(seatRadio.freqKhz);
                const seatBand = Number.isFinite(seatFreq) && seatFreq > 0 ? bandOfKhz(seatFreq) : '';
                if (seatBand === band) continue; // radio already here → occupied, not pre-empted
                const list = preempted.get(band) || [];
                const call = String(claim.operator || seatRadio.opCall || '').trim();
                if (call && !list.includes(call)) list.push(call);
                preempted.set(band, list);
            }
        }
        body.innerHTML = HF_BANDS.map(band => {
            const occ = occupied.get(band);
            const pre = preempted.get(band);
            let cls = 'free';
            let calls = [];
            if (occ && occ.length) { cls = 'occupied'; calls = occ; }
            else if (pre && pre.length) { cls = 'preempted'; calls = pre; }
            return '<div class="op-bandocc-cell ' + cls + '">' +
                '<span class="op-bandocc-band">' + esc(band) + '</span>' +
                '<span class="op-bandocc-calls">' + calls.map(call => esc(call)).join('<br>') +
                '</span></div>';
        }).join('');
        const legend = $('#opBandOccLegend');
        if (legend) {
            legend.innerHTML = ['free', 'occupied', 'preempted'].map(item =>
                '<span><i class="' + item + '"></i>' + esc(t('op.bandocc.' + item)) + '</span>').join('');
        }
    }
    /* opcall-exception:end */

    function renderMultipliers() {
        const host = $('#opMultipliers');
        const modeLabel = contestModes().length === 1 ? contestModes()[0] : 'ALL';
        $('#opMultTitle').textContent = t('op.right.multipliers');
        $('#opMultExpand').textContent = state.multExpanded ? t('op.mult.collapse') : t('op.mult.expand');
        $('#opMultExpand').disabled = !state.multipliers;
        if (!state.multipliers) {
            host.innerHTML = '<div class="op-empty">' + esc(t('op.empty.waiting')) + '</div>';
            $('#opMultBand').textContent = '';
            return;
        }
        const data = state.multipliers;
        const rawBands = Array.isArray(data.bands)
            ? data.bands.map(String)
            : Object.keys((data.rows && data.rows[0] && data.rows[0].cells) || {});
        const bandMap = new Map(rawBands.map(item => [item.toLowerCase(), item]));
        const wanted = String(currentBand() || '').toLowerCase();
        const band = bandMap.get(wanted) || rawBands[0] || '';
        state.multBand = band;
        const rows = (data.rows || []).map(row => {
            const key = Object.keys(row.cells || {})
                .find(item => item.toLowerCase() === String(band).toLowerCase());
            return key ? {row, cell: row.cells[key]} : null;
        }).filter(Boolean);
        rows.sort((a, b) => statusRank(a.cell.status) - statusRank(b.cell.status) ||
            String(a.row.country || a.row.entity || '').localeCompare(String(b.row.country || b.row.entity || '')));
        const pending = rows.filter(item => item.cell.status === 'pending').length;
        const worked = rows.filter(item => item.cell.status === 'worked' || item.cell.status === 'new').length;
        const summary = t('op.mult.summary', {pending, worked});
        $('#opMultBand').textContent = [
            band ? band.toUpperCase() : '',
            modeLabel === 'ALL' ? t('op.mode.mixed') : modeLabel,
            summary
        ].filter(Boolean).join(' · ');
        $('#opMultExpand').textContent = state.multExpanded
            ? t('op.mult.collapse') : t('op.mult.expand');
        const visible = state.multExpanded ? rows : rows.slice(0, 8);
        host.innerHTML = (visible.map(item =>
            '<div class="op-mult-row"><b>' + esc(item.row.country || item.row.entity || item.row.call || '—') +
            '</b><span class="op-mult-status status-' + esc(item.cell.status) + '">' +
            esc(t('op.mult.status.' + item.cell.status)) + '</span></div>').join('') ||
            '<div class="op-empty">' + esc(t('op.mult.empty')) + '</div>');
    }

    function sameEntity(region, row) {
        if (!region || !row) return false;
        if (region.dxcc !== null && region.dxcc !== undefined &&
            row.dxcc !== null && row.dxcc !== undefined) {
            return String(region.dxcc) === String(row.dxcc);
        }
        const a = String(region.prefix || region.country || '').toUpperCase();
        const b = String(row.prefix || row.country || row.entity || '').toUpperCase();
        return Boolean(a) && a === b;
    }

    /* A multiplier prompt is only raised when the matrix still shows the
       entity as pending on that band AND the path is workable in BOTH
       directions for the current contest mode. It never tunes the radio. */
    function multiplierAdvice() {
        const data = state.multipliers;
        const paths = state.paths;
        if (!data || !paths || !Array.isArray(paths.rows)) return [];
        const modes = contestModes();
        const out = [];
        for (const row of data.rows || []) {
            for (const [band, cell] of Object.entries(row.cells || {})) {
                if (!cell || cell.status !== 'pending') continue;
                const key = (row.dxcc !== null && row.dxcc !== undefined
                    ? 'd' + row.dxcc : 'p' + String(row.prefix || row.country || '')) +
                    '|' + String(band).toLowerCase();
                if (state.adviceDismissed.has(key)) continue;
                const path = paths.rows.find(item =>
                    String(item.band || '').toLowerCase() === String(band).toLowerCase() &&
                    sameEntity(item.region, row));
                if (!path) continue;
                const workable = modes.some(mode => {
                    const summary = path.modes && path.modes[mode];
                    return summary && summary.aToB && summary.bToA &&
                        summary.aToB.available && summary.bToA.available &&
                        summary.aToB.verdict === 'workable' &&
                        summary.bToA.verdict === 'workable';
                });
                if (!workable) continue;
                out.push({
                    kind: 'mult',
                    key,
                    text: t('op.advice.multiplier', {
                        entity: row.country || row.entity || row.prefix || '',
                        band: String(band).toUpperCase()
                    })
                });
                if (out.length >= 3) return out;
            }
        }
        return out;
    }

    function runIdleAdvice() {
        const limit = Math.max(2, Number(ctx.settings.opRunIdleMin) || 10);
        const now = Date.now();
        const out = [];
        for (const key of visibleSeats()) {
            const radio = radioOf(key);
            if (!radio || radio.isRunning !== true) continue;
            const last = lastQsoFor(key);
            if (!last) continue;
            const minutes = (now - timeOf(last.ts)) / 60000;
            if (minutes < limit) continue;
            out.push({
                kind: 'run',
                key: 'run|' + key,
                text: t('op.advice.runIdle', {
                    radio: seatNameOf(key),
                    min: Math.floor(minutes)
                })
            });
        }
        return out;
    }

    function adviceLang() {
        return (ctx.settings && ctx.settings.lang) || (ctx.i18n && ctx.i18n.language) || 'en';
    }

    /* Prefer the UI language, then English. Chinese is only used when the UI
       itself is Chinese, so a non-Chinese operator never sees a Chinese card. */
    function pickText(value) {
        if (!value) return '';
        if (typeof value === 'string') return value;
        const lang = adviceLang();
        return value[lang] || value.en || (lang === 'zh' ? value.zh : '') || '';
    }

    /* Server-side rule engine output. When it is live it replaces the local
       RUN-idle reminder, so there is only one reminder path in the OP view. */
    function laneLabel(lane) {
        const radio = lane && lane.radio || {};
        const seatValue = String(lane && lane.seat || '');
        /* No computer name here either: the seat ordinal is the display name. */
        return radio.radioName || (seatValue ? seatNameOf(seatValue) : t('op.radio.n', {n: 1}));
    }

    function engineAdvice() {
        const data = state.adviceEngine;
        if (!data || !data.ok) return [];
        let lanes = Array.isArray(data.seats) && data.seats.length > 1
            ? data.seats
            : [{seat: data.seat, radio: null, gates: data.gates, advice: data.advice}];
        const selected = currentSeat();
        if (selected) {
            const matched = lanes.filter(lane => String(lane.seat) === selected);
            if (matched.length) lanes = matched;
        }
        const multi = lanes.length > 1;
        const out = [];
        for (const lane of lanes) {
            const prefix = multi && lane.seat ? lane.seat + '|' : '';
            const label = multi ? laneLabel(lane) + ' · ' : '';
            const gate = lane.gates || {};
            if (gate.blockReason) {
                const key = prefix + 'gate|' + (gate.blockBandChange || 'lock');
                if (!state.adviceDismissed.has(key)) {
                    out.push({
                        kind: 'run', key, text: label + pickText(gate.blockReason),
                        why: '', missing: []
                    });
                }
            }
            for (const advice of lane.advice || []) {
                const key = prefix + 'adv|' + advice.id + '|' +
                    String((advice.evidence && advice.evidence.band) || '');
                if (state.adviceDismissed.has(key)) continue;
                out.push({
                    kind: advice.group === 'G' ? 'run' : (advice.group === 'B' ? 'mult' : 'run'),
                    key,
                    text: label + (pickText(advice.title) || advice.action),
                    why: pickText(advice.detail),
                    missing: Array.isArray(advice.missing) ? advice.missing : [],
                    confidence: advice.confidence
                });
                if (out.length >= 6) break;
            }
            if (out.length >= 6) break;
        }
        return out;
    }

    function engineLive() {
        return !!(state.adviceEngine && state.adviceEngine.ok && !state.adviceEngine.degraded);
    }

    /* The advice card is never hidden: every category renders it, and when no
     * rule fires it explains why instead of leaving an empty strip. */
    function adviceGeneric() {
        const book = state.adviceEngine && state.adviceEngine.contest &&
            state.adviceEngine.contest.ruleBook;
        return !!(book && book.structured === false);
    }

    /* Two different silences: no data yet (loading, failed request, no QSO)
     * versus a category without structured rules feeding generic advice. */
    function adviceNote(list) {
        if (list.length) {
            if (state.adviceStatus === 'failed') return t('op.advice.failed');
            return adviceGeneric() ? t('op.advice.generic') : '';
        }
        if (state.adviceStatus === 'off') return t('op.advice.off');
        if (state.adviceStatus === 'failed') return t('op.advice.failed');
        if (state.adviceStatus === 'loading' || !state.adviceEngine) return t('op.advice.loading');
        if (state.adviceEngine.degraded === 'no-qsos') return t('op.advice.noQsos');
        return adviceGeneric() ? t('op.advice.generic') : t('op.advice.none');
    }

    function renderAdvice() {
        const host = $('#opAdvice');
        if (!host) return;
        const list = engineAdvice().concat(multiplierAdvice())
            .concat(engineLive() ? [] : runIdleAdvice());
        const note = adviceNote(list);
        host.classList.remove('hidden');
        host.innerHTML = '<span class="op-advice-title">' + esc(t('op.advice.title')) + '</span>' +
            list.map(item => '<span class="op-advice-item ' + item.kind + '">' +
                '<span class="op-advice-text">' + esc(item.text) + '</span>' +
                (item.why ? '<i class="op-advice-why">' + esc(item.why) + '</i>' : '') +
                (item.missing && item.missing.length
                    ? '<i class="op-advice-missing">⚠ ' + esc(item.missing.join(',')) + '</i>' : '') +
                '<button type="button" class="op-advice-close" ' +
                'data-op-advice="' + esc(item.key) + '" title="' + esc(t('op.advice.dismiss')) +
                '">×</button></span>').join('') +
            (note ? '<span class="op-advice-note">' + esc(note) + '</span>' : '');
    }

    async function loadAdvice() {
        if (ctx.settings.adviceEnabled === false) {
            state.adviceEngine = null;
            state.adviceStatus = 'off';
            renderAdvice();
            return;
        }
        /* Keep showing the previous answer while a refresh is in flight. */
        if (!state.adviceEngine) state.adviceStatus = 'loading';
        try {
            // 建议引擎仍按实时席位键（DXI 复合键）分 lane；OP 内部用稳定键 S1，
            // 这里映射回本席位第一个实时键再请求。
            const liveSeat = liveKeysOf(currentSeat()).find(key => String(key).includes(':')) || '';
            state.adviceEngine = await fetchAdvice({seat: liveSeat});
            state.adviceStatus = state.adviceEngine ? 'ready' : 'failed';
        } catch (error) {
            state.adviceEngine = null;
            state.adviceStatus = 'failed';
        }
        renderAdvice();
    }

    function statusRank(status) {
        return {pending: 0, new: 1, worked: 2}[status] || 3;
    }

    function suspectReason(item) {
        if (item.status === 'checking') return t('op.suspect.checking');
        if (!item.scp && !item.qrz) {
            if (item.status === 'passed') return t('op.suspect.passed');
            if (item.status === 'unverified') return t('op.suspect.unverified');
            return t('op.suspect.qrzNotFound');
        }
        // SCP 与 QRZ 各自给一句结果，不因其中一层未配置就省略另一层。
        const scpKey = {
            hit: 'scpPassed', miss: 'scpMissed', disabled: 'scpDisabled'
        }[item.scp && item.scp.status] || 'scpUnavailable';
        const qrzKey = {
            found: 'qrzPassed', 'not-found': 'qrzMissed',
            disabled: 'qrzDisabled', unavailable: 'qrzUnavailable'
        }[item.qrz && item.qrz.status] || 'qrzError';
        return t('op.suspect.' + scpKey) + t('op.suspect.sep') + t('op.suspect.' + qrzKey);
    }

    function renderSuspects() {
        const host = $('#opSuspicious');
        const credit = '<div class="op-scp-credit">' + esc(t('op.suspect.scpCredit')) + '</div>';
        if (!ctx.settings.opSuspiciousCheck) {
            host.innerHTML = '<div class="op-empty">' + esc(t('op.suspect.empty')) + '</div>' + credit;
            return;
        }
        // 只显示当前席位的记录：其他席位即使有待确认项也留在内存里，切回时再显示。
        const allowed = new Set(visibleSeats().map(String));
        const rank = item => item.status === 'failed' ? 0 : item.status === 'checking' ? 1 : 2;
        const list = [...state.suspects.values()]
            .filter(item => allowed.has(String(item.seat)))
            .sort((a, b) => rank(a) - rank(b) || timeOf(b.ts) - timeOf(a.ts));
        if (!list.length) {
            host.innerHTML = '<div class="op-empty">' + esc(t('op.suspect.empty')) + '</div>' + credit;
            return;
        }
        host.innerHTML = list.map(item => {
            const radio = radioTheme(item.radioNr);
            const failed = item.status === 'failed' || item.status === 'not-found';
            const statusClass = item.status === 'passed' ? ' passed'
                : failed ? ' failed'
                : item.status === 'checking' ? ' checking' : ' unverified';
            return '<div class="op-suspect ' + radio + statusClass + '">' +
                '<div class="op-suspect-head"><b>' + esc(item.call) + '</b><span>' +
                esc(t('op.suspect.radio', {n: item.radioNr})) + ' · ' +
                esc(bandKey(item.band || bandLabel(item.freqKhz))) + ' · ' +
                esc(new Date(item.ts).toISOString().slice(11, 16) + 'Z') + '</span></div>' +
                '<div class="op-suspect-reason">' + esc(suspectReason(item)) + '</div>' +
                (failed
                    ? '<div class="op-suspect-note">' + esc(t('op.suspect.note')) + '</div>' +
                        '<div class="op-suspect-actions">' +
                        '<button type="button" class="primary" data-op-ok="' + esc(item.key) + '">' +
                        esc(t('op.suspect.ok')) + '</button>' +
                        '<button type="button" class="warn" data-op-fixed="' + esc(item.key) + '">' +
                        esc(t('op.suspect.fixed')) + '</button></div>'
                    : '') +
            '</div>';
        }).join('') + credit;
    }

    /* 图例的一行：SO2R 说的是同一台机器上的两个电台，措辞保持「电台 1/2」；
     * 其余赛制按席位编号说话，和席位铭牌上的序号同一个口径。 */
    function mapLegendLabel(key) {
        const number = seatNumber(key);
        if (category() === 'SO2R' && (number === 1 || number === 2)) {
            return t(number === 1 ? 'op.map.legend.radio1' : 'op.map.legend.radio2');
        }
        return seatNameOf(key);
    }

    /**
     * 图源下拉：选项顺序就是 OP_MAP_SOURCES（离线 + 在线瓦片），
     * 名称复用设置里的底图文案，切语言时由 renderTitles() 重新填。
     */
    function renderMapSources() {
        const select = $('#opMapSource');
        if (!select) return;
        select.setAttribute('aria-label', t('settings.field.tiles.label'));
        /* 头部放不下额外的标签文字，悬停时用同一条「底图」文案点明这是切换器。 */
        select.setAttribute('title', t('settings.field.tiles.label'));
        select.innerHTML = OP_MAP_SOURCES.map(key => '<option value="' + esc(key) + '">' +
            esc(t('settings.field.tiles.option.' + key)) + '</option>').join('');
        select.value = state.map ? state.map.provider : preferredMapSource();
    }

    function renderMapLegend() {
        const current = String(currentSeat());
        /* 只列图上真的画了线的席位，一个都没有就退回本席位，图例不会空白。 */
        const keys = mapSeatKeys(current).filter(key => qsosFor(key).length);
        if (!keys.length) keys.push(current);
        const parts = keys.map(key => '<span' + (String(key) === current ? ' class="own"' : '') +
            '><i style="background:var(--op-r' + seatLane(key) + ')"></i>' +
            esc(mapLegendLabel(key)) + '</span>');
        parts.push('<span><i style="background:var(--map-open)"></i>' + esc(t('op.map.legend.home')) + '</span>');
        parts.push('<span><i style="background:var(--map-spot);border-radius:1px"></i>' +
            esc(t('op.map.legend.spot')) + '</span>');
        $('#opMapLegend').innerHTML = parts.join('');
        /* 在线瓦片没有内嵌署名控件（attributionControl 关着），角标位就是署名；
         * 离线底图仍说明它画的是内置海岸线与国界。 */
        const source = state.map ? state.map.provider : 'offline';
        $('#opMapCredit').textContent = source === 'offline'
            ? t('op.map.fixedBorders')
            : t('settings.field.tiles.option.' + source);
    }

    /* SPOT rows carry no seat field, so a seat owns the spots its own radio
     * could have produced: same band, same mode family. Both sides are read
     * with the same ruler (the shared kHz band table, one mode vocabulary), so
     * the labels can never disagree across a case or a VHF boundary. A side
     * that cannot be determined widens the match instead of hiding data. */
    function modeFamily(value) {
        const mode = String(value || '').trim().toUpperCase();
        if (!mode) return '';
        if (/\bCW\b/.test(mode)) return 'CW';
        if (/\b(SSB|USB|LSB|AM|FM|PHONE)\b/.test(mode)) return 'PHONE';
        if (/FT8|FT4|RTTY|PSK|JT65|JT9|JS8|MFSK|OLIVIA|CONTESTIA|DOMINO|HELL|THOR|THROB|DIGI/.test(mode)) return 'DIGI';
        return '';
    }

    function spotsForSeat(key) {
        const now = Date.now();
        const radio = radioOf(key);
        const freq = Number(radio && radio.freqKhz);
        /* 时间窗按 SPOT 自己的模式取 settings.ttl（与 SPOT 页同一口径），
         * 不再是 mySpotTtl：设置里改「标记存活（分钟）」必须在这张地图上也算数。 */
        const live = [];
        state.mySpots.forEach(spot => {
            const bornAt = bornAtOf(spot);
            const dieAt = dieAtOf(bornAt, ttlForMode(ctx.settings, spot.mode));
            if (now >= dieAt) return;
            live.push(Object.assign({}, spot, {_bornAt: bornAt === null ? now : bornAt, _dieAt: dieAt}));
        });
        /* No radio state for this seat yet: the whole station's spots stay on
         * the map rather than an empty one. */
        if (!freq) return live;
        const band = bandOfKhz(freq);
        const mode = modeFamily(radio.mode);
        return live.filter(spot => {
            const spotFreq = Number(spot.freq);
            if (!spotFreq || bandOfKhz(spotFreq) !== band) return false;
            const spotMode = modeFamily(spot.mode) || modeFamily(spot.comment);
            return !mode || !spotMode || spotMode === mode;
        });
    }

    /* 地图上的席位泳道：颜色按席位编号取 --op-r1..--op-r6，和席位铭牌上印的
     * 序号同一个口径；席位多于 6 个时循环复用，编号仍然分得开。 */
    const MAP_LANES = 6;

    function seatLane(key) {
        return ((seatNumber(key) - 1) % MAP_LANES) + 1;
    }

    /* 画进地图的席位 = 当前席位列表 ∪ QSO 里真实出现过的席位。
     * 席位被清理掉（掉线、重连抖动）之后它的历史 QSO 还得留在图上，
     * 所以不能只按 seatChoices 取，否则老席位的线会凭空消失。 */
    function mapSeatKeys(current) {
        const keys = orderedSeatChoices().map(choice => String(choice.value));
        const seen = new Set(keys);
        [...state.qsos.values()].forEach(qso => {
            const seat = seatOfQsoKey(qso);
            if (!seen.has(seat)) {
                seen.add(seat);
                keys.push(seat);
            }
        });
        if (!seen.has(String(current))) keys.push(String(current));
        return keys;
    }

    /* 本席位与其他席位的 QSO 都要上图：每个席位各自截断，本席位不会被
     * 别的席位挤出画面；行上带 seatLane/ownSeat，由 op-map 决定线宽与颜色。 */
    function mapQsos(current, limit) {
        const keys = mapSeatKeys(current);
        const own = String(current);
        const perSeat = Math.max(20, Math.floor(limit / Math.max(1, keys.length)));
        const now = Date.now();
        const ttl = qsoTtlMs(ctx.settings);
        const rows = [];
        keys.forEach(seat => {
            /* 先按 qsoTtl 剪掉过期 QSO 再截数量：顺序反过来会让过期标记吃掉
             * 名额，图上留下的反而是最老的那批。 */
            qsosFor(seat)
                .map(qso => {
                    const bornAt = bornAtOf(qso);
                    return {
                        qso,
                        bornAt: bornAt === null ? now : bornAt,
                        dieAt: dieAtOf(bornAt, ttl)
                    };
                })
                .filter(item => now < item.dieAt)
                .slice(-perSeat)
                .forEach(item => {
                    rows.push(Object.assign({}, item.qso, {
                        seatLane: seatLane(seat),
                        ownSeat: (seatKeyForLive(seat) || seat) === own,
                        _bornAt: item.bornAt,
                        _dieAt: item.dieAt
                    }));
                });
        });
        return rows;
    }

    function renderMap() {
        if (!state.map) return;
        const home = homeLatLon();
        state.map.setHome(home);
        state.map.setCoverage(activeAzimuth());
        const limit = Math.min(600, Math.max(60, Number(ctx.settings.qsoMax) || 1500));
        const key = currentSeat();
        state.map.setData({
            /* Seat ownership is decided here, by the same rule every other
             * seat-scoped number on this page uses. radioNr is not usable:
             * every M2 instance reports 1, and the column is often missing. */
            qsos: mapQsos(key, limit),
            spots: spotsForSeat(key),
            radioFilter: 'all'
        });
        renderMapLegend();
    }

    /* 地图顶部的方位提示：拖动预览与松开后的目标方位都常驻显示，
     * 只有离开目标（到位/换席位/换旋转器/再次取点）才收起。 */
    function showMapFlag(text, sticky) {
        let flag = document.getElementById('opMapFlag');
        if (!flag) {
            flag = document.createElement('div');
            flag.id = 'opMapFlag';
            flag.className = 'op-map-flag';
            $('.op-map-wrap').appendChild(flag);
        }
        flag.textContent = text;
        flag.classList.add('show');
        clearTimeout(flag._timer);
        flag._timer = null;
        if (!sticky) flag._timer = setTimeout(() => flag.classList.remove('show'), 2600);
    }

    function hideMapFlag() {
        const flag = document.getElementById('opMapFlag');
        if (!flag) return;
        clearTimeout(flag._timer);
        flag._timer = null;
        flag.classList.remove('show');
    }

    /* 只有重新取点、切席位或换旋转器才收掉人工目标：
     * 旋转器到位、超时、指令完成都不再清除，覆盖扇区与方位文字一直保留。 */
    function clearRotorTarget() {
        state.rotorTarget = null;
        rotorTargets.clear();
        hideMapFlag();
        if (state.map) state.map.clearTarget();
    }

    function handleMapBearing(deg, info) {
        const rotator = rotatorDevice();
        if (!rotator || info && info.blocked) {
            showMapFlag(t('op.map.rotatorOff'));
            if (state.map) state.map.clearTarget();
            return;
        }
        state.rotorTarget = Math.round(deg);
        rotorTargets.set(rotator.id, state.rotorTarget);
        /* 点击地图即进入「正在转向…」：表盘下方马上给状态，地图上的目标方位
         * 文字也已经写好，操作员不用盯着表盘等 1–4 秒的回执。 */
        markRotorPending(rotator.id, rotorTurningText(state.rotorTarget));
        void sendDeviceCommand(rotator.id, {command: 'rotate', azimuth: state.rotorTarget}, {seat: commandSeat()})
            .then(result => {
                const ok = !!result && result.ok !== false;
                markRotorPending(rotator.id, null);
                if (!ok) {
                    /* 指令没被接受也保留这次人工选取：扇区与目标光束停在目标方位，
                     * 失败原因用 toast 说明，不能把刚点出来的覆盖区域抹掉。 */
                    showMapFlag(t('op.map.target', {deg: state.rotorTarget}), true);
                    opToast(t('op.device.commandFailed') + errorNote(result));
                    renderBottom();
                    return;
                }
                showMapFlag(t('op.map.target', {deg: state.rotorTarget}), true);
                /* 接受也回一条 toast：点完地图没有任何确认时，操作员分不清是
                 * 没点上还是设备没动。 */
                opToast(t('op.device.rotator.target', {deg: state.rotorTarget}) + ' · ' +
                    t('op.device.commandSent'));
                void loadDevices();
                renderBottom();
            })
            .catch(error => {
                markRotorPending(rotator.id, null);
                showMapFlag(t('op.map.target', {deg: state.rotorTarget}), true);
                opToast(t('op.device.commandFailed') + errorNote(null, error));
                renderBottom();
            });
    }

    function claimControls(key, radio) {
        const claims = frequencyClaims();
        const stableOfClaim = claim => seatKeyForLive(String(claim.seat)) || String(claim.seat);
        const own = claims.find(claim => stableOfClaim(claim) === String(key));
        // 占频 API 仍按实时席位键记账：用本席位第一个实时键提交，服务端照旧能取到电台状态。
        const claimSeat = liveKeysOf(key).find(live => String(live).includes(':')) ||
            liveKeysOf(key)[0] || String(key);
        const freqKhz = Number(radio && radio.freqKhz);
        const occupied = claims.find(claim => Number.isFinite(freqKhz) &&
            Number(claim.freqKhz).toFixed(3) === freqKhz.toFixed(3));
        let note;
        let button;
        if (own) {
            note = t('op.claim.owned', {freq: own.freqKhz});
            button = '<button type="button" class="op-mini op-claim-btn" data-op-claim="release" data-seat="' +
                esc(claimSeat) + '" data-freq="' + own.freqKhz + '">' + esc(t('op.claim.release')) + '</button>';
        } else {
            note = occupied
                ? t('op.claim.occupiedBy', {seat: seatNameOf(occupied.seat)})
                : t('op.claim.free');
            button = '<button type="button" class="op-mini op-claim-btn" data-op-claim="claim" data-seat="' +
                esc(claimSeat) + '" data-freq="' + (Number.isFinite(freqKhz) ? freqKhz : '') + '"' +
                (occupied || !Number.isFinite(freqKhz) || freqKhz <= 0 ? ' disabled' : '') + '>' +
                esc(t('op.claim.claim')) + '</button>';
        }
        const feedback = state.claimFeedback && state.claimFeedback.seat === String(key)
            ? '<span class="op-claim-feedback' + (state.claimFeedback.bad ? ' bad' : '') + '">' +
                esc(state.claimFeedback.text) + '</span>' : '';
        return '<div class="op-claim"><span>' + esc(note) + '</span>' + button + '</div>' + feedback;
    }

    function deviceSnapshot() {
        return state.devices;
    }

    function deviceById(id) {
        const snapshot = deviceSnapshot();
        const list = snapshot && Array.isArray(snapshot.devices) ? snapshot.devices : [];
        return list.find(device => String(device.id) === String(id)) || null;
    }

    /** 本席位链路（服务端算好的实际路径）；投影没有结论时返回空数组。 */
    function seatChain() {
        const hit = seatOwnership();
        return hit && Array.isArray(hit.view.chain) ? hit.view.chain : [];
    }

    /** 链路里指定类型的设备：只认当前接通天线这条路径，链路外的一律不返回。 */
    function chainDevice(type) {
        const item = seatChain().find(entry => entry.type === type);
        return item ? deviceById(item.device_id) : null;
    }

    /* 双链路：服务端把两副天线的旋转器/塔按 device id 去重后放在
     * rotator_ids / tower_ids；旧快照没有数组时退回 chain 里的第一台。 */
    function chainDevices(field, type) {
        const hit = seatOwnership();
        const view = hit ? hit.view : null;
        const ids = view && Array.isArray(view[field]) ? view[field] : [];
        if (ids.length) return ids.map(deviceById).filter(Boolean);
        const one = chainDevice(type);
        return one ? [one] : [];
    }

    function rotatorDevices() {
        return chainDevices('rotator_ids', 'rotator');
    }

    function towerDevices() {
        return chainDevices('tower_ids', 'tower');
    }

    /* 塔卡片：只显示当前接通天线的最近 tower 祖先（父链由服务端 resolveTower 推导）。
     * 切换器/矩阵不出卡片——它们只是链路里的路由节点，天线选择就是链路入口。
     * 超过 1 小时没有 UDP 与 TX 源上报的席位，按钮直接禁用（服务端也会拒绝）。 */
    function seatLocked() {
        const hit = seatOwnership();
        return !!(hit && hit.view && hit.view.locked);
    }

    /* 手动塔没有真实回执：按下 / 松开先本地改状态并立刻重绘，等快照回报同值
     * 再交还给服务端。没有这层时，松开后要等下一轮快照才知道已经停止，
     * 慢链路上会停在「上升中」好几秒。 */
    const towerLocal = new Map();

    function setTowerLocal(id, direction) {
        towerLocal.set(String(id), {direction: String(direction || ''), at: Date.now()});
    }

    function towerDirectionOf(tower, entry) {
        const key = String(tower.id);
        const remote = String((entry || {}).tower_direction || '').toLowerCase();
        const local = towerLocal.get(key);
        /* 快照已经证实本地值就撤掉覆盖，之后完全听服务端；超过 10 秒未证实
         * 也撤掉，避免别的席位动塔后本地一直显示旧状态。松手后的「已停止」
         * 多守 2 秒：最后几条按住帧可能还在路上，不能让界面闪回「上升中」。 */
        if (local && Date.now() - local.at <= 10000) {
            /* 还按着就只认本地方向：慢链路上服务端心跳可能短暂过期，
             * 不能让界面在按住期间闪回「已停止」。 */
            if (state.towerHold === key) return local.direction;
            const shield = local.direction === '' ? 2000 : 0;
            if (remote === local.direction && Date.now() - local.at >= shield) towerLocal.delete(key);
            else return local.direction;
        } else if (local) {
            towerLocal.delete(key);
        }
        return remote;
    }

    function renderTower() {
        const host = $('#opTower');
        if (!host) return;
        const note = $('#opTowerNote');
        const card = $('.op-tower-card');
        const towers = towerDevices();
        /* 没有塔就整张卡收起（不占左列的间距），下面的对手情报自然上移。 */
        if (card) card.classList.toggle('hidden', !towers.length);
        if (!towers.length) {
            if (note) note.textContent = '';
            host.innerHTML = '';
            return;
        }
        const locked = seatLocked();
        /* 塔名已经在卡片头里写了一次，标题旁的说明只留锁定提示，不再重复塔名。 */
        if (note) note.textContent = locked ? t('op.seat.locked') : '';
        const controls = (deviceSnapshot() || {}).controls || {};
        host.innerHTML = towers.map(tower => {
            const entry = controls[String(tower.id)] || {};
            const direction = towerDirectionOf(tower, entry);
            /* 两席同一套读法：没有方向就写「已停止」，不再按“是否操作过”
             * 决定印不印，否则没动过的席位 2 会缺一行状态。 */
            const stateKey = direction === 'up' ? 'op.tower.state.up'
                : direction === 'down' ? 'op.tower.state.down'
                    : 'op.tower.state.stopped';
            return '<div class="op-device" data-op-device="' + esc(tower.id) + '">' +
                '<div class="op-device-head"><b>' + esc(tower.name || tower.id) + '</b>' +
                '<i class="op-tower-state' + (direction ? ' moving' : '') + '">' +
                    esc(t(stateKey)) + '</i>' +
                '<span>' + esc(t('dev.type.tower')) + '</span></div>' +
                '<div class="op-device-controls">' +
                    '<button type="button" data-op-tower="up"' + (locked ? ' disabled' : '') + '>' +
                        esc(t('op.device.tower.up')) + '</button>' +
                    '<button type="button" data-op-tower="down"' + (locked ? ' disabled' : '') + '>' +
                        esc(t('op.device.tower.down')) + '</button>' +
                    '<button type="button" data-op-tower="stop"' + (locked ? ' disabled' : '') + '>' +
                        esc(t('op.device.tower.stop')) + '</button>' +
                '</div>' +
                '<span class="op-device-result"></span></div>';
        }).join('');
    }

    function commandSeat() {
        const seat = String(currentSeat() || '');
        // 请求头统一用稳定席位键 S1；旧实时键只在没有计划表时原样带出。
        return /^S\d+$/i.test(seat) ? seat.toUpperCase() : (seat || 'OP');
    }

    /* Accumulated (un-wrapped) needle angles so the compass always turns the
     * short way across the 0/360 seam instead of spinning a full circle. Reset
     * whenever the panel is rebuilt for a different rotator or seat. */
    /* SO2R 双链路会有多张罗盘：角度按旋转器 id 各记一份，避免互相带动。 */
    const needleAngles = new Map();
    const targetAngles = new Map();
    /* 双链路时每台旋转器各记自己的指令目标，微调不会从邻座角度起算。 */
    const rotorTargets = new Map();
    /* 转向指令在途：按下/点击的那一瞬间就写「正在转向…」，不等下一轮快照。
     * 命令回执一到就撤掉，之后交给设备的 motion_state。 */
    const rotorPending = new Map();

    function shortestDelta(from, to) {
        let d = (to - from) % 360;
        if (d > 180) d -= 360;
        if (d < -180) d += 360;
        return d;
    }

    /* 快捷转向：一排用户自定义按钮（最多 8 格），名称与角度全手填，
     * 空槽就是空槽，没有内置八方位默认值。存服务端，按“席位 + 旋转器”
     * 分开，换浏览器 / 清缓存都不丢。 */
    const PRESET_COUNT = 8;
    let antennaDirty = false;
    /* 「编辑快捷转向」开关：打开后点快捷格改配置，关闭时点格直接转向。 */
    let presetEditMode = false;
    // 当前天线控制面板所聚焦的旋转器 id，用于识别「换了一台旋转器」。
    let rotorFocusId = '';
    let presetEditing = null;
    let presetRotatorId = '';
    let pressTimer = null;
    let pressLongFired = false;
    let pressIndex = null;
    let pressRotatorId = '';
    /* 指针序列已经处理过快捷格时置位，避免随后的 click 再触发一次；
     * 键盘/脚本直接 click（没有 pointerdown）时用它走同一条 activatePreset。 */
    let presetPointerHandled = false;
    let jogTimer = null;
    let jogRepeat = null;
    let jogLongFired = false;
    let jogRotator = null;
    let jogCurrent = null;
    let jogDir = 0;
    /* 一次按住只回一条成功 toast：长按是每 350ms 一步的连发，每步都弹会刷屏。 */
    let jogNotified = false;

    const normDeg = value => ((Math.round(Number(value)) % 360) + 360) % 360;

    /** 服务端预设表：seats[S1][rotator_id] = [slot...]。 */
    function presetStore(rotator) {
        const snapshot = deviceSnapshot();
        const seats = snapshot && snapshot.rotator_presets && snapshot.rotator_presets.seats;
        const bySeat = seats && seats[String(currentSeat())];
        const list = bySeat && rotator ? bySeat[String(rotator.id)] : null;
        return Array.isArray(list) ? list : [];
    }

    function presetAt(index, rotator) {
        const item = presetStore(rotator)[index];
        if (!item) return null;
        const azimuth = Number(item.azimuth);
        if (!Number.isFinite(azimuth)) return null;
        return {label: String(item.label || '').slice(0, 24), azimuth: normDeg(azimuth)};
    }

    function writePreset(index, value, rotator) {
        if (!rotator) return;
        const list = presetStore(rotator).slice(0, PRESET_COUNT);
        while (list.length < PRESET_COUNT) list.push(null);
        list[index] = value
            ? {label: String(value.label || '').slice(0, 24), azimuth: normDeg(value.azimuth)}
            : null;
        const snapshot = deviceSnapshot();
        if (snapshot) {
            snapshot.rotator_presets = snapshot.rotator_presets || {slot_count: PRESET_COUNT, seats: {}};
            snapshot.rotator_presets.seats = snapshot.rotator_presets.seats || {};
            const seat = String(currentSeat());
            snapshot.rotator_presets.seats[seat] = snapshot.rotator_presets.seats[seat] || {};
            snapshot.rotator_presets.seats[seat][String(rotator.id)] = list;
        }
        antennaDirty = true;
        renderBottom();
        /* 存服务端；失败保留旧值并明确提示，不能假装已经存下。成功也给一条
         * 确认：编辑器保存后就关闭了，没有提示时操作员分不清存没存上。 */
        void saveRotatorPreset(String(currentSeat()), String(rotator.id), list)
            .then(() => opToast(t(value
                ? 'op.device.rotator.presetSaved' : 'op.device.rotator.presetCleared')))
            .catch(error => {
                opToast(t('op.device.rotator.presetFailed') + errorNote(null, error));
                void loadDevices();
            });
    }

    /* The quick-turn editor opens as a modal popup on <body>, not as a panel
     * inside the narrow antenna card: an inline form had nowhere to grow and
     * shoved the dial around. Keeping it off the card also means the periodic
     * rotator poll (which never rebuilds this node) cannot disturb a half-typed
     * name or angle. */
    function presetOverlay() {
        let el = document.getElementById('opPresetOverlay');
        if (!el) {
            el = document.createElement('div');
            el.id = 'opPresetOverlay';
            el.className = 'op-preset-overlay hidden';
            document.body.appendChild(el);
        }
        return el;
    }

    function renderPresetEditor() {
        const el = presetOverlay();
        if (presetEditing === null) {
            el.classList.add('hidden');
            el.innerHTML = '';
            return;
        }
        const preset = presetAt(presetEditing, deviceById(presetRotatorId) || rotatorDevice());
        el.innerHTML =
            '<div class="op-preset-backdrop" data-op-preset-cancel></div>' +
            '<div class="op-ant-editor op-preset-dialog" role="dialog" aria-modal="true">' +
            '<div class="op-preset-title">' +
            esc(t('op.device.rotator.preset', {n: presetEditing + 1})) + '</div>' +
            '<div class="op-ant-editor-fields">' +
            '<label>' + esc(t('op.device.rotator.presetName')) +
            '<input data-op-preset-name type="text" maxlength="24" value="' + esc(preset ? preset.label : '') + '"></label>' +
            '<label>' + esc(t('op.device.rotator.presetAngle')) +
            '<input data-op-preset-angle type="number" min="0" max="360" step="1" inputmode="numeric" value="' +
            (preset ? preset.azimuth : '') + '"></label></div>' +
            '<div class="op-preset-error" data-op-preset-error></div>' +
            '<div class="op-ant-editor-actions">' +
            '<button type="button" data-op-preset-save>' + esc(t('op.device.rotator.presetSave')) + '</button>' +
            '<button type="button" data-op-preset-clear>' + esc(t('op.device.rotator.presetClear')) + '</button>' +
            '<button type="button" data-op-preset-cancel>' + esc(t('op.device.rotator.presetCancel')) + '</button>' +
            '</div></div>';
        el.classList.remove('hidden');
        const nameEl = el.querySelector('[data-op-preset-name]');
        if (nameEl) nameEl.focus();
    }

    function openPresetEditor(index, rotatorId) {
        presetEditing = index;
        presetRotatorId = String(rotatorId || (rotatorDevice() ? rotatorDevice().id : ''));
        renderPresetEditor();
    }

    function closePresetEditor() {
        presetEditing = null;
        presetRotatorId = '';
        renderPresetEditor();
    }

    /* 编辑器/保存/清除都对准打开它的那台旋转器，不能回落到主旋转器。 */
    function presetEditorRotator() {
        return deviceById(presetRotatorId) || rotatorDevice();
    }

    function savePresetFromForm(index) {
        const el = presetOverlay();
        const nameEl = el.querySelector('[data-op-preset-name]');
        const angleEl = el.querySelector('[data-op-preset-angle]');
        if (!nameEl || !angleEl) { closePresetEditor(); return; }
        const errorEl = el.querySelector('[data-op-preset-error]');
        const fail = (text, focusEl) => {
            if (errorEl) errorEl.textContent = text;
            if (focusEl) focusEl.focus();
        };
        /* 空名称不能悄悄回落成「快捷转向 N」：操作员以为存了自己的名字，
         * 实际存的是默认名。角度必须显式给出且落在 0–360，400 不能被
         * normDeg 折成 40 悄悄存下。 */
        const name = String(nameEl.value || '').trim().slice(0, 24);
        const raw = String(angleEl.value || '').trim();
        const azimuth = Number(raw);
        if (!name) return fail(t('op.device.rotator.nameRequired'), nameEl);
        if (raw === '' || !Number.isFinite(azimuth) || azimuth < 0 || azimuth > 360) {
            return fail(t('op.device.rotator.angleRequired'), angleEl);
        }
        const rotator = presetEditorRotator();
        closePresetEditor();
        writePreset(index, {label: name, azimuth: normDeg(azimuth)}, rotator);
    }

    function clearPreset(index) {
        const rotator = presetEditorRotator();
        closePresetEditor();
        writePreset(index, null, rotator);
    }

    /* Fire a preset. Short click steers straight to its bearing; the separate
     * 「编辑快捷转向」toggle (or a long press) opens the editor instead, so the
     * primary click never turns into a configuration dialog. */
    function activatePreset(index, rotatorId) {
        const rotator = deviceById(rotatorId) || rotatorDevice();
        if (presetEditMode) {
            openPresetEditor(index, rotator ? rotator.id : '');
            return;
        }
        const preset = presetAt(index, rotator);
        if (!preset) {
            openPresetEditor(index, rotator ? rotator.id : '');
            return;
        }
        if (!rotator) return;
        rotorTargets.set(rotator.id, preset.azimuth);
        const primary = rotatorDevice();
        if (!primary || String(primary.id) === String(rotator.id)) {
            state.rotorTarget = preset.azimuth;
        }
        /* 走统一的下发通道：失败时卡片内联文字和顶部 toast 都会出现。
         * 此前这里用 .catch 把错误吞掉，快捷转向失败在首屏完全看不到。 */
        const card = document.querySelector(
            '.op-antenna[data-op-device="' + String(rotator.id) + '"]');
        const target = (card && card.querySelector('[data-op-preset="' + index + '"]')) || $('#opBottom');
        void runDeviceCommand(target, rotator, {command: 'rotate', azimuth: preset.azimuth});
    }

    function presetDown(index, rotatorId) {
        pressIndex = index;
        pressRotatorId = String(rotatorId || '');
        pressLongFired = false;
        presetPointerHandled = true;
        clearTimeout(pressTimer);
        pressTimer = setTimeout(() => {
            pressLongFired = true;
            openPresetEditor(index, pressRotatorId);
        }, 500);
    }

    function presetUp() {
        clearTimeout(pressTimer);
        pressTimer = null;
        if (!pressLongFired && pressIndex !== null) activatePreset(pressIndex, pressRotatorId);
        pressLongFired = false;
        pressIndex = null;
        pressRotatorId = '';
    }

    /* Left / right trim: a tap nudges ±1°, holding repeats ±10° and accumulates
     * the commanded target so a run of presses actually travels. The rotator's
     * own interlock still refuses a new bearing mid-travel; those refusals land
     * in the command feedback like any other rotate. */
    function jogBaseValue(rotator) {
        const snap = deviceSnapshot();
        const view = (snap && (snap.rotators || {})[rotator.id]) || {};
        const commanded = rotorTargets.get(rotator.id);
        if (Number.isFinite(commanded)) return normDeg(commanded);
        const physical = Number(view.physical_azimuth);
        return Number.isFinite(physical) ? normDeg(physical) : null;
    }

    function jogSend(rotator, target) {
        rotorTargets.set(rotator.id, target);
        const primary = rotatorDevice();
        // 地图目标光束只跟随主旋转器；第二台的目标只留在本地，避免画错方位。
        if (!primary || String(primary.id) === String(rotator.id)) state.rotorTarget = target;
        /* 左右微调点下去也先写「正在转向…」，不等回执；回执到了和转向/停止
         * 一样给一条成功 toast，被拒绝才改成失败说明。按住连发（每 350ms 一步）
         * 只提示第一次，免得刷屏。 */
        markRotorPending(rotator.id, rotorTurningText(target));
        return sendDeviceCommand(rotator.id, {command: 'rotate', azimuth: target},
            {seat: commandSeat()}).then(result => {
                markRotorPending(rotator.id, null);
                if (result && result.ok === false) {
                    opToast(t('op.device.commandFailed') + errorNote(result));
                    return null;
                }
                if (!jogNotified) {
                    jogNotified = true;
                    opToast(t('op.device.rotator.target', {deg: Math.round(target)}) + ' · ' +
                        t('op.device.commandSent'));
                }
                return result;
            }).catch(error => {
                markRotorPending(rotator.id, null);
                /* 微调也可能被设备拒绝（未配置通道、互锁），同样要能看见。 */
                opToast(t('op.device.commandFailed') + errorNote(null, error));
                return null;
            });
    }

    function jogClearTimers() {
        clearTimeout(jogTimer);
        clearTimeout(jogRepeat);
        jogTimer = null;
        jogRepeat = null;
    }

    function jogHoldStep() {
        if (!jogRotator) return;
        jogCurrent = normDeg(jogCurrent + jogDir * 10);
        void jogSend(jogRotator, jogCurrent);
    }

    function jogStart(rotator, dir) {
        if (!rotator) return;
        jogClearTimers();
        const base = jogBaseValue(rotator);
        if (base === null) return;
        jogRotator = rotator;
        jogDir = dir;
        jogCurrent = base;
        jogLongFired = false;
        jogNotified = false;
        /* 按下就写「正在转向…」：轻点要等 400ms 长按定时器之后才发命令，
         * 状态不能跟着一起等——先给这一格的方位，再把长按定时器挂上。 */
        markRotorPending(rotator.id, rotorTurningText(normDeg(base + dir)));
        jogTimer = setTimeout(() => {
            jogLongFired = true;
            jogHoldStep();
            jogRepeat = setInterval(jogHoldStep, 350);
        }, 400);
    }

    function jogRelease() {
        if (!jogTimer && !jogRepeat) return;
        jogClearTimers();
        if (!jogLongFired && jogRotator) void jogSend(jogRotator, normDeg(jogCurrent + jogDir));
        jogRotator = null;
        jogLongFired = false;
        renderBottom();
    }

    /* Returns the {antenna, rotator} pair this seat is actually routed to, or
     * null. The server's ownership projection links every antenna to its rotator
     * (`antennas[].rotator_id`, found by walking the mechanical parent chain) and
     * records which antennas this seat currently has switched in
     * (`by_seat[seat].ant_switch.routed`). Follow that routed set FIRST: it is
     * exactly what the 「切换天线」 button just changed, so the panel tracks the
     * antenna the operator selected instead of the band-reachable
     * `assigned` / `candidates` guess. Shared by rotatorDevice() (needs the
     * rotator) and the coverage heading (needs the antenna + its install offset). */
    function pickAntenna() {
        /* 只认服务端链路里的主天线：双链路时地图与摄像头跟随第一条链路，
         * 每台旋转器卡片仍各自读自己的设备状态。 */
        const hit = seatOwnership();
        const view = hit ? hit.view : null;
        const primaryId = view && view.primary_antenna_id
            ? String(view.primary_antenna_id) : '';
        const chain = seatChain();
        const item = primaryId
            ? chain.find(entry => String(entry.device_id) === primaryId)
            : chain.find(entry => entry.type === 'antenna');
        if (!item) return null;
        const own = (deviceSnapshot() && deviceSnapshot().ownership) || {};
        const antenna = (Array.isArray(own.antennas) ? own.antennas : [])
            .find(entry => String(entry.id) === String(item.device_id));
        if (!antenna) return null;
        return {antenna, rotator: rotatorDevices()[0] || null};
    }

    function rotatorDevice() {
        return rotatorDevices()[0] || null;
    }

    /* Map coverage heading = the ANTENNA's LIVE pointing (rotator physical + the
     * routed antenna's install offset, via the server-precomputed actual_azimuth),
     * kept distinct from the compass needle which shows the rotator's own physical
     * azimuth. 它刻意不读 state.rotorTarget：点击地图/预设/微调只是叠加一条
     * 目标光束（op-map.clearTarget 收尾），±30° 扇区必须始终跟着真实方位转。
     * install offset 为 0 时就是旋转器物理方位。 */
    function activeAzimuth() {
        const snap = deviceSnapshot();
        const rotator = rotatorDevice();
        if (!snap || !rotator) return null;
        const pick = pickAntenna();
        const offset = pick ? (Number(pick.antenna.install_offset_deg) || 0) : 0;
        if (pick) {
            const actual = Number(pick.antenna.actual_azimuth);
            if (Number.isFinite(actual)) return actual;
        }
        const view = (snap.rotators || {})[rotator.id] || {};
        const physical = Number(view.physical_azimuth);
        return Number.isFinite(physical) ? normDeg(physical + offset) : null;
    }

    /* 设备快照按到达顺序取用：慢链路上先发的轮询可能后到，旧快照覆盖新快照会
     * 让刚按下的塔/旋转器状态又退回上一步。只认最后一次发出的请求。 */
    let deviceLoadSeq = 0;
    /* 回读通常比 202 晚到一点：命令成功后再补两次近距离刷新，
     * 「已回执·未回读」在同一个刷新周期内消失，不用等 3 秒轮询。 */
    let deviceFollowUpTimer = null;

    /* 切换命令之后回读随时可能命中：按 400ms 连刷几轮（最多约 8 秒），
     * 一落定就停，绿色提示不必等下一轮 3 秒快照轮询。
     * 命令刚发出时快照可能还停在上一轮的「已确认」，不能因为这一刻
     * unconfirmed=false 就停——必须见过「未回读」再转成确认才算落定。 */
    let switchFollowTimer = null;

    function scheduleSwitchFollowUp() {
        if (switchFollowTimer) clearInterval(switchFollowTimer);
        let left = 20;
        let sawPending = false;
        const tick = () => {
            if (!state.active || left <= 0) {
                clearInterval(switchFollowTimer);
                switchFollowTimer = null;
                return;
            }
            left -= 1;
            void loadDevices().then(() => {
                if (antSwitchUnconfirmed) sawPending = true;
                if (sawPending && !antSwitchUnconfirmed && switchFollowTimer) {
                    clearInterval(switchFollowTimer);
                    switchFollowTimer = null;
                }
            });
        };
        switchFollowTimer = setInterval(tick, 400);
        tick();
    }

    function scheduleDeviceFollowUp() {
        if (deviceFollowUpTimer) clearTimeout(deviceFollowUpTimer);
        let rounds = 0;
        const step = () => {
            if (!state.active) return;
            void loadDevices();
            rounds += 1;
            if (rounds < 2) deviceFollowUpTimer = setTimeout(step, 700);
        };
        deviceFollowUpTimer = setTimeout(step, 350);
    }

    async function loadDevices() {
        const seq = ++deviceLoadSeq;
        try {
            const data = await getDevicesSnapshot();
            if (seq !== deviceLoadSeq) return;
            state.devices = data && data.ok ? data : null;
        } catch (error) {
            if (seq !== deviceLoadSeq) return;
            state.devices = null;
        }
        /* 席位来自 seat_plan，快照到达后必须重画铭牌：否则铭牌停在初始化时的
         * 「尚未绑定席位」，而功放/电台卡已经按快照显示「席位 1」。 */
        renderSeatOptions();
        renderBottom();
        renderAmps();
        renderBandOccupancy();
        renderAntSwitch();
        renderStationCard();
        renderCameraCard();
        applyOpLayout();
        if (state.map) state.map.setCoverage(activeAzimuth());
    }

    /* Antenna control: no device cards. SO2R 两条链路各自有一台旋转器，
     * 每台一张罗盘卡；地图扇区仍跟随主天线。 */
    function renderBottom() {
        /* 塔在独立卡片里，只显示当前接通天线的最近塔祖先。 */
        renderTower();
        const host = $('#opBottom');
        if (!host) return;
        const note = $('#opBottomNote');
        const rotators = rotatorDevices();
        const focusId = rotators.map(item => String(item.id)).join('|');
        if (focusId !== rotorFocusId) {
            rotorFocusId = focusId;
            /* 焦点换到另一台旋转器：上一台的目标方位、目标光束和超时计时器
             * 都要一起作废，否则旧天线的目标会带到新天线上。 */
            clearRotorTarget();
        }
        if (rotators.length) {
            if (note) note.textContent = rotators.map(item => item.name || item.id).join(' / ');
            const key = focusId + '|' + String(currentSeat());
            if (host.dataset.antennaKey !== key) closePresetEditor();
            if (host.dataset.antennaKey !== key || antennaDirty) {
                host.dataset.antennaKey = key;
                antennaDirty = false;
                needleAngles.clear();
                targetAngles.clear();
                host.innerHTML = rotators
                    .map((item, index) => antennaMarkup(item, index)).join('');
            }
            /* 双链路时每台旋转器各占半幅横向排布（罗盘在左、控件在右），
             * 两张卡连同全部控件在 1214–1440 四档宽度里都能一屏看到；
             * 单链路仍保持原来的整幅竖向版式。 */
            host.dataset.rotors = String(rotators.length);
            const views = (deviceSnapshot() || {}).rotators || {};
            rotators.forEach(item => updateAntenna(item, views[item.id] || {}));
            return;
        }
        delete host.dataset.antennaKey;
        delete host.dataset.rotors;
        closePresetEditor();
        if (note) note.textContent = deviceSnapshot() ? t('op.map.rotatorOff') : t('op.bottom.none');
        const keys = visibleSeats();
        const cards = keys.map(key => {
            const radio = radioOf(key);
            return '<div class="op-radio-card ' + radioTheme(key) + '"><b>' +
                esc(radioName(key)) + '</b><span>' +
                esc(radio && radio.freqKhz ? (bandOfKhz(radio.freqKhz) || '--') + ' ' + mini(radio.mode)
                    : t('op.radio.waiting')) +
                '</span>' + claimControls(key, radio) + '</div>';
        }).join('');
        const recent = [...state.qsos.values()].slice(-6).reverse().map(qso =>
            '<div class="op-recent-row"><span>' + esc(new Date(qso.ts).toISOString().slice(11, 16)) + 'Z</span>' +
            '<b>' + esc(qso.call) + '</b><span>' + esc(bandKey(qso.band || bandLabel(qso.freqKhz))) +
            '</span><span>' + esc(qso.mode || '') + '</span></div>').join('') ||
            '<div class="op-empty">' + esc(t('op.top.noQso')) + '</div>';
        host.innerHTML = '<div class="op-filler">' + cards +
            '<div class="op-recent"><div class="op-recent-row"><span></span><b>' +
            esc(t('op.bottom.recent')) + '</b><span></span><span></span></div>' + recent +
            '</div></div>';
    }

    /* 天线切换：按钮集合取自服务端沿 RF 连线的拓扑投影
     * （ownership.by_seat[seat].ant_switch.reachable）——同轴物理可达就列入，
     * 忽略切换器当前指向、也不按波段过滤。配色直接用 antennas[].switch_color_by_seat，
     * 与波段占用同一套语义：红=本席位接通、黄=他席占用、绿=空闲；
     * 前端不重算走线、不显示端口，也不显示占用者。 */
    /* 当前席位在 ownership 投影里的那条记录：by_seat 直接按稳定席位键
     * （S1）取，不再按 station:nr 后缀猜；计划表里没有就不是一个 OP 席位。 */
    function seatOwnership() {
        const bySeat = ((deviceSnapshot() || {}).ownership || {}).by_seat || {};
        const seat = String(currentSeat() || '');
        return bySeat[seat] ? {key: seat, view: bySeat[seat]} : null;
    }

    function antSwitchSeatHit() {
        return seatOwnership();
    }

    /* 切换器反馈是一条常驻行：快照刷新会重建 #opAntSwitch，
     * 提示必须写进没被替换的 #opAntSwitchNote，并在重绘后按状态恢复。 */
    let antSwitchNotice = null;
    /* 联动下发的「补刷目标」：服务端广播里带 switch_follow_up + 目标天线，
     * 记在这里供快照重绘识别「未回读 → 已确认」，成功提示与手动点天线同源。 */
    let bandLinkFollow = null;
    let antSwitchUnconfirmed = false;
    let antSwitchAcked = false;
    /* 上一次**已回读确认**接通的天线（id + 名称）。换口成功的提示要写成
     * 「已从 A 切换到 B」：只堆目标天线名里的波段/极化后缀，操作员看不出
     * 这次替掉了哪一路。页面刚开、首次切换时这里是 null，文案自动降级。 */
    let lastRoutedAntenna = null;
    /* 一次操作的结果只对「这一次操作」有意义：30 秒后自动撤掉，
     * 免得 broker 恢复、联动又切了几轮，OP 上还挂着上一轮的红字。
     * 回读确认后的绿色成功提示只留几秒（CSS 同步淡出），不占着标题行。 */
    const ANT_NOTICE_MAX_AGE_MS = 30000;
    const ANT_NOTICE_OK_AGE_MS = 6000;

    function noticeExpired() {
        if (!antSwitchNotice || !Number.isFinite(antSwitchNotice.at)) return false;
        const max = antSwitchNotice.level === 'good' ? ANT_NOTICE_OK_AGE_MS : ANT_NOTICE_MAX_AGE_MS;
        return Date.now() - antSwitchNotice.at > max;
    }

    /** 提示之后只要有一次成功（回读前进或下发被接受），旧的失败/未验证提示就让位。
     *
     * 不能再拿 `unconfirmed === false` 当条件：联动切换走的继电器矩阵只回
     * unverified、永远没有 ports，`unconfirmed` 恒为 true，红字就会一直挂到过期。
     * 这里只比较时间——失败当次刷新时 last_readback 还停在提示之前，不会被抹掉。 */
    function noticeSuperseded(info) {
        if (!antSwitchNotice || antSwitchNotice.level === 'ok' || antSwitchNotice.level === 'good') {
            return false;
        }
        const at = Number(antSwitchNotice.at);
        if (!Number.isFinite(at)) return false;
        const switches = (deviceSnapshot() || {}).switches || {};
        /* 只让这条走线上的切换器顶掉提示：别的切换器（或别的席位）的状态变化
         * 不能把「波段拦截」这类本设备的结论提前抹掉。 */
        const ids = info && Array.isArray(info.route_ids) && info.route_ids.length
            ? info.route_ids.map(String) : Object.keys(switches);
        return ids.some(id => {
            const sw = switches[id] || {};
            /* 只让「后续的新回读结果」覆盖：同一笔命令的 ACK 不构成新结果，
             * 否则 acked 会把这次命令自己的口位不一致提示顶掉。 */
            const ts = Date.parse(String(sw.last_readback || ''));
            return Number.isFinite(ts) && ts > at;
        });
    }

    /** 本次下发已被设备接受（202 且 ack 正常）：撤掉上一次留下的红/黄提示。 */
    function clearStaleAntSwitchNotice() {
        if (!antSwitchNotice) return;
        if (antSwitchNotice.level !== 'bad' && antSwitchNotice.level !== 'warn') return;
        antSwitchNotice = null;
        paintAntSwitchNote();
    }

    /** 本席位这条走线上，是否有切换器的回读口位与本次目标不一致。
     * 只用于把「已发送未回执」写得更具体（回读位置仍为 X），不作为成功依据。 */
    function antSwitchMismatch(info) {
        /* 允许传整席位视图，也允许直接传 ant_switch 投影（电台卡那边拿到的是后者）。 */
        const source = info || (seatOwnership() || {}).view;
        const ant = source && (source.ant_switch || (Array.isArray(source.route_ids) ? source : null));
        if (!ant) return null;
        const switches = (deviceSnapshot() || {}).switches || {};
        const ids = Array.isArray(ant.route_ids) && ant.route_ids.length
            ? ant.route_ids : Object.keys(switches);
        for (const id of ids) {
            const sw = switches[id] || {};
            const commanded = sw.commanded && typeof sw.commanded === 'object' ? sw.commanded : null;
            const ports = sw.ports && typeof sw.ports === 'object' ? sw.ports : null;
            if (!commanded || !ports) continue;
            for (const key of Object.keys(commanded)) {
                if (String(ports[key]) === String(commanded[key])) continue;
                return {port: key, value: String(ports[key])};
            }
        }
        return null;
    }

    /** 切换成功的唯一文案：手动点天线与频率联动触发必须说同一句话。
     * 口径按实际情况分档：设备按 msg_id 回执过才写「设备已回执」；
     * 只有回读位置对上的（联动不停等 ACK 的常态）写「回读已确认」，
     * 不能让界面写「已回执」而字段里 acked=false。 */
    function antSwitchSuccessText(antennaName, acked, fromName) {
        return successText(t, {
            to: String(antennaName || ''),
            /* 与目标同名的不算「来源」：同一副天线重复确认不该写成「已从 A 切到 A」。 */
            from: String(fromName || '') === String(antennaName || '') ? '' : String(fromName || ''),
            acked: acked === true
        });
    }

    /** 上一次已确认接通的天线名（原天线）；与目标同一副或未知时返回空串。 */
    function previousAntennaName(targetName) {
        const prev = lastRoutedAntenna;
        if (!prev || !prev.name) return '';
        return prev.name === targetName ? '' : prev.name;
    }

    /** 本席位这条走线上，切换器是否都按 msg_id 回执过本次命令。 */
    function routeSwitchAcked(info) {
        const ids = info && Array.isArray(info.route_ids) ? info.route_ids.map(String) : [];
        if (!ids.length) return false;
        const switches = (deviceSnapshot() || {}).switches || {};
        const list = ids.map(id => switches[id]).filter(Boolean);
        return list.length === ids.length && list.every(item => item.acked === true);
    }

    /** 切换成功的绿字只落一处：按下发确认的那一刻写。
     * 来源可以是服务端主动推的 switch-verified（联动/手动的后台回读命中），
     * 也可以是快照里「未回读 → 已确认」的跳变；两条路径文案完全相同。 */
    function announceSwitchSuccess(antennaId, acked, antennaName) {
        const id = String(antennaId || '');
        const given = String(antennaName || '').trim();
        if (!id && !given) return;
        const antennas = new Map((((deviceSnapshot() || {}).ownership || {}).antennas || [])
            .map(item => [String(item.id), item]));
        const antenna = antennas.get(id) || {};
        /* 名字优先用广播/响应里带的：广播到达时页面可能还没有那一份快照，
         * 等快照会把绿字拖到下一次 3 秒轮询。 */
        const name = deviceLabel(given || antenna.name || id);
        /* 手动点击的 ACK 档先到、回读确认 0.1 秒后到：保鲜期内保持 ACK 档，
         * 否则同一句话会「（设备已回执）」→「（回读已确认）」闪一下。 */
        antSwitchNotice = nextSuccessNotice(antSwitchNotice, {
            text: antSwitchSuccessText(name, acked === true, previousAntennaName(name)),
            level: 'good',
            kind: 'switch',
            acked: acked === true,
            at: Date.now()
        });
        bandLinkFollow = null;
        paintAntSwitchNote();
    }

    function paintAntSwitchNote() {
        const note = $('#opAntSwitchNote');
        if (!note) return;
        if (noticeExpired()) antSwitchNotice = null;
        const mismatch = antSwitchMismatch();
        const pending = {
            /* 口位不一致优先于「已回执」：回读是有的，只是位置不对。 */
            text: mismatch
                ? (antSwitchAcked
                    ? t('op.antswitch.ackedMismatch', {pos: mismatch.value})
                    : t('op.antswitch.unackedMismatch', {pos: mismatch.value}))
                : (antSwitchAcked ? t('op.antswitch.acked') : t('op.antswitch.unconfirmed')),
            level: mismatch ? 'warn' : 'pending'
        };
        /* 按当前 acked/mismatch 现算的文案优先于上一轮留下的 pending 提示：
         * 同一台设备「先已回执、后一次命令丢 ACK」时，旧提示会挂满 6 秒，
         * 把这次真实的未回执状态盖住。bad/warn/good 结论仍按原优先级保留
         * （波段拦截、回读位置不一致这类原因不能被普通状态顶掉）。 */
        const live = antSwitchUnconfirmed ? pending : null;
        /* pending 与 warn 都是「过程状态」，同一台设备的新结果必须能盖掉；
         * 只有结论类（波段拦截 band、联动拒绝 link、失败 bad、成功 good）保留优先级。
         * 联动拒绝（无天线/被占用/候选不唯一）必须留住：这条走线同时又是
         * 「已发送，设备未回执」时，process 状态会把拒绝原因顶掉，现场表现
         * 就是「日志里有 no-antenna，页面什么也没写」。 */
        const keep = antSwitchNotice && (antSwitchNotice.kind === 'band'
            || antSwitchNotice.kind === 'link'
            || antSwitchNotice.level === 'bad' || antSwitchNotice.level === 'good');
        const stale = antSwitchNotice && !keep ? live : null;
        const show = stale || antSwitchNotice || live;
        note.textContent = show ? show.text : '';
        note.classList.toggle('op-antswitch-pending',
            !!show && (show.level === 'warn' || show.level === 'pending'));
        /* warn 单独留一个类：联动拒绝/波段拦截这类「结论型黄字」要能被断言，
         * 也让样式与 pending（过程状态）区分开。 */
        note.classList.toggle('warn', !!show && show.level === 'warn');
        note.classList.toggle('bad', !!show && show.level === 'bad');
        note.classList.toggle('good', !!show && show.level === 'good');
    }

    function renderAntSwitch() {
        const host = $('#opAntSwitch');
        if (!host) return;
        const note = $('#opAntSwitchNote');
        const antEmpty = key => {
            antSwitchUnconfirmed = false;
            antSwitchAcked = false;
            host.innerHTML = '<div class="op-empty">' + esc(t(key)) + '</div>';
            /* 该波段没有可用天线时，卡片会被换成一句空态；但「为什么不切」
             * （联动拒绝 link / 波段拦截 band）必须留着——清掉它，操作员就只剩
             * 一句「本波段无可用天线」，看不出是联动被拒还是自己没点。 */
            const keepNotice = !!antSwitchNotice && (antSwitchNotice.kind === 'link'
                || antSwitchNotice.kind === 'band');
            if (keepNotice) {
                paintAntSwitchNote();
                return;
            }
            if (note) {
                note.textContent = '';
                note.classList.remove('op-antswitch-pending');
                note.classList.remove('bad');
                note.classList.remove('good');
                antSwitchNotice = null;
            }
        };
        const snapshot = deviceSnapshot();
        if (!snapshot) {
            antEmpty('op.antswitch.loading');
            return;
        }
        const hit = antSwitchSeatHit();
        const info = hit ? hit.view.ant_switch : null;
        /* 没有投影 = 本席位没有绑定电台 / 没有 RF 连线：不列天线，
         * 更不能把所有天线都摆出来让未绑定席位操作（那等于自动认领）。 */
        if (!info || !Array.isArray(info.reachable)) {
            /* 建了电台节点却没在属性里填席位号时，seat_plan 只剩占位席，
             * OP 既没有席位也画不出走线。这不是链路缺陷，界面必须说清缺哪一步。 */
            const radios = (Array.isArray(snapshot.devices) ? snapshot.devices : [])
                .filter(device => device.type === 'radio');
            const bound = radios.filter(device => String((device.config || {}).seat || '').trim() !== '');
            antEmpty(radios.length && !bound.length ? 'op.antswitch.unbound' : 'op.antswitch.unknown');
            return;
        }
        if (!info.reachable.length) {
            /* 席位绑了电台号，但实时报文还没匹配上（计算机名/电台型号对不上）：
             * 这时没有波段就算不出可达天线，提示必须指向缺的那一项。 */
            const unmatched = !!hit && Array.isArray(hit.view.keys) && !hit.view.keys.length;
            antEmpty(unmatched ? 'op.antswitch.unmatched' : 'op.antswitch.none');
            return;
        }
        /* 记下上一轮是否还在等待回读，用来识别「本轮刚刚确认」的跳变。 */
        const wasUnconfirmed = antSwitchUnconfirmed;
        /* 新一轮快照已回读确认通路：上一轮的失败/未验证提示作废。 */
        if (noticeSuperseded(info)) antSwitchNotice = null;
        const antennas = new Map(((snapshot.ownership || {}).antennas || [])
            .map(item => [String(item.id), item]));
        const routed = new Set((Array.isArray(info.routed) ? info.routed : []).map(String));
        const chips = info.reachable.map(id => {
            const antenna = antennas.get(String(id)) || {};
            const color = (antenna.switch_color_by_seat || {})[hit.key] || 'green';
            const cls = color === 'red' ? 'occupied' : color === 'yellow' ? 'preempted' : 'free';
            /* 当前接通的那一副单独加一个描边：席位色（红/黄/绿）表达归属，
             * 描边表达「就是这一路」，不再让选中态和失败提示抢同一个红。 */
            const current = routed.has(String(id));
            // 标签只显示天线名称，占用者与波段都不显示。
            const name = deviceLabel(antenna.name || id);
            return '<button type="button" class="op-antswitch-btn ' + cls +
                (current ? ' is-current' : '') + '" data-op-ant-route="' + esc(id) +
                '" aria-pressed="' + (current ? 'true' : 'false') +
                '" title="' + esc(name) + '">' +
                esc(name) + '</button>';
        }).join('');
        // 外壳带 .op-device，让既有的 deviceFeedback 能找到这条反馈栏。
        host.innerHTML = '<div class="op-antswitch-track op-device">' + chips +
            '<span class="op-device-result"></span></div>';
        /* 接通只来自下发的命令、硬件还没回读证实：标题旁一个弱标记，不改按钮主色。
         * 有本席位的操作回执时优先显示回执，避免两条提示互相覆盖；
         * 设备已按 msg_id 回执（acked）时这条提示会明确写成「已回执·未回读」。 */
        antSwitchUnconfirmed = !!info.unconfirmed;
        antSwitchAcked = !!(info.unconfirmed && info.acked);
        /* 上一轮还在「未回读」，这一轮设备已经回读确认：给一条绿色成功确认，
         * 别让操作员只看到提示凭空消失。名称取当前接通的这一路。
         * 频率联动触发的切换也走这条快照确认，文案必须与手动点天线同一句。 */
        const confirmedNow = wasUnconfirmed && !antSwitchUnconfirmed;
        /* 联动另有一条兜底：快照可能直接跨过「未回读」那一刻（tick 广播后的那次
         * 刷新已经带着回读结果），wasUnconfirmed 永远为 false，绿字就丢了。
         * 服务端的 switch_follow_up 已经记下目标天线，这里对上号同样算切换成功。 */
        const linkFollow = bandLinkFollow && Date.now() - bandLinkFollow.at <= 20000
            && routed.has(bandLinkFollow.antenna_id) ? bandLinkFollow : null;
        if ((confirmedNow || (linkFollow && !antSwitchUnconfirmed && !antSwitchNotice)) && routed.size) {
            const first = routed.has(linkFollow ? linkFollow.antenna_id : '')
                ? linkFollow.antenna_id : routed.values().next().value;
            announceSwitchSuccess(first, routeSwitchAcked(info));
        }
        /* 回读确认之后才更新「原天线」：未回读期间 routed 已经是目标，
         * 拿它当来源会写出「已从 B 切换到 B」。 */
        if (!antSwitchUnconfirmed && routed.size) {
            const currentId = routed.has(bandLinkFollow ? bandLinkFollow.antenna_id : '')
                ? bandLinkFollow.antenna_id : routed.values().next().value;
            const current = antennas.get(String(currentId)) || {};
            lastRoutedAntenna = {id: String(currentId), name: deviceLabel(current.name || currentId)};
        }
        paintAntSwitchNote();
    }

    /* 视频监控：显示本席位当前接通天线所绑定的摄像头（antenna.config.camera）。
     * 绑定关系和设备清单本来就在 /api/devices 快照里下发（publicDevice 原样带
     * config，只剥 password），所以这里只做一次查表，不再另开一条数据通道。
     * 画面由服务器拉取后按 MJPEG 分发（nodes/camera-hub.js），浏览器只负责
     * <img> 加载：既不碰 fetch，也不重复实现一路 WebSocket。 */
    let cameraShownId = '';
    /* 取流失败过的画面 id：同一路不再每轮重建 <img>，只在换天线或重开视图时重试。 */
    let cameraFailedId = '';

    function cameraEmpty(noteText, key) {
        const host = $('#opCameraBody');
        const note = $('#opCameraNote');
        if (note) note.textContent = noteText || '';
        cameraShownId = '';
        if (host) host.innerHTML = '<div class="op-camera-empty">' + esc(t(key)) + '</div>';
    }

    /** 接通的天线里第一副绑了可用摄像头的，就是要在屏幕上看到的那一路。
     *  accept 用来跳过「存在但不能取流」的摄像头，避免多天线时先命中未配置的那台。 */
    function cameraForSeat(snapshot, routed, accept) {
        const byId = new Map((Array.isArray(snapshot.devices) ? snapshot.devices : [])
            .map(item => [String(item.id), item]));
        for (const id of routed) {
            const antenna = byId.get(String(id));
            if (!antenna || antenna.type !== 'antenna') continue;
            const cameraId = String((antenna.config || {}).camera || '');
            if (!cameraId) continue;
            const camera = byId.get(cameraId);
            if (!camera || camera.type !== 'camera') continue;
            if (accept && !accept(camera)) continue;
            return {antenna, camera};
        }
        return null;
    }

    /** 摄像头是否真能出画面：服务端只把填了 host 的摄像头登记进取流表
     *  （lib/cameras/hub.js 的 sync），snapshot_url / stream_url 只是 host 上的路径
     *  覆盖；没有 host 时 /api/cameras/<id>/stream 一律 404，这里必须同口径判定，
     *  否则会先出「无信号」而不是「摄像头未配置地址」。 */
    function cameraConfigured(camera) {
        const cfg = (camera && camera.config) || {};
        return String(cfg.host || '').trim() !== '';
    }

    /** 本席位可涉及的摄像头：接通/可达/分配天线绑定的优先；都没绑时退回
     * 未被任何天线认领的摄像头，让新加但还没填地址的那台能被说明清楚。 */
    function seatCameras(snapshot, view) {
        const devices = Array.isArray(snapshot.devices) ? snapshot.devices : [];
        /* 只认当前接通天线绑定的 camera；链路外或未绑定的摄像头一律不出画面。 */
        const chain = view && Array.isArray(view.chain) ? view.chain : [];
        const antennaItem = chain.find(item => item.type === 'antenna');
        if (!antennaItem) return [];
        const antenna = devices.find(item => String(item.id) === String(antennaItem.device_id));
        const cameraId = String((antenna && antenna.config && antenna.config.camera) || '');
        if (!cameraId) return [];
        const camera = devices.find(item => String(item.id) === cameraId && item.type === 'camera');
        return camera ? [camera] : [];
    }

    function renderCameraCard() {
        const host = $('#opCameraBody');
        if (!host) return;
        const snapshot = deviceSnapshot();
        if (!snapshot) {
            cameraEmpty('', 'op.camera.loading');
            return;
        }
        const hit = antSwitchSeatHit();
        const routed = hit && hit.view.primary_antenna_id ? [hit.view.primary_antenna_id] : [];
        const cameras = seatCameras(snapshot, hit ? hit.view : null);
        /* 摄像头存在但取流地址是空的：这是摄像头自己的配置问题，只在本卡片说明，
         * 绝不能落回"天线未接通"——那条提示属于天线链路，与本 BUG 无关。 */
        if (cameras.length && !cameras.some(cameraConfigured)) {
            const names = cameras.map(camera => camera.name).filter(Boolean).join('/');
            cameraEmpty(names, 'op.camera.unconfigured');
            return;
        }
        // 只显示接通天线绑定的那一台；不再回落到“任意一台填了地址的摄像头”。
        const found = cameraForSeat(snapshot, routed, cameraConfigured);
        if (!found) {
            if (!routed.length) {
                cameraEmpty('', 'op.camera.idle');
                return;
            }
            // 接通了天线但没人绑摄像头：把天线名写在标题旁，指明该去哪儿补。
            const names = routed.map(id => {
                const device = (snapshot.devices || []).find(item => String(item.id) === String(id));
                return device ? device.name : '';
            }).filter(Boolean).join('/');
            cameraEmpty(names, 'op.camera.unbound');
            return;
        }
        const id = String(found.camera.id);
        const note = [found.camera.name, found.antenna && deviceLabel(found.antenna.name)]
            .filter(Boolean).join(' · ');
        /* 选中的画面变了才允许重新尝试；同一路失败过就一直显示"无信号"，
         * 否则 3 秒一轮的 loadDevices 会把 <img> 反复重建、把 /stream 当成重连循环。 */
        if (cameraFailedId && cameraFailedId !== id) cameraFailedId = '';
        if (cameraFailedId === id) {
            cameraEmpty(note, 'op.camera.lost');
            return;
        }
        // 同一路画面绝不重建 <img>：重建等于每次都重连 MJPEG。
        if (cameraShownId === id && host.querySelector('img')) {
            const noteEl = $('#opCameraNote');
            if (noteEl) noteEl.textContent = note;
            return;
        }
        cameraEmpty(note, '');
        const img = document.createElement('img');
        img.alt = '';
        img.addEventListener('error', () => {
            // 断流只显示"无信号"，不自动重连：换天线（画面 id 变化）或刷新页面才会重建。
            if (cameraShownId !== id) return;
            cameraFailedId = id;
            cameraEmpty(note, 'op.camera.lost');
        });
        img.src = '/api/cameras/' + encodeURIComponent(id) + '/stream';
        host.appendChild(img);
        cameraShownId = id;
    }

    /* 电台卡片：收发状态、当前波段、当前频率、当前模式，加频率联动开关。
     * 联动在哪切、为什么没切，全由服务端判（lib/devices/band-link.js），
     * 这里只把结论摊开写明白——"没动作"也必须说得出原因。 */
    function stationSeatKey() {
        const hit = antSwitchSeatHit();
        return hit ? hit.key : '';
    }

    function bandLinkEntry() {
        const link = (deviceSnapshot() || {}).band_link || {};
        const seat = stationSeatKey();
        return seat && link.seats ? (link.seats[seat] || null) : null;
    }

    const LINK_NOTE_CLASS = {
        ok: ['single-band', 'only', 'preferred', 'already'],
        bad: ['route-failed']
    };

    function linkNoteClass(reason) {
        if (LINK_NOTE_CLASS.ok.includes(reason)) return 'ok';
        if (LINK_NOTE_CLASS.bad.includes(reason)) return 'bad';
        return 'warn';
    }

    function seatSwitchUnconfirmed() {
        const view = (seatOwnership() || {}).view;
        return !!(view && view.ant_switch && view.ant_switch.unconfirmed);
    }

    /* 联动判出「不切」时界面本来不会有任何按钮变化，等于没有提示。
     * 拒绝类结论（无天线 / 被占用 / 候选不唯一）给一次可见提示：
     * 天线切换区写一行黄字，再弹一条 toast；同一条结论只提示一次。 */
    const LINK_REJECT_REASONS = LINK_REJECT_REASONS_SHARED;
    let lastLinkRejectKey = '';

    /* 拒绝结论画在哪都一样：快照里发现的、广播里带上来的，走同一份文案与去重。
     * 过去这条只从快照进，而现场该走线常年 unconfirmed，「过程状态」会把黄字顶掉，
     * 表现就是「服务端记了 no-antenna，页面什么都没有」。 */
    function noteLinkRejection(last) {
        const notice = rejectNotice(t, last);
        if (!notice) return false;
        if (notice.key === lastLinkRejectKey) return false;
        /* 只提示刚发生的结论：页面刷新时把上一条陈年结论再弹一次是噪音。 */
        const at = Date.parse(String((last && last.ts) || ''));
        if (!Number.isFinite(at) || Date.now() - at > 120000) return false;
        lastLinkRejectKey = notice.key;
        antSwitchNotice = {text: notice.text, level: notice.level, kind: notice.kind, at: Date.now()};
        paintAntSwitchNote();
        opToast(notice.text);
        return true;
    }

    function noteBandLinkRejection(entry) {
        if (!entry || entry.enabled !== true || !entry.last) return;
        noteLinkRejection(entry.last);
    }

    /* 需要「原 → 目标」写法的结论：都是「真的切了天线」。 */
    const LINK_SWITCH_REASONS = LINK_SWITCH_REASONS_SHARED;

    /** 切换依据（single-band/only/preferred）只进 tooltip，不占主句。 */
    function linkNoteTitle(entry) {
        const last = entry && entry.last;
        if (!last || !last.reason || !LINK_SWITCH_REASONS.includes(last.reason)) return '';
        const key = 'op.station.reason.' + last.reason;
        const label = t(key);
        return label === key ? String(last.reason) : label;
    }

    function linkNoteText(entry) {
        /* 天线切换还没被回读证实时，电台卡与天线切换区说同一句话：
         * 同一事实不能一处写「已发送未回执」、另一处只写「频率联动已关闭」。 */
        const ant = (seatOwnership() || {}).view;
        const antSwitch = ant && ant.ant_switch;
        if (antSwitch && antSwitch.unconfirmed) {
            /* 回读到了但位置不对，比「已回执」更具体：先说清回读位置是哪个口。 */
            const mismatch = antSwitchMismatch(antSwitch);
            /* 「未回执」与「已回执」只决定前缀：两种都必须说清回读位置。 */
            if (mismatch) {
                return antSwitch.acked
                    ? t('op.antswitch.ackedMismatch', {pos: mismatch.value})
                    : t('op.antswitch.unackedMismatch', {pos: mismatch.value});
            }
            if (antSwitch.acked) return t('op.antswitch.acked');
            return t('op.antswitch.unconfirmed');
        }
        if (!entry) return t('op.station.linkOff');
        if (!entry.enabled) return t('op.station.linkOff');
        const radio = radioOf(stationSeatKey() || currentSeat());
        const freqKhz = Number(radio && radio.freqKhz);
        const reported = Number.isFinite(freqKhz) && freqKhz > 0;
        /* 表外频率优先于任何旧结论：QSY 出已知波段后，last 里上一个波段的
         * 结论已经失效，不能继续挂在结论栏上。 */
        if (reported && !bandOfKhz(freqKhz)) return t('op.station.outOfBand');
        /* 0 / 无读数按"未上报"处理（徽标此时也是 --）：没有当前频率就没有
         * 判定依据，结论栏说还没有判定结果，不猜表外、也不沿用旧结论。 */
        if (!reported) return t('op.station.linkWaiting');
        const last = entry.last;
        if (!last || !last.reason) return t('op.station.linkWaiting');
        const key = 'op.station.reason.' + last.reason;
        const label = t(key);
        const reason = label === key ? last.reason : label;
        const band = last.band ? ' ' + String(last.band).toUpperCase() : '';
        const antenna = deviceLabel(last.antenna_name || last.antenna_id || '');
        /* 切换结论只写「{原天线} → {目标天线}」：天线名本身已带波段（现场就是
         * 「80M V」），再拼一次 band 就成了「80M → 80M V」这种重复；reason
         * （切到单频段天线/优先天线…）也不进主句，改挂 tooltip 说明依据。 */
        if (LINK_SWITCH_REASONS.includes(last.reason)) {
            const line = linkSwitchLine(t, {
                antenna_name: antenna,
                from_antenna_name: deviceLabel(last.from_antenna_name || last.from_antenna_id || '')
            });
            return line || reason;
        }
        if (last.reason === 'already') return reason + (antenna ? ' · ' + antenna : '');
        return reason + band + (antenna ? ' · ' + antenna : '');
    }

    function stationMetaCell(label, value, cls, title) {
        return '<div class="op-station-meta-cell' + (cls ? ' ' + cls : '') + '">' +
            '<span>' + esc(label) + '</span>' +
            '<b' + (title ? ' title="' + esc(title) + '"' : '') + '>' + esc(value) + '</b></div>';
    }

    /* 心跳只报时长，判定在线/离线用服务端投影的 age_ms 与 online，
     * 前端不再自定一套超时门限。 */
    function stationAgeText(ms) {
        const value = Number(ms);
        if (!Number.isFinite(value) || value < 0) return '--';
        const seconds = Math.round(value / 1000);
        if (seconds < 60) return seconds + 's';
        const minutes = Math.floor(seconds / 60);
        if (minutes < 60) return minutes + 'min';
        return Math.floor(minutes / 60) + 'h';
    }

    function stationHeartbeat(view, radio) {
        if (view) {
            return view.online === true
                ? {text: stationAgeText(view.age_ms), cls: ''}
                : {text: t('op.station.offline'), cls: 'offline'};
        }
        const ts = Date.parse(String((radio && radio.ts) || ''));
        return {text: Number.isFinite(ts) ? stationAgeText(Date.now() - ts) : '--',
            cls: Number.isFinite(ts) ? '' : 'none'};
    }

    /* 接通的天线来自拓扑投影，名字查 ownership.antennas；
     * 只下发未回读的用弱色标出，与天线切换面板同一口径。
     * 天线必须在当前波段上：切换器停在 20m 时电台换到 70cm（或表外频率），
     * 那一副天线并不工作，界面显示上一副等于报了个假读数，一律置 `--`。 */
    function stationAntennaRead(view) {
        const switcher = view ? view.ant_switch : null;
        if (!switcher) {
            return {text: '--', cls: 'none', title: t('op.antswitch.none'), count: null};
        }
        const antennas = new Map((((deviceSnapshot() || {}).ownership || {}).antennas || [])
            .map(item => [String(item.id), item]));
        const count = (switcher.reachable || []).length;
        const band = currentBand();
        if (!band) {
            return {text: '--', cls: 'none', title: t('op.station.outOfBand'), count};
        }
        const names = (switcher.routed || []).filter(id => {
            const bands = (antennas.get(String(id)) || {}).bands;
            // 没有声明波段的天线视为全段可用（与 rf.deviceAllowsBand 同口径）。
            if (!Array.isArray(bands) || !bands.length) return true;
            return bands.map(item => String(item).toLowerCase()).includes(band);
        }).map(id => {
            const antenna = antennas.get(String(id)) || {};
            return deviceLabel(antenna.name || id);
        });
        if (!names.length) {
            return {
                text: '--',
                cls: 'none',
                title: (switcher.routed || []).length
                    ? t('op.station.reason.no-antenna') : t('op.station.antennaIdle'),
                count
            };
        }
        const extra = names.length > 1 ? ' +' + (names.length - 1) : '';
        let title = names.join(' / ');
        if (switcher.unconfirmed) title += ' · ' + t('op.antswitch.unconfirmed');
        return {text: names[0] + extra, cls: switcher.unconfirmed ? 'pending' : '',
            title, count};
    }

    function renderStationCard() {
        const host = $('#opStationBody');
        const toggle = $('#opBandLink');
        if (!host) return;
        // 席位键就是电台状态的键（BG7TVF-2:1 这种），必须用 currentSeat()，
        // 写成别的值只会让整张卡片静默变成"未绑定"。
        const radio = radioOf(currentSeat());
        const seatHit = antSwitchSeatHit();
        const seat = currentSeat();
        const seatView = seatHit ? seatHit.view : null;
        const transmitting = !!(radio && radio.isTransmitting);
        const freqKhz = radio ? Number(radio.txFreqKhz || radio.freqKhz) : NaN;
        const hasFreq = Number.isFinite(freqKhz) && freqKhz > 0;
        /* 波段与频率必须来自同一次判定：电台报了频率但落在表外（VHF 以上、
         * 波段与波段之间）时宁可不写波段，也不能挂一个与频率对不上的名字。 */
        const band = currentBand();
        const bandTitle = band ? t('op.station.band')
            : (hasFreq ? t('op.station.outOfBand') : t('op.station.band'));
        const sendFreqKhz = radio && radio.isSplit ? Number(radio.freqKhz) : NaN;
        const antenna = stationAntennaRead(seatView);
        const heartbeat = stationHeartbeat(seatView, radio);
        const entry = bandLinkEntry();
        /* 联动判出「不切」也要说出来：没有这条，无天线/被占用时按了换波段
         * 界面上什么都不会变，操作员只能以为联动坏了。 */
        noteBandLinkRejection(entry);
        const seatKnown = Boolean(stationSeatKey());
        host.innerHTML =
            '<div class="op-station-read ' + radioTheme(seat) + (transmitting ? ' tx' : '') + '">' +
                '<span class="op-station-band" title="' + esc(bandTitle) + '">' +
                    esc(band ? String(band).toUpperCase() : '--') + '</span>' +
                '<span class="op-station-hz" title="' +
                    esc(hasFreq ? t('op.station.freq') + ' · ' + freqKhz + ' kHz' : t('op.station.freq')) + '">' +
                    '<b>' + esc(hasFreq ? (freqKhz / 1000).toFixed(3) : '--') + '</b>' +
                    '<i>' + esc(t('op.station.mhz')) + '</i></span>' +
                '<span class="op-station-chip mode" title="' + esc(t('op.station.mode')) + '">' +
                    esc((radio && radio.mode) || '--') + '</span>' +
                (Number.isFinite(sendFreqKhz) && sendFreqKhz > 0
                    ? '<span class="op-station-chip split" title="' +
                        esc(t('op.station.split') + ' RX ' + sendFreqKhz + ' kHz') + '">' +
                        esc(t('op.station.split')) + '<b>' + esc((sendFreqKhz / 1000).toFixed(3)) + '</b></span>'
                    : '') +
                '<span class="op-station-lamp ' +
                    (!radio ? 'none' : transmitting ? 'tx' : 'rx') + '">' +
                    '<i></i>' + esc(!radio
                        ? (hasBoundRadio(seat) ? t('op.radio.waiting') : t('op.station.none'))
                        : transmitting ? t('op.station.tx') : t('op.station.rx')) +
                '</span>' +
            '</div>' +
            '<div class="op-station-meta">' +
                stationMetaCell(t('op.station.radio'), radioName(seat), '', radioName(seat)) +
                stationMetaCell(t('op.station.antenna'), antenna.text, antenna.cls, antenna.title) +
                stationMetaCell(t('op.station.reachable'),
                    antenna.count === null ? '--' : String(antenna.count),
                    antenna.count ? '' : 'none', t('op.station.reachableHint')) +
                stationMetaCell(t('op.station.heartbeat'), heartbeat.text, heartbeat.cls, '') +
            '</div>' +
            '<div class="op-station-note ' + (seatSwitchUnconfirmed()
                ? 'warn'
                : (entry && entry.enabled ? linkNoteClass((entry.last || {}).reason) : '')) +
            '" id="opStationNote"' + (linkNoteTitle(entry)
                ? ' title="' + esc(linkNoteTitle(entry)) + '"' : '') + '>' + esc(seatKnown
                ? linkNoteText(entry)
                : t('op.station.linkUnbound')) + '</div>';
        const card = host.closest('.op-station-card');
        if (card) card.dataset.tx = transmitting ? '1' : '0';
        if (toggle) {
            /* 用户刚点下去、服务端还没回话时不要用旧快照把勾选改回去。 */
            if (host.dataset.busy !== '1') toggle.checked = !!(entry && entry.enabled);
            toggle.disabled = !seatKnown;
        }
    }

    /* 开关是谁打开的：操作员名跟席位铭牌同源（席位计划里的 operator），
     * 与服务端 tick 用的席视图是同一份数据。这里曾经按 QSO 页的站态去取
     * （本页 state 并没有那个键），于是每次点击都在发请求之前抛 TypeError，
     * 被下面的 catch 当成保存失败：勾选立刻弹回、服务端永远收不到开关。 */
    function bandLinkOperator(seat) {
        const choice = seatChoices().find(item => item.value === String(seat));
        return (choice && choice.operator) || '';
    }

    async function applyBandLink(want) {
        const seat = stationSeatKey();
        const host = $('#opStationBody');
        const toggle = $('#opBandLink');
        if (!seat || !toggle) return;
        if (host) host.dataset.busy = '1';
        if (toggle.parentElement) toggle.parentElement.dataset.busy = '1';
        let ok = false;
        try {
            const result = await setBandLink(seat, want, {operator: bandLinkOperator(seat)});
            ok = !!result && result.ok !== false;
        } catch (error) {
            ok = false;
        }
        if (host) delete host.dataset.busy;
        if (toggle.parentElement) delete toggle.parentElement.dataset.busy;
        if (!ok) {
            toggle.checked = !want;
            const note = $('#opStationNote');
            if (note) {
                note.className = 'op-station-note bad';
                note.textContent = t('op.station.linkFailed');
            }
            return;
        }
        await loadDevices();
    }

    function compassTicks() {
        const cx = 60;
        const cy = 60;
        let out = '';
        for (let d = 0; d < 360; d += 5) {
            const major = d % 30 === 0;
            const mid = d % 10 === 0;
            const inner = major ? 46 : mid ? 49 : 52;
            const rad = d * Math.PI / 180;
            const sx = Math.sin(rad);
            const sy = -Math.cos(rad);
            out += '<line class="op-compass-tick' + (major ? ' major' : mid ? ' mid' : '') +
                '" x1="' + (cx + inner * sx).toFixed(2) + '" y1="' + (cy + inner * sy).toFixed(2) +
                '" x2="' + (cx + 56 * sx).toFixed(2) + '" y2="' + (cy + 56 * sy).toFixed(2) + '"/>';
            if (major && d % 30 === 0) {
                out += '<text class="op-compass-num" x="' + (cx + 38 * sx).toFixed(2) +
                    '" y="' + (cy + 38 * sy + 2.6).toFixed(2) + '" text-anchor="middle">' + d + '</text>';
            }
        }
        return out;
    }

    /* 两行四列的用户自定义按钮：槽位顺序固定，空槽就是空槽，没有内置方位。
     * 名称与角度同行，空槽按截图写成「快捷转向 N」。 */
    function presetCells(rotator) {
        let out = '';
        const off = seatLocked() ? ' disabled' : '';
        for (let i = 0; i < PRESET_COUNT; i += 1) {
            const preset = presetAt(i, rotator);
            if (preset) {
                out += '<button type="button" class="op-ant-preset" data-op-preset="' + i + '"' + off +
                    ' title="' + esc(t('op.device.rotator.presetGo', {deg: preset.azimuth})) + '">' +
                    '<b>' + esc(preset.label || t('op.device.rotator.preset', {n: i + 1})) + '</b>' +
                    '<i>' + esc(preset.azimuth + '°') + '</i></button>';
            } else {
                out += '<button type="button" class="op-ant-preset empty" data-op-preset="' + i + '"' + off +
                    ' title="' + esc(t('op.device.rotator.presetHint')) + '">' +
                    '<b>' + esc(t('op.device.rotator.preset', {n: i + 1})) + '</b></button>';
            }
        }
        return out;
    }

    function antennaMarkup(rotator, index) {
        const locked = seatLocked();
        const off = locked ? ' disabled' : '';
        return '<div class="op-antenna op-device' + (index ? ' op-antenna-split' : '') +
            '" data-op-device="' + esc(rotator.id) + '">' +
            '<div class="op-compass"><svg class="op-compass-svg" viewBox="0 0 120 120" aria-hidden="true">' +
            '<circle class="op-compass-face" cx="60" cy="60" r="56"/>' +
            '<circle class="op-compass-ring" cx="60" cy="60" r="57"/>' +
            compassTicks() +
            '<text class="op-compass-cardinal" x="60" y="11" text-anchor="middle">N</text>' +
            '<g class="op-compass-target" data-compass-target opacity="0">' +
            '<path d="M56.4 5 h7.2 l-3.6 9 z"/></g>' +
            '<g class="op-compass-needle" data-compass-needle>' +
            '<polygon class="op-compass-pointer" points="60,18 56,60 64,60"/></g>' +
            '<circle class="op-compass-hub" cx="60" cy="60" r="3.6"/></svg></div>' +
            '<div class="op-ant-turn">' +
            '<button type="button" class="op-ant-jog" data-op-jog="-1"' + off + '>' + esc(t('op.device.rotator.left')) + '</button>' +
            '<div class="op-ant-current"><b><span data-compass-az>—</span><i>°</i></b>' +
            '<small>' + esc(t('op.device.rotator.currentHeading')) + '</small>' +
            '<span class="op-ant-target" data-compass-target-label></span></div>' +
            '<button type="button" class="op-ant-jog" data-op-jog="1"' + off + '>' + esc(t('op.device.rotator.right')) + '</button>' +
            '</div>' +
            '<div class="op-ant-input">' +
            '<input data-op-azimuth type="number" min="0" max="360" step="1" inputmode="numeric" ' +
            'placeholder="' + esc(t('op.device.rotator.targetInput')) + '"' + off + '>' +
            '<button type="button" data-op-cmd="rotate"' + off + '>' + esc(t('op.device.rotator.rotate')) + '</button>' +
            '<button type="button" data-op-cmd="stop"' + off + '>' + esc(t('op.device.rotator.stop')) + '</button>' +
            '</div>' +
            '<div class="op-ant-quick' + (presetEditMode ? ' editing' : '') + '">' + presetCells(rotator) + '</div>' +
            '<button type="button" class="op-ant-preset-edit' + (presetEditMode ? ' active' : '') +
            '" data-op-preset-edit="1"' + off + ' title="' + esc(t('op.device.rotator.presetHint')) + '">' +
            esc(t(presetEditMode ? 'op.device.rotator.presetEditDone' : 'op.device.rotator.presetEdit')) +
            '</button>' +
            '<span class="op-device-result"></span></div>';
    }

    /* 表盘下方的状态行：命令在途写「正在转向… / 正在停止…」并带上目标方位，
     * 设备回读里 motion_state 还是 moving 时也保持这句；只有真正停下/到位后
     * 才换回「目标方位 N°」。 */
    function rotorTurningText(deg) {
        const head = t('op.device.rotator.turning');
        return Number.isFinite(Number(deg)) && deg !== null
            ? head + ' · ' + t('op.device.rotator.target', {deg: Math.round(Number(deg))})
            : head;
    }

    function rotorMoving(view) {
        const state = String((view || {}).motion_state || '').toLowerCase();
        return state === 'moving' || state === 'turning' || state === 'rotating';
    }

    function markRotorPending(id, text) {
        const key = String(id || '');
        if (!key) return;
        const card = document.querySelector('.op-antenna[data-op-device="' + key + '"]');
        if (text === null || text === undefined) {
            rotorPending.delete(key);
            /* 回执已到：状态行交回快照（目标方位 / 设备 motion_state），
             * 不能留一条空的——那会让「目标方位 N°」在两次轮询之间消失。 */
            const rotator = deviceById(key);
            const view = ((deviceSnapshot() || {}).rotators || {})[key] || {};
            if (rotator) {
                updateAntenna(rotator, view);
                return;
            }
            const stale = card && card.querySelector('[data-compass-target-label]');
            if (stale) {
                stale.textContent = '';
                stale.classList.remove('pending');
            }
            return;
        }
        rotorPending.set(key, String(text));
        const label = card && card.querySelector('[data-compass-target-label]');
        if (!label) return;
        label.textContent = String(text);
        label.classList.add('pending');
    }

    /* Only the needle, numbers and state text change between polls, so the DOM
     * is built once and nudged here; that keeps the CSS transition animating
     * smoothly as the rotator actually moves. */
    function updateAntenna(rotator, view) {
        const host = $('#opBottom');
        if (!host || !rotator) return;
        const card = host.querySelector('.op-antenna[data-op-device="' + String(rotator.id) + '"]');
        if (!card) return;
        /* null / 空串是「没有这个读数」，不能走 Number()：Number(null) 是 0，
         * 停止后目标角被服务端置空，界面就会印出一个假的「目标方位 0°」，
         * 指针也会自己指到正北。 */
        const numeric = value => {
            if (value === null || value === undefined || value === '') return NaN;
            const parsed = Number(value);
            return Number.isFinite(parsed) ? parsed : NaN;
        };
        const az = numeric(view.physical_azimuth);
        const finite = Number.isFinite(az);
        const needle = card.querySelector('[data-compass-needle]');
        if (needle && finite) {
            const previous = needleAngles.get(rotator.id);
            const next = previous === undefined || previous === null
                ? ((az % 360) + 360) % 360 : previous + shortestDelta(previous, az);
            needleAngles.set(rotator.id, next);
            needle.style.transform = 'rotate(' + next.toFixed(2) + 'deg)';
        }
        const azText = card.querySelector('[data-compass-az]');
        if (azText) azText.textContent = finite ? String(Math.round(az)) : '—';
        const tgt = numeric(view.target_azimuth);
        const targetEl = card.querySelector('[data-compass-target]');
        if (targetEl) {
            if (Number.isFinite(tgt)) {
                const previous = targetAngles.get(rotator.id);
                const next = previous === undefined || previous === null
                    ? ((tgt % 360) + 360) % 360 : previous + shortestDelta(previous, tgt);
                targetAngles.set(rotator.id, next);
                targetEl.style.transform = 'rotate(' + next.toFixed(2) + 'deg)';
                targetEl.style.opacity = '1';
            } else {
                targetEl.style.opacity = '0';
            }
        }
        const targetLabel = card.querySelector('[data-compass-target-label]');
        if (targetLabel) {
            /* 在途状态优先：命令还没回执、或设备仍报 moving，都写「正在转向…」，
             * 不能让角度文字先跳到目标值，看起来像已经到位了。 */
            const pending = rotorPending.get(String(rotator.id));
            const turning = pending || (rotorMoving(view) ? rotorTurningText(tgt) : '');
            targetLabel.textContent = turning ||
                (Number.isFinite(tgt) ? t('op.device.rotator.target', {deg: Math.round(tgt)}) : '');
            targetLabel.classList.toggle('pending', !!turning);
        }
    }

    /* 联动下发之后没有 HTTP 响应可等：服务端在广播里带 switch_follow_up 与目标天线，
     * 页面据此进入与手动点天线同一套「补刷 + 跳变识别」流程，成功提示才不会丢。
     * 回读确认本身还有一条更早的推送：服务端在 markSwitchVerified 那一刻发
     * switch-verified，绿字就绑在这一刻，不必等快照或补刷（现场曾晚 1.7–4 秒）。 */
    function handleDevices(message) {
        if (!state.active) return;
        const info = message && typeof message === 'object' ? message : null;
        /* 广播体里已经带着结论（天线名 / acked / 拒绝原因），收到就画：
         * 过去这里只设一个 follow 标记，绿字与黄字都要等 3 秒快照才渲染出来
         * （实测绿字比 verified 晚 2.5 秒、拒绝轮 6 秒内什么都没有）。 */
        const decided = linkNoticeForMessage(t, info);
        if (decided.notice) {
            if (decided.notice.kind === 'switch') {
                const antennaId = info && info.antenna_id ? String(info.antenna_id) : '';
                announceSwitchSuccess(antennaId, info && info.acked === true,
                    info && info.antenna_name);
            } else {
                /* 拒绝只走这一处：key 比对与 120s 新鲜度都在 noteLinkRejection 里。
                 * 两条通道（b3 的 node.send 与 lib 的 events.emit）会各发一帧、
                 * 间隔毫秒级，直接在这里写 notice + opToast 会弹两次 toast。 */
                noteLinkRejection(info && info.last);
            }
        }
        if (decided.followAntenna) {
            const targetId = info && info.antenna_id ? String(info.antenna_id) : '';
            if (targetId) bandLinkFollow = {antenna_id: targetId, at: Date.now()};
            scheduleSwitchFollowUp();
        }
        void loadDevices();
    }

    /* ---- amplifier bay -------------------------------------------------- */

    /* 功放的归属由服务端沿 RF 连线投影（ownership.by_seat[seat].amps），
       本页只读结论，不在浏览器里重算走线。投影没有结论时（还没配电台节点
       或一条 RF 连线都没拉）退回全部功放：画面照旧有内容，但绝不臆造。 */
    function seatAmpIds() {
        const hit = seatOwnership();
        return hit && Array.isArray(hit.view.amps) ? hit.view.amps : null;
    }

    function ampDevices() {
        const snapshot = deviceSnapshot();
        if (!snapshot || !Array.isArray(snapshot.devices)) return [];
        const owned = seatAmpIds();
        /* 没有席位投影就不列功放：宁可空着，也不把链路外的功放摆到 OP 上。 */
        if (!owned) return [];
        const allowed = new Set(owned.map(String));
        return snapshot.devices
            .filter(device => device.type === 'amp')
            .filter(device => allowed.has(String(device.id)))
            .sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id)));
    }

    /* 功放可控动作来自型号描述表（设备快照里的 amp_models 已带 controls），
     * OP 只渲染按钮并发 amp_set，不提供任何配置项。 */
    function ampControls(device) {
        const snapshot = deviceSnapshot() || {};
        const catalog = snapshot.amp_models || {};
        const config = (device && device.config) || {};
        const brand = (catalog.brands || []).find(item => item.id === config.brand) || null;
        const model = brand ? (brand.models || []).find(item => item.id === config.model) : null;
        return model && Array.isArray(model.controls)
            ? model.controls.filter(item => item && item.action) : [];
    }

    /* ---- device-driven layout ------------------------------------------- */

    /* 固定槽位：席位/地图/视频/天线控制/功放/电台这些位置按参考图常驻，
     * 没有设备时由卡片内部显示占位（「未连接」「未配置功放」），不再整卡消失。
     * 卡片里出现的设备仍严格按 ownership 投影过滤：旋转器看本席位天线链、
     * 功放看本席位 RF 链、摄像头看接通天线绑定的那台、天线切换看物理可达天线。
     * 塔/天线切换仍是设备专属区块，没有就不占位。 */
    function opDeviceFlags() {
        const snapshot = deviceSnapshot();
        if (!snapshot) return null;
        const hit = seatOwnership();
        const view = hit ? hit.view : null;
        const info = view ? view.ant_switch : null;
        const reachable = info && Array.isArray(info.reachable) ? info.reachable : null;
        const chain = view && Array.isArray(view.chain) ? view.chain : [];
        const onChain = type => chain.some(item => item.type === type);
        /* 有电台节点但一台都没填席位号时，投影给不出可达天线（reachable 为空）。
         * 那张卡必须照常出现并写明缺哪一步，否则 OP 上只剩「0 个按钮」，
         * 操作员无从判断是没天线还是没绑定。 */
        const radios = Array.isArray(snapshot.devices)
            ? snapshot.devices.filter(device => device.type === 'radio') : [];
        const unboundOnly = radios.length > 0 &&
            !radios.some(device => String((device.config || {}).seat || '').trim() !== '');
        return {
            rotator: true,
            tower: onChain('tower'),
            amp: true,
            camera: true,
            antswitch: !!(reachable && reachable.length) || unboundOnly,
            station: true
        };
    }

    /* 显示/隐藏设备卡片，并把可见卡片重新分配网格跨度：第 2 行（地图/视频/
     * 天线控制）占第 2–4 轨，第 3 行（功放/电台/天线切换）占第 1–4 轨。
     * 隐藏的卡片用 display:none 退出网格，可见卡片按数量均分，既不留空洞，
     * 也保持原有从左到右的相对顺序。第 1、4 行与右侧栏始终不动。 */
    function applyOpLayout() {
        const flags = opDeviceFlags();
        if (!flags) return;
        const root = $('#opView');
        if (!root) return;
        /* 显隐按 selector 记到节点上；重排只统计「可见」的节点，
         * 否则被隐藏的卡片仍会占一个网格跨度，留下空洞。 */
        const show = (selector, visible) => {
            const node = root.querySelector(selector);
            if (node) node.classList.toggle('hidden', !visible);
            return visible ? node : null;
        };
        const span = (node, start, end) => {
            if (node) node.style.gridColumn = start + ' / ' + end;
        };
        const map = show('.op-center', true);
        const camera = show('.op-camera-card', flags.camera);
        /* 设备列是独立的一列（rows 2-3）：旋转器与天线切换两张卡各自显隐，
         * 列本身按「是否有任一张卡」显隐；塔卡已移到左列，不参与这里的跨度。 */
        const stack = show('.op-device-stack', flags.rotator || flags.antswitch);
        show('.op-device-card', flags.rotator);
        show('.op-tower-card', flags.tower);
        show('.op-antswitch-card', flags.antswitch);
        const amp = show('.op-amp-bay', flags.amp);
        const station = show('.op-station-card', flags.station);
        /* 第 2 行现在只剩地图和视频两格：分别占 2-3、3-4 列。 */
        const mid = [map, camera].filter(Boolean);
        mid.forEach((node, index) => {
            span(node, 2 + Math.round(index * 2 / mid.length),
                2 + Math.round((index + 1) * 2 / mid.length));
        });
        span(stack, 4, 5);
        const rest = [station].filter(Boolean);
        const end = stack ? 4 : 5;
        if (!amp) {
            rest.forEach(node => span(node, 1, end));
        } else if (!rest.length) {
            span(amp, 1, end);
        } else {
            span(amp, 1, 3);
            span(rest[0], 3, end);
        }
        if (state.map) state.map.resize();
    }

    function ampIdentity(device, manual) {
        /* 手动设备没有接入：config 里剩下的 brand/model 只是上一次接入时留下的
         * 配置，上报页面在手动模式下也把这两个字段一起收起来了。这里跟着不印
         * 型号，否则改成手动设备后，OP 的功放卡还挂着之前的型号。 */
        if (manual) return {brand: '', model: ''};
        const snapshot = deviceSnapshot() || {};
        const catalog = snapshot.amp_models || {};
        const config = (device && device.config) || {};
        const brand = (catalog.brands || []).find(item => item.id === config.brand) || null;
        const model = brand ? (brand.models || []).find(item => item.id === config.model) : null;
        return {
            brand: brand ? brand.name : '',
            model: model ? model.name : (config.model && config.model !== 'other' ? config.model : '')
        };
    }

    function ampValue(value) {
        if (value === null || value === undefined || value === '') return null;
        const number = Number(value);
        return Number.isFinite(number) ? number : null;
    }

    function ampPower(power) {
        const watts = ampValue(power);
        if (watts === null) return null;
        return watts >= 1000
            ? {value: (watts / 1000).toFixed(2), unit: 'kW'}
            : {value: String(Math.round(watts)), unit: 'W'};
    }

    function ampPercent(value, min, max) {
        if (value === null) return 0;
        return Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100));
    }

    function ampTransmitting(amp) {
        if (!amp) return false;
        return amp.ptt_status === 1 || amp.transmitting === true || amp.transmitting === 1;
    }

    function ampPaChip(amp) {
        if (!amp) return null;
        const pa = ampValue(amp.pa_switch);
        if (pa !== null) return {text: t(pa ? 'op.amp.paOn' : 'op.amp.paOff'), on: pa === 1};
        const operating = ampValue(amp.operating);
        if (operating !== null) {
            return {text: t(operating ? 'op.amp.operate' : 'op.amp.standby'), on: operating === 1};
        }
        const power = ampValue(amp.power_on);
        if (power !== null) return {text: t(power ? 'op.amp.paOn' : 'op.amp.paOff'), on: power === 1};
        return null;
    }

    function ampAlarmCode(amp) {
        if (!amp) return '';
        if (amp.fault_code) return String(amp.fault_code);
        const word = ampValue(amp.alarm_word);
        if (word) return '0x' + word.toString(16).toUpperCase().padStart(2, '0');
        if (amp.alarm) return String(amp.alarm);
        if (amp.warning) return 'W' + amp.warning;
        return '';
    }

    /** Panel with readings; `stale` keeps the numbers but marks them as held.
     *  amp 为空也照样画：刻度条、数值位、参数行全部就位，数值位用短横占位。 */
    function ampReadings(amp, stale) {
        const data = amp || {};
        const power = ampPower(data.out_fwd_power);
        const swr = ampValue(data.out_swr);
        const powerWidth = ampValue(data.out_fwd_power) === null
            ? 0 : ampPercent(ampValue(data.out_fwd_power), 0, AMP_POWER_MAX);
        const swrWidth = swr === null ? 0 : ampPercent(swr, AMP_SWR_MIN, AMP_SWR_MAX);
        const swrKind = swr === null ? '' : swr >= 2.5 ? ' bad' : swr >= AMP_SWR_LIMIT ? ' warn' : '';
        const powerText = power ? '<b>' + esc(power.value) + '</b><small>' + esc(power.unit) + '</small>'
            : '<b>—</b>';
        const swrText = swr === null ? '<b>—</b>' : '<b>' + esc(swr.toFixed(2)) + '</b>';
        const metric = (label, value, unit, digits) => {
            const number = ampValue(value);
            return '<span><i>' + esc(label) + '</i><b>' +
                (number === null ? '—' : esc(number.toFixed(digits))) + '</b><u>' + esc(unit) + '</u></span>';
        };
        return '<div class="op-amp-gauges">' +
                '<div class="op-amp-gauge">' +
                    '<div class="op-amp-gauge-head"><span>' + esc(t('op.amp.forward')) + '</span>' +
                        '<em>FWD · W</em></div>' +
                    '<div class="op-amp-ruler"><span>0</span><span>1k</span><span>2k</span></div>' +
                    '<div class="op-amp-track"><i style="width:' + powerWidth.toFixed(1) + '%"></i></div>' +
                '</div>' +
                '<div class="op-amp-gauge">' +
                    '<div class="op-amp-gauge-head"><span>' + esc(t('op.amp.swr')) + '</span>' +
                        '<em>SWR</em></div>' +
                    '<div class="op-amp-ruler"><span>1.0</span><span>2.0</span><span>3.0</span></div>' +
                    '<div class="op-amp-track"><i class="' + swrKind.trim() +
                        '" style="width:' + swrWidth.toFixed(1) + '%"></i>' +
                        '<u class="limit" style="left:' +
                        ampPercent(AMP_SWR_LIMIT, AMP_SWR_MIN, AMP_SWR_MAX).toFixed(1) + '%"></u></div>' +
                '</div>' +
            '</div>' +
            '<div class="op-amp-reads">' +
                '<div class="op-amp-read' + (stale ? ' muted' : '') + '">' + powerText + '</div>' +
                '<div class="op-amp-read swr' + (stale ? ' muted' : '') + '">' + swrText + '</div>' +
            '</div>' +
            '<div class="op-amp-metrics">' +
                metric(t('op.amp.reflected'), data.out_rev_power, 'W', 0) +
                metric(t('op.amp.temp'), data.current_temperature, '°C', 0) +
                metric(t('op.amp.voltage'), data.current_voltage, 'V', 1) +
                metric(t('op.amp.current'), data.current_current, 'A', 1) +
            '</div>';
    }

    /* 空面板：与真实功放面板同尺寸，刻度画面照样画出来，
       只在标题位说明这台为什么还不存在（快照未到 / 本席位链路没有功放）。 */
    function ampSkeleton(headline, note) {
        return '<article class="op-amp" data-state="empty">' +
            '<div class="op-amp-id"><b>' + esc(headline) + '</b>' +
            (note ? '<span class="op-amp-flags">' +
                '<span class="op-amp-chip">' + esc(note) + '</span></span>' : '') +
            '</div>' + ampReadings(null, false) + '</article>';
    }

    function ampPanel(device) {
        const snapshot = deviceSnapshot() || {};
        const status = (snapshot.status || {})[device.id] || {state: 'unknown'};
        const amp = status.amp || null;
        const hasReading = !!amp;
        const offline = status.state === 'offline';
        /* 手动设备既可能由状态位给出，也可能只在设备行上标了 access_mode；
         * 两处任一说是手动，这张卡就不再有型号，也不再有读数。 */
        const manual = status.state === 'manual' || device.access_mode === 'manual';
        const stale = offline && hasReading;
        const transmitting = !stale && ampTransmitting(amp);
        const alarm = !!(amp && amp.alarm_active);
        const identity = ampIdentity(device, manual);
        const rawFrequency = ampValue(amp && amp.work_freq);
        /* 0 Hz means "not tuned", so it gets no readout rather than 0.000. */
        const frequency = rawFrequency !== null && rawFrequency > 0 ? rawFrequency : null;
        const band = (amp && amp.band) || (frequency === null ? '' : bandOfKhz(frequency / 1000));
        const flags = [];
        if (transmitting) flags.push('<span class="op-amp-chip tx">TX</span>');
        const pa = ampPaChip(amp);
        if (pa && hasReading) {
            flags.push('<span class="op-amp-chip' + (pa.on ? ' pa-on' : '') + '">' + esc(pa.text) + '</span>');
        }
        if (alarm) {
            const code = ampAlarmCode(amp);
            flags.push('<span class="op-amp-chip alarm">' + esc(t('op.amp.alarm')) +
                (code ? ' ' + esc(code) : '') + '</span>');
        }
        if (stale) {
            const age = ampValue(status.age_ms);
            const text = age === null ? t('op.amp.stale') : t('op.amp.staleAge', {s: Math.round(age / 1000)});
            flags.push('<span class="op-amp-chip stale" title="' +
                esc(status.last_report || '') + '">' + esc(text) + '</span>');
        }
        /* 画面永远画出来：没有读数时刻度条与参数行照旧绘制，只把「为什么
         * 还没有数」压进右上角的标签，不再整块换成占位文字。 */
        if (!hasReading) {
            const reason = manual ? t('op.amp.manual')
                : status.state === 'no-source' ? t('op.amp.noSource')
                : offline ? t('op.amp.offline') : t('op.amp.waiting');
            flags.push('<span class="op-amp-chip">' + esc(reason) + '</span>');
        }
        const face = ampReadings(amp, stale);
        /* 功放设置入口：按钮只来自型号 controls，点一下发 amp_set。
         * 手动设备没有可控动作，不渲染这一行。 */
        const controls = manual ? [] : ampControls(device);
        const actions = controls.length ? '<div class="op-amp-actions">' + controls.map(item => {
            const label = t(item.label);
            return '<button type="button" data-op-amp="' + esc(item.action) + '">' +
                esc(label === item.label ? item.action : label) + '</button>';
        }).join('') + '<span class="op-device-result"></span></div>' : '';
        return '<article class="op-amp" data-state="' +
                (hasReading ? (stale ? 'stale' : 'live') : 'empty') +
                '" data-tx="' + (transmitting ? '1' : '0') + '" data-alarm="' + (alarm ? '1' : '0') +
                '" data-amp="' + esc(device.id) + '">' +
            (stale ? '<div class="op-amp-hatch"></div>' : '') +
            '<div class="op-amp-id"><b>' + esc(device.name || device.id) + '</b>' +
                (identity.brand ? '<span class="op-amp-model">' + esc(identity.brand) + '</span>' : '') +
                (identity.model && String(identity.model).toLowerCase() !==
                    String(device.name || '').toLowerCase()
                    ? '<span class="op-amp-model">' + esc(identity.model) + '</span>' : '') +
                (frequency === null ? '' : '<span class="op-amp-freq">' +
                    esc((frequency / 1e6).toFixed(3)) + ' <i>MHz</i></span>') +
                (band ? '<span class="op-amp-band">' + esc(band) + '</span>' : '') +
                (flags.length ? '<span class="op-amp-flags">' + flags.join('') + '</span>' : '') +
            '</div>' + face + actions + '</article>';
    }

    function renderAmps() {
        const grid = $('#opAmpGrid');
        if (!grid) return;
        const host = $('#opAmpSum');
        /* 画面永远画出来：快照未到也先铺一台同尺寸的空面板，
         * 不再退回一条“正在读取设备快照”的文字。 */
        if (!deviceSnapshot()) {
            if (host) host.innerHTML = '';
            grid.innerHTML = ampSkeleton(t('op.amp.loading'), t('op.amp.loadingNote'));
            return;
        }
        const devices = ampDevices();
        const snapshot = deviceSnapshot() || {};
        const statuses = snapshot.status || {};
        const summary = [];
        let txCount = 0;
        let alarmCount = 0;
        let downCount = 0;
        for (const device of devices) {
            const status = statuses[device.id] || {};
            if (status.state === 'offline') downCount += 1;
            if (status.amp && status.amp.alarm_active) alarmCount += 1;
            if (status.state !== 'offline' && ampTransmitting(status.amp)) txCount += 1;
        }
        /* 功放只列本席位链路上的那几台，标题里必须说清是谁的链路。 */
        summary.push('<span>' + esc(seatDisplayName(currentSeat())) + '</span>');
        summary.push('<span>' + esc(t('op.amp.count', {n: devices.length})) + '</span>');
        if (txCount) summary.push('<span class="live">TX ' + txCount + '</span>');
        if (alarmCount) summary.push('<span class="bad">' + esc(t('op.amp.alarm')) + ' ' + alarmCount + '</span>');
        if (downCount) summary.push('<span>' + esc(t('op.amp.down', {n: downCount})) + '</span>');
        if (host) host.innerHTML = summary.join('<i>·</i>');
        /* 本席位链路里没有功放：同样是一块画好的空面板，不是一条空白。 */
        grid.innerHTML = devices.length
            ? devices.map(device => ampPanel(device)).join('')
            : ampSkeleton(t('op.amp.none'), t('op.amp.noneHint'));
    }

    /* 失败信息同时弹到页面顶部：卡片底部那一行经常被裁在可视区外，
     * 操作员首屏什么也看不到。成功仍只写卡片内联提示，避免刷屏。 */
    let toastTimer = null;
    function opToast(text) {
        if (!text) return;
        let el = document.getElementById('opToast');
        if (!el) {
            el = document.createElement('div');
            el.id = 'opToast';
            el.className = 'op-toast hidden';
            el.setAttribute('role', 'status');
            el.setAttribute('aria-live', 'assertive');
            document.body.appendChild(el);
        }
        el.textContent = text;
        el.classList.remove('hidden');
        /* 连续失败时重新播放出现动画：只改文字再重置计时器，视觉上像是
         * 第二次提示没出现，这里先摘掉动画类再强制回流。 */
        el.classList.remove('op-toast-show');
        void el.offsetWidth;
        el.classList.add('op-toast-show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => {
            el.classList.remove('op-toast-show');
            el.classList.add('hidden');
        }, 6000);
    }

    function deviceFeedback(target, ok, text, level, reason) {
        const message = text || (ok ? t('op.device.commandSent') : t('op.device.commandFailed'));
        /* 天线切换的反馈行在快照重绘时会被重建：改写到常驻的标题旁提示，
         * 由 renderAntSwitch 在重绘后按 antSwitchNotice 恢复，避免只闪一下。 */
        const antSwitch = target && target.closest ? target.closest('.op-antswitch') : null;
        if (antSwitch) {
            antSwitchNotice = {
                text: message,
                level: ok ? (level === 'warn' ? 'warn' : (level === 'good' ? 'good' : 'ok')) : 'bad',
                /* 波段拦截是结论不是状态，重绘时要能压住普通的现算提示。 */
                kind: reason || '',
                at: Date.now()
            };
            paintAntSwitchNote();
            if (!ok) opToast(message);
            return;
        }
        /* target 可能是按钮、chip，也可能就是卡片本身（功放面板没有
         * .op-device 外壳），两种都要找得到反馈行。 */
        const card = target && target.closest ? target.closest('.op-device') : null;
        const note = (card || target) && (card || target).querySelector
            ? (card || target).querySelector('.op-device-result') : null;
        if (note) {
            note.textContent = message;
            note.classList.toggle('bad', !ok);
            // 已下发但没回执：黄色提示，不按失败处理（不弹红、不重拉快照）。
            note.classList.toggle('warn', ok && level === 'warn');
            // 设备已回执：明确的成功态，不再是一行灰字。
            note.classList.toggle('good', ok && level === 'good');
        }
        if (!ok) opToast(message);
    }

    /**
     * 波段拦截的两种语义靠这条判定分流：点了具体某副天线，还是整波段无候选。
     * 天线 chip 的点击处理器只给 `{id}`（设备对象不是快照里的完整设备，没有 type），
     * 所以「没有 type 但命令/响应里的目标就是那副天线 id」同样算点了具体天线。
     */
    function isAntennaTarget(device, body) {
        if (device && device.type === 'antenna') return true;
        const id = device && device.id ? String(device.id) : '';
        if (!id) return false;
        const source = body && typeof body === 'object' ? body : {};
        const target = String(source.antenna_id || source.target_antenna_id || source.device_id || '');
        return !!target && target === id;
    }

    function errorNote(result, error) {
        /* 服务端拒绝时把结构化字段填进文案：只印「设备被 {owner} 占用」等于没说，
         * 操作员要知道是哪一席占着；波段不匹配也要说清这副天线能打哪些波段，
         * 否则只能自己回去翻设备配置。 */
        const source = (result && typeof result === 'object' && result) ||
            (error && error.body && typeof error.body === 'object' && error.body) || {};
        const code = source.error ? String(source.error) : '';
        if (!code) return '';
        const key = 'dev.error.' + code;
        /* 波段名保持配置里的写法（20m / 15m），大写反而不像频率段。 */
        const bandText = value => (value ? String(value).trim() : '');
        let params = {};
        if (code === 'device-locked') {
            params = {owner: source.owner ? seatDisplayName(source.owner) : '—'};
        } else if (code === 'band-mismatch') {
            const usable = Array.isArray(source.antenna_bands)
                ? source.antenna_bands.map(bandText).filter(Boolean) : [];
            params = {
                band: bandText(source.band) || '—',
                bands: usable.length ? usable.join(' / ') : '—'
            };
        }
        const text = t(key, params);
        return text === key ? '' : ' · ' + text;
    }

    /* 回执要写回卡片时，节点可能已经被一次快照刷新替换掉：按设备 id 重新找，
     * 否则失败说明只写在脱离文档的旧节点上，操作员什么也看不到。 */
    function feedbackHost(card, device) {
        if (card && card.isConnected) return card;
        const id = String((device && device.id) || '');
        if (id) {
            for (const node of document.querySelectorAll('[data-op-device]')) {
                if (String(node.dataset.opDevice) === id) return node;
            }
            for (const node of document.querySelectorAll('[data-op-ant-route]')) {
                if (String(node.dataset.opAntRoute) === id) return node;
            }
        }
        return card;
    }

    /* refresh=false：塔的升降/停止已经本地即时回执，不必等一轮快照，
     * 否则慢链路上这条快照会把后面的按住帧和停止命令堵在队列里。 */
    async function runDeviceCommand(card, device, body, {notifySuccess = false, refresh = true, seat} = {}) {
        /* 旋转器命令在发出去的那一刻就写「正在转向…」：慢链路上回执要 1–4 秒，
         * 不能等它回来才给反馈。回执一到就撤，后面交给 motion_state / 快照。 */
        const turning = body.command === 'rotate'
            ? rotorTurningText(body.azimuth)
            : body.command === 'stop' ? t('op.device.rotator.stopping') : '';
        if (turning) markRotorPending(device.id, turning);
        /* 切换命令的回执可能要等设备回读（心跳周期长的设备要几秒）：
         * 发出那一刻就开始补刷，回读一命中界面立刻变绿，不用等 202 落地，
         * 也不用等下一轮 3 秒快照。 */
        const switchCommand = (body.command === 'select' || body.command === 'route') &&
            !!(card && card.closest && card.closest('.op-antswitch'));
        if (switchCommand) scheduleSwitchFollowUp();
        try {
            const result = await sendDeviceCommand(device.id, body, {seat: seat || commandSeat()});
            const ok = !!result && result.ok !== false;
            /* 塔的升降/停止是三类不同动作，回执带上动作名，免得操作员只看到
             * 一句「指令已发送」却不知道哪条指令生效了。 */
            const action = body.command === 'tower_hold'
                ? t(String(body.direction || '').toLowerCase() === 'down'
                    ? 'op.device.tower.down' : 'op.device.tower.up')
                : body.command === 'tower_stop' ? t('op.device.tower.stop')
                    : body.command === 'rotate'
                        ? t('op.device.rotator.target', {deg: Math.round(Number(body.azimuth) || 0)})
                        : body.command === 'stop' ? t('op.device.rotator.stop') : '';
            /* 手动设备的回执里没有“已下发”，只有“已记录，手动设备会照此执行”。
             * 文案必须分开，否则操作员会一直盯着界面等设备回报。 */
            const done = !ok ? t('op.device.commandFailed')
                : (action ? action + ' · ' : '') +
                    t(result.ack === false
                        ? 'op.device.commandUnacked'
                        : (result.manual ? 'op.device.manualDone'
                            : (result.ack === true ? 'op.device.commandConfirmed'
                                : 'op.device.commandSent')));
            if (!ok) {
                /* 失败先回滚：本地不做任何 route/chain 的乐观修改，界面完全以
                 * 服务端快照为准。重新拉一次快照，把失败期间可能被别的席位
                 * 改掉的链路、按钮配色立刻拉回来，再把原因写回刷新后的卡片。 */
                if (refresh) await loadDevices();
                /* 波段拦截不是「指令发送失败」：服务端根本没下发，红色失败
                 * 文案会让操作员以为设备或链路坏了。按黄色拦截提示写清原因。 */
                const blocked = !!result && result.error === 'band-mismatch';
                /* 点的是一副具体天线时只说这副天线；整波段无候选才说全波段。 */
                const blockedText = bandBlockedMessage(t, {
                    antenna: isAntennaTarget(device, body),
                    note: errorNote(result)
                });
                deviceFeedback(feedbackHost(card, device), blocked,
                    blocked ? blockedText : t('op.device.commandFailed') + errorNote(result),
                    blocked ? 'warn' : '', blocked ? 'band' : '');
                return false;
            }
            const target = Number(body.azimuth);
            if (body.command === 'rotate') {
                rotorTargets.set(device.id, body.azimuth);
                const primary = rotatorDevice();
                if (!primary || String(primary.id) === String(device.id)) {
                    state.rotorTarget = body.azimuth;
                }
                /* 输入框/预设/左右微调与地图点击同一条口径：顶部方位提示跟着
                 * 新目标走，不能停在上一次地图点击的角度上。 */
                if (Number.isFinite(target)) showMapFlag(t('op.map.target', {deg: Math.round(target)}), true);
            } else if (body.command === 'stop') {
                /* 停止后目标作废：清掉本地目标、地图光束与顶部方位文字，
                 * 罗盘只显示设备回报的当前方位（服务端已把 target 置空，
                 * 这里绝不写 0°）。 */
                rotorTargets.delete(device.id);
                const primary = rotatorDevice();
                if (!primary || String(primary.id) === String(device.id)) state.rotorTarget = null;
                hideMapFlag();
                if (state.map) state.map.clearTarget();
            }
            /* 切换命令的说法以回读为准：设备只回执、口位没跟上时，
             * 「指令已发送」不能盖掉真实的「未回执（回读位置仍为 X）」。 */
            if (refresh) await loadDevices();
            if (switchCommand) {
                const mismatch = antSwitchMismatch();
                const warn = antSwitchUnconfirmed || !!mismatch;
                /* 成功回执带上目标天线名：只写「切换成功」看不出切到哪一支。 */
                const antennaId = (result && (result.target_antenna_id || result.antenna_id))
                    || body.target_antenna_id || body.antenna_id || '';
                const antennaName = (() => {
                    const snap = deviceSnapshot();
                    const list = snap && Array.isArray(snap.devices) ? snap.devices : [];
                    const found = list.find(item => String(item.id) === String(antennaId));
                    return found && found.name ? found.name : '';
                })();
                const ackedNow = !!(result && result.ack === true);
                const candidate = {
                    text: mismatch
                        ? (antSwitchAcked
                            ? t('op.antswitch.ackedMismatch', {pos: mismatch.value})
                            : t('op.antswitch.unackedMismatch', {pos: mismatch.value}))
                        : (antSwitchUnconfirmed ? t('op.antswitch.unconfirmed')
                            : antSwitchSuccessText(antennaName, ackedNow,
                                previousAntennaName(deviceLabel(antennaName)))),
                    level: warn ? 'warn' : 'good',
                    kind: warn ? 'process' : 'switch',
                    acked: ackedNow,
                    at: Date.now()
                };
                /* 成功档也要过保鲜：随后的 switch-verified 推送带着 acked=false 时，
                 * 不能把刚写下的「设备已回执」在 0.1 秒内改写成「回读已确认」。 */
                antSwitchNotice = warn ? candidate : nextSuccessNotice(antSwitchNotice, candidate);
                paintAntSwitchNote();
            } else {
                /* 成功回执必须在 loadDevices 之前写：快照回来会重建整张设备卡，
                 * 内联那行随即被清掉。设备没回 ACK 只是未验证，按黄色提示写，
                 * 不能当成失败弹红字或回滚链路；有 ACK 的走绿色成功态。 */
                if (result && result.ack !== false) clearStaleAntSwitchNotice();
                deviceFeedback(feedbackHost(card, device), true, done,
                    result && result.ack === false ? 'warn'
                        : (result && result.ack === true ? 'good' : ''));
            }
            if (notifySuccess) opToast(done);
            if (switchCommand) scheduleSwitchFollowUp();
            else scheduleDeviceFollowUp();
            return true;
        } catch (error) {
            /* transport 层在客户端超时/中止时抛 TimeoutError / AbortError。
             * 请求可能已经到达服务端并执行，不能按「指令发送失败」回滚；
             * 按未回执提示，保留当前界面等下一次快照对账。 */
            if (error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
                deviceFeedback(feedbackHost(card, device), true,
                    t('op.device.commandUnacked'), 'warn');
                return false;
            }
            /* 服务端拒绝走 HTTP 4xx（HttpError.body 带结构化错误码）：波段拦截
             * 在异常分支同样不能包成红色「指令发送失败」。 */
            const body = error && error.body && typeof error.body === 'object' ? error.body : null;
            if (body && body.error === 'band-mismatch') {
                if (refresh) {
                    try { await loadDevices(); } catch (e) { /* 拉取失败也要把原因写出来 */ }
                }
                deviceFeedback(feedbackHost(card, device), true,
                    bandBlockedMessage(t, {
                        antenna: isAntennaTarget(device, error && error.body),
                        note: errorNote(null, error)
                    }), 'warn', 'band');
                return false;
            }
            const message = t('op.device.commandFailed') + errorNote(null, error);
            if (refresh) {
                try { await loadDevices(); } catch (e) { /* 拉取失败也要把原因写出来 */ }
            }
            deviceFeedback(feedbackHost(card, device), false, message);
            return false;
        } finally {
            if (turning) markRotorPending(device.id, null);
        }
    }

    /* 塔指令排队：上一个请求落地后才发下一个，保证停止/释放一定晚于按住帧。 */
    function queueTowerSend(task) {
        const next = state.towerSend.then(task).catch(() => null);
        state.towerSend = next;
        return next;
    }

    /* 按住心跳帧：上一条还在路上就丢掉这一帧，服务端 1.5s 心跳不会断。 */
    function tryTowerHold(task) {
        if (state.towerBusy) return Promise.resolve(null);
        return queueTowerSend(() => {
            state.towerBusy = true;
            return task().finally(() => { state.towerBusy = false; });
        });
    }

    function stopTowerHold() {
        if (state.towerTimer) {
            clearInterval(state.towerTimer);
            state.towerTimer = null;
        }
        const id = state.towerHold;
        /* 席位必须在按下的那一刻记下来：松手后操作员往往立刻切到另一席，
         * 释放请求排队执行时 commandSeat() 已经是新席位，服务端看到的是
         * 「S2 释放 S1 的租约」，owner 判断不通过 → 塔一直被上一席占着，
         * 邻座几秒内按下去就报「设备被 席位 1 占用」。 */
        const heldBy = state.towerSeat || commandSeat();
        state.towerHold = null;
        state.towerSeat = null;
        if (id) {
            /* 松手即回落：手动塔没有真实回执，本地先写「已停止」并重绘，
             * 不等下一轮快照；服务端清空方向后快照证实同值，覆盖自动撤掉。 */
            setTowerLocal(id, '');
            renderTower();
            /* 收尾动作，失败只吞掉：pointerup 里抛未捕获拒绝没有意义，
             * 首帧的失败提示已由 startTowerHold 的 runDeviceCommand 给出。
             * 释放排在所有按住帧之后，服务端最终一定收到的是释放。 */
            queueTowerSend(() => sendDeviceCommand(id, {command: 'tower_release'}, {seat: heldBy}))
                .then(() => { if (state.active) void loadDevices(); });
        }
    }

    /* 停止：先掐掉按住循环、本地立即回落，再把 stop 排到在途 hold 之后。
     * 真实鼠标下 pointerup 的同步重绘会把按钮换掉，click 可能不再触发，
     * 所以 pointerdown 也走这里；400ms 内重复调用只发一次。 */
    let lastTowerStopAt = 0;

    function stopTowerNow(card, device) {
        if (Date.now() - lastTowerStopAt < 400) return;
        lastTowerStopAt = Date.now();
        const heldBy = state.towerSeat || commandSeat();
        if (state.towerHold === device.id) {
            if (state.towerTimer) {
                clearInterval(state.towerTimer);
                state.towerTimer = null;
            }
            state.towerHold = null;
            state.towerSeat = null;
        }
        setTowerLocal(device.id, '');
        renderTower();
        void queueTowerSend(() => runDeviceCommand(card, device,
            {command: 'tower_stop'}, {notifySuccess: true, refresh: false, seat: heldBy}))
            .then(ok => {
                if (!ok) {
                    towerLocal.delete(String(device.id));
                    renderTower();
                }
            });
    }

    function startTowerHold(card, device, direction) {
        stopTowerHold();
        state.towerHold = device.id;
        /* 整段按住（心跳帧、停止、释放）都归属按下它的那个席位。 */
        state.towerSeat = commandSeat();
        /* 按下就显示方向：不等首个命令的往返，手动塔本来就是“界面即状态”。 */
        setTowerLocal(device.id, direction);
        renderTower();
        state.towerTimer = setInterval(() => {
            if (state.towerHold !== device.id) {
                stopTowerHold();
                return;
            }
            /* 重复帧只维持"按住"，失败必须静默：否则设备未配置时每 500ms
             * 抛一次未捕获 Promise 拒绝，把控制台刷满。 */
            void tryTowerHold(() => sendDeviceCommand(device.id,
                {command: 'tower_hold', direction}, {seat: state.towerSeat || commandSeat()}));
        }, 500);
        void tryTowerHold(() => runDeviceCommand(card, device,
            {command: 'tower_hold', direction},
            {notifySuccess: true, refresh: false, seat: state.towerSeat || commandSeat()}))
            .then(ok => {
                /* 首帧明确失败才撤掉本地方向；被节流跳过（null）不算失败。 */
                if (ok === false) {
                    towerLocal.delete(String(device.id));
                    renderTower();
                }
            });
    }

    // ---- async data -------------------------------------------------------
    async function loadPropagation() {
        try {
            state.prop = await getPropSnapshot();
            renderBands();
            renderSpace();
        } catch (error) {
            console.warn('op view: propagation unavailable', error);
        }
    }

    async function loadPaths() {
        try {
            state.paths = await fetchPaths({hours: 2});
            renderWorkability();
        } catch (error) {
            state.paths = {rows: []};
            renderWorkability();
        }
        renderAdvice();
    }

    /* Contest score comes from the station snapshot; the QSO total is read from
     * the database count endpoint (placeholders included) on every refresh. */
    async function loadScore() {
        try {
            const snapshot = await getStationState();
            state.stationScore = snapshot && snapshot.score || null;
            /* 同一份快照里还有实时电台与席位：QSO 页首轮请求超时（页面重载时
             * 同源连接被静态资源占满）后，这一轮把共享站态补上并重绘，OP 不必
             * 等下一次 RadioInfo 才从「等待上报」恢复。只在“从无到有”时重绘，
             * 平时这份轮询不打扰已经正确的界面。 */
            const before = radioOf(currentSeat());
            if (snapshot && snapshot.radios && ctx.qso && ctx.qso.adoptStation) {
                ctx.qso.adoptStation(snapshot);
                if (state.active && !before && radioOf(currentSeat())) handleStation();
            }
        } catch (error) {
            state.stationScore = null;
        }
        renderScore();
        void loadQsoCount();
    }

    async function loadMultipliers() {
        try {
            const mode = contestModes().length === 1 ? contestModes()[0] : 'ALL';
            state.multipliers = await fetchMultipliers({mode, scope: 'contest'});
        } catch (error) {
            state.multipliers = null;
        }
        renderMultipliers();
        renderAdvice();
    }

    function scheduleAdviceRefresh() {
        clearTimeout(state.adviceTimer);
        state.adviceTimer = setTimeout(() => {
            if (state.active) loadAdvice();
        }, 3000);
    }

    function scheduleMultiplierRefresh() {
        clearTimeout(state.multTimer);
        state.multTimer = setTimeout(() => {
            if (state.active) loadMultipliers();
        }, 10000);
    }

    async function loadMySpots() {
        if (!myCall()) {
            state.mySpots = [];
            renderMap();
            return;
        }
        try {
            const rows = await fetchSpots({call: myCall(), limit: 300});
            for (const row of rows) {
                if (String(row.monitored_call || '').toUpperCase() !== myCall()) continue;
                ingestSpot(row);
                if (!state.mySpots.some(item => spotKeyOf(item) === spotKeyOf(row))) {
                    state.mySpots.push(row);
                }
            }
            state.mySpots.sort((a, b) => timeOf(a.timestamp) - timeOf(b.timestamp));
            state.mySpots = state.mySpots.slice(-300);
        } catch (error) {
            console.warn('op view: my spots unavailable', error);
        }
        renderMap();
    }

    /* Opponent rows come from the server-side watched scope: the live callsign
       list and the opponent TTL are applied inside the query, so a call removed
       from the list stops coming back without waiting for any page state. */
    async function loadOpponents() {
        if (!myCall()) {
            opponentPanel.render([], '', []);
            return;
        }
        try {
            const rows = await fetchSpots({limit: 1500});
            rows.forEach(ingestSpot);
        } catch (error) {
            console.warn('op view: opponent bootstrap unavailable', error);
        }
        try {
            state.monitoredCalls = await fetchCallsigns();
        } catch {
            // Keep the previous list; the server side already filters.
        }
        await refreshOpponentRows();
    }

    async function refreshOpponentRows() {
        if (!myCall()) return;
        try {
            state.opponentRows = await fetchSpots({scope: 'watched', limit: 400});
        } catch (error) {
            // Network hiccup: keep the previous rows instead of blanking the panel.
            state.opponentRows = state.opponentRows || [];
        }
        recomputeOpponents();
    }

    function recomputeOpponents() {
        if (!myCall()) {
            opponentPanel.render([], '', []);
            return;
        }
        /* Allowlist inside the aggregation: PSKR regional rows carry the
         * receiving station in monitored_call, so an empty or failed callsign
         * fetch must hide the section instead of showing every row. */
        const calls = Array.isArray(state.monitoredCalls) ? state.monitoredCalls : [];
        const ttlMin = Math.min(180, Math.max(5, Number(ctx.settings && ctx.settings.opponentWindowMin) || 30));
        opponentPanel.setOptions({windowMin: ttlMin});
        opponentPanel.render(state.opponentRows, myCall(), calls);
    }

    // ---- selected seat -----------------------------------------------------
    /* The OP view has no "all seats" aggregate any more: one concrete seat is
     * always active and the choice survives a reload. */
    function loadSeat() {
        try {
            return localStorage.getItem(SEAT_KEY) || '';
        } catch {
            return '';
        }
    }

    function saveSeat(value) {
        try {
            localStorage.setItem(SEAT_KEY, String(value));
        } catch {
            // Remembering the seat is a convenience only.
        }
    }

    function loadMapSource() {
        try {
            return localStorage.getItem(MAP_SOURCE_KEY) || '';
        } catch {
            return '';
        }
    }

    function saveMapSource(value) {
        try {
            localStorage.setItem(MAP_SOURCE_KEY, String(value));
        } catch {
            // Remembering the map source is a convenience only.
        }
    }

    /* 切过的图源优先；没切过就跟随设置里的「底图」，都对不上才用内置陆地。 */
    function preferredMapSource() {
        const stored = loadMapSource();
        if (OP_MAP_SOURCES.includes(stored)) return stored;
        const configured = ctx.settings && ctx.settings.tiles;
        if (OP_MAP_SOURCES.includes(configured)) return configured;
        return OP_MAP_SOURCES[0];
    }

    // ---- call sanity check ------------------------------------------------
    /* 操作员点「无误」= 这个呼号本身没有错。白名单存在服务端设置
       opConfirmedCalls 里，所以全部席位共享一份记忆，后续再录入同一
       呼号不再提示；「全部重置」把设置恢复默认，记忆随之清空。 */
    const CONFIRM_MAX_CHARS = 2000;

    function confirmedCalls() {
        return new Set(String(ctx.settings.opConfirmedCalls || '')
            .split(',').map(value => value.trim().toUpperCase()).filter(Boolean));
    }

    function rememberConfirmedCall(call) {
        const value = String(call || '').trim().toUpperCase();
        if (!value) return;
        const known = confirmedCalls();
        known.delete(value);
        const list = [...known, value];
        while (list.length > 1 && list.join(',').length > CONFIRM_MAX_CHARS) list.shift();
        ctx.settings.opConfirmedCalls = list.join(',');
        ctx.saveSettings({opConfirmedCalls: ctx.settings.opConfirmedCalls});
        // 同一呼号在其他席位/电台上的提醒也一并撤掉。
        for (const [key, item] of [...state.suspects.entries()]) {
            if (item.call === value) state.suspects.delete(key);
        }
    }

    function loadReview() {
        try {
            const raw = JSON.parse(localStorage.getItem(REVIEW_KEY) || '{}');
            const cutoff = Date.now() - 7 * 24 * 3600000;
            const clean = {};
            for (const [key, value] of Object.entries(raw || {})) {
                if (value && Number(value.at) >= cutoff) clean[key] = value;
            }
            return clean;
        } catch {
            return {};
        }
    }

    function saveReview() {
        try {
            localStorage.setItem(REVIEW_KEY, JSON.stringify(state.review));
        } catch {
            // Review state is a convenience only; failing to persist is harmless.
        }
    }

    function reviewKey(qso) {
        return String(qso.n1mmId || '') + '|' + String(qso.call || '').toUpperCase();
    }

    function scheduleSuspects() {
        if (!ctx.settings.opSuspiciousCheck) return;
        // 只看当前席位的最新一条 QSO，其他席位的记录不参与检查也不显示。
        const candidates = [];
        for (const seat of visibleSeats()) {
            const latest = lastQsoFor(seat);
            if (latest) candidates.push({seat: String(seat), qso: latest});
        }
        const confirmed = confirmedCalls();
        // 同一条 QSO 被 N1MM 改了呼号时，旧呼号的提醒要跟着消失；
        // 但新 QSO 不会清掉任何尚未处理的提醒。
        const liveCallById = new Map();
        for (const qso of state.qsos.values()) {
            if (qso.n1mmId !== undefined && qso.n1mmId !== null) {
                liveCallById.set(String(qso.n1mmId), String(qso.call || '').trim().toUpperCase());
            }
        }
        const allowed = new Set(visibleSeats().map(String));
        for (const [key, item] of [...state.suspects.entries()]) {
            // 别的席位刚点过「无误」：这条提醒已经不该再挂着了。
            if (confirmed.has(item.call)) {
                state.suspects.delete(key);
                continue;
            }
            if (!allowed.has(String(item.seat))) continue;
            const liveCall = liveCallById.get(String(item.n1mmId));
            if (liveCall && liveCall !== item.call) state.suspects.delete(key);
        }
        for (const {seat, qso} of candidates) {
            const key = reviewKey(qso);
            const call = String(qso.call || '').trim().toUpperCase();
            // 「已确认无误」的呼号是全部席位共享的记忆；已核对过的 QSO 也不再重复请求。
            if (confirmed.has(call) || state.review[key] || state.checked.has(key) || state.suspects.has(key)) continue;
            state.suspects.set(key, {
                key,
                call,
                n1mmId: qso.n1mmId,
                seat,
                radioNr: qso.radioNr || 1,
                ts: qso.ts,
                band: qso.band,
                freqKhz: qso.freqKhz,
                status: 'checking'
            });
        }
        renderSuspects();
        queueChecks();
    }

    function queueChecks() {
        if (state.checking) return;
        const allowed = new Set(visibleSeats().map(String));
        const pending = [...state.suspects.values()]
            .filter(item => item.status === 'checking' && allowed.has(String(item.seat)))
            .sort((a, b) => timeOf(a.ts) - timeOf(b.ts));
        if (!pending.length) return;
        state.checking = (async () => {
            for (const item of pending) {
                if (!state.active) break;
                // 切到别的席位后，旧席位的待检项先让路；切回来会重新入队。
                if (!visibleSeats().map(String).includes(String(item.seat))) continue;
                await checkOne(item);
                await new Promise(resolve => setTimeout(resolve, 1200));
            }
        })().finally(() => {
            state.checking = null;
            // 队列忙的时候可能又来了新 QSO，或切换了席位：按当前席位的待检项补一轮。
            const now = new Set(visibleSeats().map(String));
            const waiting = [...state.suspects.values()]
                .some(item => item.status === 'checking' && now.has(String(item.seat)));
            if (waiting && state.active) queueChecks();
        });
    }

    function settleSuspect(item, status, reason, result) {
        const live = state.suspects.get(item.key);
        if (!live) return;
        live.status = status;
        live.reason = reason || '';
        if (result) {
            live.scp = result.scp || live.scp || null;
            live.qrz = result.qrz || live.qrz || null;
        }
        state.checked.add(item.key);
        renderSuspects();
        // 「校验通过 / 未完成」只是过程反馈，留几秒让 OP 看到后自动收起；
        // 需要人工确认的失败项不会走这里，会一直保留到 OP 点按钮。
        setTimeout(() => {
            const current = state.suspects.get(item.key);
            if (current && current.status === status) {
                state.suspects.delete(item.key);
                renderSuspects();
            }
        }, 8000);
    }

    async function checkOne(item) {
        if (!state.suspects.has(item.key)) return;
        try {
            const result = await checkCallsign(item.call, item.n1mmId, {
                qrz: Boolean(ctx.settings.opSuspiciousQrz),
                scp: Boolean(ctx.settings.opScpCheck)
            });
            if (!state.suspects.has(item.key)) return;
            const scp = result.scp || {status: 'unavailable'};
            const qrz = result.qrz || {status: 'disabled'};
            // SCP 或 QRZ 任一命中都算通过；QRZ 没配置不影响 SCP 的结论。
            const passed = scp.status === 'hit' || qrz.status === 'found'
                || result.status === 'scp' || result.status === 'qrz-found';
            if (passed) {
                settleSuspect(item, 'passed', '', result);
                return;
            }
            // 只有 QRZ 明确查无此呼号才要求 OP 确认；SCP 未命中只是辅助信息。
            if (qrz.status === 'not-found' || result.status === 'qrz-not-found') {
                item.status = 'failed';
                item.scp = scp;
                item.qrz = qrz;
                renderSuspects();
                return;
            }
            settleSuspect(item, 'unverified', result.reason || '', result);
        } catch (error) {
            settleSuspect(item, 'unverified', 'qrz-error');
        }
    }

    function acceptSuspect(key, status) {
        const item = state.suspects.get(key);
        if (status === 'ok') {
            // 「无误」认的是呼号本身：写进服务端白名单，之后不再提示。
            if (item) rememberConfirmedCall(item.call);
        } else {
            // 「已修改」只认这一条 QSO，等 N1MM 把改好的呼号送上来。
            state.review[key] = {status, at: Date.now()};
            saveReview();
        }
        state.suspects.delete(key);
        renderSuspects();
        if (status === 'fixed' && ctx.qso && ctx.qso.loadStation) {
            ctx.qso.loadStation();
        }
    }

    // ---- lifecycle --------------------------------------------------------
    function ensureMap() {
        if (state.map) {
            syncMapSource();
            return;
        }
        state.map = createOpMap($('#opMap'), {
            onBearing: handleMapBearing,
            /* 按下/拖动时就报方位：提示文字跟着指针走，不用等松开。 */
            onPreview: deg => showMapFlag(t('op.map.target', {deg: Math.round(deg)}), true),
            canRotate: () => Boolean(rotatorDevice()),
            provider: preferredMapSource()
        });
        state.map.resize();
        renderMap();
    }

    /**
     * 操作员没在 OP 上手动切过图源时，跟随设置里的「底图」；
     * 切过之后本地选择优先，不能被全局设置覆盖回去。
     */
    function syncMapSource() {
        if (loadMapSource()) return;
        const configured = ctx.settings && ctx.settings.tiles;
        if (!OP_MAP_SOURCES.includes(configured) || configured === state.map.provider) return;
        state.map.setProvider(configured);
        renderMapSources();
        renderMapLegend();
    }

    function refreshAll() {
        renderSeatOptions();
        renderBands();
        renderSpace();
        renderScore();
        renderCharts();
        /* The shared renderer paints #oppRows from the rows it already holds. */
        opponentPanel.trim();
        renderWorkability();
        renderSuspects();
        renderMultipliers();
        renderBottom();
        renderAmps();
        renderBandOccupancy();
        renderAntSwitch();
        renderStationCard();
        renderCameraCard();
        applyOpLayout();
        renderAdvice();
        renderMap();
    }

    async function show() {
        state.active = true;
        document.querySelector('.main')?.classList.add('op-active');
        $('#opView').classList.remove('hidden');
        /* 重新打开 OP 视图等同刷新这一块：允许上次失败的摄像头再试一次。 */
        cameraFailedId = '';
        syncStationScore();
        ensureMap();
        requestAnimationFrame(() => state.map && state.map.resize());
        /* 首屏先等这一轮设备快照（席位计划、电台绑定都在里面）再画：否则铭牌和
         * 电台卡会先按实时席位回退成「席位 1 / 未绑定」，要等下一次轮询才纠正，
         * 操作员看到的就是一份错误的首屏。快照拿不到也要画，最多等 3 秒，
         * 之后的 3 秒轮询照常重试并重绘。 */
        await Promise.race([
            loadDevices(),
            new Promise(resolve => setTimeout(resolve, 3000))
        ]);
        refreshAll();
        loadQsos();
        void loadQsoCount();
        loadScore();
        loadPropagation();
        loadPaths();
        loadMultipliers();
        loadAdvice();
        loadMySpots();
        loadOpponents();
        state.timers.forEach(timer => clearInterval(timer));
        state.timers = [
            // Numbers and advice: 2 s local recompute, WS updates are instant.
            setInterval(() => {
                if (!state.active) return;
                renderScore();
                renderAdvice();
            }, 2000),
            // Map markers are heavier; the WS handlers redraw immediately.
            setInterval(() => {
                if (!state.active) return;
                renderMap();
                renderBottom();
                renderCharts();
            }, 10000),
            // Device snapshot drives every OP control; never cache it locally.
            setInterval(() => { if (state.active) void loadDevices(); }, 3000),
            // Opponents come from the WS spot stream; this is only recompute.
            setInterval(() => { if (state.active) refreshOpponentRows(); }, 5000),
            setInterval(() => { if (state.active) loadMySpots(); }, 15000),
            setInterval(() => { if (state.active) loadPaths(); }, 10000),
            setInterval(() => { if (state.active) loadOpponents(); }, 60000),
            setInterval(() => { if (state.active) loadPropagation(); }, 120000),
            setInterval(() => { if (state.active) loadMultipliers(); }, 60000),
            setInterval(() => { if (state.active) loadScore(); }, 30000),
            setInterval(() => { if (state.active) loadAdvice(); },
                Math.max(15, Number(ctx.settings.adviceRefreshSec) || 60) * 1000)
        ];
        /* 首轮站态请求赶上页面重载（同源连接被静态资源占满）时会超时，
         * 5 秒后补一次：拿到实时电台就立即重绘，不用干等 30 秒那一轮。 */
        state.timers.push(setTimeout(() => {
            if (state.active && !radioOf(currentSeat())) void loadScore();
        }, 5000));
    }

    function hide() {
        state.active = false;
        stopTowerHold();
        closePresetEditor();
        document.querySelector('.main')?.classList.remove('op-active');
        $('#opView').classList.add('hidden');
        state.timers.forEach(timer => clearInterval(timer));
        state.timers = [];
        clearTimeout(state.multTimer);
        clearTimeout(state.adviceTimer);
    }

    /* Score 报文先写进 QSO 页的站态；OP 视图取同一份，打开视图和实时报文到达时
     * 数字都与 QSO 页一致，不必等 30 秒一轮的 loadScore。 */
    function syncStationScore() {
        const station = ctx.qso && ctx.qso.state && ctx.qso.state.station;
        if (station && station.score) state.stationScore = station.score;
    }

    let lastStationBand = '';

    function handleStation() {
        if (!state.active) return;
        /* 换波段的那一刻就主动补刷设备快照：联动下发、回读确认、拒绝结论都发生在
         * 之后的一两秒里。只靠 3 秒一轮的 loadDevices，绿字/黄字会被拖到 2.5 秒外；
         * radio 报文是页面本来就在吃的信号，不依赖 devices 广播是否到达。 */
        const view = (seatOwnership() || {}).view || {};
        const band = String(view.band || '');
        if (band && band !== lastStationBand) {
            if (lastStationBand) scheduleSwitchFollowUp();
            lastStationBand = band;
        }
        syncStationScore();
        // Score 落库会同步占位行；等异步写入完成后再读库计数。
        void loadQsoCount(300);
        renderSeatOptions();
        renderScore();
        renderBottom();
        renderMultipliers();
        renderBandOccupancy();
        renderAntSwitch();
        /* 电台卡片跟着 radio 报文重绘：收发灯、频率、波段、模式全在 radio 状态里，
         * 只靠 3 秒一轮的 loadDevices 轮询会滞后到实际状态之外，
         * 而 QSO 地图的本台状态就是在同一条报文里立刻重绘的。 */
        renderStationCard();
        renderCameraCard();
        applyOpLayout();
        renderAdvice();
    }

    function handleQso(message) {
        if (!state.active) return;
        addQso(message.payload || message);
        // A new contact ends any ignored RUN reminder, so the next idle streak
        // can warn again instead of staying silent for the session.
        for (const key of [...state.adviceDismissed]) {
            if (key.startsWith('run|')) state.adviceDismissed.delete(key);
        }
        renderScore();
        renderCharts();
        renderMap();
        renderBottom();
        renderAdvice();
        scheduleSuspects();
        scheduleMultiplierRefresh();
        scheduleAdviceRefresh();
        void loadQsoCount(300);
    }

    function handleDelete(message) {
        if (!state.active) return;
        const payload = message.payload || message;
        const id = payload && (payload.n1mmId || payload.n1mm_id || payload.id);
        if (id === undefined) return;
        for (const [key, qso] of state.qsos.entries()) {
            if (String(qso.n1mmId) === String(id)) state.qsos.delete(key);
        }
        for (const [key, item] of [...state.suspects.entries()]) {
            if (String(item.n1mmId) === String(id)) state.suspects.delete(key);
        }
        renderSuspects();
        renderMap();
        renderBottom();
        renderAdvice();
        renderScore();
        renderCharts();
        scheduleMultiplierRefresh();
        scheduleAdviceRefresh();
        void loadQsoCount(300);
    }

    function handleSpot(message) {
        if (!state.active) return;
        const payload = message.payload || message;
        const rows = Array.isArray(payload) ? payload : [payload];
        // Keep every rival spot in memory for the 5 s opponent recompute.
        rows.forEach(ingestSpot);
        if (!myCall()) return;
        let mine = false;
        for (const spot of rows) {
            if (String(spot.monitored_call || spot.monitoredCall || '').toUpperCase() !== myCall()) continue;
            const key = spotKeyOf(spot);
            if (state.mySpots.some(item => spotKeyOf(item) === key)) continue;
            state.mySpots.push(spot);
            mine = true;
        }
        if (!mine) return;
        state.mySpots = state.mySpots.slice(-300);
        renderMap();
    }

    function resize() {
        if (state.map) state.map.resize();
        if (state.active) renderCharts();
    }

    function applyLang() {
        renderTitles();
        renderSeatOptions();
        if (state.active) refreshAll();
    }

    function renderTitles() {
        $('#opSeatTitleText').textContent = t('op.seat');
        $('#opRateTitle').textContent = t('qsoRate');
        $('#opBandQsoTitle').textContent = t('op.top.bandCounts');
        $('#opQsoLabel').textContent = t('stQsos');
        $('#opScoreLabel').textContent = t('stScore');
        $('#opBandsTitle').textContent = t('op.left.bands');
        $('#opSpaceTitle').textContent = t('op.left.space');
        $('#opOppTitleText').textContent = t('op.left.opponents');
        $('#opMapTitle').textContent = t('op.map.title');
        renderMapSources();
        $('#opWorkTitle').textContent = t('op.right.workability');
        $('#opSuspectTitle').textContent = t('op.right.suspicious');
        $('#opMultTitle').textContent = t('op.right.multipliers');
        $('#opMultExpand').textContent = state.multExpanded ? t('op.mult.collapse') : t('op.mult.expand');
        $('#opBottomTitle').textContent = t('op.bottom.devices');
        $('#opAntSwitchTitle').textContent = t('op.antswitch.title');
        $('#opAmpTitle').textContent = t('op.amp.title');
        $('#opBandOccTitle').textContent = t('op.bandocc.title');
    }

    function bind() {
        $('#opAdvice')?.addEventListener('click', event => {
            const close = event.target.closest('[data-op-advice]');
            if (!close) return;
            state.adviceDismissed.add(close.dataset.opAdvice);
            renderAdvice();
        });
        $('#opSeat')?.addEventListener('change', event => {
            stopTowerHold();
            state.selectedSeat = event.target.value;
            saveSeat(state.selectedSeat);
            /* 换席位时上一席位的目标光束、方位与超时计时器一并作废；
             * 共用同一台旋转器时 renderBottom 的 focusId 不会变，必须在这里清。 */
            clearRotorTarget();
            refreshAll();
            renderMap();
            renderMultipliers();
            scheduleSuspects();
            loadAdvice();
        });
        /* 底图源切换只作用在这张地图上，本地记住选择，不动服务端设置。 */
        $('#opMapSource')?.addEventListener('change', event => {
            const key = event.target.value;
            if (!state.map || !OP_MAP_SOURCES.includes(key)) {
                renderMapSources();
                return;
            }
            state.map.setProvider(key);
            saveMapSource(state.map.provider);
            renderMapLegend();
        });
        /* 设备控制点击：旋转器卡和塔/切换卡共用同一套委托逻辑。 */
        const deviceClick = async event => {
            const claimButton = event.target.closest('[data-op-claim]');
            if (claimButton) {
                const action = claimButton.dataset.opClaim;
                const seat = String(claimButton.dataset.seat || '');
                const freqKhz = Number(claimButton.dataset.freq);
                claimButton.disabled = true;
                try {
                    const result = await changeFrequencyClaim(action, {seat, freqKhz});
                    if (result && Array.isArray(result.claims)) {
                        ctx.qso.handleStationMessage({type: 'frequencyClaims', claims: result.claims});
                    }
                    state.claimFeedback = {seat, bad: false,
                        text: t(action === 'claim' ? 'op.claim.success' : 'op.claim.released')};
                } catch (error) {
                    const body = error && error.body || {};
                    if (Array.isArray(body.claims)) {
                        ctx.qso.handleStationMessage({type: 'frequencyClaims', claims: body.claims});
                    }
                    const owner = body.owner && seatNameOf(body.owner.seat);
                    const key = body.error === 'frequency-claimed' ? 'op.claim.conflict'
                        : body.error === 'not-claim-owner' ? 'op.claim.notOwner' : 'op.claim.failed';
                    state.claimFeedback = {seat, bad: true, text: t(key, {seat: owner || ''})};
                }
                renderBottom();
                return;
            }
            const presetTap = event.target.closest('[data-op-preset]');
            if (presetTap) {
                /* 指针事件已经处理过（presetUp 里已下发/已开编辑器），这次
                 * click 只是浏览器补发的事件，不能再触发一次。 */
                if (presetPointerHandled) {
                    presetPointerHandled = false;
                    return;
                }
                const antennaCard = presetTap.closest('.op-antenna');
                activatePreset(Number(presetTap.dataset.opPreset),
                    antennaCard ? antennaCard.dataset.opDevice : '');
                return;
            }
            const presetEdit = event.target.closest('[data-op-preset-edit]');
            if (presetEdit) {
                presetEditMode = !presetEditMode;
                antennaDirty = true;
                renderBottom();
                return;
            }
            const card = event.target.closest('.op-device');
            if (!card) return;
            const device = deviceById(card.dataset.opDevice);
            if (!device) return;
            const towerStop = event.target.closest('[data-op-tower="stop"]');
            if (towerStop) {
                stopTowerNow(card, device);
                return;
            }
            const command = event.target.closest('[data-op-cmd]');
            if (!command) return;
            if (command.dataset.opCmd === 'rotate') {
                const input = card.querySelector('[data-op-azimuth]');
                /* 空值/非数字/超出 0–360 一律拒绝并提示，不能静默当 0°，
                 * 也不能把 400 折成 40 悄悄下发。 */
                const azimuth = input ? Number(String(input.value || '').trim()) : NaN;
                if (!input || String(input.value || '').trim() === '' ||
                    !Number.isFinite(azimuth) || azimuth < 0 || azimuth > 360) {
                    if (input) input.focus();
                    opToast(t('op.device.rotator.angleRequired'));
                    return;
                }
                void runDeviceCommand(card, device, {command: 'rotate', azimuth}, {notifySuccess: true});
            } else if (command.dataset.opCmd === 'stop') {
                void runDeviceCommand(card, device, {command: 'stop'}, {notifySuccess: true});
            }
            // 切换器/矩阵不再有独立控制卡：它们只作为链路路由节点存在。
        };
        [$('#opBottom'), $('#opTower')].forEach(host => host?.addEventListener('click', deviceClick));
        /* 功放设置入口：按钮来自型号 controls，只发 amp_set（standby/operate 等），
         * 不提供任何设备配置项；失败同时写卡片与顶部 toast。 */
        $('#opAmpGrid')?.addEventListener('click', event => {
            const button = event.target.closest('[data-op-amp]');
            if (!button) return;
            const card = button.closest('[data-amp]');
            if (!card) return;
            const device = ampDevices().find(item => String(item.id) === card.dataset.amp);
            if (!device) return;
            const control = ampControls(device).find(item => item.action === button.dataset.opAmp);
            if (!control) return;
            void runDeviceCommand(card, device, {command: 'amp_set', args: control.delta});
        });
        // 天线切换按钮：委托绑定，一副天线一个 chip。
        $('#opAntSwitch')?.addEventListener('click', event => {
            const chip = event.target.closest('[data-op-ant-route]');
            if (!chip) return;
            const antennaId = chip.dataset.opAntRoute;
            // 命令下发给天线设备本身：服务端沿 RF 连线自己反推链路上要拨哪几台
            // 切换器/矩阵，前端不需要知道端口名；成功后 loadDevices() 刷新，
            // 所有席位的按钮颜色都跟着快照走。
            /* `type: 'antenna'` 必须带上：波段拦截的文案分流靠它区分
             * 「点了某一副天线」与「整波段无候选」，只给 id 会恒走进后者。 */
            void runDeviceCommand(chip, {id: antennaId, type: 'antenna'},
                {command: 'route', device_id: antennaId});
        });
        /* 频率联动开关：勾选状态存服务端，按席位生效，换浏览器/关页面都继续联动。 */
        $('#opBandLink')?.addEventListener('change', event => {
            void applyBandLink(event.target.checked);
        });
        const towerPointerDown = event => {
            const button = event.target.closest('[data-op-tower]');
            // 离线锁定后按钮是 disabled：pointerdown 路径也要拦住，
            // 不能再朝服务端发一条注定 409 的 tower_hold。
            if (!button || button.disabled) return;
            const card = event.target.closest('.op-device');
            if (!card) return;
            const device = deviceById(card.dataset.opDevice);
            if (!device) return;
            event.preventDefault();
            if (button.dataset.opTower === 'stop') {
                stopTowerNow(card, device);
                return;
            }
            startTowerHold(card, device, button.dataset.opTower);
        };
        [$('#opBottom'), $('#opTower')].forEach(host => host?.addEventListener('pointerdown', towerPointerDown));
        /* 松手、取消、指针丢了捕获、指针移出塔卡：都必须结束按住循环，
         * 否则鼠标在窗口外松开时塔会一直往上走（服务端方向也留在 up）。 */
        document.addEventListener('pointerup', stopTowerHold);
        document.addEventListener('pointercancel', stopTowerHold);
        document.addEventListener('lostpointercapture', stopTowerHold);
        $('#opTower')?.addEventListener('pointerleave', stopTowerHold);
        window.addEventListener('blur', stopTowerHold);
        $('#opBottom')?.addEventListener('pointerdown', event => {
            const jog = event.target.closest('[data-op-jog]');
            if (jog) {
                if (jog.disabled) return;
                const antennaCard = jog.closest('.op-antenna');
                const rotator = deviceById(antennaCard ? antennaCard.dataset.opDevice : '') ||
                    rotatorDevice();
                if (!rotator) return;
                event.preventDefault();
                jogStart(rotator, Number(jog.dataset.opJog) < 0 ? -1 : 1);
                return;
            }
            const preset = event.target.closest('[data-op-preset]');
            if (preset) {
                if (preset.disabled) return;
                const antennaCard = preset.closest('.op-antenna');
                event.preventDefault();
                presetDown(Number(preset.dataset.opPreset),
                    antennaCard ? antennaCard.dataset.opDevice : '');
            }
        });
        const releaseAntennaPress = () => { jogRelease(); presetUp(); };
        document.addEventListener('pointerup', releaseAntennaPress);
        window.addEventListener('blur', releaseAntennaPress);
        document.addEventListener('pointercancel', () => {
            jogClearTimers();
            /* 按下时已经写了「正在转向…」，取消（手势被系统收走）要撤掉，
             * 否则状态行会一直挂着一条没有对应命令的提示。 */
            if (jogRotator) markRotorPending(jogRotator.id, null);
            jogRotator = null;
            jogLongFired = false;
            jogNotified = false;
            clearTimeout(pressTimer);
            pressTimer = null;
            pressIndex = null;
            pressRotatorId = '';
            pressLongFired = false;
            presetPointerHandled = false;
        });
        /* The preset dialog lives on <body>, so its handlers bind there, not on
         * #opBottom. Clicking the backdrop is a cancel; Esc closes; Enter in a
         * field saves. */
        const presetDialogHost = presetOverlay();
        presetDialogHost.addEventListener('click', event => {
            if (presetEditing === null) return;
            if (event.target.closest('[data-op-preset-save]')) { savePresetFromForm(presetEditing); return; }
            if (event.target.closest('[data-op-preset-clear]')) { clearPreset(presetEditing); return; }
            if (event.target.closest('[data-op-preset-cancel]')) { closePresetEditor(); return; }
        });
        presetDialogHost.addEventListener('keydown', event => {
            /* Esc 关掉编辑器的同时退出编辑模式，按钮不能停在「完成编辑」。 */
            if (event.key === 'Escape') {
                presetEditMode = false;
                antennaDirty = true;
                closePresetEditor();
                renderBottom();
                return;
            }
            if (event.key !== 'Enter') return;
            const el = event.target;
            if (el && el.matches && el.matches('[data-op-preset-name],[data-op-preset-angle]')) {
                event.preventDefault();
                if (presetEditing !== null) savePresetFromForm(presetEditing);
            }
        });
        $('#opSuspicious')?.addEventListener('click', event => {
            const ok = event.target.closest('[data-op-ok]');
            if (ok) acceptSuspect(ok.dataset.opOk, 'ok');
            const fixed = event.target.closest('[data-op-fixed]');
            if (fixed) acceptSuspect(fixed.dataset.opFixed, 'fixed');
        });
        $('#opMultExpand')?.addEventListener('click', () => {
            state.multExpanded = !state.multExpanded;
            renderMultipliers();
        });
    }

    function init() {
        renderTitles();
        renderSeatOptions();
        bind();
    }

    return {
        init,
        show,
        hide,
        resize,
        applyLang,
        handleQso,
        handleDelete,
        handleStation,
        handleDevices,
        handleSpot,
        showRuleAlert,
        /* 淡出与剪枝由 main.mjs 按 fadeSec / pruneSec 的节奏统一驱动，
         * 和 SPOT 页、QSO 页同一拍；OP 视图自己不再另设定时器。 */
        tick(now) {
            if (!state.active || !state.map) return;
            state.map.tick(now);
        },
        prune(now) {
            if (!state.active || !state.map) return;
            state.map.prune(now);
        }
    };
}
