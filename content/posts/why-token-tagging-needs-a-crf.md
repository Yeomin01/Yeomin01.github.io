---
title: "토큰마다 따로 고르면 불가능한 태그 열이 나온다 — BERT + CRF"
date: 2026-11-10
draft: false
tags: ["NER", "CRF", "BERT", "sequence-labeling"]
categories: ["ML"]
summary: "BIO 태깅에서 토큰별 분류기는 O 다음에 I-PER 같은 불가능한 조합을 낼 수 있다. CRF는 태그 사이의 전이 점수를 함께 학습해 문장 전체에서 가장 좋은 경로를 고른다. 손으로 정한 점수로 경로 27개를 전부 계산해 보고, 서브워드 정렬까지 처리한 BERT + CRF 코드를 정리한다."
---

## BIO 태깅과 불가능한 조합

개체명 인식은 토큰마다 태그를 붙이는 문제다. 흔한 표기가 BIO다. 개체가 시작하는 토큰에 `B-`, 이어지는 토큰에 `I-`, 개체가 아니면 `O`를 붙인다.

```
홍      길동    은     서울    로     갔다
B-PER   I-PER   O      B-LOC   O      O
```

`I-PER`는 앞에 `B-PER`나 `I-PER`가 있을 때만 말이 된다. 그런데 BERT 위에 선형 분류기만 얹어 토큰마다 독립적으로 고르면 모델이 이 제약을 모른다. `O` 다음에 `I-PER`를 내는 열이 나올 수 있다. 시작이 없는 개체다. 이 구간을 버릴지 고칠지는 후처리가 따로 정해야 한다.

## CRF가 더하는 것

CRF는 점수를 두 종류로 나눈다.

- emission: 토큰 하나가 각 태그일 점수. 인코더가 낸다.
- transition: 태그 하나 다음에 어떤 태그가 올 수 있는지의 점수. CRF가 학습한다.

경로 하나의 점수는 시작 전이, 토큰별 emission의 합, 인접한 태그 사이 전이의 합, 끝 전이를 더한 값이다. 학습은 정답 경로의 점수가 가능한 모든 경로 사이에서 높아지게 하고, 추론은 점수가 가장 큰 경로를 Viterbi 알고리즘으로 찾는다.

![토큰마다 최고점을 고르면 O, I-PER, O가 나오지만, 전이 점수까지 더해 경로 전체에서 고르면 B-PER, I-PER, O가 1위가 된다](/images/crf_viterbi_lattice.svg)

그림의 숫자는 설명용으로 손으로 정했다. 태그 셋, 토큰 셋이라 가능한 경로가 3³ = 27개다. 전부 계산해서 `pytorch-crf`의 `decode` 결과와 대조했고 Viterbi가 고른 경로가 전수 계산의 1위와 같았다. 로그우도도 "경로 점수 − 모든 경로 점수의 log-sum-exp"와 일치했다.

| 순위 | 경로 | 점수 |
|---|---|---|
| 1 | B-PER I-PER O | 6.7 |
| 2 | B-PER I-PER I-PER | 5.4 |
| 3 | O O O | 4.9 |
| 4 | B-PER O O | 4.5 |
| 5 | O B-PER O | 4.2 |
| 12 | O I-PER O (토큰별 최고점 조합) | 1.8 |

토큰별로 최고점을 고르면 12위 경로가 나온다. 1위와의 점수 차이는 4.9이고, 경로 확률로 따지면 134배 차이다. `O` 다음 `I-PER`의 전이 점수가 −4.0이라서, 토큰별 최고점 조합은 emission 합이 5.4로 가장 큰데도 경로 점수는 1.8까지 떨어진다.

## 코드

```python
import torch
import torch.nn as nn
from torch.nn.utils.rnn import pad_sequence
from torchcrf import CRF
from transformers import AutoModel


def first_subword_mask(word_ids):
    # 토크나이저의 word_ids() 결과에서 단어의 첫 서브워드 자리만 True 로 만든다
    prev, mask = None, []
    for w in word_ids:
        mask.append(w is not None and w != prev)
        prev = w
    return mask


class BertCrfTagger(nn.Module):
    def __init__(self, encoder_name, num_tags):
        super().__init__()
        self.encoder = AutoModel.from_pretrained(encoder_name)
        self.dropout = nn.Dropout(0.1)
        self.classifier = nn.Linear(self.encoder.config.hidden_size, num_tags)
        self.crf = CRF(num_tags, batch_first=True)

    def _word_emissions(self, input_ids, attention_mask, first_mask):
        h = self.encoder(
            input_ids=input_ids, attention_mask=attention_mask
        ).last_hidden_state
        e = self.classifier(self.dropout(h))  # (B, T, K) 서브워드마다 태그 점수
        # 첫 서브워드만 모아 단어 열로
        words = [e[b][first_mask[b]] for b in range(e.size(0))]
        lengths = torch.tensor([len(w) for w in words], device=e.device)
        padded = pad_sequence(words, batch_first=True)  # (B, W, K)
        mask = (torch.arange(padded.size(1), device=e.device)[None, :]
                < lengths[:, None])
        return padded, mask

    def forward(self, input_ids, attention_mask, first_mask, tags=None):
        emissions, mask = self._word_emissions(
            input_ids, attention_mask, first_mask)
        # tags: (B, W) 단어 단위 정답. 패딩 자리는 0 이어도 된다
        if tags is not None:
            return -self.crf(emissions, tags, mask=mask, reduction="mean")
        return self.crf.decode(emissions, mask=mask)  # 단어 단위 태그 열의 리스트
```

