/**
 * Fixed one-world map for the OP view. Everything visual comes from the shared
 * map surface: the base layer is an online tile source the operator can switch
 * (OSM / Amap), with the built-in offline land + 50m borders kept as a fallback
 * source for stations without internet. Leaflet's zoom/pan gestures stay off so
 * a click is always a bearing pick, and the view is refit to the container so
 * exactly one world fills the box.
 */
import {createMapSurface} from '../../shared/map/surface.mjs';
import {TILE_PROVIDERS} from '../../shared/map/base-map.mjs';
import {cssVar} from '../ui.mjs';
import {
    bearing, distanceKm, toRadians, toDegrees, normalizeLongitude, relativeLongitude
} from '../../shared/geo/coordinates.mjs';
import {greatCirclePoints, trackPaths} from '../../shared/geo/great-circle.mjs';
import {addTrackPaths} from '../../shared/map/layers.mjs';
import {createMarkerFade} from '../../shared/map/marker-fade.mjs';
import {qsoDotIcon} from '../../shared/map/markers.mjs';

/* OP 地图可切换的底图源：在线瓦片直接取共享的 TILE_PROVIDERS（与设置里的
 * 「底图」同一份定义），再加上内置陆地/国界的离线底图，断网的台位切回它，
 * 覆盖扇区、光束、点击方位这些绘制逻辑完全不受影响。 */
export const OP_MAP_SOURCES = ['offline', ...Object.keys(TILE_PROVIDERS)];

/* 席位泳道调色板：与 op.css 的 --op-r1..--op-r6 一一对应，
 * 序号由 OP 页按席位编号（seatLane）送进来，地图自己不再猜电台号。 */
const RADIO_COLORS = ['#00e5ff', '#ffb020', '#7cf05a', '#c78bff', '#ff6f91', '#5ad1ff'];
const LANE_COUNT = RADIO_COLORS.length;
/* Leaflet needs literal colours, so every draw resolves the active theme tokens
 * and falls back to the dark-console defaults when no theme is mounted. */
function radioColors() {
    return RADIO_COLORS.map((fallback, index) => cssVar('--op-r' + (index + 1), fallback));
}
function laneIndex(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 1;
    return ((Math.floor(n) - 1) % LANE_COUNT) + 1;
}
/* 坐标可能是数字、数字字符串，也可能是接口里的 null。
 * isFinite(null) 是 true（null 被当成 0），所以旧的写法会把「没坐标」的 QSO
 * 当成 (0, 0) 交给 Leaflet：marker 的 _latlng 变成 null，addTo 时直接抛
 * "Cannot read properties of null (reading 'lat')"，整个绘制循环当场中断，
 * 后面的 QSO 弧线一条都画不出来。取不到坐标就跳过，(0,0) 也当没坐标处理。 */
function pointOf(lat, lon) {
    const north = Number(lat);
    const east = Number(lon);
    if (!Number.isFinite(north) || !Number.isFinite(east)) return null;
    if (Math.abs(north) < 1e-9 && Math.abs(east) < 1e-9) return null;
    return [north, east];
}
/* Antenna coverage wedge: the two edges are great-circle lines leaving the home
 * station at the rotator heading ± HALF_DEG, capped at RADIUS_DEG of arc.
 * 半径固定 55°，与鼠标点击远近、容器大小无关；靠近极点时按余量收敛，
 * 避免扇区越过极点被投影成横贯全图的幕布。
 * 经度相对本台保持连续，按三份世界副本绘制，跨 180° 经线也不会断。 */
const COVERAGE_HALF_DEG = 30;
const COVERAGE_RADIUS_DEG = 55;
const COVERAGE_POLE_MARGIN = 1;

/** 实际覆盖半径：60N 时应为 29°，90N 附近收敛到 0（不画）。 */
function coverageRadius(lat) {
    return Math.min(COVERAGE_RADIUS_DEG, 90 - Math.abs(lat) - COVERAGE_POLE_MARGIN);
}
/* 有点击目标时，扇区改为沿本台→目标大圆航线的渐宽光束：顶点半宽小、目标端半宽受控，
 * 经度跟随航线连续不折回，因此既能伸到目标又不会像大半径球面扇形那样自相交糊满半球。 */
const COVERAGE_BEAM_START_DEG = 3;
const COVERAGE_BEAM_END_DEG = 11;
const COVERAGE_COLOR = '#ffb020';
const COVERAGE_EDGE = 84;
const clampLat = value => Math.max(-COVERAGE_EDGE, Math.min(COVERAGE_EDGE, value));

