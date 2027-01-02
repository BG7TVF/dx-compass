import {createI18n} from '../shared/core/i18n.mjs';
import {formatClock, clockOptions} from '../shared/core/clock.mjs';
import {contestCountdown} from '../shared/contest/countdown.mjs';
import {subscribeWS} from '../shared/core/transport.mjs';
import {createMonitoringClient} from '../shared/monitoring/client.mjs';
import {loadLocalSettings} from './settings-model.mjs?v=2.4.1';
import {createLegacyTranslator} from './legacy-i18n.mjs';
import {$} from './ui.mjs';
import {createSpotPage} from './pages/spot-page.mjs?v=2.4.40';
import {createQsoPage} from './pages/qso-page.mjs?v=2.4.20';
import {createRecordsPage} from './pages/records-page.mjs';
import {createSettingsPage} from './pages/settings-page.mjs?v=2.4.40';
import {createPropagationPage} from './pages/propagation-page.mjs';
import {createOpPage} from './pages/op-page.mjs?v=2.4.60';
import {createDevicesPage} from './pages/devices-page.mjs?v=2.4.17';
import {createOpCompetitionPage} from './pages/op-competition-page.mjs';
import {createBandStatsPage} from './pages/band-stats-page.mjs';
import {createRadioInfoPage} from './pages/radio-info-page.mjs';
import {createAuth} from './pages/auth-page.mjs';
import {handleLoggerCoexist} from './coexist.mjs';
import {createVoiceAlert} from '../shared/alerts/voice.mjs';
import {fadeTickMs, pruneTickMs} from '../shared/map/marker-life.mjs';

