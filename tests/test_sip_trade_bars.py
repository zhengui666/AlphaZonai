from collections import Counter
from datetime import date, datetime, timezone
import gzip
from io import BytesIO
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from zoneinfo import ZoneInfo

from nautilus_trader.persistence.catalog import ParquetDataCatalog

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from sip_trade_bars import import_months, update_lines
from equity_quotes import import_equity_quotes
from sip_daily_bars import import_daily
from sip_capitalization import classify
from strategy_statistics import daily_breadth


def sale(stamp, price=10, size=100, tape="C", codes=None):
    return dict(t=stamp + "Z", p=price, s=size, z=tape, c=["@"] if codes is None else codes)


class SIPTradeBarsTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.source = Path(temp.name) / "source"
        self.output = Path(temp.name) / "bars"
        self.inputs = self.source / "universe-inputs"
        self.inputs.mkdir(parents=True)
        days = {"2019-10-31": "16:00", "2019-11-27": "16:00", "2019-11-29": "13:00"}
        (self.inputs / "alpaca-calendar.json").write_text(json.dumps([
            dict(date=day, open="09:30", close=close) for day, close in days.items()
        ]))

    def plan(self, day, names, manifest="monthly-admitted"):
        directory = self.inputs / manifest
        directory.mkdir(exist_ok=True)
        jobs = [dict(symbol=name, date=day, close_et="16:00") for name in names]
        (directory / f"{day[:7]}.json").write_text(json.dumps(dict(jobs=jobs)))

    def block(self, symbol, period, sales, sessions, stream="trades"):
        folder = self.source / f"sip-{period[:4]}" / (period[:4] + "-" + period[4:6]) / symbol / stream
        folder.mkdir(parents=True, exist_ok=True)
        path = folder / (period + ".jsonl.gz")
        with gzip.open(path, "wt") as stream:
            for row in sales:
                stream.write(json.dumps(row) + "\n")
        info = dict(feed="sip", asof="-", sessions=sessions, bytes=path.stat().st_size,
                    rows_by_day=Counter(row["t"][:10] for row in sales))
        receipt = folder / (period + ".done.json")
        receipt.write_text(json.dumps(info))
        return path, receipt

    def load(self, start="2019-11", end="2019-11", **options):
        return list(import_months(self.source, self.output, start, end, **options))

    def test_daily_archive_releases_observed_prices_after_the_labeled_day(self):
        (self.inputs / "candidate-symbols.json").write_text('["ABC"]')
        path = self.inputs / "2019-000.jsonl.gz"
        with gzip.open(path, "wt") as stream:
            for t, qty in [("10-31T04", 2), ("11-01T04", 0), ("11-04T05", 7), ("11-05T05", 3)]:
                row = dict(o=2 if qty == 7 else 1, h=2, l=0.74665, c=1.5, v=qty, n=int(qty > 0), t=f"2019-{t}:00:00Z")
                stream.write(json.dumps(["ABC", row]) + "\n")
        receipt = path.with_suffix(".done")
        receipt.write_text("0")
        bounds = date(2019, 10, 31), date(2019, 11, 5)
        with self.assertRaisesRegex(ValueError, "Incomplete daily block"):
            import_daily([self.inputs], self.output, *bounds)
        self.assertFalse(self.output.exists())
        receipt.write_text(str(path.stat().st_size))
        summary = import_daily([self.inputs], self.output, *bounds)
        self.assertEqual((summary["bars"], summary["empty_rows"]), (2, 1))
        bars = ParquetDataCatalog(str(self.output)).bars()
        self.assertEqual([float(b.low) for b in bars], [0.74665, 0.74665])
        self.assertEqual([int(b.volume) for b in bars], [2, 7])
        self.assertEqual([datetime.fromtimestamp(b.ts_init // 10**9, timezone.utc) for b in bars],
                         [datetime(2019, 11, 1, 4, tzinfo=timezone.utc), datetime(2019, 11, 5, 5, tzinfo=timezone.utc)])
        dated = [({"date": day, "instruments": ["ABC.SIP"]}, {"netReturn": ret, "fills": 2 if ret else 0})
                 for day, ret in [("2019-10-31", .01), ("2019-11-01", 0), ("2019-11-04", -.02)]]
        result = daily_breadth(dated, ParquetDataCatalog(str(self.output)), ZoneInfo("America/New_York"), .2)
        self.assertEqual([s["group"] for s in result["days"]], ["advancing", "unclassified", "declining"])
        self.assertEqual(result["groups"]["unclassified"]["idle"], 1)
        self.assertEqual(result["groups"]["declining"]["mean"], -.02)
        self.assertEqual((result["all"]["sessions"], result["all"]["median"]), (3, 0))
        self.assertNotIn("execution", result["all"])
        for i, amount in [(0, "0.10"), (2, "0.32")]:
            dated[i][1]["execution"] = {"midpoint": "1.20", "spreadCost": amount, "fillVsQuoteCost": "-0.03",
                                         "roundingCost": "0", "commission": "1.50"}
        result = daily_breadth(dated, ParquetDataCatalog(str(self.output)), ZoneInfo("America/New_York"), .2)
        self.assertEqual(result["groups"]["declining"]["execution"]["spreadCost"], "0.32")
        self.assertNotIn("execution", result["groups"]["unclassified"])
        self.assertEqual(result["all"]["execution"], {"midpoint": "2.40", "spreadCost": "0.42",
                                                      "fillVsQuoteCost": "-0.06", "roundingCost": "0", "commission": "3.00"})

    def test_cap_uses_the_exact_previous_session_and_known_shares(self):
        from nautilus_trader.model.data import Bar, BarType
        from nautilus_trader.model.objects import Price, Quantity

        def utc(day, hour):
            return int(datetime(2019, 11, day, hour, tzinfo=timezone.utc).timestamp()) * 10**9

        days = [dict(source_date=f"2019-11-{d:02}", recorded_ts_init_ns=utc(d+1, 5)) for d in (4, 5, 6)]
        catalog = ParquetDataCatalog(str(self.output))
        kind = BarType.from_str("ABC.SIP-1-DAY-LAST-EXTERNAL")
        for d, value in [(5, "1.50"), (7, "9.99")]:
            price, t = Price.from_str(value), utc(d, 5)
            catalog.write_data([Bar(kind, price, price, price, price, Quantity.from_int(5), t, t)])
        r = dict(instrument_id="ABC.SIP", prior_instrument_id="ABC.SIP", formation_ns=utc(5, 14),
                 prior_release_ns=utc(5, 5), prior_date="2019-11-04", available_ns=utc(5, 13),
                 shares="100", as_of="2019-11-01", status="ready")
        requests = [r, dict(r, shares="101"), dict(r, available_ns=utc(5, 14)), dict(r, status="unknown"),
                    dict(r, prior_instrument_id="OLD.SIP"), dict(r, as_of="2019-01-01"),
                    dict(r, formation_ns=utc(6, 14)), dict(r, formation_ns=utc(6, 14),
                                                         prior_date="2019-11-05", prior_release_ns=utc(6, 5))]
        result = list(classify(catalog, days, requests, 100, 150, 1, 180))
        self.assertEqual([x["eligibility"] for x in result],
                         ["in_range", "outside_range", "unavailable", "unresolved",
                          "issue_change", "stale_shares", "calendar_mismatch", "missing_close"])
        self.assertEqual(result[0]["market_cap"], 150)
        self.assertNotIn("market_cap", result[-1])
        self.assertEqual(next(classify(catalog, days, [r], 100, 150, 2, 180))["eligibility"], "incomplete_history")

        days.append(dict(source_date="2019-11-07", recorded_ts_init_ns=utc(8, 5)))
        later = dict(r, formation_ns=utc(7, 14), prior_date="2019-11-06", prior_release_ns=utc(7, 5))
        with patch.object(catalog, "query", wraps=catalog.query) as query:
            early, missing, late = classify(catalog, days, [later, r, requests[-1]], 100, 150, 2, 180)
        query.assert_called_once()
        self.assertEqual([x["observed_sessions"] for x in (early, missing, late)], [1, 1, 1])
        self.assertEqual([x["eligibility"] for x in (early, missing, late)],
                         ["incomplete_history", "missing_close", "incomplete_history"])
        self.assertEqual((early["market_cap"], late["market_cap"]), (150, 999))

        split = dict(instrument_id="ABC.SIP", effective_date="2019-11-06", available_ns=utc(5, 12))
        fresh = dict(later, as_of="2019-11-06", available_ns=utc(7, 13), shares="12")
        pre, ex, old, new = classify(catalog, days, [r, requests[-1], later, fresh], 100, 150, 1, 180, [split])
        self.assertEqual([x["eligibility"] for x in (pre, ex, old, new)],
                         ["in_range", "share_basis_change", "share_basis_change", "in_range"])
        self.assertNotIn("market_cap", old)
        self.assertEqual(new["basis_from"], "2019-11-06")
        same_time = dict(split, available_ns=later["formation_ns"])
        [unknown] = classify(catalog, days, [later], 100, 150, 1, 180, [same_time])
        self.assertEqual(unknown["eligibility"], "outside_range")
        [short] = classify(catalog, days, [fresh], 100, 150, 3, 180, [split])
        self.assertEqual((short["observed_sessions"], short["eligibility"]), (1, "incomplete_history"))
        spin = dict(split, basis_kind="price")
        ex, old = classify(catalog, days, [requests[-1], later], 100, 150, 1, 180, [spin])
        self.assertEqual((ex["eligibility"], old["market_cap"]), ("price_basis_change", 999))
        [short] = classify(catalog, days, [later], 100, 150, 3, 180, [spin])
        self.assertEqual((short["observed_sessions"], short["eligibility"]), (1, "incomplete_history"))
        [old] = classify(catalog, days, [later], 100, 150, 1, 180,
                         [dict(split, effective_date="2019-11-05"), spin])
        self.assertEqual(old["eligibility"], "share_basis_change")

    def test_daily_archive_uses_the_source_request_size(self):
        (self.inputs / "candidate-symbols.json").write_text('["ABC","DEF"]')
        for i, name in enumerate(["ABC", "DEF"]):
            path = self.inputs / f"2019-{i:03d}.jsonl.gz"
            with gzip.open(path, "wt") as stream:
                row = dict(o=1+i, h=2, l=1, c=2-i, v=1, n=1, t="2019-10-31T04:00:00Z")
                stream.write(json.dumps([name, row]) + "\n")
            path.with_suffix(".done").write_text(str(path.stat().st_size))
        args = [self.inputs], self.output, date(2019, 10, 31), date(2019, 11, 1)
        with self.assertRaisesRegex(ValueError, "extra daily block"):
            import_daily(*args)
        summary = import_daily(*args, block_size=1)
        self.assertEqual((summary["blocks"], summary["instruments"], summary["bars"]), (2, 2, 2))
        dated = [({"date": "2019-10-31", "instruments": ["ABC.SIP", "DEF.SIP", "XYZ.SIP"]},
                  {"netReturn": 0., "fills": 2})]
        result = daily_breadth(dated, ParquetDataCatalog(str(self.output)), ZoneInfo("America/New_York"), 0)
        self.assertEqual((result["days"][0]["requested"], result["days"][0]["observed"]), (3, 2))
        self.assertEqual((result["groups"]["mixed"]["flat"], result["groups"]["mixed"]["idle"]), (1, 0))
        subset = self.source / "symbols.json"
        subset.write_text('["DEF"]')
        out = self.source.parent / "selected"
        import_daily([self.inputs], out, *args[2:], block_size=1, symbols_file=subset)
        self.assertEqual(json.loads((out / "sip-daily-bars.json").read_text())["symbols"], {"DEF": 1})

    def test_quotes_publish_the_last_report_at_minute_end_and_never_revive_withdrawals(self):
        day = "2019-11-29"
        self.plan(day, ["ABC", "MISSING"])
        def quote(t, bid):
            return {"t": f"{day}T{t}Z", "bp": bid, "ap": 11, "bs": 3, "as": 5}
        rows = [quote("14:30:00", 8), quote("14:30:59.999999999", 9),
                quote("14:30:59.999999999", 10), quote("14:31:00", 11),
                quote("14:32:10.1", 10), quote("14:32:12", 0), quote("14:33:55", 12),
                quote("14:35:11.023", 10.15), quote("18:00:00", 10)]
        self.block("ABC", "20191129T1430-20191129T2100", rows, [day], "quotes")
        [summary] = self.load(quote_snapshots=True)
        self.assertEqual((summary["raw_quotes"], summary["invalid_minutes"], summary["quotes"]), (8, 2, 3))
        self.assertEqual((summary["size_unit"], summary["missing_days"]), ("round_lots", 1))
        ticks = ParquetDataCatalog(str(self.output)).quote_ticks()
        self.assertEqual([float(q.bid_price) for q in ticks], [10, 11, 10.15])
        self.assertEqual([q.ts_init - q.ts_event for q in ticks], [1, 60_000_000_000, 48_977_000_000])
        self.assertEqual([int(q.ask_size) for q in ticks], [5, 5, 5])
        self.assertTrue(self.load(quote_snapshots=True)[0]["resumed"])
        with self.assertRaisesRegex(ValueError, "new catalog"):
            self.load()

    def test_full_quotes_preserve_clock_order_and_units_across_batches(self):
        day = "2019-11-29"
        self.plan(day, ["ABC", "MISSING"], "selection")
        rows = [{"t": f"{day}T{t}Z", "bp": bid, "ap": 11, "bs": 3, "as": 5} for t, bid in [
            ("14:30:00", 8), ("14:30:00.000000001", 9), ("14:30:00.000000001", 10),
            ("14:30:01", 0), ("14:30:02", 12), ("14:30:03", 11), ("14:30:04", 9), ("18:00:00", 8)]]
        rows[6].update(ap=0, bs=0)
        self.block("ABC", "20191129T1430-20191129T2100", rows, [day], "quotes")
        manifest = str(self.inputs / "selection")
        with patch("sip_trade_bars.TICK_BATCH", 2):
            [summary] = self.load(quote_ticks=True, manifest=manifest)
        self.assertEqual((summary["raw_quotes"], summary["quotes"]), (7, 7))
        self.assertEqual(summary["withdrawn_or_crossed"], 3)
        self.assertEqual((summary["size_unit"], summary["missing_days"]), ("round_lots", 1))
        ticks = ParquetDataCatalog(str(self.output)).quote_ticks()
        self.assertEqual([float(q.bid_price) for q in ticks], [8, 9, 10, 0, 12, 11, 9])
        self.assertEqual([int(q.bid_size) for q in ticks], [3, 3, 3, 0, 3, 3, 0])
        self.assertEqual([int(q.ask_size) for q in ticks], [5, 5, 5, 5, 5, 5, 0])
        self.assertTrue(all(q.ts_event == q.ts_init for q in ticks))
        self.assertEqual([q.ts_init - ticks[0].ts_init for q in ticks],
                         [0, 1, 1, 1_000_000_000, 2_000_000_000, 3_000_000_000, 4_000_000_000])
        self.assertTrue(self.load(quote_ticks=True, manifest=manifest)[0]["resumed"])
        with self.assertRaisesRegex(ValueError, "round lots"):
            import_equity_quotes(self.output, self.output.parent / "shares", assume_equities="USD")
        with self.assertRaisesRegex(ValueError, "new catalog"):
            self.load(quote_snapshots=True)
        with self.assertRaisesRegex(ValueError, "either"):
            self.load(quote_ticks=True, quote_snapshots=True)

    def test_native_ohlcv_uses_selected_regular_hours_and_observed_minutes(self):
        self.plan("2019-11-29", ["ABC", "EMPTY", "MISSING"])
        rows = [
            sale("2019-11-27T14:30:00"),
            sale("2019-11-29T14:29:59"),
            sale("2019-11-29T14:30:00", 10.001, 21),
            sale("2019-11-29T14:30:05", 11, 1, codes=["@", "F"]),
            sale("2019-11-29T14:30:06", 90, 500, codes=["@", "I"]),
            sale("2019-11-29T14:30:59.999999999", 9.5, 2),
            sale("2019-11-29T14:30:59.999999999", 10.99999999, 4),
            sale("2019-11-29T14:31:00", 12, 2, "A", [" "]),
            sale("2019-11-29T14:31:04", 55, 2, "A", ["@"]),
            sale("2019-11-29T17:59:58", 13, 3, "B", [" ", "F"]),
            sale("2019-11-29T18:00:00"),
        ]
        self.block("ABC", "20191127T1430-20191129T2100", rows, ["2019-11-27", "2019-11-29"])
        self.block("EMPTY", "20191129T1430-20191129T1800", [
            sale("2019-11-29T14:30:00", codes=["@", "O"]),
            sale("2019-11-29T14:30:01", 0),
        ], ["2019-11-29"])
        [summary] = self.load(workers=2)
        self.assertEqual((summary["bars"], summary["raw_trades"], summary["accepted_trades"]), (3, 10, 6))
        report = json.loads((self.output / "sip-trade-bars/2019-11.json").read_bytes())
        self.assertEqual(report["empty"], [["EMPTY", "2019-11-29"]])
        self.assertEqual(report["missing"], [["MISSING", "2019-11-29"]])
        [resumed] = self.load()
        self.assertEqual((resumed["resumed"], resumed["missing_days"], resumed["empty_days"]), (True, 1, 1))
        bars = ParquetDataCatalog(str(self.output)).bars()
        self.assertEqual(str(bars[0].bar_type), "ABC.SIP-1-MINUTE-LAST-EXTERNAL")
        self.assertEqual([str(getattr(bars[0], field)) for field in ("open", "high", "low", "close")],
                         ["10.00100000", "11.00000000", "9.50000000", "10.99999999"])
        self.assertEqual([int(b.volume) for b in bars], [28, 2, 3])
        self.assertTrue(all(b.volume.precision == 0 for b in bars))
        for bar, clock in zip(bars, ["14:31", "14:32", "18:00"], strict=True):
            ns = int(datetime.fromisoformat(f"2019-11-29T{clock}").replace(tzinfo=timezone.utc).timestamp()) * 10**9
            self.assertEqual((bar.ts_event, bar.ts_init), (ns, ns))

    def test_rejects_out_of_order_reports_before_builder_can_drop_them(self):
        day = "2019-11-29"
        self.plan(day, ["ABC"])
        self.block("ABC", "20191129T1430-20191129T1800", [
            sale(day + "T14:30:00.000000002"), sale(day + "T14:30:00.000000001")], [day])
        with self.assertRaisesRegex(ValueError, "ordered UTC"):
            self.load()

    def test_trade_update_views_keep_original_reports_separate_from_revisions(self):
        day = "2019-11-29"
        self.plan(day, ["ABC"])
        rows = [sale(day + "T14:30:00", 10),
                dict(sale(day + "T14:30:10", 18), u="incorrect"),
                dict(sale(day + "T14:30:10", 11), u="corrected"),
                dict(sale(day + "T14:31:00", 9), u="canceled"),
                dict(sale(day + "T18:00:00", 9), u="canceled")]
        self.block("ABC", "20191129T1430-20191129T1800", rows, [day])
        for view, prices, shares in [("reported", [11, 9], [300, 100]),
                                     ("original", [18, 9], [200, 100]),
                                     ("revised", [11], [200])]:
            self.output = self.source.parent / view
            [result] = self.load(trade_updates=view)
            self.assertEqual(result["eligible_updates"], {"incorrect": 1, "corrected": 1, "canceled": 1})
            self.assertEqual(result["trade_updates"], view)
            bars = ParquetDataCatalog(str(self.output)).bars()
            self.assertEqual([float(b.close) for b in bars], prices)
            self.assertEqual([int(b.volume) for b in bars], shares)
        with self.assertRaisesRegex(ValueError, "Different import"):
            self.load()
        with self.assertRaisesRegex(ValueError, "only to trades"):
            self.load(quote_snapshots=True, trade_updates="revised")

    def test_trade_update_audit_groups_only_eligible_minutes_without_bars(self):
        day = "2019-11-29"
        self.plan(day, ["ABC", "MISSING"])
        rows = [dict(sale("2019-11-27T14:31:00"), u="canceled"),
                dict(sale(day + "T14:29:59"), u="canceled"), sale(day + "T14:30:00"),
                dict(sale(day + "T14:30:10"), u="incorrect"),
                dict(sale(day + "T14:30:10"), u="corrected"),
                dict(sale(day + "T14:30:11", codes=["@", "I"]), u="canceled"),
                dict(sale(day + "T14:30:12", size=0), u="canceled"),
                dict(sale(day + "T14:30:13", price=0), u="incorrect"),
                dict(sale(day + "T17:59:58", tape="A", codes=[" ", "F"]), u="canceled"),
                dict(sale(day + "T17:59:59"), u="canceled"),
                dict(sale(day + "T18:00:00"), u="canceled")]
        self.block("ABC", "20191127T1430-20191129T2100", rows, ["2019-11-27", day])
        [summary] = self.load(audit_trade_updates=True, trade_updates="revised")
        self.assertEqual(summary["block_rows"], len(rows))
        self.assertEqual(summary["eligible_updates"], {"incorrect": 1, "corrected": 1, "canceled": 2})
        self.assertEqual(summary["updated_minutes"], 2)
        report = json.loads((self.output / "sip-trade-updates/2019-11.json").read_bytes())
        self.assertEqual(report["missing"], [["MISSING", day]])
        self.assertEqual(report["minutes"], [
            dict(symbol="ABC", date=day, minute_utc="14:30", flags={"incorrect": 1, "corrected": 1}),
            dict(symbol="ABC", date=day, minute_utc="17:59", flags={"canceled": 2}),
        ])
        self.assertFalse((self.output / "data").exists())
        with self.assertRaisesRegex(ValueError, "new catalog"):
            self.load()
        with self.assertRaisesRegex(ValueError, "only to trades"):
            self.load(quote_snapshots=True, audit_trade_updates=True)
        self.block("MISSING", "20191129T1430-20191129T1800", [sale(day + "T14:30:00")], [day])
        self.assertEqual(self.load(audit_trade_updates=True)[0]["missing_days"], 0)
        self.assertTrue(self.load(audit_trade_updates=True)[0]["resumed"])
        self.plan(day, ["ABC"])
        with self.assertRaisesRegex(ValueError, "Different import"):
            self.load(audit_trade_updates=True)

    def test_trade_update_chunks_finish_split_keys_and_unterminated_last_line(self):
        # The first quote of the update key is the last byte of a 1 MiB chunk.
        prefix = b'{"pad":"' + b'x' * ((1 << 20) - 11) + b'",'
        first, second = prefix + b'"u":"incorrect"}', b'{"u": "corrected"}'
        data = first + b'\n{"other":1}\n' + second
        self.assertEqual(list(update_lines(BytesIO(data), self.source, 3)), [first, second])
        with self.assertRaisesRegex(ValueError, "counts disagree"):
            list(update_lines(BytesIO(data), self.source, 4))

    def test_split_downloads_resume_and_disjoint_months(self):
        self.plan("2019-10-31", ["ABC"])
        self.plan("2019-11-29", ["ABC"])
        self.block("ABC", "20191031T1330-20191031T2000", [sale("2019-10-31T13:30:00")], ["2019-10-31"])
        self.block("ABC", "20191129T1430-20191129T1530", [sale("2019-11-29T14:30:04")], ["2019-11-29"])
        self.block("ABC", "20191129T1530-20191129T1800", [sale("2019-11-29T15:30:00")], ["2019-11-29"])
        self.block("ABC", "20191129T1430-20191129T1500", [sale("2019-11-29T14:30:04")], ["2019-11-29"])
        self.load("2019-10", "2019-10")
        first, last = self.load("2019-10", "2019-11")
        self.assertTrue(first["resumed"])
        self.assertEqual(last["accepted_trades"], 2)
        self.assertEqual(len(ParquetDataCatalog(str(self.output)).bars()), 3)
        self.plan("2019-11-29", ["ABC", "NEW"])
        with self.assertRaisesRegex(ValueError, "Different import"):
            self.load()

    def test_partial_day_excluded_and_new_catalog_protected(self):
        self.plan("2019-11-29", ["ABC"], manifest="monthly-prepared")
        self.block("ABC", "20191129T1430-20191129T1530", [sale("2019-11-29T14:30:04")], ["2019-11-29"])
        [summary] = self.load(manifest="monthly-prepared")
        self.assertEqual((summary["bars"], summary["missing_days"]), (0, 1))
        self.output = self.inputs
        with self.assertRaisesRegex(ValueError, "new catalog"):
            self.load()

    def test_resume_retries_missing_input_when_no_bars_were_written(self):
        day = "2019-11-29"
        self.plan(day, ["ABC"])
        [missing] = self.load()
        self.assertEqual((missing["bars"], missing["missing_days"]), (0, 1))
        self.block("ABC", "20191129T1430-20191129T1800", [sale(day + "T14:30:00")], [day])
        [restored] = self.load()
        self.assertEqual((restored["bars"], restored["missing_days"]), (1, 0))
        self.assertTrue(self.load()[0]["resumed"])

    def test_resume_after_interrupted_month_publication(self):
        day = "2019-11-29"
        self.plan(day, ["ABC"])
        self.block("ABC", "20191129T1430-20191129T1800", [sale(day + "T14:30:00")], [day])
        self.load()
        report = self.output / "sip-trade-bars/2019-11.json"
        partition = next(self.output.glob("data/bar/*/*.parquet"))
        report.write_bytes(b"")
        partition.write_bytes(b"")
        self.assertEqual(self.load()[0]["bars"], 1)
        self.assertEqual(len(ParquetDataCatalog(str(self.output)).bars()), 1)
        self.assertTrue(self.load()[0]["resumed"])
        self.assertEqual(len(ParquetDataCatalog(str(self.output)).bars()), 1)

    def test_receipt_count_mismatch_and_absent_payload(self):
        day = "2019-11-29"
        self.plan(day, ["ABC"])
        path, receipt = self.block("ABC", "20191129T1430-20191129T1800",
                                   [sale(day + "T14:30:00")], [day])
        info = json.loads(receipt.read_bytes())
        info["rows_by_day"][day] += 1
        receipt.write_text(json.dumps(info))
        with self.assertRaisesRegex(ValueError, "counts disagree"):
            self.load()
        self.assertFalse((self.output / "sip-trade-bars/2019-11.json").exists())
        path.unlink()
        [summary] = self.load()
        self.assertEqual((summary["bars"], summary["missing_days"]), (0, 1))
