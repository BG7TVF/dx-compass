# dx-compass PR #14 复验问题清单

验证对象：`9a09ec9`（`fix/mqtt-switch-ack-clean`，PR #11 的干净重建）。级别按"现场影响 + 是否阻塞本次验收"判定。

| ID | 级别 | 标题 | 本 PR 引入 | 阻塞 |
| --- | --- | --- | --- | --- |
| ISSUE-1b | 中 | 预设设备"关闭 ACK"后再次保存，ACK 被填回 15000ms（上一轮 ISSUE-1 只修好一半） | 是 | **是** |
| ISSUE-2 | 中 | OP 黄色「已发送，设备未回执」不可见 / 被灰色覆盖 | 是 | 否（**已修复，本轮通过**） |
| ISSUE-5 | 高 | 预设默认 ack 15s 与浏览器 15s 请求超时撞车：界面常驻红色「指令发送失败」，设备其实已切换 | 否（客户端超时既有，但本 PR 的黄色语义恰恰被它吃掉） | **是** |
| ISSUE-6 | 中 | 设备页编辑已存在的预设切换器保存必 400 `invalid-command-param` | 否（`631cc98` 同样复现） | 否（但挡住"关闭 ACK"的界面路径） |
| ISSUE-3 | 高 | MQTT 首次连接失败被永久缓存，broker 恢复后仍 502 | 否（上一轮已记录，本轮未复测） | 否 |

---

## ISSUE-1b（中，阻塞）预设设备"关闭 ACK 后再保存"仍被填回 15000ms

**现象**（隔离实例，预设 `dx-json-switch`，表单形状与设备页 `customAccessValues()` 一致，不带 `ack` 键）

```
I1-a 首次创建（不带 ack）   快照 ack = {topic:heartbeat, match:msg_id, timeout_ms:15000}   库里 hasAckKey=true
I1-b 显式 ack:null          快照 ack = 无                                                库里 hasAckKey=false   ← 修好
I1-c 再次普通保存           快照 ack = {…timeout_ms:15000}                               库里 hasAckKey=true    ← 又变回去
I1-d 第三次保存             快照 ack = {…timeout_ms:15000}                               库里 hasAckKey=true    ← 仍错
```

**根因**

