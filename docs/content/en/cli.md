# CLI reference

Contract 4. The following command and option reference is generated from the CLI in the checked-out source.

## Invocation

```sh
alphazonai --help --format text
alphazonai version --format text
alphazonai schema
alphazonai schema studies research
alphazonai studies research --help --format text
```

Default origin: `http://127.0.0.1:8787`. Override with `--url`. JSON mode writes one result to stdout on success (exit 0), one error to stderr on failure (nonzero). Use `--pretty` for indentation, `--format text` for summaries, `--output` to save results. Pass private strategy credentials using `--token-file`. Where supported, one input file can use stdin (`-`). `--dry-run` prints the local request preview; actual validation runs on submission.

## Inspect contracts

[Download contract.json](/contract.json) · [HTTP API](/api/). Use a CLI matched to the running source version.
