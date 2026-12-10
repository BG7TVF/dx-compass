# DX-Compass

基于 Node-RED 的 DX Spot、竞赛实时监测与台站控制台。通过 **dxwatch.com**（FT8/SSB/DIGI 等）、**reversebeacon.net RBN**（CW，含 dB 信号强度）与 **PSKReporter MQTT v2**（DIGI 实时流）三路公开数据持续监测呼号收到的 spot，在地图上实时打点；可选接入 **N1MM+**，显示本台 QSO 地图、竞赛分数、速率与席位状态。页面提供 **Spot / QSO / Propagation / OP View / Devices** 五个视图，另有独立的**只读竞赛大屏**（端口 **5859**），适合现场投屏。

当前仓库代码包含多分屏布局、4 套主题、11 种界面语言、设备画布编辑与集中控制、摄像头监看、告警规则、决策辅助、黑匣子历史留痕，以及统一的设置 schema。版本号以 `package.json` 为准。

## 部署边界（仅提醒）

本项目按**本机或自有局域网内自用**的场景开发。程序不做任何网络拦截，也不判断当前是否处于公网环境，部署在哪里由使用者自己决定。下面的内容只是提醒，不是限制，也不构成任何自动保护。

- 建议只在自有网络内使用，不要把 5758 / 5859 / 12060-12062 直接映射到公网。
- 如果确实要跨网络访问，请自行评估风险并做好访问控制。
- 因公网或云服务器部署导致的设备误控、数据泄露、法律责任等后果，由使用者自行承担，与项目及开发者无关。

## 一键安装（复制即用）

在 **Ubuntu 服务器终端**直接粘贴下面一行命令，即可自动完成“下载代码 → 安装依赖 → 启动服务”：

```bash
curl -fsSL https://raw.githubusercontent.com/BG7TVF/dx-compass/main/bootstrap.sh | sudo bash
```

没有 `curl` 时可用 `wget`：

```bash
wget -qO- https://raw.githubusercontent.com/BG7TVF/dx-compass/main/bootstrap.sh | sudo bash
```

服务器访问 GitHub 困难时，改用 **Gitee 镜像**（国内下载更快）：

```bash
curl -fsSL https://gitee.com/fatman985KG/dx-compass/raw/main/bootstrap-gitee.sh | sudo bash
```

> Gitee 仓库 `https://gitee.com/fatman985KG/dx-compass.git` 是 GitHub 的**自动镜像**：所有开发与更新只提交到 GitHub（`https://github.com/BG7TVF/dx-compass`），Gitee 会自动同步，两个源的代码始终一致。请勿直接在 Gitee 上提交改动（会被同步覆盖），也无需向 Gitee 推送；镜像同步可能有短暂延迟。`bootstrap-gitee.sh` 与 `bootstrap.sh` 功能完全相同，只是下载源指向 Gitee。

脚本会将代码安装到 `/opt/dx-compass`，注册并启动：

- `dx-compass`：主服务，端口 **5758**
- `dx-compass-wall`：只读大屏，端口 **5859**

完成后访问：

- 监测界面：`http://<服务器IP>:5758/`
- 只读竞赛大屏：`http://<服务器IP>:5859/`
- Node-RED 编辑器：默认关闭（`httpAdminRoot: false`），需要时在本地 `settings.js` 临时开启并重启

