---
title: "요청은 하나씩 오는데 계산은 묶어서 하고 싶다 — asyncio 동적 배칭"
date: 2026-11-10
draft: false
tags: ["serving", "batching", "asyncio", "throughput", "MLOps"]
categories: ["MLOps"]
summary: "요청은 따로 도착하지만 모델은 묶어서 돌릴 때 효율이 좋다. 첫 요청이 온 뒤 잠깐만 모아 한 번에 계산하는 동적 배칭을 asyncio 로 직접 만들고, 기다리는 시간이 언제 이득이고 언제 손해인지 가짜 모델로 재 본다."
---

## 묶으면 왜 빨라지나

모델 호출 한 번의 비용은 대략 이렇게 나뉜다.

```
시간 = 고정 비용 + 항목 수 × 항목당 비용
```

가중치를 읽고 커널을 띄우는 고정 비용은 입력이 하나든 서른둘이든 대체로 비슷하다. 요청을 하나씩 계산하면 이 고정 비용을 매번 낸다. 여럿을 묶으면 한 번만 내고 요청들이 나눠 진다.

문제는 요청이 묶여서 오지 않는다는 점이다. 사용자마다 따로 도착한다. 그래서 서버가 받아서 잠깐 모았다가 묶어 계산해야 한다. 이게 동적 배칭이다.

## 모으는 규칙은 둘이다

![요청이 하나씩 도착하면 첫 요청부터 max_wait 동안 모으고, 묶음 하나를 한 번에 계산해 결과를 각자에게 돌려준다. 계산 중에 온 요청은 다음 묶음으로 간다](/images/dynamic_batching_timeline.svg)

묶음은 두 조건 중 먼저 오는 쪽에서 닫힌다.

- 묶음이 `max_batch`개로 찼다.
- 첫 요청이 온 뒤 `max_wait`가 지났다.

`max_wait`가 지연과 처리량을 맞바꾸는 손잡이다. 크게 잡으면 묶음이 커져 처리량은 오르지만 첫 요청이 그만큼 늦어진다.

## 구현

요청마다 `future`를 하나 만들어 큐에 넣고, 워커 하나가 큐에서 묶음을 꺼내 계산한 뒤 `future`에 결과를 채운다. 호출한 쪽은 자기 `future`를 기다린다.

```python
import asyncio


class DynamicBatcher:
    def __init__(self, infer_batch, max_batch=32, max_wait=0.005, max_queue=1024):
        # async def (입력 리스트) -> 같은 길이의 출력 리스트
        self._infer_batch = infer_batch
        self._max_batch = max_batch
        self._max_wait = max_wait  # 첫 요청이 온 뒤 더 기다려 주는 최대 시간(초)
        # 가득 차면 submit 이 기다린다
        self._queue = asyncio.Queue(maxsize=max_queue)
        self._worker = None

    def start(self):
        self._worker = asyncio.create_task(self._run())

    async def submit(self, item):
        fut = asyncio.get_running_loop().create_future()
        await self._queue.put((item, fut))
        return await fut  # 내 결과가 채워질 때까지 기다린다

    async def _collect(self):
        batch = [await self._queue.get()]  # 첫 요청이 올 때까지는 그냥 잔다
        deadline = asyncio.get_running_loop().time() + self._max_wait
        try:
            async with asyncio.timeout_at(deadline):
                while len(batch) < self._max_batch:
                    batch.append(await self._queue.get())
        except TimeoutError:
            pass  # 시간 끝. 모인 만큼만 처리한다
        return batch

    async def _run(self):
        while True:
            batch = await self._collect()
            # 끊긴 요청은 계산하지 않는다
            batch = [(x, f) for x, f in batch if not f.cancelled()]
            if not batch:
                continue
            try:
                outputs = await self._infer_batch([x for x, _ in batch])
                if len(outputs) != len(batch):
                    raise RuntimeError("출력 개수가 입력과 다르다")
            except Exception as exc:  # 한 묶음이 실패해도 워커는 계속 돈다
                for _, f in batch:
                    if not f.done():
                        f.set_exception(exc)
                continue
            for (_, f), y in zip(batch, outputs):
                if not f.done():  # 그 사이 클라이언트가 끊었을 수 있다
                    f.set_result(y)
```

짚어 볼 곳이 몇 군데 있다.

- `_collect`는 첫 요청이 올 때까지는 그냥 기다리고, 그 순간부터 마감을 잰다. 큐에 이미 쌓인 요청은 기다림 없이 바로 꺼내진다. 그래서 `max_wait=0`이어도 쌓여 있던 요청은 한 묶음으로 나간다.
- `_run`은 끊긴 요청을 건너뛴다. 클라이언트가 먼저 끊은 요청까지 계산하면 낭비다.
- 계산이 예외를 던지면 그 묶음의 `future` 전부에 예외를 넣는다. 안 그러면 호출한 쪽이 영원히 기다린다. 출력 개수가 입력과 다른 모델 버그도 같은 경로로 잡는다.
- `done()` 확인은 그 사이 `future`가 취소됐을 때 `InvalidStateError`가 나는 것을 막는다.

결과가 입력과 맞게 돌아오는지, 묶음 상한을 지키는지, 쌓인 요청을 한 번에 가져가는지, 예외가 전파되고 워커가 살아 있는지, 취소된 요청을 계산하지 않는지, 출력 개수가 틀리면 오류로 알리는지를 따로 시험했다. 혼자 보낸 요청은 `max_wait`를 50ms로 줬을 때 50ms가 걸렸다. 기다리는 만큼 그대로 늦어진다.

