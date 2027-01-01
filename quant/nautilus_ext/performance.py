from collections import defaultdict
from datetime import datetime, timezone
from decimal import Decimal
from itertools import chain, groupby
from math import isfinite
from uuid import uuid4

import pandas as pd
from nautilus_trader.analysis import ProfitFactor, WinRate
from nautilus_trader.analysis.reporter import ReportProvider
from nautilus_trader.core import unix_nanos_to_iso8601
from nautilus_trader.model import AccountId, OrderSide, StrategyId


def timestamp(ns):
    return unix_nanos_to_iso8601(ns)


class PerformanceReports(ReportProvider):
    """Scoped snapshots with realized drawdown in settlement currency."""

    @staticmethod
    def currency_summary(currency, closed, fees, first_open):
        closed.sort()
        amounts = [float(amount) for _, amount in closed]
        win_rate = WinRate().calculate_from_realized_pnls(amounts) if amounts else None
        # Profit factor is scale invariant. Use one key per close, including simultaneous exits.
        factor = ProfitFactor().calculate_from_returns(dict(enumerate(amounts))) if any(x < 0 for x in amounts) else None
        pnl = peak = drawdown = Decimal(0)
        curve = []
        if closed and first_open < closed[0][0]:
            curve.append({"time": timestamp(first_open), "pnl": "0"})
        # Simultaneous closes are one portfolio observation, regardless of cache order.
        for time, same_time in groupby(closed, key=lambda item: item[0]):
            pnl += sum(amount for _, amount in same_time)
            peak = max(peak, pnl)
            drawdown = max(drawdown, peak - pnl)
            curve.append({"time": timestamp(time), "pnl": str(pnl)})
        return {
            "currency": currency, "realizedPnl": str(pnl), "maxDrawdown": str(drawdown),
            "closedCount": len(closed), "winRate": win_rate,
            "profitFactor": factor, "fees": str(fees), "curve": curve,
        }


    @classmethod
    def performance_report(cls, node, *, mode: str, account_id: str, strategy_id: str, parameters: dict | None = None,
                           coverage_start: datetime | None = None) -> dict:
        """Call on the host node's thread while its native cache is available."""
        if mode not in ("paper", "live"):
            raise ValueError("mode must be paper or live")
        if parameters is not None and (not isinstance(parameters, dict) or any(
            not isinstance(k, str) or not k or type(v) not in (str, bool, int, float)
            or (isinstance(v, float) and not isfinite(v)) for k, v in parameters.items()
        )):
            raise ValueError("parameters must map names to text, finite numbers or booleans")
        account_key, strategy_key = AccountId(account_id), StrategyId(strategy_id)
        captured_at = datetime.now(timezone.utc)
        if coverage_start is not None and (coverage_start.tzinfo is None or coverage_start > captured_at):
            raise ValueError("coverage_start must be timezone-aware and at or before capture")
        since = pd.Timestamp(coverage_start).value if coverage_start is not None else None
        cache = node.cache
        account = cache.account(account_key)
        if account is None:
            raise ValueError(f"Account {account_id} is absent from this node's cache")
        scope = {"account_id": account_key, "strategy_id": strategy_key}

        fills = []
        fees = defaultdict(Decimal)
        orders = cache.orders(**scope)
        if since is not None:
            # A late earlier-dated event can move a native order's ts_last backwards.
            orders = [o for o in orders if o.filled_qty > 0 and (
                o.ts_last >= since or any(event.ts_event >= since for event in o.events())
            )]
        fill_report = cls.generate_fills_report(orders)
        for fill in fill_report.itertuples():
            if fill.account_id != account_id or fill.strategy_id != strategy_id:
                continue
            if since is not None and fill.ts_event.value < since:
                continue
            commission = None if pd.isna(fill.commission) else fill.commission
            if commission is not None:
                amount, currency = commission.rsplit(" ", 1)
                fees[currency] += Decimal(amount)
            fills.append({
                "time": timestamp(fill.ts_event.value), "tradeId": fill.trade_id,
                "orderId": fill.Index, "positionId": None if pd.isna(fill.position_id) else fill.position_id,
                "instrument": fill.instrument_id,
                "side": fill.order_side, "quantity": fill.last_qty, "price": fill.last_px,
                "currency": fill.currency, "commission": commission, "liquidity": fill.liquidity_side,
            })
        fills.sort(key=lambda fill: (fill["time"], fill["instrument"], fill["tradeId"], fill["orderId"]))

        positions = []
        closed = defaultdict(list)
        first_open = {}
        current = ((p, False) for p in cache.positions(**scope))
        snapshots = ((p, True) for p in cache.position_snapshots(account_id=account_key) if p.ts_closed)
        included_trades = {(f["instrument"], f["tradeId"]) for f in fills} if since is not None else None
        seen = set()
        for position, snapshot in chain(current, snapshots):
            if position.strategy_id != strategy_key or position.account_id != account_key or not position.ts_opened:
                continue
            if since is not None and position.ts_closed and position.ts_closed < since:
                continue
            position_id = str(position.id)
            # Nautilus appends "-<uuid>" to a NETTING snapshot's original ID.
            cycle = (position_id[:-37] if snapshot else position_id, position.ts_opened, str(position.opening_order_id))
            if cycle in seen:
                continue
            seen.add(cycle)
            currency = str(position.settlement_currency)
            start = max(since or 0, position.ts_opened)
            first_open[currency] = min(first_open.get(currency, start), start)
            realized = position.realized_pnl
            if position.ts_closed and realized is not None:
                closed[currency].append((position.ts_closed, realized.as_decimal()))
            instrument = str(position.instrument_id)
            # trade_ids() is unordered in 2.0. The opening fill must survive a coverage cutoff.
            trade_ids = [str(event.trade_id) for event in position.events()]
            positions.append({
                "id": position_id, "instrument": instrument,
                "side": "LONG" if position.entry == OrderSide.BUY else "SHORT",
                "opened": timestamp(position.ts_opened), "closed": timestamp(position.ts_closed) if position.ts_closed else None,
                "quantity": str(position.quantity), "peakQuantity": str(position.peak_qty),
                "realizedPnl": str(realized) if realized is not None else None,
                "tradeIds": [tid for tid in trade_ids if included_trades is None or (instrument, tid) in included_trades],
                **({"openingTradeId": trade_ids[0]} if since is not None and trade_ids else {}),
            })
        positions.sort(key=lambda position: (position["opened"], position["id"]))
        balances = []
        for balance in account.balances().values():
            row = balance.to_dict()
            balances.append({key: row[key] for key in ("currency", "total", "free", "locked")})
        return {
            "id": str(uuid4()), "sessionId": str(node.instance_id), "mode": mode,
            "accountId": account_id, "strategyId": strategy_id, "asOf": captured_at.isoformat(),
            **({"coverageStart": timestamp(since)} if since is not None else {}),
            **({"parameters": dict(parameters)} if parameters else {}),
            "currencies": [cls.currency_summary(c, closed[c], fees[c], first_open.get(c)) for c in sorted(first_open.keys() | fees.keys())],
            "balances": sorted(balances, key=lambda b: b["currency"]), "fills": fills, "positions": positions,
        }
