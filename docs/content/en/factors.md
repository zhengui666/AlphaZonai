# Factor authoring

A factor subclasses a native Actor supplied by AlphaZonai's Nautilus extension. Implement the signal mechanism; the receiver owns ranking, clocks, execution and reports.

## Minimal L1 signal

Save as `signal.py`:

```python
from nautilus_ext.factor import Factor

class Signal(Factor):
    def score(self, quotes):
        scores = {}
        for instrument_id, q in quotes.items():
            bid, ask = q.bid_size.as_decimal(), q.ask_size.as_decimal()
            total = bid + ask
            if total > 0:
                scores[instrument_id] = (bid - ask) / total
        return scores
```

The dictionary is keyed by native `InstrumentId`. Return finite scores for eligible names; signed scores and selection-boundary ties are supported. Omit undefined values. Keep state scoped to the session. Avoid orders, independent timers, imports of parent modules and outside I/O.

When reading additional cached quotes, reuse `fresh_quote` / `fresh_prices` (from `nautilus_ext.factor`) and native exact conversions such as `as_decimal()`. Verify quote age, session-open boundary and locked/crossed behavior. The actor-provided mapping is the decision input. See [native factor skill](https://github.com/zhengui666/AlphaZonai/blob/{{SOURCE_REVISION}}/skills/native-factor/SKILL.md).

## Actor configuration

| Field | Meaning |
|---|---|
| `offset_ns` | Integer offset from open; negative from close |
| `horizon_ns` | Positive observation horizon, bounded by session |
| `max_age_ns` | Nonnegative quote age |
| `top` | Positive rank selection count (default 1); null keeps all |
| `min_names` | Required minimum coverage, default 1 |
| `interval_ns` | 0 single decision; positive repeated decision interval |
| `end_buffer_ns` | Nonnegative buffer before close |

Session metadata lives in `self.session` including timestamps and optional causal `signal_inputs`. Use native indicator registration and observation callbacks. `SampledQuoteFactor` supplies `on_sampled_quote` for minute observations. Trade-only and ordered L2 use their input-specific callbacks.

For account sizing implement optional `entry_weights(self, selected, quotes, scores)` (fractions of available settled cash). `entry_cash_available_usd()` and `entry_buy_cost_usd(quote, quantity)` provide account context; clear per-decision sizing state before early return. Use the target's `exitRule` to distinguish deselection, close and horizon exits. The observation horizon does not set the hold duration for deselection mode.

## Local import

Enable `ALPHAZONAI_TRUSTED_FACTOR_IMPORT=1` on a trusted instance. Import from loopback with the strategy token:

```sh
FACTOR=$(alphazonai id --format text)
alphazonai studies import --id "$FACTOR" --title "Book imbalance" \
  --source-file signal.py --config-file factor-config.json \
  --research-end 2026-02-01 --token-file "$TOKEN_FILE"
```

The source limit is 256,000 bytes; title limit 96 characters. Imported code runs during a subsequent replay. Review any externally supplied code before import. Reusing a UUID requires identical definition.

## Lineage and improvement

```sh
CHILD=$(alphazonai id --format text)
alphazonai studies generate --id "$CHILD" --brief-file followup.md \
  --config-file factor-config.json --parents "$FACTOR" --feedback "$REPLAY" \
  --research-end 2026-03-01 --query "order flow liquidity" --token-file "$TOKEN_FILE"
alphazonai factors list --format text
```

Seed: no parents. Mutate: one parent. Improve: parent plus feedback. Crossover: multiple parents. Every child is self-contained and one generation above the latest parent. The Signals library links ancestors, children and replays. Record all results that influenced selection; evaluate revisions on independent dates.

## Specialized instruments

Option factors receive native option IDs. `option_chains()` groups contracts by underlying, expiry, multiplier and kind. `option_prints()` supplies new eligible prints preceding a decision when the profile includes dated `option_trades`. Use contract multipliers for premium and depth; prints are unsigned. For binary contracts retain venue position identity, tick/lot rules, currency and settlement.
