/**
 * public/shared/field-table-render.mjs — 设备表单 config 区「按服务端字段表渲染」的唯一入口。
 *
 * 为什么要有这个模块（docs/device-field-matrix.md §1.4 / D1）：
 * 改造前 `devices-page.mjs` 的 `configFieldsHtml` 按 12 个类型各写一段 HTML 字面量，
 * 于是 maxlength / min / max / options 这些取值域在页面里存了第二份，必然与
 * `lib/devices/field-tables.js` 漂移。本模块把「一格怎么变成 HTML」收成一处，
 * 取值域全部从行里读，页面不再自持任何数字。
 *
 * 硬约束（门禁 T18 静态扫描）：
 *  - 纯函数：不碰 DOM，源码内不得出现 document. / querySelector / window. / style= / <style；
 *  - 不 import i18n，翻译与转义由 ctx 注入，因此 node --test 可直接调用它断言真实产物；
 *  - 不得自持任何数字型取值域（maxlength/min/max/step 一律来自 row，缺失就不产出该属性）。
 *
 * ctx 契约：
 *  t(key, params)      翻译函数（缺键时由实现自行回退，本模块不兜文案）
 *  esc(value)          HTML 转义
 *  values              { [row.key]: 回显值 }，普通对象
 *  options             { [row.optionsFrom]: [{value,label}], devices: [{id,name,...}] }
 *  widgets             { [row.widget]: 已渲染好的 HTML 片段 }
 *  activeKeys          Set<string>|null —— 非 null 时只渲染表内命中的键（原厂类型由型号表给）；
 *                      null 表示调用方没有解析出型号表，此时 submit==='vendor-field' 的格一律不产出，
 *                      界面不许凭表凭空造控件。
 *  requiredKeys        Set<string> —— 型号表标了必填的键，与 row.required 取并集
 *  defaults            { [row.key]: 型号表声明的默认值 } —— 只用于 submit==='vendor-field' 的格回显；
 *                      row.display 是「该键的通用默认」，与各型号声明的端口默认（4533/8001/10001…）不同，
 *                      原厂格必须用型号表那份，否则会预填错端口。
 *  labelOverrides      { [row.key]: i18n 键 } —— §6 标签域隔离：同一 host/port 键在
 *                      rotctld 与 mqtt 下要用不同标签，真值是已解析出的协议，由调用方算好传入。
 *  manual              boolean —— 对应现有 is-manual 语义，仅 text/password/url/textarea 加类
 *  containerId         容器 id，默认 'devConfigFields'（切换器/矩阵沿用 'devSwitchConfigFields'）
 *  prefix / suffix     容器内的组合件（品牌/型号/协议选择器、只读提示段落），原样拼进容器
 *  literals            { [row.key]: 原样文本 } —— 非 i18n 的提示文本（现存两处 JSON 格式示例）
 */

const MANUAL_INPUTS = ['text', 'password', 'url', 'textarea'];

/** 该格是否要按型号表的键集过滤掉。 */
function rowActive(row, ctx) {
    if (row.input === 'none') return false;
    if (ctx.activeKeys) return ctx.activeKeys.has(row.key);
    return row.submit !== 'vendor-field';
}

/** 有效回显值：原厂格取型号表默认，其余格取 row.display。 */
function fallbackValue(row, ctx) {
    if (row.submit === 'vendor-field') {
        const preset = ctx.defaults ? ctx.defaults[row.key] : undefined;
        return preset === undefined || preset === null ? '' : String(preset);
    }
    return row.display === undefined || row.display === null ? '' : String(row.display);
}

function currentText(row, ctx) {
    const raw = ctx.values ? ctx.values[row.key] : undefined;
    if (raw === undefined || raw === null || raw === '') return fallbackValue(row, ctx);
    return String(raw);
}

function labelKey(row, ctx) {
    const override = ctx.labelOverrides ? ctx.labelOverrides[row.key] : '';
    return override || row.label;
}

function labelOf(row, ctx) {
    const key = labelKey(row, ctx);
    return key ? ctx.esc(ctx.t(key)) : '';
}

