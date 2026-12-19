[English](#english) | [简体中文](#中文)

<p align="center">
  <img src="public/brand/dx-compass-icon-256.png" width="96" alt="DX-Compass logo">
</p>

<h1 align="center">DX-Compass</h1>
<p align="center">DX Spot monitoring and contest station console</p>

<p align="center">
  <a href="https://github.com/BG7TVF/dx-compass/releases/latest"><img src="https://img.shields.io/github/v/release/BG7TVF/dx-compass?label=release&color=0059BA" alt="Latest release"></a>
  <img src="https://img.shields.io/badge/Ubuntu-22.04%20%7C%2024.04-0059BA" alt="Ubuntu 22.04 / 24.04">
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A518-3C873A" alt="Node.js >= 18">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT License"></a>
</p>

<p align="center">
  <a href="#quick-start"><strong>Quick start</strong></a>
  &nbsp;·&nbsp;
  <a href="#first-setup">First setup</a>
  &nbsp;·&nbsp;
  <a href="#logging-software-and-contest-qsos">Loggers</a>
  &nbsp;·&nbsp;
  <a href="#devices-and-cameras">Devices</a>
  &nbsp;·&nbsp;
  <a href="#troubleshooting">Troubleshooting</a>
  &nbsp;·&nbsp;
  <a href="https://github.com/BG7TVF/dx-compass/issues/new">Report an issue</a>
</p>

![DX-Compass QSO console](docs/images/dashboard.png)

---

## English

### What it is

**DX-Compass** is a **DX Spot monitoring and contest station console** that runs on your own server. Install it on a machine on your local network or on a machine you control, open it in a browser, and track spotted callsigns on a live map, watch your contest QSOs and score, review propagation and space weather, and operate antennas, rotators, amplifiers, and cameras directly from the shack.

It brings together information that would otherwise be scattered across separate websites, logging software, and device panels onto one screen: during a contest you see where signals are right now, what the opponents are working, and whether a path is open; outside contests it runs as a standalone shortwave monitoring station.

### Who it is for

- Operators in contests such as CQ WW, CQ WPX, ARRL DX, WAE, and IARU who want QSOs, rate, multipliers, and opponent activity on a single screen;
- SO2R / Multi-Single / Multi-Multi teams that need a per-seat view of radios, antennas, amplifiers, and camera feeds;
- HAMs doing everyday DX who want to watch spots, band conditions, and space weather for multiple callsigns together;
- Stations that want a read-only live wall at the contest site for helpers, volunteers, or visitors.

### What you get

**Multi-source SPOT on one live map**

Three public feeds are polled in parallel — dxwatch.com for FT8/SSB/DIGI and more, RBN for CW with SNR dB and WPM, and PSKReporter MQTT for the live DIGI stream — filtered to the callsigns you care about, deduplicated across sources, and plotted on the map. It starts with nine monitored callsign slots and supports a server-side limit of 27; switch between 1×1 / 2×2 / 3×3 layouts, with automatic page rotation when callsigns exceed the visible grid. The map supports band heatmaps, terminator line, great-circle paths, band-based coloring, marker fade-out, and OpenStreetMap or Amap basemaps.

**Contest console: QSOs, score, rate, and multipliers**

Connect your logger — N1MM+, Ham Radio Deluxe, DXLog.net or TR4W — over UDP broadcast (N1MM+ defaults to 12060–12062) or an HTTP relay across networks; after connecting, see the latest QSO, frequency/mode/TX cards, current score meaning QSOs / multipliers / points / Score, previous QSO, the last-60-minute rate chart, and a QSO map in real time. New multipliers carry an M badge; QSOs are persisted and survive refresh or restart. Coordinates are looked up via QRZ.com first, falling back to grids and the accumulated spot database.

**OP View: the operator's seat**

A single screen for the working operator: seat nameplate, decision advice, band occupancy, opponent intelligence, world map, video monitoring, device control, antenna switching, amplifier status, station cards, QSO rate/score/band breakdown, callsign check, and multiplier matrix. Tap the map to send a bearing to the current antenna's rotator; the camera feed switches automatically with the antenna.

**Propagation and space weather**

Integrates public sources including NOAA SWPC, HamQSL, prop.kc2g.com, GAMBIT/IRTAM, Open-Meteo, and NASA SDO: 12 space-weather indicators SFI, SSN, Kp, A, Bz, Bt, solar wind, proton density, X-ray, Dst, aurora, DRAP, each with history mini-charts; day/night conditions for 10 HF bands, a DE→DX 24-hour availability matrix, global MUF/foF2 readings, best takeoff angle, DX weather, and solar imagery. CW/SSB workability is estimated bidirectionally from PSKReporter FT8 reports; insufficient samples are marked unknown rather than forced into a conclusion.

**Device canvas with safe interlock**

Drag radios, SWR meters, filters, amplifiers, antennas, towers, rotators, switches, matrices, combiners, serial devices, and cameras onto the canvas, then connect them with RF and control lines to match your real station. Rotators support rotctld and Yaesu GS-232, along with amplifiers from multiple manufacturers, antenna switches and matrices, tower up/down control, and ONVIF / snapshot / RTSP camera streams. Antenna switching is interlocked while transmitting; device commands carry a lease to prevent concurrent misoperation.

**Alerts and decision support**

Get popup, voice, or tone alerts when your call is spotted or when opponents/selected conditions are spotted, with a quiet period; rules combine callsign, prefix, DXCC, CQ/ITU zone, band, mode, signal strength, and WPM. The OP View offers advice on band-change gates, RUN rate, S&P switching, bands and propagation, together with multiplier prompts.

**Read-only contest wall**

A separate process exposing only read-only endpoints, with no write operations accepted. Built for people off the operating seat — helpers, volunteers, visitors — to read at a glance: who is on mic, how the equipment is wired, propagation conditions, where the score is heading, who was just worked, and what opponents are up to. KPI bar, seat colors, large opponent cards, rotating space weather, QSO log, and trend charts, laid out adaptively for 1080p walls.

**3D globe and resource loading**

The wall can show the 2D Leaflet map or the 3D globe (globe.gl + three.js, local vendor copy). The globe has three explicit states: **loading** (spinner plus status text), **no WebGL** (hardware acceleration off or an unsupported browser), and **failed** (runtime/texture load failure). Both failure states show a reason and a retry button instead of a blank canvas.

The wall server serves the ~1.1 MB `globe.gl.min.js` and the ~288 KB NASA Blue Marble texture from local `public/vendor/globe/`, negotiates Brotli (quality 5) or gzip with the browser, and caches compressed responses. `/vendor/globe/*` is immutable for seven days; other modules revalidate with ETag. The texture is preloaded before the globe is built so a slow or missing texture fails fast rather than leaving a blank globe.

**Historical record for post-contest review**

Raw logger packets, radio state, operator login/logout, scores, space weather, raw source payloads, SCP, device telemetry, alert hits, advice events, and system events are recorded at change granularity, retained by default for 14 days. The Records panel filters spots/recorded data by callsign and exports those views to CSV; black-box tables are queried in place. The 14-day rolling cleanup applies to the black-box history tables; logged QSOs are stored separately.

**Log import and multi-platform sync**

Import ADIF records to backfill the map, and push QSOs to logbook platforms including Club Log, QRZ Logbook, eQSL.cc, HRDLog, ARRL LoTW, and Wavelog/ADIF endpoints. LoTW signs in-app with your own station certificate .p12, so the external TQSL program is not required. Platform credentials are stored in a server-side local file with restrictive permissions and are never returned to the browser.

**Updates and rollback**

The settings screen compares the installed `package.json` version with Gitee `main`, GitHub `main` and the npm dist-tag (first successful channel wins; the panel shows which ones failed). On a supported systemd/Git install, **Install update** runs `scripts/apply-update.sh` in a transient unit outside the service, so progress survives the restart. Phases are `prepare → backup → fetch → reset → install → verify`; modified tracked files are copied under `var/update/`, the previous commit is recorded, then `install.sh` installs dependencies and restarts the service. **Roll back** returns to that recorded commit. Untracked runtime data such as the database and `var/` is left untouched. A source checkout without systemd must be updated with Git/bootstrap and restarted manually.

### Explore the console

| View | What it is for |
| --- | --- |
| **Spot** | Multi-callsign map grid, band layers, spot records and CSV export. |
| **QSO** | Live contest banner, QSO map, score, rate, previous QSO and band statistics. |
| **OP View** | The working seat: advice, opponents, map, cameras, rotator, antennas and amplifiers. |
| **OP Competition** | Operator ranking by QSOs, multipliers, score, RUN/S&P activity and recent rates. |
| **Band Stats** | Per-band QSO/points/multiplier/score table with QSO and SPOT trends. |
| **Radio Info** | One card per reported radio: seat, operator, frequency, mode, TX/split state and trend. |
| **Propagation** | Space weather, band conditions, DE→DX matrix, MUF/foF2, DX path and weather. |
| **Devices** | Station canvas, RF/control wiring, device telemetry and manual commands. |
| **Records** | Spots, recorded data and queryable black-box history. |
| **Settings** | Identity, map, sources, alerts, contest, wall, propagation, sync, backup and updates. |

### Quick start

Paste one line in an Ubuntu server terminal to download, install dependencies, and start the service automatically:

```bash
curl -fsSL https://raw.githubusercontent.com/BG7TVF/dx-compass/main/bootstrap.sh | sudo bash
```

Use `wget` if `curl` is unavailable:

```bash
wget -qO- https://raw.githubusercontent.com/BG7TVF/dx-compass/main/bootstrap.sh | sudo bash
```

If the server has trouble reaching GitHub, use the Gitee mirror:

```bash
curl -fsSL https://gitee.com/fatman985KG/dx-compass/raw/main/bootstrap-gitee.sh | sudo bash
```

Without root privileges, drop `sudo` to install into your home directory as the current user:

```bash
curl -fsSL https://raw.githubusercontent.com/BG7TVF/dx-compass/main/bootstrap.sh | bash
```

The script is idempotent: on repeat runs it updates to the latest version and redeploys. A root install goes to `/opt/dx-compass`; a per-user install goes to `~/dx-compass` by default.

After installation:

- **Monitoring console main service**: `http://<server-IP>:5758/`
- **Read-only contest wall**: `http://<server-IP>:5859/`

Open **5758 TCP** and **5859 TCP** on the host firewall or cloud security group only as needed. Open the logger UDP ports (N1MM+ defaults: **12060–12062 UDP**) for LAN broadcasts.

Requirements:

- Ubuntu 22.04 / 24.04; Node.js ≥ 18. The installer can set up Node.js 20 LTS for a root install; per-user installs need Node.js and Git beforehand.
- 2GB RAM and a 32GB SSD for 1–2 seats plus one wall; 4GB RAM for 3–6 seats or a 2×2 map; 8–16GB for larger multi-seat installations or persistent 3×3 maps. Actual usage depends on spot volume, history and browser maps.
- SSD storage, NTP time synchronization and a wired connection for the wall and logging PC are recommended. RTSP cameras require `ffmpeg`.
- The server normally needs outbound HTTPS/MQTT access to the public spot and propagation services. QRZ/HamQTH lookups and online basemaps are optional depending on your configuration. No telnet or cluster account is needed.

The UI ships with 11 languages — zh, en, de, fr, es, pt, ru, it, ar, ko, ja — and 4 themes.

### First setup

1. Set the administrator password before changing settings or devices:

   ```bash
   # Root/system install
   cd /opt/dx-compass && sudo npm run auth:set

   # Per-user install
   cd ~/dx-compass && npm run auth:set
   ```

   You can also pass `--user <name> --password <password>`. The password must contain at least six characters. If no password is configured, settings and device-configuration writes remain unavailable; read-only monitoring still works.
2. Sign in, open **Settings → Appearance**, enter your **callsign** and **Maidenhead grid**, then save. These identify your station on the maps and propagation panels.
3. In **Settings → Map**, fill the monitored call slots and save. Collection runs continuously; there is no separate “start monitoring” button. New callsigns receive up to 200 recent dxwatch backfill records. This build displays nine slots; deployments that need more can use the callsign API after raising the server-side `maxCallsigns` limit to as high as 27.
4. Open **Spot**, **QSO**, **Propagation** or **OP View** from the menu. Use the Records panel to inspect or export what the server has stored.
5. Optional: configure QRZ/HamQTH credentials, alert rules, contest window, wall layers and log sync under **Settings**.

### Logging software and contest QSOs

Supported loggers are N1MM+, Ham Radio Deluxe, DXLog.net and TR4W. Point the logger's UDP broadcast at the ports below (the N1MM+ defaults are shown) or use the HTTP relay.

In N1MM+, enable UDP broadcasting and direct the three packet types to the DX-Compass server:

| UDP port | Packet type |
| --- | --- |
| **12060** | RadioInfo / radio state |
| **12061** | Contacts / QSOs |
| **12062** | Score |

For the same LAN, no relay is normally needed. For different networks, run `scripts/n1mm-relay.mjs` on the N1MM+ machine and forward packets to the HTTP ingest endpoint with a shared token:

```bash
node scripts/n1mm-relay.mjs --host <server-IP> --token <same-token>
```

Set `DX_N1MM_TOKEN` on the DX-Compass service first. The relay listens on UDP 12060 by default; start one instance with `--udp-port 12060`, `12061` and `12062`, or point all N1MM+ broadcast types at one relay port. Run `node scripts/n1mm-relay.mjs --help` for all options.

If a live connection is unavailable, export an ADIF file from the logger and import it under **Settings → Data sources → ADIF import**. Duplicate QSOs are skipped and imported records use the same QSO views, multipliers and wall as live traffic.

Seats are associated from the UDP source, computer/radio names and radio number. If two N1MM+ instances run on the same computer, use distinct radio numbers so their QSOs stay separate.

### Devices and cameras

Open **Devices**. Dragging from the left palette creates a draft on the canvas; several drafts may coexist, and you connect them with RF/control lines before saving them together. The form is driven by the server-side field matrix (`/api/devices`), so the visible inputs change with the selected access method.

How each type is integrated:

- **Radios:** report-only sources — N1MM+, Ham Radio Deluxe, DXLog.net or TR4W. DX-Compass does not poll CAT; it consumes the state those programs expose.
- **Amplifiers, rotators, switches and matrices:** `none` (not integrated), a native vendor driver, or `custom`. SWR meters and towers only offer `none`/`custom`.
- **Antennas, BPF, cameras, serial adapters and combiners** have no access-method selector; they are configured through their own physical/connection fields.
- **Custom devices:** Modbus TCP/RTU, serial server, MQTT, HTTP, TCP or UDP. Modbus RTU, serial server, TCP and UDP can use a local COM port or a serial-server endpoint.
- **Rotators:** `rotctld`/Hamlib or Yaesu GS-232, plus supported vendor models. Click the OP map or use the presets/jog controls to aim.
- **Cameras:** ONVIF, HTTP JPEG snapshot or RTSP. ONVIF discovery fills the host/credentials; RTSP is converted to MJPEG with `ffmpeg` (two concurrent streams max) and falls back to snapshots. A camera token can be set with `DX_CAMERA_TOKEN`.
- **Antenna band following:** enable frequency linking in OP View; DX-Compass selects a suitable antenna from the RF topology without stealing an antenna claimed by another seat.
- **Transmit interlock:** antenna selection is rejected while any known TX source is active. TX state can come from loggers (N1MM+/HRD/DXLog.net/TR4W), amplifiers, SWR devices or an external `/api/devices/tx` report. This is a software safeguard, not a replacement for hardware RF interlocks.

Models marked unverified should be bench-tested before contest use. Do not connect power-control or tower equipment unattended until its wiring, limit switches and manual stop behavior have been tested locally.

### Data sources: callsign lookup and online logs

**Settings → Data sources** contains two blocks.

**Callsign lookup** holds the QRZ.com and HamQTH accounts. Each provider is one card with the username and password in the same container; after saving, the inputs are kept and the card header shows the current login state. These accounts are used only for the position chain (S1 QRZ XML, S4 free callbooks) and the OP-view QRZ review. Log uploads never reuse them. The S4 free-callbook and OP QRZ review switches live in this block as well.

**Online logs** has no global switch: each platform card has its own on/off switch, and its settings and **Test** button stay visible regardless of that switch. Choose realtime, batch or manual mode where the platform supports it.

| Platform | Fields | Real upload path |
| --- | --- | --- |
| Club Log | Callsign, uploader API key | `POST clublog.org/realtime.php` |
| QRZ Logbook | Logbook API key only | `POST logbook.qrz.com/api` (`ACTION=STATUS` / `INSERT`) |
| eQSL.cc | Import URL, callsign, password, QTH nickname | `GET importADIF.cfm` with `EQSL_USER`/`EQSL_PSWD` |
| HRDLog | HRDLog account, robot code | `POST robot.hrdlog.net/newentry.aspx` |
| ARRL LoTW | `.p12` certificate, CQ zone, ITU zone, upload endpoint | in-app signing, `POST /lotw/upload` |
| Wavelog / ADIF | Import endpoint, API key, payload format | `POST` with `Authorization: Bearer <key>` |

LoTW reads the callsign and DXCC entity from the certificate and takes the station grid from **Station grid**, so those are not entered again. CQ/ITU zones are required; IOTA, state, county and other award-only fields are not part of the form. Satellite QSOs still carry `PROP_MODE`/`SAT_NAME` from the QSO record itself.

**Test** calls the platform for real without writing a QSO: QRZ uses `ACTION=STATUS`, eQSL uses the read-only inbox download, Club Log/HRDLog send an empty batch, Wavelog sends a header-only ADIF, and LoTW validates the local certificate. A 401 is reported as “sign in first”, not as a network error.

Credentials are stored separately from ordinary settings in `var/sync.json` with owner-only permissions and are never returned to the browser. Back up `var/sync.json` and `var/auth.json` securely when migrating; never commit them.

### Service management and updates

For a system install:

```bash
sudo systemctl status dx-compass
sudo systemctl restart dx-compass
journalctl -u dx-compass -f

sudo systemctl status dx-compass-wall
sudo systemctl restart dx-compass-wall
```

For a per-user install, use `systemctl --user` and `journalctl --user` instead. The installer also tries to enable lingering so user services continue after logout.

The Node-RED editor is disabled by default (`httpAdminRoot: false`). DX-Compass does not modify an existing system Node-RED installation or `~/.node-red`.

To update from the browser:

1. Finish or pause active contest logging and avoid a moment when a restart would interrupt operations.
2. Open **Settings → System & backup → Updates**, check for a release, and review the available channels.
3. Use **Install update**. Progress and the installation log remain available because the updater runs outside the restarted service.
4. If the new version needs to be withdrawn, use **Roll back** to return to the previously recorded commit.

For a non-systemd or source checkout, rerun the bootstrap/install script or update with Git and run `npm install` and `npm test` before restarting manually. Browser clients may need a refresh after an update; restart both services if the wall page remains blank.

### Data, backups and access control

- Runtime data is stored in `dxcompass.db`, `var/` and the Node-RED context directory. These are excluded from Git.
- **Settings → System & backup** exports/imports shared settings JSON and manages browser-local profiles. It does not create a full database backup. For disaster recovery, export settings and separately back up the SQLite database, `var/`, and the Node-RED context directory.
- Spot and QSO retention can be adjusted according to disk capacity. Raw payload and black-box history can grow quickly on busy stations.
- Monitoring, QSO, propagation, records and wall read endpoints remain available without login. Settings/device writes, ADIF import, credential changes, update/rollback and alert-rule administration require the administrator session.
- Sessions use an HttpOnly, SameSite=Strict cookie and expire after inactivity. Plain HTTP on a LAN cannot protect the session from network sniffing; use a VPN or SSH tunnel for remote administration.
- The wall accepts only GET/HEAD and a small read-only API/static whitelist. It cannot send device commands or modify settings.

The project is designed for a private LAN or a machine you control. It does not detect or block public deployment. Do not expose 5758, 5859 or the device endpoints directly to the public internet; add a VPN, reverse-proxy authentication or other access control yourself.

### Troubleshooting

**The page opens but no spots appear**

Wait at least 30 seconds, confirm the monitored callsign has actually been spotted recently, and check that the server can reach dxwatch.com, reversebeacon.net and PSKReporter. New callsigns can take a little time to backfill. Inspect the service log with `journalctl -u dx-compass -n 100`.

**Settings or devices cannot be saved**

Run `npm run auth:set` in the installation directory to create or reset the administrator password, then sign in. Existing sessions are invalidated after a password change.

**Port 5758 or 5859 is unreachable**

Check `systemctl status dx-compass dx-compass-wall`, the host firewall, and the cloud provider's security group. The wall is a separate service. If a port is occupied, change the main `uiPort` in `settings.js` or set `BIGSCREEN_PORT` for the wall and update firewall rules.

**The wall loads its frame but has no data**

Make sure the main service is healthy on 5758, then restart `dx-compass-wall` after updating. The wall keeps a process-start static-file whitelist; a newly added shared module can otherwise return 404 while the page skeleton still appears.

**The map is blank or missing labels**

Switch between Amap and OpenStreetMap in **Settings → Appearance**. Markers, records and positioning do not depend on the tiles loading. Leaflet itself is served locally, so a completely blank map with no zoom controls usually indicates stale static files or an incomplete update; restart the main service and refresh the browser.

**Logger radio data arrives but contacts or scores do not**

For N1MM+, RadioInfo, Contacts and Score go to different default ports. Forward all three ports, or point all broadcast types at the same relay listener. Check Windows firewall rules for Node.js/UDP and the shared relay token. For HRD/DXLog.net/TR4W, confirm their broadcast destination matches the configured ports.

**RTSP camera has no picture**

Install `ffmpeg` on the server and verify it runs. Without it, or beyond two simultaneous RTSP streams, configure an HTTP JPEG snapshot URL as a fallback. If `DX_CAMERA_TOKEN` is set, camera requests must include the bearer token or `?t=`.

**An update finished, then settings fail or the wall is stale**

Restart `dx-compass` so the Node-RED flows reload, and restart `dx-compass-wall` so its static whitelist is rebuilt. A browser hard refresh clears old modules.

### Local development

```bash
npm install
npm test
npm start          # http://localhost:5758/

# In another terminal, with the main service running
npm run wall       # http://localhost:5859/
```

Useful scripts:

```bash
npm run build:map-data
npm run build:dxcc-centers
npm run rules:fetch
node scripts/fetch-wpx-prefixes.mjs
node scripts/n1mm-relay.mjs --help
```

### Versioning and releases

- Follow SemVer: patch for fixes, minor for features, major for breaking changes.
- Before releasing, bump `package.json`, bump the `?v=` suffix of changed CSS/i18n assets, run `node --test`, and make sure the tree is clean.
- Commit to `main`, create tag `vX.Y.Z` matching `package.json`, and publish release notes with the change scope, verification result and known limitations.
- The in-page updater compares the `package.json` version on `main`; it does not use release tags. Do not move `main` to a new version without bumping `package.json`.

### License

[MIT](LICENSE)

---

## 中文

### 这是什么

**DX-Compass** 是一套跑在你自己服务器上的 **DX Spot 监测与竞赛台站控制台**。把它装在局域网或自用机器上，用浏览器打开，就能在一张实时地图上跟踪被各路网络点到的呼号、掌握自己比赛的 QSO 与分数、查看传播与空间天气，并直接在台站里操作天线、旋转器、功放和摄像头。

它把原本分散在多个网站、日志软件和设备面板里的信息，集中到同一块屏幕上：竞赛时你盯的是当前这一时刻的信号在哪里、对手在忙什么、这条路径现在通不通；非竞赛时，它就是一个持续运行的短波监测台。

### 谁会用它

- 参加 CQ WW、CQ WPX、ARRL DX、WAE、IARU 等比赛，需要一屏看清 QSO、速率、乘数和对手动向的操作员；
- 运行 SO2R / Multi-Single / Multi-Multi，需要按席位集中查看电台、天线、功放与视频监看的团队；
- 日常做 DX 监听，想把多个呼号的 SPOT、传播条件和空间天气放在一起看的 HAM；
- 希望在比赛现场挂一块只读大屏，给辅助人员、志愿者或参观者实时展示战况的台站。

### 你能得到什么

**多路 SPOT，实时汇总到一张地图**

并行接入 dxwatch.com 的 FT8/SSB/DIGI 等信号、RBN 的 CW 信号及其 SNR dB 与发报速度 WPM、PSKReporter MQTT 的 DIGI 实时流，三路公开数据源按你关心的呼号过滤、跨源去重后打到地图上。默认提供 9 个监测槽位，服务端上限为 27 个；1×1 / 2×2 / 3×3 多分屏切换，超出当前屏数自动轮询翻页。地图支持频段热力图、晨昏线、大圆航线、按频段着色、标记随时间淡出，底图可选 OpenStreetMap 或高德。

**竞赛操作台：QSO、分数、速率与乘数一目了然**

接入日志软件（N1MM+ / HRD / DXLog.net / TR4W）：N1MM+ 默认走 UDP 12060–12062，跨网段时走 HTTP relay；接入后实时显示最新 QSO、频率/模式/TX 卡片、当前总分即 QSO / 乘数 / 点数 / Score、上一个 QSO、近 60 分钟速率曲线和 QSO 地图。新乘数带 M 徽章；QSO 持久化保存，刷新或重启不丢失。坐标优先从 QRZ.com 查询，失败时回退到网格与已积累点库。

**OP View 席位工作台**

面向正在操作的操作员，一屏集中席位铭牌、决策建议、波段占用、对手情报、世界地图、视频监看、设备控制、天线切换、功放状态、台站卡片和 QSO 速率/分数/按波段统计、呼号校验与乘数矩阵。点击地图即可给当前天线的旋转器下达方位；画面随天线切换自动换源。

**传播与空间天气**

集成 NOAA SWPC、HamQSL、prop.kc2g.com、GAMBIT/IRTAM、Open-Meteo 与 NASA SDO 等公开来源：12 项空间天气指标 SFI、SSN、Kp、A、Bz、Bt、太阳风、质子密度、X 射线、Dst、极光、DRAP，均带历史曲线；10 个 HF 波段的日/夜条件、DE→DX 24 小时可用性矩阵、全球 MUF/foF2 读数、最佳发射仰角、DX 天气和太阳图像。CW/SSB 可通性基于 PSKReporter FT8 报告双向估算，样本不足时明确标注 unknown，不强行给结论。

**设备画布与安全互锁**

在画布上拖出电台、驻波表、滤波器、功放、天线、塔、旋转器、切换器、矩阵、合路器、串口设备和摄像头，用 RF 线和控制线连成你的真实台站。旋转器支持 rotctld 与 Yaesu GS-232，另有多品牌功放、天线切换器与矩阵、塔升降控制，以及 ONVIF / 快照 / RTSP 摄像头取流。正在发射时切换天线会被互锁拒绝，设备指令带租约，避免并发误操作。

**告警与决策辅助**

本台被 spot、对手或指定条件被 spot 时弹窗、语音或提示音提醒，可设静音时段；规则可按呼号、前缀、DXCC、CQ/ITU 分区、频段、模式、信号强度、发报速度等条件组合。OP 视图给出换波段闸门、RUN 速率、S&P 切换、波段与传播等决策建议，并联动提示乘数。

**只读竞赛大屏 Wall Display**

独立进程、只提供只读接口，不接受任何写操作。面向操作席位之外的人——辅助人员、志愿者、参观者——一眼读懂：谁在话筒前、设备怎么接的、传播怎么样、分数怎么走、刚刚通了谁、对手在忙什么。支持 KPI 条、席位配色、对手大卡、空间天气轮播、QSO 流水和趋势曲线，按 1080p 墙面自适应排版。

**3D 地球与资源加载**

大屏可在 2D Leaflet 地图和 3D 地球（globe.gl + three.js，本地 vendor）之间展示。3D 地球有明确的三态：**加载中**（转圈与状态文字）、**不可用**（浏览器未开 WebGL 或硬件加速）和**加载失败**（运行库/贴图未载入）；后两者都会给出原因和「重试」按钮，不会只留一块空白画布。

大屏服务从本地 `public/vendor/globe/` 提供约 1.1 MB 的 `globe.gl.min.js` 与约 288 KB 的 NASA Blue Marble 贴图，按浏览器协商 Brotli（质量 5）或 gzip 并缓存压缩结果；`/vendor/globe/*` 七天强缓存，其余模块用 ETag 重新验证。贴图在建模前先预加载，慢链路或缺图会快速落到失败态，而不是长时间空白。

**历史留痕，赛后可复盘**

日志软件原始报文、电台状态、操作员上下线、分数、空间天气、原始数据源载荷、SCP、设备遥测、告警命中、建议事件和系统事件按变化粒度留痕，默认滚动保留 14 天。Records 面板可按呼号筛选 Spot/录制数据并导出 CSV，黑匣子表用于直接查询。14 天清理针对黑匣子历史表，已入库的 QSO 单独保存。

**日志导入与多平台同步**

支持导入 ADIF 记录回填地图；可向 Club Log、QRZ Logbook、eQSL.cc、HRDLog、ARRL LoTW、Wavelog/ADIF 端点等日志平台推送 QSO。LoTW 在应用内用你自己的呼号证书 .p12 完成签名，无需外部 TQSL 程序；平台凭据保存在服务端本地文件中并限制访问权限，不会回显到浏览器。

**版本更新与回滚**

设置页会把本地 `package.json` 版本与 Gitee `main`、GitHub `main`、npm dist-tag 依次比对（任一通道成功即出结果，失败通道会在面板标出）。受支持的 systemd/Git 安装可直接点「Install update」：`scripts/apply-update.sh` 在服务之外的 transient unit 里执行，重启主服务后仍能查看进度。阶段为 `prepare → backup → fetch → reset → install → verify`，被修改的受控文件备份到 `var/update/`，记录上一个提交，再由 `install.sh` 安装依赖并重启服务；「Roll back」可以回到该提交。数据库、`var/` 等未纳入 Git 的运行数据不受影响。没有 systemd 的源码部署请用 Git/bootstrap 更新后手动重启。

### 页面导览

| 页面 | 用途 |
| --- | --- |
| **Spot** | 多呼号地图分屏、频段图层、Spot 记录与 CSV 导出。 |
| **QSO** | 实时 QSO 顶栏、QSO 地图、分数、速率、上一个 QSO 与分波段统计。 |
| **OP View** | 操作席位：建议、对手、地图、视频、旋转器、天线与功放。 |
| **OP Competition** | 按 QSO、乘数、分数、RUN/S&P 与近期速率排列操作员。 |
| **Band Stats** | 分波段 QSO、点数、乘数、分数及 QSO/SPOT 趋势。 |
| **Radio Info** | 每部上报电台的席位、操作员、频率、模式、TX/split 状态与趋势。 |
| **Propagation** | 空间天气、波段条件、DE→DX 矩阵、MUF/foF2、DX 路径与天气。 |
| **Devices** | 台站画布、RF/控制连线、设备遥测与手动指令。 |
| **Records** | Spot、录制数据与可查询的黑匣子历史。 |
| **Settings** | 身份、地图、数据源、告警、比赛、大屏、传播、同步、备份与更新。 |

### 上手即用

在 Ubuntu 服务器终端粘贴一行命令，自动完成下载、依赖安装与服务启动：

```bash
curl -fsSL https://raw.githubusercontent.com/BG7TVF/dx-compass/main/bootstrap.sh | sudo bash
```

没有 `curl` 时可用 `wget`：

```bash
wget -qO- https://raw.githubusercontent.com/BG7TVF/dx-compass/main/bootstrap.sh | sudo bash
```

服务器访问 GitHub 困难时，改用 Gitee 镜像：

```bash
curl -fsSL https://gitee.com/fatman985KG/dx-compass/raw/main/bootstrap-gitee.sh | sudo bash
```

没有 root 权限时去掉 `sudo`，按当前用户安装到自己的家目录：

```bash
curl -fsSL https://raw.githubusercontent.com/BG7TVF/dx-compass/main/bootstrap.sh | bash
```

脚本可重复执行，已安装时会自动更新到最新版本后重新部署。root 安装目录为 `/opt/dx-compass`；普通用户默认安装到 `~/dx-compass`。

部署完成后访问：

- **监测界面 主服务**：`http://<服务器IP>:5758/`
- **只读竞赛大屏**：`http://<服务器IP>:5859/`

按实际访问范围在系统防火墙或云安全组放行 **5758/TCP**、**5859/TCP**；接收局域网日志软件广播时放行对应 UDP 端口（N1MM+ 默认 **12060–12062/UDP**）。

系统与资源要求：

- Ubuntu 22.04 / 24.04、Node.js ≥ 18。root 安装可由脚本准备 Node.js 20 LTS；免 root 安装需提前自备 Node.js 与 Git。
- 1–2 席位加一块大屏建议 2GB 内存、32GB SSD；3–6 席位或 2×2 地图建议 4GB；更多席位或长期 3×3 建议 8–16GB。实际占用取决于 Spot 量、历史数据和浏览器地图数量。
- 建议使用 SSD、保持 NTP 同步，大屏与日志软件所在电脑尽量走有线网络；RTSP 摄像头需要 `ffmpeg`。
- 服务器通常需要访问公开 Spot 与传播服务的出站 HTTPS/MQTT；QRZ/HamQTH 查询和在线底图可按需要配置，并非必需。无需 telnet，也无需集群账号。

界面提供中文、英文、德文、法文、西班牙文、葡萄牙文、俄文、意大利文、阿拉伯文、韩文、日文共 11 种语言，4 套主题。

### 第一次使用

1. 修改设置或设备前，先设置管理员密码：

   ```bash
   # root / 系统级安装
   cd /opt/dx-compass && sudo npm run auth:set

   # 普通用户安装
   cd ~/dx-compass && npm run auth:set
   ```

   也可使用 `--user <用户名> --password <密码>`；密码至少 6 位。未配置密码时，设置与设备配置写入不可用，但只读监测仍可使用。
2. 登录后打开 **Settings → Appearance**，填写本台 **呼号** 与 **Maidenhead 网格** 并保存；它们用于地图和传播计算。
3. 在 **Settings → Map** 填入监测呼号并保存。采集服务启动后一直运行，不需要另点“开始监控”；新呼号会自动回填最多 200 条 dxwatch 历史记录。当前页面显示 9 个输入槽位；需要更多呼号时，可先把服务端 `maxCallsigns` 上限提高到最多 27，再通过呼号 API 配置。
4. 从菜单进入 **Spot / QSO / Propagation / OP View**，在 Records 面板查询或导出记录。
5. 按需在 Settings 中配置 QRZ/HamQTH、告警规则、比赛窗口、大屏图层和日志同步。

### 接入日志软件

支持 N1MM+、Ham Radio Deluxe、DXLog.net、TR4W。把日志软件的 UDP 广播指向下面的端口（表中是 N1MM+ 的默认值），跨网段时使用 HTTP relay。

在 N1MM+ 中启用 UDP 广播，并把三类报文发到 DX-Compass 服务器：

| UDP 端口 | 报文 |
| --- | --- |
| **12060** | RadioInfo / 电台状态 |
| **12061** | Contacts / QSO |
| **12062** | Score / 分数 |

同一局域网通常不需要 relay。跨网段时，在 N1MM+ 所在机器运行 relay，并使用与服务端相同的令牌：

```bash
node scripts/n1mm-relay.mjs --host <服务器IP> --token <同一个令牌>
```

需先在 DX-Compass 服务上设置 `DX_N1MM_TOKEN`。relay 默认监听 UDP 12060；可分别用 `--udp-port 12060`、`12061`、`12062` 启动三个实例，或把 N1MM+ 的三类广播都指向同一个 relay 端口。完整参数见 `node scripts/n1mm-relay.mjs --help`。

无法实时连接时，可在 **Settings → Data sources → ADIF import** 导入日志软件导出的 ADIF。重复 QSO 会跳过，导入记录与实时 QSO 使用同样的地图、乘数和大屏数据。

服务会按 UDP 来源、计算机名/电台名和电台编号识别席位。同一台电脑运行两个 N1MM+ 实例时，请使用不同的电台编号，避免 QSO 混入同一席位。

### 设备与摄像头

打开 **Devices**，从左侧拖出设备会在画布上生成草稿；可以同时保留多个草稿，连好 RF 线/控制线后一起保存。表单来自服务端字段矩阵（`/api/devices`），会随所选接入方式增减控件。

各类型的接入方式：

- **电台**：只做上报源，可选 N1MM+、Ham Radio Deluxe、DXLog.net、TR4W；DX-Compass 不轮询 CAT，直接消费这些程序给出的状态。
- **功放、旋转器、切换器、矩阵**：可选「不接入」、原厂驱动或自定义。驻波表和塔只提供「不接入/自定义」。
- **天线、BPF、摄像头、串口设备和合路器**没有接入方式下拉，按各自的物理/连接字段配置。
- **自定义设备**：Modbus TCP/RTU、串口服务器、MQTT、HTTP、TCP 或 UDP；Modbus RTU、串口服务器、TCP、UDP 可走本机 COM 或串口服务器。
- **旋转器**：支持 `rotctld`/Hamlib、Yaesu GS-232 及多种品牌型号，可在 OP 视图点地图、使用预设或点动操作。
- **摄像头**：支持 ONVIF、HTTP JPEG 快照和 RTSP。ONVIF 可发现并回填主机与凭据；RTSP 通过 `ffmpeg` 转 MJPEG，最多同时 2 路，不可用时降级为快照。可用 `DX_CAMERA_TOKEN` 保护视频端点。
- **天线频段联动**：在 OP 视图开启“频率联动”后，系统会根据 RF 拓扑选择合适天线，不会抢占其他席位已占用的天线。
- **发射互锁**：任一已知 TX 源报告发射中时，天线切换会被拒绝。TX 状态可来自日志软件（N1MM+/HRD/DXLog.net/TR4W）、功放、驻波表或外部 `/api/devices/tx` 上报。软件互锁不能替代硬件 RF 互锁。

标记为未验证的型号请先在工作台实测，再用于正式比赛。塔升降、电源和功放控制设备在正式接入前，请先在现场验证限位、急停/停止和断线释放行为；无人看管时不要进行危险动作测试。

### 数据源：呼号查询与在线日志

**Settings → Data sources** 分两块。

**呼号查询**保存 QRZ.com 与 HamQTH 账号。每个平台一张卡，账号与口令在同一个容器内；保存后输入框保留原值，卡片头显示当前登录状态。这两组账号只服务位置链（S1 QRZ XML、S4 免费 Callbook）与 OP 视图的 QRZ 复核，不会用于上传日志。S4 免费 Callbook 与 OP QRZ 复核开关也在这块。

**在线日志**没有同步总开关：每个平台卡片自己的开关决定是否上传，设置与「测试」按钮始终可见；按平台能力选择实时、批量或手动模式。

| 平台 | 设置项 | 实际调用 |
| --- | --- | --- |
| Club Log | 呼号、上传 API Key | `POST clublog.org/realtime.php` |
| QRZ Logbook | 仅 Logbook API Key | `POST logbook.qrz.com/api`（`ACTION=STATUS` / `INSERT`） |
| eQSL.cc | 导入地址、呼号、密码、QTH 昵称 | `GET importADIF.cfm`，凭据写在 `EQSL_USER`/`EQSL_PSWD` |
| HRDLog | HRDLog 账号、机器人代码 | `POST robot.hrdlog.net/newentry.aspx` |
| ARRL LoTW | `.p12` 证书、CQ 分区、ITU 分区、上传地址 | 应用内签名后 `POST /lotw/upload` |
| Wavelog / ADIF | 导入地址、API Key、载荷格式 | `POST`，固定 `Authorization: Bearer <key>` |

LoTW 的呼号与 DXCC 从证书读取，台站网格继承「台站网格」设置，都不再手填；CQ/ITU 分区必填，IOTA、州/省、县/郡等只影响特定奖项的字段已从表单移除。卫星 QSO 的 `PROP_MODE`/`SAT_NAME` 仍按 QSO 记录本身写入。

**测试**会真实访问平台但不写 QSO：QRZ 用 `ACTION=STATUS`，eQSL 用只读收件箱下载，Club Log/HRDLog 发空批次，Wavelog 发只有头的 ADIF，LoTW 在本地校验证书。未登录时接口返回 401，界面显示「请先登录」，不会误报成网络不可达。

凭据与普通设置分开，保存在 `var/sync.json`（仅所有者可读写），不会回传到浏览器。迁移机器时请安全备份 `var/sync.json` 与 `var/auth.json`，不要提交到公开仓库。

迁移机器时如需保留凭据，请安全备份 `var/sync.json` 与 `var/auth.json`，不要把这些文件提交到公开仓库。

### 服务管理与更新

系统级安装：

```bash
sudo systemctl status dx-compass
sudo systemctl restart dx-compass
journalctl -u dx-compass -f

sudo systemctl status dx-compass-wall
sudo systemctl restart dx-compass-wall
```

普通用户安装改用 `systemctl --user` 与 `journalctl --user`。安装脚本还会尝试启用 linger，使退出登录后用户服务继续运行。

Node-RED 编辑器默认关闭（`httpAdminRoot: false`）。本项目不会修改系统中已有的 Node-RED（例如 1880 端口或 `nodered` 服务）及 `~/.node-red`。

从网页更新：

1. 尽量避开比赛进行中或 QSO 正在写入的时刻，先暂停可能被重启打断的操作。
2. 打开 **Settings → System & backup → Updates**，检查新版本并查看可用更新通道。
3. 点击 **Install update**。更新进程独立于被重启的主服务，因此重启后仍可查看进度和安装日志。
4. 需要撤回时，使用 **Roll back** 返回上一个记录的提交。

非 systemd 或源码部署可重新运行 bootstrap/install 脚本，或通过 Git 更新后执行 `npm install`，自行重启服务。更新后请刷新浏览器；若大屏仍异常，重启大屏服务。

### 数据、备份与访问边界

- 运行数据保存在 `dxcompass.db`、`var/` 和 Node-RED 上下文目录中，均已被 Git 忽略。
- **Settings → System & backup** 可导出/导入共享设置 JSON，并管理仅保存在当前浏览器的配置档；它不是完整数据库备份。容灾时请导出设置，并单独备份 SQLite 数据库、`var/` 与 Node-RED 上下文目录。
- 可按磁盘容量调整 Spot、QSO 与历史保留期；繁忙台站的原始报文和黑匣子数据增长较快。
- 监测、QSO、传播、Records 与大屏的读接口无需登录；设置/设备写入、ADIF 导入、凭据修改、更新/回滚和告警规则管理需要管理员会话。
- 登录使用 HttpOnly、SameSite=Strict 的会话 Cookie，空闲超时后失效。普通局域网 HTTP 无法防止同网段嗅探，远程维护建议使用 VPN 或 SSH 隧道。
- 大屏只接受 GET/HEAD 以及少量只读 API/静态文件，不能发送设备指令或修改设置。

本项目按本机、自有局域网或自行控制的服务器场景开发，不判断也不阻止公网部署。不要把 5758、5859 或设备控制端点直接暴露到公网；跨网络访问请自行增加 VPN、反向代理认证或其他访问控制。

### 常见问题

**页面正常但收不到 Spot**

先等待最多 30 秒，确认被监测呼号近期确实有 Spot，并检查服务器能否访问 dxwatch.com、reversebeacon.net 与 PSKReporter。新呼号回填需要一点时间；可用 `journalctl -u dx-compass -n 100` 查看采集日志。

**设置或设备无法保存**

在安装目录运行 `npm run auth:set` 创建或重置管理员密码，然后重新登录。修改密码后旧会话会全部失效。

**5758 / 5859 无法访问**

检查 `systemctl status dx-compass dx-compass-wall`、本机防火墙和云安全组；大屏是独立服务。端口被占用时，可修改 `settings.js` 的主服务 `uiPort`，或通过 `BIGSCREEN_PORT` 调整大屏端口，并同步更新防火墙。

**大屏有页面骨架但没有数据**

先确认 5758 主服务正常，再重启 `dx-compass-wall`。大屏的静态文件白名单在进程启动时加载；更新后若新增共享模块而未重启，可能出现脚本 404、页面骨架正常但内容为空。

**地图空白或缺少底图**

在 **Settings → Appearance** 切换高德与 OpenStreetMap。打点和记录不依赖底图加载。Leaflet 已在本地内置；如果连缩放按钮都没有，通常是静态文件未更新或更新不完整，重启主服务并强制刷新浏览器。

**日志软件只有电台状态，没有 Contacts / Score**

以 N1MM+ 为例，三类报文默认使用不同端口。请分别转发 12060、12061、12062，或在 N1MM+ 中把三类广播统一指向 relay 的同一个监听端口；同时检查 Windows 防火墙的 Node.js/UDP 规则和 relay 令牌。HRD/DXLog.net/TR4W 请确认它们广播的目标端口与配置一致。

**RTSP 摄像头没有画面**

确认服务器已安装并可运行 `ffmpeg`。未安装或超过两路 RTSP 时，请改用可用的 HTTP JPEG 快照地址。若设置了 `DX_CAMERA_TOKEN`，视频请求必须携带 Bearer token 或 `?t=`。

**更新后设置报 404 或大屏内容不刷新**

重启 `dx-compass` 让 Node-RED 重新加载流程；若大屏引用了新增模块，再重启 `dx-compass-wall`。浏览器端执行强制刷新以加载新模块。

### 本地开发

```bash
npm install
npm test
npm start          # http://localhost:5758/

# 另开终端，确保主服务已运行
npm run wall       # http://localhost:5859/
```

辅助脚本：

```bash
npm run build:map-data
npm run build:dxcc-centers
npm run rules:fetch
node scripts/fetch-wpx-prefixes.mjs
node scripts/n1mm-relay.mjs --help
```

### 版本与发布

- 遵循语义化版本：缺陷修复用 patch，新功能用 minor，不兼容变更用 major。
- 发布前更新 `package.json`，同步改动过的 CSS/i18n 资源 `?v=` 版本号，跑 `node --test`，并确认工作区干净。
- 提交到 `main` 后创建与 `package.json` 一致的 `vX.Y.Z` tag，发布 Release 说明，写清改动范围、验证结论和已知限制。
- 页面更新检查比对的是 `main` 上的 `package.json` 版本，不读 release tag；提升版本号前不要把 `main` 推到新版本。

### 许可

[MIT License](LICENSE)
