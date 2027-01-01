# Installation & deployment
Install the released Docker image for a self-hosted instance. AlphaZonai's application, native receiver and build dependencies are packaged together, while settings, credentials and historical market data stay on your own deployment.

## Requirements

- Linux Docker host with usable user namespaces for the isolated Codex / native replay workers. The shipped image uses Bubblewrap. On restricted platforms, check isolation support before launching research.
- Sufficient CPU, RAM and disk for the real catalog and concurrent replay workers. The default replay concurrency is based on available memory and CPU, not the theoretical CPU count alone.
- Internet access for the model connection and requested literature sources. Native historical replay uses local catalog files.
- If you use the host CLI from the checkout: Node.js 24 or newer. Release builds use Python 3.14 and NautilusTrader 2.0.0rc12 (release candidate).

## Start the released container

The GitHub release workflow builds and checks the image, then publishes the tested digest to GHCR for a `v*` tag. Pull the version you intend to run.

```sh
docker pull ghcr.io/zhengui666/alphazonai:v{{VERSION}}
docker volume create alphazonai-state
mkdir -p "$PWD/alpha-catalog"
docker run -d --name alphazonai \
  --restart unless-stopped \
  -p 127.0.0.1:8787:8787 \
  -v alphazonai-state:/state \
  -v "$PWD/alpha-catalog:/catalog:ro" \
  ghcr.io/zhengui666/alphazonai:v{{VERSION}}
```

The mounted catalog above is a placeholder for your existing Nautilus Parquet catalog and profile; the image contains no bundled market dataset. If profiles live elsewhere, mount their directory read-only using a stable container path and register that path in Settings. The state volume must be writable by the image's `alpha` user (UID 10001); named volumes normally initialize with image ownership. For bind mounts, grant appropriate ownership/permissions without making private state globally readable.

Open `http://127.0.0.1:8787`. Smoke-check the service before connecting an account:

```sh
curl -fsS http://127.0.0.1:8787/api/studies
docker exec alphazonai alphazonai version --format text
docker exec alphazonai alphazonai doctor --format text
```

A new installation has no studies, model connection, target or strategy token. Configure those from the local Settings page. If isolated execution returns `SANDBOX_UNAVAILABLE`, verify host/user namespaces, Bubblewrap and container restrictions following [Operations](/operations/). The project CI's isolated checks use `seccomp=unconfined` and `apparmor=unconfined` on dedicated test containers; do not broadly disable host protections or change a shared deployment just to make an error disappear.

## Storage and remote access

| Path | Purpose |
|---|---|
| `/state` | Persistent `settings.json`, `protocol.json`, `alpha.sqlite`, model state and document caches |
| `/catalog` | Default catalog path in Settings; profiles reference container-visible data |
| `8787` | Default HTTP port |

Keep state and catalog on persistent storage. Back up the state with the service stopped or use a proper SQLite snapshot; do not copy only a live database file and assume it is complete. `host`, `port`, and `stateDir` are startup settings, so plan a restart after changing them. Changes to profile files can affect future runs and their revision.

Bind only to host loopback unless you have deliberately configured remote access. Application read endpoints are not all individually authenticated; do not expose the instance's research records or performance data to the public internet. For a remote instance use a trusted private network or an authenticated reverse proxy. The optional Cloudflare Access settings gate validates an application JWT with configured team/audience for remote settings, not a substitute for protecting the whole service.

## Upgrade or rollback

1. Read the [GitHub releases](https://github.com/zhengui666/AlphaZonai/releases); choose the exact version.
2. Record the existing image digest, deployment parameters and target profile revisions. Finish healthy running jobs or plan a controlled maintenance window rather than interrupting them.
3. Back up the state volume and keep the original catalog intact.
4. Pull the new tagged image; replace the container with the same volumes and port. Verify `doctor`, target summary, existing studies and settings before new work.
5. If a protocol mismatch occurs, stop and use a compatible state or a documented migration. Do not change `protocol.json` to force an incompatible database to open.

## Build from source (development only)

```sh
git clone https://github.com/zhengui666/AlphaZonai.git
cd AlphaZonai
git checkout v{{VERSION}}
docker build -t alphazonai:local .
```

The Docker build compiles the web bundle and native Rust rank extension, installs pinned Codex/Nautilus packages, and runs the application as a non-root user. For source development without Docker, install Node 24+, Python 3.14, dependencies from `quant/requirements.txt`, Bubblewrap, Poppler and util-linux, and follow the [contribution workflow](/contributing/). A source checkout alone is not a ready deployment.
