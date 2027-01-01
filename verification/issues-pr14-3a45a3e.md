# dx-compass PR #14（3a45a3e）问题清单

验证对象：`3a45a3e`（`fix/mqtt-switch-ack-clean`）。级别按"现场影响 + 是否阻塞本次验收"判定。

| ID | 级别 | 标题 | 本 PR 引入 | 是否阻塞 |
| --- | --- | --- | --- | --- |
| ISSUE-1b | — | 显式关闭 ACK 持久化为 `ack:false`，再次保存仍关闭 | 修复 | 不阻塞（**已通过**） |
| ISSUE-5 | — | 客户端 25s > 服务端 15s；中止也按黄色未回执提示 | 修复 | 不阻塞（**已通过**） |
| ISSUE-6 | — | 设备页编辑既有预设切换器保存不再 400 | 修复 | 不阻塞（**已通过**） |
| ISSUE-7 | 中 | 自定义设备运行态读数可能长时间停留在旧缓存（`since: 0` + 关链路不清缓存/不重订阅） | 否（`mqtt.js`/`poll.js` 与 main 逐字节相同） | 否 |
| ISSUE-3 | 高 | MQTT 首次连接失败被永久缓存，broker 恢复后仍 502 | 否（既有，本轮未改动） | 否 |

---

## 已关闭项（本轮验证通过）

### ISSUE-1b 显式关闭 ACK 的持久化

真实 `POST /api/devices {action:'save'}` 后直读 SQLite：

```
创建带 ack:null        → 201，access.ack === false，库里 "ack": false（布尔键存在）
第 2/3/4 次普通保存    → 200，仍 false
开启 1500 → 关闭 → 再保存 → 1500 → false → 仍 false
界面打开设备直接保存    → 200，仍 false；另一台 1500ms 设备保存后仍 1500ms
```

证据：`evidence/pr14c-issue1b.txt`、`evidence/pr14c-ui-ack-save.txt`

### ISSUE-5 客户端超时与中止兜底

```
S1 ack 15s（预设默认）：无 ERR_ABORTED，202 + ack:false + warning:ack-timeout，
                        总 16.5s，提示黄色「已发送，设备未回执」，无红字
S2 ack 60s（> 客户端 25s）：net::ERR_ABORTED，界面仍为黄色未回执，无红色失败、无 toast
```

证据：`evidence/pr14c-ui-issue5.txt`、`evidence/pr14c-issue5.png`

### ISSUE-6 编辑既有预设切换器

```
POST /api/devices {action:'save', id:'sw-pr14b'}
请求体：bindings[0].transform.clamp=[1,64]，command.preset=true
响应：200（上一版 400 invalid-command-param）
保存后：关闭态仍 false；1500ms 设备仍 1500ms
```

证据：`evidence/pr14c-ui-ack-save.txt`

### `ack_msg_id` 两种形态与状态解析

```
A1 data.ack_msg_id  → 202 / 77ms / 无 warning
A2 根上 ack_msg_id  → 202 / 72ms / 无 warning；values: position=1 switching=false out_count=5 ports={in:ant1}
A3 换出口 ant2      → 202 / 70ms；values: position=2 ports={in:ant2}
A4 切回 ant1        → 202；运行态仍为 ant2（见 ISSUE-7）
```

---

## ISSUE-7（中，既有）运行态读数可能长时间停留在旧缓存

**现象**：切换成功后，`/api/devices` 快照里的 `customs[<id>].values` 仍长时间显示旧口位（本环境观察到 10–12 秒不更新，`last_report` 却每 2s 前进，且没有任何错误），而假设备侧的心跳帧已经带上新口位：

```
route ant-16 → 202
values: position=1 ports={"in":"ant1"}   （连续 14 次采样，约 11s 内不变）
同一时刻 broker 日志：e2e/ackdata/heartbeat ... position:2 ports:{in:ant2}
```

**根因**

1. [custom/index.js#L432-L434](file:///workspace/dx-compass-a4emwlpd/lib/devices/custom/index.js#L432-L434) 读状态时固定传 `since: 0`；
2. [mqtt.js#L132-L138](file:///workspace/dx-compass-a4emwlpd/lib/devices/custom/mqtt.js#L132-L138) 只要有缓存且 `cached.at >= since` 就直接返回，不再等待新帧；
3. 于是"缓存里有什么就显示什么"，缓存是否刷新完全取决于客户端是否还在收消息；而保存任意设备会 `customKernel.release()` 关闭**共享** MQTT 客户端（缓存不清、`entry.subscribed` 也不重建），很容易让某台设备的读数停住。

**影响**

- 现场改了线/切了口位，设备页与 OP 的口位读数可能长时间不跟随（`commanded` 是对的，`values` 是旧的）；
- 与本 PR 无关（`mqtt.js`、`poll.js` 与 `origin/main` 逐字节相同），但会削弱"状态解析正常"的现场观感。

**建议**（单独立项）

- `read` 传 `since = 上次 last_report_ms`（或 `Date.now() - 2*interval`），让轮询真的等新帧；
- 客户端重建/重连后清空缓存并重新 `subscribe`；
- 关闭共享客户端时，把该 broker 上其它设备的订阅状态一并失效。

证据：`evidence/pr14c-ackmsgid.txt`（A1/A4 的 FAIL 行与 12s 采样）。

---

## ISSUE-3（高，既有，本轮未复测）MQTT 首次连接失败被永久缓存

上一轮结论：`clientFor()` 缓存连接，首次 `error` 后 `entry.ready` 永久 `resolve(false)`，broker 恢复后仍返回 `502 transport-connect`，必须重启 Node-RED。本 PR 未改动 `mqtt.js`，本轮未复测，维持原结论。

---

## 观察项（非阻塞）

1. `GET /api/analysis/paths?hours=2` 恒返回 `400 call-required`，OP 页轮询会持续打这条 400（既有，与本 PR 无关）。
2. 界面回传 `command.preset = true` 后，[schema.js#L601](file:///workspace/dx-compass-a4emwlpd/lib/devices/custom/schema.js#L601) 的 `if (command.preset) continue` 会跳过端口区间校验：用户手工改坏预设命令的 `clamp` 也不会在保存期报错（只在预设自身路径上无害）。建议后续把"预设身份"与"是否已由用户改过 clamp"分开。
3. 本轮为验证 ISSUE-5 的中止兜底，把设备 ack 超时临时调到 60s；验证结束后已恢复 15s，未留在夹具里。
