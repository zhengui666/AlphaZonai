# Factor authoring & lineage
A factor is a standalone Nautilus Actor with a stable configuration and a score function. Write the mechanism, not a separate backtest engine. Native ranking, decisions, execution and reporting remain in NautilusTrader and the receiver's native extensions.

## Minimal signal module

Save this as `signal.py`. It demonstrates a simple book-size imbalance, not an investment recommendation or validated strategy.

```python
from nautilus_ext.factor import Factor

class Signal(Factor):
    def score(self, quotes):
        scores = {}
        for instrument_id, quote in quotes.items():
            bid = quote.bid_size.as_decimal()
            ask = quote.ask_size.as_decimal()
            total = bid + ask
            if total > 0:
                scores[instrument_id] = (bid - ask) / total
        return scores
```

The mapping is read-only and keyed by `InstrumentId`. Return a dict keyed by those exact IDs, with finite values. Larger signed scores rank first; negative scores are valid when the mechanism calls for them. Omit a name if its score is undefined. The receiver retains selection-boundary ties. A factor must not place orders, manage its own decision timer, import parent modules, or read external files/network. Keep rolling state scoped to the session and preserve native callbacks.

## Actor configuration

| Field | Rule |
|---|---|
| `offset_ns` | Signed integer offset from session open; negative counts from close |
| `horizon_ns` | Positive observation duration in ns. Limits the last decision that can be observed within the session |
| `max_age_ns` | Nonnegative freshness bound |
| `top` | Positive count, default 1. Include ties or use `null` to keep every scored name |
| `min_names` | Positive minimum coverage, default 1 |
| `interval_ns` | 0 default for a single decision; positive for repeated native decisions |
| `end_buffer_ns` | Nonnegative pre-close buffer, default 0 |

Check `alphazonai strategies targets` for account behavior. Choose `exitRule` of `deselection` for signal-driven exits and an intraday close. In this mode the horizon sets no holding period. Legacy targets exit in close windows only (`close`) or schedule exits at the horizon (`horizon`). With `postOnlyEntry`, resting orders may go unfilled.

Do not choose the horizon based on future results. For an account study, sizing can optionally implement `entry_weights(self, selected, quotes, scores)` to return fractions of remaining settled cash. Reset per-decision sizing inputs before any early return. `entry_cash_available_usd()` and `entry_buy_cost_usd(quote, quantity)` are account-replay helpers. Long option structures and short-put collateral have distinct economics. In observation-only mode return `None` if cash helpers are unavailable.

Native session metadata is `self.session`, a dict; use `int(self.session["open_ns"])` / `close_ns`. `signal_inputs` is an optional release-time payload whose availability is validated against the session clock. For original L1, use native quote callbacks where needed; for sampled quotes inherit `SampledQuoteFactor` and consume `on_sampled_quote`. For trade/ordered L2 observation, follow the target's documented input callback contract rather than assuming quote ranks exist. See [data modes](/data/) and the [native-factor skill](https://github.com/zhengui666/AlphaZonai/blob/v{{VERSION}}/skills/native-factor/SKILL.md).

## Trusted local import

A manually written factor can be saved without invoking a model or replay. The server must explicitly enable `ALPHAZONAI_TRUSTED_FACTOR_IMPORT=1`, the request must come via loopback, and it needs a strategy token. Do not import untrusted code; an import stores code, and replay later executes it in the native receiver.

```sh
FACTOR=$(alphazonai id --format text)
alphazonai studies import --id "$FACTOR" --title "Book imbalance example" \
  --source-file signal.py --config-file factor-config.json \
  --research-end 2026-01-02 --token-file "$TOKEN_FILE"
alphazonai studies get --id "$FACTOR"
```

Import source is limited to 256,000 bytes, title to 96 characters; the first generation has no parents. Reusing an ID is allowed only for the same definition. A factor can be reused across independent replay IDs.

## Evolve, cross over and inspect lineage

For manual generation, use `--target "$TARGET"` to share the input streams, external bar specifications, fees and latency with the model. Add `--for-account` to design for a historical account comparison. The signal environment and account options in the web form send the same information. Generation only writes code. Choose the dates when submitting a replay.

```sh
CHILD=$(alphazonai id --format text)
alphazonai studies generate --id "$CHILD" \
  --brief-file followup.md --config-file factor-config.json \
  --parents "$FACTOR" --feedback "$REPLAY" \
  --research-end 2026-03-01 --query "order flow liquidity" \
  --token-file "$TOKEN_FILE"
alphazonai factors list --format text
```

One or more parent UUIDs are accepted, with optional completed replay feedback. The child is a self-contained definition at one generation above its latest parent. Use the compatible parent's configuration and a cutoff covering all feedback inputs. Keep alternative hypotheses on distinct branches and replay them on fresh dates. Diagnose selection, quotes, clock and fillability before changing formulas. Do not fit constants to a previously observed result and call it independent evidence.

## Options and conditions

Option quote factors score quoted `OptionContract` IDs; use the instrument multiplier for dollar premium and depth. Native `option_chains()` groups by underlying, expiry, multiplier and kind. When the profile supplies dated `option_trades`, `option_prints()` consumes new prints strictly before the decision from the admitted tape. A print is unsigned and its event time may only approximate availability; do not infer implied volatility or underlying information from option quotes alone.

For binary options, preserve exact market position identity, quote currency, tick/lot size and settlement rule. A native pUSD fee/execution profile is a historical replay model, not proof of actual CLOB fills or an atomic multi-leg trade. Validate full market coverage and available-at data before making probability claims.
