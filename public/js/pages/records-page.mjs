import {getJson, postJson} from '../../shared/core/transport.mjs';
import {clearSpots, createSpotStore, fetchSpots} from '../../shared/data/spots.mjs';
import {createPoller} from '../../shared/monitoring/poller.mjs';
import {getStationState} from '../../shared/data/station.mjs';
import {$, $$, escapeHtml, formatTime, modeBadge, showConfirm, showToast, signalClass, snrClass} from '../ui.mjs';

export function dtLocalToMdHm(value) {
    const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
    if (!match) return null;
    return `${parseInt(match[2], 10)}-${parseInt(match[3], 10)} ${parseInt(match[4], 10)}:${match[5]}`;
}

export function mdHmToDtLocal(value, now = new Date()) {
    const match = String(value || '').match(/^(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{1,2})$/);
    if (!match) return '';
    const pad = number => String(number).padStart(2, '0');
    return `${now.getUTCFullYear()}-${pad(match[1])}-${pad(match[2])}T${pad(match[3])}:${pad(match[4])}`;
}

function recordingSpotUrl(call, limit) {
    const query = new URLSearchParams();
    if (call) query.set('call', call);
    if (limit !== undefined) query.set('limit', String(limit));
    const suffix = query.toString();
    return `/api/recording/spots${suffix ? `?${suffix}` : ''}`;
}

