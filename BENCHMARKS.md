# AlphaZonai performance benchmarks

The current scripts use Python 3.14 and NautilusTrader 2.0.0rc12 from `quant/requirements.txt`.
Rebuild the benchmark catalogs in a fresh local directory. Compare checkouts that
use the same Nautilus API. The 0.11 and 0.12 results below retain their original
runtime, datasets and research assumptions. Rerun those revisions in their own
environments to reproduce the historical numbers.

## Historical option signal replay

Run `python tests/bench_options.py`. For a second checkout, set `QUANT_ROOT` to its absolute `quant` directory. Each workload uses one warmup and five measured BacktestEngine runs. Times are median process CPU seconds in engine.run, excluding catalog preparation and engine construction. The synthetic contracts cover both calls and puts and a snapshot spread signal. The workload shortens the session as the chain grows.

| Contracts | Quotes | 6862ae3 | 0.11 | Speedup |
|---:|---:|---:|---:|---:|
| 100 | 12,100 | 0.200 | 0.151 | 1.32× |
| 1,000 | 61,000 | 1.636 | 0.749 | 2.19× |
| 10,000 | 70,000 | 16.751 | 2.187 | 7.66× |

The SHA-256 digest of each full RankIC report matched across versions. The biggest improvement came from avoiding per-instrument subscriptions for pure snapshot factors. Results vary with machine load. These times exclude order matching, model inference and catalog isolation costs.

## SQLite projection

Run `node tests/bench-study-index.mjs`. With 10,000 in-memory rows carrying 8 KiB source strings, the local 50-row query and JSON decode p95 went from 0.771 to 0.248 ms across 101 samples. Measure HTTP and UI latency separately.

## Research and prompt reuse

Run `node --test tests/studies.test.ts tests/bench-prompt-cache.test.ts tests/prompt-cache-metrics.test.ts`. The deterministic three-branch fixture uses one shared reading, seven validation replays and one holdout. The fixture checks dispatch accounting, isolation and evidence flow with scripted responses.

For a configured instance, compare identical role profiles and assignments on fresh development and held-out runs with `node tests/bench-harness.mjs STATE_DIR development` and the corresponding holdout command. For each portfolio task run `node tests/bench-prompt-cache.mjs DATABASE STUDY_ID [PRICE_FILE]`. Price files map connection/model to input, cached and output USD rates per million tokens. Estimates require complete pricing and usage. Compare weighted cached fraction, request hit rate, uncached input, output and latency for first and later turns separately. Include retries and missing usage. Report cost per passing frozen portfolio and time to first pass across matched tasks. No generated model answers are cached across independent hypotheses.

No production chain or configured AlphaZonai model profiles were available for this run. Live cache hit rates, model costs, market performance and end-to-end research speed remain unmeasured.

## Multi-leg execution against v0.11.0

Run `python tests/bench_option_execution.py /path/to/baseline` and
`python tests/bench_option_execution.py` from the same environment.
Use baseline, candidate, candidate, baseline order. Each process warms once and
collects nine process CPU samples per workload, comparing each result directly
with the warmup. In the historical experiment each row below had the same hash in all four runs. Each candidate
batch median was lower than both baseline batch medians.

| Workload | Baseline median ms | Candidate median ms | Speedup |
|---|---:|---:|---:|
| 10,000 secured put reserve estimates | 79.18 | 33.29 | 2.38× |
| 10,000 option fill commissions across four days | 68.85 | 31.01 | 2.22× |
| Vertical credit | 157.10 | 122.61 | 1.28× |
| Long straddle | 181.29 | 154.97 | 1.17× |
| Cash-secured put | 94.40 | 81.75 | 1.15× |

The final three rows run the native engine with 10,000 quotes per leg,
one opening and closing cycle, 10 ms latency, IOC fills, regulatory fees,
session accounting and reconciliation. They include engine construction and
disposal. The hashes cover order submission time, instrument and fill quantity,
net and component P&L, session reports and peak collateral. The fee workload
compares every commission. These controlled workloads stress quote traffic
while holding inventory. They do not imply the same gain on sparse snapshots.

