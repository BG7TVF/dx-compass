# 候选 c0a4647 复验报告（#14 b4bf6f8；含 0c16cb7 / 3c3c279 连续三轮）

- 结论：**阻塞**。本轮点名的 4 项功能全部通过（custom 换口 280ms 确认、route 逐跳诊断、型号链路催读、无回读不误判），但有两项交付阻塞：
  1. **全量测试进程不退出**：`npm test`（`node --test`）在 `tests/devices.test.js` 跑完 126 个用例后挂住，永不打印汇总；加 `--test-force-exit` 才是 1101 pass / 0 fail。自 `0c16cb7` 起出现（`3105822` 时全量可正常结束）。
  2. **acked + 口位不一致的文案仍是「已回执·未回读」**，没有按 `0c16cb7` 第 4 项要求写「回读位置仍为 X」（前三轮均未修）。
- 对象：`release/0.4.28-candidate` → `c0a4647`；`3c3c279..c0a4647` = `lib/devices/commands.js` +89/−…、`tests/devices.test.js` +20，`tests/op-seat-model.test.js` +5
- 环境：隔离实例 `git archive` + 软链 node_modules（Node 22.23.4 / Node-RED 3.1.15，端口 57583），假切换器 18845（MQTT，可配口位/延迟/stuck）、静默代理 18846（死设备）、假 WA4MCM 1×4 18850（型号链路）、假继电器 18841（无回读），频率注入 UDP 12060
- 边界：未触碰测试服 103.82.54.63，未合并、未改版本号、未发版；取证后已停进程并删 `/tmp/dx-e2e`

## 一、点名 4 项

| # | 要求 | 结论 | 证据 |
| --- | --- | --- | --- |
| 1 | custom 换口 1 秒内 verified、绿色 ≤1.5 秒；route 202 `steps[0].readback_probe.source='custom'` 且字段完整 | **通过** | 点击→verified **280ms**、绿色 **328ms**（「设备已回执，切换成功」）。route 202：`steps[0].readback_probe={probes:1,since:…747,last_at:…747,cached:true,last_values:{state:'idle',ports:{in:'ant1'}},source:'custom',window_ms:8000}`，顶层 `readback_probe` 与 steps 同源（`evidence/cand14b.json`） |
| 2 | 型号/继电器链路：`waitModelReadback` 命中即 confirmed；`no-readback` 写 `skipped` 不误判成功 | **通过（附 P2）** | 型号（WA4MCM 1×4，TCP 18850）：202 带 `source:'model'`、`probes:1`、`last_values:{in:'ant2'}`，快照立刻 `state=verified/verified=true/ports={in:'ant2'}`，未等全局轮询。继电器矩阵：202 写 `skipped:'no-readback'`，`verified=false`、快照 `state=unverified`，不误判成功。**P2**：`steps[].verified` 恒为 `false`（继承 select 响应里写死的 `verified:false`），与运行态 `state=verified` 不一致 |
| 3 | 快照 `switches[id].readback_probe` 与 202 一致 | **通过** | 快照 `{probes:2,since:…836,last_at:…836,cached:false,last_values:{ports:{in:'ant2'}},source:'custom',hit:true}`，与 202 同为 custom、probes 由 1 前进到 2、末帧值即最新口位 |
| 4 | 回归与全量 | **全量 1101 pass / 0 fail，但进程不退出（阻塞 B1）** | `--test-force-exit` 下 `1..1054 / tests 1101 / pass 1101 / fail 0`（`evidence/cand14-full.txt`）；不带该参数时在 `tests/devices.test.js` 后挂死 |

## 二、回归明细（c0a4647）

| 项 | 结论 | 证据 |
| --- | --- | --- |
| 版本位 | 通过 | 入口 `main/op-page 2.4.47`、`i18n 2.4.36`、`op.css 1.6.12` |
| band-mismatch | 通过 | 黄色「该波段没有可用天线，未下发 · 该天线不支持 20m，可用 6m」持续 12 秒未被顶掉 |
| 静默设备 | 通过 | 只回 ACK、口位不动：9 秒内 0 次绿色，常驻黄色「已回执·未回读」，电台卡与天线区同一句 |
| 无回读链路 | 通过 | 继电器矩阵 `state=unverified`、`verified=false` |
| 轮询隔离 | 通过（3c3c279 轮同实现） | 9 台持续超时死设备下 verified 68ms vs 无死设备 64ms，差 19ms ≤100ms |
| 滞后轮询不回退 | 通过（3c3c279 轮） | 12 秒/112 采样：`ports` 不回退、`last_report` 单调，滞后 1.5 秒的设备最终 verified |

## 三、阻塞项

### B1 全量测试进程不退出（自 0c16cb7 起）