/**
 * placeholder 属性：表里登记了键就走 i18n（如 dev.config.keepPassword）；
 * 表里没有而调用方给了 `ctx.literals[key]`，就原样当提示文本用 —— 现存的两处
 * JSON 示例（antenna_bands / key_map）是格式样例而不是文案键，翻它反而会造出假 i18n 键。
 */
function placeholderAttr(row, ctx) {
    if (row.placeholder) return ` placeholder="${ctx.esc(ctx.t(row.placeholder))}"`;
    const literal = ctx.literals ? ctx.literals[row.key] : '';
    return literal ? ` placeholder="${ctx.esc(String(literal))}"` : '';
}

/** 原厂格额外标 data-conn，手动模式由 CSS 视觉收起；品牌/型号选择器不标（矩阵 §2 说明）。 */
function connAttr(row) {
    return row.submit === 'vendor-field' && !row.control ? ' data-conn="1"' : '';
}

function selectEntries(row, ctx) {
    if (row.optionsFrom) {
        // 候选集由调用方给最终显示文本（席位名、摄像头列表都是运行期数据，不是 i18n 键）。
        const list = (ctx.options && ctx.options[row.optionsFrom]) || [];
        return list.map(item => ({value: String(item.value), label: String(item.label ?? item.value)}));
    }
    const values = Array.isArray(row.options) ? row.options : null;
    const labels = row.optionLabels || null;
    if (!values || !values.length) return null;
    return values.map((item, index) => {
        const label = labels && labels[index] ? labels[index] : null;
        return {value: String(item), label: label ? ctx.t(label) : String(item)};
    });
}

function optionList(row, ctx, entries, current) {
    return entries.map(item =>
        `<option value="${ctx.esc(item.value)}"${item.value === current ? ' selected' : ''}>${ctx.esc(item.label)}</option>`).join('');
}

/**
 * 渲染一整张字段表：顺序 = 表序，产出与改造前一致的容器 div。
 * @param {Array} rows fieldTableContract()[type]
 * @param {object} ctx 见模块头注释
 * @returns {{html: string, problems: string[]}}
 */
export function renderConfigFields(rows, ctx) {
    const problems = [];
    if (!Array.isArray(rows) || !rows.length) return {html: '', problems};
    const cells = [];
    for (const row of rows) {
        if (!rowActive(row, ctx)) continue;
        const result = renderFieldRow(row, ctx);
        if (result.problem) problems.push(result.problem);
        if (result.html) cells.push(result.html);
    }
    const prefix = ctx.prefix || '';
    const suffix = ctx.suffix || '';
    if (!cells.length && !prefix && !suffix) return {html: '', problems};
    const holder = ctx.containerId || 'devConfigFields';
    return {
        html: `<div class="dev-config-fields" id="${ctx.esc(holder)}">${prefix}${cells.join('')}${suffix}</div>`,
        problems,
    };
}

/**
 * 渲染一格。控件名用 row.control，为 null 时回退 `cfg_${row.key}`（field-tables.js 的模板口径）。
 * @returns {{html: string, problem: string|null}}
 */
