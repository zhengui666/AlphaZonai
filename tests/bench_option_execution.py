"""Repeatable native execution benchmark. Pass a checkout path to test a prior version."""
from hashlib import sha256
import json
from pathlib import Path
import statistics
import sys
import time

if len(sys.argv) > 1:
    sys.path.insert(0, str(Path(sys.argv[1]).resolve() / "tests"))
from test_native_execution import (CashExecutionTest, CashSecuredPutExecution, LongStraddleExecution,
                                   VerticalCreditExecution, tick, S, T, DAY)
from nautilus_trader.model.instruments import OptionContract
from nautilus_trader.model.enums import OrderSide
from nautilus_ext.fees import AlpacaRetailOptionsFeeConfig, AlpacaRetailOptionsFeeModel, AlpacaRetailOptionsRule
from types import SimpleNamespace


def measure(name, run):
    samples = []
    digest = None
    for i in range(10):
        t = time.process_time_ns()
        result = run()
        elapsed = (time.process_time_ns()-t)/1e6
        fingerprint = sha256(json.dumps(result, sort_keys=True, default=str).encode()).hexdigest()
        if i:
            assert fingerprint == digest, name
            samples.append(elapsed)
        digest = fingerprint
    print(name, round(statistics.median(samples), 3), digest, [round(x, 2) for x in samples], flush=True)


def bench():
    call, put = [CashExecutionTest.option(k) for k in ('CALL', 'PUT')]
    hedge = OptionContract.from_dict({**OptionContract.to_dict(call), 'id':'AAPL240103C00051000.OPRA',
                                      'raw_symbol':'AAPL240103C00051000', 'strike_price':'51.00'})
    rule = AlpacaRetailOptionsRule()
    strategy = CashSecuredPutExecution(exit_on_deselection=True, close_slots_ns=[[S,S//2]], fee_rule=rule)
    price = put.make_price('1.25')
    measure('reserve', lambda: sum(strategy._collateral(put, i%80+1, price) for i in range(10000)))
    qty = put.make_qty(3)
    orders = [SimpleNamespace(ts_last=T+(i//2500)*DAY, side=OrderSide.BUY if i%2 else OrderSide.SELL)
              for i in range(10000)]

    def commissions():
        fees = AlpacaRetailOptionsFeeModel(AlpacaRetailOptionsFeeConfig())
        return [fees.get_commission(o, qty, price, put).raw for o in orders]

    measure('fees', commissions)
    for executor, legs in [(VerticalCreditExecution,(call,hedge)), (LongStraddleExecution,(call,put)),
                           (CashSecuredPutExecution,(put,))]:
        quotes = [tick(t, leg, bid=p, ask=p+0.01) for t in range(S, 6*S, 500000)
                  for leg, p in zip(legs, (2.0, 1.5))]

        def run():
            case = CashExecutionTest()
            try:
                orders, r = case.replay(quotes, [(S, 3*S, tuple(i.id for i in legs))],
                    instruments=legs, cash="6000 USD", observe=True, executor=executor,
                    fee_model=AlpacaRetailOptionsFeeModel(AlpacaRetailOptionsFeeConfig()),
                    fee_rule=rule, exit_on_deselection=True, close_slots_ns=[[2*S,S],[S,S//2]])
                assert r['sessionReport']['invalidSessions'] == [] and r['costReport']['status']=='reconciled'
                assert len(orders)==len(legs)*2 and all(o.filled_qty for o in orders)
                return [(o.ts_init, str(o.instrument_id), int(o.filled_qty)) for o in orders], r['costReport']['pnl'], r['sessionReport'], r.get('peakCollateralUsd')
            finally:
                case.doCleanups()
        measure(executor.__name__, run)


if __name__ == '__main__':
    bench()
