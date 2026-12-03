'use strict';

/**
 * 黑匣子区域派生：每次传播采集后，按大洲计算"该区域此刻最优波段 + MUF + 评分"，
 * 以及 USGS 地磁校正系数（k/amp）的派生行，供 region_corrections 表入库。
 * 纯只读：吃 global 的 propData / propGeo / uiSettings，不写任何状态。
 */

const model = require('./model.js');
const {environment} = require('./service.js');
const {effective} = require('../settings/service.js');

function centroid(pts) {
    let lat = 0, lon = 0;
    for (const p of pts) { lat += p[0]; lon += p[1]; }
    return {lat: lat / pts.length, lon: lon / pts.length};
}

/** 大洲 MUF/校正系数行：[{region, band, muf, correction, source, detail}] */
function deriveRegions(global, ts) {
    const data = global && typeof global.get === 'function' ? global.get('propData') : null;
    if (!data || !data.ts) return [];
    let settings = null;
    try { settings = effective(global.get('uiSettings')); } catch (e) { settings = null; }
    const at = ts || new Date().toISOString();
    const env = environment(settings, Date.parse(at) || Date.now());
    if (!env.de) return [];
    const when = new Date(Date.parse(at) || Date.now());
    const rows = [];
    for (const c of model.PROP_CONTINENTS) {
        try {
            const mid = centroid(c.pts);
            const prof = model.propPathProfile(env.de, mid);
            const win = model.propPathWindow(prof, when, data, env);
            let best = null;
            for (const b of model.PROP_BANDS) {
                const score = model.propBandScore(b, win);
                if (!best || score > best.score) best = {band: b.name, score};
            }
            rows.push({
                ts: at, region: c.key, band: best.band,
                muf: win && win.muf !== undefined ? win.muf : null,
                correction: best.score, source: 'prop-model',
                detail: {dist: Math.round(prof.dist || 0), hops: prof.hops || null}
            });
        } catch (e) { /* 单个大洲算不出来不影响其它行 */ }
    }
    return rows;
}

/** USGS 地磁派生行：propGeo.geo = {code, k, amp, distance}；没有则返回 []。 */
function deriveGeomag(global, ts) {
    const geo = global && typeof global.get === 'function' ? global.get('propGeo') : null;
    if (!geo || !geo.geo) return [];
    const g = geo.geo;
    return [{
        ts: ts || new Date().toISOString(), region: 'geomag', band: '',
        muf: null, correction: typeof g.k === 'number' ? g.k : null,
        source: 'usgs-geomag',
        detail: {code: g.code || null, amp: g.amp !== undefined ? g.amp : null,
            distance: g.distance !== undefined ? Math.round(g.distance) : null,
            home: geo.home || null, at: geo.at || null}
    }];
}

module.exports = {deriveRegions, deriveGeomag};
