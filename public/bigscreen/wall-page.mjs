import {getSettings} from '../shared/data/settings.mjs';
import {getPropSnapshot} from '../shared/data/propagation.mjs';
import {fetchSpots} from '../shared/data/spots.mjs';
import {fetchCallsigns, checkCallsign} from '../shared/data/callsigns.mjs';
import {fetchQsos, fetchQsoCount, qsoKey} from '../shared/data/qsos.mjs';
import {getStationState} from '../shared/data/station.mjs';
import {getDevicesSnapshot} from '../shared/data/devices.mjs';
import {bearing} from '../shared/geo/coordinates.mjs';
import {MUF_STOPS} from '../shared/propagation/forecast-view.mjs';
import {getJson, subscribeWS} from '../shared/core/transport.mjs';
import {createPoller} from '../shared/monitoring/poller.mjs';
import {renderMinuteTrend, renderPointsCurve} from './wall-charts.mjs';
/* 标记剪枝的节拍与主视图共用一份实现：改设置里的 pruneSec，地球也跟着摘掉过期
 * 弧线。fadeSec 在这里没有对应物——球面上的弧线是 WebGL 对象，不做逐帧透明度
 * 插值，到期直接摘。 */
import {pruneTickMs} from '../shared/map/marker-life.mjs';
import {buildOpponents, createOpponentRenderer, opponentColorGradient} from '../shared/opponents/opponents.mjs';
import {
    renderBands,
    renderKpi,
    renderOpponentMatrix,
    renderQsoLog,
    renderQsoStats,
    renderSpaceWeather,
    SEAT_COLORS,
    tickClock,
    tr
} from './wall-cards.mjs';
import {
    buildSeats,
    renderBandOccupancy
} from './wall-rig.mjs';
import {createWallGlobe, SPIN_SPEED} from './wall-globe.mjs';
import {applyStatic, getLanguage, setLanguage, t} from './wall-i18n.mjs';

const $ = selector => document.querySelector(selector);
/* 3D 地球上的五层：弧线（QSO）、本台 SPOT、对手 SPOT 是三维对象；电离层 MUF 场
 * （设置里叫 prop）与极区辉光（aurora）是烘焙进同一张球面贴图的栅格（见 wall-globe
 * 的 bakeOverlay）。键名与 settings.wallLayers 完全一致，设置勾选直接生效。
 * 天气场仍然不做——它是 6×11 的粗网格温度场，铺到球上只会糊住大陆轮廓。 */
const LAYER_ORDER = ['qso', 'myspot', 'dxspot', 'prop', 'aurora'];
/* prop / aurora 是「场」，不是单一颜色：prop 用 MUF 色带做渐变条，aurora 用球面
 * 上实际落笔的那支辉光绿，图例色块和画面必须同源。 */
const COLORS = {qso: '#35d6a4', myspot: '#4cc9f0', dxspot: '#ff6b6b', aurora: '#60ff96'};

/* 地球图例的席位色块：与 opponentColorGradient() 同一手法（conic-gradient 硬分
 * 段）。球面上的 QSO 落点与弧线都按席位取色（见 wall-globe 的 seatColor），
 * 原来那一颗绿色圆点等于没说话。球面点位只有颜色、没有形状标记，所以图例里不
 * 提形状——「颜色 / 形状 = 席位」那句话只挂在流水表表头上，那里两种编码都在。 */
const seatColorGradient = () => 'conic-gradient(' + SEAT_COLORS.map((color, index) =>
    color + ' ' + Math.round(index * 100 / SEAT_COLORS.length) + '% ' +
    Math.round((index + 1) * 100 / SEAT_COLORS.length) + '%').join(',') + ')';

/* MUF 图例色块：直接取球面栅格用的那 6 档色带（MUF_STOPS，低→高），等距铺成一条
 * 线性渐变。图例和画面共用同一份常量，改配色不会只改一边。 */
const mufColorGradient = () => 'linear-gradient(90deg,' + MUF_STOPS.map((rgb, index) =>
    'rgb(' + rgb.join(',') + ') ' +
    Math.round(index * 100 / (MUF_STOPS.length - 1)) + '%').join(',') + ')';

