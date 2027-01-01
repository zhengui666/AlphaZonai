"""Adapt archived native API names only in the worker, keeping source and line numbers."""
import ast
from importlib.util import find_spec, module_from_spec
import sys

from nautilus_trader.model import AggregationSource, Bar, BarType, InstrumentId

from .actor import Actor


_METHODS = {
    "on_quote_tick": "on_quote", "on_trade_tick": "on_trade",
    "subscribe_quote_ticks": "subscribe_quotes", "unsubscribe_quote_ticks": "unsubscribe_quotes",
    "subscribe_trade_ticks": "subscribe_trades", "unsubscribe_trade_ticks": "unsubscribe_trades",
    "register_indicator_for_quote_ticks": "register_indicator_for_quotes",
    "register_indicator_for_trade_ticks": "register_indicator_for_trades",
    "on_order_book_deltas": "on_book_deltas",
    "subscribe_order_book_deltas": "subscribe_book_deltas",
    "unsubscribe_order_book_deltas": "unsubscribe_book_deltas",
}
_CACHE = {"quote_tick": "quote", "quote_ticks": "quotes", "trade_tick": "trade", "trade_ticks": "trades"}


class BarPublications(Actor):
    """2.x delivers native bars and Python topics on separate buses."""

    def __init__(self, selectors):
        super().__init__()
        from .catalog_window import _series

        self.types = set()
        for item in selectors:
            if item.data_type is Bar:
                names = item.series if item.bar_types or item.bar_spec else (
                    d.name for d in _series(item.catalog_path, Bar, item.ids))
                self.types.update(map(BarType.from_str, names))

    def on_start(self):
        if self.types:
            self.subscribe_bars(list(self.types))

    def on_bar(self, bar):
        self.publish_message(f"data.bars.{bar.bar_type}", bar)


def _bar_types(cache, *args, **kwargs):
    # Historical profiles ingest external bars. In 2.x the source is mandatory.
    if "aggregation_source" not in kwargs and (not args or isinstance(args[0], InstrumentId)):
        args = (AggregationSource.EXTERNAL, *args)
    return cache.bar_types(*args, **kwargs)


def _is_cache(node):
    return (isinstance(node, ast.Attribute) and node.attr == "cache"
            or isinstance(node, ast.Name) and node.id == "cache")


def adapt(tree):
    changed = set()
    constants = {n.targets[0].id: n.value for n in tree.body if isinstance(n, ast.Assign)
                 and len(n.targets) == 1 and isinstance(n.targets[0], ast.Name) and isinstance(n.value, ast.Constant)}
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom) and (node.module or "").startswith("nautilus_trader.model."):
            changed.add(node.module)
            node.module = "nautilus_ext.fees" if node.module.endswith(".currencies") else "nautilus_trader.model"
        elif isinstance(node, ast.FunctionDef) and node.name in _METHODS:
            changed.add(node.name)
            node.name = _METHODS[node.name]
        elif isinstance(node, ast.Attribute):
            owner, attr = node.value, node.attr
            if attr in _METHODS and (isinstance(owner, ast.Name) and owner.id == "self"
                    or isinstance(owner, ast.Call) and isinstance(owner.func, ast.Name) and owner.func.id == "super"):
                node.attr = _METHODS[attr]
            elif _is_cache(owner) and attr in _CACHE:
                node.attr = _CACHE[attr]
            elif isinstance(owner, ast.Name) and owner.id == "AggressorSide" and attr in ("BUYER", "SELLER"):
                node.attr = attr.removesuffix("ER")
            if attr != node.attr:
                changed.add(attr)
        elif (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
              and node.func.attr == "bar_types" and _is_cache(node.func.value)
              and not any(k.arg == "aggregation_source" for k in node.keywords)
              and not (node.args and isinstance(node.args[0], ast.Attribute)
                       and node.args[0].attr in ("EXTERNAL", "INTERNAL"))):
            node.args.insert(0, node.func.value)
            node.func = ast.copy_location(ast.Name("_az_bar_types", ast.Load()), node.func)
            changed.add("bar_types")
        elif (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
              and node.func.attr in ("subscribe", "unsubscribe")
              and isinstance(node.func.value, ast.Attribute) and node.func.value.attr == "msgbus"):
            topic = node.args[0] if node.args else next((k.value for k in node.keywords if k.arg == "topic"), None)
            value = constants.get(topic.id) if isinstance(topic, ast.Name) else topic
            if isinstance(value, ast.Constant) and value.value in ("alphazonai.session", "data.bars.*"):
                if value.value == "data.bars.*":
                    changed.add(value.value)
                changed.add("msgbus." + node.func.attr)
                node.func.value = node.func.value.value
                node.func.attr += "_topic"
    return sorted(changed)


def load_signal(name, adapted):
    spec = find_spec(name)
    tree = ast.parse(spec.loader.get_source(name), spec.origin)
    changed = adapt(tree)
    if changed:
        adapted[name] = changed
    module = sys.modules[name] = module_from_spec(spec)
    module._az_bar_types = _bar_types
    exec(compile(tree, spec.origin, "exec"), vars(module))
    return module.Signal
