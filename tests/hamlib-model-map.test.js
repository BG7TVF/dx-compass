'use strict';

/**
 * C1 门禁：型号表里的 Hamlib 编号 / 后端名必须逐条能在实测清单里找到。
 *
 * 背景（docs/device-field-matrix.md §12.1 #8、docs/dev-sop.md 总原则 2「禁止凭印象」）：
 * rotator-models.js 原先登记的 `g-2800dxa → 20002`、`g-5500 → 20001` 是凭型号名造的编号，
 * 测试服 Hamlib 4.3.1 实测 `rotctl -m 20001/20002` 均返回
 * `Unknown rot num ..., or initialization error.`，即这两个 daemonHint 一执行就失败。
 *
 * 本文件把「编号必须有出处」变成断言：出处是测试服上
 * `rotctl -l` / `ampctl -l` / `rotctl -vvvvv -m N` 的原样输出，已存档为
 * tests/fixtures/hamlib-4.3.1-*.txt，任何新登记的编号不在清单里就直接红。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const rotatorModels = require('../lib/devices/rotator-models.js');
const ampModels = require('../lib/devices/amp-models.js');
const vendor = require('../lib/devices/custom/vendor.js');

const FIX = dir => path.join(__dirname, 'fixtures', dir);

/** 解析 `rotctl -l` / `ampctl -l` 的原样输出：编号 → {mfg, model, status, macro}。 */
function parseList(file) {
    const out = new Map();
    for (const line of fs.readFileSync(FIX(file), 'utf8').split(/\r?\n/)) {
        const m = /^\s*(\d+)\s+(\S+)\s+(.+?)\s+(\S{8,})\s+(\w+)\s+(\w+)\s*$/.exec(line);
        if (!m) continue;
        out.set(Number(m[1]), {mfg: m[2], model: m[3], status: m[5], macro: m[6]});
    }
    return out;
}