> 该命令可**重复执行**：已安装时会自动更新代码到最新版本后重新部署。
> 服务器通过代理访问 GitHub 时：先下载脚本再带代理变量运行，见文末[常见问题](#常见问题)。
> 提醒：如无必要，不要把 5758 暴露到公网（程序不做拦截，见[部署边界](#部署边界仅提醒)）。

### 管理员登录（设置页 / 设备页）

设置页与设备页的配置写入需要管理员登录；Spot、QSO、传播、OP、记录、5859 大屏和摄像头流仍保持只读可用，不需要登录。首次部署或忘记密码时，在项目目录执行：

```bash
npm run auth:set
```

密码使用 `scrypt` 加盐哈希保存在 `var/auth.json`（已被 `.gitignore` 忽略，权限 0600），登录态是 HttpOnly + SameSite=Strict 的会话 Cookie，服务重启后需要重新登录。未设置密码前，这两个页面的写接口会返回 `auth-not-configured`。

> 局域网 HTTP 下 Cookie 无法加 `Secure`：能阻止未授权写入和误操作，但不能防止同网段嗅探。远程维护建议走 SSH 隧道或 VPN。

**没有 root 权限？** 去掉 `sudo` 即可按当前用户安装到自己的家目录（见[方式三：普通用户免 root 安装](#方式三普通用户免-root-安装)）：

```bash
curl -fsSL https://raw.githubusercontent.com/BG7TVF/dx-compass/main/bootstrap.sh | bash

# 或使用 Gitee 镜像源
curl -fsSL https://gitee.com/fatman985KG/dx-compass/raw/main/bootstrap-gitee.sh | bash
```

## 功能总览

- **实时多源 Spot**：dxwatch（默认 30 秒）、RBN（默认 10 秒，含 SNR dB 与 WPM）、PSKReporter MQTT（DIGI 实时流）三路并行；按监测呼号过滤、跨源去重、归一化模式与频段后写入 SQLite 并经 WebSocket 推送。
- **多分屏 Spot 地图**：`1×1` / `2×2` / `3×3` 自由切换；默认监测 9 个呼号，上限可配到 27，超出当前屏数时自动轮询翻页。地图支持频段热力图、晨昏线、大圆航线、标记淡出、按频段着色、OSM / 高德底图。
- **QSO 竞赛视图**：接入 N1MM+ UDP 或 HTTP relay 后，显示最新 QSO 顶部条、按电台生成的频率/模式/TX 卡片、当前总分、上一个 QSO、QSO 速率与 QSO 地图；QSO 坐标优先从 QRZ.com 查询，失败时回退到网格与已积累点库。
- **OP View 操作台**：面向操作员的一屏席位视角，集中席位铭牌、决策建议、波段占用、对手情报、世界地图、视频监看、设备控制、天线切换、功放、台站卡片、QSO 速率/分数/按波段统计、呼号校验与乘数矩阵。
- **Devices 设备画布**：12 种设备类型，RF / 控制连线，旋转器 / 功放 / 切换器 / 矩阵 / 塔 / 摄像头统一接入；支持手动与自动接入、TX 源互锁、设备指令租约、摄像头 ONVIF / 快照 / RTSP 取流。
- **告警与决策辅助**：内置本台 Spot 与对手 Spot 提醒，支持弹窗、语音、提示音、静音时段与可选的告警规则；OP 视图提供规则建议、路径可通性研判、乘数联动提示。
- **黑匣子历史**：N1MM 原始报文、电台状态、操作员上下线、分数、空间天气、原始数据源载荷、SCP、设备遥测、告警命中、建议事件、系统事件等按变化粒度留痕，默认滚动保留 14 天。
- **只读竞赛大屏**：独立进程、精确静态白名单、只代理 7 个只读接口，不提供任何写操作；U 型版面、对手大卡、空间天气轮播、席位配色、自适应字号与删行。
- **统一设置与多语言**：134 项设置由单一 schema 定义（7 个域、schema 版本 5），服务端逐键校验；设置页 8 个页签，支持搜索、导出 / 导入、分域重置与本机配置档；11 种界面语言，词典由 `npm test` 校验。

## 页面与视图

菜单包含 **Spot / QSO / Propagation / OP View / Devices / Settings**。Spot、QSO、Propagation、OP View 共用顶栏时钟、竞赛倒计时与菜单；Devices 为独立编辑视图。

### Spot 视图

- 每个监测呼号一张地图，`1×1` / `2×2` / `3×3` 布局按浏览器本地保存；呼号多于可见窗口时自动轮询翻页，并显示页码。
- 标记按模式分别设置存活时间（默认 CW / SSB / DIGI 各 30 分钟），按频段着色，随时间线性淡出；地图可自动适配本台与最新 spot。
- CW 与 DIGI 可按频段打开热力图，强度随 SNR 与标记存活时间变化；点击频段框切换对应频段。
- 所有地图显示晨昏线与夜半球阴影（默认每分钟刷新），可开关大圆航线；底图支持 OpenStreetMap 与高德地图（高德使用 GCJ-02，在中国境内存在偏移）。
- 本台呼号被 spot 时可独立开启红色标记、弹窗与语音提醒；标记存活时间与最多显示数量可调。
- Spot 采集任务**常开**（受各数据源开关控制，默认三路均开启），服务启动后自动运行；添加呼号后无需点击“开始监控”。新增呼号会立即向 dxwatch 回填最多 200 条历史 spot。
- 右侧 Records 面板显示全部 Spot、录制数据与操作员历史；黑匣子页签可直接查询历史表。

### QSO 视图

- 顶部实时条显示最新 QSO：RUN / S&P、频率、对方呼号、RST 收发、交换信息、波段、模式、操作员与相对时间。
- QSO 地图按频段着色，从本台位置绘制大圆线；新乘数带 `M` 徽章，QSO 持久化到 SQLite，刷新或重启后恢复。地图标记默认永久（`qsoTtl=0`），也可配置为按 QSO 时间淡出，仅影响显示层。
- 右侧面板按已上报电台动态生成频率 / 模式 / TX 卡片（SO2R、MS、MM 下多台并列），并显示当前总分（QSO / 乘数 / 点数 / Score）、上一个 QSO、最近 60 分钟 QSO 速率柱状图（默认 5 分钟一桶）、QSO/分钟图、按操作员与按波段统计。
- 本台 Spot 与对手告警规则统一在 QSO 视图消费；即使操作员停在 Spot / Propagation / OP 视图，本台被 spot 的提醒仍会出现。
- QSO 坐标查询顺序：QRZ.com → QSO 报文中的网格 → 已积累的 spot 坐标库。QRZ 凭据在 Settings → 数据源 中配置，密码不回显。

### OP View

OP View 是操作员席位的一屏工作台，按五列组织：

- **席位与建议**：席位铭牌（席位号、实时 OP、电台、频率 / 模式 / 波段）、席位选择器、决策建议卡片、波段占用、对手情报。席位来自 N1MM 实例或 Devices 页的席位计划。
- **中央地图**：Spot、QSO、本台与对手位置统一显示；叠加天线指向扇区、旋转器罗盘、频率认领标记与工作范围。点击地图可直接给当前天线对应的旋转器下达方位。
- **视频监看**：显示当前席位接通天线所绑定摄像头的画面，按天线切换自动换源；画面由服务器统一拉取后以 multipart MJPEG 分发。
- **设备控制**：旋转器预设、点动、停止；天线切换；塔升降；功放开关与调谐等。旋转器支持最多 8 个本机预设，长按预设键编辑；点动单击 ±1°，按住连续 ±10°。运动中的旋转器拒绝新方向，需要先停止或等待到位后的稳定期。
- **功放湾与台站卡片**：每台功放一块 LCD 风格仪表；台站卡片显示本席位电台的收发、波段、频率、模式，并提供“频率联动”开关——开启后电台换段时自动选择并接通对应天线（单频段天线优先，其次“优先天线”，裁定不出或已被占用时不抢占）。
- **底部数据格**：QSO 速率曲线、当前 QSO 数与总分、按波段 QSO 分布、可疑呼号校验、乘数矩阵（可按波段/总计切换）。
- **右栏**：空间天气、频段条件、可通性（Workability）列表。可通性基于 PSKReporter FT8 报告对 CW/SSB 做双向估算，样本不足时明确标为 unknown，不强行给结论。
- **频率认领**：同一席位可认领一个频率；其他席位认领同一频率时返回冲突，释放只能由认领席位执行。前端状态与服务端 `POST /api/frequency-claims/:action` 同步。

可疑呼号校验会综合 SCP、QRZ 与本地确认名单；操作员确认“无误”的呼号写入服务端共享设置，后续不再重复提示。

### Propagation 视图

- **投影**：Mercator / 方位投影（以本台网格为中心）/ Robinson，均按 cover 语义铺满画布。
- **背景层**：MUF 传播预测、Open-Meteo 全球天气、NOAA OVATION 极光概率；叠加实时晨昏线。
- **交互**：鼠标悬停显示经纬度；点击地图设置 DX 位置，用于点对点路径与 DX 天气。
- **数据面板**：12 张空间天气卡片（SFI、SSN、Kp、A、Bz、Bt、太阳风、质子密度、X 射线、Dst、极光、DRAP，均带历史迷你曲线）、NOAA R/S/G、10 个 HF 波段的日 / 夜条件、DE → DX 24 小时可用性矩阵、全球 MUF / foF2 读数、最佳发射仰角、DX 天气，以及 NASA SDO AIA 193 太阳图像。
- 预测结果由服务器统一计算，页面只做插值、投影与着色；`/api/prop` 返回原始快照与 `forecast`，传播页和大屏共用同一份模型。

### Devices 视图

菜单 **Devices** 是画布编辑器：从左侧调色板拖出设备即可创建，点选后在右侧修改属性，在画布上拉 RF / 控制连线，卡片上直接下发指令并查看回读状态。

- **设备类型**：`radio` / `swr` / `bpf` / `amp` / `antenna` / `tower` / `rotator` / `switch` / `matrix` / `combiner` / `serial` / `camera`，共 12 种。
- **RF 链路**：天线 `in` ← 切换器 `antN` / 矩阵 `outN`，用于 TX 可达判定、波段剪枝和端口映射。
- **控制链路**：串口服务器 `serialN` ↔ 设备控制口。地址解析顺序为“设备自己的 host/port → 沿控制连线继承串口服务器地址与 serialN”；取不到时标记 `unconfigured`，不会静默假装成功。
- **父子关系**（塔 → 旋转器 → 天线）用于展示与归属；删除父节点前必须先迁移或删除子节点（`409 has-children`）。
- **接入方式（手动 / 自动）**：每台有接入通道的设备可设 `access_mode`，默认自动。手动表示现场由人操作，系统不建连接、不轮询、不下发、不接收上报，但端口派生、RF 可达、波段剪枝与发射互锁照常使用它；控制按钮置灰并说明原因。天线与合路器是无源结构，不提供该选项。
- **旋转器**：`rotctld`（Hamlib，默认 4533）与 Yaesu `GS-232`。品牌覆盖 Yaesu、K3NG、Green Heron、M2、Prosistel、AlfaSpid、Hy-Gain、ERC 与通用型号；`actual = (physical + installation offset) mod 360`。没有配置地址时卡片只预览目标方位，不发送指令。
- **功放**：Elecraft KPA500 / KPA1500（串口 ASCII）、国赫 AMP1000（MQTT）、SPE Expert 1.3K / 1.5K / 2K（官方串口状态串）、ACOM 500S / 600S / 700S / 1200S / 2020S（二进制遥测）、RF-Kit RF2K-S / RF2K+（HTTP 只读身份与版本）、OM Power OM2501A / OM3501A / OM4001A（rev.4 TCP）。
- **切换器与矩阵**：4O3A Antenna Genius 8×2（v4 ASCII 与旧二进制双栈）、Station Genius（只写，协议未验证）、Hamation / ShackLan ZSERVER 4×8、Green Heron Everyware 4×8、wa4mcm 1×4 ASCII、RemoteQTH Six2Two 2×6（MQTT）、Array Solutions RCS-4（只写，先全断后置位）、Amplitec SW3000-6（仅回读）、Array Solutions Stack Match。未验证型号在型号表标 `verified:false`，界面显著提示；只写型号下发成功后状态是“未验证”，不会伪装成已确认。
- **塔**：`up_channel` / `down_channel`、`pulse_ms`（默认 400 ms）、限位类型 NO/NC；按住上升/下降，500 ms 心跳续约，松开或断线 1.5 秒后由服务端强制释放。
- **天线**：可用波段（多选）、安装偏移与绑定摄像头；切换器端口 → 波段映射按“设备回读 > 拓扑派生 > 手工兜底”计算，冲突时明确指出天线与端口。
- **摄像头**：支持 `onvif`（发现与取流 Profile）、`snapshot`（HTTP JPEG 轮询）与 `rtsp`（通过系统 `ffmpeg` 转 MJPEG）。OP 视图的视频监看按天线绑定关系选源；RTSP 最多同时 2 路，超出或 ffmpeg 不可用时自动降级为快照。摄像头取流端点可选用 `DX_CAMERA_TOKEN` 保护（`Authorization: Bearer <token>` 或 `?t=<token>`）。
- **TX 上报入口**：`POST /api/devices/tx`，JSON `{ "source_id": "...", "tx_active": true|false, "ts": "可选 ISO 时间" }`。`source_id` 未登记时自动登记（`priority` 默认 0）；命中设备 id 时自动绑到该设备，互锁范围收窄到这台设备的 RF 路径。已配置 token 的源必须带 `X-DX-TX-Token`。默认 2 秒超时：超时记 `stale`，3 倍超时记 `offline`。
- **TX 源双轨**：外部上报之外，内部信号也自动作为 TX 源，仅在“确实正在发射且信号未过期（10 秒）”时出现：功放 `transmitting`、驻波表 `tx_active` / 正向功率、N1MM `is_transmitting`。选源按 **功放 > 驻波表 > 外部/其它 > 电台（N1MM）** 降级，同档再比 `priority` 与 `source_id`。
- **互锁与租约**：天线切换 `select` 在任一 TX 源报告 `tx_active: true` 时返回 `423 tx-active`；设备指令有 30 秒租约，并发指令返回 `409 device-locked`；没有 transport 时返回 `accepted + dispatched:false`，不假装已执行。`POST /api/devices/:id/command` 必须带 `X-DX-Seat`，可选 `X-DX-Operator`。

### Records 与黑匣子

- 右侧 Records 面板提供 **All Spots**、**Recorded**、**Black box** 三个页签。
- **All Spots / Recorded** 支持按呼号筛选，并用 **Export CSV** 按当前视图导出。
- **Black box** 可选择历史表、列与值查询最近记录；表名在服务端白名单内校验，最多返回 5000 行。
- 面板下方显示操作员历史，由 N1MM 上报自动累积，换人记录可用于赛后复盘。

## 只读大屏（Wall Display）

面向竞赛现场的第三块屏，与 5758 的监测界面并行运行：只订阅数据，不提供任何操作。

**启动**

`install.sh` 会把它部署成独立服务 **`dx-compass-wall.service`**（开机自启、跟随 `dx-compass` 启动），装好后直接访问 `http://<服务器IP>:5859/` 即可；手动运行或自定义端口时：

```bash
npm run wall                 # 默认监听 5859，上游 http://127.0.0.1:5758
# 自定义端口 / 上游（Node-RED 在别的机器或端口时）
BIGSCREEN_PORT=5860 BIGSCREEN_UPSTREAM=http://127.0.0.1:5758 node bigscreen/server.js
```

上游 Node-RED 需先在 5758 正常运行。云服务器除 `ufw` / `firewalld` 外，还需要在云厂商**安全组**放行 TCP 5859，否则外网访问会连接超时。程序不做暴露面判断，是否对外开放请自行决定。

**只读边界**

- 只接受 `GET` / `HEAD`，其它方法一律 405。
- 只代理 `/api/settings`、`/api/callsigns`、`/api/spots`、`/api/qsos`、`/api/station/state`、`/api/prop`、`/api/devices` 七个读接口，以及只读前缀 `/api/history/`；其它路径在大屏服务上直接 404，不会透传到 Node-RED。
- 静态文件按固定文件名提供（页面、样式、脚本、陆地轮廓），不做目录遍历。这张白名单（`bigscreen/server.js` 的 `STATIC`）是**进程启动时**加载的，且为**精确匹配 URL**：大屏脚本新增 `public/shared/**` 模块时，必须同时把它的 URL 加进 `STATIC`（`tests/wall-server.test.js` 会逐条断言），然后 `sudo systemctl restart dx-compass-wall` 才生效。漏加或只 `git pull` 不重启的表现是：**页面骨架正常、内容永远不出**。
- 不写数据库、不改流程、不动全局上下文；大屏侧的设备快照只读，不会下发旋转器或切换器指令。
- `/wall-build.json` 只暴露静态资源指纹，长时间打开的大屏页在部署后会自行刷新一次。

**版面**

- **定位**：给**不在打字的人**看的现场直播墙——辅助人员、志愿者、参观观众。不追求可交互，只追求一眼读懂六件事：谁在话筒前、设备怎么接的、传播怎么样、分数怎么走、刚刚通了谁、对手在忙什么。
- **页眉**：大屏名称、总分 / QSO 数 / 乘子 / 已通国家 / 时速率 KPI 条、倒计时（可选）、UTC / 本地时钟与日期（随时区设置切换）。
- **第一栏 · 人员**：席位铭牌（色点 + “席位 N” + 当前操作员呼号 + 频率 / 模式 / 波段 + 该席位战果）、各操作员战果表。同一个席位在铭牌、天线徽章、波段徽章、QSO 流水和地图连线上始终使用同一颜色。
- **第二栏 · 台站设备**：天线归属（一行一副天线，行尾列出此刻把天线切过去的席位徽章，发射中的徽章点亮）、天线指向罗盘（每台带旋转器的天线一格，实际方位指针）。
- **第三栏 · 覆盖与传播**：单张 Mercator 世界地图，只作覆盖证明——已通电台标记 + 本台到各台的大圆航线，按席位配色；叠加 MUF 色洗、晨昏线、我方 / 对手 SPOT 层；下方为空间天气 8 项指标轮播与波段预测条件矩阵。
- **第四栏 · 成绩与对手**：波段占用（已通条 + 占比 + 此刻在打的席位徽章）、对手监测（呼号大卡 + 频段小格，按 1080p 一屏最多 9 个来压缩，颜色 + 图形双重区分）。
- **第五栏 · 通联实况**：实时 QSO 流水表，一条通联一行，字段包含时间 / 席位 / 呼号 / 波段 / 频率 / 模式 / 报告 / 交换 / 网格 / 国家 / 分（★ = 新乘子）。
- **底部趋势带**：累计分数与 QSO 曲线、QSO 与 SPOT 每分钟趋势。
- **自适应**：设计基准为 1080p 及以上墙面。可用高度不足时先降趋势带高度、去掉次要说明，列表卡片按实测高度删除放不下的整行并在页脚标“+N”；宽度 ≤1200px 改为单栏纵向堆叠。地图以 cover 语义铺满面板，默认纬度窗口 **+85° / −85°**，完整保留各大洲，只裁掉南极洲南部极冠。

**设置（Settings → 大屏）**

- 大屏名称（默认 `DX-COMPASS`）
- 倒计时：开关 + 开始时间 + 结束时间，均按 **UTC** 解释；只填结束时间时直接从当前倒计时到结束
- 1 级图层：传播渲染图 / 极光 / 天气；2 级图层：QSO 地图 / 我方 SPOT / 对手 SPOT
- 叠加方式：全部叠加，或自动轮播（逐层轮换）；可调逐层停留时间、空间天气轮播停留时间、各卡片刷新间隔
- 地图纬度窗口：上 / 下纬度（默认 **+85° / −85°**）
- 对手窗口与紧凑阈值、对手频段上限、集中度阈值
- 时区：UTC 或浏览器本地时间，影响页眉时钟、日期与趋势横轴

大屏每 60 秒拉取一次共享设置，在主界面改完设置无需手动刷新大屏即可生效。

## 技术架构

```
dxwatch.com   (HTTPS/JSON, 30s 轮询, FT8/SSB/DIGI 等) ──┐
                                                       │
reversebeacon.net (HTTPS/JSON, 10s 轮询, CW 含 dB) ────┤
                                                       ├──► Node-RED 流程 ──► 按监测呼号过滤
PSKReporter     (MQTT v2 实时流, DIGI) ────────────────┘        ├──► 内置经纬度 + Haversine 距离计算
                                                                ├──► 模式 / 信号强度解析（跨源去重）
N1MM+           (UDP 12060-12062 / HTTP relay) ───────────────► ├──► SQLite 持久化（spot_id 去重）
                                                                ├──► 黑匣子历史留痕
设备 / 摄像头    (TCP / UDP / HTTP / RTSP) ────────────────────► ├──► 设备快照、指令与 TX 互锁
                                                                └──► WebSocket 实时推送 ──► 前端多视图
```

- **后端**：Node-RED 只保留流程与 HTTP / WS / SQLite 适配；业务统一由 `lib/index.js` 的 `dx` 入口导出，Spot/QSO、设备、摄像头、设置、存储、传播、告警、建议等分别位于 `lib/` 对应模块。
- **设置**：`public/shared/settings/schema.js` 是唯一 schema（7 域 134 键，schema 版本 5），浏览器与 Node 共用同一份校验 / 迁移逻辑；`lib/settings/service.js` 负责保存、合并、广播与分域重置。设置页以 schema 为字段来源，常用项保留手写控件并复用同一 schema 键，其余字段自动生成。
- **传播预测**：`lib/propagation/` 统一采集空间天气并计算 MUF 网格、频段条件、路径矩阵和读数；`/api/prop` 返回原始快照及同一 `forecast`，页面不再各自实现预测公式。
- **设备与摄像头**：`lib/devices/` 管理画布拓扑、RF 可达、设备指令、TX 源与互锁；`lib/cameras/` 管理 ONVIF 发现、快照轮询与 RTSP 转 MJPEG，`nodes/camera-hub.js` 注册 `/api/cameras/**` 端点。
- **只读大屏**：`bigscreen/server.js` 为独立 HTTP 服务（默认 5859），只代理 7 个 GET 接口、`/api/history/` 前缀和精确白名单中的前端模块，无写操作。
- **前端**：原生 HTML/CSS/ES Module + Leaflet（`public/vendor/leaflet/`，本地内置、不依赖 CDN）；`public/shared/` 统一数据访问、监控、地理、地图和传播能力，页面只负责交互与渲染。
- **弱网优化**：`settings.js` 对 GET 的 JSON 响应按需 gzip（1 KB–5 MB，仅单发响应），不碰摄像头 multipart 流。
- **数据库**：SQLite（`mode: RWC`，运行时自动创建），schema、索引、触发器与 SQL 统一由 `lib/storage/` 管理。

## 目录结构

```
dx-compass/
├── flow.json          # Node-RED 流程与薄适配器（不承载业务公式或 SQL）
├── settings.js        # 端口、静态目录、context 持久化、gzip 与统一 dx facade
├── package.json       # 运行依赖与 npm test
├── flow_cred.json     # 凭据文件（为空）
├── install.sh         # Ubuntu 一键安装脚本（依赖、ffmpeg、systemd 服务）
├── bootstrap.sh       # GitHub 一键引导脚本
├── bootstrap-gitee.sh # Gitee 镜像引导脚本
├── bigscreen/
│   └── server.js      # 5859 只读服务：精确静态白名单 + 只读代理接口
├── nodes/
│   └── camera-hub.js  # 摄像头 HTTP 端点（stream / frame / discover）
├── lib/
│   ├── index.js       # 后端统一 dx 入口
│   ├── radio/         # 频段、距离方位、Maidenhead
│   ├── spots/         # 三源 Spot 归一化、去重、订阅、回填
│   ├── qsos/          # N1MM、QSO 坐标、席位识别、频率认领、QRZ
│   ├── monitoring/    # 监控客户端与录制（一次性 / 每日 / 每周）
│   ├── settings/      # 设置、监测呼号、QRZ 配置与重置
│   ├── storage/       # 唯一 schema、SQL 与黑匣子历史
│   ├── devices/       # 画布拓扑、设备协议、TX 源、互锁、频段联动
│   ├── cameras/       # ONVIF、快照、RTSP 摄取与内存 fan-out
│   ├── propagation/   # 采集器、GAMBIT / IRTAM、统一预测模型
│   ├── analysis/      # 天线类型研判与 CW/SSB 可通性
│   ├── advice/        # 竞赛决策建议规则
│   ├── activity/      # 波段活跃度聚合
│   ├── alerts/        # 告警规则匹配与命中
│   ├── contest/       # 竞赛规则与约束
│   ├── multipliers/   # 乘数矩阵与呼号解析
│   ├── scp/           # Super Check Partial 缓存与候选
│   ├── wpx/           # WPX 前缀
│   ├── maintenance/   # 保留期清理与磁盘告警
│   └── ...
├── public/
│   ├── index.html
│   ├── js/
│   │   ├── main.mjs    # 主面板启动入口
│   │   ├── pages/      # Spot / QSO / Propagation / OP / Devices / Records / Settings
│   │   ├── i18n.js     # 11 种界面语言
│   │   └── i18n-gap.js # 语言补丁
│   ├── shared/
│   │   ├── core/       # 唯一 HTTP / WS / Beacon、事件、UTC、I18N 适配
│   │   ├── data/       # 设置、Spot、QSO、电台、设备、传播 repositories / stores
│   │   ├── monitoring/ # 监控心跳和统一轮询器
│   │   ├── geo/        # 地理、大圆、换日线、Maidenhead
│   │   ├── map/        # Leaflet、离线底图、投影、晨昏线、图层
│   │   ├── propagation/# 服务器 forecast 的插值与展示选择器
│   │   ├── opponents/  # 对手聚合与展示
│   │   ├── alerts/     # 告警展示
│   │   ├── contest/    # 竞赛规则与本地辅助
│   │   ├── dxcc/       # DXCC 实体表
│   │   ├── analysis/   # 分析展示
│   │   ├── wpx/        # WPX 前缀
│   │   └── settings/   # 唯一设置 schema（7 域、校验与迁移）
│   ├── bigscreen/      # 大屏 module 入口、地图、卡片、图表、对手模块
│   ├── css/            # 主界面、OP、Devices 样式
│   ├── vendor/         # 本地 Leaflet / leaflet-heat
│   └── ...
├── scripts/           # 地图数据、竞赛规则、WPX 前缀、N1MM relay
├── docs/              # 设备、设置、i18n、黑匣子等设计与审计文档
├── tests/             # node:test 单元、契约及架构约束测试
└── LICENSE
```

## 模块化边界与扩展规则

后续改进必须扩展对应模块，不得在页面中另建数据来源或计算公式：

- **新 Spot / QSO 数据源或字段**：在 `lib/spots` / `lib/qsos` 归一化；需要持久化时只修改 `lib/storage`。`flow.json` 仅做消息适配。
- **监控、录制、设置**：分别使用 `lib/monitoring`、`lib/settings`；浏览器侧只能调用 `public/shared/monitoring` 和 `public/shared/data`。
- **地图、大圆、网格、晨昏线**：使用 `public/shared/map` 与 `public/shared/geo`，这些模块不得访问网络。
- **短波预测**：只修改 `lib/propagation/model.js`；原始采集在 `collector.js`，DTO 与缓存在 `service.js`。页面只能读取 `/api/prop` 的 `forecast` 并渲染。
- **设备与摄像头**：协议、型号、指令与校验放在 `lib/devices` / `lib/cameras`；页面只通过 `public/shared/data/devices.mjs` 与设备 API 交互，不直接拼串口 / TCP 报文。
- **新页面**：从 `public/shared/data` 注入 repository，从共享 map/geo 获取绘制能力；禁止直接 `fetch`、`new WebSocket`、`sendBeacon`，禁止复制预测公式。
- **5859**：只读边界不变；新增前端模块必须逐个加入 `bigscreen/server.js` 白名单并补测试。

运行全部单元、契约和架构检查：

```bash
npm test
```

架构测试会拒绝页面直接传输、map 网络访问、data 操作 DOM、SQL 离开 `lib/storage`、预测公式离开 `lib/propagation/model.js`，以及 Node-RED function 节点重新包含业务公式。

## 设置体系

设置由 `public/shared/settings/schema.js` 单点定义：

- **schema 版本 5**，共 **134 项**，分 7 个域。
- 每项包含类型、范围、默认值、作用域、是否已接入运行时（`wired`）与迁移标记。
- 服务端逐键校验，非法值回退默认并返回 `warnings` / `rejected`；`POST /api/settings/patch` 只提交变更键，`POST /api/settings/reset` 按域恢复默认。
- 设置页有 8 个页签：**外观、地图、数据源、告警、比赛、大屏、传播、系统与备份**；页签按使用场景重组 schema 域，不是一一对应关系。
- 支持关键字搜索、导出 / 导入 JSON、按域重置与本机配置档；分屏布局（`layout`）、轮播间隔（`rotationSec`，独立存在 `dxcompass-rot-sec`）和配置档保存在当前浏览器，其余设置保存在服务器端并经 WebSocket 同步。

| 域 | 键数 | 主要内容 | 关键默认值 |
| --- | --- | --- | --- |
| `ui` | 11 | 语言、主题、底图、本台呼号与网格、布局、时区、时钟 | `lang=zh`、`theme=dark`、`tiles=amap`、`layout=1x1`、`timeZone=utc` |
| `map` | 18 | 标记存活时间、频段颜色、热力图、晨昏线、大圆、标记上限、淡出 | 三模式 TTL 各 30 分钟、`historyLimit=500`、`markerMax=500`、`fadeSec=10` |
| `qso` | 28 | QSO 上限与 TTL、N1MM token（API / 环境变量）、本台 Spot、告警阈值、语音、静音、OP 校验 | `qsoMax=1500`、`qsoTtl=0`（永久）、`mySpotTtl=30`、`alertPopupMs=8000` |
| `wall` | 17 | 大屏标题、图层、轮播、地图纬度窗口、对手窗口、时间同步 | `wallTitle=DX-COMPASS`、`wallMode=all`、`cycleSec=10`、`topLat=85`、`bottomLat=-85` |
| `contest` | 16 | UTC 窗口、竞赛类型、乘数规则、换波段规则、建议引擎 | `contestType=AUTO`、`multMode=dxcc-per-band`、`adviceEnabled=true` |
| `data` | 23 | 数据源开关、新鲜度、保留期、磁盘告警、日志、N1MM 端口（占位）、录制重复 | `freshSec=180`、`retentionHistoryDays=14`、`retentionRecordingMonths=2`、`recordingRepeat=once`、`maxCallsigns=9` |
| `prop` | 9 | 投影、默认图层、条件阈值、透明度 | `propProj=robinson`、`propLayer=muf`、`condGood=2` |

> `multPerBand` 在 schema 中归入 `contest` 域，语义上属于竞赛乘数设置。
>
> cfgV6 起以下项目不再是设置项，改由代码固定，误填不会再让系统跑偏：
> - **竞赛画像**（组别 / 功率组别 / 允许模式 / 允许波段 / 多人台角色）：由 `lib/qsos/derive.js`
>   依据 N1MM `<class>` 与 ContactInfo / RadioInfo 报文判定。其中功率组别 HP / LP / QRP 是一项**独立的报名类别**，
>   只取 `<class power>`（未声明即 UNKNOWN），既不由瓦特数反推，也不参与可通研判；可通研判用的 50 W 是
>   `lib/analysis/paths.js` 对**邻台与远方台**的默认发射功率标称。设置页只读展示结论。
> - **抓取节奏**：dxwatch 30 秒、RBN 10 秒、PSKR 订阅重同步 120 秒（`lib/spots/service.js`），
>   空间天气采集 300 秒、单次抓取超时 25 秒（`lib/propagation/collector.js`），均取上游官方产品节奏。
> - **网络与上行**：HTTP 代理、抓取超时与 NOAA 基址覆盖整节删除，采集固定走 `services.swpc.noaa.gov`。
> - **显示**：地图自动适配内边距固定 8%。**建议阈值**：统一使用 `lib/advice/config.js` 的内置默认值。

## 多语言

界面文案集中在 `public/js/i18n.js`（由 `index.html` 先于 `main.mjs` 加载），当前支持：

`zh` / `en` / `de` / `fr` / `es` / `pt` / `ru` / `it` / `ar` / `ko` / `ja`，共 11 种。

- 基础词典每种 1486 键，另有 `I18N_EXTRA` 补充词条、`PROP_I18N` 与 `PROP_CARD_I18N` 传播页专用词条；合并后约 2000+ 条。
- `tests/i18n-dictionary.test.mjs` 会校验键集合对齐、空值、占位符、重复键、禁用错误译法与未翻译条目。
- 新增语言时：在 `LANGS` 追加语言代码，在 `LANG_NAMES` 补母语名称，复制英文块并补齐 `I18N`、`I18N_EXTRA`、`PROP_I18N`、`PROP_CARD_I18N`；如需覆盖历史缺口，再补 `public/js/i18n-gap.js`。同时把 `tests/i18n-dictionary.test.mjs` 的语言清单从 11 种改为对应数量。
- 术语以 `docs/i18n-glossary-and-gap-audit.md` 的业余无线电术语表为准（spot → SPOT、band → 频段、RIG → 电台、ANT → 天线等）。

## N1MM+ 与席位

在 N1MM+ 竞赛日志软件中开启 UDP 广播后，可切换到 QSO 地图或 OP View：

- **UDP 端口**：RadioInfo `12060`、Contacts `12061`、Score `12062`。
- **状态栏**：按已上报电台动态生成频率 / 模式 / TX 卡片（SO2R / MS / MM 下多台并列）、当前总分（QSO 数 / 乘数 / 点数 / Score）、上一个 QSO。
- **QSO 地图**：每个 QSO 一个按频段着色的标记（默认永久，`qsoTtl>0` 时淡出），从本台位置画大圆线；新乘数带 `M` 徽章；QSO 持久化在 `qsos` 表，刷新与服务重启后自动恢复。
- **竞赛名称**：由 N1MM Score 报文写入，不单独提供 `contestName` 设置项。
- **竞赛组别**：不再手工选择，由 N1MM 报文（电台数、操作员数、计算机数、RUN/S&P 计数）自动判定 SO1R / SO2R / MS / M2 / MM，Settings → 比赛 只读展示结论；QSO 面板按已上报电台动态生成频率卡片。
- **采集常开**：Spot 采集与 PSKR 订阅不依赖“开始监控”开关（数据源开关默认开启），服务启动后即持续运行；监听呼号新增后无需任何按钮即可生效。

### 远程 relay（N1MM 与服务器不在同一网段）

N1MM 的 UDP 广播不出公网时，在本机运行 relay：它监听本机 UDP，把原始 XML 包转发到服务器的 HTTP 接入端点。

1. 服务器设置一个随机令牌：推荐给 `dx-compass` 服务设置环境变量 `DX_N1MM_TOKEN`（systemd 单元的 `Environment=`）；也可以通过 `POST /api/settings/patch` 写入共享设置 `n1mmToken`。当前设置页没有该字段的独立输入框。留空则 HTTP 接入关闭，UDP 直连不受影响。
2. 本机安装 Node.js 18+，在仓库目录运行：

```bash
node scripts/n1mm-relay.mjs --host <服务器IP> --token <同一个令牌>
# 或使用环境变量
#   DX_N1MM_HOST / DX_N1MM_PORT / DX_N1MM_TOKEN
```

3. relay 默认监听 UDP `12060`（`--udp-port` 可改），把收到的报文转发到 `http://<服务器IP>:5758/api/n1mm/ingest`。如果 N1MM 仍按 `12060` / `12061` / `12062` 三类端口分别广播，需要：
   - 为每个端口各启动一个 relay 实例，分别指定 `--udp-port 12060`、`--udp-port 12061`、`--udp-port 12062`；或
   - 把 N1MM 的 Contacts / Radio / Score 广播目标都指向 relay 实际监听的同一个端口。
4. Windows 防火墙需允许 `node.exe` 监听对应 UDP 端口（首次运行会弹窗）。
5. relay 自带断线缓存与指数退避；`--help` 可查看全部参数。服务器返回 401 表示令牌不一致，503 表示服务器尚未配置令牌。

### 席位识别

服务按 UDP 源（IP + 端口）关联 N1MM 的 ContactInfo 与 RadioInfo，再按以下顺序判定席位：

1. **显式配置**：relay 的 `--station` 或 API `override`（最高优先级）。
2. **ComputerName + RadioName + RadioNr**：同一台机器跑两个实例时 `ComputerName` 相同，必须用 `RadioNr` 区分；`RadioName` 是自由文本，只作识别键，不当作型号或能力推断。
3. **源 IP + RadioNr**：没有 `ComputerName` 时按 UDP 源地址与电台序号识别。
4. **单实例默认**：注册表里只剩一个席位且报文没有可用身份时，沿用该席位。

兼容旧接入的 `StationName` 位于第 3 与第 4 级之间：既无 `ComputerName` 也无可用源地址时才使用。识别不到的报文进入**未识别席位桶**（计数、来源、最近样本），不会硬塞给现成席位。

席位计划由 Devices 页的电台设备派生：电台属性里可直接绑定席位号，留空则自动新建。服务端 `GET /api/seats` 返回识别证据与历史，`POST /api/seats` 支持 `rename` / `override` / `unbind` / `bind`。绑定持久化在服务端，重连或重启沿用既有绑定，不会重新分配导致席位跳变。

## 决策辅助与研判

### 告警

内置提醒覆盖两类场景：**本台呼号被 spot**（`mySpot*` 设置）与**对手 / 指定条件被 spot**（告警规则）。本台提醒在任意视图都会出现，30 秒窗口内合并为一次；对手提醒受全局 `alertsEnabled`（默认关闭）、最小间隔、去重与静音时段约束。

告警规则由 `GET/POST /api/alert-rules` 与 `PUT/DELETE /api/alert-rules/:id` 管理：

- **正向条件**：`call`、`prefix`、`dxcc`、`cqZone`、`ituZone`、`band`、`mode`、`source`、`seat`、`from` / `to`、`snrMin` / `snrMax`、`wpmMin` / `wpmMax`；同字段逗号列表内部为 OR，规则内所有正向条件为 AND。
- **负向条件**：`notCall`、`notDxcc`、`notBand`、`notMode`、`notSource`，命中任意一条即排除。
- **动作**：`popup`（默认开）、`voice`（默认关）、`sound`（默认开）。
- 规则至少要有一个正向条件，空规则不会匹配所有 SPOT；命中记录写入黑匣子 `alert_hits`，可在 `/api/alert-rules/hits` 查询。

### 建议引擎

`GET /api/advice` 返回当前席位/波段的建议，OP 视图右侧卡片消费同一份数据。

- **规则组**
  - **G**：换波段闸门（CQ 160 单波段、MM 不限、M/S 与 M/2 的每小时配额与 10 分钟锁）。
  - **R**：RUN 速率与“速率下降但 eQSO 仍高，继续主叫”。
  - **S**：S&P 切换、波段刚打开先扫乘数、乘数接近饱和、S&P 速率过低回主叫。
  - **B**：波段与传播（BPI、切换成本、Kp/极区吸收/太阳耀斑、极昼极夜、末段冻结换波段）。
  - 没有独立的 **P** 组：传播与空间天气规则都在 **B** 组；`ENGINE` 只表示规则计算异常。
- **依赖输入**：QSO 行、RadioInfo、传播环境（Kp、CGM 纬度、MUF）、spot 流、乘数矩阵、`rules.json` 与设置页竞赛字段。
- **缺数据时的降级**：没有 MUF 时 BPI 用经验提前量；路径样本不足时判定为 `unknown` 并在卡片标注样本数；`OTHER` / `AUTO` 没有结构化规则，`describe()` 明确返回 `fallback: settings-config`。
- **乘数联动提醒**：在 OP 前端 `multiplierAdvice()`，只提示不自动调机。

### CW / SSB 可通性

`GET /api/analysis/paths` 基于 PSKReporter FT8 报告估算 CW/SSB 可通性：按“接收站 × 窗口 × 频段”取中位数后再跨站取中位数，双向分别计算，不一致时以较差方向建议；邻台与远方台没有发射功率数据来源，统一按 50 W 默认标称归一并限制置信度。样本不足时返回 `unknown`，不强行给结论。

### 天线研判

`GET /api/analysis/estimate` 根据目标呼号的历史 spot 方位分布与相对电平，判断目标更接近定向 / 偶极 / 全向天线，并给出主朝向与置信度；样本不足时输出 `unknown`。该接口不推断功率、EIRP 或绝对场强。

### 呼号校验

`GET /api/callsign/check` 综合 SCP 候选、QRZ 查询与本地确认名单，供 OP 视图的“可疑呼号检查”使用；操作员确认无误的呼号写入共享设置 `opConfirmedCalls`，后续不再重复提示。

## 竞赛设置

设置页 **比赛** 共 18 个字段：

| 字段 | 用途 |
| --- | --- |
| `contestType` | 规则家族（AUTO/CQWW/CQWPX/CQWW_RTTY/ARRL_DX/CQ160/WAE/IARU/OTHER） |
| `contestStart` / `contestEnd` | UTC 窗口，驱动倒计时与末段规则 |
| `contestModes` / `contestBands` | **派生值**：本次已上报的模式与波段（逗号分隔字符串） |
| `contestRulesUrl` | 官方规则链接 |
| `category` | **派生值**：SO1R / SO2R / MS / M2 / MM，决定信号数与功率约束 |
| `powerClass` | **派生值**：UNKNOWN / HP / LP / QRP，只取报文 `<class power>` 声明；独立报名类别，不参与可通研判 |
| `contestSingleBand` | 单波段参赛时的波段 |
| `multPerBand` / `multMode` | 乘数按波段计数或总计（DXCC per band / DXCC total / WPX） |
| `bandChangeRule` / `bandChangeLimit` | 换波段规则（none / time-lock / hourly-quota）与每小时配额 |
| `msRole` | **派生值**：多机角色（none / run / mult），按各席位 RUN/S&P 计数判定 |
| `adviceEnabled` / `adviceRefreshSec` / `adviceMinConfidence` | 决策辅助开关、刷新间隔与最低置信度 |

**标为「派生值」的项目在 cfgV6 起已从设置中删除**，由 `lib/qsos/derive.js` 依据 N1MM ContactInfo / RadioInfo
报文判定后随设置一起下发，设置页只读展示结论。建议阈值同样取消配置（`adviceConfig` 已删除），
统一取 `lib/advice/config.js` 的 `DEFAULTS`。

**比赛名称由 N1MM Score 报文写入**，不在设置项中。**席位与操作员**由 Devices 页的电台绑定和 N1MM 上报派生，不再使用 `operators` / `seatCount` / `seatRadios` 设置。

**优先级：设置页显式值 > `public/shared/contest/rules.json` > `config.js` 兜底。** 例如未填 `multMode` 时先采用规则文件的 `multiplierCounting`，仍为空才用内置默认；`bandChangeRule` 同理。`OTHER` 与 `AUTO` 没有结构化规则，`lib/contest/rules.js` 的 `describe()` / `constraintsFor()` 会显式返回 `structured:false` 与 `fallback:'settings-config'`，不会静默套用某个赛事。

## 传播数据来源

| 数据 | 来源 |
| --- | --- |
| Kp、Dst、10.7cm 通量、黑子数、X 射线、太阳风/IMF、OVATION 极光、DRAP、R/S/G | NOAA SWPC 公开 JSON / 文本接口 |
| 当前 SFI/SSN/Kp/X 射线/极光与 HF 频段条件 | HamQSL `solarxml.php` |
| 全球 MUF / foF2（电离层台站实测） | prop.kc2g.com `stations.json` |
| IRTAM 同化 foF2 场 | LGDC / GAMBIT |
| 全球天气网格 | Open-Meteo `forecast` |
| 太阳图像 | NASA SDO AIA 193 |

- `lib/propagation/collector.js` 通过 `dx` facade 接入 Node-RED；Propagation 流程按内置的 300 秒节奏采集一次（`COLLECT_SEC`，对齐 NOAA SWPC 产品发布节奏，不再是设置项），原始结果缓存在 global 上下文。
- 前端按 `propPollSec`（默认 60 秒）请求 `GET /api/prop`（`Cache-Control: no-store`）；失败源保留上一次的值并在面板标注。
- 各级缓存：太阳风 / 极光 / X 射线等大文件 20 分钟，小数据集 4 分钟，天气 10 分钟，GAMBIT 30 分钟。
- **点对点矩阵与可用性为近似模型**（依据 MUF、DRAP 吸收、路径昼夜太阳高度角与距离的启发式计算，面板标注 “approximate forecast”），不是 VOACAP 的输出。
- 无台站覆盖的路径使用“SFI 基准 × 该纬度正午太阳高度”的气候学估算，再按太阳天顶角恢复昼夜变化；有实测台站时按距离加权混合。

## 数据与 API

### 数据库

- 所有匹配的 spot 写入 SQLite `spots` 表，字段含：`spot_id`（数据源唯一 ID，RBN 为负数）、`timestamp`、`monitored_call`、`de`、`freq`、`spot_call`、`mode`、`signal`、`snr`、`lat`/`lon`、`dx_lat`/`dx_lon`、`band`、`source`、`sender_grid`/`receiver_grid`、`dxcc_sender`/`dxcc_receiver`、`distance_km`/`distance_miles`、`comment`。
- QSO 写入 `qsos` 表；录制数据写入 `recording_spots`；设备、链路、告警规则、SCP、历史留痕等各有独立表。
- 黑匣子历史共 14 张滚动表（`n1mm_packets`、`radio_state_history`、`operator_events`、`score_history`、`prop_metric_history`、`raw_payloads`、`region_corrections`、`scp_batches`、`scp_entries`、`callsign_positions`、`device_telemetry`、`alert_hits`、`advice_events`、`system_events`）+ `contest_rules` 规则表；除 `contest_rules` 外按 `retentionHistoryDays`（默认 14 天）清理，0 表示永久保留。
- 自动清理由 `lib/maintenance` 每小时执行，覆盖 spots / qsos / recording_spots / 邻台 / 波段活跃度 / 黑匣子；磁盘占用告警默认阈值 90%。

### 关键 REST 接口

| 接口 | 用途 |
| --- | --- |
| `GET /api/callsigns` / `POST /api/callsigns` | 读取 / 保存监测呼号；新呼号触发历史回填 |
| `GET /api/spots?call=&limit=` | 查询 Spot |
| `POST /api/spots/clear` | 仅清空 spots 表 |
| `GET /api/recording` / `POST /api/recording` | 录制状态 / 开始、停止、排程 |
| `GET /api/recording/spots?call=&limit=` | 查询录制数据 |
| `POST /api/monitoring` | 兼容接口；采集已常开 |
| `GET /api/qsos?limit=` | 查询 QSO |
| `GET /api/station/state` | 电台状态映射与最近记分 |
| `POST /api/frequency-claims/claim` / `release` | 席位频率认领 / 释放 |
| `GET` / `POST /api/qrz/config` | 读取 / 保存 QRZ 凭据（密码不回显） |
| `GET /api/settings` | 读取共享设置（补默认值、剔除本机项） |
| `POST /api/settings` | 整包保存（兼容旧客户端） |
| `POST /api/settings/patch` | 部分更新，body 为 `{"__patch": {...}}`，返回 `settings`（含 `_rev`）/ `rev` / `warnings` / `rejected` |
| `POST /api/settings/reset` | 按域重置，body 为 `{"domain": "ui|map|qso|wall|data|contest|prop|all"}` |
| `GET /api/prop` | 传播原始快照 + 服务器统一 `forecast` |
| `GET /api/analysis/estimate?call=&from=&to=&limit=` | 天线类型与主朝向研判 |
| `GET /api/analysis/paths` | CW/SSB 可通性研判 |
| `GET /api/multipliers` | 乘数矩阵 |
| `GET /api/activity?window=` | 波段活跃度（5 分钟桶） |
| `GET /api/advice` | 决策建议 |
| `GET /api/callsign/check?call=` | SCP / QRZ 呼号校验 |
| `GET /api/alert-rules` / `POST /api/alert-rules` / `PUT` / `DELETE /api/alert-rules/:id` | 告警规则增删改查 |
| `GET /api/alert-rules/hits` | 最近告警命中 |
| `POST /api/n1mm/ingest` | N1MM HTTP relay 入口（需 `X-DX-Token` 或 `?token=`） |
| `GET /api/n1mm/packets` | 最近 N1MM 原始报文 |
| `GET` / `POST /api/seats` | 席位识别证据 / 改名、覆盖、解绑、重绑 |
| `GET` / `POST /api/devices` | 设备快照 / 配置、链路、TX 源等写操作 |
| `POST /api/devices/report` | 设备遥测上报（`seq` 防重） |
| `POST /api/devices/tx` | 外部 TX 状态上报（可选 `X-DX-TX-Token`） |
| `POST /api/devices/:id/command` | 设备指令（需 `X-DX-Seat`，可选 `X-DX-Operator`） |
| `GET /api/history/:table?limit=&col=&val=` | 黑匣子历史查询（表名白名单） |
| `POST /api/reset` | 恢复出厂：清 spots / qsos / recording / devices / 历史 / QRZ / 告警规则，保留 `contest_rules` |
| `POST /api/cameras/discover` | ONVIF 发现或指定主机探测 |
| `GET /api/cameras/:id/stream` / `frame` | MJPEG 流 / 单帧 JPEG（可选 `DX_CAMERA_TOKEN`） |

> `GET/POST /api/config` 仍保留为兼容占位：GET 返回空对象、POST 直接返回成功，不读写任何配置；实际配置请使用 `/api/settings`。
> 设备配置写操作还可以通过 `POST /api/devices` 的 `action` 字段完成；具体动作与字段以 `lib/devices/service.js` 和 `docs/dx-compass-official-device-json-protocol.md` 为准。

## 环境要求

- **操作系统**：Ubuntu 22.04 / 24.04（Debian 系）
- **Node.js**：>= 18（系统级安装会自动检测并安装 Node.js 20 LTS；免 root 用户安装需提前自备）
- **内存**：建议 512MB 以上
- **网络**：服务器需能访问 `https://dxwatch.com`、`https://www.reversebeacon.net`、PSKReporter MQTT、NOAA SWPC、HamQSL、prop.kc2g.com、LGDC/GAMBIT 与 Open-Meteo（出站 HTTPS / MQTT）；无需 telnet、无需集群账号
- **端口**：对外放行 **5758**（TCP）与 **5859**（TCP）；N1MM 可选放行 **12060-12062**（UDP）
- **ffmpeg**：可选。安装 RTSP 摄像头时需要；缺失时 RTSP 自动降级为 HTTP JPEG 快照

## 硬件要求

以下为实测口径，按“服务端”和“浏览器 / 大屏端”分别给出。低于最低档不保证流畅可用；网络只要求内网 / 本地有线连通。

### 服务端

| 档位 | 配置 | 适用规模 |
| --- | --- | --- |
| 最低可用 | N100 / J4125 级 4 核、2GB 内存、32GB SSD | 1–2 席位 + 1 块 1080p 大屏 |
| 推荐 | i3-N305 / i5-8500T / R5 5600U 级 4 核 8 线程、4GB 内存（同机开浏览器 8GB）、128GB SSD | 3–6 席位 + 1–2 块大屏，2×2 地图 |
| 宽裕 | i5-12400 级 6–8 核、8–16GB 内存、256–512GB NVMe | 9–12 席位、3×3 地图、2 路 RTSP |

### 浏览器 / 大屏端

- `1×1`、`2×2`：4 核 8GB，核显即可。
- `3×3`：最多 9 张 Leaflet 地图、约 4500 个 DOM 标记，建议 6 核 16GB，配独显或较新的核显。
- 4K 输出：必须开启硬件加速，并走有线连接。

### 估算依据

- Node-RED 常驻约 **205MB**，约占 **4.8% 单核**；只读大屏服务约 **52MB**，约占 **0.25% 单核**。
- 实测数据库文件约 **111MB**；`raw_payloads` 约 **84MB/天**，默认保留 14 天约 **1.2GB**。
- `spots` 约 **2.7 万行/天**；默认永久保留时，每年约增长 **2.2GB**。
- Node-RED 上下文文件约 **562KB**，每 30 秒重写一次，写放大明显，不适合 SD 卡。
- SQLite 使用单连接、写入串行；`band_activity` 触发器每插入一条 Spot 都要对当前 5 分钟桶计数。
- `/api/analysis/paths` 回看 6 小时上限 5 万行，多席位同时请求会占住 Node-RED 单线程事件循环，因此内存推荐 4GB 起步。

### 省资源要点

- Spot 保留期改为 **60–90 天**。
- 黑匣子原始数据保留期降到 **7 天**。
- 保持 `autoPurge` 开启。
- 低配机把数据源轮询间隔放大。
- 使用 `3×3` 时，把每格标记上限降到 **200–300**。
- 摄像头优先用快照；必须用 RTSP 时选子码流、**3–5fps**。

### 必须满足

- 硬盘使用 **SSD**。
- 大屏与 N1MM 走**有线**。
- 系统时间保持 **NTP 同步**。
- 使用 RTSP 摄像头必须安装 **ffmpeg**。
- 建议配 **UPS**。
- 席位超过 **15–20 个**，或长期 `3×3` 多屏时，把大屏服务拆到另一台机器。

## 部署方式

### 方式一：一行命令（自动下载 + 安装）

在服务器终端直接执行（详见顶部[一键安装](#一键安装复制即用)）：

```bash
curl -fsSL https://raw.githubusercontent.com/BG7TVF/dx-compass/main/bootstrap.sh | sudo bash
```

引导脚本会自动安装 git/curl、克隆代码到 `/opt/dx-compass`（已安装则更新到最新版），随后调用 `install.sh` 完成全部部署。

访问 GitHub 受限时，把上面的 `bootstrap.sh` 换成 Gitee 镜像脚本即可（参数、目录与服务完全相同）：

```bash
curl -fsSL https://gitee.com/fatman985KG/dx-compass/raw/main/bootstrap-gitee.sh | sudo bash
```

> Gitee 是 GitHub 的自动镜像，更新只需推送到 GitHub，Gitee 会自动同步。

### 方式二：手动下载代码后安装

```bash
# 直接在服务器上克隆
cd /opt
sudo git clone https://github.com/BG7TVF/dx-compass.git
# 或使用 Gitee 镜像：sudo git clone https://gitee.com/fatman985KG/dx-compass.git
cd dx-compass

# 或用 scp 上传本项目后进入目录，然后执行：
sudo bash install.sh
```

安装脚本会自动完成：

1. 校验系统与必要文件，检查 **5758** 端口是否被占用
2. 安装系统编译工具与 **ffmpeg**（SQLite 原生模块需要 `build-essential`；ffmpeg 用于 RTSP 摄像头）
3. 检测 / 安装 Node.js（已有 ≥18 直接使用，否则通过 NodeSource 安装 20 LTS）
4. 在项目目录内本地安装 npm 依赖（默认源失败自动切换国内 npmmirror 镜像，含 node-gyp 头文件与 sqlite3 预编译二进制镜像，并校验原生模块可加载）
5. 预初始化 SQLite 数据库结构（`lib/storage/` 的全部表、索引与触发器，含 `devices`、`rf_links`、`control_links`、历史表）
6. 注册并启动 systemd 服务 `dx-compass`（5758）与 `dx-compass-wall`（5859，开机自启）
7. 等待端口就绪、校验数据库 API 可用，并输出访问地址

脚本可重复执行（幂等）。

> **SQLite 配置要求**：`flow.json` 里的 `sqlitedb` 节点必须使用 `RWC` 模式（读/写/创建）。如果被改成只读或缺少 `CREATE`，数据库文件丢失后服务会永久报 `failed to open`，重启也不会自愈；`install.sh` 会预检这一项。

### 方式三：普通用户免 root 安装

任何登录用户都可以在自己的家目录部署一份，**完全不需要 sudo**：安装到 `~/dx-compass`，并注册为 `systemctl --user` 服务。

```bash
# 一行安装（不带 sudo）
curl -fsSL https://raw.githubusercontent.com/BG7TVF/dx-compass/main/bootstrap.sh | bash

# 或使用 Gitee 镜像源（不带 sudo）
curl -fsSL https://gitee.com/fatman985KG/dx-compass/raw/main/bootstrap-gitee.sh | bash

# 或指定目录 / 分支
DX_COMPASS_DIR=$HOME/dx-compass DX_COMPASS_BRANCH=main bash bootstrap.sh
```

前置条件（因无 root 权限安装这些组件）：

- 已安装 **Node.js >= 18**（可用 nvm / fnm 装到家目录）
- 已安装 **git**、**curl**
- 建议已安装编译工具（`build-essential python3 make g++`），否则 sqlite3 原生模块可能无法编译
- 需要 RTSP 摄像头时，另行安装 **ffmpeg**

安装完成后服务由当前用户管理：

```bash
systemctl --user status dx-compass     # 查看状态
systemctl --user restart dx-compass    # 重启
systemctl --user stop dx-compass       # 停止
journalctl --user -u dx-compass -f     # 日志

systemctl --user status dx-compass-wall
systemctl --user restart dx-compass-wall
```

> 脚本会尝试 `loginctl enable-linger <用户>` 让服务在退出登录后继续运行；若失败会提示管理员执行 `sudo loginctl enable-linger <用户>`。
> 同一台机器上多人使用时，5758 端口只能被一套实例占用；如已被占用，需调整 `settings.js` 的 `uiPort`（见文末常见问题）。

### 关于 git 目录属主（dubious ownership）

安装目录归属于**执行安装脚本的账号**（`sudo` 安装即 root），服务也以同一账号运行，因此安装、更新、手动 `git pull` 都是同一个属主，不会触发 git 的属主检查。

旧实例曾把目录 chown 给专用用户 `dxcompass`，导致 root 手动拉取时报：

```
fatal: detected dubious ownership in repository at '/opt/dx-compass'
```

重跑一次一键安装即可自动把属主改回 root；或只改属主、不重装：

```bash
sudo chown -R root:root /opt/dx-compass
```

### 访问

- **监测界面**：`http://<服务器IP>:5758/`
- **只读竞赛大屏**：`http://<服务器IP>:5859/`
- **Node-RED 编辑器**：默认关闭（`httpAdminRoot: false`），需在本地 `settings.js` 临时开启并重启

> 云服务器请在安全组 / 防火墙放行 TCP 5758 与 5859：
> `sudo ufw allow 5758/tcp`、`sudo ufw allow 5859/tcp`
> 使用 N1MM 直连时放行 UDP：`sudo ufw allow 12060:12062/udp`（建议只对自有内网网段放行）
> 提醒：放行是为了正常访问；程序本身不判断也不拦截公网部署，请自行控制暴露范围。

## 首次使用配置

1. 浏览器打开监测界面 `http://<服务器IP>:5758/`
2. 点击左上角 **☰ 菜单 → Settings**，在 **地图** 页的呼号槽位中填入要监测的呼号，点 **Save**
3. 无需“开始监控”按钮：Spot 采集与 PSKReporter 订阅在服务启动后即持续运行；保存呼号后立即开始过滤，新呼号还会自动回填最多 200 条历史 spot
4. 需要 N1MM 集成时，按[N1MM+ 与席位](#n1mm-与席位)开启 UDP 广播或运行 relay
5. 需要设备控制或视频监看时，在 **Devices** 页拖出设备并配置；摄像头绑定到天线后，OP View 会自动显示对应画面

> 数据来自 dxwatch.com 与 reversebeacon.net 的公开接口。CW spot 由 RBN skimmer 网络提供，带真实 SNR（dB）与发报速度（WPM）；FT8/FT4 的 SNR 来自 dxwatch；普通 SSB spot 本身不携带信号强度，对应列为空属正常。

## 服务管理

系统级安装（`sudo`）：

```bash
sudo systemctl status dx-compass       # 查看状态
sudo systemctl restart dx-compass      # 重启
sudo systemctl stop dx-compass         # 停止
sudo systemctl disable dx-compass      # 取消开机自启
journalctl -u dx-compass -f            # 实时查看日志

sudo systemctl status dx-compass-wall
sudo systemctl restart dx-compass-wall
journalctl -u dx-compass-wall -f
```

按用户安装（方式三，无需 sudo）：

```bash
systemctl --user status dx-compass     # 查看状态
systemctl --user restart dx-compass    # 重启
systemctl --user stop dx-compass       # 停止
systemctl --user disable dx-compass    # 取消开机自启
journalctl --user -u dx-compass -f     # 实时查看日志
```

两种模式均**不会**修改系统已有的 Node-RED（如 1880 端口 / `nodered` 服务）或 `~/.node-red`。

SQLite 数据库文件与 `context/` 上下文目录在首次运行后生成于项目目录，均已在 `.gitignore` 中忽略。

## 常见问题

**0. 一键命令下载失败（服务器需代理访问 GitHub）？**

先下载引导脚本，再带代理变量执行（按实际代理端口修改）：

```bash
curl -fsSL https://raw.githubusercontent.com/BG7TVF/dx-compass/main/bootstrap.sh -o /tmp/dxc-bootstrap.sh
sudo https_proxy=http://127.0.0.1:7890 http_proxy=http://127.0.0.1:7890 bash /tmp/dxc-bootstrap.sh
```

代理变量会被后续的 git / npm 步骤继承；npm 部分还会自动切换国内镜像重试。

如果服务器完全无法访问 GitHub，可直接使用 Gitee 镜像脚本（无需代理）：

```bash
curl -fsSL https://gitee.com/fatman985KG/dx-compass/raw/main/bootstrap-gitee.sh | sudo bash
```

**0b. 更新时报 `detected dubious ownership in repository`？**

旧版安装把目录属主设成了专用用户 `dxcompass`。见[关于 git 目录属主](#关于-git-目录属主dubious-ownership)：重跑一次一键安装即可自动把属主改回 root，或手动 `sudo chown -R root:root /opt/dx-compass`。

**1. 页面打开正常但收不到 spot？**

- 数据源是服务器端轮询，先确认服务器能访问数据源：`curl -I https://dxwatch.com/dxsd1/s.php?s=0&r=1` 与 `curl -I https://www.reversebeacon.net/main.php`
- 等待最多 30 秒（dxwatch 轮询周期）；可在服务日志中查看抓取情况：`journalctl -u dx-compass -n 100`
- 被监测呼号必须近期有真实 spot 上报才会打点；新呼号会自动回填最多 200 条历史记录，可先打开 **Records** 面板确认
- 极少数冷门呼号可能长时间无人点到，属正常现象

**2. 5758 端口无法访问？**

- 检查服务状态：`sudo systemctl status dx-compass`
- 云服务器检查安全组是否放行 5758；本机防火墙：`sudo ufw allow 5758/tcp`
- 若端口被其他程序占用，修改 `settings.js` 中的 `uiPort` 后重启服务

**3. npm 安装慢或失败？**

安装脚本已内置国内镜像自动重试。手动安装可执行：

```bash
cd /opt/dx-compass
npm install --omit=dev --registry=https://registry.npmmirror.com
```

**4. 地图底图加载慢或无法加载？**

默认底图为高德（`amap`），国内网络环境可直接使用；也可在 **Settings → 外观 → Base map** 切换为 OpenStreetMap。切换即时生效，所有标记、连线、热力图与晨昏线保持不变。地图打点和记录功能本身不依赖底图加载。

页面所用的 Leaflet 已内置在 `public/vendor/leaflet/`，不依赖 unpkg 等外部 CDN；若底图整块空白（连缩放按钮都没有），说明静态文件没更新，重新 `git pull` 后重启服务即可。

**5. 如何修改端口？**

编辑 `settings.js` 的 `uiPort`，同时更新 systemd 单元中引用（重新运行 `sudo bash install.sh` 即可），再放行对应防火墙端口。只读大屏端口用 `BIGSCREEN_PORT` 环境变量调整。

**6. 只读大屏 5859 打不开或一直空白？**

- 5859 是**独立服务**（`dx-compass-wall.service`），与 5758 的 `dx-compass` 分开管理：
  `sudo systemctl status dx-compass-wall` / `sudo systemctl restart dx-compass-wall` / `sudo journalctl -u dx-compass-wall -f`
- 云服务器外网访问超时，多半是**安全组未放行 TCP 5859**：`sudo ufw allow 5859/tcp` 之后仍需在云控制台放行入方向 5859
- 页面能打开但没有数据：先在 5758 确认 spot / QSO 正常；大屏只代理 7 个只读接口与 `/api/history/`，上游 Node-RED 未运行时数据请求会返回 502
- **骨架出来了、内容一直是空**：打开浏览器控制台看有没有 `/shared/....mjs` 报 404。这条多半是刚 `git pull` 过、大屏新增了一个共享模块，但 `dx-compass-wall` 进程还在跑旧的静态白名单（详见[只读大屏](#只读大屏wall-display)的只读边界）。服务器上一行确认：`curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:5859/shared/map/marker-life.mjs`，返回 404 就 `sudo systemctl restart dx-compass-wall`
- 端口 / 上游可用环境变量调整：`BIGSCREEN_PORT=5860 BIGSCREEN_UPSTREAM=http://127.0.0.1:5758 node bigscreen/server.js`（systemd 部署时改单元的 `Environment=`）

**7. 更新后保存设置报 404，或设置页缺少页签？**

- 设置接口与流程定义在 `flow.json` 中，**浏览器刷新不会重新加载流程**。拉取代码后必须重启：`sudo systemctl restart dx-compass`；只读大屏引用了新增静态模块，还需 `sudo systemctl restart dx-compass-wall`
- 静态文件已更新但流程未重启时，前端会自动回退到旧的 `POST /api/settings` 整包保存，功能不中断，但拿不到逐键校验与分域重置

**8. RTSP 摄像头没有画面？**

- 确认服务器已安装 `ffmpeg`：`ffmpeg -version`；缺失时系统会自动降级为 HTTP JPEG 快照，此时需要在摄像头设备里填写可用的 `snapshot_url`
- RTSP 同时最多 2 路，超出后自动降级为快照；如需更多路，请减少同时监看的摄像头或提高服务器资源
- 若设置了 `DX_CAMERA_TOKEN`，视频端点必须带 `Authorization: Bearer <token>` 或 `?t=<token>`

**9. N1MM relay 只转发了电台状态，没有 Contacts / Score？**

relay 一次只监听一个 UDP 端口（默认 12060）。N1MM 默认把 Contacts / Radio / Score 分别发到 12061 / 12060 / 12062，因此需要为每个端口各起一个 relay 实例（`--udp-port` 分别指定），或把三类广播目标统一改为 relay 正在监听的端口。

## 本地开发 / 手动运行（不使用 systemd）

```bash
npm install
npm test                     # 运行单元、契约与架构检查
npm start                    # 或 npx node-red -u . -s settings.js
# 访问 http://localhost:5758/

# 另开一个终端启动只读大屏（需 5758 已在运行）
npm run wall
# 访问 http://localhost:5859/
```

辅助脚本：

```bash
npm run build:map-data       # 重建离线地图数据
npm run rules:fetch          # 拉取竞赛规则
node scripts/fetch-wpx-prefixes.mjs
node scripts/n1mm-relay.mjs --help
```

## 许可证

[MIT](LICENSE)
