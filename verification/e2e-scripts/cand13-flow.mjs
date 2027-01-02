// 校验 flow.json 的「Run device polls」节点：四类轮询是否真的并行。
// 做法：把节点源码原样取出，用桩替换 dx/global/node/flow 执行，记录各类 poll 的进入/返回时刻。
import fs from 'node:fs';
import vm from 'node:vm';

const flowFile = process.argv[2] || '/tmp/dx-e2e/app2/flow.json';
const flows = JSON.parse(fs.readFileSync(flowFile, 'utf8'));
const node = flows.find(item => item.name === 'Run device polls');
if (!node) {
    console.log('FAIL 未找到 Run device polls 节点');
    process.exit(1);
}
const results = [];
const started = [];
const finished = [];
const SLOW = {'rotator poll': 400, 'amp mqtt': 100, 'switch poll': 100, 'custom poll': 400};
const now = () => Date.now();
function fakePoll(label) {
    return () => new Promise(resolve => {
        started.push({label, t: now()});
        setTimeout(() => {
            finished.push({label, t: now()});
            resolve({ok: true, errors: []});
        }, SLOW[label]);
    });
}
const dx = {devices: {
    pollRotators: fakePoll('rotator poll'),
    pollAmps: fakePoll('amp mqtt'),
    pollSwitches: fakePoll('switch poll'),
    pollCustoms: fakePoll('custom poll'),
    runtime: {read: () => ({})},
    storage: {history: {telemetryDiff: () => [], telemetryInsert: () => null}}
}};
const context = {
    global: {get: () => ({ready: {whenReady: () => Promise.resolve()}, devices: dx.devices})},
    flow: {get: () => null, set: () => {}},
    node: {warn: message => console.log('WARN ' + message)},
    msg: {payload: []},
    Date,
    Promise,
    Array,
    Object,
    Number,
    JSON,
    console
};
const wrapper = vm.runInNewContext('(async () => {\n' + node.func + '\n})', context, {timeout: 15000});
const t0 = now();
wrapper().then(() => {
    const total = now() - t0;
    const starts = started.map(item => item.t - t0);
    const spread = Math.max(...starts) - Math.min(...starts);
    const order = started.map(item => item.label).join(',');
    console.log('总耗时', total, 'ms；各类启动偏移', JSON.stringify(starts), 'spread=' + spread);
    console.log('进入顺序', order);
    console.log('完成顺序', finished.map(item => item.label + '@' + (item.t - t0)).join(','));
    /* 并行：四类在 ~10ms 内全部启动；总耗时 ≈ 最慢一类，而不是四类之和（1000ms）。 */
    const ok = started.length === 4 && spread <= 30 && total < 700;
    console.log((ok ? 'PASS' : 'FAIL') + ' 四类轮询并行（spread ' + spread + 'ms，总耗时 ' + total + 'ms）');
    results.push({ok, spread, total});
    fs.writeFileSync('/tmp/dx-e2e/evidence/cand13-flow.json',
        JSON.stringify({flowFile, spread, total, order, results}, null, 1));
    process.exit(ok ? 0 : 2);
}).catch(error => {
    console.log('FAIL 执行节点源码失败', error && error.message);
    process.exit(3);
});
