# Quickstart

Run an observation-only study on a configured L1 quote catalog. This example examines a simple order-book hypothesis before testing historical trading costs.

## 1. Check the instance

Follow [installation](/installation/) and [configuration](/configuration/). The image bundles the CLI inside the container. From the matching source checkout on the host (Node.js 24+), define a shell function to use the examples below:

```sh
node ./cli/alphazonai.mjs doctor --format text
alphazonai() { node ./cli/alphazonai.mjs "$@"; }
```

Or use the packaged CLI through `docker exec alphazonai alphazonai`. Check the instance:

```sh
alphazonai doctor --format text
alphazonai models list --format text
alphazonai strategies targets --format text
```

Select a target with at least three dated trading sessions and original bid/ask size. Keep the instance's strategy token in a private file. If using `docker exec`, the CLI's input files must be visible inside the container.

## 2. Prepare the experiment

Create `brief.md`:

```text
Compare the next bid after displayed ask-size depletion versus replenishment
at an unchanged ask. Sample each second using received quotes. Omit stale
or missing observations. Compare both groups on common names and clocks.
Report the coverage, quote-side returns and missing exits.
```

Create `factor-config.json`:

```json
{"offset_ns":0,"horizon_ns":1000000000,"max_age_ns":1000000000,"interval_ns":1000000000,"top":null}
```

The actor decides once per second, marks a one-second horizon and accepts quotes no older than one second. `top:null` retains all scored names.

## 3. Submit

Set your own admitted dates and target; the end date is exclusive (UTC).

```sh
TARGET=equity-l1
TOKEN_FILE=/path/to/private/strategy-token
START=2026-01-02
END=2026-02-01
ID=$(alphazonai id --format text)
alphazonai studies research --id "$ID" --brief-file brief.md \
  --config-file factor-config.json --target "$TARGET" \
  --start "$START" --end "$END" --query "quoted liquidity imbalance" \
  --token-file "$TOKEN_FILE" --dry-run
```

Remove `--dry-run` to submit. Save the ID. The equivalent web path is Workspace → New research; enter the brief, keywords, target, dates and factor configuration. Choose signal observation.

```sh
alphazonai studies wait --id "$ID" --wait-ms 60000 --format text
alphazonai studies get --id "$ID" --output study.json
alphazonai factors list --format text
```

Repeat the read or wait with the same ID if polling times out. Look at the coverage, candidate and baseline, and retained factor. Open the linked child backtests for their receipts.

## 4. Replay the saved factor

Use an unexamined interval on a compatible target. To test the native account, include `--execute`.

```sh
FACTOR=REPLACE_WITH_SAVED_FACTOR_UUID
REPLAY=$(alphazonai id --format text)
alphazonai studies replay --id "$REPLAY" --factors "$FACTOR" \
  --target "$TARGET" --start 2026-02-02 --end 2026-03-01 \
  --execute --token-file "$TOKEN_FILE"
alphazonai studies wait --id "$REPLAY" --format text
```

Check fills, fees, idle/invalid sessions and cash reconciliation. Historical accounts require eligible venue, fee, latency and settlement configuration. To revisit a known period specify `--retrospective`. Continue with [portfolio research](/portfolio/) for several hypotheses and a sealed holdout.
