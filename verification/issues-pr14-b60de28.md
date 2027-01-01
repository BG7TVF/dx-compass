# dx-compass PR #14（b60de28）问题清单

| ID | 级别 | 标题 | 本 PR 引入 | 阻塞 |
| --- | --- | --- | --- | --- |
| ISSUE-8 | 中 | route 聚合时把未配 ACK 的跳也报成 `warning:'ack-timeout'`，与 select 分支的 `'unverified'` 自相矛盾 | 是（本次改动引入的聚合） | **是** |
| ISSUE-9 | 低 | ACK 勾选重新打开后超时回到预设默认 15000ms，不保留原值（如 1500ms） | 是（新勾选框只表达开关） | 否 |
| ISSUE-10 | 低 | 下发失败（502）不写 `last_error`，三处投影的 `error` 都是 null，界面拿不到失败原因 | 否（既有） | 否 |

---

## ISSUE-8（中，阻塞）route 的 warning 与 select 不一致

**现象**（未配 ACK 的自定义切换器 `sw-noack`，链路 S5）

```
POST /api/devices/sw-noack/command  {command:'select'}     → 202 ack:false warning:"unverified"  11ms
POST /api/devices/ant-70/command    {command:'route'}      → 202 ack:false warning:"ack-timeout" unacked:["sw-noack"]  16ms
```

两者描述的是同一件事（命令已下发、没有回执），warning 却不同；`ack-timeout` 会让人以为是"等满超时才放弃"，而实际 16ms 就返回了。

**根因**

- [commands.js#L977](file:///workspace/dx-compass-a4emwlpd/lib/devices/commands.js#L977)：只按 `step.payload.ack === false` 收集 `unacked`；
- [commands.js#L995](file:///workspace/dx-compass-a4emwlpd/lib/devices/commands.js#L995)：`unacked.length ? {ack:false, warning:'ack-timeout', unacked} : {}` —— warning 被硬编码，跳级 `warning` 被丢弃。

**影响**

- 与本轮第 1 项验收要求（route 应返回 `warning:'unverified'`）直接冲突；
- 现场如果按 warning 写文案/告警，会把"没配确认"误判为"设备超时无响应"，误导排障方向。

**建议**

```js
// 收集每一跳的 warning
if (step.payload.ack === false) {
    unacked.push(hop.device_id);
    if (step.payload.warning === 'ack-timeout') timedOut = true;
}
...
unacked.length ? {ack: false, warning: timedOut ? 'ack-timeout' : 'unverified', unacked} : {}
```

并补一条 route 级单测：未配 ACK → `unverified`；配了 ACK 且超时 → `ack-timeout`。

**证据**：`evidence/pr14d-api.txt`（VERDICT 1a / 1c、4d 的 NOTE）

---

## ISSUE-9（低，不阻塞）重新勾选 ACK 后超时回到 15000ms

设备页勾选框只表达"开/关"（`custom_ack` + 隐藏 `custom_ack_json` 保存原对象）。取消勾选会把 `custom_ack_json` 清空，重新勾选时提交 `ack:true`，后端套预设默认值：

```
1500ms → 取消勾选 → ack:false → 重新勾选 → {topic:'heartbeat', match:'msg_id', timeout_ms:15000}
```

现场若为了缩短等待把超时调到 1500ms，一次"关 → 开"就会退回 15s。建议取消勾选时保留原对象（例如 `custom_ack_json` 不随勾选清空），勾选恢复时优先用它。

**证据**：`evidence/pr14d-ui.txt`（B4：`timeout_ms=15000`）

---

## ISSUE-10（低，既有）下发失败不写 `last_error`

`sw-down`（broker 18839 不可达）route → `502 transport-connect`，但 `customs.last_error`、`switches.error`、`status.error` 三处都是 `null`（三者一致，所以第 2 项"同源"通过）。设备页因此没有"上次失败原因"可显示，只能靠当次 toast。是否记录属产品取舍，列此备查。

---

## 观察项

1. `GET /api/analysis/paths?hours=2` 仍返回 `400 call-required`（既有，OP 页轮询会持续打日志）。
2. 混连（射频口 → 控制口）提示本次未做界面自动化：夹具里没有控制口 `[data-ctl-device]`；已核对实现（[devices-page.mjs#L4276-L4286](file:///workspace/dx-compass-a4emwlpd/public/js/pages/devices-page.mjs#L4276-L4286)）与 `architecture.test.js` 的源码级断言。