/* Width-driven world fit for the map box. The centre container now owns a
 * single 1fr track, so its right edge lines up with the amplifier bay and the
 * map fills the container. Filling that width fixes the zoom, so the visible
 * latitude band shortens as the box grows wider than it is tall: 81..-66 is the
 * window whose centre the view holds, south of the plain land midpoint. A tall
 * box is clamped back to the frame and still shows Greenland in full; a
 * squeezed box loses the empty ice cap north of 81 N rather than the Antarctic
 * peninsula. */
const OP_VIEW_RANGE = [81, -66];

/** Destination point on the sphere: [lat, lon] degrees from a start + bearing + arc. */
function destination(lat, lon, headingDeg, arcDeg) {
    const delta = toRadians(arcDeg);
    const theta = toRadians(headingDeg);
    const phi1 = toRadians(lat);
    const lambda1 = toRadians(lon);
    const sinPhi2 = Math.sin(phi1) * Math.cos(delta) +
        Math.cos(phi1) * Math.sin(delta) * Math.cos(theta);
    const phi2 = Math.asin(Math.max(-1, Math.min(1, sinPhi2)));
    const lambda2 = lambda1 + Math.atan2(
        Math.sin(theta) * Math.sin(delta) * Math.cos(phi1),
        Math.cos(delta) - Math.sin(phi1) * sinPhi2
    );
    return [toDegrees(phi2), normalizeLongitude(toDegrees(lambda2))];
}

function coverageOutline(home, heading) {
    const radius = coverageRadius(home.lat);
    if (!(radius > 0)) return [];
    const left = heading - COVERAGE_HALF_DEG;
    const right = heading + COVERAGE_HALF_DEG;
    const radialSteps = 18;
    const arcSteps = 36;
    const continuous = ([lat, lon]) =>
        [clampLat(lat), home.lon + relativeLongitude(lon, home.lon)];
    const outline = [[home.lat, home.lon]];
    for (let i = 1; i <= radialSteps; i += 1) {
        outline.push(continuous(destination(home.lat, home.lon, left, radius * i / radialSteps)));
    }
    for (let i = 1; i <= arcSteps; i += 1) {
        const headingStep = left + (right - left) * i / arcSteps;
        outline.push(continuous(destination(home.lat, home.lon, headingStep, radius)));
    }
    for (let i = radialSteps; i >= 0; i -= 1) {
        outline.push(continuous(destination(home.lat, home.lon, right, radius * i / radialSteps)));
    }
    return outline;
}

function beamOutline(home, target) {
    const center = greatCirclePoints(home.lat, home.lon, target.lat, target.lon, 60);
    if (center.length < 2) return [];
    const last = center.length - 1;
    const left = [];
    const right = [];
    for (let i = 0; i <= last; i += 1) {
        const prev = center[Math.max(0, i - 1)];
        const next = center[Math.min(last, i + 1)];
        const az = bearing({lat: prev[0], lon: prev[1]}, {lat: next[0], lon: next[1]});
        const half = COVERAGE_BEAM_START_DEG
            + (COVERAGE_BEAM_END_DEG - COVERAGE_BEAM_START_DEG) * i / last;
        const [latL, lonLw] = destination(center[i][0], center[i][1], az - 90, half);
        const [latR, lonRw] = destination(center[i][0], center[i][1], az + 90, half);
        /* 保持相对中心点的连续经度，跨日期线也不折回，避免多边形跳变。 */
        left.push([clampLat(latL), center[i][1] + relativeLongitude(lonLw, center[i][1])]);
        right.push([clampLat(latR), center[i][1] + relativeLongitude(lonRw, center[i][1])]);
    }
    return left.concat(right.reverse());
}

