/* 观众墙的 3D 地球（globe.gl）。
 *
 * 实现路线来自 wavelog 的「日志地图」：globe.gl（内置 three.js + three-globe）
 * 用 arcsData 把每条 QSO 画成一段大圆虚线弧，靠 arcDashLength / arcDashGap /
 * arcDashAnimateTime 让虚线沿弧流动——这就是「活线」；用 OrbitControls 的
 * autoRotate 让地球自己转。纹理与运行时全部本地 vendor，大屏永不依赖外网。
 *
 * 与旧的 Leaflet 地图相比，这里保留观众真正要看的两件事：落点（谁通到了
 * 哪里）与连线（电波走了多远）。
 *
 * 球面上另外挂了两层传播场：MUF 与极光。它们不是新的三维物体，而是画在同一张
 * 球面贴图上的半透明栅格（见下文 bakeOverlay）——globe.gl 的 UMD 包不导出
 * THREE，所以不额外造 mesh，只借球面材质已有的 Texture。天气场仍然只在
 * 「空间天气」卡里以数字呈现：它是 6×11 的粗网格温度场，铺到球上只会糊住地图。
 *
 * 实时性：大屏没有服务端推送，全部数据由 wall-page 的轮询喂进来。为了不每
 * 30 秒整层重画（that 会让弧线闪一下），本模块按 id 复用同一个数据对象引用，
 * 只在新增/过期时增删数组元素；three-globe 的数据层是按对象引用做 diff 的，
 * 引用不变就不会重建几何体。
 *
 * 生命周期沿用 shared/map/marker-life：qsoTtl、ttl[模式]、fadeSec、pruneSec
 * 在地图上是什么口径，在球面上就是什么口径。 */

import {gridToLatLon} from '../shared/geo/maidenhead.mjs';
import {qsoKey} from '../shared/data/qsos.mjs';
import {qsoTtlMs, ttlForMode, bornAtOf, dieAtOf, isExpired} from '../shared/map/marker-life.mjs';
import {mufRgb} from '../shared/propagation/forecast-view.mjs';
import {seatColor, tr} from './wall-cards.mjs';

/* 同屏最多留多少条弧 / 多少个呼号标签。地球比平面地图更容易被文字糊住，
 * 所以比 Leaflet 版收得更紧；超出部分只保留点，不保留线与文字。 */
const QSO_ARC_LIMIT = 80;
const QSO_LABEL_LIMIT = 12;
/* 新 QSO 落地时那一圈脉冲的寿命（毫秒）。three-globe 的 ring 默认无限循环，
 * 所以必须自己按时间摘除，否则脉冲会一路堆到满屏。 */
const RING_LIFE_MS = 4200;
/* 自转速度（OrbitControls 的 autoRotateSpeed，30 秒/圈的倍数）。0.55 ≈ 65 秒
 * 转一圈：看得出在转，又不至于让弧线一直在漂。 */
const SPIN_SPEED = 0.55;
/* 弧线增删时的过渡时长，与 wavelog 的 arcsTransitionDuration 同一手法。 */
const ARC_TRANSITION_MS = 700;
/* 相机高度：球半径为 1，2.15 表示镜头在 3.15 个半径处，正好放下一整个球。 */
const HOME_ALTITUDE = 2.15;

/* ---------- 球面覆盖层（MUF / 极光）的画法常量 ----------
 * 合成贴图固定 2048×1024（等距圆柱 2:1），与底图同比例，不换分辨率就不会让
 * three 重建纹理。两层各自先画成「一格一像素」的小图，再双线性放大铺满：
 * MUF 场本身就是 6°×10° 的低分辨率模型，放大后的连续渐变正是它真实的空间
 * 尺度，比画 1080 个多边形既省又诚实。 */
const OVERLAY_W = 2048;
const OVERLAY_H = 1024;
/* OVATION 全球概率是 1° 网格、上游按 4° 子采样后给我们，正好落进 90×45。 */
const AURORA_COLS = 90;
const AURORA_ROWS = 45;
/* 两层的不透明度：底图是 NASA Blue Marble，大陆轮廓本身要一直读得出来，
 * 所以 MUF 只压到 55%、极光 80%（极光本来就是稀疏高纬信号，需要更实一点）。 */
