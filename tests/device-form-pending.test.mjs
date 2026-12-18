import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';

import {
    applyDraftFormValues,
    mergeFormValues,
    readFormValues,
    readRotatorConfigValues,
    rotatorFieldRows,
    writeFormValues
} from '../public/js/pages/devices-page.mjs';

function control(overrides = {}) {
    return Object.assign({
        name: '',
        tagName: 'INPUT',
        type: 'text',
        value: '',
        checked: false,
        options: [],
        selectedOptions: []
    }, overrides);
}

function formOf(controls) {
    return {querySelectorAll: () => controls};
}

function options(values) {
    return values.map(value => ({value, selected: false}));
}

test('接入方式切换回填名称、地址、备注与电台身份字段', () => {
    const vendorForm = formOf([
        control({name: 'name', value: '未保存的电台名'}),
        control({name: 'cfg_host', value: '192.0.2.55'}),
        control({name: 'cfg_port', value: '4533'}),
        control({name: 'notes', value: '未保存备注'}),
        control({name: 'bands', type: 'checkbox', value: '20m', checked: true}),
        control({name: 'bands', type: 'checkbox', value: '15m', checked: true}),
        control({name: 'radio_nr', type: 'number', value: '7'}),
        control({name: 'radio_callsign', value: 'BG7TVF'}),
        control({name: 'radio_station', value: '岑溪基地'}),
        control({name: 'cfg_computer', tagName: 'SELECT', type: 'select-one', value: 'PC-2',
            options: options(['', 'PC-1', 'PC-2'])}),
        control({name: 'cfg_model', tagName: 'SELECT', type: 'select-one', value: 'Flex-6600',
            options: options(['', 'Flex-6600'])}),
        control({name: 'cfg_seat', tagName: 'SELECT', type: 'select-one', value: '2',
            options: options(['', '1', '2'])})
    ]);

    // 第一次切换：vendor → none，none 表单里只留下名称/备注/波段等仍存在的控件。
    let pending = readFormValues(vendorForm);
    const noneForm = formOf([
        control({name: 'name', value: '未保存的电台名'}),
        control({name: 'notes', value: '未保存备注'}),
        control({name: 'bands', type: 'checkbox', value: '20m', checked: true}),
        control({name: 'bands', type: 'checkbox', value: '15m', checked: true})
    ]);
    pending = mergeFormValues(pending, readFormValues(noneForm));

    // 第二次切换：none → vendor，快照重建出的表单先是库值。
    const rebuilt = formOf([
        control({name: 'name', value: 'Rig 1'}),
        control({name: 'cfg_host', value: '127.0.0.1'}),
        control({name: 'cfg_port', value: '4533'}),
        control({name: 'notes', value: ''}),
        control({name: 'bands', type: 'checkbox', value: '20m', checked: false}),
        control({name: 'bands', type: 'checkbox', value: '15m', checked: false}),
        control({name: 'radio_nr', type: 'number', value: ''}),
        control({name: 'radio_callsign', value: ''}),
        control({name: 'radio_station', value: 'Rig 1'}),
        control({name: 'cfg_computer', tagName: 'SELECT', type: 'select-one', value: '',
            options: options(['', 'PC-1', 'PC-2'])}),
        control({name: 'cfg_model', tagName: 'SELECT', type: 'select-one', value: '',
            options: options(['', 'Flex-6600'])}),
        control({name: 'cfg_seat', tagName: 'SELECT', type: 'select-one', value: '1',
            options: options(['', '1', '2'])}) 
    ]);

    const applied = writeFormValues(rebuilt, pending);
    assert.ok(applied >= 12, '应回填名称、地址、备注、波段与电台身份字段');

    const byName = name => rebuilt.querySelectorAll().filter(item => item.name === name);
    assert.equal(byName('name')[0].value, '未保存的电台名');
    assert.equal(byName('cfg_host')[0].value, '192.0.2.55');
    assert.equal(byName('cfg_port')[0].value, '4533');
    assert.equal(byName('notes')[0].value, '未保存备注');
    assert.deepEqual(byName('bands').map(item => item.checked), [true, true]);
    assert.equal(byName('radio_nr')[0].value, '7');
    assert.equal(byName('radio_callsign')[0].value, 'BG7TVF');
    assert.equal(byName('radio_station')[0].value, '岑溪基地');
    assert.equal(byName('cfg_computer')[0].value, 'PC-2');
    assert.equal(byName('cfg_model')[0].value, 'Flex-6600');
    assert.equal(byName('cfg_seat')[0].value, '2');
});