export function createOpMap(container, {onBearing, onPreview, canRotate, provider} = {}) {
    const L = globalThis.L;
    let activeProvider = OP_MAP_SOURCES.includes(provider) ? provider : OP_MAP_SOURCES[0];
    /* pointerup 提交后，Leaflet 仍会补发一次 click：用时间戳吞掉那一次。 */
    let suppressClickUntil = 0;
    const surface = createMapSurface(container, {
        provider: activeProvider,
        view: {kind: 'world', lockZoom: true, range: OP_VIEW_RANGE},
        land: {show: true},
        borders: {show: true},
        interaction: {zoom: false, pan: false, click: true},
        resize: {observe: true, debounce: 120},
        layers: ['coverage', 'qso', 'spot', 'home', 'rotator'],
        on: {
            click(latlng) {
                if (!home || !onBearing) return;
                const lat = latlng.lat;
                const lon = latlng.lng;
                const deg = (bearing(home, {lat, lon}) + 360) % 360;
                const km = distanceKm(home, {lat, lon});
                // A click is only a bearing pick when a rotator is configured;
                // without one the handler is still told so it can explain why.
                if (canRotate && !canRotate()) {
                    onBearing(deg, {lat, lon, km, blocked: true});
                    return;
                }
                /* 指针拖动在 pointerup 里已经提交过一次，Leaflet 紧随其后的
                 * click 不再重复下发命令。 */
                if (Date.now() < suppressClickUntil) return;
                picked = deg;
                target = {lat, lon, deg};
                drawCoverage();
                drawRotatorLine();
                onBearing(deg, {lat, lon, km});
            }
        }
    });
    const map = surface.map;
    const qsoLayer = surface.layer('qso');
    const spotLayer = surface.layer('spot');
    const homeLayer = surface.layer('home');
    const rotatorLayer = surface.layer('rotator');
    const coverageLayer = surface.layer('coverage');

    let home = null;
    let target = null;
    let coverageHeading = null;
    /* 手工选中的目标方位：点击/拖动地图后一直保持，覆盖扇区不再回到旋转器实时方位；
     * 只有 clearTarget()（到位、超时、换席位/旋转器）或再次选取时才会改变。 */
    let picked = null;

    /* 指针拖动：按下就实时预览，松开把最后方位提交给页面；覆盖扇区留在松开处，
     * 不再跟着指针消失。picked 负责「松开后保持」，页面 clearTarget() 收尾。 */
    const pointerHost = map.getContainer();
    let pressing = false;
    let pressId = null;

    function pickAt(event) {
        if (!home) return null;
        const rect = pointerHost.getBoundingClientRect();
        const latlng = map.containerPointToLatLng(
            L.point(event.clientX - rect.left, event.clientY - rect.top)
        );
        if (!latlng) return null;
        const deg = (bearing(home, {lat: latlng.lat, lon: latlng.lng}) + 360) % 360;
        const km = distanceKm(home, {lat: latlng.lat, lon: latlng.lng});
        picked = deg;
        target = {lat: latlng.lat, lon: latlng.lng, deg};
        drawCoverage();
        drawRotatorLine();
        if (onPreview) onPreview(deg, {lat: latlng.lat, lon: latlng.lng, km});
        return {deg, lat: latlng.lat, lon: latlng.lng, km};
    }

    pointerHost.addEventListener('pointerdown', event => {
        if (event.button !== 0 || !home) return;
        if (canRotate && !canRotate()) return;
        pressing = true;
        pressId = event.pointerId;
        try { pointerHost.setPointerCapture(pressId); } catch (e) { /* 老浏览器没有捕获 */ }
        pickAt(event);
    });
    pointerHost.addEventListener('pointermove', event => {
        if (!pressing || event.pointerId !== pressId) return;
        pickAt(event);
    });
    pointerHost.addEventListener('pointerup', event => {
        if (!pressing || event.pointerId !== pressId) return;
        pressing = false;
        suppressClickUntil = Date.now() + 500;
        const info = pickAt(event);
        if (info && onBearing) onBearing(info.deg, {lat: info.lat, lon: info.lon, km: info.km});
    });
    pointerHost.addEventListener('pointercancel', () => {
        pressing = false;
    });

    /* 世界副本：主副本始终画在 home 的连续经度上；只有轮廓真的越过 ±180°
     * 才补画另一侧那一份（本台 130E、方位 40° 时右缘被裁，左缘 -230…-169°
     * 那一小片也要有）。每次重绘先 clear，补画不会留下旧方向的影子。 */
    function worldShifts(outline, surfaceMap) {
        const lons = outline.map(point => point[1]);
        const lo = Math.min.apply(null, lons);
        const hi = Math.max.apply(null, lons);
        const shifts = [0];
        if (hi > 180) shifts.push(-360);
        else if (lo < -180) shifts.push(360);
        /* 只留真正画得出来的副本：贴着边缘、投影后宽度不足十几个像素的
         * 退化小三角不画，DOM 里也不会留下一条看不见的空 path。 */
        const drawable = shift => {
            if (!surfaceMap || typeof surfaceMap.latLngToContainerPoint !== 'function' ||
                typeof surfaceMap.getSize !== 'function') return true;
            const size = surfaceMap.getSize();
            const xs = outline.map(([lat, lon]) =>
                surfaceMap.latLngToContainerPoint([lat, lon + shift]).x);
            const left = Math.max(Math.min.apply(null, xs), 0);
            const right = Math.min(Math.max.apply(null, xs), size.x);
            return right - left >= 2;
        };
        const kept = shifts.filter(drawable);
        return kept.length ? kept : [shifts[0]];
    }

    function drawCoverage() {
        coverageLayer.clear();
        if (!home) return;
        /* 扇区只跟随旋转器/天线的实际方位（setCoverage 每轮轮询喂进来），
         * 点击目标不改变扇区朝向：它只由 rotatorLayer 上的目标光束与方位文字表达。
         * 旋转器真的转到目标后，实际方位自然等于目标，扇区随之对齐。 */
        const heading = coverageHeading;
        if (heading === null || !isFinite(heading)) return;
        const outline = coverageOutline(home, (heading + 360) % 360);
        if (!outline.length) return;
        const coverage = cssVar('--op-r2', COVERAGE_COLOR);
        worldShifts(outline, map).forEach(shift => {
            L.polygon(
                outline.map(([lat, lon]) => [lat, lon + shift]),
                {
                    className: 'op-coverage',
                    color: coverage,
                    weight: 1,
                    opacity: 0.55,
                    fillColor: coverage,
                    fillOpacity: 0.12,
                    interactive: false
                }
            ).addTo(coverageLayer.group);
        });
    }

    function setCoverage(heading) {
        const value = Number(heading);
        coverageHeading = isFinite(value) ? value : null;
        drawCoverage();
    }

    function drawRotatorLine() {
        rotatorLayer.clear();
        if (!home || !target) return;
        const heading = cssVar('--op-r2', COVERAGE_COLOR);
        /* 点击目标只额外叠加一条指向目标方位的半透明光束；±30° 扇区在
         * coverageLayer 上独立实时刷新，两者互不影响。 */
        const beam = beamOutline(home, target);
        if (beam.length) {
            worldShifts(beam, map).forEach(shift => {
                L.polygon(
                    beam.map(([lat, lon]) => [lat, lon + shift]),
                    {
                        className: 'op-coverage',
                        color: heading,
                        weight: 1,
                        opacity: 0.55,
                        fillColor: heading,
                        fillOpacity: 0.12,
                        interactive: false
                    }
                ).addTo(rotatorLayer.group);
            });
        }
        /* 点击目标与本台之间画大圆线，和 QSO/SPOT 弧线同一套算法：墨卡托直线在
         * 远方位时会明显偏离真实传播方向，跨 180° 经线还会横穿整幅图。trackPaths
         * 负责采样并按世界副本切段，addTrackPaths 把每一段单独落到 pane 上，
         * 于是换日线处自然打断、从另一侧续画。 */
        addTrackPaths(map, trackPaths(home.lat, home.lon, target.lat, target.lon, 64), {
            L,
            group: rotatorLayer.group,
            color: heading,
            weight: 1.6,
            opacity: 0.95,
            dashArray: '5 4'
        });
        L.circleMarker([target.lat, target.lon], {
            radius: 4, color: heading, fillColor: heading, fillOpacity: 1, weight: 1
        }).addTo(rotatorLayer.group);
    }

    /* 撤掉人工目标：目标光束、目标线与保持中的覆盖扇区一起收尾，
     * 扇区回到旋转器实时方位。 */
    function clearTarget() {
        target = null;
        picked = null;
        drawRotatorLine();
        drawCoverage();
    }

    function setHome(next) {
        /* 只接受 {lat, lon}；数组、null 字段、(0,0) 都算「本台没有位置」。 */
        const at = next && !Array.isArray(next) ? pointOf(next.lat, next.lon) : null;
        home = at ? {lat: at[0], lon: at[1]} : null;
        homeLayer.clear();
        if (!home) { drawCoverage(); return; }
        const open = cssVar('--map-open', '#00e08a');
        L.circleMarker([home.lat, home.lon], {
            radius: 5, color: open, fillColor: open, fillOpacity: 0.95, weight: 2
        }).addTo(homeLayer.group);
        L.circleMarker([home.lat, home.lon], {
            radius: 11, color: open, fillColor: 'transparent', weight: 1, opacity: 0.5
        }).addTo(homeLayer.group);
        drawRotatorLine();
        drawCoverage();
    }

    /* 每次 setData 记下「这组图层属于哪条记录、什么时候出生、什么时候到期」，
     * 于是淡出与剪枝能按 main.mjs 的 fadeSec / pruneSec 节奏增量刷新，不必为了
     * 改透明度重建整张地图。TTL 由 OP 页用 shared/map/marker-life 算好后随行
     * 带来（_bornAt / _dieAt，Infinity = 不限），这张地图只负责照着画；
     * 淡出登记器与大屏共用 shared/map/marker-fade。 */
    const fade = createMarkerFade();

    function setData({qsos = [], spots = [], radioFilter = 'all'} = {}) {
        qsoLayer.clear();
        spotLayer.clear();
        fade.reset();
        if (!home) return;

        const lanes = radioColors();
        const spotColor = cssVar('--map-spot', '#8fe3ff');
        const spotFill = cssVar('--map-bg', '#0a1929');
        const now = Date.now();

        for (const qso of qsos) {
            const at = pointOf(qso.lat, qso.lon);
            if (!at) continue;
            if (radioFilter !== 'all' && String(qso.radioNr) !== String(radioFilter)) continue;
            const lane = laneIndex(qso.seatLane !== undefined ? qso.seatLane : qso.radioNr);
            const color = lanes[lane - 1];
            /* 本席位实线更粗，其他席位虚线次一级；两条都必须肉眼可见。
             * 世界全景只有约 500px 宽，一度线等于 1.4px：本台周边几百公里的
             * QSO 连线全长不到 15px，旧的 1px + 0.34 透明度 + "3 4" 虚线在这种
             * 尺度下等于没画——用户看到的"QSO 没有线、只有点"就是这么来的。
             * 现在把最淡的一档提到 1.4px / 0.62 透明度 / "5 5" 虚线，短线至少
             * 留下两段可见的虚线，长线则明显成弧。 */
            const own = qso.ownSeat !== false;
            const dieAt = Number(qso._dieAt);
            const bornAt = Number(qso._bornAt);
            /* OP 页已经按 qsoTtl 剪过一轮，这里再挡一次：全量重绘与增量 tick 的
             * 时刻不同，过期的行不应该有任何机会重新出现在图上。 */
            if (Number.isFinite(dieAt) && now >= dieAt) continue;
            const tracks = addTrackPaths(map, trackPaths(home.lat, home.lon, at[0], at[1], 64), {
                L,
                group: qsoLayer.group,
                color,
                weight: own ? 2 : 1.4,
                opacity: own ? 0.9 : 0.62,
                dashArray: own ? null : '5 5'
            });
            const marker = L.marker(at, {
                interactive: false,
                icon: qsoDotIcon(L, lane, {
                    /* 近似位置（降级链推出来的坐标）在类名上留痕，由 op.css 画成
                     * 空心虚线环；席位泳道配色与点位、尺寸逻辑不变。 */
                    className: 'op-map-dot ' + (own ? 'own' : 'other') +
                        (qso.coordAccuracy === 'approximate' ? ' approx' : ''),
                    size: own ? 12 : 7
                })
            }).addTo(qsoLayer.group);
            const entry = fade.add({group: qsoLayer.group, bornAt, dieAt});
            entry.addTrack(tracks, own ? 0.9 : 0.62);
            entry.addIcon(marker);
        }

        for (const spot of spots) {
            const at = pointOf(spot.lat, spot.lon);
            if (!at) continue;
            const dieAt = Number(spot._dieAt);
            const bornAt = Number(spot._bornAt);
            if (Number.isFinite(dieAt) && now >= dieAt) continue;
            const tracks = addTrackPaths(map, trackPaths(home.lat, home.lon, at[0], at[1], 64), {
                L,
                group: spotLayer.group,
                color: spotColor,
                weight: 0.8,
                opacity: 0.28,
                dashArray: '1 5'
            });
            /* 本席位被 spot 的位置同样用大圆点：半径 6px，是本席位 QSO 点的量级，
             * 细线只是「谁在听我」的连线，点才是答案。 */
            const dot = L.circleMarker(at, {
                radius: 6, color: spotColor, fillColor: spotFill,
                fillOpacity: 0.55, weight: 1.4, interactive: false
            }).addTo(spotLayer.group);
            const entry = fade.add({group: spotLayer.group, bornAt, dieAt});
            entry.addTrack(tracks, 0.28);
            entry.addDot(dot, 1, 0.55);
        }
    }

    return {
        map,
        setHome,
        setData,
        setCoverage,
        clearTarget,
        tick: now => fade.tick(now),
        prune: now => fade.prune(now),
        resize() {
            return surface.fit();
        },
        /**
         * 切换底图源：'offline' 收回内置陆地与国界，其余键走在线瓦片并由
         * surface 收起这两层覆盖物；换完立即重算视角，缩放仍锁死在单世界。
         */
        setProvider(key) {
            const next = OP_MAP_SOURCES.includes(key) ? key : activeProvider;
            activeProvider = surface.setProvider(next);
            return activeProvider;
        },
        get provider() { return activeProvider; },
        get target() { return target; },
        destroy() {
            surface.destroy();
        }
    };
}
