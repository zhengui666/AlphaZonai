# AlphaZonai documentation

This is the source of the independent public documentation site. English and Simplified Chinese articles live in `content/en` and `content/zh`. The CLI/API reference is generated from the checked-out CLI contract, not maintained by copying command descriptions. The build reads only tracked source metadata and documentation; it does not connect to a running AlphaZonai instance or collect personal data.

## Build and preview

```sh
python3 -m venv docs/.venv
. docs/.venv/bin/activate
pip install -r docs/requirements.txt
python docs/build.py
python docs/check.py
python -m http.server 8080 --directory docs/dist
```

Node.js 24+ and Python 3.10+ are required. Build output is ignored by Git. Use links, fenced code blocks, tables and headings in Markdown. Both languages must have the same page slugs. `docs/check.py` validates navigation, internal anchors and the generated edition. `docs/dist` contains only public static files. Do not put credentials, local records, research data, or private endpoints in documentation.

## Cloudflare Pages (Direct Upload)

Once an account owner has authenticated Wrangler and the project name is available, deploy without a Worker, database, or paid component:

```sh
npx wrangler pages project create alphazonai --production-branch main
npx wrangler pages deploy docs/dist --project-name alphazonai --branch main
```

Create the project only once. For a pre-existing project, confirm it belongs to the intended account before publishing. The production URL is `https://alphazonai.pages.dev` if Cloudflare assigns that name. See [Cloudflare Direct Upload](https://developers.cloudflare.com/pages/get-started/direct-upload/). The build records the checked-out main revision, not the last release tag. Rebuild and check on the exact committed revision before publishing. The package version and source revision are displayed separately. After any source or CLI contract change, revisit the articles and deploy the validated output.
