// 打印席位计划、电台状态与 band_link 快照，便于逐项对照。
import {api, login, section} from '/workspace/dx-compass-a4emwlpd/verification/e2e-scripts/api.mjs';

await login();
const snap = await api('/api/devices');
const plan = snap.body.seat_plan || {};
console.log('seat_plan', JSON.stringify(plan.seats, null, 0));
const state = await api('/api/station/state');
const radios = (state.body && state.body.radios) || {};
for (const key of Object.keys(radios)) {
    const radio = radios[key] || {};
    console.log('radio', key, 'freqKhz=', radio.freqKhz, 'mode=', radio.mode,
        'opCall=', radio.opCall, 'ts=', radio.ts);
}
section('band_link');
console.log(JSON.stringify(snap.body.band_link));
section('ownership.by_seat');
console.log(JSON.stringify(snap.body.ownership && snap.body.ownership.by_seat));
