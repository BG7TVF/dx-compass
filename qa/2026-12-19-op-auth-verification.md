# OP 视图未登录设备控制修复 — 测试验收报告

- 测试日期：2026-12-19（UTC）
- 测试目标：`103.82.54.63` / `/opt/dx-compass` / systemd `dx-compass` / 端口 5758
- 被测状态：修复已部署、未提交（`flow.json` + `lib/auth/service.js`，diff 153 行）
- 测试方式：HTTP/curl（经代理，无 cookie / 临时登录 cookie）+ 服务器本地 mock TCP + 浏览器打开 OP 视图
- 结论：**第 1、3、5 项通过；第 2 项不通过、第 4 项存在误放行 —— 建议阻塞交付**，原因是认证中间件的路径匹配区分大小写，而 Node-RED 路由不区分，未登录可用大写路径绕过全部受保护写端点。

## 一、结果总览

| # | 验收项 | 结果 | 说明 |
|---|---|---|---|
| 1 | 未登录 OP 设备控制不出登录弹窗、不返回 401 | 通过（API 层） | 7 类控制动作均未返回 401；可接受的 400/409/502 已记录；OP 视图在浏览器中正常渲染，无登录弹窗 |
| 2 | 管理操作未登录仍为 401 | **不通过** | 小写路径全部 401；但大写路径（`/API/...`）可未登录直达业务层，实测 `preview`/`probe-access`/`update/check`/`sync/config` 均 200 |
| 3 | 已登录行为不变 | 通过 | rotate/band-link/save/preview/probe-access 均正常；`var/auth.json` 已原样还原（sha256 一致） |
| 4 | 白名单外设备控制动作是否被误放行 | **存在误放行** | 动作白名单本身正确（custom/probe-access 小写路径 401）；但经大写路径可放行 `probe-access`、`custom` 等非白名单动作 |
| 5 | mock TCP 验证指令到达设备层 | 通过 | 未登录 `rotate` 返回 202 `dispatched:true`，mock 端口收到 `M120;`（另有轮询 `C2;`） |

## 二、第 1 项：未登录设备控制（无 cookie）

请求均带 OP 视图同款 `X-DX-Seat` 头（`OP1`；天线路由另测 `A`），未带任何 Cookie。

| 操作 | 请求 | 结果 |
|---|---|---|
| 旋转器转向 | `POST /api/devices/rot-1/command` `{"command":"rotate","azimuth":120}` | **400** `transport-not-configured`（未配置链路） |
| 旋转器停止 | `POST /api/devices/rot-1/command` `{"command":"stop"}` | **400** `transport-not-configured` |
| 切换器选择 | `POST /api/devices/sw-1/command` `select in→ant2` | **502** `transport-connect`（无控制链路） |
| 矩阵选择 | `POST /api/devices/mx-1/command` `select in1→out1` | **400** `unknown-channel`（通道映射未配置） |
| 切换器选择（custom） | `POST /api/devices/sw-2/command` `select in→ant1` | **400** `unknown-channel` |
| 天线路由 | `POST /api/devices/an-1/command` `{"command":"route"}`（seat A / OP1） | **409** `radio-unbound`（未做席位心跳绑定） |
| 塔上升 | `POST /api/devices/tw-1/command` `tower_hold up` | **400** `unknown-channel` |
| 塔松开 | `POST /api/devices/tw-1/command` `tower_release` | **202** `ok:true, dispatched:false`（手动塔登记成功） |
| 塔停止 | `POST /api/devices/tw-1/command` `tower_stop` | **202** `ok:true, dispatched:false` |
| 功放设置（vendor） | `POST /api/devices/pa-1/command` `amp_set standby` | **502** `transport-connect` |
| 功放设置（custom） | `POST /api/devices/pa-2/command` `amp_set standby` | **400** `invalid-arg` |
| 席位 band-link 关 | `POST /api/devices` `{"action":"band-link","seat":"OP1","enabled":false}` | **200** `enabled:false` |
| 席位 band-link 开（还原） | 同上 `enabled:true` | **200** `enabled:true` |

