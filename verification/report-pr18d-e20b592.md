# PR #18 候选 e20b592 复验（阻塞：仍不自然退出）

- 结论：**阻塞**。上一轮失败的用例已修好（`band-link-latency` 25/25 全过，含「联动下发不等 ACK」），但 `npm test` 与单文件仍然**不自然退出**：单文件 120s、全量 120s 均未打印汇总，只能靠 `--test-force-exit` 收尾。
- 对象：`e20b592`（`a87424f..e20b592` = 3 文件 +245/−11：`commands.js +83`、`service.js +41`、`band-link-latency.test.js +132`）
- 环境：工作区直跑（Node 22.23.4，依赖经软链）
- 边界：未触碰现场与测试服；未合并、未发版

## 一、点名第 1 项

| 命令 | 结果 |
| --- | --- |
| `node --test tests/band-link-latency.test.js` | 25 个用例全 `ok`（含「联动下发不等 ACK：设备静默时命令立即返回」），但 **120s 不退出**（`EXIT=124`，无 `# tests` 汇总） |
| 同命令 + `--test-force-exit` | 3s 完成：`tests 25 / pass 25 / fail 0 / cancelled 0` |
| `npm test` | 120s 未退出（`EXIT=124`，已 `ok` 305 条，无汇总、无 `not ok`） |
| `npm test --test-force-exit`（上一版对比） | 17s 完成 |

- 结论：**用例层面已通过，进程层面仍未通过**（发版硬门槛是「自然退出」）。

## 二、其余各项的当前证据

| 项 | 证据 |
| --- | --- |
| 2 静默 202 ≤200ms / `dispatched_background=true` / 型号链路慢下发 ≤200ms / `bandLinkTick` ≤300ms | 仓库新增用例在这些断言上全部 `ok`（25/25）；本轮未再起浏览器/假设备做独立计时 |
| 3 verified 与绿字同步、no-antenna 提示、文案分档 | 同上，由新增单测与 architecture 断言覆盖并通过；浏览器侧未复测 |
| 4 报文→发布 ≈150ms、端到端 ≤1s、静默不阻塞 | 未复测（上一版 `f957887` 实测 105/104/43ms，本轮只改了派发路径） |

## 三、建议（仅剩一条）

- 新加的后台派发/回读中止路径留下了活动句柄：`after()` 里应显式 abort 未完成的回读等待、`unref()` 临时定时器，并断言 `process.getActiveResourcesInfo()` 里没有 `Timeout`（本仓库 13395d4 那轮用过同样的护栏写法，可复用）。
- 修完后只需复跑 `node --test tests/band-link-latency.test.js` 与 `npm test`（都不加 force-exit）确认自然退出，我即可放行。

## 四、证据

| 文件 | 内容 |
| --- | --- |
| `evidence/pr18d-band.txt` | 单文件：25 ok、无汇总、`EXIT=124` |
| `evidence/pr18d-full.txt` | 全量：305 ok（截断处）、无汇总、`EXIT=124` |
