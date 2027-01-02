# PR #18 候选 5dc2a9c 复验（阻塞：no-antenna 提示仍不可见；main.mjs 版本位未升）

- 结论：**阻塞**。绿字已与 `verified` 同时刻（-28 ～ -52ms，文案正确），全量 1145/1145 自然退出；但 no-antenna 拒绝仍然**全页无任何提示**（服务端 `reason=no-antenna` 已记录且已广播）。另发现 `main.mjs` 内容有改动但版本位仍是 2.4.53（与上一版相同），存在缓存掩盖修复的风险。
- 对象：`5dc2a9c`（`f0a6f10..5dc2a9c` = 7 文件 +259/−37，新增 `public/shared/op/link-notice.mjs` +64）
- 环境：隔离实例（57585、假切换器 18845、RadioInfo 12060），真浏览器 WS 路径
- 边界：未触碰现场与测试服；未合并、未发版

## 一、项 1：绿字与 verified 同步（通过）

| 波段 | 报文→发布 | 报文→verified | 绿字相对 verified | 文案 |
| --- | --- | --- | --- | --- |
| 20m→40m | 109ms | 181ms | **-52ms** | 已切换到 ANT 40m（回读已确认） |
| 40m→2m | 106ms | 163ms | **-28ms** | 已切换到 ANT 2m（回读已确认） |
| 2m→15m | 105ms | 176ms | **-40ms** | 已切换到 ANT 15m（回读已确认） |

- 三次都 `op-bottom-note good`，天线名与本次切换一致，多次换波段不丢提示（上一版是 +2.5s，本轮修好）。

## 二、项 2：no-antenna 拒绝提示（未通过）

- 实测：15m→6m（6m 无天线）→ 服务端日志 `band-link: S1 15m->6m no-antenna -`，`band_link.seats.S1.last = {band:'6m', reason:'no-antenna', status:0}` 已写入；**6 秒内** `#opAntSwitchNote` 无黄字、`#opToast`/toast 无内容，**全页叶子节点扫描「没有可用天线 / 未下发 / no-antenna」= 0 条**，也确实未下发（`CMD` 0 条）。
- 说明「`band-link-tick` 带 seat/last 给页面当场渲染」这条链路对拒绝轮仍未生效（广播可能没发出，或 `link-notice.mjs` 对拒绝体没有产出 DOM）。
- occupied / ambiguous 未单独构造（同一渲染入口，no-antenna 不通则两者同样不可见）。

## 三、项 3：版本位与缓存（部分通过）

| 资源 | 版本位 |
| --- | --- |
| `op-page.mjs` | **2.4.54** ✅（`main.mjs` 里引用，未强刷即加载新版） |
| `i18n.js` | 2.4.52 |
| `op.css` | 1.6.13 |
| `main.mjs` | **2.4.53（与 f0a6f10 完全相同）** ❌ |

- `public/js/main.mjs` 在 `5dc2a9c` 确实有改动（+2/−1，引用 `link-notice.mjs`），但 `index.html` 里的 `main.mjs?v=` 仍是 2.4.53 → 已经在用的浏览器会继续命中旧 `main.mjs`，等于新逻辑不加载。建议把 `main.mjs?v` 一并升到 2.4.54。

## 四、项 4：回归（通过）

| 项 | 结果 |
| --- | --- |
| `npm test`（不加 `--test-force-exit`） | **EXIT=0**，33s，`tests 1145 / pass 1145 / fail 0 / cancelled 0` |
| 静默 202 / 派发即返回 | 报文→发布 105–109ms（≤200ms），由仓库用例断言 `dispatched_background=true` 并通过 |
| 端到端 | 报文→verified 163–181ms（≤1 秒） |

## 五、证据

| 文件 | 内容 |
| --- | --- |
| `evidence/pr18f-full.txt` | 全量 1145/1145、`cancelled 0`、EXIT=0、33s |
| `evidence/pr18e.json`、`pr18e-op.png` | 三段绿字/verified 计时、拒绝扫描结果 |
| `e2e-scripts/pr18e.mjs`（已按本轮口径更新） | 可复跑脚本 |

## 六、建议

1. 拒绝轮广播：在 `band-link-tick` 里带上 `switch_follow_up:false, seat, last{band,reason,ts}`，并确认 flow 里 `actions.length===0` 时确实 `node.send` 了 broadcast（当前服务端状态已变但页面无输入）。
2. `link-notice.mjs` 对拒绝体需要一条可断言的输出（`#opAntSwitchNote` 黄字 + 一次 toast），并给单测补一个 DOM 断言。
3. `main.mjs?v` 升到 2.4.54，避免缓存命中旧文件。
