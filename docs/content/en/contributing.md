# Contributing & releases
AlphaZonai is distributed under the MIT license. Contributions should preserve the architectural boundary: Codex for study logic, NautilusTrader for quantitative computation, AlphaZonai for orchestration and interfaces.

## Start from the repository

[GitHub repository](https://github.com/zhengui666/AlphaZonai) · [Issues](https://github.com/zhengui666/AlphaZonai/issues) · [Releases](https://github.com/zhengui666/AlphaZonai/releases) · [MIT license](https://github.com/zhengui666/AlphaZonai/blob/v{{VERSION}}/LICENSE).

Before making a change, read `AGENTS.md` and the relevant native or research Skill. Prefer improving a factor/Skill or native Nautilus extension when only the research decision or computation changes. Avoid multiple conflicting definitions of performance and execution rules in TypeScript, Python and the UI.

## Development loop

Node.js 24+, Python 3.14 and pinned dependencies are used for development; the Docker build uses a native Rust extension for rank computation.

```sh
npm ci --ignore-scripts
python3 -m pip install -r quant/requirements.txt
npm run typecheck
npm run build:web
npm run check:codex-protocol
npm test
```

Use `npm run dev:web` for frontend development. `npm start` runs the source service after building the frontend. Source service state defaults to `state/` with loopback binding; use a separate development instance, not anyone's active research state.

For release-level verification:

```sh
docker build -t alphazonai:test .
bash tests/check_image.sh alphazonai:test http
bash tests/check_image.sh alphazonai:test isolated
bash tests/check_image.sh alphazonai:test codex
```

These checks validate HTTP, isolated native paths and Codex isolation in test containers. They do not demonstrate profitability. Tests can require Linux user namespaces and the same toolchain as CI. [Workflow source](https://github.com/zhengui666/AlphaZonai/blob/v{{VERSION}}/.github/workflows/ci.yml).

## Open an actionable issue or pull request

Include the release/CLI contract, scoped reproduction with non-sensitive settings/input shapes, expected versus observed behavior, and a relevant minimal receipt or error. Do not attach private catalog contents, account statements, strategy tokens, provider credentials, personally identifying data, or proprietary signals. For quantitative changes, specify the time window, data semantics, matching clock, instrument/fee assumptions, and whether the result is observation-only or native execution. Keep tests focused on the affected business path.

## Releases and docs

The CI workflow runs type-checking, frontend build, Codex protocol verification, Python/Node tests, and Docker checks. For a versioned tag it publishes the verified image `ghcr.io/zhengui666/alphazonai:<tag>`. Pin tags/digests when reproducibility matters. This documentation edition follows v{{VERSION}} (`{{REVISION}}`) and the generated contract included with that checkout. Contributions to documentation go under `docs/content/en/` and `docs/content/zh/`; run the static build and link checker before updating the public site.

No result here is investment advice, a claim of future returns or a promise of brokerage eligibility. The software is provided under the terms of the MIT license.