## SPY portfolio study

The benchmark reads the public [IBKR snapshot archive](https://github.com/GimmeDatKnowledge/options-data/tree/5041b92b4c97ec93de38a9803f8dd99781554238).
Use a new local data directory for both historical CSV files.
No market data or model weights are included in the repository.

```sh
for n in 1 2; do
  curl -fLO "https://raw.githubusercontent.com/GimmeDatKnowledge/options-data/5041b92b4c97ec93de38a9803f8dd99781554238/options_spy_historical$n.csv"
  mv "options_spy_historical$n.csv" "historical$n.csv"
done
python tests/bench_spy.py . state/spy
```

The original run used Python 3.12 with NautilusTrader 1.231.0, Node 24 and bubblewrap.
To exercise configured Codex roles and their full Skills with the historical
receiver, run `node tests/bench-spy.mjs state/spy/profile.json STATE_DIR`.
This uses one fixed literature note and real isolated backtests. The in-memory
study runs independently of the production database. This mode may incur
provider charges. Check the provider's billing export for actual charges.

For the offline experiment use llama.cpp b13095 with [Qwen3.5 0.8B Q4_K_M](https://github.com/Hamylka/qwen3.5-0.8b-gguf/releases/tag/b13095-q4_k_m)
(SHA-256 ef95cf5a0df018d12068b29f8696e770812e233c7a02382e2ca1d10097d448c4).
Start a dedicated loopback service and run the following commands in separate
shells. The server uses a single slot with its own context window. No call or
token quota is imposed by the benchmark.

```sh
llama-server -m model.gguf -c 16384 -np 1 -t 4 --port 18764 --reasoning off --jinja
SPY_CACHE=off node tests/bench-spy.mjs state/spy/profile.json > state/off.json
SPY_CACHE=on node tests/bench-spy.mjs state/spy/profile.json > state/on.json
```

The local adapter uses the production study workflow, agent contracts, SQLite
call log and receiver. It translates tasks to compact, role-specific prompts,
using constrained JSON instead of free-form code generation. An initial
free-text diagnostic trial stopped all three branches after 55 seconds.
A subsequent diagnostic failed to finish and was interrupted. The final
experiment uses structured diagnostics and retains every single with fills,
no invalid sessions and reconciled costs. A model chooses signed terms from
seven features across three families. A fixed Signal template applies the
choices to same-strike pairs. Each pair gets one score on both legs.
The model selects among eligible combinations, with an independent receipt
check for the strongest validation net and positive holdout net. The small
model still made unsupported statements about the paper. Its explanations
should not be used as evidence.

### Interpretation of the historical experiment

The two files yielded 56,728 regular-session quotes for 1,118 same-day
contracts across ten observed dates. The IBKR time column supplies event and
receipt time. Snapshots omit intervening trades, quotes and queues. Invalid
or absent sides were excluded. Membership uses contracts observed at some
point during that session. Signals see only fresh pairs, but this roster
is not a point-in-time listing archive. This benchmark uses the repository's
2026 Alpaca fee schedule as a common stress assumption on 2025 IBKR quotes.
There are no actual broker orders or historical broker fee claims.

Each replay starts with USD 100,000. The first six sessions form development.
March 27–28 form validation. March 28 lacks morning quotes, leaving only one
active validation day. April 8–9 are held out. Three signed factors were
selected, each favoring the higher value. D denotes minimum ask depth,
P denotes total ask premium and R denotes spread divided by premium.
Positive holdout net after fees was chosen for this experiment only.

| Validation | Net USD | Fills |
|---|---:|---:|
| D + P + R | -1,116.72 | 12 |
| D | -1,253.36 | 14 |
| P | -258.25 | 13 |
| R | -1,313.51 | 12 |
| D + P | -0.57 | 29 |
| P + R | -1,329.23 | 17 |
| D + R | -1,384.87 | 20 |

The frozen D + P pair lost USD 1,611.52 over 24 fills including USD 3.52
in fees. Both sessions reconciled with no invalid days. The model correctly
reported failure. Independent retrospective controls on those dates returned
USD -1,991.16 (D), -2,420.95 (P) and +1,635.09 (R). They were run after the
verdict and were never shown to selection. Using these dates to improve the
strategy would consume them as development data. No profitable edge is established.

For the independent check, use the local benchmark JSON and the same profile.
Append one quoted title such as `"higher depth"` to replay a control.

```sh
PYTHONPATH=quant OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 python tests/bench_spy.py replay state/spy/profile.json state/on.json
```

Three isolated runs per revision gave median wall times of 4.437 s on
v0.11.0 and 4.323 s after optimization. All six session, execution and P&L
digests matched. The ranges overlap. The sparse two-day workload includes
process startup, sandboxing, catalog windowing and reading. A stable speedup
for the entire sparse-data job was not demonstrated.

### Measured model and cache usage

| Local llama.cpp condition | Study wall seconds | Hits | Cached input | Cached share |
|---|---:|---:|---:|---:|
| Cache off | 80.83 | 0/13 | 0 | 0% |
| Cache on, fresh process | 71.47 | 12/13 | 1,932 | 39.37% |
| Cache on, warm process | 61.37 | 13/13 | 3,587 | 73.10% |

The warm run followed the cache-off trial in the same process. Restart
llama-server before the fresh run. All three used 4,907 input and 750 output
tokens, 13 completed requests, 3 development replays, 7 validation replays
and 1 frozen replay. No token counts were inferred from text. Cache hits
mean a positive cached input count reported by llama.cpp. The local model
uses the API transport interface with no paid API requests. External model
charges were USD 0. Machine charges and electricity are unknown. The timer
includes inference, queueing, profile inspection and replay, excluding data
conversion, model loading and offline retrospective checks. One trial per
condition demonstrates reuse and does not establish a production latency
distribution. No OpenAI provider cache or billing data was available.

## 0.12 experiment on sparse historical options

### Data and replay protocol

The new [SPY archive](https://github.com/ishmael07/spy0dte-bots/tree/8c76c1c2a757f96a5db63f04a24f09c473d3a5e3/alpaca/runtime/data/live)
contains Alpaca indicative snapshots and some delayed trade closes recorded as
equal bids and asks. Download only historical quote JSON, never bot code or
orders. This historical benchmark assumes quantities and is unsuitable for execution research.
Use a dedicated path outside the account state and sandbox runtime.

```sh
rev=8c76c1c2a757f96a5db63f04a24f09c473d3a5e3
repo=ishmael07/spy0dte-bots
mkdir -p state/quotes
gh api "repos/$repo/git/trees/$rev?recursive=1" --jq '.tree[].path' |
  grep '^alpaca/runtime/data/live/quotes_2026-.*\.json$' |
  while read -r path; do
    curl -fsSL "https://raw.githubusercontent.com/$repo/$rev/$path" -o "state/quotes/${path##*/}"
  done
python tests/bench_spy.py state/quotes state/spy26 --indicative
```

After excluding October 8 (only the last 47 minutes), missing sides, locks,
crossed markets and out-of-hours rows, 402,892 quotes remain. The clock uses
New York hours including the November DST transition and both early closes.
The source labels a snapshot by the preceding minute. The loader advances
that label by two minutes as a conservative availability assumption. There
are no exact exchange timestamps or displayed sizes. Each L1 side has
one assumed contract. Selection ties can admit more than one pair. Do not
interpret this as evidence of executable prices, capacity or actual returns.

The development period covers 32 sessions from October 9 through November 23.
Validation covers 11 sessions from November 24 through December 9. The final
11 sessions from December 10 through December 24 are held out. Each account
starts independently. Each third within a window shares the same continuous
cash path. No refitting occurs between thirds.

The pilot used the earlier half-hour schedule. Both models abstained because
two controls had unresolved positions during development. On November 20 the
722 strike stopped quoting before the next decision. The revised experiment
uses one entry decision 30 minutes after opening, maximum ask imbalance of
35% of combined ask and exit checks every ten minutes. The predeclared
independent comparison ranks lower relative spread, lower skew and lower
premium equally. Neither pilot saw holdout feedback.

### Reproduction

Use the same local single-slot server settings for each model, starting
a new process per study. The larger [Qwen3.5 4B Q4_K_M](https://github.com/runawrs/qwen35-4b-gguf/releases/tag/v1)
GGUF digest is 00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4.
Use the 0.8B artifact above for the smaller run. No call or token budget
is configured. Prewarm date windows to compare inference on the same
catalog preparation basis. Use a fresh in-memory study database each run.

```sh
PYTHONPATH=quant python - <<'PY'
import json
from pathlib import Path
from datetime import datetime, timezone
from nautilus_ext.catalog_window import replay_catalog
profile = json.loads(Path('state/spy26/profile.json').read_text())
for date in ('2026-11-24','2026-12-10','2026-12-25'):
    end = datetime.fromisoformat(date).replace(tzinfo=timezone.utc)
    replay_catalog(Path(profile['catalog']), None, end, profile)
PY
llama-server -m q4.gguf -np 1 -t 4 --port 18764 --reasoning off --jinja
# In a separate shell
SPY_EXTENDED=1 SPY_MODEL=Qwen3.5-4B node tests/bench-spy.mjs state/spy26/profile.json > state/four.json
PYTHONPATH=quant python tests/bench_spy.py replay state/spy26/profile.json blind
PYTHONPATH=quant python tests/bench_spy.py replay state/spy26/profile.json state/four.json --max-net
PYTHONPATH=quant python tests/bench_spy.py replay state/spy26/profile.json state/four.json --max-worst
```

The local adapter uses restricted JSON choices, the real study scheduler and
isolated native execution. It permits four features (combined spread, relative
spread, widest leg spread and total premium) plus skew. The model selects
signed terms from three families. The maximum-net and maximum-worst-third
rules use validation receipts only. Their replays are independent audits
after the model verdict. Do not tune on any of the final dates.

To use production Codex roles, supply a configured state directory instead
of the local adapter. The benchmark verifies the requested ID in the live
catalog on every configured connection and leaves saved roles unchanged.
A missing ID fails the run without silently substituting another model.

```sh
for id in astra6.3 sol6.2; do
  SPY_EXTENDED=1 SPY_CODEX_MODEL="$id" node tests/bench-spy.mjs state/spy26/profile.json "$STATE_DIR" > "state/$id.json"
done
```

### 0.12 measurements

Fresh isolated worker, same sparse IBKR SPY 8–9 April 2025 replay, measured
from receiver invocation through report, excluding benchmark module import
and catalog preparation. The 12 execution, session and P&L digests matched.
Wall times cover the combined changes, including direct instrument lookup.

| Mode | Runs | Median seconds |
| --- | ---: | ---: |
| 8d9b1f3 | 3 | 3.208 |
| Overlapped loading, cache disabled | 3 | 2.326 |
| First materialization | 1 | 3.072 |
| Reusing immutable window | 5 | 2.210 |

The expanded indicative SPY sample contained 402,892 quotes over 54 sessions
(32 development, 11 validation, 11 final). An earlier pilot stopped in
development for both models when a leg lost quotes on November 20. The
revised entry and exit protocol was frozen before evaluating final dates.
The target was maximum worst-third validation net with activity in each
third. Final acceptance required two positive thirds and positive net
excluding the best day. Dollar figures include modeled fees.

| Qwen3.5 | Seconds | Cached / input | Output | Validation worst third | Final net | Ex best day | Fills | Fees |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 4B | 233.56 | 2688 / 7132 | 600 | -134.89 | -43.18 | -131.99 | 48 | 2.18 |
| 0.8B | 101.39 | 2688 / 7520 | 701 | -173.07 | -95.36 | -184.17 | 52 | 2.36 |

Each run used 13 calls (12 with prefix reuse) and 11 replays, excluding
model load and shared prewarming. External inference charges were zero.
Local compute cost was unmetered. These are single runs with restricted
choices. Neither requested hosted model was available for measurement.
Neither local model selected its highest eligible worst third. Both failed
the final criterion despite the smaller model reporting a pass.

Independent validation-only selection by total net yielded -27.01 on final
dates for both candidate sets. Selection by worst third yielded -27.01
and -69.20 respectively. The preselected equal-weight low relative spread,
low skew and low premium control made 54.99 but lost 112.82 excluding its
best day. No tested policy cleared the robustness requirement. A subsequent
audit of stored receipts with beatSinglesBy=worstBlockNet rejected all
seven combinations per run. The optional holdoutProfit=positiveExBestDay
check rejected both model picks. These additional checks were exercised
on saved receipts separately from inference. The final dates are now
consumed and should be replaced for future out-of-sample claims.

## 因子探索和原生排名优化（基线 203d0a8）

测量环境为 Linux x86-64、4 个可用 CPU、16 GiB 容器上限、Python 3.12.14、NautilusTrader 1.231.0、Node 24.22.3 和 Rust 1.101.0。用锁定依赖构建 release 扩展。所有数据来自合成历史行情，未调用外部模型或交易接口。

### 热点与计算等价性

对 1,000 份期权的六次回放使用 cProfile，原版 104.4 万次 fresh_quote 累计 1.237 秒，696 次收益比率排名累计 0.786 秒，348 次分数排名累计 0.374 秒。父函数时间包含子函数，不能直接求和。

两个内核都返回两倍中秩，后续相关性和绩效计算继续在 Nautilus 扩展中执行。比率先尝试 i64 输入和 i128 乘积，必要时扩大到 i128 输入和 i256 乘积。超出 i128 的输入走 Python。浮点快速路径只接受有限的 Python 内置 float，混合类型、Decimal、Fraction 和自定义排序保留原有比较语义。

每个内核处理 10,000 项，预热后测五组，每组 30 次。下表为单次 CPU 时间中位数，含 Python/Rust 转换。

| 内核 | Python | Rust | 加速比 |
| --- | ---: | ---: | ---: |
| 收益比率排名 | 5.172 ms | 0.893 ms | 5.79× |
| 浮点分数排名 | 2.140 ms | 0.709 ms | 3.02× |

### 历史期权信号回放

沿用文首 bench_options.py 的工作负载和计时范围。每组一次预热、五次计时，比较 BacktestEngine.run 的 CPU 时间中位数。三组完整 RankIC 报告的 SHA-256 均一致。

| 合约数 | 报价数 | 旧版秒 | 新版秒 | 耗时变化 |
| ---: | ---: | ---: | ---: | ---: |
| 100 | 12,100 | 0.192 | 0.114 | −40.4% |
| 1,000 | 61,000 | 1.083 | 0.920 | −15.0% |
| 10,000 | 70,000 | 2.639 | 2.537 | −3.9% |

大链的时钟数更少，单次回放还有原生事件分发和行情缓存开销。1,000 和 10,000 份合约未达到耗时降低 30% 的目标。

### 费用与执行

bench_option_execution.py 每组一次预热、九次计时，单位为 CPU 毫秒中位数。五组结果摘要都一致。资金预留和费用公式没有改动，观测波动不支持声称普遍加速。

| 工作负载 | 旧版 | 新版 | 耗时变化 |
| --- | ---: | ---: | ---: |
| 资金预留 | 33.768 | 35.320 | +4.6% |
| 费用 | 32.307 | 35.603 | +10.2% |
| 垂直价差 | 154.911 | 157.954 | +2.0% |
| 买入跨式 | 186.051 | 190.301 | +2.3% |
| 现金担保看跌 | 118.261 | 94.458 | −20.1% |

### 多轮研究和组合验证

使用五个合成交易日、十个标的、两个分支、两代研究。第一代共享相同的价差基准，第二代使用不同的报价字段。每次使用空的内存数据库，复用只读数据窗口。脚本固定文献、模型响应与选择结果，计时从提交研究到留出任务结束，覆盖真实调度、SQLite、接收器、Bubblewrap 沙箱、Nautilus 和回执处理。十份逻辑回执覆盖六次开发回放、三次验证和一次留出。没有重复输入时不能预期相同的去重收益。

两版各预热一次，再交替测量五次。旧版采用默认并发 2，新版通过 ALPHA_BACKTEST_CONCURRENCY 指定 3。以下为同一工作负载的综合效果，包含并发、去重、数据窗口和计算优化。没有计入在线检索与实际模型推理。

| 版本 | 实际接收器调用 | 峰值并发 | 五次墙钟秒 | 中位秒 |
| --- | ---: | ---: | --- | ---: |
| 203d0a8 | 10 | 2 | 9.457, 9.492, 9.377, 8.772, 8.403 | 9.377 |
| 更新后 | 8 | 3 | 7.193, 7.153, 6.885, 6.613, 6.030 | 6.885 |

中位耗时减少 26.6%。十二次运行的十份 study 指标合并摘要均为 `6879c11d1b565832424bcc5b6268afeefd0ec8b5620fc6c22fc3e81abb3fce0e`。接收器实际执行减少 20%。并行度是重要变量。早期两槽对照中，去重后的中位墙钟时间只从 10.250 秒降至 10.013 秒，该轮早于最终的整数转换优化。不能将 26.6% 全部归因于 Rust，也不能外推至更大目录或真实模型服务。

### 在当前版本执行性能测试

使用 Linux、Node 24、Python 3.14、NautilusTrader 2.0.0rc12、Bubblewrap、Rust stable。Python 虚拟环境需位于沙箱临时挂载点 /tmp 之外。先按项目锁文件安装 npm 包和 quant/requirements.txt。以下命令在仓库根目录执行。默认 Docker 构建包含 Rust 库。本地 Linux 环境可用下列命令安装。将 `BASELINE` 指向已安装依赖、使用相同 Nautilus 接口的对照检出目录。上表的 203d0a8 使用旧接口，复查原始测量时应使用该版本的运行环境和脚本。

```sh
cargo build --release --locked --manifest-path native/Cargo.toml
install -m 755 native/target/release/lib_alpha_rank.so quant/nautilus_ext/_alpha_rank.so
export OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1
ALPHA_TEST_NATIVE=1 npm test
python tests/bench_rank_kernel.py

fixture=$(mktemp -d)
python tests/bench_research_fixture.py "$fixture"
python tests/compare_research.py "$BASELINE" "$fixture/profile.json"

QUANT_ROOT="$BASELINE/quant" python tests/bench_options.py
python tests/bench_options.py
python tests/bench_option_execution.py "$BASELINE"
python tests/bench_option_execution.py
```

研究对照每次启动新的 Node 进程，按轮次交替先后顺序。比较程序只用于合成目录，不能传入生产配置。输出的 receiverMs 是各接收器耗时之和，包含并行重叠时间。cpu 取自操作系统对子进程累计 CPU 的统计，不能代替对每个沙箱的独立资源测量。正式结论采用 ms 墙钟时间和实际调用数。部署时使用 ALPHA_BACKTEST_CONCURRENCY 指定并发上限，默认根据 CPU 和可用内存选择 1–4，密集行情应另测内存峰值。