export async function startWallPage() {
    const state = {
        settings: {
            wallTitle: 'DX-COMPASS',
            wallLayers: ['prop', 'qso', 'myspot', 'dxspot'],
            wallMode: 'all'
        },
        prop: null,
        selected: [],
        cycleTimer: null,
        spotRows: [],
        watched: [],
        watchedRows: [],
        qsoRows: [],
        qsoCount: null,
        station: null,
        devices: null,
        model: null,
        settingsKey: '',
        build: ''
    };
    /* 地球舞台节点由页面传入：wall-globe 只负责往里塞 globe.gl 自己的 canvas。 */
    const globe = createWallGlobe($('#globeStage'));
    /* 新 QSO 的判定：记住上一轮画过的行标识，只给新增的那几条补一圈脉冲。 */
    let lastQsoKeys = new Set();
    /* 同一个方位角函数既喂共享渲染器，也喂 buildOpponents 的家数判定，
     * 保证「算不算对手」两边口径完全一致。 */
    const bearingOf = (lat1, lon1, lat2, lon2) => bearing(
        {lat: lat1, lon: lon1},
        {lat: lat2, lon: lon2}
    );
    const opponents = createOpponentRenderer({t, bearing: bearingOf});
    /* 非 null = 对手栏当前处于矩阵模式（对手 < 4 家）；resize 时重排矩阵，
     * 而不是交给共享渲染器的 trim——它的 trim 会拿旧的大卡盖掉矩阵。 */
    let oppMatrixRivals = null;
    const secSetting = (key, fallback, min, max) => {
        const value = Number(state.settings && state.settings[key]);
        return (Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback) * 1000;
    };
    const numSetting = (key, fallback, min, max) => {
        const value = Number(state.settings && state.settings[key]);
        return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
    };

    /* ---------- 对手栏本地渲染 ----------
     * 先用 buildOpponents 数出对手家数：不足 4 家时，共享渲染器的「一家一张
     * 横条大卡」会让整栏高度被两三家占满、几乎没有信息量，改走 wall-cards 的
     * 「波段 × 对手」紧凑矩阵（只有 1 家时矩阵退化成单列，仍然照画）；
     * ≥4 家或一家都没有时沿用共享渲染器（空态文案也由它负责）。
     * spot 列表、SPOT、语言切换、resize 四路刷新统一走这个入口，
     * 保证任何一路数据变化都会按同一口径重算。 */
    function renderOpponents() {
        const rivals = buildOpponents(state.watchedRows, state.settings.myCall, bearingOf, {
            windowMs: numSetting('opponentWindowMin', 30, 5, 180) * 60000,
            concentrationMin: numSetting('concentrationMin', 0.4, 0, 1),
            watched: state.watched
        });
        if (rivals.length && rivals.length < 4) {
            oppMatrixRivals = rivals;
            renderOpponentMatrix($('#oppRows'), rivals);
            /* 摘要徽标与共享渲染器同口径：N 对手 · M 频段。 */
            const bands = new Set();
            rivals.forEach(rival => rival.bands.forEach(band => bands.add(band.band)));
            $('#oppSummary').textContent =
                t('wall.opp.summary', {count: rivals.length, bands: bands.size});
        } else {
            oppMatrixRivals = null;
            $('#oppRows').classList.remove('opp-matrix');
            opponents.render(state.watchedRows, state.settings.myCall, state.watched);
        }
    }

    function renderLegend(shown) {
        const parts = [];
        if (shown.includes('qso')) {
            /* 只报图层名。以前这里挂着一句「颜色 = 席位」，观众既不会因此多看
             * 出一条信息，席位色也早就不在地球上单独解释了。 */
            parts.push('<span><i class="dot" style="background:' + seatColorGradient() + '"></i>' +
                t('wall.layer.qso') + '</span>');
        }
        if (shown.includes('myspot')) {
            parts.push('<span><i class="dot" style="background:' + COLORS.myspot + '"></i>' +
                t('wall.layer.myspot') + '</span>');
        }
        if (shown.includes('dxspot')) {
            /* Each rival has its own colour, so the legend shows the palette
             * swatch instead of a single neutral red. */
            parts.push('<span><i class="dot" style="background:' +
                opponentColorGradient() + '"></i>' + t('wall.layer.dxspot') + '</span>');
        }
        /* 两层栅格场：色块就是球面上真实用的那支颜色，观众能把它和画面直接对上。 */
        if (shown.includes('prop')) {
            parts.push('<span><i class="dot" style="background:' + mufColorGradient() + '"></i>' +
                t('wall.layer.prop') + '</span>');
        }
        if (shown.includes('aurora')) {
            parts.push('<span><i class="dot" style="background:' + COLORS.aurora + '"></i>' +
                t('wall.layer.aurora') + '</span>');
        }
        $('#mapLegend').innerHTML = parts.join('');
    }

    function applyWallSettings() {
        const settings = state.settings;
        $('#wallName').textContent = settings.wallTitle || 'DX-COMPASS';
        const layers = Array.isArray(settings.wallLayers) ? settings.wallLayers : [];
        const selected = LAYER_ORDER.filter(key => layers.includes(key));
        state.selected = selected.length ? selected : LAYER_ORDER.slice();
        opponents.setOptions({
            windowMin: numSetting('opponentWindowMin', 30, 5, 180),
            concentrationMin: numSetting('concentrationMin', 0.4, 0, 1),
            compactMin: numSetting('opponentCompactMin', 5, 2, 12),
            bandsMax: numSetting('opponentBandsMax', 12, 3, 12)
        });

        if (state.cycleTimer) {
            clearInterval(state.cycleTimer);
            state.cycleTimer = null;
        }

        if (settings.wallMode === 'cycle' && state.selected.length > 1) {
            let index = 0;
            const show = () => {
                LAYER_ORDER.forEach(key => globe.setVisible({[key]: false}));
                globe.setVisible({[state.selected[index]]: true});
                $('#layerTag').textContent = t('wall.layer.' + state.selected[index]) +
                    ' · ' + (index + 1) + '/' + state.selected.length;
                renderLegend([state.selected[index]]);
            };
            show();
            state.cycleTimer = setInterval(() => {
                index = (index + 1) % state.selected.length;
                show();
            }, secSetting('cycleSec', 10, 3, 60));
        } else {
            const on = {};
            LAYER_ORDER.forEach(key => { on[key] = state.selected.includes(key); });
            globe.setVisible(on);
            $('#layerTag').textContent = t('wall.layer.all', {count: state.selected.length});
            renderLegend(state.selected);
        }
    }

    /* 自转开关：globe.gl 的 OrbitControls 自带 autoRotate，这里只翻状态并把
     * 结果写回角标。地球本身可拖，观众按住就能自己转，松手后仍按这里的开关走。 */
    let spinning = true;
    function paintSpinTag() {
        const tag = $('#spinTag');
        if (!tag) return;
        tag.textContent = spinning
            ? tr('wall.globe.spinning', '自转')
            : tr('wall.globe.stilled', '已暂停');
        tag.title = tr('wall.globe.spinHint',
            '点击停止 / 恢复地球自转（约 {s} 秒一圈）', {s: Math.round(120 / SPIN_SPEED)});
        tag.classList.toggle('off', !spinning);
    }
    function toggleSpin() {
        /* setSpin() 不传参才是"取反并返回新状态"；把当前 spinning 传进去等于
         * 原样重设，角标就永远停在"自转"上。 */
        spinning = globe.setSpin();
        paintSpinTag();
    }
    if ($('#spinTag')) $('#spinTag').addEventListener('click', toggleSpin);
    paintSpinTag();

    /* QSO 层重画。除了把弧线交给地球，还要给「上一轮还不存在」的行补一圈脉冲：
     * 观众盯着球看时，一条刚打通的 QSO 应该先在落点亮起涟漪，弧线随后长出来。
     * 首轮（lastQsoKeys 为空）不补脉冲——那是历史日志，不是刚发生的事。
     * 标识口径与 wall-globe 内部完全一致，都走 QSO 仓储的 qsoKey。 */
    function drawQsoOnGlobe() {
        const keys = new Set();
        const fresh = [];
        (state.qsoRows || []).forEach(row => {
            const key = qsoKey(row);
            if (!key) return;
            keys.add(key);
            if (lastQsoKeys.size && !lastQsoKeys.has(key)) fresh.push(row);
        });
        fresh.slice(0, 6).forEach(row => globe.pulse(row, state.model));
        lastQsoKeys = keys;
        globe.drawQso(state.qsoRows, state.settings.grid, state.model, {settings: state.settings});
    }

    async function refreshSettings() {
        try {
            const settings = await getSettings();
            if (settings) state.settings = {...state.settings, ...settings};
        } catch (error) {
            /* Keep the previous settings and the read-only defaults. */
        }
        const lang = state.settings.lang || getLanguage();
        const key = JSON.stringify([
            state.settings.wallTitle,
            state.settings.wallLayers,
            state.settings.wallMode,
            state.settings.cycleSec,
            state.settings.topLat,
            state.settings.bottomLat,
            state.settings.mufOpacity,
            state.settings.nightOpacity,
            state.settings.opponentWindowMin,
            state.settings.concentrationMin,
            state.settings.opponentCompactMin,
            state.settings.opponentBandsMax,
            /* 地图标记的存活时长与淡出/剪章节拍：改了这些必须立刻重画地图，
             * 否则大屏上的点会一直挂到下一次轮询才变。ttl 是对象，
             * 按固定键展开，避免序列化顺序抖动导致无谓重绘。 */
            state.settings.qsoTtl,
            state.settings.fadeSec,
            state.settings.pruneSec,
            state.settings.markerMax,
            (state.settings.ttl || {}).CW,
            (state.settings.ttl || {}).SSB,
            (state.settings.ttl || {}).DIGI,
            state.settings.myCall,
            state.settings.grid,
            lang
        ]);
        if (key !== state.settingsKey) {
            const langChanged = lang !== getLanguage();
            state.settingsKey = key;
            if (langChanged) {
                setLanguage(lang);
                applyStatic(document);
            }
            applyWallSettings();
            drawQsoOnGlobe();
            /* Re-render the text that the modules compose from the dictionary:
             * legend, opponent cards, chart captions and the station cards. */
            if (langChanged) {
                tickClock(state.settings);
                renderRig();
                renderKpi(state.station, state.qsoRows, state.qsoCount);
                paintLog();
                renderSpaceWeather(state.prop || {});
                renderOpponents();
            }
        }
        renderBands(state.prop && state.prop.forecast);
    }

    async function refreshProp() {
        try {
            const data = await getPropSnapshot();
            state.prop = data;
            /* MUF 与极区辉光这两层不是三维对象，而是烘焙进同一张球面贴图的栅格，
             * 所以每拿到一份新快照就重合成一次；图层开关在 wall-globe 内部，关掉的
             * 层不会进合成，代价只有一次 drawImage。数值读数照旧由「空间天气」与
             * 「频段条件」两张卡呈现，两层图只是给观众一个空间分布的直觉。 */
            globe.setOverlay({muf: data && data.forecast && data.forecast.mufGrid,
                aurora: data && data.aurora});
            renderSpaceWeather(data);
            renderBands(data && data.forecast);
        } catch (error) {
            /* Keep the previous propagation snapshot and overlays. */
        }
    }

    async function refreshCallsigns() {
        try {
            state.watched = await fetchCallsigns();
        } catch (error) {
            /* Keep the previous allowlist; the wall never widens it on error. */
            return;
        }
        renderOpponents();
    }

    async function refreshSpots() {
        try {
            state.spotRows = await fetchSpots({limit: 400});
        } catch (error) {
            /* Keep the previous spots. */
        }
        /* The opponent scope is filtered server-side by the live callsign list
         * and the TTL, so a removed call disappears even if this page has a
         * stale list and regional PSKR rows can never crowd the rivals out. */
        try {
            state.watchedRows = await fetchSpots({scope: 'watched', limit: 400});
        } catch (error) {
            /* Keep the previous rival rows. */
        }
        globe.drawSpots(state.watchedRows, state.settings.myCall, {
            windowMin: numSetting('opponentWindowMin', 30, 5, 180),
            watched: state.watched,
            settings: state.settings
        });
        renderMinuteTrend(state.qsoRows, state.spotRows);
        renderOpponents();
    }

    /* 席位模型：把设备席位计划表、台站实时状态和 QSO 流水三方合到一张表上，
     * 让"席位 N"这个编号在全页唯一，并且每一条 QSO 都能反查回它属于哪个席位。
     * 三方数据各自的刷新节奏不同，所以任何一路回来都要重建一次。 */
    function rebuildModel() {
        state.model = buildSeats(state.station, state.devices, state.qsoRows);
    }

    /* ---------- 呼号校验：流水表行首那条色 bar 的数据源 ----------
     * 色 bar 现在说的是「这个呼号查过没有、查得对不对」：绿=通过、红=不通过、
     * 黄=待确认。判定口径与 OP 视图 op-page.mjs 的 checkOne 逐字一致——SCP 命中或
     * QRZ 有档都算通过，只有「QRZ 明确查无此号」才算不通过，其余（SCP 未命中、
     * 上游没配 QRZ、接口超时）一律留在待确认，不把取不到数据显示成红条。
     * 走的是 5859 白名单里新加的只读路由 /api/callsign/check，与 OP 视图同一个接口。
     *
     * 这面墙一开就是几天，所以三条硬约束：
     *   - 按大写呼号缓存结论，同一个呼号通十次也只查一次；
     *   - 严格串行 + ≥1.2s 节流，和 OP 视图同一个节奏，不去撞外部档案库的限流；
     *   - 只查此刻真的显示在流水表里的那几行（renderQsoLog 先按宽度删列、再按
     *     高度整行裁，量的是裁完之后的 DOM），被裁掉的行不占用配额。
     * 结论落地只重绘流水表——地球、趋势图与占用带都不关心校验状态。 */
    const CHECK_GAP_MS = 1200;
    const CHECK_SCAN_ROWS = 60;
    const checks = new Map();      // 大写呼号 -> 'ok' | 'bad' | 'wait'
    const checkQueue = [];         // 待查呼号（先进先出，一次只放一个出去）
    const checkQueued = new Set(); // 已在队列里的呼号，防止同一轮重复排队
    let checkTimer = null;
    let lastCheckAt = 0;

    function checkVerdict(result) {
        if (!result || result.ok !== true) return 'wait';
        const scp = result.scp || {status: 'unavailable'};
        const qrz = result.qrz || {status: 'disabled'};
        if (scp.status === 'hit' || qrz.status === 'found' ||
            result.status === 'scp' || result.status === 'qrz-found') return 'ok';
        if (qrz.status === 'not-found' || result.status === 'qrz-not-found') return 'bad';
        return 'wait';
    }

    function pumpChecks() {
        if (checkTimer !== null || !checkQueue.length) return;
        checkTimer = setTimeout(async () => {
            checkTimer = null;
            lastCheckAt = Date.now();
            const call = checkQueue.shift();
            checkQueued.delete(call);
            let verdict = 'wait';
            try {
                verdict = checkVerdict(await checkCallsign(call, null));
            } catch (error) {
                /* 上游不通就维持黄色；结论照样落进缓存，避免同一条反复重试。 */
            }
            checks.set(call, verdict);
            renderQsoLog($('#qsoLog'), state.qsoRows, state.model, checks);
            queueChecks();
        }, Math.max(0, lastCheckAt + CHECK_GAP_MS - Date.now()));
    }

    function queueChecks() {
        const rows = document.querySelectorAll('#qsoLog .qso-row');
        const limit = Math.min(rows.length, CHECK_SCAN_ROWS);
        for (let i = 0; i < limit; i += 1) {
            const node = rows[i].querySelector('.call');
            const call = node ? String(node.textContent).trim().toUpperCase() : '';
            if (!call || call === '—' || checks.has(call) || checkQueued.has(call)) continue;
            checkQueued.add(call);
            checkQueue.push(call);
        }
        pumpChecks();
    }

    /* 流水表的唯一绘制入口：画完立刻补一轮排队，四路刷新（QSO、WS 催刷、语言、
     * resize）都从这里走，色 bar 才不会在某些路径上停在旧结论。 */
    function paintLog() {
        renderQsoLog($('#qsoLog'), state.qsoRows, state.model, checks);
        queueChecks();
    }

    /* 台站设备栏：OP 式波段占用带。席位铭牌卡与天线归属、天线指向一起下线了——
     * 席位身份仍由 buildSeats 发色，继续用在占用带、流水表与地球弧线上。
     * 取不到快照时保留上一次的画面，大屏不应该因为一次超时就把
     * RF 链路信息清空。 */
    function renderRig() {
        renderBandOccupancy($('#bandOcc'), state.model, state.station, state.devices,
            $('#bandOccLegend'));
    }

    async function refreshDevices() {
        try {
            state.devices = await getDevicesSnapshot();
        } catch (error) {
            /* Keep the previous device snapshot. */
        }
        rebuildModel();
        renderRig();
    }

    async function refreshQso() {
        try {
            state.qsoRows = await fetchQsos({limit: 2000});
        } catch (error) {
            /* Keep the previous QSOs. */
        }
        try {
            state.qsoCount = await fetchQsoCount();
        } catch (error) {
            /* Keep the previous count; the KPI falls back to loaded rows. */
        }
        rebuildModel();
        drawQsoOnGlobe();
        renderQsoStats(state.qsoRows);
        renderMinuteTrend(state.qsoRows, state.spotRows);
        renderPointsCurve(state.qsoRows);
        renderKpi(state.station, state.qsoRows, state.qsoCount);
        paintLog();
    }

    async function refreshStation() {
        try {
            state.station = await getStationState();
        } catch (error) {
            /* Keep the previous radios. */
        }
        rebuildModel();
        renderRig();
        renderKpi(state.station, state.qsoRows, state.qsoCount);
    }

    /* A wall tab stays open for days; when the deployed modules change this
     * page reloads itself instead of keeping an old opponent filter alive. */
    async function refreshBuild() {
        let data;
        try {
            data = await getJson('/wall-build.json');
        } catch (error) {
            return;
        }
        const build = data && data.build;
        if (!build) return;
        if (!state.build) {
            state.build = build;
            return;
        }
        if (build !== state.build) location.reload();
    }

    const pollers = [
        createPoller(refreshProp, {intervalMs: () => secSetting('propPollSec', 60, 30, 600), immediate: false}),
        /* The monitored list changes rarely; one tiny read per minute keeps the
         * rival allowlist current without waiting for a page reload. */
        createPoller(refreshCallsigns, {intervalMs: () => 60000, immediate: false}),
        createPoller(refreshSpots, {intervalMs: () => secSetting('wallSpotSec', 30, 5, 300), immediate: false}),
        createPoller(refreshQso, {intervalMs: () => secSetting('wallQsoSec', 30, 5, 300), immediate: false}),
        createPoller(refreshStation, {intervalMs: () => secSetting('wallStationSec', 15, 5, 120), immediate: false}),
        /* 天线指向与切换器配色变化快（转一次天线的过程中就该看到），
         * 因此设备快照比席位状态更勤；这个 GET 只读，不会下发任何指令。 */
        createPoller(refreshDevices, {intervalMs: () => secSetting('wallDevicesSec', 6, 3, 120), immediate: false}),
        /* Capped at 15 s so a language switch on the settings page reaches the
         * wall promptly, even when the configured sync interval is longer. */
        createPoller(refreshSettings, {intervalMs: () => Math.min(secSetting('syncSec', 60, 10, 300), 15000), immediate: false}),
        /* One tiny check per minute; a changed fingerprint reloads the tab. */
        createPoller(refreshBuild, {intervalMs: () => 60000, immediate: false})
    ];
    const [propPoller, callsignPoller, spotPoller, qsoPoller, stationPoller,
        devicesPoller, settingsPoller] = pollers;

    /* ---------- 实时通道：让刚打通的那一通立刻上墙 ----------
     * 上面这些轮询就是「QSO 不是实时的」的根因：流水表最快也要等 wallQsoSec 秒
     * 才重读一次。上游 5758 的 /ws 其实一直在推——每条 QSO 落库、每次换机换波段、
     * 每个 SPOT 到达都立刻广播一帧，大屏以前拿不到它只是因为 5859 没有转发
     * upgrade（现在由 bigscreen/server.js 的隧道接上了）。报文一到就催一次对应那
     * 一路的刷新，轮询原样保留，退居成 WS 断线时的兜底，节奏一个字不改。
     * 每路各自去抖，因为一波操作会连着进来好几条报文（比如一口气录 3 条 QSO），
     * 重绘一次就够；SPOT 量大且只喂分钟图与对手栏，单独给一个更长的窗口，免得
     * 被上游刷屏。poller.run() 本身不可重入——在途时直接复用同一次请求——所以这
     * 里不需要再加锁，也不会和轮询撞成两个并发 GET。 */
    const wsJobs = [
        {types: ['qso', 'qsoDelete'], wait: 250, run: () => qsoPoller.run()},
        {types: ['radio', 'score', 'frequencyClaims'], wait: 250, run: () => stationPoller.run()},
        {types: ['devices'], wait: 500, run: () => devicesPoller.run()},
        {types: ['settings'], wait: 500, run: () => settingsPoller.run()},
        /* types 为 null = 兜底那一路。上游把 SPOT 广播成各种形状（主视图也是走
         * switch 的 default 分支接的），认不出类型的报文一律重读 SPOT。 */
        {types: null, wait: 1500, run: () => spotPoller.run()}
    ];
    wsJobs.forEach(job => {
        job.dirty = false;
        job.timer = null;
    });
    const markWsJob = job => {
        job.dirty = true;
        if (job.timer !== null) return;
        job.timer = setTimeout(() => {
            job.timer = null;
            if (!job.dirty) return;
            job.dirty = false;
            void job.run();
        }, job.wait);
    };
    const wallWs = subscribeWS({
        url: '/ws',
        onMessage: message => {
            const type = (message && message.type) || '';
            const matched = wsJobs.filter(job => job.types && job.types.includes(type));
            (matched.length ? matched : wsJobs.filter(job => !job.types)).forEach(markWsJob);
        }
    });

    let resizeTimer = null;
    window.addEventListener('resize', () => {
        if (resizeTimer) clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
            resizeTimer = null;
            renderMinuteTrend(state.qsoRows, state.spotRows);
            renderPointsCurve(state.qsoRows);
            /* 读数卡的 sparkline 走容器查询（container-type:size），栏宽栏高一变
             * 画布就换尺寸，必须连 DOM 一起重画，否则 sparkline 停在旧像素比上。 */
            renderSpaceWeather(state.prop || {});
            /* 栏宽变了，明细表的列宽要重新量一次；席位行右侧的四个读数与波段
             * 占用格也是先按宽度换行、再按高度整行删，所以一并重绘。 */
            renderRig();
            paintLog();
        }, 200);
    });
    if (window.ResizeObserver) {
        /* 栏宽变化要重量：矩阵模式重排矩阵（列数不变，但 trimRows 要按新
         * 高度重跑），否则交回共享渲染器的 trim。 */
        new ResizeObserver(() => {
            if (oppMatrixRivals) renderOpponentMatrix($('#oppRows'), oppMatrixRivals);
            else opponents.trim();
        }).observe($('#oppRows'));
        /* 地球舞台的 canvas 尺寸由 wall-globe 自己的 ResizeObserver 负责，
         * 这里不再另设一个观察者去量容器。 */
    }

    tickClock(state.settings);
    /* 一秒一跳：tick 负责摘掉散尽的脉冲涟漪（只在真有变化时才推数据层，
     * 逐秒调用没有代价），prune 沿用 pruneSec 的节拍摘掉过期弧线，
     * 与 main.mjs 里 QSO、SPOT 视图的做法保持一致。 */
    let lastPrune = 0;
    setInterval(() => {
        const now = Date.now();
        tickClock(state.settings, new Date(now));
        globe.tick();
        if (now - lastPrune >= pruneTickMs(state.settings)) {
            lastPrune = now;
            globe.prune();
        }
    }, 1000);
    applyStatic(document);

    await settingsPoller.run();
    /* Baseline the deployed build now; a later change reloads this tab. */
    await refreshBuild();
    /* Allowlist before first paint: an empty list must never fall back to
     * "every monitored_call is a rival". */
    await callsignPoller.run();
    await Promise.all([
        propPoller.run(),
        spotPoller.run(),
        qsoPoller.run(),
        stationPoller.run(),
        devicesPoller.run()
    ]);
    /* 三路数据的返回顺序不固定，最后统一重绘一次，保证明细表里的席位配色
     * 用的是完整席位模型，而不是某一路数据先到时的那半个。 */
    rebuildModel();
    renderRig();
    paintLog();
    renderKpi(state.station, state.qsoRows);
    pollers.forEach(poller => poller.start());
}
