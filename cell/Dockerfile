# The cell image (plan Task 2 Step 8, Task 14 Step 6). Locally it is built for the machine's own architecture as
# factory-cell:local and never pushed. It runs as the non-root factory user, with the factory's own agents.
FROM node:26.13.0-bookworm
RUN apt-get update \
  && apt-get install -y --no-install-recommends git curl bubblewrap socat ca-certificates tini \
  && rm -rf /var/lib/apt/lists/*

# Postgres 17 server binaries, so every test can start its own server in the cell (PBI 22, plan Global Constraints).
# The repository setup follows https://www.postgresql.org/download/linux/debian/ with the bookworm suite and
# no Architectures line, so apt takes the machine's own. postgresql-common goes in first so the default `main`
# cluster can be turned off before the server package's install would create it. initdb refuses to run as root,
# which the factory user below never is.
RUN install -d /usr/share/postgresql-common/pgdg \
  && curl -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc --fail https://www.postgresql.org/media/keys/ACCC4CF8.asc \
  && printf 'Types: deb\nURIs: https://apt.postgresql.org/pub/repos/apt\nSuites: bookworm-pgdg\nComponents: main\nSigned-By: /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc\n' > /etc/apt/sources.list.d/pgdg.sources \
  && apt-get update \
  && apt-get install -y --no-install-recommends postgresql-common \
  && sed -i 's/^#\?\s*create_main_cluster\s*=.*/create_main_cluster = false/' /etc/postgresql-common/createcluster.conf \
  && apt-get install -y --no-install-recommends postgresql-17 \
  && rm -rf /var/lib/apt/lists/*
ENV FACTORY_PG_BIN=/usr/lib/postgresql/17/bin

# PowerShell 7, so the repo's own PowerShell scripts run in a cell as they do on CI's ubuntu-latest runner, and the
# scenarios that drive them, such as #483's set-local-secrets.ps1 ones, pass in a cell too (#764). Installed from the
# release archive, as https://learn.microsoft.com/en-us/powershell/scripting/install/install-other-linux describes,
# since that is published for both linux-x64 and linux-arm64; dpkg names the machine's own architecture. The release
# isn't immutable, so each archive must match the SHA-256 GitHub gives for it (`gh release view v7.6.6 -R
# PowerShell/PowerShell --json assets`), and a new version changes the version and both digests together.
ARG PWSH_VERSION=7.6.6
RUN arch="$(dpkg --print-architecture)" \
  && case "$arch" in \
       amd64) pwsh_arch=x64; pwsh_sha=ddbc4a2d113bbd46d283cfedcbcd117a70caefd7673f41f2b4e0000badf103bc ;; \
       arm64) pwsh_arch=arm64; pwsh_sha=924829e54c983648f6f1419a2dc7f9433c861b2fb5bd57736ff096c24f133729 ;; \
       *) echo "no PowerShell archive for $arch" >&2; exit 1 ;; \
     esac \
  && curl -fsSL -o /tmp/powershell.tar.gz "https://github.com/PowerShell/PowerShell/releases/download/v${PWSH_VERSION}/powershell-${PWSH_VERSION}-linux-${pwsh_arch}.tar.gz" \
  && echo "$pwsh_sha  /tmp/powershell.tar.gz" | sha256sum -c - \
  && mkdir -p /opt/microsoft/powershell/7 \
  && tar zxf /tmp/powershell.tar.gz -C /opt/microsoft/powershell/7 \
  && chmod +x /opt/microsoft/powershell/7/pwsh \
  && ln -s /opt/microsoft/powershell/7/pwsh /usr/bin/pwsh \
  && rm /tmp/powershell.tar.gz \
  && pwsh -NoLogo -NoProfile -Command '$PSVersionTable.PSVersion.ToString()'

RUN useradd --create-home --shell /bin/bash factory
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY spike ./spike
COPY src ./src
COPY sop ./sop
COPY policy ./policy
# src/agent/run.ts reads the factory's agents from /app/cell and passes them in the run's options, so a checkout's
# .claude/agents/ file of the same name can't replace them (PBI 96). The user copy serves any other Claude Code run.
COPY cell/claude/agents ./cell/claude/agents
COPY --chown=factory:factory cell/claude/agents /home/factory/.claude/agents
ENV FACTORY_POLICY_DIR=/app/policy
# `npm run bdd` runs the suite in BDD_WORKERS workers, 4 when unset (PBI 390). PBI 519 and PBI 548: a cell runs under
# a 6 GiB memory cap and a 2 CPU limit (src/scheduler/launcher.ts). The full suite alone fit 4 GiB in 2 BDD workers, 2,607 MiB anon peak (#548's
# measurement, 2026-12-08), and 4 workers OOM-killed #548's Red, so cells run 2 (PBI 559). CI and a person's machine
# set nothing and keep the default.
ENV BDD_WORKERS=2
USER factory
# PBI 486: tini is the cell's first process. A process whose parent exits first, such as a test's Postgres server, is
# handed to it, and it collects the process once it exits, so no `<defunct>` entry piles up over the cell's life. It
# runs the cell's own program and passes signals on to it.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "src/cell/main.ts"]
