#!/usr/bin/env bash
###############################################################################
#
#  DX-Compass - One-click installer for Ubuntu 22.04 / 24.04 (Debian-family)
#
#  This installer is designed to COEXIST with an already running
#  Node-Red-Contesting-Dashboard (or any other Node-RED) instance:
#
#    * Separate userDir   -> own flows, nodes, context (never touches ~/.node-red)
#    * Separate port      -> 5758 (never touches 1880)
#    * Separate service   -> "dx-compass" (never touches "nodered")
#    * Local node_modules -> dependencies installed inside this folder only
#
#  Usage:
#     1) Copy the whole DX-Compass folder to the server, e.g. /opt/dx-compass
#     2) cd /opt/dx-compass
#     3) sudo bash install.sh
#
#  Re-running this script is safe (idempotent).
#
###############################################################################

set -euo pipefail

# 页面内更新由 scripts/apply-update.sh 通过 systemd-run 启动本脚本。transient unit
# 不会继承调用方的 HOME（systemd 只给带 User= 的 unit 设 $HOME），而 set -u 下
# 任何一个 ${HOME} 都会让安装在做完 git reset、还没装依赖时直接退出——页面第一次
# 点击就是这样失败的。缺 HOME 时按当前用户补一个，别让升级路径依赖调用环境。
if [[ -z "${HOME:-}" ]]; then
    HOME="$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6)"
    [[ -n "${HOME}" ]] || HOME="/root"
    export HOME
fi

# --------------------------------------------------------------------------- #
# Constants
# --------------------------------------------------------------------------- #
APP_NAME="dx-compass"
APP_PORT="5758"
WALL_PORT="${BIGSCREEN_PORT:-5859}"
WALL_SERVICE_NAME="${APP_NAME}-wall"
SERVICE_NAME="dx-compass"
REQUIRED_NODE_MAJOR=18
# 上界同样重要：node-red 3.1 的致命错误处理器调用 util.log()，而 Node.js 23 已把
# 该 API 移除。于是启动期只要出现未捕获异常，处理器自己就抛
#   TypeError: util.log is not a function        (red.js:500)
# 进程以 status=7 退出并进入 Restart=on-failure 循环——现场只能看到这一行，
# 真正的原因被掩盖。实测 Node v24.22.0 上服务起不来，18–22 正常（util.log 仍在）。
# 所以 >22 不再"检测到就直接用"，默认先终止并给出处置办法。
MAX_NODE_MAJOR=22
NPM_MIRROR="https://registry.npmmirror.com"