export function renderFieldRow(row, ctx) {
    const {esc, t} = ctx;
    const name = row.control || `cfg_${row.key}`;
    const group = row.group || 'vendor';
    const required = !!row.required || !!(ctx.requiredKeys && ctx.requiredKeys.has(row.key));
    const need = required ? ' required' : '';
    const manual = ctx.manual && MANUAL_INPUTS.includes(row.input);
    const cls = manual ? ' class="is-manual"' : '';
    const head = `<label data-group="${esc(group)}"${connAttr(row)}>${labelOf(row, ctx)}`;

    if (row.input === 'none') return {html: '', problem: null};

    if (row.input === 'widget') {
        const html = ctx.widgets ? ctx.widgets[row.widget] : '';
        if (!html) {
            return {html: '', problem: `${row.key} 声明了 widget "${row.widget}"，但 ctx.widgets 里没有这一件`};
        }
        return {html, problem: null};
    }

    if (row.input === 'checkbox') {
        // 与改造前的 cfg_preferred 完全一致：class="set-check"、无隐藏域。
        // 提交侧靠 readFlag() 判断 checkbox 元素是否存在，先插同名 hidden 会让它命中 hidden 而恒为 false。
        const checked = ctx.values && ctx.values[row.key] === true ? ' checked' : '';
        return {
            html: `<label class="dev-flag" data-group="${esc(group)}">${labelOf(row, ctx)}` +
                `<input class="set-check" type="checkbox" name="${esc(name)}"${checked}${need}></label>`,
            problem: null,
        };
    }

    if (row.input === 'devices-select') {
        const bound = String((ctx.values && ctx.values[row.key]) || '');
        // pickType 决定候选集里留哪些设备（天线只绑摄像头），与改造前的 filter 一致。
        const all = (ctx.options && ctx.options.devices) || [];
        const list = row.pickType ? all.filter(item => item.type === row.pickType) : all;
        const blank = row.noneLabel
            ? `<option value=""${bound ? '' : ' selected'}>${esc(t(row.noneLabel))}</option>` : '';
        return {
            html: head + `<select name="${esc(name)}"${row.pickType
                ? ` data-pick-type="${esc(row.pickType)}"` : ''}${need}>${blank}` +
                list.map(item => `<option value="${esc(String(item.id))}"${
                    String(item.id) === bound ? ' selected' : ''}>${esc(String(item.name ?? item.id))}</option>`).join('') +
                '</select></label>',
            problem: null,
        };
    }

    if (row.input === 'select') {
        const entries = selectEntries(row, ctx);
        if (!entries) {
            return {html: '', problem: `${row.key} 是 select 但表里既无 options 也无 optionsFrom`};
        }
        let current = currentText(row, ctx);
        // 库里存的值不在候选集里时退回表声明的默认选中项（摄像头协议曾这样兜 onvif）。
        if (row.submitDefault !== undefined && !entries.some(item => item.value === current)) {
            current = String(row.submitDefault);
        }
        return {
            html: head + `<select name="${esc(name)}"${cls}${need}>${optionList(row, ctx, entries, current)}</select></label>`,
            problem: null,
        };
    }

    if (row.input === 'number') {
        const current = currentText(row, ctx);
        let attrs = `name="${esc(name)}" type="number"${cls}`;
        if (row.min !== undefined && row.min !== null) attrs += ` min="${esc(String(row.min))}"`;
        if (row.max !== undefined && row.max !== null) attrs += ` max="${esc(String(row.max))}"`;
        if (row.step !== undefined && row.step !== null) attrs += ` step="${esc(String(row.step))}"`;
        return {html: head + `<input ${attrs}${need} value="${esc(current)}"></label>`, problem: null};
    }

    if (row.input === 'password') {
        // 只写不回显（rw=wo，publicDevice 已把明文删掉），所以 value 恒为空。
        let attrs = `name="${esc(name)}" type="password"${cls} autocomplete="off"`;
        if (row.maxlength !== undefined && row.maxlength !== null) attrs += ` maxlength="${esc(String(row.maxlength))}"`;
        attrs += placeholderAttr(row, ctx);
        return {html: head + `<input ${attrs}${need} value=""></label>`, problem: null};
    }

    if (row.input === 'text' || row.input === 'url') {
        let attrs = `name="${esc(name)}" type="${row.input}"${cls}`;
        if (row.maxlength !== undefined && row.maxlength !== null) attrs += ` maxlength="${esc(String(row.maxlength))}"`;
        attrs += placeholderAttr(row, ctx);
        return {
            html: head + `<input ${attrs}${need} value="${esc(currentText(row, ctx))}"></label>`,
            problem: null,
        };
    }

    if (row.input === 'textarea') {
        const raw = ctx.values ? ctx.values[row.key] : undefined;
        // submit:'json-object' 的格子空值时展示 `{}`（与改造前 cfg_channels 一致），json-array 留空。
        const content = raw === undefined || raw === null || raw === ''
            ? (row.submit === 'json-object' ? '{}' : '')
            : esc(JSON.stringify(raw));
        let attrs = `name="${esc(name)}" rows="3" spellcheck="false"`;
        attrs += placeholderAttr(row, ctx);
        return {html: head + `<textarea ${attrs}${need}>${content}</textarea></label>`, problem: null};
    }

    return {html: '', problem: `${row.key} 未知控件类型 ${row.input}`};
}
