# Tau hub in a container: Pi, Tau, and `tau serve` on port 3000.
#
#   docker build -t tau .
#   docker run -p 3000:3000 -v tau-pi:/home/tau/.pi -v "$PWD":/work tau
#
# The hub prints an access link with a token when it starts (docker logs).
# See "Docker" in the README for the settings that matter in a container.

FROM node:22-bookworm-slim

# git: Pi's tools and Tau's git views use it. ripgrep: Pi's search tools.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git ripgrep \
 && rm -rf /var/lib/apt/lists/*

# Pi itself. Pin a version with --build-arg PI_VERSION=1.9.0.
ARG PI_VERSION=latest
RUN npm install -g --no-audit --no-fund "@earendil-works/pi-coding-agent@${PI_VERSION}" \
 && npm cache clean --force

WORKDIR /opt/tau
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY bin ./bin
COPY extensions ./extensions
COPY hub ./hub
COPY lib ./lib
COPY plan-mode ./plan-mode
COPY public ./public
COPY README.md README.zh-CN.md ./

# Not root: the agent runs commands, and they should not own the container.
RUN useradd --create-home --home-dir /home/tau --shell /bin/bash tau \
 && mkdir -p /work /home/tau/.pi \
 && chown -R tau:tau /work /home/tau
USER tau
ENV HOME=/home/tau \
    TAU_HUB_HOST=0.0.0.0 \
    TAU_HUB_PORT=3000 \
    TAU_NO_UPDATE_CHECK=1
# Pi's settings, sign-ins and sessions; and the project to work on.
VOLUME ["/home/tau/.pi", "/work"]
WORKDIR /work
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.TAU_HUB_PORT||3000)+'/hub/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

ENTRYPOINT ["node", "/opt/tau/bin/tau.mjs"]
CMD ["serve"]