node_major() { node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SETTINGS_FILE="${APP_DIR}/settings.js"
FLOW_FILE="${APP_DIR}/flow.json"
PACKAGE_FILE="${APP_DIR}/package.json"
RED_JS="${APP_DIR}/node_modules/node-red/red.js"
WALL_JS="${APP_DIR}/bigscreen/server.js"

# All steps (especially npm install) must run inside the app directory,
# regardless of where this script was invoked from (e.g. curl | sudo bash
# keeps the caller's cwd, which would make npm look for ~/package.json).
cd "${APP_DIR}"

# --------------------------------------------------------------------------- #
# Output helpers (ASCII only to avoid locale/codepage issues)
# --------------------------------------------------------------------------- #
_c_reset='\033[0m'; _c_blue='\033[1;34m'; _c_green='\033[1;32m'
_c_yellow='\033[1;33m'; _c_red='\033[1;31m'
info()  { echo -e "${_c_blue}[INFO]${_c_reset}  $*"; }
ok()    { echo -e "${_c_green}[ OK ]${_c_reset}  $*"; }
warn()  { echo -e "${_c_yellow}[WARN]${_c_reset}  $*"; }
err()   { echo -e "${_c_red}[FAIL]${_c_reset}  $*" >&2; }
die()   { err "$*"; exit 1; }

# --------------------------------------------------------------------------- #
# apt lock handling
#   Ubuntu runs apt-daily / unattended-upgrades in the background and they grab
#   the dpkg locks. Installing without waiting for them aborts with
#   "Could not get lock /var/lib/dpkg/lock-frontend". Before any apt-get below
#   we stop those upgraders and wait until the locks are actually released.
#
#   dpkg/apt take POSIX (fcntl) record locks, which has three consequences:
#     * a leftover lock *file* blocks nothing - only a live holder does, so we
#       never delete lock files (that would risk corrupting dpkg's state);
#     * flock(1)/flock(3) live in a different lock namespace and cannot see
#       them at all, so probing with flock always reports "free";
#     * `fuser` (psmisc) is NOT installed on a minimal Ubuntu server, and the
#       previous pgrep-by-name fallback only recognised processes literally
#       named apt/apt-get/dpkg - so it printed "lock free" while the lock was
#       still held, and the following apt-get failed or stalled silently.
#   /proc/locks is the kernel's authoritative list of held locks (one read, no
#   extra package), so match the lock files' inodes against it instead.
# --------------------------------------------------------------------------- #
APT_LOCK_FILES=(/var/lib/dpkg/lock-frontend /var/lib/dpkg/lock /var/lib/apt/lists/lock)
# Seconds to wait for the locks before giving up (override: DX_APT_LOCK_WAIT).
# The same value is handed to apt as DPkg::Lock::Timeout, so even a holder this
# check cannot see can never block the installer forever.
APT_LOCK_WAIT="${DX_APT_LOCK_WAIT:-180}"

# Prints "pid(comm) ..." for every process holding an apt/dpkg lock, else "".
apt_lock_holders() {
    [[ -r /proc/locks ]] || return 0
    local lock_table f ino lpid dev out=""
    lock_table="$(cat /proc/locks 2>/dev/null)" || return 0
    for f in "${APT_LOCK_FILES[@]}"; do
        [[ -e "${f}" ]] || continue
        ino="$(stat -c '%i' "${f}" 2>/dev/null)" || continue
        while read -r _id _type _mode _access lpid dev _start _end; do
            [[ ${dev:-} == *:* ]] || continue
            [[ ${dev##*:} == "${ino}" ]] || continue
            [[ ${lpid} =~ ^[0-9]+$ ]] || continue
            out+="${lpid}($(tr -d '\n' < "/proc/${lpid}/comm" 2>/dev/null || echo '?')) "
        done <<<"${lock_table}"
    done
    printf '%s' "${out% }"
}

wait_for_apt_lock() {
    [[ ${EUID} -eq 0 ]] || return 0
    # Stop the background upgraders, but never block here: an unattended-upgrade
    # that is mid-transaction can take minutes to stop, and systemctl would sit
    # silently until then. The loop below waits for the lock itself instead.
    for svc in apt-daily.timer apt-daily-upgrade.timer \
               apt-daily.service apt-daily-upgrade.service \
               unattended-upgrades.service; do
        systemctl stop --no-block "${svc}" 2>/dev/null || true
    done
    local waited=0 holders
    holders="$(apt_lock_holders)"
    if [[ -n "${holders}" ]]; then
        info "Package manager lock is held by ${holders}"
        while [[ -n "${holders}" ]]; do
            sleep 5
            waited=$((waited + 5))
            holders="$(apt_lock_holders)"
            [[ -n "${holders}" ]] || break
            if [[ ${waited} -ge ${APT_LOCK_WAIT} ]]; then
                warn "Package lock still held after ${waited}s by ${holders} (another install/upgrade is running)."
                echo "    Wait for it to finish, or abort it, then re-run this installer:"
                echo "      sudo systemctl stop --no-block apt-daily apt-daily-upgrade unattended-upgrades"
                echo "      sudo fuser -v /var/lib/dpkg/lock-frontend   # shows the holding pid (psmisc)"
                echo "      or re-run with a longer wait: sudo DX_APT_LOCK_WAIT=600 bash install.sh"
                die "The package manager is busy."
            fi
            info "Waiting for the package manager to release its lock (${waited}/${APT_LOCK_WAIT}s, held by ${holders}) ..."
        done
    fi
    ok "Package manager lock free"
}

# apt-get wrapper: non-interactive frontend plus a bounded lock wait, so apt
# itself reports "Waiting for cache lock: ... held by process N" (once a second,
# only with -q or less quiet - -qq hides it) and then fails instead of hanging.
apt_get() {
    ${SUDO} env DEBIAN_FRONTEND=noninteractive \
        apt-get -o DPkg::Lock::Timeout="${APT_LOCK_WAIT}" "$@"
}

# --------------------------------------------------------------------------- #
# Privilege / user handling
# --------------------------------------------------------------------------- #
if [[ ${EUID} -eq 0 ]]; then
    MODE="system"
    SUDO=""
else
    # Per-user install: no root privileges, no apt, no system service.
    # Everything runs from the current user's own directory and is managed
    # through systemctl --user.
    MODE="user"
    SUDO=""
fi
# The service runs as whoever runs this script (root under sudo). The app
# directory, database and git checkout then share one owner, so later
# `git pull` calls never trip git's "dubious ownership" guard.
RUN_USER="$(id -un)"
RUN_GROUP="$(id -gn "${RUN_USER}" 2>/dev/null || echo "${RUN_USER}")"

info "DX-Compass installer"
info "Install mode  : ${MODE}$([[ ${MODE} == "user" ]] && echo ' (systemctl --user, no root)')"
info "App directory : ${APP_DIR}"
info "Service user  : ${RUN_USER}"
info "Listen port   : ${APP_PORT}"
echo

# --------------------------------------------------------------------------- #
# 1. Sanity checks
# --------------------------------------------------------------------------- #
[[ -f "${PACKAGE_FILE}" ]]  || die "package.json not found in ${APP_DIR}"
[[ -f "${SETTINGS_FILE}" ]] || die "settings.js not found in ${APP_DIR}"
[[ -f "${FLOW_FILE}" ]]     || die "flow.json not found in ${APP_DIR}"

# Per-user installs must own the folder they are about to write into
# (node_modules, dxcompass.db, flow context files all live here).
if [[ ${MODE} == "user" && ! -w "${APP_DIR}" ]]; then
    die "${APP_DIR} is not writable by ${RUN_USER} (owner: $(stat -c '%U' "${APP_DIR}" 2>/dev/null || echo unknown)). Ask an administrator to run:  sudo chown -R ${RUN_USER}:${RUN_GROUP} ${APP_DIR}"
fi

if [[ ! -f /etc/os-release ]]; then
    warn "Cannot detect OS (/etc/os-release missing) - continuing anyway."
else
    # shellcheck disable=SC1091
    . /etc/os-release
    case "${ID:-}" in
        ubuntu|debian|linuxmint|pop)
            ok "Detected ${PRETTY_NAME:-$ID}" ;;
        *)
            warn "This script is intended for Ubuntu/Debian (detected: ${ID:-unknown}). Continuing, but apt steps may fail." ;;
    esac
fi

# --------------------------------------------------------------------------- #
# 1b. Node.js compatibility preflight
#     Runs before the (multi-minute) apt step so a doomed install aborts in
#     seconds. See MAX_NODE_MAJOR for why 23+ cannot host node-red 3.1.
# --------------------------------------------------------------------------- #
if command -v node >/dev/null 2>&1 && [[ "$(node_major)" -gt ${MAX_NODE_MAJOR} ]]; then
    if [[ "${DX_ALLOW_UNSUPPORTED_NODE:-0}" == "1" ]]; then
        warn "Node.js $(node -v) is newer than the tested range 18-${MAX_NODE_MAJOR} (continuing: DX_ALLOW_UNSUPPORTED_NODE=1)."
        warn "If the service crash-loops with 'TypeError: util.log is not a function', re-run on Node.js 20/22 LTS."
    else
        err "Node.js $(node -v) is too new for node-red 3.1: Node.js 23 removed util.log(), which node-red's fatal-error handler still calls."
        echo
        echo "    Symptom if you continue: dx-compass crash-loops with"
        echo "      TypeError: util.log is not a function      (node_modules/node-red/red.js:500)"
        echo "    and 'systemctl is-active dx-compass' never becomes active."
        echo
        echo "    Fix one of these, then re-run this installer:"
        echo "      1) switch this machine to Node.js 20/22 LTS:"
        echo "           curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -"
        echo "           sudo apt-get install -y nodejs"
        echo "      2) or install Node.js 20/22 via nvm/fnm and put it first in PATH"
        echo "      3) or force the install anyway:"
        echo "           sudo DX_ALLOW_UNSUPPORTED_NODE=1 bash install.sh"
        die "Unsupported Node.js version ($(node -v))."
    fi
fi
if command -v node >/dev/null 2>&1 && [[ "$(node_major)" -ge ${REQUIRED_NODE_MAJOR} && "$(node_major)" -le ${MAX_NODE_MAJOR} ]]; then
    ok "Node.js $(node -v) is within the supported range (${REQUIRED_NODE_MAJOR}-${MAX_NODE_MAJOR})"
fi

# Port 5758 must be free (unless it is already our own service)
if command -v ss >/dev/null 2>&1 && ss -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]${APP_PORT}$"; then
    # `systemctl list-units` prints indented rows (and marks failed units with
    # "*"), so anchoring the unit name to the start of the line never matched
    # and a healthy re-install aborted here. Ask systemd directly instead.
    if systemctl list-unit-files --type=service 2>/dev/null | awk '{print $1}' | grep -qx "${SERVICE_NAME}.service" \
        || systemctl is-active --quiet "${SERVICE_NAME}.service" 2>/dev/null; then
        warn "Port ${APP_PORT} is in use by the existing ${SERVICE_NAME} service - it will be restarted."
    else
        ss -ltnp 2>/dev/null | grep -E "[:.]${APP_PORT}\b" | sed 's/^/    /' || true
        die "Port ${APP_PORT} is already in use by another program. Free it or edit uiPort in settings.js."
    fi
fi

# Explicitly report that any pre-existing Node-RED will NOT be touched
for existing in nodered node-red; do
    if systemctl list-unit-files --type=service 2>/dev/null | awk '{print $1}' | grep -qx "${existing}.service"; then
        state="$(systemctl is-active "${existing}.service" 2>/dev/null || true)"
        warn "Existing service '${existing}.service' (${state}) detected - it will be left completely untouched."
    fi
done
if [[ -d "${HOME}/.node-red" ]]; then
    warn "Existing ~/.node-red directory detected - DX-Compass does not use it and will not modify it."
fi

# --------------------------------------------------------------------------- #
# 1b. Disk space preflight (npm install needs room; fail clearly instead of
#     producing cryptic ENOSPC / apt "write (28: No space left on device)")
# --------------------------------------------------------------------------- #
MIN_FREE_KB=$((500 * 1024))   # require at least ~500 MB free on target fs
FREE_KB="$(df -Pk "${APP_DIR}" | awk 'NR==2 {print $4}')"
if [[ -z "${FREE_KB}" || "${FREE_KB}" -lt ${MIN_FREE_KB} ]]; then
    free_mb="$(( ${FREE_KB:-0} / 1024 ))"
    need_mb="$(( MIN_FREE_KB / 1024 ))"
    echo
    err "Not enough disk space: only ${free_mb} MB free on the filesystem of ${APP_DIR}; need ${need_mb} MB."
    echo
    echo "Current disk usage:"
    df -h "${APP_DIR}" | sed 's/^/    /'
    echo
    echo "Common ways to free space (review before running):"
    echo "    sudo apt-get clean                       # clear cached .deb packages"
    echo "    sudo journalctl --vacuum-size=100M       # shrink systemd journal logs"
    echo "    sudo docker system prune -af             # if Docker is used (removes unused images)"
    echo "    npm cache clean --force                  # clear npm cache"
    echo "    sudo rm -rf /tmp/*                        # clear temp files"
    echo "    sudo du -xh / 2>/dev/null | sort -h | tail -n 20   # find biggest space users"
    echo
    die "Free at least ${need_mb} MB and re-run this installer."
fi
ok "Disk space OK ($(( FREE_KB / 1024 )) MB available)"

# --------------------------------------------------------------------------- #
# 2. System packages (build tools needed by the sqlite native module)
# --------------------------------------------------------------------------- #
info "Installing system packages (ca-certificates, curl, build tools, ffmpeg)..."
if [[ ${MODE} == "system" ]]; then
    wait_for_apt_lock
    # -q (not -qq): -qq also silences apt's own "Waiting for cache lock ..."
    # lines, which made a busy lock look like a frozen installer.
    apt_get update -q
    ok "Package lists updated, installing packages (this can take a few minutes)..."
    # ffmpeg 是 RTSP 摄像头唯一的取流手段：lib/cameras/ingest-rtsp.js 直接 spawn 它。
    apt_get install -y -q \
        ca-certificates curl gnupg iproute2 ffmpeg \
        build-essential python3 make g++
    ok "System packages ready"
else
    # Per-user mode cannot install packages; verify what npm needs instead.
    missing=()
    for tool in curl python3 make g++ cc; do
        command -v "${tool}" >/dev/null 2>&1 || missing+=("${tool}")
    done
    if [[ ${#missing[@]} -gt 0 ]]; then
        warn "Per-user mode: missing build tools (${missing[*]})."
        warn "If the sqlite3 native module is not prebuilt for your Node.js,"
        warn "npm install will fail. Ask an administrator to run:"
        warn "  sudo apt-get install -y build-essential python3 make g++"
    else
        ok "Build tools present"
    fi
    if command -v ffmpeg >/dev/null 2>&1; then
        ok "ffmpeg present (RTSP cameras can be pulled)"
    else
        warn "ffmpeg not found: RTSP cameras will fall back to HTTP JPEG snapshots."
        warn "Ask an administrator to run: sudo apt-get install -y ffmpeg"
    fi
fi

# --------------------------------------------------------------------------- #
# 3. Node.js (>= 18) - use existing one if present, apt next, NodeSource last
#    (the 23+ upper bound was already enforced by the preflight in 1b)
# --------------------------------------------------------------------------- #
if command -v node >/dev/null 2>&1 && [[ "$(node_major)" -ge ${REQUIRED_NODE_MAJOR} ]]; then
    ok "Node.js $(node -v) already installed - using it"
elif [[ ${MODE} == "system" ]]; then
    # Ubuntu 22.04 only ships nodejs 12.x, and its `npm` pulls in a distro
    # nodejs that conflicts with the NodeSource package. Installing that distro
    # pair can leave dpkg half-configured, which then makes the NodeSource
    # install abort with "Sub-process /usr/bin/dpkg returned an error code (1)".
    # So: skip the distro package, repair any interrupted dpkg state, purge
    # leftover nodejs/npm one-by-one, then install the LTS from NodeSource.
    info "Node.js >= ${REQUIRED_NODE_MAJOR} not found. Installing Node.js 20 LTS from NodeSource..."
    wait_for_apt_lock
    ${SUDO} dpkg --configure -a >/dev/null 2>&1 || true
    apt_get -f -y install >/dev/null 2>&1 || true
    for pkg in nodejs npm libnode-dev libnode72; do
        apt_get remove -y --purge "${pkg}" >/dev/null 2>&1 || true
    done
    curl -fsSL "https://deb.nodesource.com/setup_20.x" \
        | ${SUDO} env DEBIAN_FRONTEND=noninteractive bash - >/dev/null
    apt_get install -y nodejs >/dev/null
else
    warn "Node.js >= ${REQUIRED_NODE_MAJOR} not found (per-user mode cannot install it)."
fi

if ! command -v node >/dev/null 2>&1 || [[ "$(node_major)" -lt ${REQUIRED_NODE_MAJOR} ]]; then
    if [[ ${MODE} == "user" ]]; then
        die "Node.js >= ${REQUIRED_NODE_MAJOR} is required. Install it in your home directory with nvm/fnm, or ask an administrator, then re-run this installer."
    fi
    die "Node.js installation failed. On the server repair dpkg then re-run:  sudo dpkg --configure -a && sudo apt-get -f install"
fi
ok "Node.js $(node -v), npm $(npm -v)"
NODE_BIN="$(command -v node)"

# --------------------------------------------------------------------------- #
# 4. npm dependencies (local node_modules inside the app folder)
# --------------------------------------------------------------------------- #
info "Installing npm dependencies locally (this can take a few minutes)..."
if [[ ${MODE} == "system" ]]; then
    # Repairs ownership left by older installs (which used a dedicated
    # 'dxcompass' service user): the whole folder belongs to the account
    # running this script, so plain `git pull` keeps working.
    info "Making ${RUN_USER} the owner of the application folder..."
    ${SUDO} chown -R "${RUN_USER}:${RUN_GROUP}" "${APP_DIR}"
fi
NPM_ARGS=(install --omit=dev --no-audit --no-fund)
if ! npm "${NPM_ARGS[@]}" ; then
    warn "Default npm registry failed, retrying with mirror ${NPM_MIRROR} ..."
    # The npmmirror registry only mirrors npm packages. Native module
    # downloads need their own mirrors or the sqlite3 build keeps failing
    # on slow international links:
    #   - node-gyp header tarball  -> dist-url (npmmirror node mirror)
    #   - prebuilt native binaries -> <pkg>_binary_host_mirror
    # Newer Node versions are unknown to sqlite3's bundled prebuild-install
    # ("N-API version undefined"), so the source build with mirrored headers
    # is the path that actually has to work.
    env \
        npm_config_dist_url="https://npmmirror.com/mirrors/node" \
        npm_config_disturl="https://npmmirror.com/mirrors/node" \
        npm_config_sqlite3_binary_host_mirror="https://npmmirror.com/mirrors/sqlite3/" \
        npm_config_fetch_retries=5 \
        npm_config_fetch_retry_maxtimeout=120000 \
        npm "${NPM_ARGS[@]}" --registry="${NPM_MIRROR}"
fi
[[ -f "${RED_JS}" ]] || die "node-red binary not found after npm install (${RED_JS})."

# The sqlite3 native module is the only compile-at-install dependency and the
# historical failure point - make sure it really loads before continuing.
info "Verifying the sqlite3 native module loads ..."
"${NODE_BIN}" -e "require('sqlite3');" \
    || die "sqlite3 native module failed to load. Check that python3/make/g++ are installed and review the npm output above."
ok "npm dependencies installed"

# --------------------------------------------------------------------------- #
# 5b. SQLite database preflight (defense in depth against the two historical
#     DB failure modes:
#       - sqlitedb mode lacking CREATE -> permanent 'failed to open' when the
#         db file was missing (flow.json must keep mode RWC)
#       - init-flow msg.topic clobbering -> CREATE TABLE never executed, so a
#         freshly rebuilt db had no 'spots' table and every query failed
#     Creating the file and both table schemas here makes both harmless.)
# --------------------------------------------------------------------------- #
if ! grep -q '"mode"[[:space:]]*:[[:space:]]*"RWC"' "${FLOW_FILE}"; then
    warn "flow.json sqlitedb mode is not RWC - a missing db file would permanently break the database. Restore \"mode\": \"RWC\" in the sqlitedb config node."
fi

info "Pre-initializing SQLite database schema (spots, recording_spots) ..."
# Runs as the installing account, which is also the service account, so the
# db file is created with the right ownership. require('sqlite3') resolves
# to the local node_modules installed above.
"${NODE_BIN}" <<'DBEOF'
const sqlite3 = require('sqlite3');
const run = (db, sql) => new Promise((res, rej) => db.run(sql, e => e ? rej(e) : res()));
const all = (db, sql) => new Promise((res, rej) => db.all(sql, (e, r) => e ? rej(e) : res(r)));
(async () => {
    const db = new sqlite3.Database('dxcompass.db');
    await run(db, `CREATE TABLE IF NOT EXISTS spots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    spot_id INTEGER UNIQUE,
    timestamp TEXT NOT NULL,
    monitored_call TEXT NOT NULL,
    de TEXT NOT NULL,
    freq REAL,
    spot_call TEXT NOT NULL,
    comment TEXT,
    spot_time TEXT,
    mode TEXT,
    signal TEXT,
    snr REAL,
    lat REAL,
    lon REAL,
    distance_km REAL,
    distance_miles REAL,
    band TEXT,
    dx_lat REAL,
    dx_lon REAL
)`);
    await run(db, `CREATE TABLE IF NOT EXISTS recording_spots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date TEXT,
    time TEXT,
    call TEXT,
    de TEXT,
    band TEXT,
    freq REAL,
    mode TEXT,
    detail TEXT,
    snr INTEGER,
    signal TEXT,
    distance_km INTEGER,
    comment TEXT
)`);
    // Databases created by very old versions may lack the spot_id column.
    const rows = await all(db, "SELECT COUNT(*) AS c FROM pragma_table_info('spots') WHERE name='spot_id'");
    if (rows[0].c === 0) {
        await run(db, "ALTER TABLE spots ADD COLUMN spot_id INTEGER");
    }
    await new Promise((res, rej) => db.close(e => e ? rej(e) : res()));
})().catch(e => { console.error(e && e.message || e); process.exit(1); });
DBEOF
[[ -f "${APP_DIR}/dxcompass.db" ]] || die "Database preflight failed: ${APP_DIR}/dxcompass.db was not created."
ok "Database schema ready (dxcompass.db)"

# --------------------------------------------------------------------------- #
# 6. systemd service (fully isolated from any other Node-RED instance)
# --------------------------------------------------------------------------- #
UNIT_FILE="/etc/systemd/system/${SERVICE_NAME}.service"
if [[ ${MODE} == "user" ]]; then
    UNIT_DIR="${HOME}/.config/systemd/user"
    UNIT_FILE="${UNIT_DIR}/${SERVICE_NAME}.service"
    mkdir -p "${UNIT_DIR}"
fi
info "Writing systemd unit ${UNIT_FILE} ..."
WANTED_BY="multi-user.target"
if [[ ${MODE} == "user" ]]; then
    WANTED_BY="default.target"
fi
${SUDO} tee "${UNIT_FILE}" >/dev/null <<EOF
[Unit]
Description=DX-Compass - Multi-callsign DX Spot Monitor (Node-RED, port ${APP_PORT})
Documentation=https://github.com/
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${RUN_USER}
Group=${RUN_GROUP}
WorkingDirectory=${APP_DIR}
Environment=NODE_ENV=production
Environment=NODE_OPTIONS=--max-old-space-size=256
# 提醒：本项目按自有网络内自用开发，程序不做网络拦截；如无必要请勿公网暴露。
ExecStart=${NODE_BIN} ${RED_JS} -u ${APP_DIR} -s ${SETTINGS_FILE}
Restart=on-failure
RestartSec=5
StandardOutput=journal
StandardError=journal
SyslogIdentifier=${SERVICE_NAME}

[Install]
WantedBy=${WANTED_BY}
EOF
ok "systemd unit installed"

# --------------------------------------------------------------------------- #
# 7. Enable and start
# --------------------------------------------------------------------------- #
if [[ ${MODE} == "user" ]]; then
    CTL="systemctl --user"
    LOG_CMD="journalctl --user -u ${SERVICE_NAME} -f"
    # Keep the user service alive after the last session closes.
    if command -v loginctl >/dev/null 2>&1; then
        loginctl enable-linger "${RUN_USER}" >/dev/null 2>&1 \
            || warn "Could not enable lingering - the service stops on logout. Ask an administrator: sudo loginctl enable-linger ${RUN_USER}"
    fi
else
    CTL="systemctl"
    LOG_CMD="journalctl -u ${SERVICE_NAME} -f"
fi
info "Enabling and starting ${SERVICE_NAME} ..."
${SUDO} ${CTL} daemon-reload
${SUDO} ${CTL} enable "${SERVICE_NAME}.service" >/dev/null 2>&1
${SUDO} ${CTL} restart "${SERVICE_NAME}.service"

# Wait for the port to come up (max ~20 s)
info "Waiting for DX-Compass to start ..."
for i in $(seq 1 20); do
    if command -v ss >/dev/null 2>&1 && ss -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]${APP_PORT}$"; then
        break
    fi
    sleep 1
done

PRIMARY_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
PRIMARY_IP="${PRIMARY_IP:-<server-ip>}"

echo
if ${SUDO} ${CTL} is-active --quiet "${SERVICE_NAME}.service"; then
    ok "DX-Compass is RUNNING"
else
    err "DX-Compass service is not active. Show logs with:  ${LOG_CMD}"
    # "Not active" alone sent people guessing (the real error was hidden in the
    # journal, e.g. "TypeError: util.log is not a function" on Node.js 24).
    # Print the last lines here so the cause is on screen immediately.
    echo
    echo "Last ${SERVICE_NAME} log lines:"
    if [[ ${MODE} == "user" ]]; then
        ${SUDO} journalctl --user -u "${SERVICE_NAME}" -n 20 --no-pager 2>/dev/null | sed 's/^/    /' || true
    else
        ${SUDO} journalctl -u "${SERVICE_NAME}" -n 20 --no-pager 2>/dev/null | sed 's/^/    /' || true
    fi
    exit 1
fi

if command -v ss >/dev/null 2>&1 && ss -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]${APP_PORT}$"; then
    ok "Listening on port ${APP_PORT}"
else
    warn "Port ${APP_PORT} not detected yet - give it a few more seconds."
fi

# Database health check: /api/spots used to HANG when the db file/table was
# broken, while the port and live websocket kept working - probe it directly.
info "Verifying the database API (/api/spots) responds ..."
api_ok=0
for i in $(seq 1 6); do
    if curl -fsS --max-time 8 "http://127.0.0.1:${APP_PORT}/api/spots?limit=1" >/dev/null 2>&1; then
        api_ok=1
        break
    fi
    sleep 3
done
if [[ ${api_ok} -eq 1 ]]; then
    ok "Database API responding"
else
    warn "/api/spots did not respond - the database layer may be broken. Check: ${LOG_CMD}"
fi

# --------------------------------------------------------------------------- #
# 7b. Read-only wall display service (port 5859)
#     The wall is a separate process, so the Node-RED unit alone leaves 5859
#     closed - visiting http://<server-ip>:5859/ would just be "connection
#     refused". Deploy it as its own unit that starts after Node-RED.
# --------------------------------------------------------------------------- #
if [[ -f "${WALL_JS}" ]]; then
    WALL_UNIT_FILE="/etc/systemd/system/${WALL_SERVICE_NAME}.service"
    if [[ ${MODE} == "user" ]]; then
        WALL_UNIT_FILE="${HOME}/.config/systemd/user/${WALL_SERVICE_NAME}.service"
        WALL_LOG_CMD="journalctl --user -u ${WALL_SERVICE_NAME} -f"
    else
        WALL_LOG_CMD="journalctl -u ${WALL_SERVICE_NAME} -f"
    fi
    info "Writing systemd unit ${WALL_UNIT_FILE} ..."
    ${SUDO} tee "${WALL_UNIT_FILE}" >/dev/null <<EOF
[Unit]
Description=DX-Compass - Read-only wall display (port ${WALL_PORT})
Documentation=https://github.com/
After=network-online.target ${SERVICE_NAME}.service
Wants=network-online.target ${SERVICE_NAME}.service

[Service]
Type=simple
User=${RUN_USER}
Group=${RUN_GROUP}
WorkingDirectory=${APP_DIR}
Environment=NODE_ENV=production
# 提醒：只读大屏与主服务一样不拦截访问；如无必要请勿把端口映射到公网。
Environment=BIGSCREEN_PORT=${WALL_PORT}
Environment=BIGSCREEN_UPSTREAM=http://127.0.0.1:${APP_PORT}
ExecStart=${NODE_BIN} ${WALL_JS}
Restart=on-failure
RestartSec=5
StandardOutput=journal
StandardError=journal
SyslogIdentifier=${WALL_SERVICE_NAME}

[Install]
WantedBy=${WANTED_BY}
EOF
    ${SUDO} ${CTL} daemon-reload
    ${SUDO} ${CTL} enable "${WALL_SERVICE_NAME}.service" >/dev/null 2>&1
    ${SUDO} ${CTL} restart "${WALL_SERVICE_NAME}.service"

    wall_ok=0
    for i in $(seq 1 10); do
        if curl -fsS --max-time 5 "http://127.0.0.1:${WALL_PORT}/" >/dev/null 2>&1; then
            wall_ok=1
            break
        fi
        sleep 1
    done
    if [[ ${wall_ok} -eq 1 ]]; then
        ok "Wall display running on port ${WALL_PORT}"
    else
        warn "Wall display did not answer on port ${WALL_PORT}. Check: ${WALL_LOG_CMD}"
    fi

    # Open the read-only wall port locally when ufw is enforcing rules.
    # This is for the operator's own LAN only; never forward it on the router
    # or open it in a cloud security group.
    if [[ ${MODE} == "system" ]] && command -v ufw >/dev/null 2>&1 \
        && ${SUDO} ufw status 2>/dev/null | grep -q 'Status: active'; then
        ${SUDO} ufw allow "${WALL_PORT}/tcp" >/dev/null 2>&1 \
            && ok "ufw: allowed tcp ${WALL_PORT}"
    fi
else
    warn "bigscreen/server.js not found - skipping the read-only wall display service."
fi

echo
echo "------------------------------------------------------------------------"
echo -e "${_c_green}  DX-Compass installed successfully${_c_reset}"
echo "------------------------------------------------------------------------"
echo "  Dashboard      : http://${PRIMARY_IP}:${APP_PORT}/"
echo "  Node-RED editor: http://${PRIMARY_IP}:${APP_PORT}/red"
echo "  Wall display   : http://${PRIMARY_IP}:${WALL_PORT}/   (read-only, own service)"
echo ""
echo "  DEPLOYMENT BOUNDARY / 部署边界（仅提醒，不拦截）"
echo "    This project is meant for the operator's own machine or a trusted LAN."
echo "    It does not block or detect public/cloud deployments; where you run it"
echo "    is your decision. Public exposure is discouraged: any device miscontrol,"
echo "    data exposure or legal issue remains the operator's responsibility."
echo "    本项目按自有网络内自用开发，程序不拦截也不判断部署环境；建议不要公网暴露。"
echo "    公网/云服务器部署的后果由使用者自行承担，与项目及开发者无关。"
echo ""
echo "  Manage the service${MODE:+ (${MODE} mode)}:"
if [[ ${MODE} == "user" ]]; then
    echo "    systemctl --user status  ${SERVICE_NAME}"
    echo "    systemctl --user restart ${SERVICE_NAME}"
    echo "    systemctl --user stop    ${SERVICE_NAME}"
else
    echo "    sudo systemctl status  ${SERVICE_NAME}"
    echo "    sudo systemctl restart ${SERVICE_NAME}"
    echo "    sudo systemctl stop    ${SERVICE_NAME}"
fi
echo "    ${LOG_CMD}"
echo ""
echo "  Wall display service:"
if [[ ${MODE} == "user" ]]; then
    echo "    systemctl --user restart ${WALL_SERVICE_NAME}"
    echo "    journalctl --user -u ${WALL_SERVICE_NAME} -f"
else
    echo "    sudo systemctl restart ${WALL_SERVICE_NAME}"
    echo "    sudo journalctl -u ${WALL_SERVICE_NAME} -f"
fi
echo "    (never open ${WALL_PORT} or ${APP_PORT} to the public internet)"
echo ""
echo "  Administrator sign-in (Settings/Devices writes):"
echo "    cd ${APP_DIR} && npm run auth:set"
echo "    Password hash is stored in var/auth.json (not in git)."
echo ""
echo "  Coexistence: an existing Node-RED (e.g. port 1880 / nodered service)"
echo "  and ~/.node-red were not modified. Both instances run independently."
echo "------------------------------------------------------------------------"
