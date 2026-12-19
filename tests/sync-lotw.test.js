'use strict';

/**
 * LoTW 内置签名上传（lib/sync/lotw.js + uploaders.pushLotw）的回归测试。
 *
 * 这里最有价值的一条是「反向验签」：把生成的 .tq8 再解析回 tSTATION/tCONTACT，
 * 按 LoTW 服务端的规则重建签名原文，然后用证书公钥验签。
 * 这正是 ARRL 那边做的事——只要它通过，签名字段顺序、日期时间形态、
 * 折行长度这些细节就都不可能是错的。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const forge = require('node-forge');

const lotw = require('../lib/sync/lotw.js');
const adif = require('../lib/sync/adif.js');
const uploaders = require('../lib/sync/uploaders.js');
const catalog = require('../public/shared/sync/catalog.js');

const OID = {call: '1.3.6.1.4.1.12348.1.1', start: '1.3.6.1.4.1.12348.1.2',
    end: '1.3.6.1.4.1.12348.1.3', dxcc: '1.3.6.1.4.1.12348.1.4'};

/* --------------------------------------------------------------- 测试用证书 */

function makeCert(opts) {
    const o = opts || {};
    const keys = forge.pki.rsa.generateKeyPair({bits: 1024, e: 0x10001});
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = '0102AB';
    cert.validity.notBefore = o.notBefore || new Date(Date.now() - 86400000);
    cert.validity.notAfter = o.notAfter || new Date(Date.now() + 30 * 86400000);
    const attrs = [
        {type: OID.call, value: o.callsign || 'BG7TVF', usage: 'printable'},
        {type: OID.dxcc, value: String(o.dxcc == null ? 242 : o.dxcc), usage: 'printable'},
        {type: OID.start, value: o.qsoStart || '2026-01-01 00:00:00', usage: 'printable'},
        {type: OID.end, value: o.qsoEnd || '2026-12-31 23:59:59', usage: 'printable'}
    ];
    cert.setSubject(attrs);
    cert.setIssuer(attrs);
    cert.sign(keys.privateKey, forge.md.sha1.create());
    const asn1 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert],
        o.passphrase === undefined ? 'secret' : o.passphrase, {friendlyName: 'lotw'});
    return Buffer.from(forge.asn1.toDer(asn1).getBytes(), 'binary');
}

function imported(p12, passphrase) {
    const got = lotw.importPkcs12(p12, passphrase);
    assert.equal(got.ok, true, got.error);
    return got;
}

const ROWS = [
    {id: 11, call: 'ja1abc', band: '20m', mode: 'FT8', freq_khz: 14074,
        timestamp: '2026-03-04 12:34:56', exchange_sent: '599', exchange_rcvd: '599'},
    {id: 12, call: 'dl5xyz', band: '40m', mode: 'SSB', freq_khz: 7090,
        timestamp: '2026-03-05T01:02:00Z', submode: 'usb'}
];

function stationOf(over) {
    return Object.assign({callsign: 'BG7TVF', dxcc: 242, gridsquare: 'OK23', cqz: 24, ituz: 44}, over || {});
}

function contextOf(cert, values, secrets) {
    return {
        target: {values: values || {}, endpoint: cert ? lotw.UPLOAD_URL : ''},
        secrets: secrets || (cert ? {cert: cert.certPem + cert.keyPem} : {}),
        settings: {myCall: 'BG7TVF', grid: 'OK23'},
        adifLib: adif,
        adif: {gridsquare: 'OK23', stationCallsign: 'BG7TVF', operator: 'BG7TVF'}
    };
}

/* ------------------------------------------------------------------- 证书导入 */

test('lotw: 导入 .p12 能取回证书、私钥和 ARRL 私有 OID', () => {
    const info = imported(makeCert({}), 'secret');
    assert.match(info.certPem, /-----BEGIN CERTIFICATE-----/);
    assert.match(info.keyPem, /-----BEGIN RSA PRIVATE KEY-----/);
    assert.equal(info.callsign, 'BG7TVF');
    assert.equal(info.dxcc, 242);
    assert.equal(info.qsoStart, '2026-01-01 00:00:00');
    assert.equal(info.bits, 1024);
    assert.match(info.serial, /0102AB/);
});