const MUF_ALPHA = 0.55;
const AURORA_ALPHA = 0.8;
/* 极光的绿：对齐 NOAA OVATION 产品图的极区色相，和状态三档的 --good 分开，
 * 免得观众把「有极光」读成「传播好」。 */
const AURORA_RGB = [96, 255, 150];

const COLORS = {
    qso: '#35d6a4',
    myspot: '#4cc9f0',
    dxspot: '#ff6b6b',
    arcDim: 'rgba(53, 214, 164, .34)',
    label: 'rgba(226, 240, 255, .92)',
    ring: '#7cf5c8'
};

/** 把纬度夹进 [-89,89]：球面上 ±90° 会让标签与点重合到极点，画面会抖。 */
function clampLat(value) {
    return Math.max(-89, Math.min(89, value));
}

/**
 * 备用落点：数据库里 QRZ 补全的 lat/lon（度，南纬 / 西经为负）。
 * exchange 里没有格子的 QSO 一大把，旧的 Leaflet 图层读的就是这两个字段，
 * 口径不能换成球面就缩水。拿不到可信坐标时返回 null，让调用方跳过这条。
 */
function latLonOf(row) {
    const lat = Number(row && row.lat);
    const lon = Number(row && row.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    if (lat === 0 && lon === 0) return null;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
    return [lat, lon];
}

/**
 * 创建 3D 地球。
 *
 * @param {HTMLElement} container 由调用方（wall-page）传入的舞台节点；本模块
 *        只往里面放 globe.gl 自己生成的 canvas，不做任何选择器查询。
 * @returns {{
 *   setVisible: (layers: Record<string, boolean>) => void,
 *   drawQso: (rows: any[], grid: string, model: any, opts: any) => number,
 *   drawSpots: (rows: any[], myCall: string, opts: any) => void,
 *   pulse: (row: any, model: any) => void,
 *   setSpin: (on: boolean) => boolean,
 *   tick: () => void,
 *   prune: () => void,
 *   resize: () => void,
 *   setOverlay: ({muf, aurora}) => boolean,  // 把 MUF/极光栅格烘焙进球面贴图
 *   destroy: () => void,
 *   isReady: () => boolean
 * }}
 */
export function createWallGlobe(container) {
    if (!container) return inert();

    /* ---- 状态（全部在闭包内，声明先于任何使用） ---- */
    let globe = null;
    let failed = false;
    let spinning = true;
    let painted = false;
    let home = null;
    let cameraPlaced = false;
    let resizeObserver = null;

    /* 可见图层：qso / myspot / dxspot 是点位与弧线三层，prop / aurora 是贴图上的
     * 两层栅格场，全部由 wall-page 的图层轮播驱动。键名跟设置里的 wallLayers
     * 一字不差（prop 就是电离层 MUF 场，数据源字段仍叫 mufGrid），这样页面侧
     * 不需要任何映射表，设置里勾了什么就直接传进来。 */
    const visible = {qso: true, myspot: true, dxspot: true, prop: true, aurora: true};

    /* 按 id 复用数据对象，避免每轮全量重建。 */
    const arcById = new Map();
    const qsoDotById = new Map();
    const labelById = new Map();
    const spotById = new Map();
    const dieAtById = new Map();
    const pulses = [];
    let lastQsoIds = '';

    /* ---- 装配 ---- */

    /** globe.gl 的 UMD 包把构造函数挂在 window.Globe 上。 */
    function globeCtor() {
        return typeof globalThis.Globe === 'function' ? globalThis.Globe : null;
    }

    /** 纹理走 import.meta.url 解析，页面从 /bigscreen/ 或子路径加载都能命中。 */
    function textureUrl(name) {
        return new URL('../vendor/globe/' + name, import.meta.url).href;
    }

    /* 球起不来时给观众一句话，而不是留一块空白面板。文案要真的插进 DOM，
     * 异常也要留在控制台里，否则一轮实测下来画面是空的、日志却是干净的，
     * 排查只能靠猜。 */
    function degrade(error) {
        failed = true;
        container.classList.add('globe-missing');
        const note = document.createElement('div');
        note.className = 'globe-note';
        note.textContent = tr('wall.globe.unavailable', '3D 地球运行时未加载');
        container.appendChild(note);
        if (error) console.error('[wall-globe] 3D 地球初始化失败', error);
        return null;
    }

    /* globe.gl 的画布尺寸默认跟 window 走，不跟容器走：570×473 的舞台里会先
     * 画出一张 1920 宽的球再溢出屏幕。挂载完立刻按容器实际尺寸压一遍，
     * ResizeObserver 只负责后续跟随。 */
    function fitToContainer(target) {
        const width = container.clientWidth;
        const height = container.clientHeight;
        if (width && height) target.width(width).height(height);
    }

    function build() {
        const Ctor = globeCtor();
        if (!Ctor) return degrade(null);

        let instance = null;
        try {
            /* 必须写成 Ctor()(container)。globe.gl 的 UMD 暴露的是 kapsule
             * 工厂：无参调用才拿到实例，再用容器调用它才真正建 DOM。写成
             * new Ctor(container) 会把 div 当成配置对象——实例照样能链式调用、
             * 纹理照样下载，但球永远挂不上页面，而且一声不响。 */
            instance = Ctor()(container)
                .globeImageUrl(textureUrl('earth-blue-marble.jpg'))
                .backgroundColor('rgba(0,0,0,0)')
                .showGraticules(false)
                .showAtmosphere(true)
                .atmosphereAltitude(0.16)
                .arcsTransitionDuration(ARC_TRANSITION_MS)
                .pointsTransitionDuration(ARC_TRANSITION_MS)
                .labelsTransitionDuration(ARC_TRANSITION_MS)
                .arcColor('color')
                .arcStroke(0.22)
                .arcAltitudeAutoScale(0.4)
                .arcDashLength(0.28)
                .arcDashGap(0.12)
                .arcDashAnimateTime(2600)
                .pointColor('color')
                .pointAltitude(0.014)
                .pointRadius(0.22)
                .labelText('text')
                .labelColor('color')
                .labelSize(0.62)
                .labelResolution(3)
                .labelDotRadius(0)
                .ringColor(() => COLORS.ring)
                .ringMaxRadius(3.4)
                .ringPropagationSpeed(1.8)
                .ringRepeatPeriod(900);
            fitToContainer(instance);
            /* 挂载的判据就一条：容器里多了东西。少了它说明这版 globe.gl 的
             * 接法又变了，宁可降级成一句提示，也不要留一块看着像坏了的空白。 */
            if (!container.firstChild) throw new Error('globe.gl mounted no DOM into the stage');
        } catch (error) {
            return degrade(error);
        }

        /* 先给镜头定位：globe.gl 的 scene/camera 在构造时就绪，纹理是异步的，
         * 所以数据可以在 onGlobeReady 之前推，画面只等贴图。 */
        applyCamera();
        instance.onGlobeReady(() => {
            applyCamera();
            applySpin();
        });
        applySpin();

        const controls = instance.controls();
        if (controls) {
            controls.enableZoom = true;
            controls.enablePan = false;
            /* 球半径为 100（three 世界单位），别让镜头钻进地里，也别退到看不见。 */
            controls.minDistance = 130;
            controls.maxDistance = 720;
        }

        /* 容器尺寸变化时重画：globe.gl 只在 window resize 上自己兜底。 */
        if (typeof ResizeObserver === 'function') {
            resizeObserver = new ResizeObserver(() => {
                if (globe) fitToContainer(globe);
            });
            resizeObserver.observe(container);
        }

        return instance;
    }

    function ensure() {
        if (globe || failed) return globe;
        globe = build();
        return globe;
    }

    /** 相机对准本台网格；没有网格时停在 0/0 的大西洋视角。 */
    function applyCamera() {
        if (!globe) return;
        const view = home
            ? {lat: clampLat(home[0]), lng: home[1], altitude: HOME_ALTITUDE}
            : {lat: 20, lng: 0, altitude: HOME_ALTITUDE};
        globe.pointOfView(view, 0);
    }

    function applySpin() {
        if (!globe) return;
        const controls = globe.controls();
        if (!controls) return;
        controls.autoRotate = spinning;
        controls.autoRotateSpeed = spinning ? SPIN_SPEED : 0;
    }

    /* ---- 数据写入 ---- */

    /** 弧线的流动颜色：图层关了就整层不画。 */
    function arcList() {
        return visible.qso ? [...arcById.values()] : [];
    }

    /** QSO 落点 + SPOT 落点合成同一个 points 图层，按各自开关过滤。 */
    function pointList() {
        const out = [];
        if (visible.qso) out.push(...qsoDotById.values());
        if (visible.myspot || visible.dxspot) {
            spotById.forEach(spot => {
                if (spot.kind === 'myspot' ? visible.myspot : visible.dxspot) out.push(spot);
            });
        }
        return out;
    }

    function labelList() {
        return visible.qso ? [...labelById.values()] : [];
    }

    /** 一次性把三层数据推给 globe.gl（引用不变的对象不会重建几何体）。 */
    /* ---------- MUF / 极光覆盖层 ----------
     * 画法是「把场合成进球面贴图」而不是叠第二个球壳：globe.gl 的 UMD 包只导出
     * Globe，不导出 THREE，我们拿不到 SphereGeometry / CanvasTexture 的构造函数；
     * 但 globeMaterial().map 本身就是一个可复用的 Texture 实例，把它的 image 换成
     * 画好的 canvas 再 needsUpdate，等于换了一张贴图——零新增 draw call，图层跟着
     * 地球一起转，也不需要每帧重画。
     * 底图 image 一旦被换掉就拿不回来了，所以第一次成功时先把 Blue Marble 的
     * HTMLImageElement 记进 baseImage，之后每次合成都从它重画。 */
    let baseImage = null;
    let overlayCanvas = null;
    let overlayCtx = null;
    let mufCanvas = null;
    let auroraCanvas = null;
    let overlayDirty = true;

    function fieldCanvas(cols, rows, cache) {
        if (cache && cache.width === cols && cache.height === rows) return cache;
        const canvas = document.createElement('canvas');
        canvas.width = cols;
        canvas.height = rows;
        return canvas;
    }

    /** MUF 栅格（6°×10°）→ 每格一像素的小图。行按纬度定位，不假设栅格铺满两极。 */
    function buildMufField(grid) {
        const values = grid && Array.isArray(grid.values) ? grid.values : [];
        const nLat = Math.round(Number(grid && grid.nLat)) || values.length;
        const nLon = Math.round(Number(grid && grid.nLon)) || (values[0] ? values[0].length : 0);
        if (!nLat || !nLon) return null;
        const latMin = Number.isFinite(Number(grid.latMin)) ? Number(grid.latMin) : -90;
        const latStep = Number.isFinite(Number(grid.latStep)) && Number(grid.latStep)
            ? Number(grid.latStep) : 180 / Math.max(1, nLat - 1);
        const lonMin = Number.isFinite(Number(grid.lonMin)) ? Number(grid.lonMin) : -180;
        const lonStep = Number.isFinite(Number(grid.lonStep)) && Number(grid.lonStep)
            ? Number(grid.lonStep) : 360 / nLon;
        mufCanvas = fieldCanvas(nLon, nLat, mufCanvas);
        const ctx = mufCanvas.getContext('2d');
        const image = ctx.createImageData(nLon, nLat);
        for (let i = 0; i < nLat; i += 1) {
            const row = values[i] || [];
            const lat = latMin + i * latStep;
            /* 画布 y=0 是北纬，所以纬度直接换算成行号。 */
            const y = Math.round((90 - lat) / 180 * (nLat - 1));
            if (y < 0 || y > nLat - 1) continue;
            for (let j = 0; j < nLon; j += 1) {
                const lon = lonMin + j * lonStep;
                const x = (((Math.floor((lon + 180) / 360 * nLon)) % nLon) + nLon) % nLon;
                const offset = (y * nLon + x) * 4;
                const value = Number(row[j]);
                if (!Number.isFinite(value) || value <= 0) {
                    image.data[offset + 3] = 0;
                    continue;
                }
                const rgb = mufRgb(value);
                image.data[offset] = rgb[0];
                image.data[offset + 1] = rgb[1];
                image.data[offset + 2] = rgb[2];
                image.data[offset + 3] = 255;
            }
        }
        ctx.putImageData(image, 0, 0);
        return mufCanvas;
    }

    /** OVATION 概率点 [lon, lat, p] → 90×45 的场，同一格取最强的一次。 */
    function buildAuroraField(aurora) {
        const points = aurora && Array.isArray(aurora.grid) ? aurora.grid : null;
        if (!points || !points.length) return null;
        auroraCanvas = fieldCanvas(AURORA_COLS, AURORA_ROWS, auroraCanvas);
        const ctx = auroraCanvas.getContext('2d');
        const image = ctx.createImageData(AURORA_COLS, AURORA_ROWS);
        points.forEach(point => {
            const lon = Number(point[0]);
            const lat = Number(point[1]);
            const probability = Number(point[2]);
            if (![lon, lat, probability].every(Number.isFinite)) return;
            const x = (((Math.floor((lon + 360) % 360 / 360 * AURORA_COLS)) % AURORA_COLS)
                + AURORA_COLS) % AURORA_COLS;
            const y = Math.min(AURORA_ROWS - 1,
                Math.max(0, Math.floor((90 - lat) / 180 * AURORA_ROWS)));
            const offset = (y * AURORA_COLS + x) * 4;
            const alpha = Math.min(255, Math.round(probability / 100 * 255));
            if (image.data[offset + 3] >= alpha) return;
            image.data[offset] = AURORA_RGB[0];
            image.data[offset + 1] = AURORA_RGB[1];
            image.data[offset + 2] = AURORA_RGB[2];
            image.data[offset + 3] = alpha;
        });
        ctx.putImageData(image, 0, 0);
        return auroraCanvas;
    }

    /** 底图 + 打开的图层 → 一张 2:1 合成贴图，换进球面材质的 map。 */
    function bakeOverlay() {
        if (!globe || typeof globe.globeMaterial !== 'function') return false;
        const material = globe.globeMaterial();
        const map = material && material.map;
        if (!map) return false;
        if (!baseImage) {
            if (!map.image || !map.image.width) return false;
            baseImage = map.image;
        }
        if (!overlayCanvas) {
            overlayCanvas = document.createElement('canvas');
            overlayCanvas.width = OVERLAY_W;
            overlayCanvas.height = OVERLAY_H;
            overlayCtx = overlayCanvas.getContext('2d');
        }
        overlayCtx.globalAlpha = 1;
        overlayCtx.clearRect(0, 0, OVERLAY_W, OVERLAY_H);
        overlayCtx.drawImage(baseImage, 0, 0, OVERLAY_W, OVERLAY_H);
        /* 栅格放大靠双线性：小图每格只有 1 像素，铺到 2048 宽自然就是连续渐变。 */
        overlayCtx.imageSmoothingEnabled = true;
        if (visible.prop && mufCanvas) {
            overlayCtx.globalAlpha = MUF_ALPHA;
            overlayCtx.drawImage(mufCanvas, 0, 0, OVERLAY_W, OVERLAY_H);
        }
        if (visible.aurora && auroraCanvas) {
            overlayCtx.globalAlpha = AURORA_ALPHA;
            overlayCtx.drawImage(auroraCanvas, 0, 0, OVERLAY_W, OVERLAY_H);
        }
        overlayCtx.globalAlpha = 1;
        map.image = overlayCanvas;
        map.needsUpdate = true;
        overlayDirty = false;
        return true;
    }

    /** 每次拿到新的 /api/prop 快照时调用；缺数据就摘掉对应图层。 */
    function setOverlay(layers) {
        const fields = layers || {};
        if (fields.muf && Array.isArray(fields.muf.values)) buildMufField(fields.muf);
        else mufCanvas = null;
        if ('aurora' in fields) {
            if (fields.aurora && Array.isArray(fields.aurora.grid)) buildAuroraField(fields.aurora);
            else auroraCanvas = null;
        }
        overlayDirty = true;
        return bakeOverlay();
    }

    function paint() {
        const instance = globe || ensure();
        if (!instance) return;
        painted = true;
        instance.arcsData(arcList());
        instance.pointsData(pointList());
        instance.labelsData(labelList());
        instance.ringsData(pulses);
    }

    /** 取（或建）一条 QSO 的弧线对象，id 复用则引用复用。 */
    function upsertArc(id, from, to, color) {
        let arc = arcById.get(id);
        if (!arc) {
            arc = {
                startLat: clampLat(from[0]), startLng: from[1],
                endLat: clampLat(to[0]), endLng: to[1],
                color: [color, COLORS.arcDim]
            };
            arcById.set(id, arc);
        }
        return arc;
    }

    /**
     * 画 QSO：本站网格 → 对方网格的一段大圆弧。
     *
     * 返回本轮实际存活并被画出的条数，wall-page 用它判断有没有新 QSO 需要补
     * 一圈脉冲。id 来自 shared/data/qsos 的 qsoKey，
     * 因此两轮轮询之间同一条记录不会重复画线。
     */
    function drawQso(rows, grid, model, opts) {
        const options = opts || {};
        const now = Number(options.now) || Date.now();
        const settings = options.settings || null;
        const seatOfRow = model && typeof model.seatOfRow === 'function' ? model.seatOfRow : null;
        const resolvedGrid = grid || (model && model.grid) || '';
        const station = gridToLatLon(resolvedGrid);
        if (station) home = station;
        /* 第一次拿到本站网格时才把镜头对准家里；之后保持观众自己拖的视角。 */
        if (station && !cameraPlaced) {
            cameraPlaced = true;
            applyCamera();
        }

        const life = [];
        (Array.isArray(rows) ? rows : []).forEach(row => {
            if (!row) return;
            /* 落点先认网格，再退回数据库里已经算好的经纬度（QRZ 补全的坐标）。
             * 只认网格会让大量 exchange 里没有格子的 QSO 直接消失——旧的 Leaflet
             * 图层读的就是 lat/lon，口径不能在这里缩水。 */
            const gridText = String(row.grid || row.loc || '').trim();
            const dest = gridToLatLon(gridText) || latLonOf(row);
            if (!dest) return;
            /* 同一条记录在两轮轮询之间必须算出同一个 id，否则弧线与落点会
             * 整层重建、闪一下。口径直接用 QSO 仓储的 qsoKey（n1mmId 优先）。 */
            const id = String(qsoKey(row) ||
                [row.timestamp, row.callsign, row.band, row.mode].join(':'));
            const ttl = qsoTtlMs(settings);
            const bornAt = bornAtOf(row.timestamp, now);
            const dieAt = dieAtOf(bornAt, ttl);
            if (isExpired(dieAt, now)) return;
            life.push({id, row, dest, bornAt, dieAt});
        });

        /* 最新的优先：超出上限的旧 QSO 直接不进地球，而不是画了再删。 */
        life.sort((a, b) => b.bornAt - a.bornAt);
        const kept = new Set();
        life.slice(0, QSO_ARC_LIMIT).forEach(entry => {
            kept.add(entry.id);
            const seat = seatOfRow ? seatOfRow(entry.row) : null;
            const color = seat && seat.no ? seatColor(seat.no) : COLORS.qso;
            const from = station || home;
            if (from) upsertArc(entry.id, from, entry.dest, color);
            else if (!arcById.has(entry.id)) arcById.set(entry.id, {
                startLat: clampLat(entry.dest[0]), startLng: entry.dest[1],
                endLat: clampLat(entry.dest[0]), endLng: entry.dest[1] + 0.001,
                color: [color, color]
            });

            /* 落点：每个 QSO 都留，弧线画不下的也还能看到点。 */
            let dot = qsoDotById.get(entry.id);
            if (!dot) {
                dot = {
                    id: entry.id, lat: clampLat(entry.dest[0]), lng: entry.dest[1],
                    size: 1, color, altitude: 0.014, radius: 0.22
                };
                qsoDotById.set(entry.id, dot);
            }
            dieAtById.set(entry.id, entry.dieAt);

            /* 呼号标签只给最新的几条，否则球面上会糊成一片文字。 */
            if (labelById.size < QSO_LABEL_LIMIT || labelById.has(entry.id)) {
                if (!labelById.has(entry.id) && labelById.size < QSO_LABEL_LIMIT) {
                    labelById.set(entry.id, {
                        id: entry.id,
                        lat: clampLat(entry.dest[0]), lng: entry.dest[1],
                        text: String(entry.row.call || '').slice(0, 12),
                        color: COLORS.label
                    });
                }
            }
        });

        /* 本轮没留下的（过期、掉出上限）从地球上摘掉。 */
        pruneMap(arcById, kept);
        pruneMap(qsoDotById, id => kept.has(id) || aliveQsoDot(id, now));
        pruneMap(labelById, kept);

        const signature = [...kept].sort().join('|');
        if (signature !== lastQsoIds) {
            lastQsoIds = signature;
            paint();
        }
        return kept.size;
    }

    /* QSO 落点在没进本轮 rows 时仍可能存活（比如刚被别的调用补画过），
     * 这里只按 dieAt 判断，避免 TTL 为 0（永不过期）时被误删。 */
    function aliveQsoDot(id, now) {
        const dieAt = dieAtById.get(id);
        return dieAt === undefined ? false : !isExpired(dieAt, now);
    }

    /** 画 SPOT：本台发出的DX announcement 与听到的对手 SPOT 分两档颜色。 */
    function drawSpots(rows, myCall, opts) {
        const options = opts || {};
        const now = Number(options.now) || Date.now();
        const settings = options.settings || null;
        const self = String(myCall || '').trim().toUpperCase();
        const alive = new Set();

        (Array.isArray(rows) ? rows : []).forEach(row => {
            if (!row) return;
            const spotter = String(row.spotters_callsign || row.call || '').trim().toUpperCase();
            const dx = String(row.callsign || '').trim().toUpperCase();
            const gridText = String(row.grid || '').trim();
            const at = gridToLatLon(gridText) || latLonOf(row);
            if (!at) return;
            const kind = (self && dx === self) || spotter === self ? 'myspot' : 'dxspot';
            const id = 'spot:' + String(row.id !== undefined ? row.id
                : [row.timestamp, dx, spotter].join(':'));
            const bornAt = bornAtOf(row.timestamp, now);
            const ttl = ttlForMode(settings, row.mode);
            if (isExpired(dieAtOf(bornAt, ttl), now)) return;
            alive.add(id);
            let spot = spotById.get(id);
            if (!spot) {
                spot = {
                    id, kind, lat: clampLat(at[0]), lng: at[1],
                    size: 1, altitude: 0.012, radius: 0.2
                };
                spot.color = COLORS[kind];
                spotById.set(id, spot);
            }
            spot.lastSeen = now;
        });

        pruneMap(spotById, id => alive.has(id));
        paint();
    }

    /**
     * 新 QSO 落地的脉冲。ring 图层默认无限循环，所以每条都带 expireAt，
     * 由 tick()/prune() 摘掉。
     */
    function pulse(row, model) {
        const at = row && (gridToLatLon(String(row.grid || row.loc || '')) || latLonOf(row));
        if (!at) return;
        const seatOfRow = model && typeof model.seatOfRow === 'function' ? model.seatOfRow : null;
        const seat = seatOfRow ? seatOfRow(row) : null;
        pulses.push({
            lat: clampLat(at[0]), lng: at[1],
            startTick: Date.now(), expireAt: Date.now() + RING_LIFE_MS,
            color: () => (seat && seat.no ? seatColor(seat.no) : COLORS.ring)
        });
        if (pulses.length > 12) pulses.splice(0, pulses.length - 12);
        paint();
    }

    /* ---- 生命周期 ---- */

    /** 只摘掉 map 里本轮不再存在的键（保持其余对象引用不变）。 */
    function pruneMap(map, keep) {
        const test = typeof keep === 'function' ? keep : id => keep.has(id);
        [...map.keys()].forEach(id => {
            if (!test(id)) {
                map.delete(id);
                dieAtById.delete(id);
            }
        });
    }

    /** 心跳：摘脉冲。弧线本身不动，自转与流动由 globe.gl 自己驱动。 */
    function tick() {
        if (!globe) return;
        /* 底图是异步解码的：初次烘焙很可能因为贴图还没就绪而失败，靠这个每秒
         * 一次的时钟节拍重试，一旦成功 overlayDirty 就落下来，不再空转。 */
        if (overlayDirty) bakeOverlay();
        const now = Date.now();
        let dropped = false;
        for (let i = pulses.length - 1; i >= 0; i--) {
            if (now >= pulses[i].expireAt) {
                pulses.splice(i, 1);
                dropped = true;
            }
        }
        /* 最后一圈也要推一次空数组，否则那道涟漪会永远留在球面上。 */
        if (dropped) globe.ringsData(pulses);
    }

    /** 剪枝：把已过期但还挂在球上的 QSO 痕迹清掉。 */
    function prune() {
        const now = Date.now();
        const dropped = [];
        dieAtById.forEach((dieAt, id) => {
            if (isExpired(dieAt, now)) dropped.push(id);
        });
        if (!dropped.length) return;
        dropped.forEach(id => {
            arcById.delete(id);
            qsoDotById.delete(id);
            labelById.delete(id);
            dieAtById.delete(id);
        });
        paint();
    }

    /** 图层开关：只重推受影响的层。 */
    function setVisible(layers) {
        if (!layers) return;
        Object.keys(visible).forEach(key => {
            if (layers[key] !== undefined) visible[key] = !!layers[key];
        });
        if (painted) paint();
        /* 贴图层的开关只改合成结果、不动数据层，重烘焙一次就够。球还没建好或贴图
         * 还没下载完时烘焙会失败——只在确有栅格待画时把脏位留着，让 tick 下一帧
         * 重试；两手空空时不能标脏，否则每帧重铺一张 2048×1024 的图。 */
        if (!bakeOverlay() && (mufCanvas || auroraCanvas)) overlayDirty = true;
    }

    /** 自转开关；返回切换后的状态供 UI 显示。 */
    function setSpin(on) {
        spinning = on === undefined ? !spinning : !!on;
        applySpin();
        container.classList.toggle('globe-stilled', !spinning);
        return spinning;
    }

    function resize() {
        if (globe) fitToContainer(globe);
    }

    function destroy() {
        if (resizeObserver) {
            resizeObserver.disconnect();
            resizeObserver = null;
        }
        if (globe && typeof globe._destructor === 'function') globe._destructor();
        globe = null;
    }

    function isReady() {
        return !!globe && !failed;
    }

    /* 让球尽快起来：wall-page 在 DOM 就绪后立刻调用一次。 */
    ensure();
    return {setVisible, drawQso, drawSpots, pulse, setSpin, tick, prune, resize, destroy,
        isReady, setOverlay};
}

/** 拿不到容器时的空实现：大屏的其余面板照常刷新。 */
function inert() {
    const noop = () => {};
    return {
        setVisible: noop, drawQso: () => 0, drawSpots: noop, pulse: noop,
        setSpin: () => false, tick: noop, prune: noop, resize: noop,
        /* 底图都没加载成功时覆盖层也无从烘焙，接口照旧可调用、静默失败。 */
        setOverlay: () => false,
        destroy: noop, isReady: () => false
    };
}

export {COLORS as GLOBE_COLORS, RING_LIFE_MS, SPIN_SPEED};
