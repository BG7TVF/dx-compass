/**
 * DX-Compass - propagation / space-weather collector.
 *
 * Runs inside Node-RED (exposed as `prop` through functionGlobalContext) and
 * also usable as a plain Node module for local testing:
 *     node -e "require('./lib/propagation/collector.js').collect({get:async()=>null,set:(k,v)=>console.log('set',k,v&&v.ts)})"
 *
 * Data sources (all public, no API key):
 *   - NOAA SWPC  : Kp, Dst, 10.7 cm flux, sunspot cycle, GOES X-ray,
 *                  real-time solar wind (plasma + IMF), OVATION aurora,
 *                  DRAP absorption grid, NOAA R/S/G scales
 *   - HamQSL     : current SFI/SSN/Kp/X-ray/aurora plus HF band conditions
 *   - prop.kc2g.com: ionosonde stations (foF2 / MUF3000)
 *   - LGDC/GAMBIT : IRTAM assimilative foF2 field (Jones-Gallet coefficient
 *                   expansion evaluated at the current UT; LGDC publishes it
 *                   four days behind, requests are paced by gambit.js)
 *   - Open-Meteo : global current weather grid
 *
 * Attribution: NOAA SWPC (public domain), HamQSL, prop.kc2g.com (MIT),
 * GIRO/LGDC (CC BY-NC-SA 4.0, Lowell GIRO Rules of the Road), Open-Meteo
 * (CC BY 4.0). The propagation page shows these credits.
 *
 * Everything is cached in the Node-RED global context as `propData`; a failed
 * source keeps its previous value, so a partially reachable network still
 * yields a complete payload.
 */
'use strict';

const https = require('https');
const http = require('http');
/* 原文审计要算指纹：这里必须显式引入 Node 的 crypto，否则会命中全局的
 * Web Crypto（只有 subtle，没有 createHash），每条源的留痕都会变成错误。 */
const crypto = require('crypto');
const gambit = require('../gambit.js');
const irtam = require('../irtam.js');

const UA = 'DX-Compass/2.0 (propagation page; +https://github.com/BG7TVF/dx-compass)';
const SWPC = 'https://services.swpc.noaa.gov';
const HEAVY_TTL = 20 * 60 * 1000;      // large feeds (solar wind / aurora / x-ray)
const LIGHT_TTL = 4 * 60 * 1000;       // small feeds

/* cfgV 6 起这两个值不再可配：SWPC 的产品节奏（太阳风/地磁 1 分钟、极光 5 分钟、
 * Kp 3 小时）决定了 5 分钟一轮既不会漏更新也不会白耗请求；单次请求超时按官方
 * feed 的体量取 25 秒，慢于该值基本就是链路故障，继续等只会拖垮整轮采集。 */
const COLLECT_SEC = 300;
const FETCH_TIMEOUT_MS = 25000;
const WX_TTL = 10 * 60 * 1000;

const URLS = {
    kp: SWPC + '/products/noaa-planetary-k-index.json',
    dst: SWPC + '/products/kyoto-dst.json',
    sfi: SWPC + '/products/10cm-flux-30-day.json',
    ssn: SWPC + '/json/solar-cycle/observed-solar-cycle-indices.json',
    xray: SWPC + '/json/goes/primary/xrays-1-day.json',
    wind: SWPC + '/json/rtsw/rtsw_wind_1m.json',
    mag: SWPC + '/json/rtsw/rtsw_mag_1m.json',
    aurora: SWPC + '/json/ovation_aurora_latest.json',
    drap: SWPC + '/text/drap_global_frequencies.txt',
    scales: SWPC + '/products/noaa-scales.json',
    a: SWPC + '/text/daily-geomagnetic-indices.txt',
    proton: SWPC + '/json/goes/primary/integral-protons-plot-1-day.json',
    icao: SWPC + '/json/icao-space-weather-advisories.json',
    ham: 'https://www.hamqsl.com/solarxml.php',
    muf: 'https://prop.kc2g.com/api/stations.json'
};

/* Open-Meteo takes latitude/longitude lists of equal length, so the grid is
 * flattened into a paired coordinate list (6 latitudes x 11 longitudes). */
