"""Compare native calls including conversion overhead with Python on the same inputs."""
from pathlib import Path
from statistics import median
from time import process_time
from timeit import repeat
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'quant'))
from nautilus_ext import rank

native = rank._native_ranks
assert native, 'Build the Rust extension first'
ratios = [((i % 1000-500)*10**15, (i % 500+1)*10**16) for i in range(10000)]
scores = [(i*37 % 3000)/(1+i % 5) for i in range(10000)]
for name, fn, values in [('ratios', rank._ratio_ranks, ratios), ('scores', rank._double_ranks, scores)]:
    times = []
    for impl in (None, native):
        rank._native_ranks = impl
        if impl is None:
            expected = fn(values)
        else:
            assert expected == fn(values)
        samples = repeat(lambda: fn(values), number=30, repeat=5, timer=process_time)
        times.append(median(samples)*1000/30)
    print(name, 'Python / Rust ms', *times, 'speedup', times[0]/times[1])
