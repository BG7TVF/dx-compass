# 候选 2aac2b5 复验报告（#14 9c42323 + #15 4162d3a）

- 结论：**阻塞**。本轮点名的 4 项里 3 项通过（联动撤红字、band-mismatch 黄色、9 语言文案），1 项在主路径不可达（第 6 项绿色「设备已回执，切换成功」）；同时新发现一个回归：失败红字在故障仍在时约 2.7 秒就被抹掉。
- 复验对象：`release/0.4.28-candidate` → `2aac2b5`；基线 `d95dd01..2aac2b5` = 3 文件 +25/−12（`op-page.mjs` 12 行、`i18n.js` 9 语言、`index.html`/`main.mjs` 版本位），`package.json` 仍 0.4.27
- 环境：隔离实例（`git archive` + 软链 node_modules，Node 22.23.4 / Node-RED 3.1.15，57581），假设备 18830/18832/18833/18835/18836、假继电器 18841、频率注入 UDP 12060
- 边界：未触碰测试服 103.82.54.63，未合并、未改版本号、未发版；取证后已停进程并删 `/tmp/dx-e2e`

## 一、自动化测试

| 范围 | 结果 | 证据 |
| --- | --- | --- |
| 专项（architecture / switch-ack / devices / custom-kernel / custom-transport） | 222 pass / 0 fail | `evidence/cand7-subset.txt` |
| 全量 `node --test` | 1086 pass / 0 fail | `evidence/cand7-full.txt` |

## 二、本轮 4 项点名结论

| # | 要求 | 结论 | 证据 |
| --- | --- | --- | --- |
| 1 | 继电器停/恢复：红字出现 → 恢复后联动成功 20m→40m，旧红字 12 秒内消失 | **通过（但伴随回归）** | 红字出现 ✅；联动 `{band:"40m", antenna_id:"ant-40x", reason:"single-band", status:202}` ✅；红字在联动成功后 0 秒内已消失 ✅。**但没有恢复时就已被抹掉**，见 B1 |
| 2 | 波段拦截 409 `band-mismatch` → 黄色「该波段没有可用天线，未下发」 | **通过** | `409 {error:"band-mismatch"}` → 面板 `该波段没有可用天线，未下发 · 该天线不支持 20m，可用 6m`，class `op-antswitch-pending`（黄），无 `bad`、无「指令发送失败」 |
| 3 | 9 种语言不再「自动新建席位」 | **通过** | `dev.seat.assignAuto` 11 条全部命中禁词检查（`cand7-link.txt` 3a/3b PASS），9 种外语均改为「OP 不显示 + 请选定席位号」口径 |
| 4 | 其余项抽查回归 | **大部分通过** | 见第三节；第 6 项（绿色成功态）不通过，见 B2 |

## 三、抽查回归明细

| 项 | 结论 | 关键证据 |
| --- | --- | --- |
| 断线 120 秒三处口径 | 通过 | `status.online=false`、`switches.online=false`、`customs.online=false`，`state=offline`、`error=transport-timeout`、`last_report` 冻结、`age_ms=123805`（`cand6-api.txt` 1c–1g） |
| 画布卡片 / 属性面板离线 | 通过 | 卡片 `通信中断（设备无响应（超时）） · 最近上报 04:02:24`；面板 `通信中断 · 数据已过期 · 最近错误 transport-timeout … 回读已过期`（`cand7-final.txt`） |
| 回读确认后口径一致 | 通过 | 回读到达时 `switches.verified=true`、`ant_switch.unconfirmed=false / acked=false`；OP 面板无「已回执·未回读」；设备页 `回读已确认`（`cand7-final.txt` 2d–2f） |
| 选中底色 | 通过 | 当前接通按钮 `background=rgb(0, 229, 255)`（强调色），非 `rgb(231,76,60)` |
| 状态文案不重复 | 通过 | 面板/卡片均无「在线 · 在线」「在线 · 离线」，离线只写「通信中断」 |
| 版本位 | 通过 | 入口 `main 2.4.43 / i18n 2.4.34 / op.css 1.6.11`，import `op-page 2.4.43 / devices-page 2.4.17`；旧位 URL 返回的都是新内容 |
| 预设 ACK 默认 | 通过 | 新建 dx-json-switch：勾选框 `true`，库内 `{topic:heartbeat, match:msg_id, timeout_ms:15000}` |
| 70cm | 通过 | `['70cm','2m']` 保存成功，`70 centimeters` 仍 `invalid-band` |
| 拖动 / 删除 | 通过 | 端口拖拽建线 `rf:ant-drag:in~matrix-drag:out1`；删除：确认框 → toast「设备已删除」→ 设备消失 |
| 表外「天线」`--` | 通过 | `天线 --`，title「当前频率不在已知波段内」 |
| 未绑席位 | 通过 | 卡片仍在，文案「电台还没有绑定席位号：…选「所属席位」，并填好计算机名/电台型号」 |

