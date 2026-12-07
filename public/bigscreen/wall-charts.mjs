/* Wall-only canvas charts. Input rows come from shared repositories; this
 * module owns binning and drawing only, never transport or business lookups. */

const $ = selector => document.querySelector(selector);
const COLORS = {qso: '#35d6a4', myspot: '#4cc9f0', score: '#ffb347'};

export function canvasBox(cv) {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(60, cv.clientWidth);
    const h = Math.max(20, cv.clientHeight);
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return {ctx, w, h};
}

/**
 * 读数卡内嵌的迷你趋势线（sparkline）——画法逐条照搬传播地图
 * propagation-page.mjs 的 drawSpark：折线 + 0.18 alpha 的面积填充 + 末端一个
 * 2.4px 圆点，DPR 缩放，上下各留 2px，平顶序列硬撑开 1 的量程免得压成一条线，
 * X 射线这类跨数量级的序列走 log10。区别只在颜色由调用方给（大屏色板）。
 * 大屏的「空间天气」卡不再有卡外的那条 30 天序列轮播：12 张卡各带一条同源
 * sparkline，序列直接画在数字下面。
 */
export function drawCardSpark(canvas, values, color, logScale) {
    if (!canvas || !values || values.length < 2) return;
    const {ctx, w, h} = canvasBox(canvas);
    ctx.clearRect(0, 0, w, h);
    const pad = 2;
    const series = logScale
        ? values.map(value => Math.log10(Math.max(value, 1e-9))) : values;
    let min = Math.min(...series);
    let max = Math.max(...series);
    if (max === min) max = min + 1;
    const step = (w - pad * 2) / (series.length - 1);
    const y = value => pad + (1 - (value - min) / (max - min)) * (h - pad * 2);
    ctx.beginPath();
    series.forEach((value, index) => {
        const x = pad + index * step;
        if (!index) ctx.moveTo(x, y(value));
        else ctx.lineTo(x, y(value));
    });
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.2;
    ctx.stroke();
    ctx.lineTo(pad + (series.length - 1) * step, h);
    ctx.lineTo(pad, h);
    ctx.closePath();
    ctx.globalAlpha = 0.18;
    ctx.fillStyle = color;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.arc(w - pad, y(series[series.length - 1]), 2.4, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
}

export function perMinute(rows, minutes, now = Date.now()) {
    const bins = new Array(minutes).fill(0);
    rows.forEach(row => {
        const t = new Date(row.timestamp).getTime();
        if (!isFinite(t)) return;
        const age = Math.floor((now - t) / 60000);
        if (age >= 0 && age < minutes) bins[minutes - 1 - age]++;
    });
    return bins;
}

export function perHour(rows, hours, now = Date.now()) {
    const bins = new Array(hours).fill(0);
    rows.forEach(row => {
        const t = new Date(row.timestamp).getTime();
        if (!isFinite(t)) return;
        const age = Math.floor((now - t) / 3600000);
        if (age >= 0 && age < hours) bins[hours - 1 - age]++;
    });
    return bins;
}

export function drawBars(selector, bins, color) {
    const cv = $(selector);
    if (!cv) return 0;
    const {ctx, w, h} = canvasBox(cv);
    ctx.clearRect(0, 0, w, h);
    const peak = Math.max(0, ...bins);
    const max = Math.max(1, peak);
    const bw = w / bins.length;
    ctx.fillStyle = 'rgba(122,168,255,0.14)';
    ctx.fillRect(0, h - 1, w, 1);
    bins.forEach((value, i) => {
        const bh = (value / max) * (h - 6);
        if (bh <= 0) return;
        ctx.globalAlpha = 0.3 + 0.7 * (i + 1) / bins.length;
        ctx.fillStyle = color;
        ctx.fillRect(i * bw + 0.5, h - 1 - bh, Math.max(1, bw - 1.2), bh);
    });
    ctx.globalAlpha = 1;
    return peak;
}

export function drawLine(selector, values, color, options) {
    const cv = $(selector);
    if (!cv || values.length < 2) return;
    const {ctx, w, h} = canvasBox(cv);
    ctx.clearRect(0, 0, w, h);
    /* X-ray flux spans several orders of magnitude, so that series is drawn
     * against log10 while every other metric keeps the plain linear scale. */
    const series = options && options.log
        ? values.map(value => Math.log10(Math.max(value, 1e-9))) : values;
    const lo = Math.min(...series);
    const hi = Math.max(...series);
    const span = hi - lo || 1;
    const px = i => 1 + (i / (series.length - 1)) * (w - 2);
    const py = value => h - 3 - ((value - lo) / span) * (h - 7);
    ctx.beginPath();
    series.forEach((value, i) => {
        if (i) ctx.lineTo(px(i), py(value));
        else ctx.moveTo(px(i), py(value));
    });
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.4;
    ctx.stroke();
    ctx.lineTo(px(values.length - 1), h - 1);
    ctx.lineTo(px(0), h - 1);
    ctx.closePath();
    ctx.globalAlpha = 0.16;
    ctx.fillStyle = color;
    ctx.fill();
    ctx.globalAlpha = 1;
}

/* 多序列折线：与 drawLine 共用 canvasBox，但一次叠画多条线并共用一条纵轴量程，
 * 用于「各波段 QSO 速率」「OP 速率趋势」这类要靠横向对比读图的图。单条 drawLine
 * 每次开头 clearRect、只画一条，无法叠到同一画布，故另起此原语。全零窗口不留在
 * 纯黑——沿用分组柱的空态约定，居中画破折号。
 * seriesList: [{values:number[], color, alpha?, label?}]，各序列按索引对齐同一时间轴。 */
export function drawMultiLine(selector, seriesList, options) {
    const cv = $(selector);
    if (!cv) return;
    const {ctx, w, h} = canvasBox(cv);
    ctx.clearRect(0, 0, w, h);
    const usable = (seriesList || []).filter(entry => entry &&
        Array.isArray(entry.values) && entry.values.length >= 2);
    if (!usable.length) {
        drawChartDash(ctx, w, h);
        return;
    }
    const len = Math.max(...usable.map(entry => entry.values.length));
    let lo = Infinity, hi = -Infinity, peak = 0;
    for (const entry of usable) {
        for (const value of entry.values) {
            if (value < lo) lo = value;
            if (value > hi) hi = value;
            if (value > peak) peak = value;
        }
    }
    if (!isFinite(lo)) { lo = 0; hi = 1; }
    const span = (hi - lo) || 1;
    const padTop = options && options.padTop != null ? options.padTop : 5;
    const padBottom = options && options.padBottom != null ? options.padBottom : 5;
    const plotH = Math.max(6, h - padTop - padBottom);
    const lineW = options && options.lineW ? options.lineW : 1.6;
    const px = i => 1 + (i / (len - 1)) * (w - 2);
    const py = value => padTop + (1 - (value - lo) / span) * plotH;
    for (const entry of usable) {
        ctx.beginPath();
        entry.values.forEach((value, i) => {
            if (i) ctx.lineTo(px(i), py(value));
            else ctx.moveTo(px(i), py(value));
        });
        ctx.strokeStyle = entry.color || '#7aa8ff';
        ctx.lineWidth = lineW;
        ctx.globalAlpha = entry.alpha == null ? 1 : entry.alpha;
        ctx.stroke();
    }
    ctx.globalAlpha = 1;
    if (!peak) drawChartDash(ctx, w, h);
}

function drawChartDash(ctx, w, h) {
    ctx.font = Math.max(16, Math.round(h * 0.4)) + 'px "JetBrains Mono", monospace';
    ctx.fillStyle = '#98a8bd';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('—', w / 2, h / 2);
}

/* 逐分钟节奏：把旧版的三张卡（QSO 速率 / QSO 趋势 / SPOT 趋势）合成一张。
 * 三张卡讲的是同一件事，而且 QSO/分 与 SPOT/分 单位相同（条/分钟），所以共用
 * 一条纵轴画成分组柱：同一分钟两组柱子并排，谁高谁低直接比完，不必在两张卡
 * 之间来回对时间轴。小时级的那条 12 小时速率折线一并删掉——它回答的是「今天
 * 比上午慢了吗」，而分数曲线已经画出 12 小时均速虚线，斜率一比就有答案。
 * 窗口也从 60 分钟收到 30 分钟：柱数减半，每柱反而更宽更好数。 */
export const MINUTE_BINS = 30;

export function renderMinuteTrend(qsoRows, spotRows) {
    const cv = $('#minuteTrend');
    if (!cv) return 0;
    return drawGroupedBars(cv, [
        {bins: perMinute(qsoRows, MINUTE_BINS), color: COLORS.qso},
        {bins: perMinute(spotRows || [], MINUTE_BINS), color: COLORS.myspot}
    ], Date.now());
}

/* 分组柱状图。峰值不写在卡片表头里——观众要的是「哪一分钟最猛」，把数值标在
 * 最高的那组柱子上方，位置本身就是信息。左右两端标 UTC 时分，柱子才不是
 * 一堵无语境的锯齿墙。 */
function drawGroupedBars(cv, series, now) {
    const {ctx, w, h} = canvasBox(cv);
    ctx.clearRect(0, 0, w, h);
    const bins = series[0].bins.length;
    /* 画布里的字也在「3 米受众」的射程内：轴标签原来写死 9px、峰值 9–12px，投到
     * 墙上就是两条认不出的时间轴和一个看不懂的数字。与 CSS 的字号下限同一条规则
     * ——最小 14px，随画布高度长，20px 封顶。上下两条留白带必须跟着字号走，否则
     * 标签会被画布边缘裁掉半截（画布内部的裁切探针看不见）。 */
    const label = Math.min(20, Math.max(14, Math.round(h * 0.2)));
    const labelRow = label + 2;
    const padTop = label + 1;
    const plotH = Math.max(6, h - padTop - labelRow);
    const baseY = h - labelRow;
    let peakValue = 0;
    let peakIndex = -1;
    series.forEach(entry => entry.bins.forEach((value, index) => {
        if (value > peakValue) { peakValue = value; peakIndex = index; }
    }));
    const max = Math.max(1, peakValue);
    const group = w / bins;
    const bar = Math.max(1.5, (group - 3) / series.length);

    ctx.fillStyle = 'rgba(122,168,255,0.26)';
    ctx.fillRect(0, baseY, w, 1);

    series.forEach((entry, slot) => {
        ctx.fillStyle = entry.color;
        entry.bins.forEach((value, index) => {
            const height = (value / max) * plotH;
            if (height <= 0) return;
            /* 越近越实、越远越淡：一眼就能看出这一小时的后半段在提速还是掉速。 */
            ctx.globalAlpha = 0.35 + 0.65 * (index + 1) / bins;
            ctx.fillRect(index * group + 1.5 + slot * (bar + 1), baseY - height, bar, height);
        });
    });
    ctx.globalAlpha = 1;

    if (peakIndex >= 0) {
        const peakTop = baseY - (peakValue / max) * plotH;
        ctx.font = '700 ' + label + 'px monospace';
        ctx.textBaseline = 'bottom';
        ctx.textAlign = 'center';
        ctx.fillStyle = '#dbe6f5';
        const text = String(peakValue);
        const half = ctx.measureText(text).width / 2;
        ctx.fillText(text, Math.min(Math.max((peakIndex + 0.5) * group, half + 1), w - half - 1),
            Math.max(1, peakTop - 2));
    }

    if (w > 220) {
        ctx.font = label + 'px monospace';
        ctx.fillStyle = '#98a8bd';
        ctx.textBaseline = 'bottom';
        ctx.textAlign = 'left';
        ctx.fillText(utcLabel(now - (bins - 1) * 60000, now), 1, h);
        ctx.textAlign = 'right';
        ctx.fillText(utcLabel(now, now), w - 1, h);
    }
    /* 全零窗口（刚开局、或连续半小时没通上台）不能留一块纯黑：观众分不清「这半小时
     * 没人通」和「图坏了」。和分数曲线用同一个约定——画一个居中的破折号当空态。 */
    if (!peakValue) {
        ctx.font = Math.round(label * 1.3) + 'px "JetBrains Mono", monospace';
        ctx.fillStyle = '#98a8bd';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('—', w / 2, padTop + plotH / 2);
    }
    return peakValue;
}

/* 点数曲线：把日志按时间累加成「累计 QSO 点数」与「累计 QSO」两条曲线，
 * 各自归一到自己的最大值——竞赛大屏看的是势头（曲线凹凸）而不是绝对刻度，
 * 因此末端直接标出真实数值，另画一条从原点到终点的虚线作为均速参照。
 * 申报总分只由头部 KPI 读取 station.score，这里不再冒充「分数」。 */
export function renderPointsCurve(rows) {
    const cv = $('#scoreCurve');
    if (!cv) return;
    const box = canvasBox(cv);
    if (!box) return;
    const {ctx, w, h} = box;
    ctx.clearRect(0, 0, w, h);
    const now = Date.now();
    const log = rows.map(qso => {
        const time = new Date(qso.timestamp).getTime();
        return {time, points: Number(qso.points) || 0};
    }).filter(qso => isFinite(qso.time) && qso.time <= now + 60000)
        .sort((a, b) => a.time - b.time);
    if (log.length < 2) {
        ctx.font = Math.max(16, Math.round(h * 0.25)) + 'px "JetBrains Mono", monospace';
        ctx.fillStyle = 'rgba(119,143,176,.5)';
        ctx.textAlign = 'center';
        ctx.fillText('—', w / 2, h / 2);
        return;
    }
    const start = log[0].time;
    const span = Math.max(3600000, now - start);
    const buckets = Math.max(16, Math.min(80, Math.round(span / 300000)));
    const step = span / buckets;
    const scoreLine = [];
    const qsoLine = [];
    let index = 0;
    let score = 0;
    for (let bucket = 1; bucket <= buckets; bucket += 1) {
        const edge = start + bucket * step;
        while (index < log.length && log[index].time <= edge) {
            score += log[index].points;
            index += 1;
        }
        scoreLine.push(score);
        qsoLine.push(index);
    }
    if (index < log.length) {
        scoreLine[buckets - 1] = score + log.slice(index).reduce((total, qso) => total + qso.points, 0);
        qsoLine[buckets - 1] = log.length;
    }
    const maxScore = Math.max(1, scoreLine[buckets - 1]);
    const maxQso = Math.max(1, qsoLine[buckets - 1]);
    const padX = 3;
    const padTop = 7;
    /* 轴标签与 CSS 的字号下限同一条规则（最小 14px、20px 封顶），底部留白带跟着
     * 字号走，否则抬大的时间轴会直接压在曲线身上。 */
    const axisLabel = Math.min(20, Math.max(14, Math.round(h * 0.2)));
    const padBottom = axisLabel + 2;
    const plot = height => padTop + (1 - height) * (h - padTop - padBottom);
    const plotX = position => padX + position / (buckets - 1) * (w - padX * 2);

    ctx.strokeStyle = 'rgba(24,44,72,.9)';
    ctx.lineWidth = 1;
    for (let line = 0; line <= 3; line += 1) {
        const y = Math.round(padTop + line / 3 * (h - padTop - padBottom)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
    }
    /* 均速虚线：真实曲线跑在它上面就是超前，跑在下面就是落后。 */
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = 'rgba(255,179,71,.32)';
    ctx.beginPath();
    ctx.moveTo(padX, plot(0));
    ctx.lineTo(w - padX, plot(1));
    ctx.stroke();
    ctx.setLineDash([]);

    const trace = (values, max) => {
        ctx.beginPath();
        values.forEach((value, position) => {
            const x = plotX(position);
            const y = plot(value / max);
            if (position) ctx.lineTo(x, y);
            else ctx.moveTo(x, y);
        });
    };
    trace(scoreLine, maxScore);
    ctx.lineTo(w - padX, h - padBottom);
    ctx.lineTo(padX, h - padBottom);
    ctx.closePath();
    const fade = ctx.createLinearGradient(0, padTop, 0, h - padBottom);
    fade.addColorStop(0, 'rgba(255,179,71,.34)');
    fade.addColorStop(1, 'rgba(255,179,71,0)');
    ctx.fillStyle = fade;
    ctx.fill();

    trace(scoreLine, maxScore);
    ctx.strokeStyle = COLORS.score;
    ctx.lineWidth = 2;
    ctx.shadowColor = COLORS.score;
    ctx.shadowBlur = 6;
    ctx.stroke();
    ctx.shadowBlur = 0;

    trace(qsoLine, maxQso);
    ctx.strokeStyle = COLORS.qso;
    ctx.lineWidth = 1.6;
    ctx.stroke();

    ctx.font = axisLabel + 'px "JetBrains Mono", monospace';
    ctx.fillStyle = '#98a8bd';
    ctx.textAlign = 'left';
    ctx.fillText(utcLabel(start, now), padX, h - 2);
    ctx.textAlign = 'center';
    ctx.fillText(utcLabel(start + span / 2, now), w / 2, h - 2);
    ctx.textAlign = 'right';
    ctx.fillText(utcLabel(now, now), w - padX, h - 2);
    [['#scoreNow', scoreLine[buckets - 1], COLORS.score],
        ['#scoreQso', qsoLine[buckets - 1], COLORS.qso]].forEach(([selector, value, color]) => {
        const label = $(selector);
        if (label) {
            label.textContent = value;
            label.style.color = color;
        }
    });
}

/* 时间刻度：跨天竞赛要带上日期，否则大屏上看不出这是哪一天的分数。 */
function utcLabel(time, now) {
    const date = new Date(time);
    const clock = String(date.getUTCHours()).padStart(2, '0') + ':' +
        String(date.getUTCMinutes()).padStart(2, '0');
    const sameDay = new Date(now).getUTCDate() === date.getUTCDate();
    return sameDay ? clock : String(date.getUTCMonth() + 1).padStart(2, '0') + '-' +
        String(date.getUTCDate()).padStart(2, '0') + ' ' + clock;
}