test('lotw: 口令错误时报可执行的中文错误，不抛异常', () => {
    const got = lotw.importPkcs12(makeCert({passphrase: 'right'}), 'wrong');
    assert.equal(got.ok, false);
    assert.match(got.error, /口令/);
    assert.equal(lotw.importPkcs12(Buffer.alloc(0), '').ok, false);
    assert.equal(lotw.importPkcs12(Buffer.from('not-a-p12'), '').ok, false);
});

test('lotw: 无口令导出的证书也能导入（Wavelog 推荐的做法）', () => {
    const info = imported(makeCert({passphrase: ''}), '');
    assert.equal(info.callsign, 'BG7TVF');
});

test('lotw: PEM 束回读与证书可用性判定（过期要挡住）', () => {
    const info = imported(makeCert({}), 'secret');
    const back = lotw.fromPemBundle(info.certPem + info.keyPem);
    assert.ok(back);
    assert.equal(back.callsign, 'BG7TVF');
    assert.equal(lotw.certUsable(back).usable, true);
    assert.equal(lotw.certUsable({}).usable, false);
    const stale = lotw.fromPemBundle('junk');
    assert.equal(stale, null);
    const expired = imported(makeCert({
        notBefore: new Date(Date.now() - 400 * 86400000),
        notAfter: new Date(Date.now() - 5 * 86400000)
    }), 'secret');
    const verdict = lotw.certUsable(expired);
    assert.equal(verdict.usable, false);
    assert.match(verdict.reason, /过期/);
});

/* ------------------------------------------------------------------ 签名原文 */

test('lotw: 签名原文按 LoTW 的字段顺序拼接并整体大写', () => {
    const station = lotw.stationFields(stationOf({dxcc: 6, state: 'Guangxi', county: "Xing'an"}));
    assert.equal(station.US_STATE, 'GUANGXI');
    assert.equal(station.US_COUNTY, "XING'AN");
    const contact = lotw.contactFields(ROWS[0], adif, {});
    assert.equal(contact.CALL, 'JA1ABC');
    assert.equal(contact.BAND, '20M');
    assert.equal(contact.QSO_DATE, '2026-03-04');
    assert.equal(contact.QSO_TIME, '12:34:56Z');
    assert.equal(contact.FREQ, '14.074');
    const plain = lotw.signString(station, contact);
    assert.ok(plain.length > 0);
    assert.equal(plain, plain.toUpperCase());
    assert.equal(plain.indexOf('GUANGXI') < plain.indexOf('20M'), true);
    // 空值跳过：没填 IOTA/卫星就不该出现在原文里
    assert.equal(plain.includes('IOTA'), false);
});

test('lotw: DXCC 决定州/县写进哪个字段（照 Wavelog 的映射）', () => {
    assert.equal(lotw.stationFields(stationOf({dxcc: 6, state: 'California'})).US_STATE, 'CALIFORNIA');
    assert.equal(lotw.stationFields(stationOf({dxcc: 1, state: 'Ontario'})).CA_PROVINCE, 'ONTARIO');
    assert.equal(lotw.stationFields(stationOf({dxcc: 318, state: 'Guangxi'})).CN_PROVINCE, 'GUANGXI');
    assert.equal(lotw.stationFields(stationOf({dxcc: 150, state: 'Victoria'})).AU_STATE, 'VICTORIA');
    assert.equal(lotw.stationFields(stationOf({dxcc: 339, state: 'Tokyo', county: 'Shinjuku'})).JA_PREFECTURE, 'TOKYO');
    assert.equal(lotw.stationFields(stationOf({dxcc: 339, state: 'Tokyo', county: 'Shinjuku'})).JA_CITY_GUN_KU, 'SHINJUKU');
    assert.equal(lotw.stationFields(stationOf({dxcc: 5, state: 'Uusimaa'})).FI_KUNTA, 'UUSIMAA');
    assert.equal(lotw.stationFields(stationOf({dxcc: 54, state: 'Moskva'})).RU_OBLAST, 'MOSKVA');
    // 中国不需要州字段以外的东西；DXCC 不匹配时 state 不应落到 US_STATE
    assert.equal(lotw.stationFields(stationOf({dxcc: 242, state: 'Guangxi'})).US_STATE, undefined);
});