const WX_LATS = [-40, -20, 0, 20, 40, 60];
const WX_LONS = [-150, -120, -90, -60, -30, 0, 30, 60, 90, 120, 150];
const WX_URL = 'https://api.open-meteo.com/v1/forecast?latitude=' +
    WX_LATS.map(l => WX_LONS.map(() => l).join(',')).join(',') +
    '&longitude=' + WX_LATS.map(() => WX_LONS.join(',')).join(',') +
    '&current=temperature_2m,weather_code&timezone=UTC';

/* GAMBIT field grid. The model runs on 46 lats x 45 lons (~4 x 8 degrees);
 * a 10 x 20 degree sample keeps the equatorial anomaly recognisable without
 * pushing hundreds of kilobytes through the API every minute. The expansion
 * is a function of universal time, so eight slices are published: the page
 * rebuilds its 24-hour band matrix from them instead of repeating one
 * snapshot at every hour. */
const GAMBIT_TTL = 30 * 60 * 1000;     // the model itself updates hourly at most
const GAMBIT_UTS = [0, 3, 6, 9, 12, 15, 18, 21];
const GAMBIT_LATS = [];
const GAMBIT_LONS = [];
for (let la = -80; la <= 80; la += 10) GAMBIT_LATS.push(la);
for (let lo = -180; lo < 180; lo += 20) GAMBIT_LONS.push(lo);

/* Keep a few parallel requests per host: several public feeds sit behind
 * WAFs (HamQSL/Sucuri) that reset bursts. */
async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    async function worker() {
        while (next < items.length) {
            const i = next++;
            out[i] = await fn(items[i], i);
        }
    }
    await Promise.all(Array.from({length: Math.min(limit, items.length)}, worker));
    return out;
}

/* ---------- tiny HTTP helper ---------- */
/* 采集固定直连各服务的官方端点：cfgV6 删掉了「网络与上行」一节，
 * 上游 HTTP 代理与 CONNECT 隧道那套传输代码一并移除，不再有可用的注入点。 */
function fetchOnce(url, timeoutMs) {
    timeoutMs = timeoutMs || 25000;
    return new Promise((resolve, reject) => {
        let target;
        try {
            target = new URL(url);
        } catch (e) {
            reject(e);
            return;
        }
        const isHttps = target.protocol === 'https:';
        if (!isHttps && target.protocol !== 'http:') {
            reject(new Error('unsupported protocol ' + target.protocol));
            return;
        }

        const onResponse = res => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume();
                resolve(fetchText(new URL(res.headers.location, url).href, timeoutMs));
                return;
            }
            if (res.statusCode !== 200) {
                res.resume();
                reject(new Error('HTTP ' + res.statusCode + ' for ' + url));
                return;
            }
            res.setEncoding('utf8');
            let buf = '';
            res.on('data', c => { buf += c; });
            res.on('end', () => resolve(buf));
        };

        const req = isHttps ? https.get(url, {headers: {'User-Agent': UA}})
            : http.get(url, {headers: {'User-Agent': UA}});
        req.on('response', onResponse);
        req.on('error', reject);
        req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout ' + url)));
    });
}
const fetchJson = url => fetchText(url).then(JSON.parse);

/* one retry: public feeds behind CDN/WAF layers occasionally reset a burst */
async function fetchText(url, timeoutMs) {
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            return await fetchOnce(url, timeoutMs);
        } catch (e) {
            lastErr = e;
            await new Promise(r => setTimeout(r, 500));
        }
    }
    throw lastErr;
}

const num = v => {
    const n = parseFloat(v);
    return isFinite(n) ? n : null;
};
const round = (v, d) => v === null ? null : Math.round(v * Math.pow(10, d)) / Math.pow(10, d);

/* ---------- parsers ---------- */

