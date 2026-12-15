### Causal factor operators

AlphaZonai compiles a small column-expression language, not arbitrary
Python. Define `factor(df)` with one frame argument, local assignments and a
final return. Read literal columns with `df["price"]` or `df.price`. Use exact
available native fields or the evaluator's documented decision fields.
A column expression returns a value aligned to each observation.

- **Calculation:** `+ - * / % **`, unary `+ -`, comparisons `== != < <= > >=`,
  and parenthesized elementwise conditions with `& | ~`. Numeric transforms:
  `abs(x)`, `sqrt(x)`, `log(x)` (natural log), `log1p(x)`, and `sign(x)`.
  Use real-valued domains: guard `sqrt` with `x >= 0`, `log` with `x > 0`,
  and `log1p` with `x > -1`. Check for missing values and zero denominators
  before computing ratios.
- **Conditions and missingness:** `isfinite(x)`, `isna(x)`, `notna(x)`,
  `where(condition, x, other)` or `x.where(condition[, other])`,
  `x.mask(condition[, other])`, `x.fillna(value)`, and
  `x.clip(lower, upper)`. Set unknown output to NaN (`np.nan` also works);
  filling a value does not turn a missing input into an observed one.
  `x.astype(float)` and the `float64`, `bool`, `boolean`, and
  `object` casts are recognized. A cast does not supply data.
- **Clock.** `local_minute("America/New_York")` converts the current row's
  UTC `ts` to minutes since local midnight (0–1439) in a literal IANA time
  zone. It uses the native receipt or the decision clock, including daylight
  saving changes. Check exact spacing separately. Session holidays and
  early closes require a market calendar.
- **Exact time:** `lag_seconds(x, seconds)` looks up the value exactly a
  positive integer number of seconds earlier on the same stream. It uses
  the last receipt at a tied historical time and returns missing if the
  exact time is absent. Intermediate observations may be missing.
  Use `lag_seconds(x, 300)` for endpoints five minutes apart.
- **History:** `lag(x, n)`, `diff(x, n)`, `pct_change(x, n)`, `cumsum(x)`,
  and `rolling_mean`, `rolling_sum`, `rolling_std`, `rolling_min`,
  `rolling_max` with arguments `(x, window[, min_periods])`.
  `pct_change` computes current / lagged - 1 without filling missing
  observations. `rolling_std` is sample standard deviation (ddof 1).
  Lags are literal nonnegative integers (default 1); windows are literal
  positive row counts including the current row. `min_periods` counts
  nonmissing observations, defaults to the window, and lies from 1 to
  the window inclusive. The compiler sets no fixed numerical maximum; usable history and evaluator resources still bound the calculation. A row window is not elapsed seconds or minutes on an irregular stream, including streams with repeated times.
- **Scope:** History follows receipt order, keeping original order on ties.
  Native history defaults to each instrument and bar type. On a decision
  panel, history follows each instrument's available decision rows.
  `cs_rank(x, ascending=True, pct=False)` ranks nonmissing values for eligible instruments
  at the current cross-sectional decision, with average ranks on ties.
  `cs_sum(x)`, `cs_mean(x)` and `cs_count(x)` broadcast the sum, mean and
  nonmissing count across those same rows, including rows with a missing
  input. Sum and mean take numeric or boolean inputs and ignore missing
  values. An empty selection gives a missing sum and mean, and a count of
  zero. Mask unwanted values before aggregation. For a valid observation
  with at least one peer, the mean of the others is
  `(cs_sum(x) - x) / (cs_count(x) - 1)`.
  Use these operators only in the decision panel's `factor(df)`.
  Optional `event_signal(events)` or named functions such as
  `event_signal_move(events)` and `event_signal_size(events)` each return
  one numeric Series on the original native rows. Combine their latest
  available values as `df.event_signal_move` and `df.event_signal_size`
  inside the single panel factor. Declare only their native inputs.
- **Warm-up and output:** `cumsum(1)` counts received rows within the native
  stream (or eligible decision rows in a panel), including the current row.
  For example, `cumsum(1) <= n` marks the first `n` rows before `lag(x, n)`
  can exist. A missing observation after warm-up is not a warm-up row.
  Use `pd.DataFrame({"factor": value, "abstain": flag})` when intentional
  warm-up or an observed exclusion calls for abstention. The flag is a
  nonmissing Boolean and a true flag requires NaN output. Unknown output
  without a known exclusion is NaN with false flag. Infinity is rejected.
- **Evaluation is separate:** A history length or eligibility window is not
  the decision cadence, forward-return horizon, execution delay, or position
  holding period. The evaluator aligns inputs to the observation or decision
  clock and joins future labels separately; those labels never enter the
  factor. Do not infer that two timestamp fields measure actual latency
  without source evidence. The scorer's prediction is not a trade.
- **Not executable:** time-offset or dynamic rolling windows, centered windows,
  negative lags, backward filling, whole-series reductions or ranking,
  arbitrary Python, loops, custom helper functions, row indexing, general
  group operations, joins, resampling, EWM, and rolling quantiles.
  Supported pandas spellings such as `x.shift(1)` and
  `x.rolling(20, min_periods=5).mean()` map to the same causal operators;
  prefer the short forms above. History operators already reset at each
  stream boundary. Use `cs_rank` for same-decision ranking.

Examples (use `price` only when supplied):

```python
def factor(df):
    positive_price = df.price.where(isfinite(df.price) & (df.price > 0))
    log_price = log(positive_price)
    return log_price - rolling_mean(log_price, 3, 2)
```

In cross-sectional mode, rank the latest native signal at each decision:

```python
def event_signal(events):
    return log1p(events.price.where(isfinite(events.price) & (events.price > -1)))

def factor(df):
    return cs_rank(df.event_signal, ascending=False, pct=True)
```
