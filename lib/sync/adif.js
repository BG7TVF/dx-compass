'use strict';

/**
 * QSO 行 -> ADIF / 各平台字段。
 *
 * 库里的一条 QSO 只有比赛需要的列（call/timestamp/band/mode/rst/exchange…），
 * 而外部日志站要求合法的 ADIF：SSB 要拆成 USB/LSB、缺 band 时要由 freq 反推、
 * MY_* 台站信息库里没有得从设置补齐。这些归一化全部集中在这里，
 * 各平台的 uploader 只负责把已经合法的字段装进自己的报文。
 */

const ADIF_VERSION = '3.1.4';
const PROGRAM_ID = 'DX-Compass';

const BANDS = [
    [1800, 2000, '160m'], [3500, 4000, '80m'], [5240, 5405, '60m'], [7000, 7300, '40m'],
    [10100, 10150, '30m'], [14000, 14350, '20m'], [18068, 18168, '17m'], [21000, 21450, '15m'],
    [24890, 24990, '12m'], [28000, 29700, '10m'], [50000, 54000, '6m'], [70000, 70500, '4m'],
    [144000, 146000, '2m'], [219000, 225000, '1.25m'], [420000, 450000, '70cm'],
    [902000, 928000, '33cm'], [1240000, 1300000, '23cm'], [2300000, 2450000, '13cm'],
    [3300000, 3500000, '9cm'], [5650000, 5925000, '6cm']
];

const KNOWN_MODES = new Set(['CW', 'SSTV', 'FSK441', 'THB', 'JS8', 'FT4', 'FST4', 'Q65', 'MSK144',
    'WSPR', 'FT8', 'FT5', 'FST4W', 'FT6', 'WARC', 'FSK', 'RTTY', 'PSK10', 'PSK31', 'PSK63', 'PSK125',
    'PSK250', 'ATV', 'PACK', 'CLO', 'AMTORFEC', 'GTOR', 'PACTOR2', 'HELL', 'OLIVIA', 'CONTESTIA',
    'DIGITALVOICE', 'C44FM', 'FAX', 'AMTOR', 'MFSK16', 'THOR', 'CHIP64', 'CHIP128', 'DOMINO',
    '2GFSK', '4FSK', 'FM', 'AM', 'SSB', 'USB', 'LSB', 'DSR', '16QAM', 'QPSK31', 'FTIRW', 'VTOR',
    'ROBEM', 'ROBIC', 'PILOTO4', 'MTOR', 'SITORB', 'ARDOP', 'WEFAX', 'FREEDV', 'FSKIMA31']);

const pad = (value, len) => String(value).padStart(len, '0');

/** ISO 字符串 -> {date:'YYYYMMDD', hh, mm, ss, hasSeconds, ms} ；解析失败返回 null。 */
function utcParts(raw) {
    const text = String(raw || '').trim();
    if (!text) return null;
    const m = text.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d{1,3}))?Z?$/);
    if (m) {
        return {
            date: m[1] + m[2] + m[3], hh: m[4], mm: m[5], ss: m[6] || '',
            hasSeconds: !!m[6], epoch: Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0),
                +(m[7] || 0)) / 1000
        };
    }
    const t = Date.parse(text);
    if (!Number.isFinite(t)) return null;
    const d = new Date(t);
    return {
        date: '' + d.getUTCFullYear() + pad(d.getUTCMonth() + 1, 2) + pad(d.getUTCDate(), 2),
        hh: pad(d.getUTCHours(), 2), mm: pad(d.getUTCMinutes(), 2), ss: pad(d.getUTCSeconds(), 2),
        hasSeconds: true, epoch: Math.floor(t / 1000)
    };
}

function bandFromFreq(freqKhz) {
    const khz = Number(freqKhz);
    if (!Number.isFinite(khz) || khz <= 0) return '';
    for (const [lo, hi, name] of BANDS) if (khz >= lo && khz <= hi) return name;
    return '';
}

function freqMhz(freqKhz) {
    const khz = Number(freqKhz);
    if (!Number.isFinite(khz) || khz <= 0) return '';
    const mhz = khz / 1000;
    return (Math.round(mhz * 10000) / 10000).toString();
}