- 现象：`node --test tests/devices.test.js` → 126 个子测试全部 `ok`，随后进程不退出、不打印 `# tests` 汇总，`timeout` 只能杀掉（退出码 124）。`node --test --test-force-exit` 立即得到 `pass 126 / fail 0`。
- 影响：`npm test` / CI 会一直挂住，现场按「测试通过」交付时拿不到结论；`3105822` 时全量可正常结束（上一轮报告 1096 pass），属这三轮的回归。
- 方向：新代码在测试路径上留下了未关闭的 handle（`switch-link` 的 TCP 套接字、`waitModelReadback` 的 250ms 轮询、`waitSwitchReadback` 的 `customKernel.read` 连接），或测试未 `close()`；建议在测试里显式关闭，或给这些定时器/套接字 `unref()`。

### B2 acked + 口位不一致仍是「已回执·未回读」

- 要求（`0c16cb7` 第 4 项）：设备已回执但口位不匹配时写「已发送，设备未回执（回读位置仍为 X）」。
- 实测（c0a4647、stuck 设备、`commanded={in:ant2}`、`ports={in:ant1}`）：提示行与电台卡都是「已回执·未回读：设备确认收到命令，口位还没有回读」——此时回读其实已经到了，只是位置不对，文案与实际相反，操作员看不到真实口位。
- 定位：`public/js/pages/op-page.mjs` 的 `paintAntSwitchNote()` 里 `antSwitchAcked` 优先于 `mismatch`；且 `noticeSuperseded()` 用「`sw.acked && info.acked`」把同一次命令的 mismatch 提示顶掉。建议 `mismatch` 优先于 `acked`，并让 supersede 规则排除「本轮 commanded 与 ports 不一致」的情形。

### P2（不阻塞，建议随 B2 一起修）

- `steps[].verified` 恒 false：`commands.js` 里 select 响应写死 `verified:false`，route 聚合按 `step.payload.verified === true` 抄下来，于是「已确认」的跳也报 `verified:false`。建议按 `state === 'verified'` 输出。

## 四、连续三轮的定位结论（供发布判断）

| 候选 | 点名项 | 结论 |
| --- | --- | --- |
| `0c16cb7` | 立即回帧 300ms 级确认、5 秒心跳按拍确认、轮询隔离、`指令已发送` 不覆盖未回执、band-mismatch 保留、四类轮询并行 | 除「acked+位置不一致文案」（B2）外全部通过：立即回帧 verified 68–85ms、绿色 12–85ms；5 秒心跳 verified 5025ms、绿色 5257ms（回读帧 +279ms）；9 台死设备 verified 差 −1ms；band-mismatch 13 秒保持；`flow.json` 函数节点四类并行 spread 1ms、总耗时 402ms（≈最慢一类） |
| `3c3c279` | 换口 +0.3s 时序、点当前口 0.18s、并发/滞后轮询不回退、`readback_probe` 六项 | 全部通过：换口 verified=帧到达+14ms、绿色 +42ms；点当前口 verified 25ms、绿色 64ms；12 秒窗口 0 次回退；202 与快照 `readback_probe` 六项齐全（`cached`、`since` 前进、`last_values` 为最新帧）；B2 未修 |
| `c0a4647` | 本轮 4 项 | 功能全通过；B1（全量挂死）、B2（文案）仍在 |

## 五、证据索引

| 文件 | 内容 |
| --- | --- |
| `evidence/cand14-full.txt` | 全量 1101 pass / 0 fail（`--test-force-exit`） |
| `evidence/cand14-verdicts.json` / `cand14-detail.json` | 本轮 14 条判定与三份 202 原文、快照探针 |
| `evidence/cand14b.json` | 干净起点下的 custom 探针与静默设备采样 |
| `evidence/cand13-verdicts.json` / `cand13b.json` | 3c3c279 轮判定（时序、回退、探针） |
| `evidence/cand12-verdicts.json` / `cand12-ui.json` | 0c16cb7 轮判定（时间线、隔离、文案） |
| `evidence/cand14-op.png`、`cand13-op.png`、`cand12-op.png` | OP 界面截图 |
| `e2e-scripts/cand12-timeline.mjs`、`cand13.mjs`、`cand13b.mjs`、`cand14.mjs`、`cand14b.mjs`、`cand13-flow.mjs`、`broker11-13.mjs` | 本轮脚本（可复跑） |

## 六、已知限制

- 型号链路只验证了 WA4MCM 1×4（自建 TCP 假设备）；4O3A Antenna Genius、GreenHeron、Amplitec 等型号未逐一造假设备。
- 部署机后台管理口关闭（`httpAdminRoot:false`），无法用 `/flows` 直接读运行中节点的函数体；`flow.json` 并行性用「部署目录文件与 `c0a4647` 逐字节一致」+「原样执行该函数节点源码」两项证据代替。
- 全量测试在本沙箱依赖 `--test-force-exit` 才能结束（B1），未在部署机上复跑。
