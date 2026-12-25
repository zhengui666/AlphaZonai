"""Intraday long straddles, with independent native IOC orders for both legs."""
from collections import defaultdict
from dataclasses import replace

from nautilus_trader.model.enums import OptionKind, OrderSide
from nautilus_trader.model.instruments import OptionContract

from .execution import CashExecution


def _pair_key(inst):
    return inst.underlying, inst.expiration_ns, inst.strike_price, inst.multiplier


def leg_exposure(events):
    """Integrate unequal quantities between native fill timestamps, grouped by pair."""
    result = dict(entryContractSeconds=0.0, exitContractSeconds=0.0, longestSeconds=0.0,
                  intervals=0, unresolvedPairs=0)
    for changes in events.values():
        balance = 0
        since = last = None
        for now, (delta, closing) in sorted(changes.items()):
            if balance:
                result[phase] += abs(balance) * (now - last) / 1e9
            new = balance + delta
            if balance and balance * new <= 0:
                result["longestSeconds"] = max(result["longestSeconds"], (now - since) / 1e9)
            if new and balance * new <= 0:
                since = now
                result["intervals"] += 1
            phase = "exitContractSeconds" if closing else "entryContractSeconds"
            balance, last = new, now
        result["unresolvedPairs"] += bool(balance)
    return result


class LongStraddleExecution(CashExecution):
    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        if not self._signal_exits or self._post_bid:
            raise ValueError("Straddles require signal exits and marketable IOC legs")
        self._pairs = {}
        self._leg_events = defaultdict(dict)
        self._unwinding = set()
        self._counts.update(pairSubmissions=0, pairedContractsRequested=0,
                            imbalancedPairs=0, incompleteSelections=0)

    def _decision(self, decision):
        held = {p.instrument_id: int(p.quantity) for p in self.cache.positions_open(strategy_id=self.id)}
        pending = {order.instrument_id for order, _ in self._pending.values()}
        selected = set(decision.selected)
        for key, legs in list(self._pairs.items()):
            if pending.intersection(legs):
                continue
            a, b = legs
            if a not in held and b not in held:
                del self._pairs[key]
                self._unwinding.discard(key)
                continue
            if held.get(a) != held.get(b) and key not in self._unwinding:
                self._counts["imbalancedPairs"] += 1
                self._unwinding.add(key)
            if all(i in decision.quotes for i in legs) and not selected.issuperset(legs):
                self._unwinding.add(key)
            # Once an exit starts, unwind remaining inventory even if the signal returns.
            if key in self._unwinding:
                selected.difference_update(legs)
            else:
                selected.update(legs)
        ids = tuple(i for i in dict.fromkeys((*decision.selected, *held)) if i in selected and i not in pending)
        super()._decision(replace(decision, selected=ids))

    def _allocate(self, candidates, cash, weights=None):
        groups = {}
        quantities = [None] * len(candidates)
        for i, (inst, _) in enumerate(candidates):
            if not isinstance(inst, OptionContract):
                raise ValueError("Straddle legs must be options")
            key = _pair_key(inst)
            if key not in self._pairs:
                groups.setdefault(key, {})[inst.option_kind] = i
        pairs = [(key, (g[OptionKind.CALL], g[OptionKind.PUT])) for key, g in groups.items() if len(g) == 2]
        self._counts["incompleteSelections"] += len(candidates) - 2 * len(pairs)
        if not pairs:
            return quantities
        share = cash / len(pairs)
        for key, indexes in pairs:
            legs = [candidates[i] for i in indexes]
            def premium(qty):
                return sum(self.entry_buy_cost_usd(q, qty) for _, q in legs)
            if weights is not None:
                weight = sum(weights.get(inst.id, 0) for inst, _ in legs)
                if self._sizing_skip(weight, cash, premium(1), 2):
                    continue
                share = cash * weight
            low, high = 0, min(int(q.ask_size) for _, q in legs)
            while low < high:
                mid = (low + high + 1) // 2
                if premium(mid) <= share:
                    low = mid
                else:
                    high = mid - 1
            for i in indexes:
                quantities[i] = low
            if low:
                self._pairs[key] = tuple(inst.id for inst, _ in legs)
                self._counts["pairSubmissions"] += 1
                self._counts["pairedContractsRequested"] += low
        return quantities

    def on_order_filled(self, event):
        super().on_order_filled(event)
        inst = self.cache.instrument(event.instrument_id)
        changes = self._leg_events[_pair_key(inst)]
        closing = event.order_side == OrderSide.SELL
        delta, sold = changes.get(event.ts_event, (0, False))
        sign = 1 if inst.option_kind == OptionKind.CALL else -1
        if closing:
            sign = -sign
        changes[event.ts_event] = delta + sign * int(event.last_qty), sold or closing

    def report(self):
        return {**super().report(), "optionStructure": "straddle", "atomicFills": False,
                "legExposure": leg_exposure(self._leg_events)}
