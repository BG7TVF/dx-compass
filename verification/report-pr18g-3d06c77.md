# PR #18 候选 3d06c77 最终复验（阻塞：拒绝轮广播没到浏览器）

- 结论：**阻塞**。版本位链已修好（实测加载 2.4.55 的 `main.mjs` 与 `op-page.mjs`），绿字与 `verified` 同步（+3 / −35 / −31ms），全量 1148/1148 自然退出；但 no-antenna 拒绝仍然**零渲染**，且抓到根因：拒绝轮根本没有 WS 广播到达浏览器。
- 对象：`3d06c77`（版本位链统一 2.4.55、`antEmpty` 不清结论、黄字补 `warn`、flow 第二出口接 WS）
- 环境：隔离实例（57585、假切换器 18845、RadioInfo 12060），真浏览器 WS 路径
- 边界：未触碰现场与测试服；未合并、未发版

## 一、项 1：no-antenna 提示（未通过，根因已定位）

| 检查 | 实测 |
| --- | --- |
| 服务端是否判定 | 是：`band-link: S1 15m->6m no-antenna -`，`band_link.seats.S1.last = {band:'6m', reason:'no-antenna', status:0}` |
| 是否下发 | 否（`CMD sw-g` 0 条） |
| `#opAntSwitchNote` 文本 | **始终为空**（14 秒、40ms 采样，连空态文案都没有） |
| `warn` 类黄字 | **0** |
| `#opToast` | **0** |
| 重复拒绝（连发 2 次 50100，间隔 5.2s） | toast 弹 0 次 |
| **WS 帧**（监听 `framereceived`，过滤含 `band-link`/`link`） | **3 秒内 0 条** |

- 结论：页面拿不到任何输入 —— 拒绝轮（`actions.length === 0`）的 `band-link-tick` 广播没有发出，或没走到接 WS 的那个出口。所以 `link-notice.mjs` 再正确也不会渲染。
- 建议：在 flow 的 `Run band link` 第二出口上确认「无动作但结论变化」也 `node.send([null, broadcast])`；或把广播并到第一出口的返回体里（用单测断言 `result.broadcast !== null` 当 `last.reason` 变化）。
- occupied / ambiguous 同一入口，未单独构造（no-antenna 不通则同样不可见）。

## 二、项 2：版本位链（通过）

`performance.getEntriesByType('resource')` 实测页面**真的加载**了：

```
/js/main.mjs?v=2.4.55
/js/pages/op-page.mjs?v=2.4.55
/shared/op/link-notice.mjs?v=1.0.0
```

不是只看 HTML 属性，而是实际请求到的 URL 就是 2.4.55。

## 三、项 3：绿字不退化（通过）

| 波段 | 绿字相对 `verified` | 文案 |
| --- | --- | --- |
| →ANT 40m | **+3ms** | 已切换到 ANT 40m（回读已确认） |
| →ANT 2m | **−35ms** | 已切换到 ANT 2m（回读已确认） |
| →ANT 15m | **−31ms** | 已切换到 ANT 15m（回读已确认） |

`op-bottom-note good`，天线名与本次切换一致。

## 四、项 4：回归（通过）

| 项 | 结果 |
| --- | --- |
| `npm test`（不加 `--test-force-exit`） | **EXIT=0**，33s，`tests 1148 / pass 1148 / fail 0 / cancelled 0` |
| 报文→发布 | 107 / 105 / 105 ms（≤200ms） |
| 报文→verified | 129 / 169 / 167 ms（≤1 秒） |

## 五、证据

| 文件 | 内容 |
| --- | --- |
| `evidence/pr18g-full.txt` | 全量 1148/1148、`cancelled 0`、EXIT=0 |
| `evidence/pr18e.json`、`pr18e-op.png` | 绿字/verified 计时、`PERF` 版本位 |
| `evidence/pr18g-reject.png`、`e2e-scripts/rej2.mjs`、`ws.mjs` | 拒绝提示宽口径采样（NOTES 为空）、WS 帧抓取（0 条） |