/* HamQSL solarxml.php -> current indices + HF band conditions */
function parseHamqsl(xml) {
    const tag = name => {
        const m = new RegExp('<' + name + '>([\\s\\S]*?)</' + name + '>', 'i').exec(xml);
        return m ? m[1].trim() : '';
    };
    const bands = [];
    const re = /<band\s+name="([^"]+)"\s+time="([^"]+)">([^<]*)<\/band>/gi;
    let m;
    while ((m = re.exec(xml))) bands.push({name: m[1], time: m[2], cond: m[3]});
    const vhf = [];
    const reV = /<phenomenon\s+name="([^"]+)"\s+location="([^"]+)">([^<]*)<\/phenomenon>/gi;
    while ((m = reV.exec(xml))) vhf.push({name: m[1], loc: m[2], cond: m[3]});
    return {
        sfi: num(tag('solarflux')),
        aindex: num(tag('aindex')),
        kp: num(tag('kindex')),
        xray: tag('xray'),
        ssn: num(tag('sunspots')),
        aurora: num(tag('aurora')),
        wind: num(tag('solarwind')),
        bz: num(tag('magneticfield')),
        latdeg: num(tag('latdegree')),
        muf: tag('muf'),
        geomag: tag('geomagfield'),
        noise: tag('signalnoise'),
        updated: tag('updated'),
        bands, vhf
    };
}

/* SwPC keyed JSON array -> [[time, value], ...] */
function seriesFrom(rows, timeKey, valueKey, limit) {
    const out = [];
    for (const r of rows) {
        const t = r[timeKey], v = num(r[valueKey]);
        if (t && v !== null) out.push([t, v]);
    }
    return limit ? out.slice(-limit) : out;
}

/* OVATION aurora: [lon, lat, probability] on a 1x1 degree grid */
function parseAurora(obj) {
    const out = [];
    const coords = obj && obj.coordinates || [];
    for (const c of coords) {
        const lon = c[0], lat = c[1], p = c[2];
        if (p < 8) continue;
        // 4-degree subsample keeps the payload small (~500 points)
        if ((lon + 360) % 4 !== 0 || (lat + 90) % 4 !== 0) continue;
        out.push([lon > 180 ? lon - 360 : lon, lat, p]);
    }
    return {
        ts: obj && obj['Observation Time'] || null,
        forecast: obj && obj['Forecast Time'] || null,
        grid: out
    };
}

/* DRAP tabular text: rows "lat | f1 f2 ..." with a longitude header line */
function parseDrap(text) {
    const lines = text.split(/\r?\n/);
    let lons = null;
    const lats = [], vals = [];
    for (const line of lines) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue;
        if (/^[-0-9.\s]+$/.test(t) && t.split(/\s+/).length > 8 && lons === null &&
            /-\d/.test(t)) {
            lons = t.split(/\s+/).filter(Boolean).map(Number);
            continue;
        }
        const m = /^(-?\d+)\s*\|\s*([-0-9.\s]+)$/.exec(t);
        if (m) {
            lats.push(+m[1]);
            vals.push(m[2].split(/\s+/).filter(Boolean).map(v => round(num(v), 1)));
        }
    }
    const valid = /Valid At\s*:\s*(.+)/.exec(text);
    /* SWPC occasionally ships an all-zero grid with a warning banner
     * ("WARNING! NO INPUT DATA AVAILABLE. NO ABSORPTION ESTIMATES
     * CALCULATED."). Flag it so the client falls back to its X-ray /
     * solar-zenith absorption model instead of trusting a zero LUF. */
    const noData = /NO\s+(INPUT\s+DATA|ABSORPTION\s+ESTIMATES)/i.test(text);
    return {
        valid: valid ? valid[1].trim() : null,
        noData,
        lons: lons || [],
        lats, vals
    };
}

/* kc2g ionosonde stations -> compact [lat, lon, mufd, fof2, name, measured]
 * rows. `measured` is the station's own observation time (UTC): soundings are
 * not simultaneous, so the client needs it to normalise each value to a
 * common diurnal reference before forecasting another hour. */
function parseStations(rows) {
    const out = [];
    for (const r of rows || []) {
        const s = r && r.station;
        if (!s) continue;
        const lat = num(s.latitude), lon = num(s.longitude);
        const muf = num(r.mufd);
        if (lat === null || lon === null) continue;
        out.push([round(lat, 1), round(lon > 180 ? lon - 360 : lon, 1),
            round(muf, 1), round(num(r.fof2), 1), s.name || '', r.time || '']);
    }
    return {ts: null, stations: out};
}