test('接入方式切换处理器先抓取、重绘后回填 pendingForm', async () => {
    const source = await readFile(new URL('../public/js/pages/devices-page.mjs', import.meta.url), 'utf8');
    assert.match(source, /capturePendingForm\(event\.target\.form\)/,
        '切换接入方式前必须先抓取当前表单');
    assert.match(source, /restorePendingForm\(formBox\)/,
        '重绘后必须回填 pendingForm');
});

test('旋转器切型号/切接入方式时保留「本地 COM」下拉值', () => {
    const box = formOf([
        control({name: 'cfg_rotator_brand', tagName: 'SELECT', type: 'select-one', value: 'yaesu',
            options: options(['', 'yaesu'])}),
        control({name: 'cfg_rotator_model', tagName: 'SELECT', type: 'select-one', value: 'g-800dxa',
            options: options(['', 'g-800dxa'])}),
        control({name: 'cfg_rotator_protocol', tagName: 'SELECT', type: 'select-one', value: 'gs232',
            options: options(['gs232', 'rotctld'])}),
        control({name: 'cfg_link_access', tagName: 'SELECT', type: 'select-one', value: 'local',
            options: options(['tcp', 'local'])}),
        control({name: 'cfg_serial_port', value: '/dev/ttyUSB0'}),
        control({name: 'cfg_host', value: '192.0.2.9'}),
        control({name: 'cfg_port', value: '4533'})
    ]);

    // 重绘前采集：只采 input 会让 link_access 缺席，重绘后回落为网络。
    const values = readRotatorConfigValues(box);
    assert.equal(values.brand, 'yaesu');
    assert.equal(values.model, 'g-800dxa');
    assert.equal(values.protocol, 'gs232');
    assert.equal(values.link_access, 'local', '本地 COM 必须随下拉一起采集');
    assert.equal(values.serial_port, '/dev/ttyUSB0');

    // 切接入方式走 pendingForm：重绘后同名下拉必须回填为 local，而不是库里的网络。
    const rebuilt = formOf([
        control({name: 'cfg_link_access', tagName: 'SELECT', type: 'select-one', value: 'tcp',
            options: options(['tcp', 'local'])})
    ]);
    writeFormValues(rebuilt, readFormValues(box));
    assert.equal(rebuilt.querySelectorAll()[0].value, 'local');
});

test('接入方式切换后旋转器本地 COM 仍按当前表单重绘', async () => {
    const source = await readFile(new URL('../public/js/pages/devices-page.mjs', import.meta.url), 'utf8');
    assert.match(source, /select\[name\^="cfg_"\]/,
        '旋转器配置采集必须同时覆盖 select（本地 COM 是下拉）');
    assert.match(source, /const values = readRotatorConfigValues\(box\)/,
        'refreshRotatorConfigFields 必须用统一的采集函数');
});

test('旋转器本地 COM 取消地址/端口必填，改为要求串口', () => {
    const rows = [
        {key: 'host', required: true},
        {key: 'port', required: true},
        {key: 'link_access'},
        {key: 'serial_port'}
    ];
    const local = rotatorFieldRows(rows, 'local');
    assert.equal(local.find(row => row.key === 'host').required, false);
    assert.equal(local.find(row => row.key === 'port').required, false);
    assert.equal(local.find(row => row.key === 'serial_port').required, true);

    const tcp = rotatorFieldRows(rows, 'tcp');
    assert.equal(tcp.find(row => row.key === 'host').required, true);
    assert.equal(tcp.find(row => row.key === 'port').required, true);
    assert.equal(tcp.find(row => row.key === 'serial_port').required, false);
});

test('多草稿各自改名/改配置后保存全部不会互相覆盖', () => {
    const drafts = [
        {device: {name: '摄像头 1', config: {fps: 2}}},
        {device: {name: '摄像头 1', config: {fps: 2}}}
    ];
    applyDraftFormValues(drafts[0], {name: 'AAA-DRAFT', config: {fps: 5}});
    applyDraftFormValues(drafts[1], {name: 'BBB-DRAFT', config: {fps: 1}});
    assert.deepEqual(drafts.map(item => item.device.name), ['AAA-DRAFT', 'BBB-DRAFT']);
    assert.deepEqual(drafts.map(item => item.device.config.fps), [5, 1]);
});

