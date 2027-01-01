# dx-compass PR #11 问题清单

验证对象：`143bec9`（`trae/agent-04d41de6a6ecec88`）。级别按「现场影响 + 是否阻塞本次验收」判定。

---

## ISSUE-1（中，本 PR 引入 / 阻塞第 4 项部分验收）预设设备的显式 `ack:null` 关不掉 ACK，还会把超时改回 15000ms

**现象**

对一台用官方预设的切换器（`access.preset:"dx-json-switch"`，原 `ack.timeout_ms=1500`）提交保存：

```json
{"action":"save","device":{"id":"sw-ack","type":"switch","access_method":"custom",
 "config":{"out_count":"5"},
 "access":{"protocol":"mqtt","preset":"dx-json-switch","connection":{...},
           "fields":[...],"commands":[...],"ack":null}}}
```

保存返回 200，但回读 `access.ack` 变成：

```json
{"topic":"heartbeat","match":"msg_id","timeout_ms":15000}
```

即"显式 `ack:null` = 关闭"没有生效，并且原来的 1500ms 被预设默认值覆盖。相同操作在**非预设**自定义设备上正常（`ack` 变为 `undefined`）。

**根因**

1. [access.js#L533](file:///workspace/dx-compass-a4emwlpd/lib/devices/access.js#L533) 只在 `raw.ack === undefined` 时沿用旧值，`ack:null` 被原样传到自定义校验；
2. [presets/index.js#L65](file:///workspace/dx-compass-a4emwlpd/lib/devices/custom/presets/index.js#L65) 用 `if (!out.ack && preset.ack)` 判断"缺省"，`null` 是 falsy，于是把预设的 `{timeout_ms:15000}` 重新填回，覆盖了"关闭"意图。

**为什么新增测试没抓到**

`tests/device-access.test.js` 新增用例的 definition 不带 `preset` 字段，走不到 `presets.apply` 的分支。现场用预设建出来的切换器恰好走这条分支。

**影响**

- 现场不实现 ACK 的设备，无法通过配置关闭等待：每次切换都要等满 15s 才拿到 202/黄色提示（本次修复只解决了"报错"，没解决延迟）；
- 任何"关闭 ACK"的批量导入/脚本会把超时静默改成 15s，属于配置被悄悄改写。

**建议修复**

```js
// presets/index.js apply()
if (out.ack === undefined && preset.ack) out.ack = clone(preset.ack);
```

并在 `tests/device-access.test.js` 增加一个带 `preset` 的用例：`ack` 缺省保留旧值、`ack:null` 关闭、`ack:{...}` 覆盖。

---

## ISSUE-2（中，本 PR 引入 / 影响第 1 项验收体验）OP 黄色「已发送，设备未回执」只闪 22–33ms，持久提示实际是灰色

**现象（浏览器实测）**

点击 `20m Yagi` 后，`.op-device-result` 文本变为「已发送，设备未回执」、类名 `op-device-result warn`、颜色 `rgb(241,196,15)`（黄），但 **33ms 后就被清空**：

```json
[{"text":"已发送，设备未回执","cls":"op-device-result warn","color":"rgb(241, 196, 15)","at":1798820323549},
 {"text":"","cls":"op-device-result","color":"rgb(138, 151, 165)","at":1798820323582}]
```

持续可见的是 `#opAntSwitchNote` 的「通路命令已下发，设备尚未回读证实」，但计算色是 `rgb(138,151,165)`（灰），不是预期的黄色。

**根因**

1. 反馈写入后立刻 `await loadDevices()`，快照刷新重建整块面板，把内联反馈行清掉 —— [op-page.mjs#L3038-L3041](file:///workspace/dx-compass-a4emwlpd/public/js/pages/op-page.mjs#L3038-L3041)；
2. 持久提示元素同时带 `op-bottom-note` 与 `op-antswitch-pending` 两个类：`.op-antswitch-pending{color:var(--yellow)}` 在 [op.css#L502](file:///workspace/dx-compass-a4emwlpd/public/css/op.css#L502)，而 `.op-bottom-note{color:var(--text-dim)}` 在 [op.css#L1117](file:///workspace/dx-compass-a4emwlpd/public/css/op.css#L1117)，同特异性且更靠后，把黄色覆盖成灰色。

**影响**

操作员点完天线后基本"看不到任何反馈"（状态是对的、也没有回滚，但视觉上像没反应）；与修复前"红色失败 + 回滚"相比，新行为更正确但提示更弱。

**建议修复**（任一即可，建议都做）

- 把未回执结果写到持久位置（例如给 chip 加 `unverified` 类或复用 `#opAntSwitchNote`），不要只写会被重绘清掉的行；
- 提高选择器特异性：`.op-bottom-note.op-antswitch-pending{color:var(--yellow)}`；
- 若保留内联行，至少在 `loadDevices()` 之后再写一次或保留 3–5 秒。

**验证证据**：`evidence/op-yellow-transient.png`（黄色瞬间）、`evidence/op-persistent-unconfirmed.png`（持久灰字）、`evidence/e2e-ui-transcript.txt`。

---

## ISSUE-3（高，既有问题 / 不阻塞本 PR，但直接削弱现场效果）MQTT 首次连接失败被永久缓存，broker 恢复后仍 502，必须重启 Node-RED

**复现（可重复）**

1. 新建切换器 `sw-flap`，指向 `127.0.0.1:18831`（此时无监听），下发 route → `502 transport-connect`；
2. 启动 18831 的 broker，用独立 mqtt 客户端确认可连（`independent client connected ok`）；
3. 同一设备再次 route → 仍然 `502 transport-connect`，耗时 11–13ms；等待 8s（超过 `reconnectPeriod=3000`）再试，依旧 502；
4. 重启 Node-RED 后同一命令 → `202`（`ack:false, state=unverified, commanded={in:ant1}`）。

```
phase 1 route 502 elapsed_ms 12  {"error":"transport-connect","failed_device_id":"sw-flap"}
phase 2 route 502 elapsed_ms 13  {"error":"transport-connect","failed_device_id":"sw-flap"}
phase 2 route 502 elapsed_ms 11  {"error":"transport-connect","failed_device_id":"sw-flap"}
(重启实例)
phase 2 route 202 elapsed_ms 825 {"ack":false,"warning":"ack-timeout","unacked":["sw-flap"]}
```

**根因**

[mqtt.js#L61-L65](file:///workspace/dx-compass-a4emwlpd/lib/devices/custom/mqtt.js#L61-L65)：`clientFor()` 按 `host:port|user|tls` 缓存连接，`entry.ready` 在首次 `error` 时永久 `resolve(false)`；底层 mqtt 客户端虽然每 3s 重连成功，但 `send()` 每次都读这个已固定的 `ready=false`，直接返回 `transport-connect`。

**影响**

现场 broker 重启、交换机闪断、开机时序（Node-RED 先起、broker 后起）都会让该 broker 上**所有** MQTT 设备永久不可控，直到人工重启服务；本次修复把"未回执"从错误变成未验证，但这类"连不上"仍是 502，叠加缓存问题会长时间不可用。

**建议**（单独立项，不要求本 PR 修）

- `ready` 失败后从 `clients` 删除该 entry（或改为每次 `send()` 读 `client.connected` 并允许重新建连）；
- 设备轮询/下发失败时给出"链路断开，正在重连"的可区分状态，而不是永久 `transport-connect`。

---

## ISSUE-4（低，本 PR 引入的映射；不阻塞）设备页 `ack-timeout` 映射在修复后基本不可达，且只有中英词条

- [devices-page.mjs#L324](file:///workspace/dx-compass-a4emwlpd/public/js/pages/devices-page.mjs#L324) 新增 `ack-timeout`/`ack-id-missing` → `dev.error.*`；
- 本 PR 之后，`ack-timeout` 不再作为 error 返回（[custom/index.js#L250](file:///workspace/dx-compass-a4emwlpd/lib/devices/custom/index.js#L250) 返回 `ok:true, ack:false`），设备页的错误框因此几乎不会展示这两条文案；实测只能通过源码 + 词典核对（中文「等待设备确认超时（未重发，请确认设备状态）」存在）。
- `dev.error.ack-timeout` 只在 `i18n.js` 的中/英文存在，`i18n-gap.js` 的 9 个语言没有，按回退显示英文。
- 建议：保留映射作为防线即可，但补一条针对 `ERROR_KEYS` 的单测，避免"映射了但永远显示通用错误"；多语言词条可后补。

---

## 观察项（非缺陷，供评审参考）

1. 预设注释写的是 `json_command`，实现发布到 `<topic_prefix>/command`（`topicFor(...,'command')`）。现场联调需按实现确认主题；本次 E2E 的假设备订阅 `command` 可正常收帧。
2. 自定义设备每 2s 轮询读 `heartbeat`，静默设备会持续打 `custom poll: transport-timeout` 日志（本环境约 190 条/几分钟），不影响状态（`unverified`/`commanded` 未被覆盖），但现场日志会比较吵。
3. 席位容量限制（同一席位最多 2 台电台，`seat-full`）在脚本造数据时会碰到，属既有规则，非本 PR 问题。
