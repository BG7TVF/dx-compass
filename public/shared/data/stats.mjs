/**
 * Stats repositories for the复刻 upstream Node-Red-Contesting-Dashboard 的三个只读端点：
 * /api/op-competition、/api/band-stats、/api/radio-stats。
 *
 * 唯一数据来源约定：这三个页面的每一个数字都必须来自这里，页面自己绝不重算 SQL 聚合，
 * 也不从别的仓库（qsos/spots/station）混入数据。聚合口径全在服务端 lib/stats，
 * 这里只是薄薄一层 fetch。transport 可注入，供测试替换。
 */
import {getJson} from '../core/transport.mjs';

const defaultTransport = {getJson};

/** OP Competition：按操作员汇总的竞赛排行。opts.sort ∈ qsos|mults|score。 */
export function getOpCompetition({sort, transport = defaultTransport, ...options} = {}) {
    const query = ['qsos', 'mults', 'score'].includes(sort) ? `?sort=${sort}` : '';
    return transport.getJson(`/api/op-competition${query}`, options);
}

/** Band Stats：逐波段小结 + QSO/SPOT 的 5 分钟趋势序列。 */
export function getBandStats({transport = defaultTransport, ...options} = {}) {
    return transport.getJson('/api/band-stats', options);
}

/** Radio Info：逐席位电台的运行态 + 近一小时速率 + 波段计数。 */
export function getRadioStats({transport = defaultTransport, ...options} = {}) {
    return transport.getJson('/api/radio-stats', options);
}