test('lotw: SSB 的 MODE 直接写成 USB/LSB（LoTW 不认 ADIF 3 的 SUBMODE）', () => {
    const got = lotw.contactFields(ROWS[1], adif, {});
    // 40m 的 SSB 按边带规则是 LSB；LoTW 侧没有 SUBMODE 字段，必须展开成 MODE
    assert.equal(got.MODE, 'LSB');
    assert.equal(got.BAND, '40M');
    assert.equal(got.FREQ_RX, undefined);
    assert.equal(got.FREQ, '7.09');
});

test('lotw: 签名 = 裸 RSA PKCS#1 v1.5 over SHA-1，1024 位密钥折行后声明长度 175', () => {
    const info = imported(makeCert({}), 'secret');
    const plain = lotw.signString(lotw.stationFields(stationOf()), lotw.contactFields(ROWS[0], adif, {}));
    const sig = lotw.signOne(info.keyPem, plain);
    assert.equal(Buffer.from(sig.b64, 'base64').length, 128);
    assert.equal(sig.b64.length, 172);
    assert.equal(sig.declared, 175);
    assert.equal(sig.folded.split('\n').length - 1, 3);
    for (const line of sig.folded.split('\n').slice(0, -1)) assert.ok(line.length <= 64);
    // 用证书公钥验回（服务端做的就是这件事）
    const pub = crypto.createPublicKey(info.certPem);
    assert.equal(crypto.createVerify('RSA-SHA1').update(plain, 'utf8')
        .verify(pub, Buffer.from(sig.b64, 'base64')), true);
    assert.equal(crypto.createVerify('RSA-SHA1').update(plain + 'X', 'utf8')
        .verify(pub, Buffer.from(sig.b64, 'base64')), false);
});

/* ---------------------------------------------------------------------- TQ8 */

/**
 * 按声明长度切分的 ADIF 解析器（签名是折行的多行值，用「读到行尾」的土办法必然截断）。
 * LoTW 服务端就是这么读的，所以测试必须这么解析。
 */
function parseTq8(text) {
    const records = [];
    let cur = null;
    let i = 0;
    while (i < text.length) {
        if (text[i] !== '<') { i++; continue; }
        const close = text.indexOf('>', i);
        if (close < 0) break;
        const tag = /^([A-Za-z_0-9.]+):(\d+)(?::\d+)?$/.exec(text.slice(i + 1, close));
        if (tag) {
            if (!cur) cur = {};
            const len = Number(tag[2]);
            cur[tag[1].toUpperCase()] = text.slice(close + 1, close + 1 + len);
            i = close + 1 + len;
        } else {
            if (/^eor$/i.test(text.slice(i + 1, close).trim()) && cur) {
                records.push(cur);
                cur = null;
            }
            i = close + 1;
        }
    }
    if (cur && cur.REC_TYPE) records.push(cur);
    return records;
}

test('lotw: TQ8 结构与 Wavelog 模板逐字节对齐（IDENT 长度、tCERT、tSTATION、tCONTACT）', () => {
    const info = imported(makeCert({}), 'secret');
    const built = lotw.buildBatch({
        cert: info, station: stationOf(), rows: ROWS, adifLib: adif, adifOpts: {}
    });
    const tq8 = built.tq8;
    assert.equal(built.contacts.length, 2);
    assert.equal(tq8.startsWith('<TQSL_IDENT:54>' + lotw.TQSL_IDENT + '\n'), true);
    assert.equal(lotw.TQSL_IDENT.length, 54);
    assert.match(tq8, /<Rec_Type:5>tCERT/);
    assert.match(tq8, /<CERT_UID:1>1/);
    assert.match(tq8, /<Rec_Type:8>tSTATION/);
    assert.match(tq8, /<Rec_Type:8>tCONTACT/);
    assert.match(tq8, /<SIGN_LOTW_V2\.0:175:6>/);
    // 证书体不含 PEM 头
    assert.equal(tq8.includes('-----BEGIN CERTIFICATE-----'), false);
    assert.match(tq8, /<CERTIFICATE:\d+>/);
});

