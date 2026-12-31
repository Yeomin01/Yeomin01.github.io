---
title: "gRPC and REST in One Process — One Schema, Two Adapters"
date: 2026-11-10
draft: false
tags: ["gRPC", "REST", "protobuf", "serving", "design"]
categories: ["Systems"]
summary: "Internal services want gRPC, while outside integrations and debugging want curl. Hand-writing the REST models drifts, so this post makes proto messages the input and output of one core function and splits the transport into two thin adapters. It also covers the JSON conversion pitfalls I printed, signal handling on shutdown, and two servers on one port."
---

## Two kinds of consumers

Two groups call the same function.

- Internal services like gRPC: a strict schema, generated code, and a compact binary format.
- Outside integrations and debugging like JSON. It should work with one `curl` line.

A common start is to build the gRPC service first and then hand-write pydantic models for REST. With three fields that is fine. Every new field then means editing both the proto and the pydantic model, and if you miss one, the two paths quietly start returning different responses.

## Structure: one core, two adapters

![The schema and the computation live in one place; the gRPC adapter and the REST adapter each translate their own format into a proto message and hand it to the core](/images/one_core_two_adapters_en.svg)

Three rules.

- One function does the computation. Its input and output are proto messages, so it knows nothing about the transport.
- Adapters only translate. They turn bytes or JSON into a proto message, pass it to the core, and turn the result and errors back into their own format.
- The schema lives in the proto file only. There are no separate REST models.

## Code

The schema is all of this.

```proto
syntax = "proto3";
package demo.v1;

service ScoreService {
  rpc Score(ScoreRequest) returns (ScoreReply);
}

message ScoreRequest {
  string text = 1;
  int32 top_k = 2;
}

message ScoreItem {
  string label = 1;
  float score = 2;
}

message ScoreReply {
  repeated ScoreItem items = 1;
  int64 latency_us = 2;
  bool truncated = 3;
}
```

Generate the stubs.

```bash
python -m grpc_tools.protoc -I. --python_out=. --grpc_python_out=. score.proto
```

The server is one file. It starts the gRPC server inside FastAPI's `lifespan`, so a single `uvicorn` command opens both ports.

```python
from contextlib import asynccontextmanager

import grpc
from fastapi import FastAPI, HTTPException, Request, Response
from google.protobuf import json_format

import score_pb2 as pb
import score_pb2_grpc as pb_grpc

GRPC_ADDR = "127.0.0.1:50051"


class InvalidInput(ValueError):
    pass


# the only implementation, transport-agnostic
async def score(req: pb.ScoreRequest) -> pb.ScoreReply:
    if not req.text.strip():
        raise InvalidInput("text is empty")
    words = sorted(set(req.text.split()), key=lambda w: (-len(w), w))
    top_k = req.top_k or 3
    items = [pb.ScoreItem(label=w, score=len(w) / 10) for w in words[:top_k]]
    return pb.ScoreReply(items=items, latency_us=1234, truncated=len(words) > top_k)


class ScoreServicer(pb_grpc.ScoreServiceServicer):
    async def Score(self, request, context):
        try:
            return await score(request)
        except InvalidInput as e:
            await context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(e))


@asynccontextmanager
async def lifespan(app):
    # by default two servers can bind the same port without any error. Turn that off
    server = grpc.aio.server(options=[("grpc.so_reuseport", 0)])
    pb_grpc.add_ScoreServiceServicer_to_server(ScoreServicer(), server)
    server.add_insecure_port(GRPC_ADDR)
    await server.start()
    yield  # REST starts accepting requests from here
    # uvicorn lands here when it receives a termination signal
    await server.stop(grace=5)


app = FastAPI(lifespan=lifespan)


@app.post("/v1/score")
async def score_rest(request: Request):
    try:
        req = json_format.Parse(await request.body(), pb.ScoreRequest())
    except json_format.ParseError as e:
        raise HTTPException(400, str(e))
    try:
        reply = await score(req)
    except InvalidInput as e:
        raise HTTPException(422, str(e))
    body = json_format.MessageToJson(
        reply,
        preserving_proto_field_name=True,
        always_print_fields_with_no_presence=True,
    )
    return Response(body, media_type="application/json")
```