test('切换选中/新建草稿前会把当前表单写回草稿，批量保存后多卡适配视口', async () => {
    const source = await readFile(new URL('../public/js/pages/devices-page.mjs', import.meta.url), 'utf8');
    assert.match(source, /function selectNode\([\s\S]{0,300}syncSelectedDraftFromForm/,
        '切换选中对象前必须写回当前草稿');
    assert.match(source, /function createDraft\([\s\S]{0,300}syncSelectedDraftFromForm/,
        '新建草稿前必须写回上一份草稿');
    assert.match(source, /savedIds\.length > 1\) fitAll\(\)/,
        '批量保存后多张新卡要整体适应视口');
    assert.match(source, /scope\.requiredKeys\.delete\('host'\)/,
        '本地 COM 必须同步撤掉型号表声明的地址/端口必填');
});

test('保存成功有反馈、刚保存的选中项不被旧快照清掉', async () => {
    const source = await readFile(new URL('../public/js/pages/devices-page.mjs', import.meta.url), 'utf8');
    assert.match(source, /showToast\(t\('dev\.saved'\), 1800\)/,
        '保存成功后必须给出会自动消失的已保存提示');
    assert.match(source, /key !== keepSelectionId/,
        '旧快照轮询不得清掉刚保存设备的选中态');
    assert.match(source, /keepSelectionId = id/,
        '保存成功后要保护本次保存的设备 id');
});

test('电台显示派生席位、HRD 说明只在 HRD 来源出现', async () => {
    const source = await readFile(new URL('../public/js/pages/devices-page.mjs', import.meta.url), 'utf8');
    assert.match(source, /dev\.seat\.autoAssigned/,
        '自动分配的席位要显示为派生席位号');
    assert.match(source, /source === 'hrd'/,
        'HRD 限制说明只在 HRD 来源下产出');
    assert.match(source, /dev\.radio\.udpNote/,
        '电台表单保留 UDP 监听与远端电脑说明');
});

test('状态原因去掉句末标点并区分地址/串口/超时', async () => {
    const source = await readFile(new URL('../public/js/pages/devices-page.mjs', import.meta.url), 'utf8');
    assert.match(source, /replace\(\/\[。．｡\.\]\+\$\/u/, '状态原因要裁掉句末标点');
    assert.match(source, /dev\.status\.errAddress/);
    assert.match(source, /dev\.status\.errSerial/);
    assert.match(source, /dev\.status\.errTimeout/);
});

test('旋转器本地串口字段带示例 placeholder', async () => {
    const source = await readFile(new URL('../public/js/pages/devices-page.mjs', import.meta.url), 'utf8');
    assert.match(source, /placeholder: 'dev\.config\.serialPortPlaceholder'/,
        '本地串口要给出 COM3 / /dev/ttyUSB0 示例');
});

test('保存失败在表单内提示、先清旧成功提示、标题立即更新', async () => {
    const source = await readFile(new URL('../public/js/pages/devices-page.mjs', import.meta.url), 'utf8');
    assert.match(source, /addEventListener\('invalid'/,
        '原生 required 拦截时要转成表单内提示');
    assert.match(source, /hideToast\(\)/,
        '下一次保存尝试或校验失败前要清掉旧成功提示');
    assert.match(source, /dev\.form\.required/,
        '必填提示要指出具体字段');
    assert.match(source, /dev\.custom\.minimumHint/,
        '自定义最少必填提示要覆盖从站号');
    assert.match(source, /titleOverride/,
        '保存后标题要立即更新且不被旧快照退回');
    assert.match(source, /label\.style\.display = local \? 'none'/,
        '本地 COM 要隐藏地址/端口但保留输入值');
});

test('自定义设备切本地 COM 再切回网络时保留地址/端口', async () => {
    const source = await readFile(new URL('../public/js/pages/devices-page.mjs', import.meta.url), 'utf8');
    assert.match(source, /captureCustomHiddenConnection\(form\)/,
        '切物理链路前要采集 host/port 到 pending');
    assert.match(source, /Object\.assign\(state\.connection, customHiddenConn\)/,
        '局部重绘要把 pending 地址/端口回填到连接项');
    assert.match(source, /connection\[key\] = customHiddenConn\[key\]/,
        '保存本地 COM 时也要带上 pending 地址/端口');
});

test('必填校验失败滚动到字段并标红，错误提示贴近字段', async () => {
    const source = await readFile(new URL('../public/js/pages/devices-page.mjs', import.meta.url), 'utf8');
    assert.match(source, /showFieldError\(event\.target/,
        'invalid 事件要定位到具体字段');
    assert.match(source, /scrollIntoView\?\.\(\{block: 'center'\}\)/,
        '错误字段要滚动到可见区');
    assert.match(source, /dev-field-error/,
        '错误提示要贴在字段旁');
    assert.match(source, /clearFieldErrors/,
        '输入修正后要清除红框与提示');
});