/** SSB / PHONE 必须落到 USB 或 LSB，否则 LoTW、QRZ 会整条拒收。 */
function adifMode(mode, band, freqKhz) {
    const raw = String(mode || '').trim().toUpperCase();
    const khz = Number(freqKhz) || 0;
    const lower = band === '160m' || band === '80m' || band === '40m'
        || (!band && khz > 0 && khz < 10000);
    if (!raw) return lower ? 'LSB' : 'USB';
    if (raw === 'SSB' || raw === 'PHONE' || raw === 'PH') return lower ? 'LSB' : 'USB';
    if (raw === 'SSB-CW' || raw === 'SSBCW') return 'SSB';
    if (raw === 'DIGI' || raw === 'DATA' || raw === 'DIGITAL') return 'RTTY';
    if (raw === 'PSK') return 'PSK31';
    if (raw === 'FT8/FT4') return 'FT8';
    return KNOWN_MODES.has(raw) ? raw : 'RTTY';
}

/** ADIF 的波段名是小写波长（15m / 70cm / 1.25m）；库里已是标准名，这里只兜脏数据。 */
function adifBand(band, freqKhz) {
    const raw = String(band || '').trim().toLowerCase().replace(',', '.');
    if (!raw || raw === 'unknown') return bandFromFreq(freqKhz);
    if (/\d(cm|mm|m)$/.test(raw)) return raw;
    if (/^\d+(\.\d+)?$/.test(raw)) {
        if (BANDS.some(b => b[2] === raw + 'm')) return raw + 'm';
        if (BANDS.some(b => b[2] === raw + 'cm')) return raw + 'cm';
        return bandFromFreq(Number(raw) * 1000) || raw + 'm';
    }
    return bandFromFreq(freqKhz) || raw;
}