```bash
uvicorn server:app    # REST :8000, gRPC :50051
```

- `score()` is the only implementation. Bad input is reported with `InvalidInput`.
- The gRPC adapter is one servicer method. It turns the core's error into `INVALID_ARGUMENT`.
- The REST adapter converts between JSON and the proto message with `json_format`. There are no separate request or response models, so adding a field does not touch this function.

Errors map like this.

| From the core | gRPC | REST |
|---|---|---|
| `InvalidInput` | `INVALID_ARGUMENT` | 422 |
| JSON cannot be read | not applicable | 400 |

I sent the same request down both paths and compared the responses. They matched, after converting the gRPC reply to JSON with the same options the REST side uses.

## What bites when you convert to JSON

The defaults of `json_format` differ from REST conventions. I printed the same response while changing only the options.

```
default          {'items': [...], 'latencyUs': '1234'}
keep names       {'items': [...], 'latency_us': '1234'}
print zeros too  {'items': [...], 'latency_us': '1234', 'truncated': False}
```

- **Names come out in camelCase.** `latency_us` becomes `latencyUs`. `preserving_proto_field_name=True` keeps the original. Input accepts both `topK` and `top_k`, so input and output are asymmetric.
- **Zero-valued fields vanish.** `truncated=False` is missing from the response. The receiver cannot tell absent from false, so turn on `always_print_fields_with_no_presence=True`. The older `including_default_value_fields` you may remember from old code raises `TypeError` in protobuf 6.33.
- **int64 is a string.** It comes out as `'1234'`. The rule exists so that readers that treat numbers as doubles, JavaScript in particular, do not lose precision on large integers. The receiver has to convert.
- **Unknown fields are rejected.** `{"textt": "x"}` becomes a `ParseError` and goes out as a 400. That catches typos right away. For forward compatibility pass `ignore_unknown_fields=True`.

## Shutdown: cleanup that does not run

Where you clean up the gRPC server changed the outcome. I ran the server as a real process and sent it signals.

| Where the cleanup code lives | SIGTERM | SIGINT |
|---|---|---|
| `finally` after `serve()` returns | did not run | ran |
| shutdown part of `lifespan` | ran | ran |

The cause is how uvicorn handles termination signals. After finishing a graceful shutdown it re-raises the signal it caught (`capture_signals` in the 0.47 source). The default action for SIGTERM is to end the process, so execution never returns to the code after `serve()`. Containers usually stop with SIGTERM, so cleanup in a `finally` runs when you check with Ctrl-C locally and not in deployment. The shutdown part of `lifespan` runs before `serve()` finishes, so both signals trigger the cleanup.

## Two servers on one port

A gRPC server turns on `SO_REUSEPORT` by default. I started two servers on the same port and the second attached without any error, for both the sync and the asyncio server. A new server starts quietly even if the old process is still there. `SO_REUSEPORT` spreads connections across sockets, so some requests can reach the old process. I did not measure whether the spreading actually happens.

Setting `grpc.so_reuseport` to 0 makes the second bind fail with a `RuntimeError`. The server code above already has it.

## Limits and alternatives

- **OpenAPI docs get weaker.** Reading the request body by hand means FastAPI cannot generate a request schema for the docs. If docs matter, generate pydantic models from the proto, or use a dedicated layer such as grpc-gateway or Envoy's gRPC-JSON transcoder.
- **Both paths share one event loop.** If the core holds the CPU for long, both stall together. Move heavy compute to a thread or another process, and when requests pile up put the dynamic batching from [the earlier post](/en/posts/dynamic-batching-with-asyncio/) in front of the core.
- **The Connect protocol hands this layer to the framework.** One handler accepts gRPC, gRPC-Web, and JSON over HTTP. Support varies by implementation, so I did not run it here.

The behavior in this post was checked on grpcio 1.80, protobuf 6.33, FastAPI 0.136, and uvicorn 0.47.

## See also

- [Requests Arrive One at a Time, but Compute Likes Batches — Dynamic Batching with asyncio](/en/posts/dynamic-batching-with-asyncio/)
- [Picking Each Token Alone Produces Impossible Tag Sequences — BERT + CRF](/en/posts/why-token-tagging-needs-a-crf/)
