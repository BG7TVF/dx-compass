# 候选 80620e2 复验报告（#14 ccf41bb；含 7b3011f）

- 结论：**阻塞**，只剩一项——`npm test` 仍然不会自然退出（240 秒后被 timeout 杀掉，`EXIT=124`，无汇总、无 cancelled）。本轮点名的时间线与文案两项均通过。
- 对象：`release/0.4.28-candidate` → `80620e2`；`7b3011f..80620e2` = `lib/devices/commands.js`、`lib/devices/service.js`、`public/js/pages/op-page.mjs`、`public/js/i18n.js`、`public/index.html`（缓存位 2.4.49）
- 环境：隔离实例（`git archive 80620e2` + 软链 node_modules，Node 22.23.4 / Node-RED 3.1.15，57585）、假切换器 18845（可配口位/延迟/stuck/split-ack）、假 WA4MCM 1×4 18850、静默代理 18846、假继电器 18841、频率注入 UDP 12060
- 边界：未触碰测试服 103.82.54.63，未合并、未改版本号、未发版；取证后已停进程并删 `/tmp/dx-e2e`

## 一、点名 4 项

| # | 要求 | 结论 | 证据 |
| --- | --- | --- | --- |
| 1 | 命令后首帧早于 ACK 记账也能确认，verified 不再等下一次探针往返 | **通过** | 让设备「同一毫秒先发 ACK 帧、紧跟状态帧」：点击→verified **355/365ms**（两轮）；无 ACK 设备纯靠回读：**217/365ms**。对比 `c0a4647` 的 900ms+ 窗口，判据改为帧时间后首帧即被采用 |
| 2 | 两档文案只出现在对应条件、三处一致 | **通过（附 P2）** | 已回执+口位不一致（ACK、口位不动）：天线区与电台卡都是「已回执·未回读（回读位置仍为 ant1）」，11 秒稳定、黄色 `op-antswitch-pending`、0 次绿色，全程不出现另一档。未回执+不一致（设备不回 ACK）：两处都是「已发送，设备未回执（回读位置仍为 ant1）」。**P2**：先 acked 后丢 ACK 的同一设备，切换后前 4–6 秒天线区仍留着上一档文案（旧 notice 未按新档覆盖），与电台卡不一致（见下） |
| 3 | `npm test` 自然退出、cancelled 0 | **未通过** | `npm test`（不加 `--test-force-exit`）跑到 595 个用例全 `ok` 后挂住，240 秒被 timeout 杀掉：`EXIT=124`，无 `# tests` 汇总。加 `--test-force-exit` 才得到 `tests 1058 / pass 1058 / fail 0 / cancelled 0`（`evidence/cand16-forced.txt`） |
| 4 | 回归与全量 | **功能回归通过；全量受第 3 项阻塞** | 版本位 `main/op-page 2.4.49`、`i18n 2.4.49`、`op.css 1.6.12`；band-mismatch 黄色 12 秒不被顶掉；正常换口绿色 **62ms**；型号链路 `steps[0].verified=true` |

## 二、阻塞项

### B1 `npm test` 不自然退出（7b3011f 与本轮均未修好）

- 复现（本轮、干净工作区、无任何假设备在跑）：`npm test` → 595 个用例全 `ok` → 进程存活 >240 秒 → `timeout` 杀掉、`EXIT=124`；`node --test tests/devices.test.js` 单文件同样表现（126 用例全 ok 后不退出）。
- 残留句柄（`process.getActiveResourcesInfo()`）：`ConnectWrap ×3`、`TCPSocketWrap ×3`、`PipeWrap ×2`、`Timeout ×5`——即还有打开的 TCP/管道连接与定时器没关。
- 本轮只 unref 了回读等待的 `sleep`，没有覆盖这些：`switch-link`/型号链路的 socket、`customKernel` 的 MQTT 客户端、`waitModelReadback` 与 ack 超时的 timer。
- 影响：CI/现场 `npm test` 拿不到结论；`3105822` 时全量可自然结束，属 `0c16cb7` 起的回归。
- 建议：`lib/devices/switch-link.js`（连接与 `poll` 定时器）加 `close()`/`unref()`；`custom` 适配器暴露 `closeAll()` 并在测试 `after()` 里调用；`waitModelReadback`/ack 超时的 `setTimeout` 加 `unref()`。

### P2 档位切换窗口内两处文案不一致（不阻塞）

- 场景：同一设备先「已回执但口位不动」，随后在一次丢 ACK 的命令中继续不匹配（现场即间歇丢 ACK）。
- 表现：0–6 秒天线区仍是「已回执·未回读（回读位置仍为 ant1）」，电台卡已是「已发送，设备未回执（回读位置仍为 ant1）」，约 6 秒后收敛（旧 notice 被下一次快照替换）。
- 建议：`paintAntSwitchNote()` 里让「按当前 acked/mismatch 现算的文案」优先于上一轮遗留的 `antSwitchNotice`，或在新命令发出时清掉旧 notice。

## 三、上一轮（7b3011f）的结论摘要

| 项 | 结果 |
| --- | --- |
| acked+不一致文案 | 通过：两处都是「已发送，设备未回执（回读位置仍为 ant1）」，11 秒稳定、ACK 不再顶掉 mismatch、0 次绿色 |
| route `steps[0].verified` / `hit` | 部分：型号链路与无 ACK 的 custom 链路 `verified=true`、`hit=true`；**有 ACK 的 custom 链路** 202 在回读命中前就返回，`steps[].verified` 仍 false（快照随后变 verified） |
| 同毫秒 ACK+回读帧 | 通过：split-ack 场景 verified **66ms** |
| `npm test` 自然退出 | 未通过：`EXIT=124 at 05:57:53`（同样 200 秒被杀） |

## 四、证据索引

| 文件 | 内容 |
| --- | --- |
| `evidence/cand16-natural.txt` | 80620e2 `npm test` 未退出（595 ok 后挂住，`EXIT=124`） |
| `evidence/cand16-forced.txt` | 80620e2 `--test-force-exit`：1058 pass / 0 fail / 0 cancelled |
| `evidence/cand16-verdicts.json` / `cand16-detail.json` | 本轮 13 条判定与两档文案采样、首帧时间线、型号 202 |
| `evidence/cand15-natural.txt` | 7b3011f `npm test` 未退出（`EXIT=124`） |
| `evidence/cand15-verdicts.json` / `cand15-detail.json` | 7b3011f 判定与采样 |
| `evidence/cand12/13/14-*` | 前三轮（0c16cb7 / 3c3c279 / c0a4647）判定与证据 |
| `e2e-scripts/cand12-timeline.mjs`、`cand13*.mjs`、`cand14*.mjs`、`cand15.mjs`、`cand16.mjs`、`broker11-13.mjs` | 复跑脚本 |

## 五、已知限制

- 「首帧早于 ACK 记账」用 split-ack 假设备（ACK 帧与状态帧同毫秒两条）复现，未在真机上抓包核对帧时间。
- 部署机后台管理口关闭（`httpAdminRoot:false`），无法直接读运行中节点；`flow.json` 并行性沿用「部署目录文件与提交逐字节一致 + 原样执行函数节点源码」的证据。
- 全量测试在本沙箱必须带 `--test-force-exit`（B1），未在部署机复跑。
