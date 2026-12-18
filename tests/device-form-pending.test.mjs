import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';

import {
    mergeFormValues,
    readFormValues,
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
