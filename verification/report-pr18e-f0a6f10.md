# PR #18 候选 f0a6f10 复验（阻塞：绿字不同步 + no-antenna 无提示）

- 结论：**阻塞**。测试进程已能自然退出（B1/B2 全关闭，25/25、1142/1142、`cancelled 0`），派发即返回与时延达标；但浏览器侧两项未达标：绿字比 `verified` 晚约 **2.5 秒**（要求 ≤0.2s），no-antenna 仍**没有任何可见提示**（全页扫描 6 秒为空）。
- 对象：`f0a6f10`（`e20b592..f0a6f10` = `commands.js +20`、`tests/band-link-latency.test.js +58`）
- 环境：隔离实例（`git archive` + 软链依赖，Node 22.23.4 / Node-RED 3.1.15，57585）、假切换器 18845、RadioInfo 12060
- 边界：未触碰现场与测试服；未合并、未发版

## 一、项 1：自然退出（通过）

| 命令（都不加 `--test-force-exit`） | 结果 |
| --- | --- |
| `node --test tests/band-link-latency.test.js` | **EXIT=0**，2s，`tests 25 / pass 25 / fail 0 / cancelled 0` |
| `npm test` | **EXIT=0**，33s，`tests 1142 / pass 1142 / fail 0 / cancelled 0 / skipped 0` |

（后端自报 25/25 1.4s、1092 例 30.3s；我这边是 25/25 2s、1142 例 33s，用例数差异来自并行文件统计，`not ok` 为 0。）

## 二、项 2：B1 未回退（通过）

- 「联动下发不等 ACK：设备静默时命令立即返回」在本轮 25/25 中 `ok`。
- 实测静默 202：报文→发布 **105 / 107 / 107 ms**，`dispatched_background` 与「静默 ≤200ms」由该用例断言并通过（仓库单测口径）。

## 三、项 3：绿字同步与 no-antenna 提示（未达标）

| 场景 | 实测 |
| --- | --- |
| 报文→发布 | 105 / 107 / 107 ms |
| 报文→`verified` | 170 / 168 / 161 ms（≤1 秒） |
| 绿字出现时刻 | 相对于 `verified`：**+2564 / +2570 / +2583 ms**（第二遍按「cmd 之后第一条绿字」取，取到的是仍在显示期的上一条，说明新绿字确实是约 2.5 秒后才替换） |
| 绿字文案 | 「已切换到 ANT 40m（回读已确认）」——分档正确（`op-bottom-note good`） |
| no-antenna | 6 秒内 `#opAntSwitchNote` 无黄字、`#toast` 无提示；**全页叶子节点扫描「没有可用天线 / 未下发」= 0 条**，且确实没下发（CMD 0 条） |

- 绿字滞后 2.5 秒 ≈ 等待下一次 3 秒快照，说明「绑到 verified 广播」这条路径在 OP 页没有真正生效（或广播到达后只更新了数据、没有重绘这条 note）。
- no-antenna 提示本轮仍未出现在任何元素上；服务端拒绝记录是有的（上一轮取证 `band_link.seats.S1.last.reason = no-antenna`）。

## 四、项 4：时延与阻断（通过）

- 报文→发布 ≈105–107ms（≈150ms 目标）；报文→verified 161–170ms（≤1 秒）。
- 静默设备下后续换波段不阻塞（上一轮 `f957887` 实测 105/105ms，本轮派发路径未变）。

## 五、证据

| 文件 | 内容 |
| --- | --- |
| `evidence/pr18e-band.txt` | 单文件 25/25、EXIT=0、2s |
| `evidence/pr18e-full.txt` | 全量 1142/1142、cancelled 0、EXIT=0、33s |
| `evidence/pr18e.json`、`pr18e-op.png` | 三段绿字/verified 计时、拒绝扫描结果、OP 截图 |
| `e2e-scripts/pr18e.mjs` | 可复跑脚本 |

## 六、建议

1. 绿字：OP 收到 `band-link-tick` 广播后应立即拉一次快照并重绘 note（而不是等 3 秒轮询）；或直接在广播里带 `verified` 结果与目标天线名，页面据此立刻渲染。
2. no-antenna：确认拒绝轮广播真的发到了浏览器（`actions.length === 0` 时 `result.broadcast` 是否仍为 null），以及 `noteBandLinkRejection` 的入口条件是 `band_link.seats[seat].last.reason`，需要一个可观测的 DOM 断言（现在全页无文本）。
