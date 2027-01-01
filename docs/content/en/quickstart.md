# Quickstart
Run your first reproducible historical factor study, from a self-hosted instance to the native receipt. This example uses an existing L1 catalog and a harmless observation-only study before testing an account.

## 1. Start the application

Follow [Installation & deployment](/installation/). Open the instance in a browser at `http://127.0.0.1:8787` (or your configured loopback port). Verify the web application and CLI:

```sh
alphazonai version --format text
alphazonai doctor --format text
alphazonai runtime --format text
```

Use the CLI shipped with the service. If you are on the same host as a source checkout, `node cli/alphazonai.mjs` is equivalent. See [CLI reference](/cli/) for the contract and error semantics.

## 2. Connect Codex and add a historical target

In Settings, connect ChatGPT using the official device login, or connect an OpenAI API key. Select an available default model and optionally role-specific models. Model choices, reasoning effort and tier are returned by the actual provider; do not guess model IDs. The strategy token is separate from the model credential.

In the Nautilus settings, set a private strategy token and register a local profile. The profile points to a real native catalog and contains its dated session schedule, instrument selectors and one venue. See [Historical data & targets](/data/) for an annotated profile.

```sh
alphazonai models list --format text
alphazonai strategies targets --format text
alphazonai strategies targets --target YOUR_TARGET --format text
```

Choose a target whose calendar admits at least three sessions in the planned window. A valid summary is not proof that all instruments have usable quotes. Store the instance's strategy token in a private file (for example `TOKEN_FILE` below); never put it in a public command example, issue or screenshot.

## 3. Write a falsifiable brief

Save `brief.md` in your research directory:

```text
When the ask is unchanged, does the next bid differ after displayed
ask size drops versus replenishes? Decide every second using received
quotes with depth. Abstain on missing inputs. Compare the current ask
to the next second's bid on matched instruments and clocks. Report
coverage and missing exits in both groups. Historical observation only.
```

Save `factor-config.json`:

```json
{
  "offset_ns": 0,
  "horizon_ns": 1000000000,
  "max_age_ns": 1000000000,
  "top": null,
  "interval_ns": 1000000000
}
```

This example uses integer nanoseconds. From the open it decides every second, observes the next second, accepts quotes at most one second old and keeps every scored name.

## 4. Submit a native study

Replace the UTC date interval and target with the admitted calendar from step 2. End is exclusive. `--dry-run` checks the request shape offline; it does not validate data availability or send a request.

```sh
export TARGET=YOUR_TARGET
export TOKEN_FILE=/path/to/private/strategy-token
export START=2026-01-02
export END=2026-02-01
ID=$(alphazonai id --format text)
alphazonai studies research --id "$ID" \
  --brief-file brief.md --config-file factor-config.json \
  --target "$TARGET" --start "$START" --end "$END" \
  --query "order book imbalance trading" \
  --token-file "$TOKEN_FILE" --dry-run
```

Repeat the command without `--dry-run` only when satisfied with the inputs. The accepted ID identifies a durable job. HTTP 202 means accepted, not completed. In the web research list you can open the job and inspect the branch or rounds.

```sh
alphazonai studies wait --id "$ID" --wait-ms 60000 --format text
alphazonai studies get --id "$ID" --output study.json
alphazonai factors list --format text
```

A wait timeout stops the CLI polling, not the server-side study. Use the original ID to retrieve it again. Do not create a new request simply because the connection timed out.

## 5. Interpret the result

Start with `metrics.study.coverage`, `factor` and `rank.askToBid`. Check the candidate, its baseline where available, and the diagnosis. Account results require native fills and fees. See [Native replay & execution](/backtesting/).

## 6. Replay independently

After reviewing the saved factor definition, select an unseen historical interval that starts on or after its research cutoff. A compatible cash target also needs native venue fee and latency assumptions, whole-unit instrument rules, sufficient data and a dated settlement calendar.

```sh
FACTOR=REPLACE_WITH_SAVED_FACTOR_UUID
REPLAY=$(alphazonai id --format text)
alphazonai studies replay --id "$REPLAY" --factors "$FACTOR" \
  --target "$TARGET" --start 2026-02-02 --end 2026-03-01 \
  --execute --token-file "$TOKEN_FILE"
alphazonai studies wait --id "$REPLAY" --format text
```

Inspect actual cash, positions, invalid sessions, fees, fill coverage, and idle dates before drawing a conclusion. Use the same dates and execution mode for any comparison. If the dates were already examined, label a replay `--retrospective`. For more than one hypothesis and a sealed validation/holdout, follow [Portfolio research](/portfolio/).
