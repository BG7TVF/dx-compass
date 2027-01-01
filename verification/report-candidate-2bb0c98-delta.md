# 候选 2bb0c98 复验报告（#14 16528e9 + #15 4972f66）

- 结论：**阻塞**。7 项里 5 项通过、1 项部分通过（第 3 项）、1 项未达标（第 7 项的 band-mismatch 文案）。
- 复验对象：`release/0.4.28-candidate` → `2bb0c98`（相对上一轮 `4523981`：14 文件 +413/−50）
- 基线：`2bb0c98` 相对 `origin/main` 为 40 文件 +2652/−193；`package.json` 仍是 0.4.27（未发版）
- 环境：隔离实例（`git archive` 解包 + 软链 node_modules，Node 22.23.4 / Node-RED 3.1.15，端口 57581），假设备 broker 走 18830/18832/18833/18835/18836、假继电器 18841、频率注入 UDP 12060
- 边界：未触碰测试服 103.82.54.63，未合并、未改版本号、未发版；取证后已停全部进程并删除 `/tmp/dx-e2e`

## 一、自动化测试

| 范围 | 结果 | 证据 |
| --- | --- | --- |
| 专项（architecture / custom-kernel / custom-transport / devices） | 213 pass / 0 fail | `evidence/cand5-subset.txt` |
| 全量 `node --test` | 1083 pass / 0 fail | `evidence/cand5-full.txt` |

## 二、逐项结论

| # | 要求 | 结论 | 关键证据 |
| --- | --- | --- | --- |
| 1 | ACK-only 回执帧不再清状态 | **通过** | 真读数 `{out_count:4, position:2, temperature:31}` 在只回 `data.ack_msg_id` 的帧之后原样保留，`last_error` 为空、`online=true`、`acked=true`，`verified` 时读数非 0（不再自相矛盾） |
| 2 | broker 断开按帧时间 + `presence.stale_ms` 判离线 | **通过** | 停掉假设备后 `state=offline`、`online=false`、`error=transport-timeout`；`last_report` 固定为最后一帧 `…19:43:38.799Z`，连续 5 轮轮询（age 11→19s）不前进；`age_ms` 正常增长 |
| 3 | 红/黄提示 30 秒过期、新回读立即撤、联动成功后不残留 | **部分通过** | 过期：红字在 **30.08s** 被撤（`evidence/cand5-ui2.txt`）；新回读：API 下发一条会写 verified ports 的切换后，红字在下一轮快照即撤（`cand5-ui.txt` 3c-2）；**联动失败项见第五节** |
| 4 | OP 常驻「已回执·未回读」，回读后消失 | **通过** | 四次采样（间隔 1.6s）稳定显示「已回执·未回读：设备确认收到命令，口位还没有回读」；服务端 `switches.state=acked/verified=false` 同口径；改用手动矩阵（下发即写 verified ports）后 `unconfirmed=false`，提示不再出现 |
| 5 | 未绑席位：天线卡仍显示 + 文案去掉「自动绑定」 | **通过** | 清空全部电台席位号后天线卡仍在（未隐藏），文案「电台还没有绑定席位号：…选「所属席位」，并填好计算机名/电台型号」；席位下拉首项改为「未绑定（OP 不显示，请选定席位号）」；日志软件说明改为「按计算机名/电台型号匹配席位（席位号仍需在属性里填写）」，不再出现「自动绑定」 |
| 6 | 表外/当前波段无天线时「天线」=`--` 并给原因 | **通过** | 频率 27500kHz（表外）：`天线 --`，title「当前频率不在已知波段内」；20m 时把 6m 天线拨上：`天线 --`，title「该频段没有本席位可达的天线」 |
| 7 | 体验四项 | **未达标（3/4）** | 选中：`is-current` + `aria-pressed=true` + `outline: 2px solid var(--accent)`（青色描边），红色只剩席位归属色；未选中属性面板有删除提示；完全重叠的两张卡连点可循环选中（ant-ov1→ant-ov2→ant-ov1）；**band-mismatch 仍是红色「指令发送失败」** |
| 8 | 回归 | **通过** | 预设 ACK 默认勾选（UI checkbox=true；库内 `ack.topic=heartbeat/match=msg_id/timeout 15000`）；70cm 保存成功、`70 centimeters` 仍 `invalid-band`；100% 缩放下端口拖拽建线成功、面板不裁切；删除：确认框→toast→设备消失；版本位 `main 2.4.41 / op-page 2.4.41 / devices-page 2.4.16 / i18n 2.4.32 / op.css 1.6.10 / devices.css 2.1.3`，旧位 URL 取不到旧内容 |

