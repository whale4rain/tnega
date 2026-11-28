# The tnega box: E2B builds this into a Firecracker template (docs/adr/0018-microvm-box-layer.md).
# Build from the repository root with E2B's template build v2, see README.md:
#   E2B_API_KEY=... pnpm try:boxes template
# No start command: the Machine Provider starts the daemon in each box.
FROM node:22-bookworm

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ripgrep ca-certificates curl procps python3 build-essential \
  && rm -rf /var/lib/apt/lists/*

# tnega from the packed tarball, so the box runs exactly the build being deployed.
COPY tnega-*.tgz /tmp/
RUN npm install -g /tmp/tnega-*.tgz && rm /tmp/tnega-*.tgz

# The Go daemon, when `pnpm try:boxes template` could build it (the wildcard
# lets the template build without it); start.sh runs it for TNEGA_DAEMON_IMPL=go.
COPY start.sh tnega-daemon* /tmp/tnega-box/
RUN install -m 0755 /tmp/tnega-box/start.sh /usr/local/bin/tnega-box-start \
  && if [ -f /tmp/tnega-box/tnega-daemon ]; then install -m 0755 /tmp/tnega-box/tnega-daemon /usr/local/bin/tnega-daemon; fi \
  && rm -rf /tmp/tnega-box && mkdir -p /workspace

WORKDIR /workspace
