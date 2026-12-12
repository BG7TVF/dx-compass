'use strict';

const {bandOf, gridToLatLon, normalizeBand} = require('../radio');
const storage = require('../storage');

/**
 * ADIF 导入：日志软件（N1MM 等）连不上时，用导出的 .adi/.adif 补回 QSO。
 *
 * 口径与 N1MM 实时入库完全一致——同一个 qsos 表、同一批列、同样的米波名与
 * ISO 时间戳，所以 /api/qsos、倍率矩阵、告警、大屏读到的都是同一份数据。
 *
 * 解析要点：
 *   - 字段是 <TAG:len>value，len 按字符计；但 N1MM 在中文 Windows 上写的是
 *     GBK，按字节算长度时字符数会对不上，所以长度只当提示，越界就回退到
 *     下一个 '<' 边界，宁可少截一个字符也不能把后续标签吞掉；
 *   - 文件头（<EOH> 之前）与多条记录都按 EOR 切分；
 *   - <EOR> 与标签名大小写不敏感。
 */

/* 5 MB ≈ 一万多条 QSO，足够一场大比赛；再大就提示而不是让服务卡住。 */
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_RECORDS = 20000;

/* 常见标签与它们的别名。数组顺序即优先级：先命中先用。 */
const ALIASES = {
    call: ['CALL', 'CALLSIGN'],
    mycall: ['STATION_CALLSIGN', 'MY_CALL', 'OWNER_CALLSIGN', 'APP_N1MM_STATIONCALLSIGN'],
    operator: ['OPERATOR', 'APP_N1MM_OPERATOR'],
    band: ['BAND'],
    mode: ['MODE', 'SUBMODE'],
    freq: ['FREQ', 'FREQ_RX', 'APP_N1MM_RXFREQ'],
    rstSnt: ['RST_SENT', 'APP_N1MM_RSTSENT', 'STX'],
    rstRcv: ['RST_RCVD', 'APP_N1MM_RSTRCVD', 'SRX'],
    exchange: ['STX_STRING', 'SRX_STRING', 'STX', 'SRX', 'EXCHANGE', 'CLASS',
        'ARRL_SECT', 'SECTION', 'APP_N1MM_EXCHANGE1', 'CQZ', 'ITUZ', 'ZONE'],
    grid: ['GRIDSQUARE', 'APP_N1MM_GRIDSQUARE'],
    country: ['PFX', 'COUNTRY', 'APP_N1MM_COUNTRY'],
    continent: ['CONT', 'APP_N1MM_CONTINENT'],
    zone: ['CQZ', 'ZONE', 'APP_N1MM_CQZ', 'ITUZ'],
    contest: ['CONTEST_ID', 'APP_N1MM_CONTESTNAME', 'CONTEST'],
    radioNr: ['APP_N1MM_RADIO_NR', 'RADIO_NR'],
    stationName: ['STATION_NAME', 'APP_N1MM_NETBIOSNAME', 'APP_N1MM_STATIONNAME']
};

const TAG_RE = /^([A-Za-z0-9_]+)(?::(\d+)(?::[A-Za-z])?)?$/;

function pick(fields, keys) {
    for (const key of keys) {
        const value = fields[key];
        if (value !== undefined && String(value).trim() !== '') return String(value).trim();
    }
    return '';
}

function truthy(value) {
    const text = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
    return text === '1' || text === 'y' || text === 'yes' || text === 'true';
}

/** MHz（ADIF 口径）→ kHz；个别软件写 kHz，超过 1000 直接按 kHz 认。 */
function toKhz(value) {
    const n = parseFloat(String(value || '').replace(/,/g, '.'));
    if (!Number.isFinite(n) || n <= 0) return null;
    return n >= 1000 ? Math.round(n * 100) / 100 : Math.round(n * 1000 * 100) / 100;
}

/** QSO_DATE + TIME_ON → ISO（ADIF 时间一律 UTC）。TIME_ON 允许 4 或 6 位。 */
function parseWhen(dateRaw, timeRaw) {
    const date = String(dateRaw || '').replace(/\D/g, '');
    if (date.length !== 8) return null;
    const time = String(timeRaw || '').replace(/\D/g, '');
    const hour = Number(time.slice(0, 2) || 0);
    const minute = Number(time.slice(2, 4) || 0);
    const second = Number(time.slice(4, 6) || 0);
    if (hour > 23 || minute > 59 || second > 59) return null;
    const pad = n => String(n).padStart(2, '0');
    return `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T` +
        `${pad(hour)}:${pad(minute)}:${pad(second)}.000Z`;
}

