# dx-compass 0.4.28 候选（1c6ea9f）问题清单

复验结论：**通过（Pass），可发版**。以下 1 条发版前建议 + 2 条观察，均不阻塞。

---

## CAND-1（建议，非阻塞）`settings-model.mjs` 改了但没有版本位

**现象**：本候选 `public/js/settings-model.mjs` 新增 `bandOfKhz` 导出（PR #15），但它是全仓唯一没有 `?v=` 的改动资源，被 6 个模块用同一个 URL 引用：

```
public/js/main.mjs:6            from './settings-model.mjs'
public/js/pages/op-page.mjs:13  from '../settings-model.mjs'      ← 2.4.39 里 import {…, bandOfKhz}
public/js/pages/qso-page.mjs:13
public/js/pages/spot-page.mjs:9
public/js/pages/band-stats-page.mjs:13
public/js/pages/settings-page.mjs:11
```

**实测（模拟旧缓存）**：

```
旧 settings-model（无 bandOfKhz）时： {"menuPresent":true,"opButton":true,"qsoRows":0}
控制台问题： ["pageerror: The requested module '../settings-model.mjs' does not provide an export named 'bandOfKhz'"]
```

即新 `op-page.mjs?v=2.4.39` 配上旧 `settings-model.mjs` 会直接抛模块解析错误，整个前端 JS 不启动（只剩静态骨架）。见 [cand-cache.txt](evidence/cand-cache.txt)。

**为什么现在不阻塞**：主站静态服务是 `cache-control: public, max-age=0`，每次都会回源校验，正常部署拿不到旧文件；旧位 URL（如 `?v=2.4.38`）实测返回的也是当前内容。

**建议**：发版前给上述 6 处 import 统一加同一版本位（例如 `?v=2.4.1`），并把 `index.html` 的 `main.mjs` 位号再进一格。成本很低，可消除「任何一层 CDN / 反代 / 离线缓存把静态资源缓存时间拉长就白屏」的风险——这类故障现场排查代价很高（页面看似加载成功，但所有交互失效）。

---

## CAND-2（观察）大屏入口链没有版本位

`public/bigscreen/index.html` 用 `<script type="module" src="main.mjs">`（无 `?v=`），`main.mjs` 又 `import './wall-page.mjs'`（无 `?v=`），而 `wall-page.mjs` 本次改过（补 `shared/data/devices.mjs?v=2.4.1`）。

**现状安全**：`bigscreen/server.js` 对 JS/CSS 回 `public, max-age=0, must-revalidate`，ETag 随文件大小与 mtime 变化，浏览器每次都会校验（[bigscreen/server.js#L211-L216](bigscreen/server.js#L211-L216)）。

**风险**：与 CAND-1 同源——一旦前面挂 CDN，大屏会继续跑旧 `wall-page`（进而导入旧 `devices.mjs`，拿不到本次 25s 超时修复）。不阻塞，记为后续整理项。

---

## CAND-3（说明）本轮 3a 首跑失败是夹具撞 id

首跑 `f1-api.mjs` 的 3a 报 `409 antenna-unreachable`。原因是我的 OP 夹具把 40m 天线命名为 `ant-40`，与 PR #14 夹具 `radio-4 → sw-a1 → sw-a2 → ant-40` 的 id 相同，`seed15.mjs` 删除并重建 `ant-40` 时把两跳链路拆掉了。

把 OP 夹具改成 `ant-40x` 后 3a 稳定 PASS（`steps=[ack-timeout, unverified]`、`unacked=[sw-a1,sw-a2]`）。**与产品无关**，脚本已同步修正到 `verification/e2e-scripts/seed15.mjs`。

---

## 附：上一轮遗留（本候选未涉及，仍适用）

| 编号 | 摘要 | 影响 |
| --- | --- | --- |
| ISSUE-15-3 | 表外频率时 SPOT 过滤把正常波段 spot 全隐藏（`band=''` 精确匹配） | 操作员在表外频率看不到任何常规 spot |
| ISSUE-15-4 | OP 地图 spot 图层不随 radio 报文即时重绘，约 10–15s 才跟上 | 换频后短时间内地图与徽标不一致 |
| ISSUE-15-5 | 前端 kHz 表比 `lib/radio/bands.js` 宽（含仅前端有的 `4M`），注释「同一张表」不完全成立 | 边缘频率界面显示波段、联动/route 认为无波段 |

均已在上轮报告记录，未在本候选修复。ISSUE-15-1（旧结论残留）与 ISSUE-15-2（0 读数文案）已修复并复验通过。
