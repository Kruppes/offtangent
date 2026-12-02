FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive
ENV NODE_VERSION=22

# Install system packages
# poppler-utils: pdftotext/pdfinfo for the local text extraction of mail
# attachments (connectors/attachment-text.ts)
# Goal-mode checks do NOT run in this container (no bubblewrap here, no extra
# security_opt): they run in the separate check sidecar, see
# sidecar/goal-check/Dockerfile and docs/goal-mode-sandbox.md.
RUN apt-get update && apt-get install -y \
    git \
    python3 \
    python3-pip \
    python3-aiohttp \
    curl \
    wget \
    build-essential \
    jq \
    ca-certificates \
    gnupg \
    sudo \
    gosu \
    tini \
    poppler-utils \
    && rm -rf /var/lib/apt/lists/*

# Install Node.js
RUN curl -fsSL https://deb.nodesource.com/setup_${NODE_VERSION}.x | bash - \
    && apt-get install -y nodejs \
    && rm -rf /var/lib/apt/lists/*

# Install GitHub CLI
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      | dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update && apt-get install -y gh \
    && rm -rf /var/lib/apt/lists/*

# apt network robustness, used by image builds, the boot-time package restore
# and runtime installs alike: retry transient mirror errors, do not hang on a
# stalled connection, skip IPv6 (the default Docker bridge has no IPv6 route;
# on 2026-11-19 every IPv6 attempt failed before falling back to IPv4), and
# do not fetch Translation-* indexes (only package descriptions, smaller
# `apt-get update`).
RUN printf '%s\n' \
      'Acquire::Retries "5";' \
      'Acquire::http::Timeout "30";' \
      'Acquire::https::Timeout "30";' \
      'Acquire::ForceIPv4 "true";' \
      'Acquire::Languages "none";' \
      > /etc/apt/apt.conf.d/80offtangent-net

# Frequently used agent packages, baked in so the boot-time restore from
# /data/agent-packages.txt skips them (see entrypoint.sh). Selection and
# reasoning: FOLLOWUPS.md "Boot speed". Without Recommends, like the restore.
# Large or rarely used packages (clang, kicad, prusa-slicer, openjdk, binwalk,
# ARM cross toolchains, ...) deliberately stay in the restore list.
# python3-yaml/python3-numpy used to arrive only as Recommends of binwalk
# (python3-pyqtgraph); skills import them (generieren, wheel-build-advisor).
# python3-pil: read_file downscales images > 1600 px / 3.5 MB for the model.
ARG BAKED_PACKAGES="autoconf automake bison bc cmake cpio rsync sqlite3 busybox \
      python3.12-venv python3-cairo gir1.2-rsvg-2.0 \
      xvfb libgl1 libegl1 libgl1-mesa-dri libglx-mesa0 libegl-mesa0 \
      libxkbcommon0 libsm6 libxi6 libxfixes3 libxxf86vm1 \
      openscad openscad-mcad tesseract-ocr espeak-ng file \
      python3-yaml python3-numpy python3-pil"
RUN apt-get update && apt-get install -y --no-install-recommends $BAKED_PACKAGES \
    && rm -rf /var/lib/apt/lists/* \
    && printf '%s\n' $BAKED_PACKAGES | sort -u > /etc/offtangent-baked-packages.txt

# Verify installations
RUN node --version && npm --version && git --version && python3 --version && jq --version

# Create app directory
WORKDIR /app

# Copy package files first for better caching
COPY package.json package-lock.json* ./
COPY packages/core/package.json packages/core/
COPY packages/telegram/package.json packages/telegram/
COPY packages/web-backend/package.json packages/web-backend/
COPY packages/web-frontend/package.json packages/web-frontend/

# Install dependencies (include devDependencies for TypeScript type declarations)
RUN npm ci --include=dev

# Copy source code
COPY . .

# Build commit shown in the web app ("v0.30.0 · abc1234") and in /health.
# .dockerignore keeps .git out of the context, so the commit comes in as a
# build arg: docker build --build-arg GIT_SHA=$(git rev-parse HEAD) ...
# Empty (the default) shows the version alone. Declared after COPY so the
# npm ci layer above stays cached.
ARG GIT_SHA=""
ENV GIT_SHA=${GIT_SHA}

# Build all packages
RUN npm run build

# Test gate: the image build is the only environment where the native
# modules (better-sqlite3, oxc-parser) exist, so the full vitest suite runs
# HERE — a red suite fails the build and therefore blocks the deploy.
# Escape hatch for emergency deploys: --build-arg RUN_TESTS=0
ARG RUN_TESTS=1
RUN if [ "$RUN_TESTS" = "1" ]; then npm test; fi

# Configure npm global prefix to persist packages in /data volume
ENV NPM_CONFIG_PREFIX=/data/npm-global
ENV PATH="/data/npm-global/bin:${PATH}"

# Create data directories
RUN mkdir -p /data/db /data/config /data/memory/daily /data/skills /data/skills_agent /data/npm-global /workspace

# Copy built-in agent skills into image (seeded to /data/skills_agent on first run via entrypoint)
COPY data/skills_agent /app/skills_agent_defaults

# Save baseline package snapshot for auto-tracking agent-installed packages
# Uses apt-mark showmanual to only capture explicitly installed packages,
# matching the tracking logic in track-packages.sh
# The packages baked in above for the restore are NOT part of the base list:
# track-packages.sh keeps them in /data/agent-packages.txt, so they are still
# restored if a later image drops them from the Dockerfile.
RUN apt-mark showmanual | sort -u | grep -vxF -f /etc/offtangent-baked-packages.txt \
       > /etc/dpkg-base-packages.txt

# Install apt hooks to auto-track packages installed at runtime: Pre-Invoke
# snapshots the installed packages (in /run), Post-Invoke updates the list and
# drops only packages that this apt run uninstalled (see track-packages.sh).
# Recommends are off for runtime installs too, so a package installed by the
# agent looks the same as after the boot-time restore (--no-install-recommends).
COPY track-packages.sh /usr/local/bin/track-packages.sh
RUN chmod +x /usr/local/bin/track-packages.sh \
    && printf '%s\n' \
         'DPkg::Pre-Invoke {"/usr/local/bin/track-packages.sh --pre";};' \
         'DPkg::Post-Invoke {"/usr/local/bin/track-packages.sh";};' \
       > /etc/apt/apt.conf.d/99track-packages \
    && echo 'APT::Install-Recommends "false";' \
       > /etc/apt/apt.conf.d/81offtangent-no-recommends

# Create non-root agent user with /workspace as home
ARG USERNAME=agent
ARG USER_UID=1000
ARG USER_GID=1000
RUN existing_user=$(getent passwd ${USER_UID} | cut -d: -f1) \
    && if [ -n "$existing_user" ] && [ "$existing_user" != "${USERNAME}" ]; then userdel -r "$existing_user" 2>/dev/null || true; fi \
    && existing_group=$(getent group ${USER_GID} | cut -d: -f1) \
    && if [ -n "$existing_group" ] && [ "$existing_group" != "${USERNAME}" ]; then groupmod -n ${USERNAME} "$existing_group"; else groupadd --force --gid ${USER_GID} ${USERNAME}; fi \
    && useradd --uid ${USER_UID} --gid ${USER_GID} -d /workspace ${USERNAME} -s /bin/bash \
    && echo "${USERNAME} ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/${USERNAME} \
    && chmod 0440 /etc/sudoers.d/${USERNAME} \
    && chown -R ${USER_UID}:${USER_GID} /workspace /data

# Copy entrypoint
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
    CMD curl -f http://localhost:3000/health || exit 1

# tini as PID 1: reaps orphaned processes and forwards signals.
# Without it npm becomes PID 1 and never calls wait() on foreign orphans,
# so every orphaned tool process (esbuild, chrome, ssh, ...) leaks as a zombie.
ENTRYPOINT ["/usr/bin/tini", "--", "/entrypoint.sh"]
