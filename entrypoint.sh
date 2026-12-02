#!/bin/bash
set -e

echo "[axiom] Starting entrypoint..."
boot_start=$(date +%s)

# Ensure data directories exist
mkdir -p /data/db /data/config /data/memory/daily /data/skills /data/skills_agent /data/npm-global /workspace

# ---------------------------------------------------------------------------
# Seed / auto-update built-in agent skills
#   - If a skill is not installed yet → seed from image defaults.
#   - If an installed skill has a lower `version:` (frontmatter) than the
#     shipped default → back up the installed copy and update in place.
#   - If the installed SKILL.md has `managed: false` → never touch, the user
#     has taken ownership of it.
# Skills ship with the image under /app/skills_agent_defaults/
# ---------------------------------------------------------------------------

# Extract a frontmatter value (e.g. version, managed) from a SKILL.md file.
# Only reads the leading YAML block between the first two `---` lines.
# Prints the value (trimmed, unquoted) or nothing if key/file is absent.
read_skill_frontmatter() {
    local file="$1"
    local key="$2"
    [ -f "$file" ] || return 0
    awk -v key="$key" '
        NR == 1 && $0 != "---" { exit }
        NR == 1 { in_fm = 1; next }
        in_fm && $0 == "---" { exit }
        in_fm {
            # match "key: value" at start of line, case-sensitive
            if (match($0, "^[[:space:]]*" key "[[:space:]]*:[[:space:]]*")) {
                val = substr($0, RSTART + RLENGTH)
                # strip surrounding quotes and trailing whitespace/comments
                sub(/[[:space:]]*(#.*)?$/, "", val)
                sub(/^"/, "", val); sub(/"$/, "", val)
                sub(/^'\''/, "", val); sub(/'\''$/, "", val)
                print val
                exit
            }
        }
    ' "$file"
}

# Returns 0 if $1 is strictly newer than $2 in semver-ish sort order.
# Missing/empty version is treated as 0.0.0 so any real version wins over it.
skill_version_newer() {
    local a="${1:-0.0.0}"
    local b="${2:-0.0.0}"
    [ "$a" = "$b" ] && return 1
    local top
    top=$(printf '%s\n%s\n' "$a" "$b" | sort -V | tail -n1)
    [ "$top" = "$a" ]
}

if [ -d /app/skills_agent_defaults ]; then
    backup_root="/data/skills_agent/.backups"
    for skill_dir in /app/skills_agent_defaults/*/; do
        skill_name=$(basename "$skill_dir")
        target="/data/skills_agent/$skill_name"
        default_skill_md="$skill_dir/SKILL.md"

        if [ ! -d "$target" ]; then
            cp -r "$skill_dir" "$target"
            echo "[axiom] Seeded agent skill: $skill_name"
            continue
        fi

        installed_skill_md="$target/SKILL.md"
        managed=$(read_skill_frontmatter "$installed_skill_md" managed)
        if [ "$managed" = "false" ]; then
            echo "[axiom] Skill '$skill_name' is user-managed (managed: false) — skipping auto-update."
            continue
        fi

        default_version=$(read_skill_frontmatter "$default_skill_md" version)
        installed_version=$(read_skill_frontmatter "$installed_skill_md" version)

        if skill_version_newer "$default_version" "$installed_version"; then
            mkdir -p "$backup_root"
            ts=$(date +%Y%m%d-%H%M%S)
            backup_path="$backup_root/${skill_name}-v${installed_version:-unknown}-${ts}"
            cp -r "$target" "$backup_path"
            rm -rf "$target"
            cp -r "$skill_dir" "$target"
            echo "[axiom] Updated agent skill: $skill_name ${installed_version:-<none>} → $default_version (backup: $backup_path)"
        fi
    done
fi

# ---------------------------------------------------------------------------
# Seed persona files for multi-persona agents (only if not already present)
# Persona seed files ship with the image under /app/agents-seed/<agentId>/
# Target: /data/agents/<agentId>/
# ---------------------------------------------------------------------------
mkdir -p /data/agents
if [ -d /app/agents-seed ]; then
    for agent_dir in /app/agents-seed/*/; do
        agent_id=$(basename "$agent_dir")
        target="/data/agents/$agent_id"
        if [ ! -d "$target" ]; then
            cp -r "$agent_dir" "$target"
            echo "[axiom] Seeded persona files: $agent_id"
        else
            # Copy only files that don't exist yet (never overwrite user edits)
            for src_file in "$agent_dir"*; do
                [ -f "$src_file" ] || continue
                filename=$(basename "$src_file")
                if [ ! -f "$target/$filename" ]; then
                    cp "$src_file" "$target/$filename"
                    echo "[axiom] Seeded persona file: $agent_id/$filename"
                fi
            done
        fi
    done
fi

echo "[axiom] [boot] seeding phase took $(( $(date +%s) - boot_start ))s"

# Fix ownership on first run or after migration from root user
if [ "$(stat -c '%u' /workspace)" = "0" ]; then
    echo "[axiom] Migrating workspace ownership to agent user..."
    chown -R agent:agent /workspace
fi

if [ "$(stat -c '%u' /data)" = "0" ]; then
    echo "[axiom] Migrating data ownership to agent user..."
    chown -R agent:agent /data
fi

# Always ensure /data/config is owned by agent (may have been created by root)
chown -R agent:agent /data/config 2>/dev/null || true

# Set up home defaults if missing (volume overlays image content on first run)
if [ ! -f /workspace/.bashrc ]; then
    cp /etc/skel/.bashrc /workspace/.bashrc
    chown agent:agent /workspace/.bashrc
fi

if [ ! -d /workspace/.ssh ]; then
    gosu agent mkdir -p -m 700 /workspace/.ssh
fi

# ---------------------------------------------------------------------------
# Restore packages from previous container runs
#   /data/agent-packages.txt — auto-tracked by the DPkg::Post-Invoke hook in
#                              track-packages.sh (agent installs at runtime)
#   /data/packages.txt       — optional manual/static list
# Frequently used packages are baked into the image (Dockerfile), so normally
# only a small remainder is missing here. All missing packages go into ONE
# `apt-get install --no-install-recommends` transaction; only if that fails
# are the remaining packages retried one by one. apt output goes with
# timestamps to /data/logs/boot-apt-<ts>.log, the container log gets the
# phase times. Network retries/timeouts: /etc/apt/apt.conf.d/80offtangent-net.
#
# Failure rules: nothing in this block may stop the boot. A failed
# `apt-get update`, apt errors, invalid list lines and an unwritable or full
# /data only produce "[boot] ✗" lines in the container log; the server
# starts in every case. The restore never edits the list: listed packages
# that are still missing stay listed, because track-packages.sh only drops
# packages that an apt run actually uninstalled (Pre-/Post-Invoke snapshot
# in /run, independent of /data). They are retried on the next boot.
# There is deliberately no deadline: the boot waits for apt (FOLLOWUPS.md).
# ---------------------------------------------------------------------------
boot_log() { echo "[axiom] [boot] $*"; }
boot_err() { echo "[axiom] [boot] ✗ $*"; }
pkg_installed() { dpkg-query -W -f='${Status}' "$1" 2>/dev/null | grep -q "install ok installed"; }

AGENT_PACKAGES="/data/agent-packages.txt"
PACKAGES_FILE="/data/packages.txt"
APT_LOG_DIR="/data/logs"
APT_LOG_FALLBACK_DIR="/tmp/offtangent-boot-logs"
APT_LOG_KEEP=10
APT_LOG=""

# Pick a writable apt log: /data/logs, else /tmp (lost with the container),
# else none (apt output then goes to the container log). Never fails.
init_apt_log() {
    local dir name
    name="boot-apt-$(date -u +%Y%m%d-%H%M%S).log"
    for dir in "$APT_LOG_DIR" "$APT_LOG_FALLBACK_DIR"; do
        if mkdir -p "$dir" 2>/dev/null && { : >> "$dir/$name"; } 2>/dev/null; then
            APT_LOG="$dir/$name"
            # keep only the newest $APT_LOG_KEEP boot apt logs (incl. this one)
            # shellcheck disable=SC2012  # names are boot-apt-<timestamp>.log
            ls -1t "$dir"/boot-apt-*.log 2>/dev/null | tail -n +"$((APT_LOG_KEEP + 1))" \
                | xargs -r rm -f 2>/dev/null || true
            [ "$dir" = "$APT_LOG_DIR" ] \
                || boot_err "$APT_LOG_DIR is not writable, apt log falls back to $APT_LOG (lost with the container)"
            return 0
        fi
    done
    APT_LOG=""
    boot_err "no writable apt log ($APT_LOG_DIR, $APT_LOG_FALLBACK_DIR), apt output goes to the container log"
}

# stdin -> UTC-timestamped lines into $APT_LOG. If there is no log, it cannot
# be opened or a write fails (read-only or full /data), the remaining lines
# go to the container log instead. Always reads all input and returns 0, so
# apt is never killed by SIGPIPE and a logging error never ends the boot.
apt_ts() {
    local line ts to_file=0
    if [ -n "$APT_LOG" ] && { exec 3>>"$APT_LOG"; } 2>/dev/null; then to_file=1; fi
    while IFS= read -r line || [ -n "$line" ]; do
        TZ=UTC printf -v ts '%(%Y-%m-%dT%H:%M:%SZ)T' -1
        if [ "$to_file" = 1 ]; then
            { printf '%s %s\n' "$ts" "$line" >&3; } 2>/dev/null && continue
            to_file=0
            boot_err "writing $APT_LOG failed (disk full?), apt output continues in the container log"
        fi
        printf '[apt] %s %s\n' "$ts" "$line" 2>/dev/null || true
    done
    return 0
}

# run_apt <command...>: run an apt command with its output in the apt log.
# Returns the exit status of the command itself, not of the logger.
run_apt() {
    { echo "### $*"; local rc=0; "$@" 2>&1 || rc=$?; echo "### exit=$rc"; exit "$rc"; } | apt_ts
    return "${PIPESTATUS[0]}"
}

restore_start=$(date +%s)
# The root-run apt hook used to create the list as root; the agent must be
# able to edit it (e.g. to drop a package that no longer exists).
if [ -f "$AGENT_PACKAGES" ] && [ ! -L "$AGENT_PACKAGES" ]; then
    chown agent:agent "$AGENT_PACKAGES" 2>/dev/null || boot_err "could not chown $AGENT_PACKAGES to agent"
fi
# Debian package name, optionally with an architecture qualifier.
PKG_NAME_RE='^[a-z0-9][a-z0-9+.-]+(:[a-z0-9-]+)?$'
wanted=()
for list in "$AGENT_PACKAGES" "$PACKAGES_FILE"; do
    [ -s "$list" ] || continue
    lineno=0
    while IFS= read -r line || [ -n "$line" ]; do
        lineno=$((lineno + 1))
        pkg="${line%%#*}"                              # strip comments
        pkg="${pkg#"${pkg%%[![:space:]]*}"}"           # trim leading blanks
        pkg="${pkg%"${pkg##*[![:space:]]}"}"           # trim trailing blanks
        [ -z "$pkg" ] && continue
        if ! [[ "$pkg" =~ $PKG_NAME_RE ]]; then
            boot_err "skipping invalid entry in $list line $lineno: $(printf '%q' "$pkg")"
            continue
        fi
        wanted+=("$pkg")
    done < "$list" || boot_err "could not read $list completely"
done

# Recommends that are functionally needed now that the restore runs with
# --no-install-recommends (analysis: FOLLOWUPS.md "Boot speed"). Only added
# when the parent package is listed. Companions of baked packages are baked
# too (Dockerfile), so they never trigger an apt run on their own.
declare -A RESTORE_COMPANIONS=(
    [gcc-arm-linux-gnueabi]="libc6-dev-armel-cross"      # libc headers/crt, else no linking
    [binwalk]="squashfs-tools p7zip-full mtd-utils"       # extractors for binwalk -e
    [kicad]="xsltproc"                                     # BOM/netlist XSL scripts
)
if [ ${#wanted[@]} -gt 0 ]; then
    for pkg in "${wanted[@]}"; do
        comp="${RESTORE_COMPANIONS[$pkg]:-}"
        [ -n "$comp" ] || continue
        read -r -a comp_pkgs <<< "$comp"
        wanted+=("${comp_pkgs[@]}")
    done
fi

missing=()
already_installed=0
if [ ${#wanted[@]} -gt 0 ]; then
    # Deduplicate, keep order
    declare -A seen_pkg=()
    for pkg in "${wanted[@]}"; do
        [ -n "${seen_pkg[$pkg]:-}" ] && continue
        seen_pkg[$pkg]=1
        if pkg_installed "$pkg"; then
            already_installed=$((already_installed + 1))
        else
            missing+=("$pkg")
        fi
    done
    unset seen_pkg
    boot_log "package restore: $((already_installed + ${#missing[@]})) listed, $already_installed already in image, ${#missing[@]} missing"
fi

if [ ${#missing[@]} -gt 0 ]; then
    init_apt_log
    [ -n "$APT_LOG" ] && boot_log "apt log: $APT_LOG"
    # The restore must never pull packages back out of the tracked list
    # (a failed install would otherwise be dropped by the Post-Invoke hook).
    export OT_PKG_RESTORE=1

    t=$(date +%s)
    update_rc=0
    # --error-on=any: a failed index download (no network, broken mirror)
    # is an error, not a warning with exit 0 and stale or missing indexes.
    run_apt apt-get update --error-on=any || update_rc=$?
    if [ "$update_rc" -eq 0 ]; then
        boot_log "apt-get update done in $(( $(date +%s) - t ))s"
    else
        boot_err "apt-get update FAILED (exit $update_rc) after $(( $(date +%s) - t ))s, see ${APT_LOG:-the [apt] lines above}"
    fi

    available=()
    unavailable=()   # no candidate although the package indexes are complete
    unknown=()       # no candidate, but the indexes are incomplete: not judged
    if ! compgen -G '/var/lib/apt/lists/*_Packages*' > /dev/null; then
        # The image ships without indexes and a restore deletes them again,
        # so a failed update normally leaves nothing to resolve against.
        unknown=("${missing[@]}")
        boot_err "package restore not possible: no package indexes (apt-get update failed)"
    else
        [ "$update_rc" -eq 0 ] || boot_err "continuing best effort with the package indexes that are present"
        # One apt-cache call for all packages (one call per package re-reads
        # the whole cache each time: ~10 s per package on a loaded host).
        # apt prints the header without the native architecture ("bash:" for
        # bash:amd64) and with it for foreign ones ("libc6:i386:"), so the
        # requested name is mapped onto that form before the lookup.
        policy_rc=0
        policy_out=$(apt-cache policy "${missing[@]}" 2>/dev/null) || policy_rc=$?
        [ "$policy_rc" -eq 0 ] || boot_err "apt-cache policy failed (exit $policy_rc)"
        native_arch=$(dpkg --print-architecture 2>/dev/null || echo amd64)
        declare -A has_candidate=()
        parse_rc=0
        candidates=$(printf '%s\n' "$policy_out" | awk '
            /^[^ ].*:$/ { p = substr($0, 1, length($0) - 1) }
            /^  Candidate:/ { if ($2 != "(none)") print p }') || parse_rc=$?
        [ "$parse_rc" -eq 0 ] || boot_err "parsing apt-cache policy failed (exit $parse_rc)"
        while IFS= read -r key; do
            [ -n "$key" ] && has_candidate[$key]=1
        done <<< "$candidates"
        for pkg in "${missing[@]}"; do
            key="$pkg"
            case "$pkg" in *:"$native_arch"|*:all|*:any) key="${pkg%:*}" ;; esac
            if [ -n "${has_candidate[$key]:-}" ]; then
                available+=("$pkg")
            elif [ "$update_rc" -eq 0 ] && [ "$policy_rc" -eq 0 ] && [ "$parse_rc" -eq 0 ]; then
                unavailable+=("$pkg")
            else
                unknown+=("$pkg")
            fi
        done
        unset has_candidate
    fi

    if [ ${#unknown[@]} -gt 0 ]; then
        boot_err "${#unknown[@]} package(s) not restored, availability unknown (stay listed, retried on the next boot):"
        printf "[axiom]   - %s\n" "${unknown[@]}"
    fi
    if [ ${#unavailable[@]} -gt 0 ]; then
        echo "[axiom] ⚠ ${#unavailable[@]} package(s) no longer available (skipped):"
        printf "[axiom]   - %s\n" "${unavailable[@]}"
        if ! { {
                echo "--- $(date '+%Y-%m-%d %H:%M:%S') --- Image: $(grep PRETTY_NAME /etc/os-release 2>/dev/null | cut -d= -f2 | tr -d '\"') ---"
                printf "  %s\n" "${unavailable[@]}"
            } >> /data/packages-unavailable.log; } 2>/dev/null; then
            boot_err "could not write /data/packages-unavailable.log"
        fi
    fi

    if [ ${#available[@]} -gt 0 ]; then
        boot_log "installing ${#available[@]} package(s) in one transaction: ${available[*]}"
        t=$(date +%s)
        install_rc=0
        run_apt apt-get install -y --no-install-recommends "${available[@]}" || install_rc=$?
        [ "$install_rc" -eq 0 ] || boot_err "apt-get install exited $install_rc, checking what got installed"
        if [ -n "$APT_LOG" ]; then
            need=$(grep -o 'Need to get .*' "$APT_LOG" 2>/dev/null | tail -n1 || true)
            [ -n "$need" ] && boot_log "apt: $need"
        fi

        failed=()
        for pkg in "${available[@]}"; do
            pkg_installed "$pkg" || failed+=("$pkg")
        done
        if [ ${#failed[@]} -gt 0 ]; then
            boot_log "transaction left ${#failed[@]} package(s) missing, retrying one by one"
            still_failed=()
            for pkg in "${failed[@]}"; do
                run_apt apt-get install -y --no-install-recommends "$pkg" || true
                if ! pkg_installed "$pkg"; then
                    still_failed+=("$pkg")
                    echo "[axiom]   ✗ Failed: $pkg (see ${APT_LOG:-the [apt] lines above})"
                fi
            done
            failed=("${still_failed[@]}")
        fi
        ok=$(( ${#available[@]} - ${#failed[@]} ))
        if [ ${#failed[@]} -eq 0 ]; then
            echo "[axiom] ✓ All ${#available[@]} packages restored successfully."
        else
            echo "[axiom] ✓ Restored $ok/${#available[@]} packages (${#failed[@]} failed: ${failed[*]})."
        fi
        boot_log "apt-get install done in $(( $(date +%s) - t ))s"
    fi
    unset OT_PKG_RESTORE

    # Clean up apt cache to save space (only touched when apt ran). Indexes
    # from a failed update are left alone (a later run may still need them).
    apt-get clean 2>/dev/null || true
    [ "$update_rc" -ne 0 ] || rm -rf /var/lib/apt/lists/* 2>/dev/null || true
    [ -d "$APT_LOG_DIR" ] && chown -R agent:agent "$APT_LOG_DIR" 2>/dev/null || true

    # Still missing packages stay in the list (see the failure rules above).
    still_missing=()
    for pkg in "${missing[@]}"; do
        pkg_installed "$pkg" || still_missing+=("$pkg")
    done
    if [ ${#still_missing[@]} -gt 0 ]; then
        boot_log "${#still_missing[@]} listed package(s) still missing, they stay listed and are retried on the next boot: ${still_missing[*]}"
    fi
else
    echo "[axiom] No packages need restoration."
fi
boot_log "package restore phase took $(( $(date +%s) - restore_start ))s"

# Start the application as agent user
echo "[axiom] [boot] entrypoint took $(( $(date +%s) - boot_start ))s before starting the server"
echo "[axiom] Starting server as agent user..."
cd /app
exec gosu agent npm run start --workspace=packages/web-backend
