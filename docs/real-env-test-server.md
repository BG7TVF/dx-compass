# 真机测试环境（DX-Compass 专属测试服务器）

> 本文件记录测试服务器的授权与操作约定。**GitHub 仓库 `BG7TV/DX-Compass` 是公开仓库，
> 任何真实口令（含服务器 root 密码）一律不得写入被 git 跟踪的文件**，包括本文件。

## 授权记录

2026-12-16，用户（BG7TV）明确授权：`103.82.54.63` 专属于本项目做真实环境测试，
允许直接登录部署、改配置、重启服务、造数据做端到端验证；项目内需要管理员账号口令的地方
由 Agent 自行设置；今后所有真机测试都在这台机器上做。

## 连接信息

| 项目 | 值 |
| --- | --- |
| 主机 | `103.82.54.63`（Ubuntu 22.04.5 LTS，x86_64，2C / 2G，可用磁盘 ~43G） |
| SSH 账号 | `root` |
| SSH 口令 | 存放在 `.tmp/test-server.secret`（已被 `.gitignore` 排除，禁止提交） |
| SSH 密钥 | `~/.ssh/dxcompass_test`；公钥已写入 `/root/.ssh/authorized_keys` |
| 密钥登录前提 | sshd 主配置为 `PubkeyAuthentication no`，已由 `/etc/ssh/sshd_config.d/99-trae-test.conf` 覆写为 `yes` |
| 运行时 | node v20.20.2 / npm 10.8.2 |
| 部署目录 | `/opt/dx-compass`（git 工作树，HEAD = `b90c5ed` v0.4.10） |
| 服务 | `dx-compass.service`（Node-RED，端口 5758）、`dx-compass-wall.service`（墙屏，端口 5859） |
| 数据库 | `/opt/dx-compass/dxcompass`（SQLite，~905MB） |
| 应用管理员 | 用户名 `admin`（仅这台测试机）；口令只存在于测试机的 `var/auth.json`（由 `scripts/set-auth.mjs` 写入，mode 0600），不写入任何被 git 跟踪的文件 |
| 已装系统包 | `sqlite3`、`mosquitto`（监听 127.0.0.1:1883）、`mosquitto-clients`；node 依赖 `serialport` 走 `npm install` 正常 |
| 设备模拟器 | `/root/dx-sim/sim.cjs` + `dxc-sim.service`（开机自启）；只监听 127.0.0.1：http 18081、modbus-tcp 15020、udp 18082、tcp 18083，MQTT 走 mosquitto 1883，前缀 `dxc/sim` |
| E2E 脚本 | `/root/dx-sim/e2e.cjs`（`timeout 240 node e2e.cjs`，跑完自动删除 `e2e-*` 设备；日志 `/root/dx-sim/e2e.log`） |


## 部署 / 回滚流程

Node-RED 的运行时就是 `flow.json`（`settings.js` 里 `flowFile: "flow.json"`、`-u /opt/dx-compass`），
服务停止时可能回写该文件，因此改 flow 必须按这个顺序：

```
systemctl stop dx-compass.service      # 1. 先停，避免回写覆盖
scp 改动文件 root@103.82.54.63:/opt/dx-compass/...   # 2. 再覆盖
systemctl start dx-compass.service     # 3. 启动后才生效
journalctl -u dx-compass.service --since "-1 min" --no-pager
```

回滚：`cd /opt/dx-compass && git reset --hard b90c5ed`，flow 用
`/root/backups/20261216-032414/flow.json` 还原后重启。已有备份：
`/root/backups/20261216-032414/{dxcompass,flow.json,package.json}`、`/root/backups/phase-deploy.tgz`。

## 从 Windows（PowerShell 5）远程操作的坑

- `ssh.exe` / `scp.exe` 统一带 `-i ~/.ssh/dxcompass_test -o BatchMode=yes -o UserKnownHostsFile=<临时路径>`。
- 管道送脚本时 PowerShell 会加 BOM 并把换行改成 CRLF，远端必须清洗：
  `... | bash` 之前接 `sed '1s/^\xef\xbb\xbf//' | tr -d '\r'`。
- **远端脚本必须纯 ASCII**：非 ASCII 字节经 PS 管道会被破坏，bash 报 `unexpected EOF`。
- 不要在 PowerShell 里内联 `ssh "..."` 带转义引号/`$(...)`，整条命令会被解析失败；写成脚本文件再执行。

## 已在这台机器上验证过的事项

- Linux 全量单测 `npm test` 通过（Windows / Linux 双平台）。
- 老库升级兼容：`devices` 表新增 `access_method` / `access_json` 两列的迁移链、
  塔放器配置种子、`access_method` 回填，两轮重启后收敛为 `written=0 skipped=14`。
- 服务端读路径兜底：DB 列为空时 `/api/devices` 快照已返回正确的 `access_method`。
- 公网 5758 已放行，浏览器可直接访问 `http://103.82.54.63:5758/` 做 UI 验收。
- 自定义协议端到端：`e2e.cjs` 建 http / modbus-tcp / mqtt 三台 `custom` 设备，
  注册、轮询、`probe-access`、命令写入与读回、秘钥脱敏与沿用、错误码、`none` 门控
  共 34 项断言全通过（详见方案 §10「自定义协议端到端联调」）。
- `/api/devices` 的 `action:'save'` 首建返回 **HTTP 201**（不是 200），断言时按 `body.ok` 判定。
- 设备页浏览器实操：整页可见文本已无 `dev.*` 原始键名（补齐 `dev.config.pulseMs`、
  `dev.config.linkAccess/linkAccessTcp/linkAccessLocal/serialPort`、`dev.custom.fc`、
  `dev.config.hamlibAmpNote`、`dev.switch.stateNoSource/stateUnknown`）；
  `i18n.js` 是静态资源，改完只需递增 `index.html` 的 `?v=`，无需重启服务。
- 批量部署口径：`lib/**` 改动必须重启（模块被 Node-RED 缓存），`public/**` 不用；
  整包用 `tar -czf deploy.tgz -T deploy-list.txt` → `scp` → `tar -xzf … -C /opt/dx-compass`，
  再在服务器上 `md5sum -c deploy-check.md5` 与本地清单核对，避免漏文件。

