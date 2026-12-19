# OP 视图四项 UI 修复 — 复验报告

- 测试日期：2026-12-20（UTC）
- 环境：`103.82.54.63` / `/opt/dx-compass` / `dx-compass` 服务（active）/ 前端静态资源已更新（`op-page.mjs`、`op.css`）
- 测试方式：真实浏览器（headless Chrome，经 SSH 本地转发访问，避开代理对大文件的限速）+ CDP 真实鼠标/键盘事件 + 网络响应捕获；API 用 curl 复核
- 结论：**五项全部通过**；发现 1 个非阻塞问题（塔长按重复下发产生未捕获 Promise 拒绝）。

## 一、结果总览

| # | 验收项 | 结果 |
|---|---|---|
| 1 | 快捷转向 8 格文案、直接转向、失败 toast、编辑模式/Esc/完成 | 通过 |
| 2 | 塔 / 切换器 / 矩阵 / 功放 / 天线 fallback 逐项下发非 401 | 通过 |
| 3 | `#opSeatName` 与功放/电台卡一致显示「席位 1」 | 通过 |
| 4 | 大写管理端点 401、大写白名单仍可用、probe-access/custom 401、mock TCP | 通过 |
| 5 | 设备页正常、OP 初始加载无 JS 异常、未登录无登录弹窗 | 通过 |

## 二、第 1 项：快捷转向

8 个格子文案（实测 DOM）：

```
北 0° / 东北 45° / 东 90° / 东南 135° / 南 180° / 西南 225° / 西 270° / 西北 315°
```

| 操作 | 网络请求 | 结果 |
|---|---|---|
| 点「东北」 | `POST /api/devices/rot-1/command` `{"command":"rotate","azimuth":45}` | 400（业务层：未配置接入通道） |
| 点「东」 | 同上 `azimuth:90` | 400 |
| 顶部 toast | `#opToast`：`指令发送失败 · 该设备尚未配置接入通道，无法下发命令` | 可见，矩形 y=54，位于 1920×993 视口内 |
| 登录框 | `#authOverlay` 始终 `modal-overlay hidden` | 未弹出 |
| 「编辑快捷转向」后点第 4 格 | 无 rotate 请求 | 打开 `#opPresetOverlay`：标题「快捷转向 4」，名称「东南」，角度「135」 |
| Esc | — | 编辑器关闭；编辑模式仍保持 |
| 再点第 5 格 | 无 rotate 请求 | 编辑器再次打开 |
| 取消 | — | 编辑器关闭 |
| 点「完成编辑」退出后再点「东北」 | `rotate azimuth:45` | 恢复直接转向 |