API 侧脚本 19/19 全通过（`evidence/cand5-api.txt`）。

## 三、失败项 1：band-mismatch 仍写红色「指令发送失败」（第 7 项）

复现（`evidence/cand5-ui2.txt`）：

```
POST /api/devices/ant-6/command → 409
{"ok":false,"band":"20m","antenna_bands":["6m"],"error":"band-mismatch"}
界面：#opAntSwitchNote = "指令发送失败 · 该天线不支持 20m，可用 6m"，class = "op-bottom-note bad"
```

根因：`public/js/pages/op-page.mjs` 里 `blocked = result.error === 'band-mismatch'` 写在 `if (!ok)` 分支内，但服务端 4xx 会让 `public/shared/core/transport.mjs` 直接抛 `HttpError`（第 63–68 行），控制流进的是 `catch` 分支（第 3183–3193 行），那里只特殊处理了 Timeout/Abort，于是永远打印「指令发送失败」。也就是说新加的黄字分支对天线按钮实际不可达。

建议：在 `catch` 里按 `error.body && error.body.error` 复用同一套判定（band-mismatch → `op.device.bandBlocked` + `warn` 级别），或让 `sendDeviceCommand` 以 `{ok:false, ...body}` 形式返回 4xx 而不是抛异常。

## 四、失败项 2：联动切换成功后红字仍残留到 30 秒（第 3 项）

复现（`evidence/cand5-ui3.txt`）：先停继电器让点天线失败得到红字（`指令发送失败 · 连接设备或 MQTT 代理失败`），恢复继电器后把频率从 20m 切到 40m，服务端联动执行成功：

```
band_link.S1.last = {band:"40m", from:"20m", antenna_id:"ant-40x", reason:"single-band", status:202}
时间线 t=1.0s…12.3s 红字一直在（bad），直到 30 秒寿命到期才消失
```

根因：`noticeSuperseded(info)` 要求 `info.unconfirmed === false`，而继电器矩阵这类设备下发后只写 `unverified`（`lib/devices/commands.js`：`state = semantics.readback ? 'pending' : 'unverified'`，且不写 ports），`unconfirmed` 一直为 true，因此「又成功切了一轮」不会触发撤除，红字只能等 30 秒。

建议：把「之后又成功下发过一次」也当作作废条件（例如比较 `band_link.seats[key].last.ts` 或该设备 `last_command_ms` 晚于 `antSwitchNotice.at` 且状态 2xx），或在成功反馈时清掉同面板的旧失败提示。

## 五、次要问题（不阻塞）

`dev.seat.assignAuto` 只改了中文与英文，其余 9 种语言仍是「自动新建席位」的旧说法（de `Platz automatisch anlegen`、fr `créer un poste automatiquement`、es、pt、ru、it、ar、ko、ja `シートを自動作成`）。同一句被删掉的承诺仍会在这些语言下出现。

## 六、证据索引

| 文件 | 内容 |
| --- | --- |
| `evidence/cand5-subset.txt` / `cand5-full.txt` | 专项与全量测试输出 |
| `evidence/cand5-api.txt` | API 侧 19 项判定（第 1/2/4/5/8 项） |
| `evidence/cand5-ui.txt` | 浏览器第一轮 31 项判定（含 4a 常驻提示、3c 新回读撤除、5 未绑席位） |
| `evidence/cand5-ui2.txt` / `.json` | 浏览器第二轮：7a/7b/3a/6b/6c 精确取样（含 30.08s 过期时间线、band-mismatch 丢包体） |
| `evidence/cand5-ui3.txt` / `.json` | 浏览器第三轮：联动成功后红字残留时间线 |
| `evidence/cand5-unbound.png` / `cand5-devices.png` / `cand5-op.png` | 未绑席位天线卡、设备画布、OP 现场截图 |
| `e2e-scripts/cand5-api.mjs` / `cand5-ui*.mjs` / `broker6.mjs` | 本轮新增脚本（可复跑） |

## 七、已知限制

- 席位 2 的验证链路本轮改为「席位 1 + 手动矩阵」，`mx-c5` 的 `state` 在视图里是 `manual`，与 `acked/verified` 不是同一枚举，判定按 `verified=true` + `unconfirmed=false` 取。
- 「联动成功后撤红字」用继电器矩阵（无回读）复现；带回读硬件（amplitec / AG）是否为同一表现未在真机验证，但根因在投影口径，与硬件无关。