function clean(value, maxLen) {
    return String(value == null ? '' : value)
        .replace(/[\u0000-\u001f<>\x7f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxLen || 200);
}

/** 一个 ADIF 字段（长度前缀按 UTF-8 字节算，LoTW 严格要求）。 */
function field(name, value) {
    const text = value === null || value === undefined ? '' : String(value);
    if (!text.length) return '';
    return '<' + name + ':' + Buffer.byteLength(text, 'utf8') + '>' + text;
}

/**
 * 一条 QSO -> ADIF 字段数组。
 * @param {object} row qsos 行（snake_case，见 lib/storage/sync-sql.js 的 QSO_COLUMNS）
 * @param {object} opts {stationCallsign, operator, gridsquare, rstSent, rstRcvd,
 *                       sendExchangeComment, sendContestFields, contestId, forceMode}
 */
function toFields(row, opts) {
    const o = opts || {};
    const when = utcParts(row && row.timestamp);
    const call = clean(row && row.call, 20).toUpperCase();
    const out = [];
    if (call) out.push(field('CALL', call));
    if (when) {
        out.push(field('QSO_DATE', when.date));
        out.push(field('TIME_ON', when.hasSeconds ? when.hh + when.mm + when.ss : when.hh + when.mm));
    }
    const khz = Number(row && row.freq_khz) || 0;
    const band = adifBand(row && row.band, khz);
    if (band) out.push(field('BAND', band));
    const freq = freqMhz(khz);
    if (freq) out.push(field('FREQ', freq));
    /* ADIF 3.x：电话 QSO 写 MODE=SSB + SUBMODE=USB/LSB，LoTW / QRZ 都按这个归类。 */
    const mode = o.forceMode || adifMode(row && row.mode, band, khz);
    if (mode === 'USB' || mode === 'LSB') {
        out.push(field('MODE', 'SSB'));
        out.push(field('SUBMODE', mode));
    } else if (mode) {
        out.push(field('MODE', mode));
    }
    /* MY_CALL = 这一条实际用的呼号（录入时可能带 /P、/MM），STATION_CALLSIGN = 配置的本台。 */
    const station = clean(o.stationCallsign, 20).toUpperCase();
    const rowCall = clean(row && row.mycall, 20).toUpperCase();
    const mycall = rowCall || station;
    if (mycall) out.push(field('MY_CALL', mycall));
    const myStation = station || rowCall;
    if (myStation) out.push(field('STATION_CALLSIGN', myStation));
    const op = clean(o.operator || row && row.operator || mycall, 20).toUpperCase();
    if (op) out.push(field('OPERATOR', op));
    out.push(field('RST_SENT', clean(row && row.rst_snt, 10) || clean(o.rstSent, 10) || '59'));
    out.push(field('RST_RCVD', clean(row && row.rst_rcv, 10) || clean(o.rstRcvd, 10) || '59'));
    const grid = clean(row && row.gridsquare || o.gridsquare, 12).toUpperCase();
    if (grid) {
        out.push(field('GRIDSQUARE', grid));
        out.push(field('MY_GRIDSQUARE', clean(o.gridsquare || grid, 12).toUpperCase()));
    }
    if (o.sendExchangeComment) {
        const ex = clean(row && row.exchange, 80);
        if (ex) out.push(field('COMMENT', ex));
    }
    if (o.sendContestFields) {
        const contest = clean(o.contestId || row && row.contestname, 40).toUpperCase();
        if (contest) out.push(field('CONTEST_ID', contest));
        const points = Number(row && row.points);
        if (Number.isFinite(points) && points) out.push(field('POINTS', String(Math.round(points))));
    }
    const pfx = clean(row && row.countryprefix, 10).toUpperCase();
    if (pfx) {
        const numeric = pfx.replace(/[^0-9]/g, '');
        out.push(numeric && numeric === pfx ? field('DXCC', numeric) : field('PFX', pfx));
    }
    const cont = clean(row && row.continent, 6).toUpperCase();
    if (cont) out.push(field('CONT', cont));
    if (Number.isFinite(Number(row && row.zone)) && Number(row.zone) > 0) out.push(field('CQZ', String(Math.round(Number(row.zone)))));
    if (row && row.lat != null && row.lon != null) {
        const lat = Number(row.lat), lon = Number(row.lon);
        if (Number.isFinite(lat) && Number.isFinite(lon) && (lat || lon)) {
            out.push(field('LAT', Math.abs(lat).toFixed(4) + (lat >= 0 ? 'N' : 'S')));
            out.push(field('LON', Math.abs(lon).toFixed(4) + (lon >= 0 ? 'E' : 'W')));
        }
    }
    out.push(field('TIME_SPEC', 'N'));
    return out.filter(Boolean);
}

function record(row, opts) {
    return toFields(row, opts).join('\r\n') + '\r\n<EOR>\r\n';
}

/** 一批 QSO -> 完整 ADIF 文件（含头部）。 */
function serialize(rows, opts) {
    const o = opts || {};
    const created = utcParts(new Date().toISOString());
    const head = [
        field('ADIF_VER', ADIF_VERSION),
        field('PROGRAMID', PROGRAM_ID),
        field('PROGRAMVERSION', clean(o.programVersion, 20) || require('../../package.json').version),
        field('CREATED_TIMESTAMP', created ? created.date + ' ' + created.hh + created.mm + created.ss : ''),
        '<EOH>'
    ].filter(Boolean).join('\r\n');
    /* extraHeader：平台专有的头行（如 eQSL 的 EQSL_USER/EQSL_PSWD），插在 EOH 之前。 */
    const extra = String(o.extraHeader || '').replace(/[\r\n]+/g, ' ').trim();
    const headLine = extra ? head.replace('<EOH>', extra + '\r\n<EOH>') : head;
    const body = (rows || []).map(row => record(row, o)).join('');
    return headLine + '\r\n\r\n' + body;
}

/** 单条（Club Log / QRZ / HRDLog 的单条 API 用）。 */
function single(row, opts) {
    return record(row, opts) + '\r\n';
}

module.exports = {
    ADIF_VERSION, PROGRAM_ID, BANDS, KNOWN_MODES,
    pad, utcParts, bandFromFreq, freqMhz, adifMode, adifBand, clean, field,
    toFields, record, serialize, single
};
