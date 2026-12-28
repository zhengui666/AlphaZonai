"""Fixed option pair universe. The benchmark model supplies the signed feature."""
from nautilus_ext.factor import Factor


class Signal(Factor):
    entry_end_seconds = 7200
    max_skew = 0.65

    def score(self, quotes):
        if self.clock.timestamp_ns() >= int(self.session["open_ns"]) + self.entry_end_seconds * 10**9:
            return {}
        pairs = {}
        for iid, q in quotes.items():
            inst = self.cache.instrument(iid)
            pairs.setdefault(inst.strike_price, []).append((iid, q))
        scores = {}
        for legs in pairs.values():
            if len(legs) != 2:
                continue
            qs = [q for _, q in legs]
            premium = sum(q.ask_price.raw for q in qs)
            spread = sum(q.ask_price.raw - q.bid_price.raw for q in qs)
            depth = min(int(q.ask_size) for q in qs)
            support = min(int(q.bid_size) for q in qs)
            imbalance = (support - depth) / (support + depth)
            skew = abs(qs[0].ask_price.raw - qs[1].ask_price.raw) / premium
            if skew > self.max_skew:
                continue
            features = dict(widest=max(q.ask_price.raw - q.bid_price.raw for q in qs), premium=premium, spread=spread, relative=spread / premium,
                            depth=depth, support=support, imbalance=imbalance, skew=skew)
            value = features['relative'] * -1
            for iid, _ in legs:
                scores[iid] = value
        return scores
