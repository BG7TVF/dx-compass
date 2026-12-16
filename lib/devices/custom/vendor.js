'use strict';

/**
 * 原厂型号目录的接入元数据（§4A.4、§4.4）。
 *
 * `support_level` 只做内部标记与测试断言：界面不显示徽标、不加「未验证」提示
 * （决议 12）；型号进了下拉就按可用对待，控制面板照常下发（决议 13）。
 *
 * Hamlib 编号是对外稳定承诺，可以长期存库；后端目录名只作提示文本，不参与校验。
 */

const ampModels = require('../amp-models.js');
const rotatorModels = require('../rotator-models.js');
const switchModels = require('../switch-models.js');

const SUPPORT_LEVELS = ['official', 'community', 'hamlib', 'unverified'];
/** 固定端口口径（§4A.4）：rigctld 4532 / rotctld 4533 / ampctld 4531。 */
const DAEMON_PORTS = {rigctld: 4532, rotctld: 4533, ampctld: 4531};

function text(value) {
    return String(value === undefined || value === null ? '' : value).trim();
}

function levelOf(definition) {
    const raw = text(definition && definition.support_level).toLowerCase();
    return SUPPORT_LEVELS.includes(raw) ? raw : 'official';
}

/**
 * 代理商型号的元数据：编号 + 后端 + 物理层。
 *
 * 键名一律带 `hamlib_` 前缀：早先这里叫 `model`，与 entries() 里「本平台型号 id」
 * 同名，`Object.assign` 一拼就把 `model: 'g-800dxa'` 覆盖成了 `model: 601`，
 * 下发到快照后前端再也对不回型号表（C1 一并修掉）。
 */
function hamlibOf(definition) {
    if (!definition || definition.hamlib_model === undefined) return null;
    return {
        hamlib_model: Number(definition.hamlib_model),
        hamlib_backend: text(definition.hamlib_backend),
        link_access: text(definition.link_access) || 'tcp'
    };
}

/** 代理型号的启动命令示例：本平台不代管 rotctld / ampctld（§4A.4）。 */
function daemonHint(kind, definition, serialPath) {
    const meta = hamlibOf(definition);
    if (!meta) return '';
    const binary = kind === 'amp' ? 'ampctld' : 'rotctld';
    const device = kind === 'amp' ? '/dev/ttyUSB0' : (serialPath || 'COM5');
    return binary + ' -m ' + meta.hamlib_model + ' -r ' + device + ' -t ' + DAEMON_PORTS[binary];
}

/** 供快照与测试使用的扁平清单。 */
function entries() {
    const out = [];
    for (const brand of (rotatorModels.catalog().brands || [])) {
        for (const model of brand.models || []) {
            if (model.hamlib_model === undefined) continue;
            out.push(Object.assign({
                kind: 'rotator', brand: brand.id, model: model.id, name: model.name,
                support_level: levelOf(model)
            }, hamlibOf(model)));
        }
    }
    for (const brand of (ampModels.catalog().brands || [])) {
        for (const model of brand.models || []) {
            if (model.hamlib_model === undefined) continue;
            out.push(Object.assign({
                kind: 'amp', brand: brand.id, model: model.id, name: model.name,
                support_level: levelOf(model)
            }, hamlibOf(model)));
        }
    }
    return out;
}

function catalog() {
    return {
        levels: SUPPORT_LEVELS.slice(),
        daemon_ports: Object.assign({}, DAEMON_PORTS),
        entries: entries(),
        /* 功放代理：编号同样以实测为准（C1，2026-12-16，测试服 Hamlib 4.3.1 `ampctl -l`
         * 共 3 条：1 Dummy / 2 NET ampctl / 201 Elecraft KPA1500，见
         * tests/fixtures/hamlib-4.3.1-ampctl-list.txt）。
         * 原稿登记的 SPE Expert 1.3K-FA / 1.5K-FA / 2K-FA 在 4.3.1 的 ampctl 清单里
         * **没有任何后端条目**（`ampctl -l` 全表已核对，Expert 需厂家自己的软件），
         * 属于凭印象填写，已撤下；本平台不再对外声称这三型可经 ampctld 代理。 */
        amp_proxy: {
            daemon: 'ampctld',
            port: DAEMON_PORTS.ampctld,
            /* 守护进程名与固定端口保留；型号清单只留实测存在的编号，
             * Expert 三型改记为「无 hamlib 后端」而不是删掉，界面上要能解释为什么没有代理提示。 */
            models: [
                {brand: 'elecraft', model: 'kpa1500', name: 'KPA1500',
                    hamlib_model: 201, hamlib_backend: 'kpa1500'}
            ],
            no_backend: [
                {brand: 'spe', model: 'expert-13k', name: 'Expert 1.3K-FA'},
                {brand: 'spe', model: 'expert-15k', name: 'Expert 1.5K-FA'},
                {brand: 'spe', model: 'expert-2k', name: 'Expert 2K-FA'}
            ],
            note: 'dev.config.hamlibAmpNote'
        },
        // 切换器/矩阵没有 Hamlib 后端（§4A.1），这里只回一个空清单明确表态。
        switches: []
    };
}

module.exports = {
    SUPPORT_LEVELS,
    DAEMON_PORTS,
    levelOf,
    hamlibOf,
    daemonHint,
    entries,
    catalog,
    // 让调用方不必再各自 require 三张表。
    models: {amp: ampModels, rotator: rotatorModels, switch: switchModels}
};