/* NOAA scales payload -> {r: {scale, text}, s: {...}, g: {...}} */
function parseScales(obj) {
    const sec = obj && (obj['0'] || obj[0] || obj);
    const pick = k => {
        const v = sec && sec[k];
        if (!v) return null;
        return {
            scale: num(v.Scale),
            text: v.Text || '',
            prob: num(v.MinorProb !== undefined && v.MinorProb !== null ? v.MinorProb : v.Prob)
        };
    };
    return {r: pick('R'), s: pick('S'), g: pick('G')};
}

/* Daily planetary A index (DGD.txt). Columns: date, Fredericksburg A + 8 K,
 * College A + 8 K, planetary A + 8 K -- the 22nd field is planetary A. Rows
 * for future dates carry -1 placeholders and a collapsed K string, so they
 * are skipped by the length check. */
function parseADaily(txt) {
    const list = [];
    for (const line of (txt || '').split('\n')) {
        if (!/^\d{4}\s+\d{2}\s+\d{2}/.test(line.trim())) continue;
        const f = line.trim().split(/\s+/);
        if (f.length < 22) continue;
        const a = num(f[21]);
        if (a === null || a < 0) continue;
        list.push([f[0] + '-' + f[1] + '-' + f[2], a]);
    }
    return {list: list.slice(-30)};
}

/* RTSW plasma/mag files carry one row per spacecraft per minute (ACE, IMAP,
 * SOLAR1 ...). Only the row flagged active is SWPC's primary source at that
 * time tag; splicing several spacecraft into one curve mixes different
 * instruments and heliocentric distances, so the series uses the active rows
 * alone, falling back to everything when the flag is absent (older files). */
function rtswActive(rows) {
    const act = (rows || []).filter(r => r.active === true);
    return act.length ? act : (rows || []);
}

/* ICAO space weather advisories (experimental). The endpoint returns [] while
 * no advisory is in force, so this feed is empty most of the time; each entry
 * is a WMO/ICAO advisory message. The field names are undocumented, so the
 * message is taken from the first plausible key and the raw object is kept as
 * a last resort -- better a JSON blob than a silently empty advisory. */
function parseIcao(obj) {
    const rows = Array.isArray(obj) ? obj : [];
    const pick = (r, keys) => {
        for (const k of keys) {
            const v = r[k];
            if (typeof v === 'string' && v.trim()) return v.trim();
        }
        return null;
    };
    const list = [];
    for (const r of rows) {
        if (!r || typeof r !== 'object') continue;
        const text = pick(r, ['text', 'message', 'advisory', 'tac']) || JSON.stringify(r);
        list.push({
            id: pick(r, ['advisory_id', 'advisoryId', 'id', 'number']) || '',
            phenomenon: pick(r, ['phenomenon', 'phenomena', 'type', 'event']) || '',
            severity: pick(r, ['severity', 'level']) || '',
            issued: pick(r, ['issue_time', 'issued', 'time_tag', 'time', 'start']) || '',
            text: text.slice(0, 400)
        });
    }
    return {list};
}

/* ---------- GAMBIT / IRTAM ---------- */

/* Turn a GAMBIT coefficient payload into a sampled foF2 field.
 * The Jones-Gallet coefficients describe the whole day around the time of
 * validity, so the expansion is evaluated at eight universal-time slices: the
 * page then follows the live diurnal phase while the assimilated state stays
 * the published (four-day-old) one. Values below `floor` are clipped -- the
 * expansion can undershoot where no soundings constrain it. */
function parseGambitField(text) {
    const p = gambit.parseGambit(text);
    if (!p.complete) {
        throw new Error('GAMBIT incomplete ' + p.coeffs.length + ' of ' + p.expected);
    }
    const year = irtam.yearOfGambit(p.valid);
    const values = GAMBIT_UTS.map(ut => irtam.gridField(p.coeffs, {
        lats: GAMBIT_LATS, lons: GAMBIT_LONS, ut, year, floor: 0.5
    }).values.map(row => row.map(v => Math.round(v * 10) / 10)));
    return {
        tov: p.valid,
        uts: GAMBIT_UTS,
        char: p.char || 'foF2',
        unit: p.unit || 'MHz',
        lats: GAMBIT_LATS,
        lons: GAMBIT_LONS,
        values,
        stations: p.stations.length
    };
}

