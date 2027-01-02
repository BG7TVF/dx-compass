# dx-compass PR #14（7b7eb6b）问题清单

本轮两项修复（心跳作为回读证据、`decode` string 分支）验证通过，**无阻塞项**。

| ID | 级别 | 标题 | 本 PR 引入 | 阻塞 |
| --- | --- | --- | --- | --- |
| ISSUE-13 | 低 | 只有 presence（lwt/heartbeat）、没有任何 `read` 字段的自定义设备仍不会被轮询，设备页还是「从未上报」 | 否（既有轮询策略，本次修复未覆盖） | 否 |
| ISSUE-11 | 低 | 4xx 的 `last_error` 压平成 `transport-error` | 是（上轮新增留痕） | 否 |
| ISSUE-12 | 低 | 写-only 自定义设备恒 `online:true`，`switches.error` / `status.error` 不显示上次下发失败 | 否（既有投影取舍） | 否 |

---

## ISSUE-13（低）纯 presence 设备没有上报时间

**现象**

夹具里给一台自定义切换器只配了可写字段（无 `read`），broker 每 1.5s 发心跳：

```
switches["sw-hb"] → online:false, last_readback:null, age_ms:null
status["sw-hb"]   → state:"awaiting", last_report:null
```

补上一个 `read`（哪怕是 `string` 的 `data.state`）后立刻正常：`last_readback=…:07:19.371Z`、`age_ms=350`、卡片显示「在线 最近上报 02:07:41」。

**根因**

[poll.js#L36-L46](file:///workspace/dx-compass-a4emwlpd/lib/devices/custom/poll.js#L36-L46)：`shouldPoll()` 要求 `readableCount > 0`，注释明确"presence 是 lwt/heartbeat 且没有可读字段时不轮询"。而 `entry.last_report_ms` / `custom.last_report_ms` 目前只由轮询写入（MQTT 适配器不对 heartbeat 主题做常驻订阅），所以纯 presence 设备没有上报时间可用。

**影响**

现场如果有一台"只发心跳、不带任何可读字段"的切换器，本次"不再显示从未上报"的修复对它无效——界面上依然是「从未上报」，与设备实际在线的判断相反（`presence.stale_ms` 明明是 15s）。

**建议**（可选，不要求本 PR 修）

- MQTT 适配器为声明了 `presence.mode='heartbeat'` 的设备顺带订阅 heartbeat 主题，只更新 `entry.last_report_ms`（不解析值，成本很低）；
- 或允许"presence-only"设备也进轮询：`shouldPoll` 在 `presence.mode === 'heartbeat'` 时也返回 true，读一个空请求仅用于记时间（需确认不会打扰设备）。

**证据**：`evidence/pr14g-api.txt`（1a 判定的失败版本已修正为带 read 字段后通过；原始现象见 report 观察项 1）、`evidence/pr14g-ui.txt`

---

## ISSUE-11（低，上轮遗留）4xx 的 failure 原因压平

HTTP 传输层对非 2xx 返回 `{ok:false, status}` 但不带 `error`，`custom.last_error` 最终记成通用 `transport-error`，现场分不清"设备拒绝参数（4xx）"和"链路不通"。建议带上 `transport-status:` + 状态码。

## ISSUE-12（低，既有）写-only 设备恒在线

只有写字段的设备轮询恒成功，`online` 不会翻 `false`，而 `switches.error` / `status.error` 按设计只在离线时透出，所以上一次下发失败的原因只留在 `customs.last_error` 里。建议在 `last_error_ms > last_report_ms` 时也透出，或给这类设备单独的"只写"标记。

---

## 观察项

1. 预设 `dx-json-switch` 的命令载荷为 `{"cmd":"remote_control","data":{"ports":{...}}}`，假设备需按 `data.ports` 解析（本轮假设备同时兼容根上 `ports`）。
2. `GET /api/analysis/paths?hours=2` 仍 400 `call-required`（既有）。