눈여겨볼 곳이 셋이다.

- **서브워드가 아니라 단어 단위로 CRF를 돌린다.** 단어의 첫 서브워드 점수만 모아 단어 열을 만든다. 나머지 서브워드 자리를 마스크로 가려서 넘기면 안 된다. 이 CRF는 마스크가 앞쪽부터 이어져 있다고 가정해서, 둘째 자리를 가린 마스크의 로그우도가 같은 단어들만 모아 붙인 입력과 달랐다(−1.37 대 −4.98, 무작위 전이 점수로 시험했다). 오류 없이 값이 틀린다. 가린 자리의 정답을 `-100`으로 두면 태그가 33개일 때 `IndexError: index -100 is out of bounds for dimension 1 with size 33`로 죽고, 태그가 100개를 넘으면 그것도 오류 없이 지나간다.
- **디코딩 결과가 단어 단위로 바로 나온다.** 서브워드 위치를 단어로 되돌리는 코드가 필요 없다.
- **첫 위치는 항상 켜져 있어야 한다.** 단어가 하나도 없는 문장은 `ValueError: mask of the first timestep must all be on`이 난다. 미리 걸러야 한다.

작은 무작위 BERT로 손실 계산, 역전파, 디코딩 길이가 단어 수와 같은지를 확인했다.

## 불가능한 전이를 구조로 막기

학습된 전이 점수가 `O → I-PER`를 크게 깎아도 0을 보장하지는 않는다. 아예 막으려면 불가능한 칸을 아주 작은 값으로 못박는다.

```python
import torch

# 0=O 1=B-PER 2=I-PER 3=B-LOC 4=I-LOC
I_OF = {2: 1, 4: 3}  # I-x 는 같은 종류의 B-x 나 I-x 뒤에만 올 수 있다


def forbid_invalid(crf):
    with torch.no_grad():
        for i_tag, b_tag in I_OF.items():
            crf.start_transitions[i_tag] = -1e4  # 문장을 I 로 시작할 수 없다
            for prev in range(crf.num_tags):
                if prev not in (b_tag, i_tag):
                    crf.transitions[prev, i_tag] = -1e4
```

무작위 점수로 시험했다. 표준편차 2인 정규분포에서 뽑은 emission으로 2,000문장, 16,000토큰을 디코딩했다.

| 방식 | 불가능한 전이 |
|---|---|
| 토큰별 argmax | 4,169번 |
| 위 제약을 건 CRF | 0번 |

무작위 점수라서 학습된 모델에서의 비율이 아니다. 구조로 막으면 0이 보장된다는 것만 확인한 값이다.

주의할 것이 하나 있다. 정답 라벨에 BIO 위반이 섞여 있으면 그 문장의 손실이 1만 단위로 튄다. 같은 문장에서 정상 정답의 손실이 2.96, `O` 다음에 `I-PER`가 오는 정답의 손실이 10,004.8이었다. 제약을 걸기 전에 학습 데이터의 BIO 위반부터 센다.

## CRF가 항상 필요한 것은 아니다

- 독립 분류기가 불가능한 조합을 얼마나 자주 내는지, CRF가 정확도를 얼마나 올리는지는 모델과 데이터에 달렸다. 이 글에서는 학습된 모델로 재 보지 않았으니 자기 데이터로 재 봐야 안다.
- CRF 손실은 시퀀스 길이에 태그 수의 제곱을 곱한 만큼 계산이 더 든다.
- 학습은 softmax로 하고 디코딩에서만 불가능한 전이를 막는 방법이 있다. CRF를 학습하는 비용 없이 구조적 보장을 얻는다.
- 후처리로 앞이 없는 `I-X`를 `B-X`로 바꾸는 방법도 흔하다. 대신 이 보정은 점수에 반영되지 않는다.

## 같이 보기

- [요청은 하나씩 오는데 계산은 묶어서 하고 싶다 — asyncio 동적 배칭](/posts/dynamic-batching-with-asyncio/)
- [gRPC 와 REST 를 한 프로세스에서 — 스키마 하나, 어댑터 둘](/posts/one-schema-two-adapters-grpc-rest/)
