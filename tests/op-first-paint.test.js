'use strict';

/**
 * OP 首屏与设备反馈回归。
 *
 * 这些用例只读源码：OP 页面是手写 ES Module，没有 DOM 测试环境；这里锁住
 * 首屏取数顺序、电台命名口径、塔反馈与快捷格尺寸这几条最容易回退的约定。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');
const page = fs.readFileSync(path.join(ROOT, 'public/js/pages/op-page.mjs'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'public/css/op.css'), 'utf8');
const i18n = fs.readFileSync(path.join(ROOT, 'public/js/i18n.js'), 'utf8');

function block(text, start, end) {
    const from = text.indexOf(start);
    assert.ok(from >= 0, 'missing ' + start);
    const to = text.indexOf(end, from + start.length);
    assert.ok(to > from, 'missing end of ' + start);
    return text.slice(from + start.length, to);
}

test('首屏：show() 先等设备快照再整页重绘', () => {
    const body = block(page, 'async function show() {', '\n    function hide() {');
    const wait = body.indexOf('await Promise.race');
    const paint = body.indexOf('refreshAll();');
    assert.ok(wait > 0, 'show() 必须先等首轮设备快照');
    assert.ok(paint > wait, 'refreshAll() 必须排在首轮快照之后');
    assert.ok(body.slice(wait, paint).includes('loadDevices()'), '首轮等待的必须是 loadDevices');
});

test('首屏：电台名以席位绑定设备为准，绝不退回席位名', () => {
    const bound = block(page, 'function boundRadio(key) {', '\n    /** 本席位是否已经绑定电台设备');
    assert.ok(bound.includes('seat_plan'), '绑定关系来自席位计划');
    assert.ok(bound.includes('radio_ids'), '席位计划里读 radio_ids');
    assert.ok(bound.includes('deviceById'), '设备记录才是正式名字');
    const name = block(page, 'function radioName(key) {', '\n    /** 设备名里手写的');
    assert.ok(name.indexOf('boundRadio(key)') < name.indexOf('seatDisplayName(key)'),
        '绑定设备必须先于席位名');
    assert.ok(name.includes('hasRadioDevice()'), '有电台节点时不允许回退成席位名');
    const rig = block(page, 'function seatRigLine(active, radio) {', '\n    /** QSO 总数');
    assert.ok(rig.includes('boundRadio(active.value)'), '铭牌也要显示绑定电台');
});

test('首屏：站态请求失败会退避重试，OP 轮询也能把快照补进共享站态', () => {
    const qso = fs.readFileSync(path.join(ROOT, 'public/js/pages/qso-page.mjs'), 'utf8');
    const fetchStation = block(qso, 'async function fetchStation(attempt = 0) {', '\n    async function loadStation()');
    assert.ok(fetchStation.includes('attempt < 3'), '站态请求必须有重试上限');
    assert.ok(fetchStation.includes('setTimeout'), '重试要退避，不能立刻重打');
    assert.ok(fetchStation.includes('adoptStation(station)'));
    assert.ok(fetchStation.includes('adoptStation'), '共享站态走同一个入口');
    assert.ok(qso.includes('state, store, init, loadStation, adoptStation,'), 'adoptStation 要对 OP 可见');
    const score = block(page, 'async function loadScore() {', '\n    async function loadMultipliers()');
    assert.ok(score.includes('ctx.qso.adoptStation'), 'OP 的 30 秒轮询要把站态并回共享状态');
    assert.ok(score.includes('handleStation()'), '补到数据后 OP 要立即重绘');
});

test('设备快照按请求顺序取用，旧快照不能覆盖新快照', () => {
    const load = block(page, 'async function loadDevices() {', '\n    /* Antenna control');
    assert.ok(load.includes('deviceLoadSeq'), '快照要有序号');
    assert.ok(load.includes('seq !== deviceLoadSeq'), '迟到的旧快照必须丢弃');
});

test('首屏读取期间显示「正在读取席位」，不误报未绑定', () => {
    const plate = block(page, 'function renderSeatPlate(active, empty) {', '\n    /** 铭牌下沿');
    assert.ok(plate.includes("t('op.seat.loading')"));
    assert.ok(i18n.includes("'op.seat.loading': '正在读取席位…'"));
    assert.ok(i18n.includes("'op.seat.loading': 'Loading seat…'"));
});

test('塔升降：成功必须 toast，回执带动作名，且状态写进塔卡', () => {
    // 整段按住（心跳帧、停止、释放）都记在按下它的那个席位上：松手后操作员
    // 往往立刻切席位，释放若按当前席位发出，服务端看到的是新席位在释放别人的租约。
    assert.ok(/runDeviceCommand\(card, device,\s*\{command: 'tower_hold', direction\},\s*\{notifySuccess: true, refresh: false, seat:/.test(page),
        '升降要和停止一样给成功反馈');
    const run = block(page,
        'async function runDeviceCommand(card, device, body, {notifySuccess = false, refresh = true, seat} = {}) {',
        '\n    function stopTowerHold()');
    const toast = run.indexOf('if (notifySuccess) opToast(done);');
    /* 失败分支也会先拉一次快照回滚，所以只要求成功那条 toast 之后还有一次重绘。 */
    const load = run.indexOf('await loadDevices();', toast);
    assert.ok(toast > 0, '成功 toast 不能少');
    assert.ok(load > toast, 'toast 必须早于快照重绘，否则会被清掉');
    assert.ok(run.includes("'op.device.tower.up'") && run.includes("'op.device.tower.down'"),
        '回执要写明是上升还是下降');
    const tower = block(page, 'function renderTower() {', '\n    function commandSeat()');
    assert.ok(tower.includes('towerDirectionOf(tower, entry)'), '塔卡要显示升降状态');
    assert.ok(tower.includes('op-tower-state'), '状态节点必须渲染出来');
    assert.ok(!/note\.textContent = locked[\s\S]{0,120}\.join\(' \/ '\)/.test(tower),
        '标题旁不能再重复一遍塔名');
});