async function start() {
    const i18n = createI18n({lang: 'zh'});
    const settings = loadLocalSettings(localStorage, i18n.languages);
    i18n.setLanguage(settings.lang);
    const ctx = {
        settings, i18n,
        t: createLegacyTranslator(i18n, () => settings.lang),
        monitoring: createMonitoringClient()
    };
    ctx.voice = createVoiceAlert({
        getSettings: () => settings,
        getLanguage: () => settings.lang
    });
    ctx.auth = createAuth(ctx);
    ctx.spot = createSpotPage(ctx);
    ctx.qso = createQsoPage(ctx);
    ctx.records = createRecordsPage(ctx);
    ctx.prop = createPropagationPage(ctx);
    ctx.op = createOpPage(ctx);
    ctx.devices = createDevicesPage(ctx);
    ctx.opComp = createOpCompetitionPage(ctx);
    ctx.bandStats = createBandStatsPage(ctx);
    ctx.radioInfo = createRadioInfoPage(ctx);
    ctx.settingsPage = createSettingsPage(ctx);
    // Pages that write ctx.settings directly pass the keys they changed, so a
    // save cannot flush someone else's half-finished edit.
    ctx.saveSettings = patch => ctx.settingsPage.save(patch);

    ctx.auth.bind();
    ctx.auth.onChange(state => {
        /* 未登录或会话失效时，离开设置页/设备页并隐藏入口按钮；其它页面继续只读可用。 */
        ctx.settingsPage.closeConfig();
        if (ctx.qso.state.view === 'dev') ctx.qso.setViewMode('spots');
        ['#btnDevView', '#btnConfig'].forEach(selector => {
            const element = $(selector);
            if (element) element.classList.toggle('hidden', !state.authenticated);
        });
    });
    ctx.auth.onLogin(() => {
        /* 未登录时本地改过的设置只存在 localStorage，登录后补一次整包 diff。 */
        void ctx.settingsPage.flush();
    });
    await ctx.auth.refresh();

    await ctx.settingsPage.pull();
    ctx.settingsPage.applyTheme(settings.theme);
    ctx.spot.init();
    ctx.qso.init();
    ctx.prop.init();
    ctx.op.init();
    ctx.devices.init();
    ctx.opComp.init();
    ctx.bandStats.init();
    ctx.radioInfo.init();
    ctx.settingsPage.bind();
    ctx.settingsPage.applyLang();
    ctx.records.init();
    await ctx.settingsPage.loadConfig();
    void ctx.qso.loadStation();
    void ctx.monitoring.start(true);

    // 三个统计视图各自只读端点，这里仅在有相关报文时催一次刷新，
    // 让页面实时感与 devices 页一致；数据来源仍是那三个端点，不引入旁路。
    function refreshStats(reason) {
        if (ctx.qso.state.view === 'opcomp') ctx.opComp.refresh();
        if (ctx.qso.state.view === 'bandstats') ctx.bandStats.refresh();
        if (ctx.qso.state.view === 'radiostats') ctx.radioInfo.refresh();
    }

    ctx.ws = subscribeWS({
        url: '/ws',
        onState: state => ctx.spot.setConnState(state),
        onOpen: () => ctx.monitoring.handleOpen(),
        onMessage: message => {
            switch (message && message.type) {
                case 'radio':
                case 'score':
                case 'frequencyClaims':
                    ctx.qso.handleStationMessage(message);
                    ctx.op.handleStation();
                    refreshStats('station');
                    break;
                case 'qso':
                    ctx.qso.handleQso(message);
                    ctx.op.handleQso(message);
                    refreshStats('qso');
                    break;
                case 'qsoDelete':
                    ctx.qso.handleQsoDelete(message);
                    ctx.op.handleDelete(message);
                    refreshStats('qsoDelete');
                    break;
                case 'settings':
                    ctx.settingsPage.applyRemote(message);
                    break;
                case 'alert':
                    ctx.qso.showRuleAlert(message);
                    ctx.op.showRuleAlert(message);
                    break;
                case 'devices':
                    if (ctx.qso.state.view === 'dev') void ctx.devices.refresh({force: true});
                    /* 广播体透传：联动的 switch_follow_up/antenna_id 要靠它触发补刷。 */
                    ctx.op.handleDevices(message);
                    break;
                case 'loggerCoexist':
                    handleLoggerCoexist(message, ctx.t);
                    break;
                default:
                    ctx.spot.handleSpot(message);
                    ctx.op.handleSpot(message);
            }
        }
    });

    function refreshClock() {
        const options = clockOptions(ctx.settings);
        const label = options.timeZone === 'local' ? ctx.t('nav.local') : 'UTC';
        $('#utcClock').textContent = `${label}: ${formatClock(new Date(), options)}`;
    }
    ctx.refreshClock = refreshClock;

    /* Header countdown mirrors the selected contest. The server owns the
     * ended -> cleared transition; the client only hides a stale window. */
    function refreshCountdown() {
        const box = $('#contestCountdown');
        if (!box) return;
        // 比赛名不再来自设置（已从 schema 删除），改由 N1MM 报文写入站态 contest 字段，
        // 与 contestStart/End 的窗口设置合并后喂给倒计时；报文未到则退回窗口设置本身。
        const station = ctx.qso && ctx.qso.state && ctx.qso.state.station;
        const liveContest = station && station.contest ? String(station.contest).trim() : '';
        const state = contestCountdown(
            liveContest ? Object.assign({}, ctx.settings, {contestName: liveContest}) : ctx.settings);
        if (state.phase === 'before' || state.phase === 'running') {
            const text = state.phase === 'before'
                ? ctx.t('contest.countdown.toStart', {d: state.days, h: state.hours, m: state.minutes})
                : ctx.t('contest.countdown.toEnd', {h: state.hours, m: state.minutes, s: state.seconds});
            box.textContent = state.window.name ? `${state.window.name} · ${text}` : text;
            box.dataset.phase = state.phase;
            box.classList.remove('hidden');
            return;
        }
        box.textContent = '';
        delete box.dataset.phase;
        box.classList.add('hidden');
    }
    ctx.refreshCountdown = refreshCountdown;

    let lastClock = 0;
    let lastCountdown = 0;
    let lastTick = 0;
    let lastPrune = 0;
    const clampSec = (value, fallback, min, max) => {
        const number = Number(value);
        return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
    };

    setInterval(() => {
        const now = Date.now();
        if (now - lastClock >= clampSec(ctx.settings.clockSec, 1, 1, 60) * 1000) {
            lastClock = now;
            refreshClock();
        }
        if (now - lastCountdown >= 1000) {
            lastCountdown = now;
            refreshCountdown();
        }
        if (ctx.qso.state.view === 'qso') ctx.qso.updateQsoAge();
    }, 250);
    setInterval(() => {
        const now = Date.now();
        if (now - lastTick >= fadeTickMs(ctx.settings)) {
            lastTick = now;
            ctx.spot.tick(now);
            ctx.qso.tick(now);
            ctx.op.tick?.(now);
        }
        if (now - lastPrune >= pruneTickMs(ctx.settings)) {
            lastPrune = now;
            ctx.spot.prune(now);
            ctx.op.prune?.(now);
        }
    }, 1000);
    window.addEventListener('resize', () => {
        if (ctx.qso.state.view === 'spots') ctx.spot.refreshMaps();
        else if (ctx.qso.state.view === 'qso') ctx.qso.refreshMap();
        else if (ctx.qso.state.view === 'op') ctx.op.resize();
        else if (ctx.qso.state.view === 'dev') ctx.devices.resize?.();
        else if (ctx.qso.state.view === 'bandstats') ctx.bandStats.resize();
        else ctx.prop.resize();
    });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { void start(); }, {once: true});
else void start();
