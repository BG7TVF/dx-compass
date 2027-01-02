# PR #18 候选 484ddc8 定向复验（通过，可放行）

- 结论：**通过**。一次拒绝只弹一次 toast（两条通道仍各到一帧），黄字与文案不变；间隔 5 秒再拒同一结论为 0 帧 0 toast；occupied / ambiguous 各 1 次 toast；实载版本位 2.4.56；绿字与 `verified` 同步 −19 ~ −31ms；`npm test` 自然退出、`cancelled 0`。
- 对象：`484ddc8`（拒绝分支统一走 `noteLinkRejection(info && info.last)`；版本位链 2.4.56；新增四条断言）
- 环境：隔离实例（Node-RED 57585、假切换器 18845、RadioInfo 12060，真 Chrome WS 路径）；未触碰现场 10.10.20.202 与测试服；未合并、未发版

## 一、项 1：一次拒绝只弹一次（通过）

| 检查 | 实测 |
| --- | --- |
| WS 帧（一次拒绝） | **2 条** `band-link-tick`，间隔 2ms，同 `last.ts` |
| 帧体 | `seat:'S1'`、`switch_follow_up:false`、`last:{band:'6m', reason:'no-antenna', antenna_id:null}` |
| `#opToast` | **1 次**（文案 `6M 该频段没有本席位可达的天线`） |
| `#opAntSwitchNote` | `op-bottom-note op-antswitch-pending warn`，文案不变 |
| 间隔 5s 再拒同一结论 | **0 帧、0 toast**（`seen_band` 未变，本轮不再判定） |
| 拒绝是否下发 | 0（`CMD sw-g` 前后 +0） |

对比上一轮 `685ea5f`：同样两条帧，toast 从 2 次降到 1 次，帧数与文案都没有变化——只有去重这一处被修掉，没有连带副作用。

## 二、项 3：occupied / ambiguous 抽验（通过）

夹具：3 进 4 出无源矩阵 `sw-x`（`access_method:'none'`），`radio-g`→`in1`、`radio-g2`（席位 2）→`in2`、`sw-g.ant5`→`in3`；S2 电台在线（`routed_by` 只认在线席位）。

| 用例 | 帧 | `last.reason` | toast | 黄字 |
| --- | --- | --- | --- | --- |
| occupied（20m 唯一可达天线归 S2） | 2 | `occupied` | **1**（`20M 该频段天线正被其它席位占用`） | warn ✅ |
| ambiguous（20m 三副空闲单频、无优先） | 2 | `ambiguous` | **1**（`20M 候选天线多副且未设优先天线`） | warn ✅ |

## 三、项 4：版本位实际加载（通过）

`performance.getEntriesByType('resource')` 实测页面**真的请求**了：

```
/js/main.mjs?v=2.4.56
/js/pages/op-page.mjs?v=2.4.56
/shared/op/link-notice.mjs?v=1.0.0
```

`public/index.html` → `main.mjs?v=2.4.56` → `import … op-page.mjs?v=2.4.56` 三者一致，架构 pin 同步改过（`tests/architecture.test.js`）。

## 四、项 2：绿字回归（通过）

| 波段 | 报文→发布 | 报文→verified | 绿字 − verified | 文案 |
| --- | --- | --- | --- | --- |
| →ANT 40m | 105ms | 166ms | **−29ms** | 已切换到 ANT 40m（回读已确认） |
| →ANT 2m | 104ms | 164ms | **−31ms** | 已切换到 ANT 2m（回读已确认） |
| →ANT 15m | 41ms | 162ms | **−19ms** | 已切换到 ANT 15m（回读已确认） |

`op-bottom-note good`，天线名与本次切换一致。

## 五、全量与新增断言（通过）

- `npm test`（不加 `--test-force-exit`）：**EXIT=0**，32s，`tests 1152 / pass 1152 / fail 0 / cancelled 0`。
- 新增断言已落地且被全量覆盖：
  - 源码锁定：`assert.match(op, /noteLinkRejection\(info && info\.last\)/)`（旧写法 `paintAntSwitchNote(); opToast(decided.notice.text)` 的断言已删除，改法不会被回退）；
  - 同一帧送两次只弹一次（`toasts === 1`）；
  - 换结论各一次（`toasts === 2`）；
  - >120s 旧结论不弹（`toasts` 保持 2）。

## 六、证据

| 文件 | 内容 |
| --- | --- |
| [pr18i-full.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr18i-full.txt) | `npm test` 1152/1152、`cancelled 0`、EXIT=0 |
| [pr18i-browser.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr18i-browser.txt) | 12 条结论 + 帧原文 + 绿字计时 + `PERF` |
| [pr18i.json](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr18i.json) | 逐帧时间戳、toast 时间戳、三个阶段样本 |
| [pr18i-op.png](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr18i-op.png) | 复验结束时 OP 截图 |
| [pr18i.mjs](file:///workspace/dx-compass-a4emwlpd/verification/e2e-scripts/pr18i.mjs) | 本轮探针（WS 帧 + `#opToast` MutationObserver 计数 + 矩阵夹具 + 绿字计时） |

## 七、放行结论

- 本轮四项全部通过，`685ea5f` 的阻塞项已消除，且没有引入回归（时延、文案、版本位、全量均未退化）。
- **建议放行**：可按团队流程合并 PR #18 并打 tag / 发 Release（`package.json` 0.4.29，tag 与版本位保持一致）。
- 遗留（非阻塞）：页面加载时若快照里的结论在 120 秒内，会按设计重播一次 toast（`lastLinkRejectKey` 初值为空）；如需彻底静默可另开一条小改动。
