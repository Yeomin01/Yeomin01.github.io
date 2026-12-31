---
title: "gRPC 와 REST 를 한 프로세스에서 — 스키마 하나, 어댑터 둘"
date: 2026-11-10
draft: false
tags: ["gRPC", "REST", "protobuf", "serving", "design"]
categories: ["Systems"]
summary: "내부 서비스는 gRPC 로, 외부 연동과 디버깅은 curl 로 부르고 싶다. REST 모델을 따로 손으로 쓰면 어긋나므로 proto 메시지를 코어 함수의 입출력으로 두고 전송 계층을 얇은 어댑터 둘로 나눈다. 실제로 찍어 본 JSON 변환의 함정, 종료 신호, 포트 중복까지 정리한다."
---

## 소비자가 둘이다

같은 기능을 두 부류가 부른다.

- 내부 서비스는 gRPC가 편하다. 스키마가 엄격하고, 코드가 생성되고, 바이너리라 가볍다.
- 외부 연동과 디버깅은 JSON이 편하다. `curl` 한 줄로 부를 수 있어야 한다.

흔한 시작은 gRPC 서비스를 먼저 만들고 REST 쪽은 pydantic 모델을 손으로 따로 쓰는 것이다. 필드가 세 개일 때는 문제가 없다. 필드가 늘 때마다 proto와 pydantic 두 곳을 고쳐야 하고, 한 곳을 빠뜨리면 두 경로의 응답이 조용히 달라진다.

## 구조: 코어 하나, 어댑터 둘

![스키마와 계산은 한 곳에 두고, gRPC 어댑터와 REST 어댑터는 각자의 형식을 proto 메시지로 번역해 코어에 넘긴다](/images/one_core_two_adapters.svg)

규칙은 셋이다.

- 계산은 함수 하나가 한다. 입력과 출력이 proto 메시지라서 전송 방식을 모른다.
- 어댑터는 번역만 한다. 바이너리나 JSON을 proto 메시지로 바꿔 코어에 넘기고, 결과와 오류를 자기 형식으로 되돌린다.
- 스키마는 proto 한 곳에만 둔다. REST용 모델을 따로 만들지 않는다.

## 코드

스키마는 이게 전부다.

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

스텁을 만든다.

```bash
python -m grpc_tools.protoc -I. --python_out=. --grpc_python_out=. score.proto
```

서버는 한 파일이다. gRPC 서버를 FastAPI의 `lifespan` 안에서 띄워서 `uvicorn` 하나로 두 포트가 같이 열린다.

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


# 전송 방식을 모르는 유일한 구현
async def score(req: pb.ScoreRequest) -> pb.ScoreReply:
    if not req.text.strip():
        raise InvalidInput("text 가 비어 있다")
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
    # 기본값은 같은 포트를 서버 둘이 오류 없이 같이 잡는다. 꺼 둔다
    server = grpc.aio.server(options=[("grpc.so_reuseport", 0)])
    pb_grpc.add_ScoreServiceServicer_to_server(ScoreServicer(), server)
    server.add_insecure_port(GRPC_ADDR)
    await server.start()
    yield  # 여기서부터 REST 가 요청을 받는다
    await server.stop(grace=5)  # uvicorn 이 종료 신호를 받으면 여기로 온다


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

- `score()`가 유일한 구현이다. 잘못된 입력은 `InvalidInput`으로 알린다.
- gRPC 어댑터는 `Servicer` 메서드 하나다. 코어가 던진 오류를 `INVALID_ARGUMENT`로 바꾼다.
- REST 어댑터는 `json_format`으로 JSON과 proto 메시지를 서로 바꾼다. 요청·응답 모델을 따로 쓰지 않으니 필드를 더해도 이 함수는 안 바뀐다.

오류는 이렇게 대응한다.

| 코어에서 | gRPC | REST |
|---|---|---|
| `InvalidInput` | `INVALID_ARGUMENT` | 422 |
| JSON을 못 읽음 | 해당 없음 | 400 |

같은 요청을 두 경로로 보내 응답을 비교했더니 내용이 같았다. gRPC 응답을 REST와 같은 옵션으로 JSON으로 바꿔 대조한 결과다.

## JSON으로 바꿀 때 부딪히는 것

proto 메시지를 JSON으로 바꾸는 `json_format`의 기본값은 REST 관례와 다르다. 같은 응답을 옵션만 바꿔 찍어 봤다.

```
기본          {'items': [...], 'latencyUs': '1234'}
이름 유지     {'items': [...], 'latency_us': '1234'}
0 값도 출력   {'items': [...], 'latency_us': '1234', 'truncated': False}
```

