"""Check dated share observations against the preceding released daily SIP closes."""
import argparse
from collections import Counter
import csv
from decimal import Decimal
import gzip
import json
from pathlib import Path

from nautilus_trader.persistence.catalog import ParquetDataCatalog

from nautilus_ext.capitalization import classify


def records(path):
    with (gzip.open if path.suffix == ".gz" else open)(path, "rt", newline="") as stream:
        return list(csv.DictReader(stream))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for field in ("catalog", "sessions", "requests", "output"):
        parser.add_argument("--" + field, type=Path, required=True)
    parser.add_argument("--min-cap", type=Decimal, required=True)
    parser.add_argument("--max-cap", type=Decimal, required=True)
    parser.add_argument("--history-sessions", type=int, default=1)
    parser.add_argument("--max-share-age-days", type=int, required=True)
    parser.add_argument("--share-basis-changes", type=Path, help="CSV with instrument_id,effective_date,available_ns and optional basis_kind (shares or price)")
    args = parser.parse_args()
    requests = records(args.requests)
    rows = classify(ParquetDataCatalog(str(args.catalog.resolve())), records(args.sessions), requests,
                    args.min_cap, args.max_cap, args.history_sessions, args.max_share_age_days,
                    records(args.share_basis_changes) if args.share_basis_changes else ())
    fields = [*requests[0], "eligibility", "observed_sessions", "prior_close", "market_cap"]
    if args.share_basis_changes:
        fields.append("basis_from")
    counts = Counter()
    with args.output.open("x", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=fields)
        writer.writeheader()
        for row in rows:
            writer.writerow(row)
            counts[row["eligibility"]] += 1
    print(json.dumps(counts, sort_keys=True))