test('lotw: 每个 ADIF 字段声明的字节长度都等于实际值（LoTW 按长度切分）', () => {
    const info = imported(makeCert({}), 'secret');
    const built = lotw.buildBatch({cert: info, station: stationOf(), rows: ROWS, adifLib: adif, adifOpts: {}});
    const re = /<([A-Za-z_0-9.]+):(\d+)(?::\d+)?>/g;
    let m;
    let checked = 0;
    while ((m = re.exec(built.tq8))) {
        const start = m.index + m[0].length;
        const value = built.tq8.slice(start, start + Number(m[2]));
        assert.equal(Buffer.byteLength(value, 'utf8'), Number(m[2]), '字段 ' + m[1] + ' 长度不符');
        checked++;
    }
    assert.ok(checked > 20, '至少核对 20 个字段，实际 ' + checked);
});

test('lotw: 文件里的日期时间是 ADIF 形态，签名用的是 canonical 形态', () => {
    const info = imported(makeCert({}), 'secret');
    const built = lotw.buildBatch({cert: info, station: stationOf(), rows: ROWS, adifLib: adif, adifOpts: {}});
    const records = parseTq8(built.tq8);
    const contact = records.find(r => r.REC_TYPE === 'tCONTACT');
    assert.equal(contact.QSO_DATE, '20260304');
    assert.equal(contact.QSO_TIME, '12:34:56');
    assert.ok(built.contacts[0].signString.includes('2026-03-04'));
    assert.ok(built.contacts[0].signString.includes('12:34:56Z'));
});

test('lotw: 反向验签——从 .tq8 重建原文并公钥验签通过（等价于 LoTW 服务端的校验）', () => {
    const info = imported(makeCert({}), 'secret');
    const station = stationOf({dxcc: 6, state: 'California', county: 'Los Angeles'});
    const built = lotw.buildBatch({cert: info, station, rows: ROWS, adifLib: adif, adifOpts: {}});
    const records = parseTq8(built.tq8);
    const tStation = records.find(r => r.REC_TYPE === 'tSTATION');
    assert.ok(tStation);
    assert.equal(tStation.CALL, 'BG7TVF');
    assert.equal(tStation.US_STATE, 'CALIFORNIA');
    const pub = crypto.createPublicKey(info.certPem);
    const contacts = records.filter(r => r.REC_TYPE === 'tCONTACT');
    assert.equal(contacts.length, ROWS.length);
    for (const rec of contacts) {
        // 服务端只认它自己那张字段表，按字母序从文件里重建原文
        let plain = '';
        for (const key of lotw.STATION_FIELDS) plain += tStation[key] || '';
        for (const key of lotw.CONTACT_FIELDS) {
            let value = rec[key] || '';
            if (key === 'QSO_DATE' && value) value = value.slice(0, 4) + '-' + value.slice(4, 6) + '-' + value.slice(6, 8);
            if (key === 'QSO_TIME' && value) value = value + 'Z';
            plain += value;
        }
        plain = plain.toUpperCase();
        const folded = rec['SIGN_LOTW_V2.0'];
        assert.ok(folded, '缺少签名字段');
        const declared = Number(/<SIGN_LOTW_V2\.0:(\d+):/.exec(built.tq8)[1]);
        const b64 = folded.replace(/\n/g, '');
        // 声明长度必须等于折行后的实际字节数（少一个换行 LoTW 就切错记录）
        assert.equal(folded.length, declared);
        assert.equal(lotw.foldedLength(b64), declared);
        assert.equal(crypto.createVerify('RSA-SHA1').update(plain, 'utf8')
            .verify(pub, Buffer.from(b64, 'base64')), true);
        // SIGNDATA 必须与重建出的原文逐字节一致
        assert.equal(rec.SIGNDATA, plain);
    }
});

