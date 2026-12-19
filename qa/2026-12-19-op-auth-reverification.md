# 大小写路径认证绕过修复 — 复验报告

- 测试日期：2026-12-19（UTC）
- 测试环境：`103.82.54.63` / `/opt/dx-compass` / systemd `dx-compass` / 端口 5758
- 部署状态：修复已部署，服务重启于 `2026-12-19 14:36:23 UTC`
- 复验结论：**全部通过**（1–5 项），未发现阻塞问题。

## 修复确认

`lib/auth/service.js` 新增 `normalizePath()`：统一 `toLowerCase()` 并去掉一个尾斜杠；`httpMiddleware` 改用 `authPathOf(req)`（= `normalizePath(pathnameOf(req))`），`isProtectedPath` 也基于归一化路径匹配：

```js
function normalizePath(pathname) {
    let value = String(pathname || '/').toLowerCase();
    if (value.length > 1 && value.endsWith('/')) value = value.slice(0, -1);
    return value || '/';
}
function authPathOf(req) { return normalizePath(pathnameOf(req)); }
```

## 第 1 项：大写/混合大小写管理端点（未登录，无 cookie）

| 请求 | 结果 |
|---|---|
| `POST /API/devices` preview | **401** `auth-required` |
| `POST /API/devices` layout | **401** |
| `POST /API/devices` save | **401** |
| `POST /API/devices` delete | **401** |
| `POST /API/devices/rot-1/command` probe-access | **401** |
| `POST /API/devices/rot-1/command` custom | **401** |
| `POST /API/update/check` | **401** |
| `POST /API/sync/config` | **401** |
| `POST /API/sync/credentials` | **401** |
| `POST /API/settings` | **401** |
| `POST /Api/Devices/` delete | **401** |

副作用核对：`var/sync.json`（sha256 `a9262cb0…`）与 `context/global/global.json` 在探针前后哈希不变；`/API/sync/config` 未写入。上一轮发现的绕过已不可复现。

补充归一化探针（均无绕过）：

| 请求 | 结果 |
|---|---|
| `POST /Api/DEVICES/` save | **401**（归一化生效） |
| `POST /API/Devices//` delete | 404（路由本身不匹配，未进入业务层） |
| `POST /api/%64evices` preview | 404（未解码路由，未进入业务层） |

## 第 2 项：大写路径白名单仍放行（未登录）

| 请求 | 结果 |
|---|---|
| `POST /API/devices/rot-1/command` `rotate 120` | **400** `transport-not-configured`（鉴权已通过，进入业务层） |
| `POST /API/devices/rot-1/command` `stop` | **400** `transport-not-configured` |
| `POST /API/Devices` `band-link` enabled=true | **200** `{"ok":true,"seat":"OP1","enabled":true}` |
| `POST /Api/Devices/Rot-1/Command` `stop` | **404** `unknown-device`（说明鉴权已通过，设备 ID 未匹配） |
| `POST /API/devices/rot-1/command/`（一个尾斜杠） `rotate 121` | **400** `transport-not-configured` |
| `POST /API/devices/tw-1/command` `tower_release` | **202** `ok:true, dispatched:false` |
| `POST /API/devices/rot-1/command` `{"command":"ROTATE"}` | **400** `transport-not-configured`（动作值大小写仍按小写比较） |

## 第 3 项：小写回归

| 请求 | 结果 |
|---|---|
| `POST /api/devices` preview / save | **401 / 401** |
| `POST /api/devices/rot-1/command` probe-access | **401** |
| `POST /api/settings`、`/api/sync/config`、`/api/update/check` | **401** |
| `POST /api/devices/rot-1/command` rotate | **400** `transport-not-configured` |
| `POST /api/devices` band-link | **200** |

## 第 4 项：mock TCP + 大写路径未登录 rotate

1. 服务器本地 mock TCP `127.0.0.1:45999`。
2. 登录后临时创建旋转器 `qa-rot2`（`yaesu/gs-232b`，host `127.0.0.1`，port `45999`），保存 **201**。
3. **未登录**、大写路径发送 `POST /API/devices/qa-rot2/command` `{"command":"rotate","azimuth":120}` → **202** `{"ok":true,"dispatched":true,"target_azimuth":120}`。
4. mock 收到：

```
CONNECT 2026-12-19T14:40:37.286465 from ('127.0.0.1', 34014)
DATA b'C2;'    # 轮询回读
DATA b'M120;'  # 实际转向指令
DATA b'C2;'
DATA b'C2;'
```

5. 清理：删除 `qa-rot2` → 200 `{"ok":true,"deleted":"qa-rot2"}`；设备数回到 14；mock 进程停止、端口关闭；`qa-rot2` 轮询告警在删除后停止。

## 第 5 项：sync.json 恢复与 LoTW 证书

- `var/sync.json` sha256 `a9262cb08d08123d9429e4d73d8852ba5df0c7b0467e8a7fd70b6b4e49fd0dde`，测试全程未变化。
- 所有平台 `enabled=false`：clublog / qrz / eqsl / hrdlog / lotw / wavelog。
- `secrets.lotw.cert` 存在（PEM，`-----BEGIN CERTIFICATE-----` 开头）；`/api/sync/status` 返回 `secrets: {"lotw": true}`。
- `GET /api/sync/status` → **200** `{"ok":true,"enabled":true,...}`，无错误字段。

## 环境还原

- `var/auth.json` 已原样还原：sha256 `ca900649f7946462859e5dd5fbc007991415d0b409954198e82363f0c8c3aa01`（与测试前、`auth.json.bak-20261219-delivery` 一致），`rev=2`，mtime 仍为 2026-12-18 15:31:25；临时会话失效（`/api/auth/status` → `authenticated:false`，大写受保护端点仍 401）。
- 临时设备 `qa-rot2` 已删除；设备总数 14。
- band-link `OP1` 最终 `enabled=true`（与原状态一致，仅 `updated_ts` 变化）。
- 设备命令审计表保留本轮测试产生的小量记录（未清理）。
- 未改代码、未提交。

## 问题清单

| 级别 | 问题 | 说明 |
|---|---|---|
| — | 无阻塞问题 | 上一轮的大小写绕过已修复，复验未发现新的绕过或回归 |
| P3（观察） | `POST /API/Devices//`、`/api/%64evices` 返回 404 而非 401 | 路由层不匹配，请求未进入业务层，不构成安全风险；若希望“所有变体都显式 401”，可再加一层路径规范化，但非必需 |
| P3（测试副作用） | 设备命令审计新增少量测试记录；band-link 仅 `updated_ts` 变化 | 已记录，供后续清理时参考 |

## 证据文件

- `qa/evidence/2026-12-19-reverify/phaseA.log`：大写管理端点 401
- `qa/evidence/2026-12-19-reverify/phaseBC.log`：大写白名单 + 小写回归
- `qa/evidence/2026-12-19-reverify/mocktcp.log`：mock TCP 收到的字节