/* ---------- collection ---------- */

/* 黑匣子原文留存的单条上限（64KB）：1 分钟级的大 feed（wind/mag/xray/aurora）
 * 整份原文可达 3MB，全量入库 14 天会把库撑到 GB 级；这里截断留存并把
 * 真实长度写进 bytes，事后分析仍能知道“当时抓到了什么、有多长”。 */
const RAW_AUDIT_MAX = 65536;

/** 审计条目：截断后的原文 + 全文哈希 + 真实长度，供“变化才落库”判定。 */
function auditEntry(source, url, raw) {
    const text = raw.slice(0, RAW_AUDIT_MAX);
    return {source: source, url: url, ts: new Date().toISOString(),
        bytes: raw.length, text: text,
        hash: crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16)};
}

async function collect(ctx) {
    const prev = (await ctx.get('propData')) || {};
    const prevFetched = prev.fetched || {};
    const now = Date.now();

    /* The flow injects a fast tick; COLLECT_SEC gates the whole sweep. */
    const last = Number(await ctx.get('lastPropCollect')) || 0;
    if (last && now - last < COLLECT_SEC * 1000 - 500) {
        return prev.ts ? prev : {ts: null, fetched: {}, errors: []};
    }
    await ctx.set('lastPropCollect', now);

    /* 超时与上游端点都取内置常量（FETCH_TIMEOUT_MS / URLS），不再可配。 */
    const timeoutMs = FETCH_TIMEOUT_MS;
    const jobs = {};

    /* each job stores its own fetch timestamp so heavy feeds can be reused */
    const job = (key, url, ttl, fn, json) => {
        jobs[key] = {url, ttl, fn, json: !!json};
    };

    job('ham', URLS.ham, LIGHT_TTL, txt => parseHamqsl(txt));
    job('kp', URLS.kp, LIGHT_TTL, rows => ({list: seriesFrom(rows, 'time_tag', 'Kp', 40)}), true);
    job('dst', URLS.dst, LIGHT_TTL, rows => ({list: seriesFrom(rows, 'time_tag', 'dst', 72)}), true);
    job('sfi', URLS.sfi, LIGHT_TTL, rows => ({list: seriesFrom(rows, 'time_tag', 'flux', 32)}), true);
    job('ssn', URLS.ssn, HEAVY_TTL, rows => {
        const list = [];
        for (const r of rows) {
            const s = num(r.ssn);
            if (s === null || s < 0) continue;
            list.push([r['time-tag'], s]);
        }
        return {list: list.slice(-24)};
    }, true);
    job('scales', URLS.scales, LIGHT_TTL, obj => parseScales(obj), true);
    job('a', URLS.a, HEAVY_TTL, txt => parseADaily(txt));
    job('proton', URLS.proton, LIGHT_TTL, rows => {
        /* GOES integral protons: keep the >=10 MeV channel, which is the one
         * that defines the S scale (10/100/1000/1e4/1e5 pfu = S1..S5). */
        const map = new Map();
        for (const r of rows) {
            if (!/10\s*MeV/.test(r.energy || '')) continue;
            const f = num(r.flux);
            if (f === null || !r.time_tag) continue;
            map.set(r.time_tag, [r.time_tag, f]);
        }
        return {list: Array.from(map.values()).sort((a, b) => a[0] < b[0] ? -1 : 1).slice(-120)};
    }, true);
    job('xray', URLS.xray, HEAVY_TTL, rows => {
        /* 10-minute max buckets keep flare peaks and cut the payload 10x.
         * Use the 0.1-0.8 nm (long) channel only: it is the one the A/B/C/M/X
         * classes and the R scale are defined on; the short channel would
         * inflate the reading. */
        const buckets = new Map();
        for (const r of rows) {
            if (r.energy !== '0.1-0.8nm') continue;
            const t = r.time_tag, f = num(r.flux);
            if (!t || f === null || f <= 0) continue;   // 0 = missing sample
            const key = t.slice(0, 15) + '0';
            buckets.set(key, Math.max(buckets.get(key) || 0, f));
        }
        return {list: Array.from(buckets.entries()).sort().slice(-144)};
    }, true);
    job('wind', URLS.wind, HEAVY_TTL, rows => {
        /* primary spacecraft only; keep one row per minute and return the
         * most recent 120 (2 h) in ascending time order */
        const map = new Map();
        for (const r of rtswActive(rows)) {
            const t = r.time_tag, sp = num(r.proton_speed), de = num(r.proton_density);
            if (!t || sp === null) continue;
            if (!map.has(t)) map.set(t, [t, round(sp, 1), de === null ? null : round(de, 2)]);
        }
        return {list: Array.from(map.values()).sort((a, b) => a[0] < b[0] ? -1 : 1).slice(-120)};
    }, true);
    job('mag', URLS.mag, HEAVY_TTL, rows => {
        const map = new Map();
        for (const r of rtswActive(rows)) {
            const t = r.time_tag, bt = num(r.bt), bz = num(r.bz_gsm);
            if (!t || bt === null) continue;
            if (!map.has(t)) map.set(t, [t, round(bt, 2), bz === null ? null : round(bz, 2)]);
        }
        return {list: Array.from(map.values()).sort((a, b) => a[0] < b[0] ? -1 : 1).slice(-120)};
    }, true);
    job('aurora', URLS.aurora, HEAVY_TTL, obj => parseAurora(obj), true);
    job('drap', URLS.drap, LIGHT_TTL, txt => parseDrap(txt));
    job('icao', URLS.icao, LIGHT_TTL, obj => parseIcao(obj), true);
    job('muf', URLS.muf, HEAVY_TTL, rows => parseStations(rows), true);
    job('gambit', gambit.gambitUrl(gambit.defaultTime(), 'foF2'), GAMBIT_TTL,
        txt => parseGambitField(txt));

    const data = {ts: new Date().toISOString(), fetched: {...prevFetched}, errors: []};
    /* 黑匣子：本轮真实发生的每次抓取都留存原文（复用的缓存条目不算）。 */
    const audit = [];

    await mapLimit(Object.keys(jobs), 4, async key => {
        const j = jobs[key];
        const age = now - (prevFetched[key] || 0);
        if (prev[key] && age < j.ttl) {
            data[key] = prev[key];       // still fresh: reuse the cached copy
            return;
        }
        try {
            const raw = await fetchText(j.url, timeoutMs);
            audit.push(auditEntry(key, j.url, raw));
            data[key] = j.fn(j.json ? JSON.parse(raw) : raw);
            data.fetched[key] = now;
        } catch (e) {
            data.errors.push(key + ': ' + e.message);
            if (prev[key]) {
                data[key] = prev[key];   // fallback: last known good value
            } else {
                data.fetched[key] = 0;
            }
        }
    });

    /* weather grid is separate so its failure never blocks space weather */
    const wxAge = now - (prevFetched.wx || 0);
    if (prev.wx && wxAge < WX_TTL) {
        data.wx = prev.wx;
    } else {
        try {
            const rawWx = await fetchText(WX_URL, timeoutMs);
            audit.push(auditEntry('wx', WX_URL, rawWx));
            const rows = JSON.parse(rawWx);
            const pts = [];
            for (const r of rows) {
                const cur = r && r.current;
                if (!cur) continue;
                pts.push([round(r.latitude, 1), round(r.longitude, 1),
                    round(num(cur.temperature_2m), 1), num(cur.weather_code)]);
            }
            data.wx = {ts: new Date().toISOString(), pts};
            data.fetched.wx = now;
        } catch (e) {
            data.errors.push('wx: ' + e.message);
            if (prev.wx) data.wx = prev.wx;
            else data.fetched.wx = 0;
        }
    }

    data.rawAudit = audit;
    await ctx.set('propData', data);
    return data;
}

module.exports = {collect, parseHamqsl, parseDrap, parseAurora, parseStations, parseScales, parseIcao, auditEntry,
    parseGambitField};
