# 候选 delta 复验：`a59991b → 4523981`（release/0.4.28-candidate，第 6 项修复）

- 复验时间：2027-01-02
- 被测提交：`4523981`（`merge: 并入 ... @ 222607b`，`fix(devices): 未下发过命令的切换器按在线/过期判定`）
- 基线：`a59991b`（上一轮 7 项通过、第 6 项阻塞）
- 环境：隔离实例 127.0.0.1:57581（`git archive 4523981`）、假 MQTT broker 18830/18832、假继电器 18841、HTTP 状态源 18835；**未接触测试服，未合并、未发版，版本号仍 0.4.27**
- 证据：[verification/evidence](file:///workspace/dx-compass-a4emwlpd/verification/evidence) 下 `cand4-*`

## 结论：**通过**

delta 与交接一致：`a59991b..4523981` = 3 文件 +53/−2（`lib/devices/service.js` 16 行、`tests/devices-switch-ack.test.js` +35、`tests/devices.test.js` +4/−2）；`origin/main...4523981` = 36 文件 +2255/−159。上一轮的阻塞项 ISSUE-C3-1 已关闭，无新增问题。

## 逐项结论

| # | 项目 | 结论 | 证据 |
| --- | --- | --- | --- |
| 1 | 从未下发但心跳刚到 → `unverified` / `online=true` | 通过 | `sw-c4-never`：`status={state:"unverified", online:true, last_report:…, age_ms:1857}`，`switches.state="waiting"`、`acked=false`；浏览器卡片「在线·未回读 最近上报 03:17:57」（dot `dev-dot-unverified`） |
| 2 | 有上报但超过 stale 窗口 → `offline` / `online=false`，保留 `last_report`/`age_ms` | 通过 | 用 HTTP 状态源跑出新鲜上报（`last_report` age 517ms）后停掉源：`status={state:"offline", online:false, last_report:19:17:23.363Z, age_ms:6666, error:"transport-error"}`；卡片「通信中断（设备通信失败） 最近上报 03:17:23」，属性面板「通信中断 · 离线 · 数据已过期 · 最后回读 …」 |
| 3 | 一次没报过且已配地址 → `awaiting` | 通过 | `sw-c4-await`：`status={state:"awaiting", online:false, last_report:null}`，`custom.online=false` |
| 4 | 回归：三处 `online`/`last_report`/`error` 同源、`verified` 推进不受影响 | 通过 | 新建 `radio-c4`(席位 12) → `sw-c4-route` → `ant-c4`，`route → 202`，8s 内 `switches.state=verified/verified=true`、`status.state=online`、`custom.online=true`；`switches.last_readback === status.last_report === custom.last_report`，两处 `error` 皆空；ACK-only 口径不回归（`sw-ackonly` 仍 `acked/verified=false`） |

## 界面侧（画布 50 张卡片全量扫描）

- 6a 全画布无「等待…」与「最近上报」并存：`conflict: []`（上一轮同一扫描有 11 台冲突）。
- 6b 从未下发但心跳刚到：`在线·未回读 最近上报 03:17:57`。
- 6c 有上报但过期：`通信中断（设备通信失败） 最近上报 03:17:23`，不含「等待」。
- 6d 属性面板同口径：「通信中断 … · 离线 · 数据已过期 · 最后回读 2027-01-01T19:17:23.363Z · 回读已过期」。

## 测试

| 范围 | 结果 |
| --- | --- |
| 专项 15 套件（devices、devices-switch-ack、devices-band-cm、devices-error-codes、device-access、custom-kernel、custom-transport、op-band-link、op-seat-model、op-first-paint、architecture、i18n-dictionary、shared-core、main-i18n、wall-server） | 308 pass / 0 fail（[cand4-suites.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/cand4-suites.txt)） |
| 全量 `node --test` | 1079 pass / 0 fail（较上轮 +2，即本次两条新用例；[cand4-full.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/cand4-full.txt)） |
| 上一轮 10 条 API 复验重跑（拓扑可达、route、ACK-only、70cm、预设 ACK/msg_id、ack_off） | 10/10 PASS（[cand4-ack-regression.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/cand4-ack-regression.txt)） |

## 代码核对

`lib/devices/service.js` `switchStatus()` 的「没有运行态」早退分支改为三级判定：`!online && evidence.at !== null` → `offline`（带 `last_report`/`age_ms`/`custom.last_error`）；`online` → `unverified`（`evidence.verified` 时为 `online`）；否则维持 `awaiting`/`no-source`。已有运行态的分支未改，因此下发后的 ACK/心跳推进口径保持不变。

## 复验脚本

`verification/e2e-scripts/cand4-api.mjs`（9 条 VERDICT，全 PASS）、`cand4-ui.mjs`（4 条，全 PASS）、`broker5.mjs`（可失联的 HTTP 状态源，端口 18835）。

## 备注

- MQTT 字段读路径 `since: 0` 会复用适配器缓存，因此「MQTT 设备停报」不会立刻表现为过期；本轮的过期场景用 HTTP 状态源（无缓存）复现，行为符合预期。该缓存语义是既有设计，不属于本次 delta 的改动范围。
- 上一轮的观察项 C3-OBS-1（画布 padding 与缩放换算 ≤16px 偏移）、C3-OBS-2（OP 同波段点击时 toast 残留上一条文案）、C3-OBS-3（ISSUE-15-3/4/5、CAND-2）仍未处理，均非本次 delta 引入。
