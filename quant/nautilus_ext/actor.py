"""Propagate Python callback failures across the Nautilus 2 event loop."""
from functools import wraps

from nautilus_trader.common import DataActor, DataActorConfig
from nautilus_trader.model import ActorId


def callback(handler):
    # rc12 logs Python timer and topic failures and continues the replay.
    @wraps(handler)
    def checked(*args, **kwargs):
        try:
            return handler(*args, **kwargs)
        except Exception as exc:
            if Callbacks.error is None:
                Callbacks.error = exc
            raise

    return checked


class Callbacks:
    error = None

    def __init_subclass__(cls):
        super().__init_subclass__()
        for name, method in vars(cls).items():
            if name.startswith("on_") and callable(method):
                setattr(cls, name, callback(method))

    def subscribe_topic(self, topic, handler, priority=0):
        subscriptions = self.__dict__.setdefault("_topics", {})
        subscriptions[topic, handler] = checked = callback(handler)
        super().subscribe_topic(topic, checked, priority)

    def unsubscribe_topic(self, topic, handler):
        super().unsubscribe_topic(topic, self._topics.pop((topic, handler)))


class Actor(Callbacks, DataActor):
    def __new__(cls, *args, component_id=None, **kwargs):
        return super().__new__(cls, DataActorConfig(actor_id=ActorId(component_id or cls.__name__)))


def check_callbacks():
    exc, Callbacks.error = Callbacks.error, None
    if exc is not None:
        raise exc
