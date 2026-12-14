from pathlib import Path
import json
import runpy
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from nautilus_trader.model.data import QuoteTick
from nautilus_trader.model.identifiers import InstrumentId
from nautilus_trader.model.objects import Price, Quantity
from nautilus_trader.persistence.catalog import ParquetDataCatalog

QUANT = Path(__file__).resolve().parents[1] / "quant"
sys.path.insert(0, str(QUANT))
from strategy_entry_selection import compare

S = 10**9
DAY = 86400 * S
T = 100 * S


def ticket(t=T, ask=10, filled=0, **extra):
    quote = dict(eventNs=str(t - S), receiptNs=str(t - 1), bid=str(ask - 1), ask=str(ask),
                 bidSize="20", askSize="20")
    row = dict(instrument="TEST.XSIM", orderId=str(t), createdNs=str(t), submittedNs=str(t),
               status="FILLED" if filled == 10 else "CANCELED", terminal=True,
               quantity="10", filled=str(filled), limit=str(ask), quote=quote)
    return {**row, **extra}


def metrics(*tickets):
    samples = [dict(atNs=str(i * DAY + 200 * S)) for i in range(3)]
    return dict(first="1970-01-01T00:00:00Z", endExclusive="1970-01-04T00:00:00Z",
                cashAudit=dict(execution=dict(buyIocs=list(tickets)), daily=dict(samples=samples)))


class EntrySelectionTest(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.catalog = ParquetDataCatalog(str(self.root))

    def write(self, *updates):
        size = Quantity.from_int(10)
        self.catalog.write_data([QuoteTick(InstrumentId.from_str("TEST.XSIM"), Price(bid, 2), Price(bid + 1, 2),
                                           size, size, event, receipt) for event, receipt, bid in updates])

    def test_common_notional_benchmark_partial_shares_and_idle_dates(self):
        self.write((T + S, T + S, 11), (DAY + T + S, DAY + T + S, 18))
        a = metrics(ticket(filled=8), ticket(DAY + T, 20, 2))
        b = metrics(ticket(DAY + T, 20, 9), ticket(filled=3, orderId="other"))
        report = compare(a, b, self.catalog, 1, 1)
        self.assertEqual(report["shares"], dict(both=5, firstOnly=5, secondOnly=7, neither=3))
        self.assertEqual(report["requestedNotional"], 300)
        self.assertEqual(report["first"]["filledNotionalFraction"], .4)
        self.assertEqual(report["second"]["filledNotionalFraction"], .7)
        self.assertAlmostEqual(report["firstMinusSecond"], 16 / 300)
        self.assertEqual([d["first"] for d in report["dailyUtc"]], [4 / 300, 4 / 300, 0])

    def test_cli_strict_before_includes_misses_and_excludes_later_updates(self):
        self.write((T + S, T + 2*S - 1, 11), (T + 2*S, T + 2*S, 20), (T + 2*S + 1, T + 2*S + 1, 30),
                   (T + 11*S, T + 11*S, 10))
        for name, filled in (("a", 10), ("b", 0)):
            receipt = metrics(ticket(filled=filled), ticket(T + 10*S))
            (self.root / name).write_text(json.dumps(dict(metrics=receipt)))
        args = ["entry", "--first", str(self.root / "a"), "--second", str(self.root / "b"),
                "--catalog", str(self.root), "--horizon-seconds", "2", "--max-age-seconds", "1", "--strict-before"]
        with patch.object(sys, "argv", args), patch("builtins.print") as output:
            runpy.run_path(str(QUANT / "strategy_entry_selection.py"), run_name="__main__")
        report = json.loads(output.call_args.args[0])
        self.assertEqual(report["shares"]["firstOnly"], "10")
        self.assertEqual(report["second"]["filledNotionalFraction"], 0)
        self.assertEqual(report["status"], "measured")
        self.assertEqual(report["firstMinusSecond"], .025)

    def test_multiple_orders_at_a_single_clock_match_by_original_terms(self):
        self.write((T + S, T + S, 11))
        a = metrics(ticket(), ticket(orderId="extra", quantity="2", filled=2))
        b = metrics(ticket(orderId="other", quantity="2"), ticket(filled=10))
        report = compare(a, b, self.catalog, 1, 1)
        self.assertEqual(report["priced"], 2)
        self.assertEqual(report["shares"], dict(both=0, firstOnly=2, secondOnly=10, neither=0))

    def test_stale_latest_no_replacement_outside_window_and_missing_quotes(self):
        self.write((T + S, T + S, 10), (T, T + 2*S, 12), (3*DAY, 3*DAY, 11))
        at_boundary = ticket(T + 20*S)
        at_boundary["quote"]["receiptNs"] = at_boundary["submittedNs"]
        a = metrics(ticket(), ticket(T + 10*S), at_boundary, ticket(T + 30*S, quote=None), ticket(3*DAY - 2*S))
        result = compare(a, a, self.catalog, 2, 1)
        self.assertEqual(result["unpriced"], dict(invalidEndpoint=1, missingEndpoint=2, missingEntry=1, outsideReceipt=1))
        self.assertEqual(result["status"], "no_priced_pairs")
        self.assertIsNone(result["first"]["selection"])
        missing = result["first"]["excluded"]["missingEntry"]["empty"]
        self.assertEqual(missing["missingAsk"], 1)
        strict = compare(a, a, self.catalog, 2, 1, True)
        self.assertEqual(strict["unpriced"]["invalidEntry"], 1)
        self.assertEqual(strict["priced"], 1)
        self.assertEqual(strict["status"], "no_discordant_shares")
        self.assertIsNone(strict["firstMinusSecond"])

    def test_no_matching_of_rejected_ambiguous_or_different_intents(self):
        x = metrics(ticket(), ticket(orderId="duplicate"), ticket(T + S, quantity="1"), ticket(T + 2*S),
                    ticket(T + 3*S), ticket(T + 4*S, status="REJECTED"),
                    ticket(T + 5*S, status="DENIED", submittedNs=None), ticket(T + 6*S, terminal=False))
        y = metrics(ticket(), ticket(T + S), ticket(T + 2*S, limit="11"), ticket(T + 3*S, ask=11, limit="10"),
                    ticket(T + 7*S))
        result = compare(x, y, self.catalog, 1, 1)
        self.assertEqual(result["first"]["submitted"], 7)
        excluded = result["first"]["excluded"]
        self.assertEqual(set(excluded), {"ambiguous", "differentQuantity", "differentLimit", "differentQuote",
                                        "rejected", "denied", "unresolved"})
        self.assertEqual(excluded["ambiguous"]["empty"]["tickets"], 2)
        self.assertEqual(result["second"]["excluded"]["oneSided"]["empty"]["knownAskNotional"], 100)
        self.assertEqual(result["priced"], 0)