1. [schema.js#L536-L580](file:///workspace/dx-compass-a4emwlpd/lib/devices/custom/schema.js#L536-L580)：`normalizeAck(null)` 返回 `{ok:true, ack:null}`，随后 `if (ack.ack) value.ack = ack.ack;` 把"关闭"归一成**不写键**，入库后无法区分"从未配置 ACK"与"用户显式关闭"。
2. 下一次保存（表单不带 `ack`）时 [access.js#L533](file:///workspace/dx-compass-a4emwlpd/lib/devices/access.js#L533) 取 `previous.ack === undefined`，不补值；
3. [presets/index.js#L67](file:///workspace/dx-compass-a4emwlpd/lib/devices/custom/presets/index.js#L67) 的 `out.ack === undefined && preset.ack` 成立，把预设默认 `{timeout_ms:15000}` 重新填回。

**为什么新增单测没抓到**：`tests/device-access.test.js` 的 `existingNull` 是手工写的 `access_json`（里面带 `"ack": null`），而真实保存路径从不写这个键；测试绿了，现场仍错。

**影响**

- 现场不实现 ACK 的设备无法"一次关闭、长期生效"：任何一次后续保存（改名字、改端口、批量导入）都会把等待改成 15s，又回到"每次切换多等 15 秒"；
- 配置被静默改写，且与 PR 描述"保持显式关闭的 ACK"不符。

**建议修复**

```js
// lib/devices/custom/schema.js：让"关闭"成为可持久化状态
if (raw.ack === null) value.ack = null;      // JSON.stringify 保留 null
else if (ack.ack) value.ack = ack.ack;
```

配合 [access.js#L533](file:///workspace/dx-compass-a4emwlpd/lib/devices/access.js#L533) 的 `previous.ack !== undefined`（`null` 不是 `undefined`）即可让 `presets.apply` 不再填回；读取侧 `accessOf(device).ack` 对 `null` 本就是 falsy，无需改动。测试请改成"真实保存一次 → 用返回值当 `existing` 再保存"，而不是手写 fixture。

**证据**：`evidence/pr14-issue1-ack.txt`

---

## ISSUE-2（中，已修复）OP 黄色「已发送，设备未回执」常驻可见

修复后实测（`sw-ack` 不回执，ack 1500ms，浏览器点 `20m Yagi`）：

| 判定 | 结果 |
| --- | --- |
| 6s 后仍显示「已发送，设备未回执」 | PASS（200ms/1s/2.5s/4s/6s 五次采样一致，跨多轮快照重绘） |
| 计算色 | PASS `rgb(241, 196, 15)`（黄） |
| 类名 | PASS `op-bottom-note op-antswitch-pending` |
| 红字 toast | PASS 未出现 |
| chip 状态 | PASS 未回滚（`op-antswitch-btn free`） |

实现要点：反馈写入常驻状态 `antSwitchNotice` 并落 `#opAntSwitchNote`（不再写会被重绘清空的 `.op-device-result`），`renderAntSwitch()` 重绘后调用 `paintAntSwitchNote()` 恢复；[op.css#L1119-L1121](file:///workspace/dx-compass-a4emwlpd/public/css/op.css#L1119-L1121) 用双类选择器压过 `.op-bottom-note` 的灰色。`info.unconfirmed` 的「通路命令已下发，设备尚未回读证实」也随之变黄。

**证据**：`evidence/pr14-ui-op.txt`、`evidence/pr14-op-unacked.png`

---

## ISSUE-5（高，阻塞）预设默认 ack 15s 与浏览器 15s 请求超时撞车，界面显示红色失败

**现象**（界面新建的预设切换器，`ack={topic:heartbeat, match:msg_id, timeout_ms:15000}`）

1. OP 点天线后，请求一直挂到 **15000ms 被浏览器中止**：`requestfailed net::ERR_ABORTED`；
2. 同一时刻服务端才返回 `202`（直接调接口实测 `elapsed_ms 15011`，`ack:false, warning:ack-timeout`），并已写入运行态 `commanded={in:ant1}`、`state=unverified`——**设备确实切过去了**；
3. 界面进入失败分支：标题旁常驻红色「指令发送失败」（`rgb(231,76,60)`，类名 `op-bottom-note bad`），并反复弹 toast（一次观测到 14 条）。

**根因**

- [transport.mjs#L27](file:///workspace/dx-compass-a4emwlpd/public/shared/core/transport.mjs#L27)：浏览器端所有请求默认 `timeoutMs = 15000`，`sendDeviceCommand()`（[devices.mjs#L108-L121](file:///workspace/dx-compass-a4emwlpd/public/shared/data/devices.mjs#L108-L121)）没有覆盖；
- 服务端 ack 超时默认也是 15000ms（[schema.js#L546](file:///workspace/dx-compass-a4emwlpd/lib/devices/custom/schema.js#L546)），预设 `dx-json-switch` 的 ack 正是这个默认值；
- 两者相等 ⇒ 客户端先 abort（实测差 11–20ms），永远拿不到那个 `202`。

**影响**

- 现场"1 切 5 只收命令不回 heartbeat"的设备，如果按预设默认配置，本 PR 想要的黄色「已发送，设备未回执」**在界面上根本看不到**，操作员看到的是红色「指令发送失败」+ 连续弹窗，而且会误以为没切；
- 上一轮报告把这条判为通过，是因为脚本只等了 5s（早于 15s），没有覆盖超时窗口。

**建议**（任选其一，建议第一条）

- `sendDeviceCommand()` 显式传更大的超时（例如 `timeoutMs = 30000`），或服务端把 ack 等待上限压到客户端超时以下；
- 或者把"下发"与"等回执"拆成两步：先 `202 + 已下发`，回执结果走快照/WS 回来（与黄色的常驻语义天然吻合）。

**既有还是本 PR 引入**：客户端 15s 超时是既有实现，但"服务端在 ack 超时后返回 202"是本 PR 的新语义，两者相撞使本 PR 的目标场景失效，故列为本轮阻塞项。复现于本分支，比对实例（`631cc98`）在 15s 时同样是客户端中止——只是老代码这里本来就返回 502 错误。

**证据**：`evidence/pr14-ui-save-route.txt`、`evidence/pr14-issue5-timeout.txt`、`evidence/pr14-ui-save-route.png`（截图右上「天线切换」标题旁的红色「指令发送失败」）

---

## ISSUE-6（中，既有）设备页编辑已存在的预设切换器保存必 400

**现象**：设备页选中一台既有预设切换器（`custom_preset=dx-json-switch`），不做任何修改直接保存：

```
POST /api/devices {"action":"save", …}
400 {"ok":false,"error":"invalid-command-param","detail":"select.outlet 需要 range"}
```

**根因**

- 命令行由 [devices-page.mjs#L2638-L2669](file:///workspace/dx-compass-a4emwlpd/public/js/pages/devices-page.mjs#L2638-L2669) 的 `collectCommandRow()` 收集，只产出 `{id,label,mode,bindings:[{field,arg}],payload_template}`，**丢掉 `bindings[].transform.clamp`**（预设里是 `{clamp:[1,64]}`）；
- 保存期 [schema.js#L590-L620](file:///workspace/dx-compass-a4emwlpd/lib/devices/custom/schema.js#L590-L620) 的 `commandRangeErrors()` 对端口类参数要求 `transform.clamp`，缺失即 `invalid-command-param`。

**为什么新建时不出问题**：新建时命令行是空的，`access.commands=[]` 会由 `presets.apply` 补回预设命令；编辑既有设备时表单把命令渲染成行、回传时又被剥离 transform，于是必 400。

**既有性**：在对照实例（`origin/main` = `631cc98`）上同样复现 400，故不是本 PR 引入。

**影响**：现场无法通过界面修改任何预设切换器（包括"关闭 ACK"这个操作），只能走接口/脚本；本轮也因此无法从界面复验 ISSUE-1b（保存被 400 拦住，`evidence/pr14-ui-ack.txt` 判为 BLOCKED）。

**建议**：`collectCommandRow()` 回传 `transform`（或整条命令原样回传 `preset` 标记 + transform），并补一条"编辑既有预设设备 → 保存成功"的界面级用例。

**证据**：`evidence/pr14-ui-ack.txt`、`evidence/pr14-device-save.png`

---

## ISSUE-3（高，既有，本轮未复测）MQTT 首次连接失败被永久缓存

上一轮已确认：[mqtt.js#L61-L65](file:///workspace/dx-compass-a4emwlpd/lib/devices/custom/mqtt.js#L61-L65) 按 `host:port|user|tls` 缓存连接，首次 `error` 后 `entry.ready` 永久 `false`，broker 恢复仍返回 `502 transport-connect`，需重启 Node-RED。本轮未改动该文件、未复测，维持上一轮结论（不阻塞本 PR，但与本 PR 的现场可用性直接相关）。

---

## 观察项（非缺陷）

1. `GET /api/analysis/paths?hours=2` 恒返回 `400 call-required`，OP 页每 15s 轮询一次，控制台持续出现一条 400 错误日志；与本 PR 无关，属既有问题（旧报告未记，建议另开）。
2. `t12` 里静默设备每 2s 的 `custom poll: transport-timeout` 日志仍然很吵（上一轮观察项 2，未变）。
3. 本轮复跑了上一轮的 `ui-save-route.mjs`：它在 5s 后就断言，早于 15s 的 ack 超时，因此会给出"无 202、无提示"的假结果；已由 `pr14-ui-save-route.mjs`（等满超时 + 点击重试）替代。
