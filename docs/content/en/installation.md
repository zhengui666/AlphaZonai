# Installation

Run AlphaZonai in Docker on Linux. The container includes Node.js 24, Python 3.14, Codex App Server, NautilusTrader 2.0.0rc12, the Rust rank extension and the web application.

## Build matching this documentation

```sh
git clone https://github.com/zhengui666/AlphaZonai.git
cd AlphaZonai
git checkout {{REVISION}}
docker build -t alphazonai:local .
```

**Main vs. release:** This guide targets main at `{{REVISION}}`. The published v0.13.0 tag uses NautilusTrader 1.231.0 and predates the portfolio library and provider routing. Build from the source above for these features. For a published release, choose a tag from [GitHub Releases](https://github.com/zhengui666/AlphaZonai/releases) and pull `ghcr.io/zhengui666/alphazonai:<tag>` using its matching documentation.

## Start

```sh
docker volume create alphazonai-state
mkdir -p "$PWD/alpha-catalog"
docker run -d --name alphazonai --restart unless-stopped \
  -p 127.0.0.1:8787:8787 \
  -v alphazonai-state:/state \
  -v "$PWD/alpha-catalog:/catalog:ro" \
  alphazonai:local
```

Populate the catalog from licensed historical data and mount profiles at paths visible inside the container. The image runs as UID 10001. Named volumes normally inherit writable ownership; grant the same access to any bind-mounted state directory. Keep the catalog read-only. Allow sufficient memory, CPU and disk for concurrent receivers; the normal queue estimates capacity from resources.

Open `http://127.0.0.1:8787`. Verify the CLI and service:

```sh
docker exec alphazonai alphazonai version --format text
docker exec alphazonai alphazonai doctor --format text
curl -fsS http://127.0.0.1:8787/api/studies
```

Set up the model connection, strategy token and target from Settings.

## Host requirements

Linux user namespaces and Bubblewrap must work for isolated Codex and receiver processes. Diagnose `SANDBOX_UNAVAILABLE` against the container runtime and kernel; see [operations](/operations/). Internet access is required for model requests and literature retrieval. Historical catalogs remain local.

| Path | Use |
|---|---|
| `/state` | Settings, SQLite studies, model state, cached documents and protocol marker |
| `/catalog` | Default historical data directory |
| `8787/tcp` | HTTP service |

Private reverse proxies or trusted private networks can carry remote traffic. Protect the entire instance; some read routes lack per-route authentication.

## Upgrade

Record the current image and stop after active jobs finish, or plan a maintenance window. Back up the state consistently and retain catalogs. Start the new image with the same mounts, settings and port, then check the original IDs and target revision. Use a compatible state backup for rollback. A protocol mismatch requires a compatible state or migration.
