# 候选 `a59991b` 复验问题清单

基线 `dd6b0c7` → 本次 `a59991b`（release/0.4.28-candidate）。证据见 `verification/evidence/cand3-*`。

## ISSUE-C3-1（已于 `4523981` 关闭）「等待首次上报」与「最近上报」仍并存

> 关闭结论（2027-01-02）：`4523981` 的 `switchStatus()` 早退分支已按「在线→未回读 / 有过期上报→通信中断 / 从没报过→等待首次上报」三级判定。复验见 [report-candidate-4523981-delta.md](file:///workspace/dx-compass-a4emwlpd/verification/report-candidate-4523981-delta.md)：画布 50 张卡片无冲突，`sw-c4-never` 显示「在线·未回读 最近上报」，`sw-c4-stale` 显示「通信中断 最近上报」，属性面板同口径；全量 1079 pass。

**现象**：一个**从未下发过切换命令**、但心跳正常在报的切换器，设备卡片渲染成「等待首次上报 最近上报 03:07:24」，同时 `status.online=true`。同一台设备在控制区里又显示「在线」，两句话互斥。

**复现（隔离实例）**：用 `verification/e2e-scripts/probe6.mjs` 新建 `sw-never`（自定义 MQTT 切换器，读 `heartbeat` 的 `data.state`/`data.ports`，不做任何 route），3.5s 后取快照：

```
status {"state":"awaiting","online":true,"last_report":"2027-01-01T19:07:24.838Z","age_ms":487,"error":null}
switch {"state":"waiting","online":true,"verified":false,"acked":false,"last_readback":"…"}
VERDICT 6d 心跳已到却仍标「等待首次上报」 FAIL（矛盾仍在）
```

浏览器侧同一现象（`cand3-ui.txt`，6a/6b 记录）：`sw-ack / sw-noack / sw-a1 / sw-a2 / sw-data / sw-root / sw-save / sw-off / sw-hb / sw-dec` 共 11 台，卡片文本均为「等待首次上报 最近上报 hh:mm:ss」，dot 仍是 `dev-dot-awaiting`。

**根因定位**：`lib/devices/service.js` 的 `switchStatus()`。本次只改了「已经有运行态 `entry.switch`」的返回分支（`awaiting` 改成 `online ? 'unverified' : …`），但更常见的**没有运行态**的早退分支没动：

```
if (!state) {
    const online = customOnline || evidence.fresh;
    return {
        state: configured ? 'awaiting' : 'no-source',   // ← online=true 时仍然给 awaiting
        online,
        last_report: lastReport,
        ...
```

设备页卡片（`devices-page.mjs` 的 `dev-node-foot`）直接渲染 `status.state` + `last_report`，因此出现「等待首次上报 + 最近上报」。

**建议修法**（最小改动）：`!state` 分支里与后面的分支同口径——

```
state: online ? (evidence.verified ? 'online' : 'unverified')
    : (configured ? 'awaiting' : 'no-source')
```

`unverified` 在 `i18n.js` 里已是「在线·未回读」，正好对上第 6 项要求的「不再并存」。同时建议把「有历史上报但已过时效」的情况归到 `offline`（例如 `sw-hb2` 最后一次上报是 8 分钟前，现在仍显示「等待首次上报 最近上报 02:59:00」）。

**关闭条件**：`node verification/e2e-scripts/probe6.mjs` 输出 `VERDICT 6d … PASS`，且 `cand3-ui.mjs` 的 6a/6b/6c 三条为 PASS。

## C3-OBS-1（低危，观察）画布 padding 与缩放坐标未对齐

本次给 `.dev-canvas-wrap` 加了 `padding:16px`（正是第 4 项的修复），但 `applyZoom()/zoomToFit()` 仍按 `wrap.scrollLeft` 直接换算 `contentX`，没有把 16px 内边距计入。表现为「以光标为锚点缩放」和「Fit」可能有 ≤16px 的偏移。不影响端口命中（命中判定走 `elementFromPoint` / 最近端口兜底），建议后续把 padding 计入换算或用 `scrollPadding`。

## C3-OBS-2（低危，观察）OP 同波段点天线时 toast 文本是上一条残留

`ui15.mjs` 第 8 步（6m 点 6m 天线）读到的 `.op-toast` 仍是上一步跨波段失败的文案「该天线不支持 6m，可用 20m」，而请求本身已发出（`POST {command:"route",device_id:"ant-6"}`）。`#opAntSwitchNote` 会随后给出正确反馈，属提示位复用问题，不是本次 delta 引入的新缺陷，记录备查。

## C3-OBS-3（沿用上一轮遗留，未处理）

`ISSUE-15-3` 表外频率 SPOT 全隐藏、`ISSUE-15-4` 地图 spot 刷新滞后、`ISSUE-15-5` 前端 kHz 表比后端宽、`CAND-2` 大屏入口链无版本位——本轮 delta 未涉及，仍未关闭，见 `verification/issues-pr15-6b48795.md` 与 `verification/issues-candidate-1c6ea9f.md`。
