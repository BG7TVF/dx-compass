# PR #19 候选 469b5ea 定向复验（通过，可放行）

- 结论：**通过**。真实浏览器里换波段成功提示为「已从 ANT 20/15/10 切换到 ANT 6m（回读已确认）」，A/B 名称都正确，没有「已从 B 切到 B」；首次切换（原天线未知）降级为「已切换到 ANT 20/15/10（回读已确认）」，不出现空来源；手动点击仍是「（设备已回执）」且 1.5s 保鲜正常；实载 2.4.60；`npm test` 1160/1160 自然退出。
- 对象：`469b5ea`（`successText()` 统一入口 + `lastRoutedAntenna` 仅在回读确认后更新；版本位 2.4.60，`link-notice.mjs?v=1.2.1`）
- 环境：隔离实例（Node-RED 57585、假切换器 18845、RadioInfo 12060，真 Chrome）；**每次都用全新实例**（无既有路由），未触碰现场与测试服；未合并、未发版

## 一、项 1：已知原天线的换波段（通过）

夹具：`ANT 20/15/10`(ant-m, 端口1) / `ANT 6m`(ant-6, 端口2) / `ANT 40m`(ant-40, 端口3)，电台 `PC-A`，联动开。

| 步骤 | 页面 `#opAntSwitchNote` |
| --- | --- |
| 20m（首次） | `已切换到 ANT 20/15/10（回读已确认）` |
| 20m → 6m | **`已从 ANT 20/15/10 切换到 ANT 6m（回读已确认）`** |
| 刷新页面 → 40m | **`已从 ANT 6m 切换到 ANT 40m（回读已确认）`** |

服务端同刻日志（顺序一致）：

```
band-link: S1 ?->20m only ant-m
band-link: S1 20m->6m single-band ant-6
band-link: S1 6m->40m single-band ant-40
```

- 不出现「已从 ANT 6m 切换到 ANT 6m」；也不出现空来源（`已从 切换到` / `切换到 （`）。
- `lastRoutedAntenna` 只在回读确认后更新，因此未回读期间不会把自己的目标当成来源。

## 二、项 2：首次切换降级（通过）

页面刚打开、本席位尚无任何已确认路由时，第一次联动切换：

```
已切换到 ANT 20/15/10（回读已确认）      ← 无「已从」，无空来源
```

补充观察：刷新页面后如果席位**已有**已确认路由，快照会在首帧把原天线写进 `lastRoutedAntenna`，所以刷新后的第一次切换仍写成「已从 ANT 6m 切换到 ANT 40m」——这是「知道原天线」而非降级，实测也正确（见项 1 第三行）。

## 三、项 3：手动点击 ACK 档 + 保鲜（通过）

关掉联动、电台 15m，点击 `ANT 20/15/10`：

```
t=383ms  已从 ANT 40m 切换到 ANT 20/15/10（设备已回执）   cls=op-bottom-note good
（之后 2 秒内无再改写）
```

「（设备已回执）」分档正确，动宾结构与联动一致（同样写「已从 A 切换到 B」），1.5s 保鲜没有回退。

## 四、项 4：版本位与全量（通过）

```
/js/main.mjs?v=2.4.60
/js/pages/op-page.mjs?v=2.4.60
/shared/op/link-notice.mjs?v=1.2.1
```

`npm test`（不加 `--test-force-exit`）：**EXIT=0**，33s，`tests 1160 / pass 1160 / fail 0 / cancelled 0`，全文 0 处 `not ok`。

## 五、证据

| 文件 | 内容 |
| --- | --- |
| [pr19-browser.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr19-browser.txt) | 8/8 结论：三段时间轴文案、手动 ACK、`PERF` |
| [pr19.json](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr19.json) | 原始采样（文案、时间轴、perf） |
| [pr19-full.txt](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr19-full.txt) | 全量 1160/1160、`cancelled 0` |
| [pr19-op.png](file:///workspace/dx-compass-a4emwlpd/verification/evidence/pr19-op.png) | 复验结束时 OP 截图 |
| [pr19.mjs](file:///workspace/dx-compass-a4emwlpd/verification/e2e-scripts/pr19.mjs) | 本轮探针（三段时序 + 手动点击 + perf） |

## 六、放行结论

- 4 项全部通过，0.4.30 现场反馈的「读不出从哪切到哪」已解决，且未引入自指/空来源/降级错误。
- **建议放行**：合并 PR #19 并打 tag / 发 Release（版本位 2.4.60，`package.json` 版本与 tag 保持一致）。
