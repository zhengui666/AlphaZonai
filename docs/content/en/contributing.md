# Contributing

AlphaZonai is MIT-licensed. Read [AGENTS.md](https://github.com/zhengui666/AlphaZonai/blob/{{SOURCE_REVISION}}/AGENTS.md) and the relevant Skill before changing the research pipeline. Research judgment belongs to model instructions; native quantitative calculations belong to NautilusTrader; orchestration belongs to AlphaZonai.

## Develop

Use Node.js 24+, Python 3.14 and pinned dependencies:

```sh
npm ci --ignore-scripts
python3 -m pip install -r quant/requirements.txt
npm run typecheck
npm run build:web
npm run check:codex-protocol
npm test
```

`npm run dev:web` starts the development frontend. `npm start` builds and starts the source service. Keep its development state separate from existing research.

## Verify image

```sh
docker build -t alphazonai:test .
bash tests/check_image.sh alphazonai:test http
bash tests/check_image.sh alphazonai:test isolated
bash tests/check_image.sh alphazonai:test codex
```

See [CI](https://github.com/zhengui666/AlphaZonai/blob/{{SOURCE_REVISION}}/.github/workflows/ci.yml). Tests use the native receiver and isolation contract. Quantitative changes should identify input semantics, dated window, decision and execution clocks, fee assumptions and the observed versus expected result.

## Documentation

Articles are stored under `docs/content/en` and `docs/content/zh`. Keep slugs synchronized; references derive from the CLI schema.

```sh
python3 -m venv docs/.venv
. docs/.venv/bin/activate
pip install -r docs/requirements.txt
python docs/build.py
python docs/check.py
python -m http.server 8080 --directory docs/dist
```

Production is Cloudflare Pages, `alphazonai.pages.dev`. Deploy only static public documentation. [GitHub Issues](https://github.com/zhengui666/AlphaZonai/issues) · [Releases](https://github.com/zhengui666/AlphaZonai/releases) · [License](https://github.com/zhengui666/AlphaZonai/blob/{{SOURCE_REVISION}}/LICENSE).

Include reproducible, sanitized request shapes and relevant receipts in bug reports. Keep private credentials, user account data, licensed raw catalogs and proprietary signals out of public artifacts.
