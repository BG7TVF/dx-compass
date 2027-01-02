# PR #18 最终候选 a87424f 复验（阻塞）

- 结论：**阻塞**。仓库自带的新用例在该 head 上直接失败：`联动下发不等 ACK：设备静默时命令立即返回` 实测 **1501ms**（期望 100ms 量级）；同时 `npm test` 不加 `--test-force-exit` **无法自然退出**（band-link 单文件 >120s、全量 >280s 仍在跑）。
- 对象：`a87424f`（`f957887..a87424f` = 11 文件 +344/−35；`commands.js +115`、`custom/poll.js +18`、`events.js +34`、`service.js +11`、`op-page.mjs +67`、版本位 2.4.53/2.4.52）
- 环境：工作区直跑（Node 22.23.4，依赖经 `/home/trae/rc0428/node_modules` 软链）
- 边界：未触碰现场与测试服；未合并、未发版

## 一、阻塞项

### B1 自带用例失败：联动下发仍在等 ACK（1501ms）

```
not ok 292 - 联动下发不等 ACK：设备静默时命令立即返回，commanded 留着等回读
  error: '联动下发必须在 100ms 量级返回，实际 1501ms'
  expected: true   actual: false
```

- 1501ms 正好是 ack 超时（1500ms）+ 1ms，说明该路径上 `commands.js` 的「不等 ACK」分支没有生效（很可能被 `custom/poll.js` 新增的后台回读等待重新串进来了，或者 `bandLinkTick` 走的不是新的 fire-and-forget 分支）。
- 这正是本轮点名第 3 项「设备静默时联动下发约毫秒级返回」的判据，属于功能未达标。

### B2 `npm test` 不自然退出

| 命令 | 结果 |
| --- | --- |
| `node --test tests/band-link-latency.test.js`（不加 force-exit） | 120s 超时仍在跑（`EXIT=124`），输出停在 19 条用例之后 |
| `npm test`（不加 force-exit） | 280s 超时仍在跑（`EXIT=124`） |
| 加 `--test-force-exit` | 17s 完成：`tests 1084 / pass 1083 / fail 1 / cancelled 0` |

- 有句柄没释放（与该文件新增的后台回读/定时器路径吻合），属于发版硬门槛未过。

## 二、未完成的部分（等 B1/B2 修好后需要重跑）

上一 head `f957887` 的定向结论（**仅对 f957887 有效**）：

| 项 | f957887 实测 |
| --- | --- |
| 联动绿字 | 3/3 次换波段都出「已切换到 ANT 40m/2m/15m（设备已回执）」，文案与手动点击一致 |
| 静默下发 | 报文→发布 105 / 105ms；静默期间 `verified=false`，黄字「已发送，设备未回执（回读位置仍为 ant3）」可见 |
| 拒绝提示 | **未观测到**：服务端 `band_link.seats.S1.last.reason = no-antenna` 已记录，但页面 8 秒全页扫描无「没有可用天线 / 未下发」文本，也无 toast（当时判为待修） |
| 时延 | 报文→发布 105 / 104 / 43ms |

a87424f 改动了 `commands.js`、`custom/poll.js`、`events.js`、`op-page.mjs`（+344 行），上述行为都需要在修复后按第 1–6 项重新取证；本轮只确认了「自带用例失败 + 不自然退出」这两条硬阻塞。

## 三、建议修复方向

1. `bandLinkTick` → route 的调用改用 fire-and-forget（`commanded` 先写、ACK/回读走事件回填），不要在 dispatch 里 `await` ack 超时；用仓库那条失败用例当验收（应在 ≤100ms 返回）。
2. 新加的后台回读/定时器在用例结束前 `unref()` 或显式清理，`after()` 里断言无 `Timeout`/`TCPConnectWrap` 残留，恢复 `npm test` 自然退出。
3. no-antenna/occupied 的可见提示（f957887 未生效）：确认渲染链路依赖 `band-link-tick` 广播，而拒绝轮次 `actions.length === 0` → `broadcast: null`，页面拿不到刷新信号；需要让拒绝轮也广播，或在快照轮询里比对 `band_link.last.ts`。

## 四、证据

| 文件 | 内容 |
| --- | --- |
| `evidence/pr18c-band.txt` | band-link 单文件：19 ok + `not ok 12`（1501ms），随后挂住 `EXIT=124` |
| `evidence/pr18c-full.txt` | 全量（force-exit）：1084 例、1 fail、`cancelled 0` |
