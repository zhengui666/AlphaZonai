"""Original test instruments and quotes constructed with the Nautilus 2 model."""
from nautilus_trader.model import (AssetClass, Currency, Equity, InstrumentId, OptionContract,
                                   OptionKind, Price, Quantity, QuoteTick, Symbol)
from nautilus_trader.testkit.providers import TestInstrumentProvider

USD = Currency.from_str("USD")


def equity(symbol="AAPL", venue="XNAS"):
    return Equity(InstrumentId.from_str(f"{symbol}.{venue}"), Symbol(symbol), USD,
                  2, Price.from_str("0.01"), 0, 0, isin="US0378331005", lot_size=Quantity.from_int(100))


def aapl_option():
    symbol = "AAPL211217C00150000"
    return OptionContract(
        InstrumentId.from_str(f"{symbol}.OPRA"), Symbol(symbol), AssetClass.EQUITY, "AAPL",
        OptionKind.CALL, Price.from_str("149.00"), USD, USD, USD,
        activation_ns=1_631_836_800_000_000_000, expiration_ns=1_639_699_200_000_000_000,
        price_precision=2, price_increment=Price.from_str("0.01"), multiplier=Quantity.from_int(100),
        lot_size=Quantity.from_int(1), ts_event=0, ts_init=0, exchange="GMNI")


def quote_tick(instrument=None, bid_price=1.0, ask_price=1.0,
               bid_size=100_000, ask_size=100_000, ts_event=0, ts_init=0):
    inst = instrument or TestInstrumentProvider.default_fx_ccy("AUD/USD")
    return QuoteTick(inst.id, inst.make_price(bid_price), inst.make_price(ask_price),
                     inst.make_qty(bid_size), inst.make_qty(ask_size), ts_event, ts_init)