## 四、阻塞项

### B1（回归）故障仍在时红字约 2.7 秒被抹掉，「只对这次操作有意义」不成立

- 复现（`cand7-link2.txt`）：继电器停掉 → 点天线 → 红字出现（t≈0.3s）→ **继电器仍未恢复**，t≈2.7s 起提示变成黄色「通路命令已下发，设备尚未回读证实」，红字消失；7.2 秒采样里 3 秒后已无 `bad` 样本。
- 根因：`noticeSuperseded()` 现在遍历**全部** `switches`（不限于本席位/本次操作的通路），只要任一切换器的 `last_readback` 晚于提示时间就作废；环境里 PR14 夹具（`sw-hb/sw-ack/...`）心跳持续前进，于是任何红字都会被别的心跳在 1–3 秒内清掉。
- 影响：操作员几乎看不到失败原因（只剩下 2 秒的 toast），与「提示只对这次操作有意义」相反，也让 30 秒过期规则形同虚设。
- 建议：把 supersede 限定到本次操作的设备链路（`info.routed` 命中的切换器）或直接绑定 `antSwitchNotice.deviceId`；band-link 成功可用 `band_link.seats[key].last.ts > notice.at` 判定。

### B2（未达标）天线 route 回执不带 `ack`，绿色「设备已回执，切换成功」在主路径不可达

- 复现（`cand7-ui.txt` 6a–6c）：OP 点 `ant-d6` → `202`，响应体只有 `{ok:true, target_antenna_id, steps, preempted}`，**没有 `ack` 字段** → 面板显示灰色「指令已发送」（`class="op-bottom-note"`，无 `good`）。而该设备的回读已确认（`switches.verified=true`、`acked=true`）。
- 根因：`lib/devices/commands.js` 的 route 分支只在「有 hop 未回执」时才写 `ack:false`（第 1031 行 `unacked.length ? {ack:false, …} : {}`），全部回执时不写 `ack`；前端 `public/js/pages/op-page.mjs` 用 `result.ack === true` 判定绿色成功态，因此永远为假。
- 影响：第 6 项的绿色「设备已回执，切换成功」只有在单设备命令（select/rotate 等）下出现；OP 天线面板这条主路径仍是灰字，和「有 ACK 且回读成功」不符。
- 建议：route 分支在全部 hop 回执时也补 `ack:true`（或让前端用 `steps.every(step => step.ack !== false)` 判定）。

## 五、观察（不阻塞）

- 离线切换器的 `switches.state` 仍是 `unverified`（视图显示「切换状态 未回读 · 回读已过期」），`online` 为 false；与 `status.state=offline` 不冲突，但同一面板里「通信中断」与「未回读」并列时建议补一句「设备离线」以免误读。

## 六、证据索引

| 文件 | 内容 |
| --- | --- |
| `evidence/cand7-subset.txt` / `cand7-full.txt` | 专项 222 / 全量 1086 |
| `evidence/cand6-api.txt` | 120 秒三处口径、回读确认、预设 ACK、70cm（13 判定，3 项为我方断言前提问题，见下） |
| `evidence/cand7-link.txt` | 11 语言文案（3a/3b）+ 首轮联动观察 |
| `evidence/cand7-link2.txt` / `.json` | 停/恢复继电器时间线（B1 证据） |
| `evidence/cand7-ui.txt` / `.json` | 24 项抽查（含 B2、band-mismatch 黄色、选中强调色、离线卡片） |
| `evidence/cand7-final.txt` / `.json` / `.png` | 回读到达后 OP/设备页口径、离线面板文案 |
| `e2e-scripts/cand6-api.mjs`、`cand7-*.mjs` | 本轮脚本（可复跑） |

> `cand6-api.txt` 里 1a/1d/6a 三条 FAIL 是我方断言前提问题：1a 在未下发命令前要求 `verified=true`；1d 要求 `switches.state='offline'`（实际是 `unverified`，`online` 已正确为 false）；6a 是 B2 的服务端面（route 无 `ack`）。产品面结论以上表为准。
