'use strict';

/**
 * 回归：清除 HamQTH 不应影响 QRZ；配置缺失时不得报告「已登录」。
 */

const test = require('node:test');
const assert = require('node:assert');
const {saveQrz, qrzState} = require('../lib/settings/service.js');
const qrz = require('../lib/qsos/qrz.js');

function fakeFlow(initial) {
    const store = Object.assign({}, initial);
    return {
        get: key => store[key],
        set: (key, value) => {
            if (value === null || value === undefined) delete store[key];
            else store[key] = value;
        }
    };
}

test('清除 HamQTH 保留 QRZ 账号与口令', () => {
    const flow = fakeFlow({
        qrzuser: 'bg7tvf', qrzpass: 'secret', qrzkey: 'token-1',
        hamqthuser: 'old', hamqthpass: 'oldpass'
    });
    const result = saveQrz(flow, {hamqthUser: '', hamqthPass: ''});
    assert.equal(flow.get('qrzuser'), 'bg7tvf');
    assert.equal(flow.get('qrzpass'), 'secret');
    assert.equal(result.payload.configured, true);
    assert.equal(result.payload.hamqthConfigured, false);
});

test('清除 QRZ 同时作废会话与过期时间', () => {
    const flow = fakeFlow({
        qrzuser: 'bg7tvf', qrzpass: 'secret',
        qrzkey: 'token-1', qrzkeyexpire: 'Sun Oct 17 14:42:53 2027'
    });
    saveQrz(flow, {username: '', password: ''});
    assert.equal(flow.get('qrzuser'), undefined);
    assert.equal(flow.get('qrzkey'), undefined);
    assert.equal(flow.get('qrzkeyexpire'), undefined);
});

test('清除 QRZ 同时重置登录失败元数据', () => {
    const flow = fakeFlow({qrzuser: 'bg7tvf', qrzpass: 'secret'});
    qrz.noteLoginFail('invalid api key');
    assert.equal(qrz.loginStatus().error, 'invalid api key');
    saveQrz(flow, {username: '', password: ''});
    const state = qrzState(flow);
    assert.equal(state.loginBlocked, false);
    assert.equal(state.loginError, '');
    assert.equal(state.loginRetryAt, null);
    assert.equal(qrz.loginStatus().error, '');
    assert.equal(qrz.loginStatus().fails, 0);
});

test('只剩 qrzkey 但账号缺失时不显示已登录', () => {
    const flow = fakeFlow({qrzkey: 'stale-token', qrzkeyexpire: 'Sun Oct 17 14:42:53 2027'});
    const state = qrzState(flow);
    assert.equal(state.configured, false);
    assert.equal(state.session, false);
    assert.equal(state.sessionExpire, '');
});

test('HamQTH 只填用户名不算已配置', () => {
    const flow = fakeFlow({hamqthuser: 'bg7tvf'});
    const state = qrzState(flow);
    assert.equal(state.hamqthConfigured, false);
});