截图：[item1-preset-toast.png](computer:///workspace/dx-compass-hr5za7a2/qa/evidence/ui/item1-preset-toast.png)、[item1-editor.png](computer:///workspace/dx-compass-hr5za7a2/qa/evidence/ui/item1-editor.png)

## 三、第 2 项：新增控制入口（逐项点击）

| 入口 | 实测请求（无 401） | 结果 |
|---|---|---|
| 塔「上升」长按 1.2s | 3× `tower_hold up` + `tower_release` | 400 / … / 202（松开即下发 release） |
| 塔「下降」长按 0.9s | 2× `tower_hold down` + `tower_release` | 400 / 202 |
| 塔「停止」 | `tower_stop` | 202 |
| 切换器 sw-1 | 端口选项 `in`；出口 `ant1..ant4`；选 `in→ant2` | 502 `transport-connect` |
| 切换器 sw-2 | `in→ant1` | 400 `unknown-channel` |
| 矩阵 mx-1 | 端口 `in1,in2`；出口 `out1..out4`；选 `in1→out1` | 400 `unknown-channel` |
| 功放 pa-1 | 按钮：开机 / 关机 / Operate / Standby / 清除故障 | 5 条 `amp_set` 均为 502 `transport-connect` |
| 天线切换 fallback | 列表仅有 `Beam 20`（an-1）；点击 | `route` 409 `radio-unbound` |

失败时 toast 均可见：`指令发送失败 · 未配置对应通道` / `· 连接设备失败` / `· 该席位未绑定电台设备`，矩形 y=54，`inView=true`。

截图：[item2-controls.png](computer:///workspace/dx-compass-hr5za7a2/qa/evidence/ui/item2-controls.png)、[item2-antenna-route.png](computer:///workspace/dx-compass-hr5za7a2/qa/evidence/ui/item2-antenna-route.png)

## 四、第 3 项：席位显示

设备快照到达后：

- `#opSeatName` = `席位 1`
- 功放区汇总 `#opAmpSum` = `席位 1·2 台`
- OP 视图全文不含「尚未绑定席位」
- 设备页对应卡片显示 `RIG Rig 1 席位 1（自动分配）`

说明：页面刚打开、`/api/devices` 尚未返回的瞬间，席位与功放卡都处于空态（此时才显示「尚未绑定席位」），不存在“未绑定”与「席位 1」并存。

## 五、第 4 项：鉴权回归 + mock TCP

| 请求（未登录） | 结果 |
|---|---|
| `POST /API/devices` preview / save | 401 |
| `POST /API/devices/rot-1/command` probe-access / custom | 401 |
| `POST /API/update/check`、`/API/sync/credentials` | 401 |
| `POST /API/devices/rot-1/command` rotate / stop | 400 `transport-not-configured`（已过鉴权） |
| `POST /API/Devices` band-link | 200 |
| 小写 `probe-access` / `custom` | 401 |

mock TCP（服务器本地 `127.0.0.1:45999`）：临时旋转器 `qa-rot3`，**未登录 + 大写路径** `POST /API/devices/qa-rot3/command` `rotate 120` → **202 `dispatched:true`**，mock 收到：

```
CONNECT 2026-12-19T16:25:30.424241 ('127.0.0.1', 34018)
DATA b'C2;'
DATA b'M120;'
```

已删除 `qa-rot3`，设备数回到 14，mock 进程/端口关闭。

## 六、第 5 项：无回归

- OP 初始加载（设备快照返回后）：无 `Runtime.exceptionThrown`、无 console error；`#authOverlay` 保持 hidden。
- 页面 reload 后 OP 再次正常渲染：8 个快捷格、`席位 1`，无登录弹窗。
- 设备页（临时管理员会话）：正常渲染「14 台设备」画布与卡片，无 JS 异常；验证后已还原凭据。
- 截图：[item5-op-reload.png](computer:///workspace/dx-compass-hr5za7a2/qa/evidence/ui/item5-op-reload.png)、[item5-device-page.png](computer:///workspace/dx-compass-hr5za7a2/qa/evidence/ui/item5-device-page.png)

## 七、问题清单

| 级别 | 问题 | 证据/位置 |
|---|---|---|
| P3（非阻塞） | 塔长按期间，`startTowerHold` 的 500ms 定时器直接 `void sendDeviceCommand(...)`，失败时产生未捕获 Promise 拒绝（控制台 `HttpError: HTTP 400 /api/devices/tw-1/command`）。首帧有 toast/卡片提示，但重复帧的异常会刷控制台 | [op-page.mjs](file:///workspace/dx-compass-hr5za7a2/public/js/pages/op-page.mjs#L2591-L2602)；`qa/evidence/ui/ui-log.json` 的 `item5-errors` |
| 观察 | 初次进入 OP、设备快照未到时，席位/功放均显示空态「尚未绑定席位」，快照到达（≤3s）后统一为「席位 1」；这是加载态，不是并存缺陷 | 第 3 项 |
| 观察 | 测试中 `/api/analysis/paths?hours=2` 出现 400（与本次 UI 改动无关，未纳入验收） | 网络日志 |

建议（不涉及本次改动范围）：给塔长按重复下发加 `.catch(() => {})`，或复用 `runDeviceCommand` 的错误反馈，避免未捕获拒绝。

## 八、环境还原

- `var/auth.json` 临时改凭据用于设备页/mock TCP 验证，已原样还原：sha256 `ca900649f7946462859e5dd5fbc007991415d0b409954198e82363f0c8c3aa01`，`rev=2`，mtime 仍为 2026-12-18 15:31:25；临时会话失效（`authenticated:false`）。
- 临时设备 `qa-rot3` 已删除（设备数 14）；mock 监听已停止；服务 `active`，无新增错误日志。
- band-link `OP1` 两次置 true（仅 `updated_ts` 变化）；设备命令审计新增本轮测试记录。
- 未改代码、未提交；`qa/` 为新增未跟踪目录。

## 九、证据文件

- [ui-log.json](computer:///workspace/dx-compass-hr5za7a2/qa/evidence/ui/ui-log.json)：全部交互、请求体、响应码、toast 文本/坐标
- [mocktcp.log](computer:///workspace/dx-compass-hr5za7a2/qa/evidence/ui/mocktcp.log)
- 截图目录：[qa/evidence/ui](computer:///workspace/dx-compass-hr5za7a2/qa/evidence/ui)
