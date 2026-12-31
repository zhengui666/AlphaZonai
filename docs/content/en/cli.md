# CLI reference
The reference below is generated directly from the v{{VERSION}} local CLI contract. It includes every advertised command and its parameter descriptions, with no connection to a running account or service during documentation generation.

## Practical usage

```sh
alphazonai --help --format text
alphazonai version --format text
alphazonai schema
alphazonai schema studies research
alphazonai studies research --help --format text
```

The default origin is `http://127.0.0.1:8787`. Pass `--url` for a protected remote instance. `--format json` is the default: exactly one success object on stdout (exit 0), or one error object on stderr and nonzero status. `--pretty` indents JSON. `--format text` is a readable summary that may omit receipt detail; preserve JSON for automation. `--dry-run` is a local preview, not admission or connectivity validation. File flags can accept `-` where the schema indicates stdin; do not use stdin for two inputs in the same command. Keep the strategy token in a private file, and choose Cloudflare Access JWT for remote settings where configured.

## Reference download

[Machine-readable contract JSON](/contract.json) · [HTTP API reference](/api/). Use the same CLI and release as your server; `version` reports contract compatibility rather than independently proving the deployment's package tag.