**结论**：全部无 401、无 `auth-required`。`transport` 层不触发前端 `setUnauthorizedHandler`（[transport.mjs](file:///workspace/dx-compass-hr5za7a2/public/shared/core/transport.mjs#L62-L70) 中仅 401 调用登录弹窗），因此 OP 页不会弹登录框。

浏览器侧：打开 `http://103.82.54.63:5758/` 并切到 OP 视图，页面完整渲染（席位/地图/天线控制/功放等），**未出现登录弹窗或密码提示**。截图：`/data/tool/browser_outputs/op_view_manual_switch.jpg`（浏览器沙箱路径，未复制）。

> 说明：本轮 UI 验证覆盖到“OP 视图加载无弹窗”；逐项点击 7 类按钮由同路径 API 复现（前端 `sendDeviceCommand` 仅追加 `X-DX-Seat`，与测试请求一致）。

## 三、第 2 项：未登录管理操作（小写路径）

| 端点/动作 | 结果 |
|---|---|
| `POST /api/devices` action=save / delete / layout / rf-link / rf-unlink / ctl-link / ctl-unlink / preview / save-batch / tx-source / tx-source-delete | 全部 **401** `auth-required` |
| `POST /api/devices/rot-1/command` command=probe-access / custom / save | 全部 **401** `auth-required` |
| `POST /api/settings`、`/api/settings/patch`、`/api/settings/reset` | **401** |
| `POST /api/sync/config`、`/api/sync/credentials`、`/api/sync/action` | **401** |
| `POST /api/cameras/discover` | **401** |
| `POST /api/update/check`、`/api/update/apply` | **401** |

小写路径符合预期。

### 但是：大写路径绕过（阻塞问题）

Node-RED/Express 路由大小写不敏感，而 `lib/auth/service.js` 的 `isProtectedPath`/`isDeviceControlPath` 按原样路径匹配（大小写敏感）。未登录改用 `/API/...` 即跳过整个中间件：

| 未登录请求（无 cookie） | 结果 |
|---|---|
| `POST /API/devices` `{"action":"preview",...}` | **200**（本应 401） |
| `POST /API/devices` `{"action":"layout","layouts":[]}` | **200** `{"ok":true,"saved":[]}`（本应 401） |
| `POST /API/devices` `{"action":"save","device":{}}` | **400 invalid-type**（已进入业务层，本应 401） |
| `POST /API/devices` `{"action":"delete","id":"qa-does-not-exist"}` | **404 unknown-device**（已进入业务层） |
| `POST /API/devices/rot-1/command` `{"command":"probe-access"}` | **200** `{"ok":false,"latency_ms":2,"error":"invalid-access-protocol"}`（本应 401） |
| `POST /API/update/check` `{}` | **200**（返回版本 0.4.19 / 最新 0.4.20） |
| `POST /API/sync/config` `{}` | **200**（返回并写入同步配置） |

影响：未登录可执行设备配置写入（save/delete/layout/rf-link/ctl-link/save-batch）、`probe-access`（可对请求体指定的 `host:port` 发起一次外连探测）、settings/sync/update 等管理动作。动作白名单只挡小写路径。

**归因**：`git diff` 显示本次修复未改动 `pathnameOf` / `isProtectedPath`，该大小写绕过属**既有缺陷**；但本次验收第 2 项以“未登录仍为 401”为口径，因此不通过；同时它使“按动作白名单只放行控制指令”的安全目标可被同一手法绕过。

## 四、第 4 项：白名单边界

- 动作层面：`custom`、`probe-access`、`save` 作为 command 走小写路径均 401；`/api/devices` 上非 `band-link` 的 action 全部 401 —— 白名单实现符合设计。
- 路径规范化：`/api/devices/rot-1/command/`（尾斜杠）401；`/api/devices//rot-1/command` 404；`?x=1` 查询串不影响判断（401）。
- 大小写：`command` 值大小写/首尾空格不影响判定（`RoTaTe` 放行、`" probe-access "` 401），符合代码 `trim().toLowerCase()`。
- **实际未登录放行清单（设计内）**：`rotate`、`stop`、`select`、`route`、`tower_hold`、`tower_release`、`tower_stop`、`amp_set`（任意设备 ID，类型由业务层校验）；`POST /api/devices` 的 `action=band-link`（任意 seat）。
- **实际未登录放行清单（设计外，经大写路径）**：`/API/devices` 的全部 action（save/delete/layout/rf-link/rf-unlink/ctl-link/ctl-unlink/preview/save-batch/tx-source/tx-source-delete/band-link/report）、`/API/devices/:id/command` 的全部 command（含 probe-access/custom）、`/API/sync/*`、`/API/update/*` 等。

## 五、第 3 项：已登录回归

临时通过 `node scripts/set-auth.mjs --user admin --password 'QaTemp2026!'` 设置凭据（login 200），验证后已还原。

| 操作 | 结果 |
|---|---|
| 登录 `POST /api/auth/login` | **200** `{"ok":true,"user":"admin"}`，下发 HttpOnly `dx_sid` |
| rotate | **400** `transport-not-configured`（链路未配置，鉴权已通过） |
| band-link 关/开 | **200 / 200** |
| preview | **200** |
| save（空设备） | **400 invalid-type**（业务校验，鉴权已通过） |
| probe-access | **200**（进入探测逻辑） |
| delete（不存在 ID） | **404 unknown-device** |
| layout（空） | **200** |

还原验证：
- `var/auth.json` sha256 = `ca900649f7946462859e5dd5fbc007991415d0b409954198e82363f0c8c3aa01`，与测试前及 `auth.json.bak-20261219-delivery` 完全一致；`rev=2`、`user=admin`、mtime 仍为 2026-12-18 15:31:25。
- 临时会话已失效：带旧 cookie `GET /api/auth/status` → `authenticated:false`；`POST /api/devices preview` → 401。

## 六、第 5 项：mock TCP 到达设备层

1. 服务器本地起 mock TCP：`127.0.0.1:45999`。
2. 登录后创建临时旋转器 `qa-rot`（`yaesu/gs-232b`，host `127.0.0.1`，port `45999`），保存 201。
3. **未登录**发送 `POST /api/devices/qa-rot/command` `{"command":"rotate","azimuth":120}` → **202** `{"ok":true,"dispatched":true,"target_azimuth":120}`。
4. mock 端收到：

```
CONNECT 2026-12-19T14:27:13.509425 from ('127.0.0.1', 34012)
DATA b'C2;'     # 轮询回读方位
DATA b'C2;'
DATA b'C2;'
DATA b'M120;'   # 实际转向指令
DATA b'C2;'
...
```

5. 清理：删除 `qa-rot` → 200 `{"ok":true,"deleted":"qa-rot"}`，设备数回到 14，mock 进程停止、端口已关闭；日志中 `qa-rot` 轮询告警在 14:27:25 后不再出现。

## 七、问题清单

| 级别 | 问题 | 证据/复现 |
|---|---|---|
| **P0（阻塞）** | 认证中间件路径匹配区分大小写，Node-RED 路由不区分；未登录用 `/API/...` 可绕过全部受保护写端点 | `POST /API/devices {"action":"preview"}` → 200；`/API/devices/rot-1/command {"command":"probe-access"}` → 200；`/API/update/check` → 200；`/API/sync/config` → 200（详见 `qa/evidence/phase4.log`） |
| P1 | 该绕过让白名单外动作 `probe-access` 未登录可达，可对任意 `host:port` 发起一次外连探测（SSRF/端口探测面） | 同上；`lib/devices/service.js:1203` probeAccess 使用请求体 `connection` |
| P2（测试副作用，需知会） | 绕过探测中 `POST /API/sync/config {}` 写入了 `var/sync.json`（mtime 14:26:09）。内容为默认值（所有 target 关闭、`secrets:{}`），且测试前未备份该文件，无法逐字节比对 | `cat var/sync.json`；该文件此前配置为空/默认 |
| P2（测试副作用） | 测试临时创建设备 `qa-rot` 并删除；band-link 关/开各一次（最终 `OP1.enabled=true`，仅 `updated_ts` 变化）；设备命令审计表新增若干测试记录 | 设备数已回到 14；`qa-rot` 不存在 |
| P3（观察） | 白名单命中后业务层错误码为 400（`transport-not-configured`），语义更接近配置/链路错误；不影响本次验收口径 | 见第 1 项表 |

## 八、结论与建议

- 第 1、3、5 项通过；第 2 项不通过；第 4 项存在白名单外动作误放行（经大写路径）。
- 建议在合并前修复路径规范化：对 `pathnameOf(req)` 结果统一 `toLowerCase()` 后再匹配（`isProtectedPath` / `isDeviceControlPath` / `PUBLIC_WRITES` 一起处理），或开启 Node-RED 的路由大小写敏感（`case sensitive routing`），并补充 `/API/...` 的回归用例。修复前不建议按“管理操作未登录仍为 401”发布。
- 该大小写缺陷并非本次 diff 引入（`pathnameOf`/`isProtectedPath` 未改动），但本次白名单安全目标同样受其影响，建议同批修复。

## 九、证据文件

- `qa/evidence/phase1.log`：未登录设备控制原始响应
- `qa/evidence/phase2.log`：未登录管理端点 401 明细
- `qa/evidence/phase4.log`：白名单边界与大写路径绕过
- `qa/evidence/mocktcp.server.log`：mock TCP 收到的字节
