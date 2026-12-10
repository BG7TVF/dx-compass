#!/usr/bin/env bash
###############################################################################
#
#  DX-Compass - in-place updater, driven by the admin page (lib/update/apply.js)
#  and safe to run by hand.
#
#  It does the same job as bootstrap-gitee.sh for an EXISTING install, but with
#  machine-readable progress so the web page can follow along:
#
#    backup -> fetch -> reset -> install.sh (which restarts the service)
#
#  Contract with lib/update/apply.js (all via environment):
#    DXC_DIR        project / userDir root (required)
#    DXC_STATE_DIR  where phase/log/result files live, git-ignored (required)
#    DXC_BRANCH     branch to update to (default: main)
#    DXC_MODE       "system" or "user", only used for logging
#    DXC_ROLLBACK   commit to go back to instead of origin/<branch>
#
#  Progress files written by this script:
#    $DXC_STATE_DIR/phase    one line:  <phase>\t<epoch>\t<detail>
#    $DXC_STATE_DIR/update.log  full transcript (install.sh output included)
#    $DXC_STATE_DIR/result   one line:  ok|fail\t<epoch>\t<message>
#
#  IMPORTANT - this script must NOT run as a child of the Node-RED service it
#  restarts. systemd's default KillMode=control-group would kill it the moment
#  install.sh calls `systemctl restart dx-compass`, leaving the install half
#  done. apply.js therefore launches it through `systemd-run` so it lives in
#  its own transient unit, outside our cgroup.
#
###############################################################################

set -uo pipefail

DIR="${DXC_DIR:?DXC_DIR is required}"
STATE_DIR="${DXC_STATE_DIR:?DXC_STATE_DIR is required}"
BRANCH="${DXC_BRANCH:-main}"
MODE="${DXC_MODE:-user}"
ROLLBACK_TO="${DXC_ROLLBACK:-}"

LOG="${STATE_DIR}/update.log"
PHASE="${STATE_DIR}/phase"
RESULT="${STATE_DIR}/result"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"

mkdir -p "${STATE_DIR}" || exit 1

phase() {
    printf '%s\t%s\t%s\n' "$1" "$(date +%s)" "${2:-}" > "${PHASE}"
    printf '\n=== [%s] %s %s ===\n' "$(date -u +%FT%TZ)" "$1" "${2:-}" >> "${LOG}"
}

finish_fail() {
    printf 'fail\t%s\t%s\n' "$(date +%s)" "$1" > "${RESULT}"
    printf '[FAIL] %s\n' "$1" >> "${LOG}"
    exit 1
}

log_line() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" >> "${LOG}"; }

version_of() {
    sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$1" 2>/dev/null | head -n 1
}

phase prepare "mode=${MODE} branch=${BRANCH}"
log_line "updater started by $(id -un), pid $$"

command -v git >/dev/null 2>&1 || finish_fail "git-not-found"
command -v curl >/dev/null 2>&1 || finish_fail "curl-not-found"
[[ -d "${DIR}/.git" ]] || finish_fail "not-a-git-repo:${DIR}"

# --------------------------------------------------------------------------- #
# Record where we are, so the page can offer a rollback target later.
# --------------------------------------------------------------------------- #
FROM_COMMIT="$(git -C "${DIR}" rev-parse HEAD 2>/dev/null)" || finish_fail "unreadable-head"
FROM_VERSION="$(version_of "${DIR}/package.json")"
printf '%s\t%s\t%s\n' "${FROM_COMMIT}" "${FROM_VERSION}" "$(date +%s)" > "${STATE_DIR}/previous"

# --------------------------------------------------------------------------- #
# Backup: `git reset --hard` discards local edits to TRACKED files. For this
# deployment that means flow.json (changed by anyone who deployed from the
# editor) and flow_cred.json (QRZ credentials set in the editor) - losing the
# second one silently would be nasty, so anything dirty is copied out first.
# Runtime data (dxcompass.db, var/, .context/, .env) is untracked and untouched.
# --------------------------------------------------------------------------- #
phase backup
DIRTY="$(git -C "${DIR}" status --porcelain 2>/dev/null | awk '{print $NF}')"
BACKUP_DIR=""
if [[ -n "${DIRTY}" ]]; then
    BACKUP_DIR="${STATE_DIR}/backups/${STAMP}"
    mkdir -p "${BACKUP_DIR}"
    while IFS= read -r rel; do
        [[ -n "${rel}" && -f "${DIR}/${rel}" ]] || continue
        mkdir -p "${BACKUP_DIR}/$(dirname "${rel}")"
        cp -p "${DIR}/${rel}" "${BACKUP_DIR}/${rel}" 2>/dev/null \
            && log_line "backed up ${rel}" || log_line "WARN could not back up ${rel}"
    done <<< "${DIRTY}"
    log_line "local changes saved to ${BACKUP_DIR} (reset will overwrite them)"
else
    log_line "working tree clean, nothing to back up"
fi

# --------------------------------------------------------------------------- #
# Fetch
# --------------------------------------------------------------------------- #
if [[ -n "${ROLLBACK_TO}" ]]; then
    phase fetch "rollback ${ROLLBACK_TO}"
    TARGET="${ROLLBACK_TO}"
    if ! git -C "${DIR}" cat-file -e "${TARGET}^{commit}" 2>/dev/null; then
        # Installs come from a --depth 1 clone, so the previous release is often
        # not in the object store yet. Deepen until the target shows up.
        for depth in 20 100 500; do
            log_line "target commit missing - deepening history to ${depth}"
            git -C "${DIR}" fetch --shallow-exclude="${TARGET}" origin "${BRANCH}" >> "${LOG}" 2>&1 \
                || git -C "${DIR}" fetch --depth "${depth}" origin "${BRANCH}" >> "${LOG}" 2>&1 \
                || true
            git -C "${DIR}" cat-file -e "${TARGET}^{commit}" 2>/dev/null && break
        done
    fi
    git -C "${DIR}" cat-file -e "${TARGET}^{commit}" 2>/dev/null \
        || finish_fail "rollback-commit-unavailable:${TARGET}"
else
    phase fetch "origin/${BRANCH}"
    git -C "${DIR}" fetch --depth 1 origin "${BRANCH}" >> "${LOG}" 2>&1 \
        || finish_fail "fetch-failed"
    TARGET="origin/${BRANCH}"
fi

# --------------------------------------------------------------------------- #
# Reset + install
# --------------------------------------------------------------------------- #
phase reset "${TARGET}"
git -C "${DIR}" reset --hard "${TARGET}" >> "${LOG}" 2>&1 || finish_fail "reset-failed"
log_line "now at $(git -C "${DIR}" rev-parse HEAD) / version $(version_of "${DIR}/package.json")"

[[ -f "${DIR}/install.sh" ]] || finish_fail "install.sh-missing"
phase install
# install.sh ends with `systemctl restart dx-compass`, i.e. it restarts the app
# that started us. Everything after this line runs in the transient unit.
bash "${DIR}/install.sh" >> "${LOG}" 2>&1
INSTALL_RC=$?
if [[ ${INSTALL_RC} -ne 0 ]]; then
    finish_fail "install.sh-exit-${INSTALL_RC}"
fi

phase verify
sleep 2
printf 'ok\t%s\t%s\n' "$(date +%s)" "$(version_of "${DIR}/package.json")" > "${RESULT}"
log_line "update finished -> $(version_of "${DIR}/package.json")"
[[ -n "${BACKUP_DIR}" ]] && log_line "pre-update copies of local changes: ${BACKUP_DIR}"
exit 0