/** 去重签名：呼号 + 波段 + 秒级时间；只有分钟精度的记录用分钟键。 */
function signature(call, band, ts, minuteOnly) {
    return `${String(call).toUpperCase()}|${String(band || '').toLowerCase()}|` +
        (minuteOnly ? String(ts).slice(0, 16) : ts);
}

function hasSeconds(timeRaw) {
    return String(timeRaw || '').replace(/\D/g, '').length >= 6;
}

/**
 * 把 ADIF 原文切成字段对象数组。任意畸形标签都跳过，不抛异常：
 * 导入是用户触发的写操作，宁可少一条也要给出可读的计数。
 */
function parse(text) {
    const source = String(text === undefined || text === null ? '' : text).replace(/^\uFEFF/, '');
    const records = [];
    let fields = null;
    let i = 0;
    while (i < source.length) {
        const lt = source.indexOf('<', i);
        if (lt < 0) break;
        const gt = source.indexOf('>', lt + 1);
        if (gt < 0) break;
        const head = source.slice(lt + 1, gt).trim();
        const matched = TAG_RE.exec(head);
        if (!matched) {
            i = gt + 1;
            continue;
        }
        const name = matched[1].toUpperCase();
        let value = '';
        let next = gt + 1;
        if (matched[2] !== undefined) {
            const declared = parseInt(matched[2], 10) || 0;
            let end = Math.min(next + declared, source.length);
            value = source.slice(next, end);
            /* 长度字段与真实字符数不一致（GBK/UTF-8 字节数被当作字符数）时，
             * 这一截里会出现下一个标签的 '<'，以它为界重切。 */
            const cut = value.indexOf('<');
            if (cut >= 0) {
                value = value.slice(0, cut);
                end = next + cut;
            }
            next = end;
        }
        i = next;
        if (name === 'EOH') {
            fields = null;
            continue;
        }
        if (name === 'EOR') {
            if (fields && Object.keys(fields).length) records.push(fields);
            fields = null;
            continue;
        }
        if (matched[2] === undefined) continue;
        if (!fields) fields = {};
        if (fields[name] === undefined) fields[name] = String(value).trim();
    }
    if (fields && Object.keys(fields).length) records.push(fields);
    return records;
}

/** 单条记录 → qsos 行；缺呼号或缺日期时间算无效。 */
function toQso(fields, index) {
    const call = pick(fields, ALIASES.call).toUpperCase().replace(/\s+/g, '');
    if (!call) return {error: 'missingCall'};
    const ts = parseWhen(fields.QSO_DATE, fields.TIME_ON || fields.TIME_OFF);
    if (!ts) return {error: 'missingDate'};
    const freqKhz = toKhz(pick(fields, ALIASES.freq));
    const rawBand = pick(fields, ALIASES.band);
    const band = normalizeBand(rawBand) || (freqKhz ? bandOf(freqKhz) : '') || '';
    const grid = pick(fields, ALIASES.grid).toUpperCase();
    const coords = grid ? gridToLatLon(grid) : null;
    const mults = [fields.APP_N1MM_MULT1, fields.APP_N1MM_MULT2, fields.APP_N1MM_MULT3, fields.ISMULTIPLIER]
        .filter(value => truthy(value)).length;
    const run1run2 = String(fields.APP_N1MM_RUN1RUN2 || '').trim();
    const points = parseInt(pick(fields, ['APP_N1MM_POINTS', 'POINTS']), 10);
    const rawId = pick(fields, ['APP_N1MM_ID', 'ID']);
    return {
        qso: {
            type: 'qso',
            n1mmId: 'ADIF|' + (rawId || [call, ts, band, index].join('|')),
            ts,
            mycall: pick(fields, ALIASES.mycall).toUpperCase(),
            operator: pick(fields, ALIASES.operator).toUpperCase(),
            call,
            band,
            freqKhz,
            mode: pick(fields, ALIASES.mode).toUpperCase(),
            rstSnt: pick(fields, ALIASES.rstSnt),
            rstRcv: pick(fields, ALIASES.rstRcv),
            exchange: pick(fields, ALIASES.exchange),
            grid,
            country: pick(fields, ALIASES.country).toUpperCase(),
            continent: pick(fields, ALIASES.continent).toUpperCase(),
            zone: pick(fields, ALIASES.zone),
            points: Number.isFinite(points) ? points : 0,
            isMult: mults > 0,
            isRun: truthy(fields.APP_N1MM_ISRUNQSO) || run1run2 === '1' ? 1 : 0,
            isBusted: truthy(pick(fields, ['APP_N1MM_ISBUSTED', 'ISBUSTED'])) ? 1 : 0,
            contest: pick(fields, ALIASES.contest),
            radioNr: pick(fields, ALIASES.radioNr),
            stationName: pick(fields, ALIASES.stationName),
            lat: coords ? coords.lat : null,
            lon: coords ? coords.lon : null
        },
        minuteOnly: !hasSeconds(fields.TIME_ON || fields.TIME_OFF)
    };
}

