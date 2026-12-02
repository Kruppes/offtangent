# Goal-mode check sidecar (S3b). Build from the REPO ROOT:
#   docker build -f sidecar/goal-check/Dockerfile -t offtangent-goal-check:local .
#
# Runs approved goal checks under bubblewrap. It sees no /data, no app
# /etc/axiom, no network; only the goal worktree area (shared volume), the
# read-only approval directory and the socket volume. The app container never
# passes a command: only check id + pinned sha256 + worktree path.
# Rights: own seccomp profile (seccomp-goal-check.json) and own AppArmor
# profile (apparmor-goal-check), NEVER --privileged, NEVER CAP_SYS_ADMIN.

FROM node:22-bookworm-slim AS build
WORKDIR /src
RUN npm install --no-save --no-audit --no-fund esbuild@0.27.7
COPY packages/core/src packages/core/src
COPY sidecar/goal-check sidecar/goal-check
RUN NODE_PATH=/src/node_modules node sidecar/goal-check/build.mjs

FROM node:22-bookworm-slim
# bubblewrap: the check sandbox. git/ca-certificates: tools checks commonly
# call (no network at runtime anyway). Further check toolchains (python, ...)
# belong here, not in the app image.
RUN apt-get update \
    && apt-get install -y --no-install-recommends bubblewrap git ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /run/goal-checks /workspace/goal-worktrees /etc/goal-checks \
    && chown node:node /run/goal-checks
COPY --from=build /src/sidecar/goal-check/dist/server.mjs /opt/goal-check/server.mjs
ENV AXIOM_GOAL_CHECKS_DIR=/etc/goal-checks \
    AXIOM_GOAL_WORKTREES_DIR=/workspace/goal-worktrees \
    GOAL_SIDECAR_SOCKET=/run/goal-checks/goal-checks.sock
# uid 1000 = same uid as the app's agent user, so write_paths in worktrees
# the app created are writable. Never root.
USER node
ENTRYPOINT ["node", "/opt/goal-check/server.mjs"]