export function createRecordsPage(ctx) {
    const store = createSpotStore();
    const state = {view: 'all', status: null};
    let sequence = 0, refreshTimer = null;

    /* ---------- 黑匣子视图：只读历史留痕，绝不冒充实时值 ---------- */

    /** 与 lib/storage/history-sql.js 的 QUERYABLE 白名单一致（表名直接展示，便于对账）。 */
    const BB_TABLES = [
        'device_telemetry', 'prop_metric_history', 'region_corrections',
        'operator_events', 'radio_state_history', 'score_history', 'n1mm_packets',
        'raw_payloads', 'scp_batches', 'scp_entries', 'callsign_positions',
        'alert_hits', 'advice_events', 'system_events', 'contest_rules'
    ];
    /** 长文本列排到最后，避免把关键列挤出可视区。 */
    const BB_TAIL_COLS = ['detail', 'raw', 'payload', 'parsed', 'rules_json', 'changes', 'value_text', 'prev_value_text'];
    const bb = {table: BB_TABLES[0], cols: []};

    function timeKey(row) {
        if ('ts' in row) return 'ts';
        if ('updated_ts' in row) return 'updated_ts';
        if ('batch_ts' in row) return 'batch_ts';
        return null;
    }

    function syncBbCols() {
        const select = $('#bbCol');
        if (!select) return;
        const cols = bb.cols.filter(col => BB_TAIL_COLS.indexOf(col) === -1);
        const current = select.value;
        select.innerHTML = `<option value="">${escapeHtml(ctx.t('records.hist.noFilter'))}</option>` +
            cols.map(col => `<option value="${escapeHtml(col)}">${escapeHtml(col)}</option>`).join('');
        select.value = cols.indexOf(current) !== -1 ? current : '';
        /* 输入框直接用选中的列名当占位符：列名是库里的真实字段，比翻成 11 种语言更好懂。 */
        const valueBox = $('#bbVal');
        if (valueBox) valueBox.placeholder = select.value || '';
    }

    function populateBbTables() {
        const select = $('#bbTable');
        if (!select) return;
        const current = bb.table;
        select.innerHTML = BB_TABLES.map(name => `<option value="${name}">${name}</option>`).join('');
        select.value = BB_TABLES.indexOf(current) !== -1 ? current : BB_TABLES[0];
        bb.table = select.value;
        syncBbCols();
    }

    function renderHistory(rows) {
        const head = $('#bbHead'), body = $('#bbBody');
        if (!head || !body) return;
        if (!rows.length) {
            bb.cols = [];
            head.innerHTML = '';
            body.innerHTML = `<tr><td class="rec-op-empty">${escapeHtml(ctx.t('records.hist.none'))}</td></tr>`;
            $('#recordsFooter').textContent = ctx.t('records.hist.rows')(0);
            return;
        }
        const stamp = timeKey(rows[0]);
        const keys = Object.keys(rows[0]);
        const ordered = keys.filter(key => key === stamp)
            .concat(keys.filter(key => key !== stamp && BB_TAIL_COLS.indexOf(key) === -1))
            .concat(BB_TAIL_COLS.filter(name => keys.indexOf(name) !== -1));
        head.innerHTML = ordered.map(key => `<th>${escapeHtml(key)}</th>`).join('');
        body.innerHTML = rows.map(row => '<tr>' + ordered.map(key => {
            const value = row[key];
            if (value === null || value === undefined) return '<td class="bb-cell"></td>';
            const text = key === stamp ? formatTime(value, ctx.settings) : String(value);
            const clipped = key !== stamp && text.length > 48;
            const cls = 'bb-cell' + (typeof value === 'number' ? ' bb-num' : '');
            return `<td class="${cls}"${clipped ? ` title="${escapeHtml(text)}"` : ''}>` +
                `${escapeHtml(clipped ? `${text.slice(0, 48)}…` : text)}</td>`;
        }).join('') + '</tr>').join('');
        $('#recordsFooter').textContent = ctx.t('records.hist.rows')(rows.length);
    }

    async function refreshHistory() {
        const hint = $('#bbHint');
        if (hint) hint.textContent = ctx.t('records.hist.hint');
        const query = new URLSearchParams({limit: '300'});
        const col = $('#bbCol') ? $('#bbCol').value : '';
        const value = $('#bbVal') ? $('#bbVal').value.trim() : '';
        if (col && value) {
            query.set('col', col);
            query.set('val', value);
        }
        try {
            const data = await getJson(`/api/history/${bb.table}?${query}`);
            const rows = Array.isArray(data && data.rows) ? data.rows : [];
            bb.cols = rows.length ? Object.keys(rows[0]) : [];
            renderHistory(rows);
        } catch {
            renderHistory([]);
            showToast(ctx.t('records.hist.fail'));
        }
        syncBbCols();
    }

    /** 切换视图时只让一组容器可见，历史视图不参与 SPOT 轮询刷新。 */
    function applyView() {
        const hist = state.view === 'hist';
        const spots = $('#spotsTableWrap'), bar = $('#bbBar'), wrap = $('#bbWrap'), op = $('#opRecSection');
        if (spots) spots.classList.toggle('hidden', hist);
        if (bar) bar.classList.toggle('hidden', !hist);
        if (wrap) wrap.classList.toggle('hidden', !hist);
        if (op) op.classList.toggle('hidden', hist);
    }

    async function rowsForCurrentView(limit) {
        const call = $('#recordCallSelect').value;
        if (state.view === 'rec') return getJson(recordingSpotUrl(call, limit));
        const rows = await fetchSpots({call, limit});
        store.clear();
        store.replay(rows);
        return store.select({call, newestFirst: true, limit});
    }

    function renderRows(rows, recorded) {
        const body = $('#recordsBody');
        body.innerHTML = '';
        for (const row of rows) {
            const tr = document.createElement('tr');
            if (recorded) {
                tr.innerHTML = `<td>${escapeHtml(row.date || '')}</td><td>${escapeHtml(row.time || '')}</td><td>${escapeHtml(row.call || '')}</td><td>${escapeHtml(row.de)}</td><td>${escapeHtml(row.band || '')}</td><td>${escapeHtml(row.freq || '')}</td><td>${modeBadge(row.mode)}</td><td>${escapeHtml(row.detail || '')}</td><td class="${snrClass(row)}">${row.snr ?? ''}</td><td>${row.distance_km || ''}</td><td title="${escapeHtml(row.comment || '')}">${escapeHtml(String(row.comment || '').substring(0, 30))}</td>`;
            } else {
                /* 「被监听」这一列要回退到 spot_call：PSKR 的区域邻台行（两端都不在
                 * 监听名单、只是落在本台大网格）在服务端是有意把 monitored_call 置空的
                 * ——这是为了不把它冒充成「名单里的台」（lib/spots/service.js 的注释就
                 * 写了「置空后展示层回退到 spot_call=DX 本身」），但记录表一直没做这个
                 * 回退，于是这类行显示成「只有监听台、被监听一片空白」，看上去像数据坏
                 * 了。回退值是这条 SPOT 里真正被听到的那一端，语义和表头对得上。SPOT 分屏
                 * 的弹窗早就是这么写的（spot.monitored_call || spot.spot_call）。 */
                tr.innerHTML = `<td>${formatTime(row.timestamp, ctx.settings)}</td><td>${escapeHtml(row.monitored_call || row.spot_call || '')}</td><td>${escapeHtml(row.de)}</td><td>${escapeHtml(row.freq || '')}</td><td>${modeBadge(row.mode)}</td><td class="${signalClass(row)}">${escapeHtml(row.signal || '')}</td><td class="${snrClass(row)}">${row.snr ?? ''}</td><td>${row.distance_km || ''}</td><td title="${escapeHtml(row.comment || '')}">${escapeHtml(String(row.comment || '').substring(0, 30))}</td>`;
            }
            body.appendChild(tr);
        }
        $('#recordsFooter').textContent = ctx.t('recordsN')(rows.length);
    }

    async function refresh() {
        if (state.view === 'hist') {
            await refreshHistory();
            return;
        }
        const current = ++sequence, recorded = state.view === 'rec';
        const head = [...ctx.t(recorded ? 'headRec' : 'headAll')];
        if (!recorded && ctx.settings.timeZone === 'local' && head.length) {
            head[0] = ctx.t('records.timeLocal');
        }
        $('#recordsHead').innerHTML = head.map(text => `<th>${text}</th>`).join('');
        try {
            const rows = await rowsForCurrentView();
            if (current !== sequence) return;
            renderRows(rows, recorded);
        } catch {
            if (current === sequence) showToast(ctx.t('loadFail'));
        }
    }

    function refreshSoon() {
        if (refreshTimer) return;
        refreshTimer = setTimeout(() => {
            refreshTimer = null;
            void refresh();
        }, 2000);
    }

    /* 操作员记录：名单不再来自设置，由 N1MM 上报在服务端累积成 operator_history。 */
    const opRec = {seatMap: {}, seatMapAt: 0};

    /**
     * 实时席位键 → 席位号的映射来自 /api/devices 的 seat_plan.key_to_no。
     * 席位计划变化不频繁，缓存一分钟，映射不到就退回显示原始席位键。
     */
    async function seatNumberMap() {
        if (Date.now() - opRec.seatMapAt < 60000) return opRec.seatMap;
        try {
            const snapshot = await getJson('/api/devices');
            opRec.seatMap = (snapshot && snapshot.seat_plan && snapshot.seat_plan.key_to_no) || {};
            opRec.seatMapAt = Date.now();
        } catch {
            // 设备快照拉不到不影响历史本身，继续用上一次（或空）映射。
        }
        return opRec.seatMap;
    }

    function renderOperatorHistory(history, seatMap) {
        const title = $('#opRecTitle'), head = $('#opRecHead'), body = $('#opRecBody');
        if (!head || !body) return;
        if (title) title.textContent = ctx.t('records.opRec.title');
        head.innerHTML = [ctx.t('records.opRec.seat'), ctx.t('records.opRec.operator'), ctx.t('records.opRec.start')]
            .map(text => `<th>${escapeHtml(text)}</th>`).join('');
        if (!history.length) {
            body.innerHTML = `<tr><td colspan="3" class="rec-op-empty">${escapeHtml(ctx.t('records.opRec.none'))}</td></tr>`;
            return;
        }
        body.innerHTML = history.map(item => {
            const seat = seatMap[String(item.seat)];
            return `<tr><td>${escapeHtml(seat === undefined ? String(item.seat || '') : String(seat))}</td>` +
                `<td>${escapeHtml(item.operator || '—')}</td>` +
                `<td>${escapeHtml(formatTime(item.start_ts, ctx.settings))}</td></tr>`;
        }).join('');
    }

    async function refreshOperatorHistory() {
        try {
            const station = await getStationState();
            const history = Array.isArray(station && station.operator_history) ? station.operator_history : [];
            renderOperatorHistory(history, await seatNumberMap());
        } catch {
            // station/state 暂时不可用时保留上一次的历史表，不打断录制控件的刷新。
        }
    }

    function populateCallSelect() {
        const select = $('#recordCallSelect'), current = select.value;
        select.innerHTML = `<option value="">${ctx.t('allCalls')}</option>`;
        for (const call of ctx.spot.state.callsigns.filter(Boolean)) {
            const option = document.createElement('option');
            option.value = call;
            option.textContent = call;
            select.appendChild(option);
        }
        select.value = current;
    }

    function renderRecordingStatus(rec, syncInputs) {
        state.status = rec;
        const dot = $('#recDot'), text = $('#recStatus'), button = $('#btnRecToggle');
        if (rec.active) {
            dot.className = 'rec-dot active';
            const since = rec.startedAt ? `${rec.startedAt.substring(5, 16).replace('T', ' ')}Z` : '';
            text.textContent = (rec.manual ? ctx.t('recManual') : ctx.t('recSched')) +
                (since ? ` ${ctx.t('since')} ${since}` : '');
            button.textContent = ctx.t('stopRec');
            button.classList.add('recording');
        } else {
            dot.className = rec.schedule ? 'rec-dot scheduled' : 'rec-dot idle';
            text.textContent = rec.schedule
                ? `${ctx.t('scheduled')}: ${rec.schedule.start} → ${rec.schedule.end} UTC`
                : ctx.t('notRecording');
            button.textContent = ctx.t('record');
            button.classList.remove('recording');
        }
        if (syncInputs && rec.schedule) {
            $('#recStart').value = mdHmToDtLocal(rec.schedule.start);
            $('#recEnd').value = mdHmToDtLocal(rec.schedule.end);
        }
    }

    async function refreshRecordingStatus(syncInputs = false) {
        try {
            renderRecordingStatus(await getJson('/api/recording'), syncInputs);
        } catch {
            // Keep the last known recording state during a backend restart.
        }
    }

    async function action(body) {
        try {
            return await postJson('/api/recording', body);
        } catch (error) {
            throw new Error(error.body && error.body.error || error.message);
        }
    }

    async function toggleRecording() {
        const stopping = state.status && state.status.active;
        try {
            await action({action: stopping ? 'stop' : 'start'});
            showToast(stopping ? ctx.t('recStopped') : ctx.t('recStarted'));
            await refreshRecordingStatus();
            if (state.view === 'rec') await refresh();
        } catch (error) {
            showToast(`Recording: ${error.message}`);
        }
    }

    async function setSchedule() {
        const start = dtLocalToMdHm($('#recStart').value), end = dtLocalToMdHm($('#recEnd').value);
        if (!start || !end) {
            showToast(ctx.t('pickDt'));
            return;
        }
        try {
            await action({action: 'schedule', start, end});
            showToast(ctx.t('schedOk'));
            await refreshRecordingStatus(true);
        } catch (error) {
            showToast(`Schedule: ${error.message}`);
        }
    }

    async function clearSchedule() {
        try {
            await action({action: 'unschedule'});
            $('#recStart').value = '';
            $('#recEnd').value = '';
            showToast(ctx.t('schedCleared'));
            await refreshRecordingStatus(true);
        } catch (error) {
            showToast(`Schedule: ${error.message}`);
        }
    }

    async function exportCsv() {
        const call = $('#recordCallSelect').value, recorded = state.view === 'rec';
        const headers = recorded
            ? ['date', 'time', 'call', 'de', 'band', 'freq', 'mode', 'detail', 'snr', 'signal', 'distance_km', 'comment']
            : ['timestamp', 'monitored_call', 'de', 'freq', 'spot_call', 'mode', 'signal', 'snr', 'distance_km', 'distance_miles', 'comment'];
        try {
            const rows = recorded ? await getJson(recordingSpotUrl(call, 10000)) : await fetchSpots({call, limit: 10000});
            const csv = [headers.join(',')].concat(rows.map(row => headers.map(header => {
                const value = row[header] === null || row[header] === undefined ? '' : String(row[header]);
                return `"${value.replace(/"/g, '""')}"`;
            }).join(','))).join('\n');
            const url = URL.createObjectURL(new Blob([csv], {type: 'text/csv'}));
            const link = document.createElement('a');
            link.href = url;
            link.download = `dxcompass-${recorded ? 'recording' : 'spots'}-${call || 'all'}-${Date.now()}.csv`;
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 0);
            showToast(ctx.t('csvOk'));
        } catch {
            showToast(ctx.t('loadFail'));
        }
    }

    async function clearDatabase() {
        const confirmed = await showConfirm(ctx, ctx.t('askClearDb'), {
            title: ctx.t('clearDb'), okText: ctx.t('danger'), danger: true
        });
        if (!confirmed) return;
        try {
            await clearSpots();
            showToast(ctx.t('cleared'));
            await refresh();
        } catch {
            showToast(ctx.t('clearFail'));
        }
    }

    const poller = createPoller(async () => {
        await refreshRecordingStatus();
        await refreshOperatorHistory();
        if (state.status && state.status.active && state.view === 'rec') await refresh();
    }, {
        intervalMs: () => {
            const value = Number(ctx.settings && ctx.settings.recordsRefreshSec);
            return Math.min(300, Math.max(5, Number.isFinite(value) ? value : 15)) * 1000;
        },
        immediate: false
    });

    function bind() {
        $('#btnRefreshRecords').addEventListener('click', () => {
            void refresh();
            void refreshOperatorHistory();
        });
        $('#btnExportCsv').addEventListener('click', exportCsv);
        $('#recordCallSelect').addEventListener('change', refresh);
        $('#btnClearDb').addEventListener('click', clearDatabase);
        $('#btnRecToggle').addEventListener('click', toggleRecording);
        $('#btnRecSched').addEventListener('click', () => $('#recSchedForm').classList.toggle('hidden'));
        $('#btnRecSchedSet').addEventListener('click', setSchedule);
        $('#btnRecSchedClear').addEventListener('click', clearSchedule);
        $$('.rec-tab').forEach(tab => tab.addEventListener('click', () => {
            state.view = tab.dataset.view;
            $$('.rec-tab').forEach(item => item.classList.toggle('active', item === tab));
            applyView();
            void refresh();
        }));
        populateBbTables();
        const bbTable = $('#bbTable'), bbCol = $('#bbCol'), bbVal = $('#bbVal'), bbLoad = $('#bbLoad');
        if (bbTable) bbTable.addEventListener('change', () => {
            bb.table = bbTable.value || BB_TABLES[0];
            bb.cols = [];
            syncBbCols();
            void refresh();
        });
        if (bbCol) bbCol.addEventListener('change', () => void refresh());
        if (bbLoad) bbLoad.addEventListener('click', () => void refresh());
        if (bbVal) bbVal.addEventListener('keydown', event => {
            if (event.key === 'Enter') void refresh();
        });
    }

    function init() {
        bind();
        applyView();
        void refreshRecordingStatus(true);
        void refresh();
        void refreshOperatorHistory();
        poller.start();
    }

    function applyLang() {
        populateCallSelect();
        populateBbTables();
        void refreshRecordingStatus();
        void refresh();
        opRec.seatMapAt = 0;
        void refreshOperatorHistory();
    }

    return {state, init, refresh, refreshSoon, populateCallSelect, applyLang, refreshRecordingStatus};
}