/**
 * 第一步：校验体积、解析出待入库行。返回给 function 节点放进 msg 的状态，
 * 不产生任何写操作。
 */
function prepare(text, filename) {
    const body = String(text === undefined || text === null ? '' : text);
    const bytes = Buffer.byteLength(body, 'utf8');
    if (!body.trim()) return {ok: false, statusCode: 400, error: 'empty-file'};
    if (bytes > MAX_BYTES) {
        return {ok: false, statusCode: 413, error: 'file-too-large', limit: MAX_BYTES, size: bytes};
    }
    const fields = parse(body);
    if (fields.length > MAX_RECORDS) {
        return {ok: false, statusCode: 413, error: 'too-many-records', limit: MAX_RECORDS, size: fields.length};
    }
    const records = [];
    const reasons = {};
    fields.forEach((item, index) => {
        const built = toQso(item, index);
        if (built.error) {
            reasons[built.error] = (reasons[built.error] || 0) + 1;
            return;
        }
        records.push(built);
    });
    if (!records.length && !Object.keys(reasons).length) {
        return {ok: false, statusCode: 400, error: 'no-records'};
    }
    return {
        ok: true,
        filename: String(filename || ''),
        records,
        reasons,
        total: fields.length
    };
}

/**
 * 第二步：拿库里已有的真实行做去重，生成批量写入语句。
 * 重复只跳过并计数，绝不覆盖已有记录。
 */
function plan(rows, state) {
    const listed = Array.isArray(rows) ? rows : [];
    const seen = new Set();
    for (const row of listed) {
        const ts = String((row && row.timestamp) || '');
        if (ts.length < 16) continue;
        const call = String(row.call || '').toUpperCase();
        const band = String(row.band || '').toLowerCase();
        seen.add(signature(call, band, ts, false));
        seen.add(signature(call, band, ts, true));
    }

    const statements = [];
    let imported = 0;
    let duplicates = 0;
    const records = (state && state.records) || [];
    for (const item of records) {
        const qso = item.qso;
        const key = signature(qso.call, qso.band, qso.ts, item.minuteOnly);
        if (seen.has(key)) {
            duplicates += 1;
            continue;
        }
        seen.add(key);
        seen.add(signature(qso.call, qso.band, qso.ts, true));
        statements.push(storage.qso.upsert(qso));
        imported += 1;
    }

    const reasons = Object.assign({}, (state && state.reasons) || {});
    const invalid = Object.keys(reasons).reduce((sum, key) => sum + reasons[key], 0);
    return {
        sql: statements.join('\n'),
        summary: {
            ok: true,
            filename: (state && state.filename) || '',
            total: (state && state.total) || records.length,
            imported,
            duplicates,
            invalid,
            reasons
        }
    };
}

/** 库里已有行的签名查询（真实行，占位行没有明细不参与去重）。 */
function signatureQuery() {
    return storage.qso.signatureQuery();
}

module.exports = {
    MAX_BYTES,
    MAX_RECORDS,
    ALIASES,
    parse,
    parseWhen,
    toKhz,
    prepare,
    plan,
    signatureQuery
};