- **이름이 camelCase로 나온다.** `latency_us`가 `latencyUs`가 된다. `preserving_proto_field_name=True`로 원래 이름을 유지한다. 입력은 `topK`와 `top_k`를 둘 다 받아서 입출력이 비대칭이다.
- **0 값 필드가 사라진다.** `truncated=False`가 응답에서 빠진다. 받는 쪽이 없음과 false를 구분하지 못하니 `always_print_fields_with_no_presence=True`를 켠다. 옛 코드에서 보던 `including_default_value_fields`는 protobuf 6.33에서 `TypeError`가 난다.
- **int64는 문자열이다.** `'1234'`로 나온다. JSON을 읽는 쪽, 특히 자바스크립트가 숫자를 double로 다뤄서 큰 정수의 정밀도가 깨지는 것을 피하려는 규칙이다. 받는 쪽에서 변환해야 한다.
- **모르는 필드는 거절된다.** `{"textt": "x"}`는 `ParseError`가 되어 400으로 나간다. 오타를 바로 알려 주는 장점이 있다. 하위 호환이 필요하면 `ignore_unknown_fields=True`를 준다.

## 종료 신호에서 정리가 안 돈다

gRPC 서버를 어디서 정리하느냐에 따라 결과가 달랐다. 서버를 실제 프로세스로 띄워 신호를 보내 확인했다.

| 정리 코드를 둔 곳 | SIGTERM | SIGINT |
|---|---|---|
| `serve()`가 끝난 뒤의 `finally` | 실행 안 됨 | 실행됨 |
| `lifespan`의 종료 구간 | 실행됨 | 실행됨 |

원인은 uvicorn이 종료 신호를 처리하는 방식이다. 정상 종료를 마친 뒤 받았던 신호를 다시 발생시킨다(0.47 소스의 `capture_signals`). SIGTERM의 기본 동작은 프로세스 종료라서 `serve()` 뒤의 코드로 돌아오지 못한다. 컨테이너는 보통 SIGTERM으로 멈추니, `finally`에 둔 정리는 로컬에서 Ctrl-C로 확인할 때만 돌고 배포 환경에서는 안 돈다. `lifespan`의 종료 구간은 `serve()`가 끝나기 전에 실행되어서 두 신호 모두 정리가 돈다.

## 같은 포트를 서버 둘이 잡는다

gRPC 서버는 기본으로 `SO_REUSEPORT`를 켠다. 같은 포트에 서버 둘을 띄웠더니 둘째도 오류 없이 붙었다. 동기 서버와 asyncio 서버 모두 그랬다. 이전 프로세스가 남아 있어도 새 서버가 조용히 뜬다는 뜻이다. `SO_REUSEPORT`는 연결을 소켓들에 나눠 주는 기능이라 요청 일부가 옛 프로세스로 갈 수 있다. 분배가 실제로 일어나는지까지는 재지 않았다.

`grpc.so_reuseport`를 0으로 주면 둘째 바인딩이 `RuntimeError`로 실패한다. 위 서버 코드에 이미 들어 있다.

## 한계와 대안

- **OpenAPI 문서가 약해진다.** 요청 본문을 직접 읽으니 FastAPI가 요청 스키마를 문서로 만들지 못한다. 문서가 중요하면 pydantic 모델을 proto에서 생성하거나, grpc-gateway나 Envoy의 gRPC-JSON 변환 같은 전용 계층을 쓴다.
- **이벤트 루프를 같이 쓴다.** 코어에서 CPU를 오래 잡으면 두 경로가 함께 멈춘다. 무거운 계산은 스레드나 별도 프로세스로 빼고, 요청이 몰리면 [앞선 글](/posts/dynamic-batching-with-asyncio/)의 동적 배칭을 코어 앞에 둔다.
- **Connect 프로토콜은 이 계층을 프레임워크가 대신한다.** 같은 핸들러가 gRPC, gRPC-Web, JSON over HTTP를 받는다. 지원 범위가 구현체마다 달라서 이 글에서는 돌려 보지 않았다.

이 글의 동작은 grpcio 1.80, protobuf 6.33, FastAPI 0.136, uvicorn 0.47에서 확인했다.

## 같이 보기

- [요청은 하나씩 오는데 계산은 묶어서 하고 싶다 — asyncio 동적 배칭](/posts/dynamic-batching-with-asyncio/)
- [토큰마다 따로 고르면 불가능한 태그 열이 나온다 — BERT + CRF](/posts/why-token-tagging-needs-a-crf/)
