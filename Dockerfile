FROM node:24-bookworm-slim AS node
FROM node AS client
WORKDIR /app
COPY package*.json tsconfig.json ./
RUN --mount=type=secret,id=build-ca \
    if [ -f /run/secrets/build-ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build-ca; fi \
    && npm ci --ignore-scripts --no-audit --no-fund
COPY web web
COPY src src
RUN npm run build:web && npm prune --omit=dev --offline --ignore-scripts --no-audit --no-fund

FROM rust:1-slim-bookworm AS rank
RUN --mount=type=bind,source=native,target=/native --mount=type=secret,id=build-ca \
    if [ -f /run/secrets/build-ca ]; then export CARGO_HTTP_CAINFO=/run/secrets/build-ca; fi \
    && PYO3_NO_PYTHON=1 cargo build --locked --release --manifest-path /native/Cargo.toml --target-dir /target

FROM python:3.14-slim-bookworm
ENV PYTHONUNBUFFERED=1 NODE_ENV=production
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && apt-get update && apt-get install -y --no-install-recommends ca-certificates util-linux bubblewrap poppler-utils libstdc++6 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -r -u 10001 -m alpha && install -d -o alpha -g alpha /state
WORKDIR /app
COPY package*.json ./
COPY quant/requirements.txt /tmp/requirements.txt
RUN --mount=type=secret,id=build-ca --mount=type=cache,target=/root/.cache/pip \
    if [ -f /run/secrets/build-ca ]; then export PIP_CERT=/run/secrets/build-ca; fi \
    && chmod 0644 package*.json && pip install -r /tmp/requirements.txt
COPY --from=client /app/node_modules ./node_modules
COPY --from=client /app/web/dist ./web/dist
RUN --mount=type=bind,target=/build --mount=from=rank,source=/target/release,target=/rank \
    cp -R /build/src /build/quant /build/skills /build/cli . \
    && install -m 0755 /rank/lib_alpha_rank.so quant/nautilus_ext/_alpha_rank.so \
    && chmod -R a+rX src quant web skills cli \
    && chmod 0755 cli/alphazonai.mjs node_modules/@openai/codex-linux-*/vendor/*/bin/codex* \
    && ln -s /app/cli/alphazonai.mjs /usr/local/bin/alphazonai
USER alpha
EXPOSE 8787
CMD ["node", "src/server.ts", "--container"]