test('lotw: 缺关键字段的 QSO 不进签名包，但会回报跳过原因', () => {
    const info = imported(makeCert({}), 'secret');
    const broken = [{id: 99, call: '', band: '20m', mode: 'FT8', freq_khz: 14074, timestamp: '2026-03-04T12:00:00Z'}];
    const built = lotw.buildBatch({cert: info, station: stationOf(), rows: broken, adifLib: adif, adifOpts: {}});
    assert.equal(built.contacts.length, 0);
    assert.equal(built.errors.length, 1);
    assert.match(built.errors[0].error, /呼号/);
});

/* ------------------------------------------------------------------ 响应解析 */

test('lotw: 回执解析——只有 .UPL. accepted 才算成功，200 本身不算', () => {
    const ok = lotw.parseResponse({text: '<html><!-- .UPL. accepted --></html>'});
    assert.equal(ok.accepted, true);
    const bad = lotw.parseResponse({text: '<!-- .UPL. rejected --> <!-- .UPLMESSAGE. QSOs outside date range -->'});
    assert.equal(bad.accepted, false);
    assert.equal(bad.rejected, true);
    assert.match(bad.message, /outside date range/);
    const none = lotw.parseResponse({text: '<html>Rate limited. Please try again later.</html>'});
    assert.equal(none.accepted, false);
    assert.equal(none.status, '');
    assert.match(none.message, /try again later/i);
});

/* ---------------------------------------------------------------- 上传器行为 */

test('pushLotw: 没有证书就整平台熔断，绝不静默跳过', async () => {
    const got = await uploaders.lotw.push(contextOf(null), ROWS);
    assert.ok(got.block);
    assert.match(got.block.reason, /证书/);
    for (const item of got.results) assert.equal(item.status, 'failed');
});

test('pushLotw: 过期证书熔断并说明原因', async () => {
    const expired = imported(makeCert({
        notBefore: new Date(Date.now() - 400 * 86400000),
        notAfter: new Date(Date.now() - 5 * 86400000)
    }), 'secret');
    const ctx = contextOf(expired);
    const got = await uploaders.lotw.push(ctx, ROWS);
    assert.ok(got.block);
    assert.match(got.block.reason, /过期/);
});

test('pushLotw: URL 填 “-” 时不外发（仍可离线导出 .tq8）', async () => {
    const info = imported(makeCert({}), 'secret');
    const ctx = contextOf(info);
    ctx.target.values.url = '-';
    const got = await uploaders.lotw.push(ctx, ROWS);
    assert.equal(got.block, null);
    assert.equal(got.results[0].status, 'skipped');
    const file = uploaders.lotw.tq8(ctx, ROWS);
    assert.match(file.tq8, /<SIGN_LOTW_V2\.0:175:6>/);
    assert.equal(file.signed, 2);
});

test('pushLotw: accepted 才标 ok 并把 UPLMESSAGE 作为 note 交上层留痕', async () => {
    const info = imported(makeCert({}), 'secret');
    const ctx = contextOf(info);
    let seen = null;
    const real = lotw.upload;
    lotw.upload = async o => {
        seen = o;
        return {ok: true, accepted: true, status: 200, message: '3 QSO(s) accepted', error: ''};
    };
    try {
        const got = await uploaders.lotw.push(ctx, ROWS);
        assert.equal(got.block, null);
        assert.equal(got.note, '3 QSO(s) accepted');
        assert.deepEqual(got.results.map(r => r.status), ['ok', 'ok']);
        assert.equal(got.results[0].error, '');
        assert.ok(seen.tq8.includes('<Rec_Type:8>tCONTACT'));
        assert.equal(seen.callsign, 'BG7TVF');
    } finally {
        lotw.upload = real;
    }
});

