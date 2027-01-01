# dx-compass PR #14（981e7b7）问题清单

本轮三项修复（route 逐跳 warning、`ack_off` 恢复、失败留痕）全部验证通过，**无阻塞项**。以下是观察项，均不要求本 PR 内修。

| ID | 级别 | 标题 | 本 PR 引入 | 阻塞 |
| --- | --- | --- | --- | --- |
| ISSUE-11 | 低 | 4xx 的 `last_error` 被压平成 `transport-error`，看不出是"设备拒绝参数"还是"链路不通" | 是（新增留痕的取值来源） | 否 |
| ISSUE-12 | 低 | 写-only 自定义设备永远 `online:true`，`switches.error`/`status.error` 因此不显示上次下发失败 | 否（既有投影取舍） | 否 |

---

## ISSUE-11（低）4xx 原因压平

**现象**

HTTP 协议的切换器指向返回 400 的桩：

```
POST /api/devices/sw-http/command {command:'custom', action:'select', outlet:'1'}
→ 400 {"error":"transport-error"}
customs["sw-http"].last_error = "transport-error"
```

桩实际返回的是 `400 {"ok":false,"error":"bad-request","detail":"stub rejects"}`，但 `last_error` 只剩通用值。

**根因**

[custom/http.js#L93-L100](file:///workspace/dx-compass-a4emwlpd/lib/devices/custom/http.js#L93-L100) 对非 2xx 返回 `{ok:false, status, raw, json}`，**不带 `error` 字段**；[custom/index.js](file:///workspace/dx-compass-a4emwlpd/lib/devices/custom/index.js) 原样返回后，[commands.js#L373-L378](file:///workspace/dx-compass-a4emwlpd/lib/devices/commands.js#L373-L378) 用 `sent.error || 'transport-error'` 兜底，真实状态码丢失。

**影响**

- 设备页/快照只能看到"传输错误"，现场无法区分 4xx（参数或权限被设备拒绝，改配置即可）与 5xx/网络类（链路问题）；
- 对 502 场景（broker 不可达）没问题，`transport-connect` 是可区分的。

**建议**

http 传输层对非 2xx 返回带语义的 error，例如 `{ok:false, status, error:'transport-status', detail:'HTTP ' + status}`；或让 commands.js 在 `sent.status >= 400` 时把状态码拼进 error。

**证据**：`evidence/pr14e-api.txt`（3b 段）、`evidence/pr14e-http400.txt`

---

## ISSUE-12（低）写-only 设备永远在线，失败原因不透出到 switches/status

`sw-down` 只配了写字段（没有 `state` 字段），轮询没有可读项，每轮都算成功（[poll.js#L88-L108](file:///workspace/dx-compass-a4emwlpd/lib/devices/custom/poll.js#L88-L108) 的 `result.ok` 分支），于是：

- `customs["sw-down"].online` 恒 `true`，`fail_count` 不增长，永远不会翻 `false`；
- `switches.error` 与 `status.error` 的取值都带 `!online` 前置条件，因此显示 `null`；
- 而本轮新增的 `customs.last_error` 能正确写出 `transport-connect`（ISSUE-10 已修好）。

建议（可选）：让 `switches.error` 在 `last_error_ms` 晚于 `last_report_ms` 时也透出，或给写-only 设备一个"只写"标记，避免运维误以为链路健康。

**证据**：`evidence/pr14e-api.txt`（3a-2 的 INFO 行）

---

## 观察项

1. `GET /api/analysis/paths?hours=2` 仍 400 `call-required`（既有）。
2. 预设 `select` 的 `payload_template` 现为 `{"cmd":"remote_control","data":{"ports":{...}}}`，现场假设备需按 `data.ports` 解析；本轮假设备同时兼容根上 `ports` 与 `data.ports` 两种形态。