## 가짜 모델로 재 보기

계산 한 번을 `asyncio.sleep`으로 흉내 냈다. 고정 비용 10ms에 항목당 0.5ms다. 배칭이 없는 쪽은 장치가 한 번에 하나만 계산하도록 락으로 묶었다. 요청은 푸아송 분포로 도착시켜 3초 동안 보냈고, 조건마다 세 번 돌려 중앙값을 냈다.

p95 지연과 평균 묶음 크기다.

| 설정 | 초당 40건 | 초당 80건 | 초당 300건 |
|---|---|---|---|
| 배칭 없음 | 29 ms | 93 ms | 6,597 ms |
| `max_wait` 0 | 22 ms · 1.1개 | 23 ms · 1.3개 | 26 ms · 3.7개 |
| `max_wait` 2ms | 24 ms · 1.2개 | 25 ms · 1.5개 | 29 ms · 4.4개 |
| `max_wait` 10ms | 33 ms · 1.6개 | 33 ms · 2.2개 | 39 ms · 7.3개 |

요청 32개를 동시에 계속 밀어 넣는 조건에서는 배칭 없음이 초당 90건, `max_wait` 0이 초당 1,172건으로 약 13배 차이가 났다.

읽을 수 있는 것은 이렇다.

- **초당 300건에서 배칭 없는 쪽은 감당하지 못한다.** 한 번에 하나씩 11ms가 걸려서 한계가 초당 90건 안팎이고, 그 이상은 대기열이 쌓인다. 6.6초는 3초 동안 보낸 값이고 더 오래 보내면 계속 는다.
- **`max_wait` 0이 모든 구간에서 가장 좋았다.** 계산하는 10ms 동안 다음 요청이 알아서 쌓이니, 따로 기다려 주지 않아도 묶음이 생긴다. 부하가 오르면 묶음도 저절로 커진다(1.1개에서 3.7개).
- **`max_wait`를 늘리면 묶음은 커지지만 지연이 그만큼 는다.** 초당 40건에서는 묶음이 1.6개밖에 안 되는데 p50이 11ms에서 22ms로 두 배가 됐다. 요청이 드물 때 기다림은 순수한 손해다.

이 모델에서는 `max_wait`가 이득인 구간이 안 나왔다. 계산이 도착 간격보다 길어서 계산 시간이 이미 모으는 창 노릇을 했기 때문이다. 계산이 훨씬 짧거나 묶음 크기에 따른 효율 곡선이 다른 모델이면 결과가 달라질 수 있다. 가짜 모델 하나로 본 경향이니 실제 모델은 자기 비용 곡선으로 다시 재야 한다.

## 빠뜨리기 쉬운 것

- **블로킹 호출.** 모델 호출이 이벤트 루프를 막으면 계산하는 동안 요청을 받지도 못한다. `run_in_executor`나 별도 프로세스로 계산을 빼서, `_infer_batch`가 기다리는 동안에도 루프가 돌게 한다.
- **한 요청이 묶음을 망친다.** 입력 하나가 예외를 내면 같은 묶음 전원이 실패한다. 입력 검증은 `submit` 앞에서 하거나, 묶음이 실패했을 때 하나씩 다시 시도한다.
- **길이 편차.** 입력 길이가 들쭉날쭉하면 가장 긴 것에 맞춰 패딩해서 계산이 낭비된다. 길이 구간별로 큐를 나눈다.
- **큐 상한.** `max_queue`는 역압이다. 상한이 없으면 감당 못 하는 부하에서 메모리와 지연이 같이 끝없이 는다.
- **종료.** 워커를 멈출 때 큐에 남은 `future`를 실패로 닫지 않으면 호출한 쪽이 매달린다.

## 재현 코드

위 표를 만든 코드다. 위의 `DynamicBatcher`를 `batcher.py`로 저장해 두고 돌린다.

```python
import asyncio
import random
import statistics

from batcher import DynamicBatcher

OVERHEAD, PER_ITEM = 0.010, 0.0005  # 고정 10ms + 항목당 0.5ms 를 흉내 낸 가짜 모델


def make_call(wait, sizes):
    async def infer_batch(xs):
        sizes.append(len(xs))
        await asyncio.sleep(OVERHEAD + PER_ITEM * len(xs))
        return xs

    if wait is None:  # 배칭 없음. 장치는 한 번에 하나만 계산한다
        lock = asyncio.Lock()

        async def call(x):
            async with lock:
                return (await infer_batch([x]))[0]

        return call
    batcher = DynamicBatcher(infer_batch, max_wait=wait)
    batcher.start()
    return batcher.submit


async def open_loop(wait, rate, seed, seconds=3.0):  # 푸아송 도착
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


# 동시 요청 수를 고정하고 계속 보낸다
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
    return done / (loop.time() - t0)  # 초당 처리 건수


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

파이썬 3.12에서 돌렸다. 단건이 11ms로 나오는 것은 `asyncio.sleep`이 실제로 조금 더 자기 때문이다.

## 같이 보기

- [gRPC 와 REST 를 한 프로세스에서 — 스키마 하나, 어댑터 둘](/posts/one-schema-two-adapters-grpc-rest/)
- [토큰마다 따로 고르면 불가능한 태그 열이 나온다 — BERT + CRF](/posts/why-token-tagging-needs-a-crf/)
