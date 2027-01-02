# PR #18 候选 0cdc5be 定向复验（通过，带一条环境差异说明）

- 结论：**通过**。手动点击后文案不再闪跳（0.3–1.2s 稳定在「设备已回执」，2 秒窗口内非空文案只出现一次）；联动路径文案仍为「回读已确认」且与 `verified` 同步（−17 ~ −48ms）；实载 2.4.57；`npm test` 1155/1155 自然退出、`cancelled 0`、无 `not ok`；拒绝提示仍只弹一次 toast。
- 一项未复现（非缺陷、环境差异）：**「约 1.5s 后自然切到『（回读已确认）』」在本地夹具里没有发生**——本夹具的设备始终回执（`switch-verified` 帧带 `acked:true`），保鲜期后根本没有「回读档」候选产生，文案停在 ACK 档直到 6 秒过期。详见第二节。
- 对象：`0cdc5be`（`ACK_TIER_HOLD_MS=1500` + `nextSuccessNotice`；版本位 2.4.57）
- 环境：隔离实例（Node-RED 57585、假切换器 18845、RadioInfo 12060，真 Chrome）；未触碰现场与测试服；未合并、未发版

## 一、项 1：手动点击文案时间轴

真实点击 `[data-op-ant-route="ant-20"]`（20m，设备按 msg_id 回执），`#opAntSwitchNote` 20ms 采样 9 秒：

```
t=   0ms  ""                                  op-bottom-note
t= 339ms  "已切换到 ANT 20m（设备已回执）"      op-bottom-note good   ← 之后 6 秒未再变化
t=6379ms  ""                                  （6s 过期）
t=6479ms  "已切换到 ANT 20m（设备已回执）"      （快照重绘又写回同一条）
```

| 检查 | 实测 |
| --- | --- |
| 0.3–1.2s 内非空文案 | 只有 `已切换到 ANT 20m（设备已回执）`，**没有被改写** |
| 2 秒窗口内文本变化 | **1 次**（空 → ACK），非空文案之间 **0 次** |
| 是否闪跳 | 无（旧行为是 0.36s ACK → 0.47s 被改写成「回读已确认」） |
| 约 1.5s 后切「回读已确认」 | **未发生**（见下） |

**为什么没切**：本夹具里设备回执正常，`switch-verified` 帧带 `acked:true`，页面按 `announceSwitchSuccess` 写进去的仍是 ACK 档；保鲜期过后也没有第二条「回读档」候选来源（命令响应、`switch-verified`、快照跳变各只触发一次），所以文案一直保持到 6 秒过期。为验证「先 ACK、后回读」的现场时序，我又把回读延迟拉到 900ms 并把 `ack` 关掉重跑，结果仍是同一条 `acked:true` 的 `switch-verified`（夹具的切换器口位一开始就对上，服务端立即判 verified），同样没有产生降级候选。

结论口径：**保鲜逻辑生效**（帧内 `acked` 为 true 时不会自降级）；现场那种「0.36s ACK → 0.47s 回读」的时序在本地复现不出来，需要用 `acked:false` 的 `switch-verified` 才能验到「保鲜期挡住降级、保鲜期后允许改写」。若现场确认降级后仍保持 ACK 长期不变，那是第二条候选缺失，与本次改动无关。

## 二、项 2：联动换波段不受影响（通过）

| 波段 | 报文→发布 | 报文→verified | 绿字 − verified | 文案 |
| --- | --- | --- | --- | --- |
| →ANT 40m | 111ms | 179ms | **−36ms** | 已切换到 ANT 40m（回读已确认） |
| →ANT 2m | 104ms | 177ms | **−48ms** | 已切换到 ANT 2m（回读已确认） |
| →ANT 15m | 104ms | 73ms | **−17ms** | 已切换到 ANT 15m（回读已确认） |

三次都没出现「设备已回执」字样，联动仍只走回读档。

## 三、项 3：版本位（通过）

```
/js/main.mjs?v=2.4.57
/js/pages/op-page.mjs?v=2.4.57
/shared/op/link-notice.mjs?v=1.1.0
```

`index.html` → `main.mjs` → `op-page.mjs` 三处一致，`link-notice.mjs` 版本位同步升到 1.1.0。

## 四、项 4：回归（通过）

| 项 | 实测 |
| --- | --- |
| `npm test`（不加 `--test-force-exit`） | **EXIT=0**，32s，`tests 1155 / pass 1155 / fail 0 / cancelled 0`，全文 0 处 `not ok` |
| 拒绝提示 | `#opToast` **1 次**（`6M 该频段没有本席位可达的天线`），黄字 `warn` 仍在 |

## 五、证据

| 文件 | 内容 |
| --- | --- |
| [pr18j-browser.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr18j-browser.txt) | 10 条结论、手动时间轴、三波段计时、拒绝计数、`PERF` |
| [pr18j.json](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr18j.json) | 上方各项的原始采样 |
| [pr18j2.json](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr18j2.json) | 9 秒长采样时间轴 + 仅一条 `switch-verified(acked:true)` |
| [pr18j3.json](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr18j3.json) | 回读延迟 900ms + 关 ack 的对照实验 |
| [pr18j-full.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr18j-full.txt) | 全量 1155/1155、`cancelled 0` |
| [pr18j-op.png](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr18j-op.png) | 复验结束时 OP 截图 |

## 六、放行结论

- 本次改动的目标（手动点击不再闪跳）已达成，且没有回退联动、拒绝、版本位与全量测试。
- **建议放行**（合并 + 打 tag / 发 Release，`package.json` 0.4.29、版本位 2.4.57 保持一致）。
- 遗留观察（非阻塞）：① 手动 ACK 档在 6 秒过期后会因快照重绘再写回同一条文案（消失约 100–400ms 再出现）；② 「1.5s 后切回读档」需在 `acked:false` 的环境复验，本地夹具无法构造。
