---
title: "Requests Arrive One at a Time, but Compute Likes Batches — Dynamic Batching with asyncio"
date: 2026-11-10
draft: false
tags: ["serving", "batching", "asyncio", "throughput", "MLOps"]
categories: ["MLOps"]
summary: "Requests arrive separately, but a model runs more efficiently on batches. This post builds dynamic batching in asyncio: collect for a short window after the first request, then compute once. A fake model shows when the wait pays off and when it only costs latency."
---

## Why batching is faster

The cost of one model call splits roughly like this.

```
time = fixed cost + items × cost per item
```

The fixed cost of loading weights and launching kernels is roughly the same whether the input holds one item or thirty-two. Computing requests one by one pays it every time. A batch pays it once and the requests share it.

The catch is that requests do not arrive as a batch. Each user sends their own. So the server has to receive them, hold them briefly, and compute them together. That is dynamic batching.

## Two rules for collecting

![Requests arrive one by one, the first one starts a max_wait window, the batch is computed once and each result goes back to its caller. A request that arrives during the compute goes to the next batch](/images/dynamic_batching_timeline_en.svg)

A batch closes on whichever condition comes first.

- The batch holds `max_batch` items.
- `max_wait` has passed since the first request arrived.

`max_wait` is the knob that trades latency for throughput. Set it high and batches grow, so throughput rises, but the first request waits that much longer.

## Implementation

Each request puts a `future` on a queue. One worker pulls a batch from the queue, computes it, and fills in each `future`. The caller awaits its own `future`.

```python
import asyncio


class DynamicBatcher:
    def __init__(self, infer_batch, max_batch=32, max_wait=0.005, max_queue=1024):
        # async def (list of inputs) -> list of outputs, same length
        self._infer_batch = infer_batch
        self._max_batch = max_batch
        # how long to keep collecting after the first request (seconds)
        self._max_wait = max_wait
        # when full, submit waits (back-pressure)
        self._queue = asyncio.Queue(maxsize=max_queue)
        self._worker = None

    def start(self):
        self._worker = asyncio.create_task(self._run())

    async def submit(self, item):
        fut = asyncio.get_running_loop().create_future()
        await self._queue.put((item, fut))
        return await fut  # wait until my result is filled in

    async def _collect(self):
        batch = [await self._queue.get()]  # sleep until the first request arrives
        deadline = asyncio.get_running_loop().time() + self._max_wait
        try:
            async with asyncio.timeout_at(deadline):
                while len(batch) < self._max_batch:
                    batch.append(await self._queue.get())
        except TimeoutError:
            pass  # time is up; process what we have
        return batch

    async def _run(self):
        while True:
            batch = await self._collect()
            # skip requests the caller gave up on
            batch = [(x, f) for x, f in batch if not f.cancelled()]
            if not batch:
                continue
            try:
                outputs = await self._infer_batch([x for x, _ in batch])
                if len(outputs) != len(batch):
                    raise RuntimeError("output count differs from input count")
            except Exception as exc:  # a failed batch must not kill the worker
                for _, f in batch:
                    if not f.done():
                        f.set_exception(exc)
                continue
            for (_, f), y in zip(batch, outputs):
                if not f.done():  # the caller may have left in the meantime
                    f.set_result(y)
```

A few spots deserve a look.

- `_collect` simply waits for the first request and only then starts the deadline clock. Requests already sitting in the queue come out without any waiting. So even with `max_wait=0`, whatever has piled up leaves as one batch.
- `_run` skips cancelled requests. Computing something the client already abandoned is waste.
- If the computation raises, every `future` in that batch gets the exception. Otherwise the callers wait forever. A model bug that returns the wrong number of outputs takes the same path.
- The `done()` check prevents an `InvalidStateError` when a `future` was cancelled in the meantime.

I tested these separately: results map back to the right inputs, the batch size cap holds, queued requests leave together, exceptions propagate while the worker survives, cancelled requests are not computed, and a wrong output count surfaces as an error. A lone request with `max_wait` set to 50 ms took 50 ms. The wait is paid in full.

## Measuring with a fake model

I imitated one computation with `asyncio.sleep`: 10 ms fixed plus 0.5 ms per item. For the no-batching case a lock lets the device compute one request at a time. Requests arrive as a Poisson process for 3 seconds, and each condition ran three times with the median reported.

p95 latency and mean batch size:

| Setting | 40 req/s | 80 req/s | 300 req/s |
|---|---|---|---|
| No batching | 29 ms | 93 ms | 6,597 ms |
| `max_wait` 0 | 22 ms · 1.1 | 23 ms · 1.3 | 26 ms · 3.7 |
| `max_wait` 2 ms | 24 ms · 1.2 | 25 ms · 1.5 | 29 ms · 4.4 |
| `max_wait` 10 ms | 33 ms · 1.6 | 33 ms · 2.2 | 39 ms · 7.3 |

With 32 requests kept in flight at all times, no batching reached 90 req/s and `max_wait` 0 reached 1,172 req/s, about 13 times more.