test('pushLotw: rejected 整批 failed（不学 Wavelog 假装成功），证书类问题才熔断', async () => {
    const info = imported(makeCert({}), 'secret');
    const ctx = contextOf(info);
    const real = lotw.upload;
    try {
        lotw.upload = async () => ({
            ok: false, rejected: true, accepted: false, status: 200,
            message: '1 QSO outside your certificate date range', error: 'rejected: outside date range'
        });
        const got = await uploaders.lotw.push(ctx, ROWS);
        assert.equal(got.block, null);
        assert.equal(got.results[0].status, 'failed');
        assert.match(got.results[0].error, /outside your certificate date range/);

        lotw.upload = async () => ({
            ok: false, rejected: true, accepted: false, status: 200,
            message: 'Upload denied: certificate not found for callsign', error: 'rejected'
        });
        const blocked = await uploaders.lotw.push(ctx, ROWS);
        assert.ok(blocked.block);
        assert.match(blocked.block.reason, /证书/);

        lotw.upload = async () => ({ok: false, accepted: false, rejected: false, retry: true, error: 'network down'});
        const down = await uploaders.lotw.push(ctx, ROWS);
        assert.equal(down.block, null);
        assert.equal(down.results[0].status, 'failed');
        assert.match(down.results[0].error, /未收到回执/);
    } finally {
        lotw.upload = real;
    }
});

/* ---------------------------------------------------------------- 目录与门面 */

test('catalog: LoTW 不再是 exportOnly，证书 + CQ/ITU 分区是必填', () => {
    const p = catalog.byId('lotw');
    assert.equal(p.exportOnly, undefined);
    assert.equal(p.signed, true);
    assert.equal(p.realtime, false);
    assert.ok(catalog.secretKeys('lotw').includes('cert'));
    const target = catalog.defaultTarget('lotw');
    assert.equal(target.values.url, 'https://lotw.arrl.org/lotw/upload');
    target.enabled = true;
    /* 呼号与 DXCC 从证书读、网格继承台站设置，不再有这三个手填字段。 */
    assert.equal(target.values.callsign, undefined);
    assert.equal(target.values.dxcc, undefined);
    assert.equal(target.values.gridsquare, undefined);
    target.values.cqz = '24';
    target.values.ituz = '44';
    const doc = {global: {enabled: true}, targets: {lotw: target}};
    assert.equal(catalog.readiness(doc, {}, 'lotw').reason, 'credentials');
    assert.equal(catalog.readiness(doc, {lotw: {cert: 'PEM'}}, 'lotw').ready, true);
    const noZones = catalog.mergeTarget('lotw', {values: {cqz: '', ituz: ''}}, catalog.defaultTarget('lotw'));
    noZones.enabled = true;
    const noZonesDoc = {global: {enabled: true}, targets: {lotw: noZones}};
    const missing = catalog.readiness(noZonesDoc, {lotw: {cert: 'PEM'}}, 'lotw');
    assert.equal(missing.ready, false);
    assert.equal(missing.reason, 'credentials');
    assert.equal(missing.detail, 'CQ zone');
    const described = catalog.describe(doc, {lotw: {cert: 'x'}}, {});
    const view = described.find(x => x.id === 'lotw');
    assert.equal(view.signed, true);
    assert.equal(view.caps.batch, true);
    assert.equal(view.caps.realtime, false);
    assert.equal(view.caps.export, true);
    // 证书是 secret：值永远不回传，只回 configured
    const certField = view.fields.find(f => f.key === 'cert');
    assert.equal(certField.secret, true);
    assert.equal(certField.configured, true);
    assert.equal(certField.value, '');
});

test('engine: dispatch 把 note 透出给上层（system_events 才留得住整批回执）', async () => {
    // dispatch 需要真实网络，这里只核对字段透传路径存在。
    const src = require('node:fs').readFileSync(require.resolve('../lib/sync/engine.js'), 'utf8');
    assert.match(src, /note: String\(\(pushed && pushed\.note\)/);
});