/** 解析后端归属表：编号 → {line, backend, probe}。 */
function parseBackends(file) {
    const out = new Map();
    for (const line of fs.readFileSync(FIX(file), 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        const [id, row, backend, probe] = line.split('|');
        if (/^\d+$/.test(id)) {
            out.set(Number(id), {row, backend, probe});
        }
    }
    return out;
}

const ROT = parseList('hamlib-4.3.1-rotctl-list.txt');
const AMP = parseList('hamlib-4.3.1-ampctl-list.txt');
const ROT_BACKENDS = parseBackends('hamlib-4.3.1-rot-backends.txt');

/* ------------------------------------------------------------ 实测清单本身 */

test('Hamlib 4.3.1 实测清单已存档且条目数固定（编号出处必须来自真机）', () => {
    // 测试服 `rotctl -l | wc -l` = 47（1 行表头 + 46 个型号）。
    assert.equal(ROT.size, 46, 'rotctl -l 型号数与存档不符');
    // `ampctl -l` 全表只有 Dummy / NET ampctl / KPA1500 三条。
    assert.deepEqual([...AMP.keys()].sort((a, b) => a - b), [1, 2, 201]);
    // 4.3.1 的 Yaesu 旋转器后端只有 gs232a 一族，没有 G-2800/G-5500 专属编号。
    assert.equal(ROT.has(20001), false);
    assert.equal(ROT.has(20002), false);
    assert.equal([...ROT.values()].some(item => /expert/i.test(item.model)), false,
        'amp 侧 Expert 后端并不存在，rot 清单里也不该出现');
});

/* ------------------------------------------------ 旋转器型号表 ↔ 实测清单 */

/** 展开成 [{brand, model, hamlib_model, hamlib_backend}]，只取登记了编号的。 */
function mappedRotators() {
    const out = [];
    for (const brand of rotatorModels.catalog().brands) {
        for (const model of brand.models) {
            if (model.hamlib_model !== undefined) {
                out.push({brand: brand.id, model: model.id, ...model});
            }
        }
    }
    return out;
}

test('旋转器型号表每个 hamlib_model 都在实测清单里，且后端名与实测一致', () => {
    const rows = mappedRotators();
    // 601/602/603/606/606/602 + 405/1001/1701/1703/901/404 = 12 条有编号。
    assert.equal(rows.length, 12);
    for (const row of rows) {
        const listed = ROT.get(row.hamlib_model);
        assert.ok(listed, `${row.brand}/${row.model} 的编号 ${row.hamlib_model} 不在 rotctl -l 里`);
        const measured = ROT_BACKENDS.get(row.hamlib_model);
        assert.ok(measured, `${row.hamlib_model} 缺后端归属实测行`);
        assert.equal(row.hamlib_backend, measured.backend,
            `${row.brand}/${row.model} 后端名与实测不符（实测 ${measured.backend}）`);
    }
});

test('无实测后端的型号一律不登记编号（宁缺勿错，不代出跑不通的命令行）', () => {
    const byId = new Map();
    for (const brand of rotatorModels.catalog().brands) {
        for (const model of brand.models) byId.set(`${brand.id}/${model.id}`, model);
    }
    // 2026-12-16 实测：Hamlib 4.3.1 无 G-5500 / HAM IV / T2X 后端。
    for (const id of ['yaesu/g-5500', 'hygain/ham-iv', 'hygain/t2x']) {
        assert.ok(byId.has(id), `${id} 不应从型号表里删掉`);
        assert.equal(byId.get(id).hamlib_model, undefined, `${id} 登记了没有出处的 hamlib 编号`);
        assert.equal(byId.get(id).support_level, 'unverified', `${id} 未降为 unverified`);
    }
});

test('型号表生成的 rotctld 启动命令里的编号全部可被 rotctl 接受', () => {
    for (const row of mappedRotators()) {
        const hint = vendor.daemonHint('rotator', row, '/dev/ttyUSB0');
        const match = /rotctld -m (\d+) -r (\S+) -t 4533$/.exec(hint);
        assert.ok(match, `${row.brand}/${row.model} 的提示语格式异常：${hint}`);
        assert.ok(ROT.has(Number(match[1])), `提示语指向不存在的编号：${hint}`);
    }
    // 没有编号的型号不该产出行（否则等于让用户执行一条必然失败的命令）。
    assert.equal(vendor.daemonHint('rotator', {support_level: 'unverified'}, 'COM5'), '');
});

/* ------------------------------------------------------------ 功放侧实测 */

test('ampctld 代理清单只登记 ampctl -l 里真有的编号，Expert 三型改记为无后端', () => {
    const proxy = vendor.catalog().amp_proxy;
    assert.equal(proxy.daemon, 'ampctld');
    assert.equal(proxy.port, 4531);
    for (const item of proxy.models) {
        assert.ok(AMP.has(item.hamlib_model),
            `amp_proxy 登记的 ${item.name}（${item.hamlib_model}）不在 ampctl -l 里`);
    }
    // 实测 4.3.1 的 ampctl 全表没有 SPE Expert 后端 → 只能出现在 no_backend。
    const noBackend = proxy.no_backend.map(item => item.model);
    assert.deepEqual(noBackend, ['expert-13k', 'expert-15k', 'expert-2k']);
    for (const item of proxy.models) {
        assert.equal(noBackend.includes(item.model), false, `${item.model} 同时出现在两个清单里`);
    }
    // 功放型号表本身不硬编码 hamlib 编号（避免再次出现凭印象填号）。
    for (const brand of ampModels.catalog().brands) {
        for (const model of brand.models) {
            assert.equal(model.hamlib_model, undefined,
                `${brand.id}/${model.id} 的编号没有 ampctl -l 出处`);
        }
    }
});

/* --------------------------------------------- 快照下发条目 ↔ 实测清单对账 */

test('快照 vendor.entries 每一条都能在实测清单里找到，且不再只有 5 条', () => {
    const entries = vendor.catalog().entries;
    assert.equal(entries.length, 12);
    for (const entry of entries) {
        assert.equal(entry.kind, 'rotator');
        // entries 里 `model` 必须是本平台型号 id、`hamlib_model` 才是 Hamlib 编号
        // （此前 hamlibOf 返回的 `model` 会把型号 id 覆盖掉，C1 一并修）。
        assert.equal(typeof entry.model, 'string', `下发条目丢了本平台型号 id：${JSON.stringify(entry)}`);
        assert.ok(ROT.has(entry.hamlib_model), `下发条目 ${entry.brand}/${entry.model} 无实测出处`);
        assert.ok(['official', 'community', 'hamlib', 'unverified'].includes(entry.support_level));
    }
    // 旧实现只有 5 条（其中 2 条编号不存在）；C1 补映射后应覆盖到全部有后端的型号。
    assert.ok(entries.length > 5);
});