test('快捷格：2 行 4 列、可读高度、名称与角度单行', () => {
    assert.ok(css.includes('grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 4px;'),
        '快捷格必须是 4 列，8 个槽位自然排成 2 行');
    const preset = block(css, '.op-ant-preset {', '\n}');
    assert.ok(/flex-direction: row/.test(preset), '名称与角度必须同行');
    assert.ok(/min-height: 34px/.test(preset), '行高要够点击');
    assert.ok(/white-space: nowrap/.test(preset), '格内文字不得折行');
    assert.ok(/\.op-ant-preset b \{[^}]*text-overflow: ellipsis/.test(css),
        '长名称用省略号，不换行');
    assert.ok(!/op-antenna-compact/.test(css),
        '紧凑小罗盘已取消：两台旋转器都用整幅表盘');
    /* 表盘仍按整幅尺寸渲染（上限 232、保持 1:1），只是高度改为跟着卡片走：
     * 1280×720 这类矮屏要同时放下罗盘、转向控件和天线切换卡。 */
    const compass = block(css, '.op-device-stack > .op-device-card .op-compass {', '\n}');
    assert.ok(/max-height: 232px/.test(compass) && /aspect-ratio: 1 \/ 1/.test(compass),
        '表盘按整幅尺寸渲染');
    assert.ok(page.includes("'<b>' + esc(t('op.device.rotator.preset', {n: i + 1})) + '</b></button>'"),
        '空槽写成「快捷转向 N」，不再用 + 和数字');
    assert.ok(page.includes('<path d="M56.4 5 h7.2 l-3.6 9 z"/>'),
        '目标标记是盘沿上的三角，尖端朝盘心');
    assert.ok(!page.includes('op-compass-tail'),
        '指针不再拖一条灰色尾针，与参考图一致');
    assert.ok(i18n.includes("'op.bottom.devices': '天线控制'"), '卡片标题改成「天线控制」');
});

test('手动设备回执改成口语化，并给出塔的升降/停止状态文案', () => {    assert.ok(!i18n.includes("'手动设备已确认生效'"), '旧文案必须替换');
    assert.ok(i18n.includes("'op.device.manualDone': '已记录，手动设备会照此执行'"));
    assert.ok(i18n.includes("'op.device.manualDone': 'Recorded — the manual device will follow this'"));
    assert.ok(i18n.includes("'op.tower.state.up': '上升中'"));
    assert.ok(i18n.includes("'op.tower.state.down': '下降中'"));
    assert.ok(i18n.includes("'op.tower.state.stopped': '已停止'"));
});

test('天线名里的 (rot)/(fixed) 按界面语言显示', () => {
    assert.ok(page.includes('function deviceLabel(name)'));
    assert.ok(page.includes("'op.antenna.turnable'") && page.includes("'op.antenna.fixed'"));
    assert.ok(i18n.includes("'op.antenna.turnable': '可转向'"));
    assert.ok(i18n.includes("'op.antenna.fixed': '固定'"));
    /* 所有展示天线名的地方都过同一个函数。 */
    for (const marker of ['renderAntSwitch', 'stationAntennaRead', 'renderCameraCard']) {
        const body = block(page, 'function ' + marker, '\n    function ');
        assert.ok(body.includes('deviceLabel('), marker + ' 必须本地化天线名');
    }
});