What the numbers say:

- **At 300 req/s the unbatched setup cannot keep up.** One request at a time costs 11 ms, so the ceiling is around 90 req/s and the queue grows beyond that. The 6.6 seconds is what 3 seconds of traffic produced. Send longer and it keeps growing.
- **`max_wait` 0 was best everywhere.** During the 10 ms of compute the next requests pile up on their own, so batches form without any deliberate waiting. As load rises the batches grow by themselves (1.1 to 3.7).
- **A longer `max_wait` makes bigger batches but adds the same amount of latency.** At 40 req/s the mean batch is only 1.6, yet p50 doubled from 11 ms to 22 ms. When requests are sparse, waiting is pure loss.

In this model there was no regime where `max_wait` paid off. The compute is longer than the arrival gap, so the compute time already acts as the collection window. If compute is much shorter, or the efficiency curve over batch size is different, the result may differ. This is the trend from one fake model, so measure a real model against its own cost curve.

## Easy to miss

- **Blocking calls.** If the model call blocks the event loop, the server cannot even accept requests while computing. Move the computation to `run_in_executor` or another process so the loop keeps running while `_infer_batch` waits.
- **One request spoils the batch.** If one input raises, everyone in the batch fails. Validate before `submit`, or retry the items one by one when a batch fails.
- **Length variance.** Ragged inputs get padded to the longest one, which wastes compute. Split the queue by length bucket.
- **Queue limit.** `max_queue` is back-pressure. Without a bound, memory and latency both grow without end under a load you cannot serve.
- **Shutdown.** When stopping the worker, fail the `future`s left in the queue or the callers hang.

## Reproduction code

This is the code that produced the table. Save the `DynamicBatcher` above as `batcher.py` and run it.

```python
import asyncio
import random
import statistics

from batcher import DynamicBatcher

OVERHEAD, PER_ITEM = 0.010, 0.0005  # a fake model: 10 ms fixed + 0.5 ms per item


def make_call(wait, sizes):
    async def infer_batch(xs):
        sizes.append(len(xs))
        await asyncio.sleep(OVERHEAD + PER_ITEM * len(xs))
        return xs

    if wait is None:  # no batching. The device computes one request at a time
        lock = asyncio.Lock()

        async def call(x):
            async with lock:
                return (await infer_batch([x]))[0]

        return call
    batcher = DynamicBatcher(infer_batch, max_wait=wait)
    batcher.start()
    return batcher.submit


async def open_loop(wait, rate, seed, seconds=3.0):  # Poisson arrivals
    sizes, lats = [], []
    call = make_call(wait, sizes)
    loop = asyncio.get_running_loop()
    rng = random.Random(seed)

    async def one():
        t0 = loop.time()
        await call(0)
        lats.append(loop.time() - t0)

    tasks, t = [], loop.time()
    end = t + seconds
    while (t := t + rng.expovariate(rate)) < end:
        await asyncio.sleep(max(0, t - loop.time()))
        tasks.append(asyncio.create_task(one()))
    await asyncio.gather(*tasks)
    lats.sort()
    return {
        "p50": lats[len(lats) // 2] * 1000,
        "p95": lats[int(len(lats) * 0.95)] * 1000,
        "batch": statistics.mean(sizes),
    }


# keep a fixed number of requests in flight
async def closed_loop(wait, clients=32, seconds=2.0):
    sizes, done = [], 0
    call = make_call(wait, sizes)
    loop = asyncio.get_running_loop()
    stop = loop.time() + seconds

    async def client():
        nonlocal done
        while loop.time() < stop:
            await call(0)
            done += 1

    t0 = loop.time()
    await asyncio.gather(*(client() for _ in range(clients)))
    return done / (loop.time() - t0)  # requests per second


def med(runs, key):
    return statistics.median(r[key] for r in runs)


if __name__ == "__main__":
    for rate in (40, 80, 300):
        for wait in (None, 0, 0.002, 0.010):
            runs = [asyncio.run(open_loop(wait, rate, seed))
                    for seed in (11, 12, 13)]
            print(f"{rate:3d}/s wait={wait} p50 {med(runs, 'p50'):.1f}ms "
                  f"p95 {med(runs, 'p95'):.1f}ms batch {med(runs, 'batch'):.2f}",
                  flush=True)
    for wait in (None, 0):
        rates = [asyncio.run(closed_loop(wait)) for _ in range(3)]
        print(f"32 in flight wait={wait}: {statistics.median(rates):.0f}/s",
              flush=True)
```

I ran it on Python 3.12. A single request shows 11 ms because `asyncio.sleep` oversleeps slightly.

## See also

- [gRPC and REST in One Process — One Schema, Two Adapters](/en/posts/one-schema-two-adapters-grpc-rest/)
- [Picking Each Token Alone Produces Impossible Tag Sequences — BERT + CRF](/en/posts/why-token-tagging-needs-a-crf/)
