# 真机测试环境（DX-Compass 专属测试服务器）

> 本文件记录测试服务器的授权与操作约定。**GitHub 仓库 `BG7TV/DX-Compass` 是公开仓库，
> 任何真实口令（含服务器 root 密码）一律不得写入被 git 跟踪的文件**，包括本文件。

## 授权记录

2026-12-16，用户（BG7TV）明确授权：`103.82.54.63` 专属于本项目做真实环境测试，
允许直接登录部署、改配置、重启服务、造数据做端到端验证；项目内需要管理员账号口令的地方
由 Agent 自行设置；今后所有真机测试都在这台机器上做。

> 在本机做的部署与验收**必须按 [开发/修改任务 SOP](dev-sop.md) 阶段 5（部署）与
> 阶段 6（逐设备类型 × 逐接入方式 × 逐协议的 UI 验收）执行**；
> 仅"没有报错、没有键名泄漏"不构成验收通过。
> 该 SOP 起因见 [事故报告 2026-12-16](incident-2026-12-16-device-settings.md)。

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
  **第三轮重跑（2026-12-16）**：同一脚本已扩到 **41 步全 PASS / 0 fail**
  （日志 `/root/dx-sim/e2e-round3.log`）；另加 `e4-manual-save.cjs` **22 步全 PASS**，
  实测「手动态保存不清库值」「swr×vendor 降级」「存量 manual 电台不强制徽标」
  （日志 `/root/dx-sim/e4-manual-save.log`，明细见 [字段矩阵 §13.4](device-field-matrix.md)）。
- `/api/devices` 的 `action:'save'` 首建返回 **HTTP 201**（不是 200），断言时按 `body.ok` 判定。
- 设备页浏览器实操：整页可见文本已无 `dev.*` 原始键名（补齐 `dev.config.pulseMs`、
  `dev.config.linkAccess/linkAccessTcp/linkAccessLocal/serialPort`、`dev.custom.fc`、
  `dev.config.hamlibAmpNote`、`dev.switch.stateNoSource/stateUnknown`）；
  `i18n.js` 是静态资源，改完只需递增 `index.html` 的 `?v=`，无需重启服务。
- 批量部署口径：`lib/**` 改动必须重启（模块被 Node-RED 缓存），`public/**` 不用；
  整包用 `tar -czf deploy.tgz -T deploy-list.txt` → `scp` → `tar -xzf … -C /opt/dx-compass`，
  再在服务器上 `md5sum -c deploy-check.md5` 与本地清单核对，避免漏文件。

## 第四轮部署记录（2026-12-16，11 条拍板落地）

**部署方式**：逐文件 `scp` 到 `/opt/dx-compass`；本轮 `lib/**` **未改** → **未 restart**，
部署后 `systemctl is-active` 仍为 `active`。

**三方 md5 一致（本地 == 远端磁盘）**：

| 文件 | md5 |
|---|---|
| `public/js/pages/devices-page.mjs` | `84702c2ada4c8260d1c7a8b62862f8df` |
| `public/shared/device-field-matrix.mjs` | `2dbb35960cbde62335ceda22724e1ff2` |
| `public/js/main.mjs` | `008008a5047ecd0ea972d9ba972ccee5` |
| `public/index.html` | `49301c5f0a50ed13e2d16505dad0331b` |
| `public/js/i18n.js` | `28f9eae621fdc4d5c37b5def2638926d` |
| `public/js/i18n-gap.js` | `6115601a604797ae863b79b24e3d4d5c` |
| `tools/i18n-gap-gen.mjs` | `79d54ef3f72743bf82e64e7406c5bb73` |
| `tests/device-field-matrix.test.mjs` | `efe922b759a23dcf7bac74987fdae4f9` |

**服务器侧测试**（node v20.20.2）：全量 `node --test` = **916 pass / 0 fail / 0 skipped**；
单跑 `tests/device-field-matrix.test.mjs` = **34 pass / 0 fail**。
本地 Windows（node v24.22.0）同步复跑 = **919 pass / 0 fail / 0 skipped**、门禁 **34 pass / 0 fail**。
**3 条差额未逐条定位**（已排除缺文件与平台门控，见 [字段矩阵 §13.1](device-field-matrix.md)），
不得据此声称两端等价。

**E3 真机复验（两条新回归，全程未点保存）**：`pa-2` 功放表单 14 节点正常渲染、
`cfg_amp_brand` 生效、无裸露 i18n 键、确认加载 `devices-page.mjs?v=2.4.6`；
`tw-1` 切「手动」后 6 个继电器项 + `travel_timeout_sec` 共 7 项 `document` 计数 0，切回「自动」值保留。

**SSH 侧新增的坑（补 §52 清单）**：沙箱内 `known_hosts` 不可写，缺
`-o UserKnownHostsFile=NUL` 会直接 `Host key verification failed`；
`ssh -o LogLevel=ERROR` 在 `known_hosts` 只读场景下不够，必须显式指定 NUL。

**部署后漂移（发版前用 `md5sum -c` 实测）**：本地又叠加了另一条**未部署**的改动流
（自托管 IBM Plex 字体、霓虹配色降为低饱和、emoji/内联样式改 CSS 类、`…` 省略号统一、CSS `?v=` 升版，
见根目录 `去AI味对比报告.md`，改动时间 21:29–22:22）。
方法：本地对发版工作树逐文件算 md5 生成清单 → `scp` 到 `/tmp/release-check.md5` →
`cd /opt/dx-compass && md5sum -c /tmp/release-check.md5`。结果：
发版 **43 个文件 = 11 与测试服一致 / 26 内容不同 / 6 服务器无**（6 个即 `public/fonts/`）。
11 个一致文件 = 本事故的全部未被该流触碰的设备改动
（`lib/devices/{access,model,service}.js`、`public/js/main.mjs`、
`public/js/pages/devices-page.mjs`、`public/shared/device-field-matrix.mjs`、`tools/i18n-gap-gen.mjs`、
`tests/{architecture,device-access,devices,device-field-matrix}.test.*`）。
26 个不一致中 **4 个是两条流共用同一文件**：`public/index.html`、`public/js/i18n.js`、
`public/js/i18n-gap.js`、`public/css/devices.css` —— 本事故那部分改动已在服务器上部署并验收，
差异全部来自该流；另 **22 个为纯该流文件**，**未经 E2/E3/E4，仅 E1（本地全量 919/0）覆盖**。
上表 8 个 md5 为**部署当时**的值，其中上述 4 个共用文件发版前已变化，不得复用。