test('保存快捷格后有确认提示', () => {
    assert.ok(page.includes("'op.device.rotator.presetSaved'"));
    assert.ok(page.includes("'op.device.rotator.presetCleared'"));
    assert.ok(page.includes('opToast(t(value'), '保存成功后要弹确认');
});

test('电台副读数的名称不再被省略号截断', () => {
    const meta = block(css, '.op-station-meta-cell b {', '\n}');
    assert.ok(/white-space: normal/.test(meta), '名称允许折行显示完整');
    assert.ok(!/text-overflow: ellipsis/.test(meta));
    assert.ok(css.includes('grid-template-columns: repeat(2, minmax(0, 1fr));'),
        '副读数改成两列两行，给名字留宽度');
});

test('手动塔：松开/停止立即本地回落，两席塔卡都印状态', () => {
    const tower = block(page, 'function renderTower() {', '\n    function commandSeat()');
    assert.ok(tower.includes(": 'op.tower.state.stopped';"),
        '没有方向也要印「已停止」，不能只给操作过的席位显示');
    assert.ok(!tower.includes('touched'), '状态显示不能取决于“是否操作过”');
    assert.ok(tower.includes('towerDirectionOf(tower, entry)'),
        '渲染要先用本地覆盖后的方向');

    const release = block(page, 'function stopTowerHold() {', '\n    function startTowerHold');
    const local = release.indexOf("setTowerLocal(id, '');");
    assert.ok(local > 0, '松手先写本地「已停止」');
    assert.ok(release.indexOf('renderTower();') > local, '本地回落要立刻重绘');
    assert.ok(release.indexOf("command: 'tower_release'") > local,
        '先本地回落，再发释放命令，不等快照');

    const start = block(page, 'function startTowerHold(card, device, direction) {', '\n    function ');
    assert.ok(start.indexOf('setTowerLocal(device.id, direction);') > 0, '按下先写本地方向');
    assert.ok(start.indexOf('setTowerLocal(device.id, direction);') < start.indexOf('runDeviceCommand('),
        '按下即显示方向，不等命令往返');

    const stop = block(page, 'function stopTowerNow(card, device) {', '\n    function startTowerHold');
    assert.ok(stop.includes("setTowerLocal(device.id, '');"), '停止先本地回落');
    assert.ok(stop.includes('clearInterval(state.towerTimer)'), '停止要掐掉按住循环，免得又被拉起来');
    assert.ok(stop.includes('queueTowerSend(() => runDeviceCommand(card, device,'),
        '停止命令要排在按住帧之后');
    assert.ok(page.includes("if (button.dataset.opTower === 'stop')"),
        '真实鼠标的 pointerup 会换掉按钮，停止必须在 pointerdown 也能触发');
    /* 请求顺序：按住帧、停止、释放必须串行，否则最后落地的是旧 hold。 */
    assert.ok(page.includes('function queueTowerSend(task)'));
    assert.ok(page.includes('state.towerSend = next'));
    assert.ok(page.includes('queueTowerSend(() => sendDeviceCommand(id, {command: \'tower_release\'}'));
    /* 松开/取消/丢捕获/移出塔卡都要终止按住；塔命令不回读快照，免得堵住队列。 */
    assert.ok(page.includes("document.addEventListener('pointercancel', stopTowerHold)"));
    assert.ok(page.includes("document.addEventListener('lostpointercapture', stopTowerHold)"));
    assert.ok(page.includes("addEventListener('pointerleave', stopTowerHold)"));
    assert.ok(page.includes("{notifySuccess: true, refresh: false, seat: state.towerSeat || commandSeat()}"),
        '塔命令不等快照，否则会堵住后面的按住帧/停止');
    assert.ok(page.includes("local.direction === '' ? 2000 : 0"),
        '松手后本地「已停止」要守住，防止在途 hold 让界面闪回');
    assert.ok(page.includes('state.towerHold === key'), '按住期间只认本地方向');
    assert.ok(page.includes('function tryTowerHold(task)'), '心跳帧要节流，不能无限排队');
    assert.ok(page.includes('if (state.towerBusy) return Promise.resolve(null);'));
});
