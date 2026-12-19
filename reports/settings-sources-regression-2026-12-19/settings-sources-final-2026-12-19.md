# 设置 → 数据源 · 最终确认报告

- 测试对象：`http://103.82.54.63:5758`
- 部署资源：`style.css?v=3.0.7`、`i18n.js?v=2.4.20`、`main.mjs?v=2.4.13`
- 测试时间：2026-12-19 18:47–19:02（Asia/Shanghai）
- 结论：**4 项确认全部通过，无阻塞问题。**

## 1. 缺密钥 400 且不落库

对每个平台先以关闭状态写入非密钥必填值，再发 `enabled=true` 且缺密钥的请求。所有平台均返回 400 `required-missing`，`enabled` 保持 false，请求前后 `/api/sync/status` 的 `targets/secrets/global/readiness/blocked` 完全一致（立即读取与 1 秒后读取均一致），预置值未被清空。

| 平台 | 预置值 | 缺的必填 | 返回 | 400 后 enabled | 状态一致 |
|---|---|---|---|---|---|
| QRZ | 无 | `apikey` | 400 `fields=["apikey"]` | false | 是 |
| Wavelog | `url=https://example.com/dx/api/adif/import`、`format=adif` | `token` | 400 `fields=["token"]` | false | 是 |
| Club Log | `callsign=BG7TVF` | `apikey` | 400 `fields=["apikey"]` | false | 是 |
| eQSL | `callsign=BG7TVF`、`qthnick=""` | `password` | 400 `fields=["password"]` | false | 是 |
| HRDLog | `callsign=BG7TVF` | `code` | 400 `fields=["code"]` | false | 是 |

LoTW：

- 证书保留未动，`/api/sync/status` 的 `secrets.lotw.cert=true`。
- 预置 `cqz=3`、`ituz=33` 后发送 `enabled=true` 且 CQ/ITU 为空：返回 400 `required-missing`、`fields=["cqz"]`；`enabled=false`，`cqz/ituz` 原值保留，状态前后一致。
- 缺证书场景按要求未执行（避免清掉现有证书），以单测结果为准。

说明：服务器 `var/sync.json` 无直接文件访问权限，以上以 `/api/sync/status` 的持久化读取结果（跨请求、跨秒一致）作为等价验证。

## 2. 关闭状态空凭据保存

六个平台逐一测试：`enabled=false` + 空凭据保存均返回 **HTTP 200**，保存前后 `/api/sync/status` 无差异。

## 3. QRZ 登录失败后清空的错误字段归零

- 用临时 QRZ `bg7tvf-test / Fake-Test-2026!` 制造登录失败：
  - `configured=true`、`username=bg7tvf-test`
  - `loginBlocked=true`
  - `loginError="Username/password incorrect - blocked until ..."`
  - `loginRetryAt="2026-12-19T10:59:04.935Z"`
  - 页面状态显示「登录失败」
- 点击「清除凭据」并确认后：
  - `configured=false`、`username=""`、`session=false`
  - `loginBlocked=false`
  - `loginError=""`
  - `loginRetryAt=null`
  - 页面显示「未配置」，用户名/口令输入框为空
- 页面刷新时序：清空后约 300 ms 仍可能读到上一帧「登录失败」，约 700 ms 后稳定为「未配置」；后端在清除请求完成时已归零。

## 4. 回归确认

| 检查项 | 结果 | 说明 |
|---|---|---|
| LoTW 字段 | 通过 | 仅「证书 / CQ 分区 / ITU 分区」+ 上传方式，`set-desc` 小字数量 0 |
| Wavelog 高级折叠 | 通过 | 默认折叠，展开后显示「载荷格式」 |
| de/fr/ja 英文回落 | 通过 | 三语均无 `Missing credentials`、`Clear credentials`；按钮、徽标、计数、平台说明均为对应语言 |
| 400 不落库 | 通过 | 见第 1 节，六个平台状态前后一致 |
| 关闭状态空凭据保存 200 | 通过 | 见第 2 节 |

德语抽查：`Deaktiviert / Experimentell / Zertifikat bereit / Nicht gespeichert / Ausstehend 0 / OK 0 / Zugangsdaten löschen`，平台说明全德语。
法语抽查：`Désactivé / Expérimental / Certificat prêt / Non enregistré / En attente 0 / Effacer les identifiants`。
日语抽查：`無効 / 実験的 / 証明書準備完了 / 未保存 / 待機 0 / 認証情報を削除`。

## 观察项（非阻塞）

1. LoTW 在 CQ、ITU 同时为空时，400 的 `fields` 只返回第一个缺失项 `["cqz"]`（不是全部缺失项）。不影响 400 与非落库行为；若 API 消费方依赖完整缺失列表，需要调整。
2. QRZ 清除后 UI 状态刷新约需 0.7 秒；极短时间内仍可能显示上一帧状态，后端字段已即时归零。

## 收尾状态

- 六个平台均为 `enabled=false`、空值；Wavelog `format=adif`。
- LoTW 证书保留：`secrets.lotw.cert=true`。
- 临时 QRZ、HamQTH 凭据已清空：
  - `configured=false`、`username=""`、`session=false`
  - `loginBlocked=false`、`loginError=""`、`loginRetryAt=null`
  - `hamqthConfigured=false`
- 语言恢复 `zh`。
- API 与浏览器会话均已退出：`/api/auth/status` 为 `authenticated=false`。
- 未恢复 auth、未提交代码。

## 限制

- 未直接读取服务器磁盘配置；以持久化状态端点跨请求一致性验证。
- LoTW 缺证书场景未实测，避免清除现有证书；按任务要求以单测结果为准。
