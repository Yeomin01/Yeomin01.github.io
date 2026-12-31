---
title: "Picking Each Token Alone Produces Impossible Tag Sequences — BERT + CRF"
date: 2026-11-10
draft: false
tags: ["NER", "CRF", "BERT", "sequence-labeling"]
categories: ["ML"]
summary: "In BIO tagging, a per-token classifier can output impossible combinations such as I-PER right after O. A CRF also learns scores for how tags follow each other and picks the best path for the whole sentence. This post scores all 27 paths of a hand-made example and walks through BERT + CRF code that handles subword alignment."
---

## BIO tagging and impossible combinations

Named entity recognition assigns a tag to every token. A common scheme is BIO: `B-` on the token that starts an entity, `I-` on the tokens that continue it, and `O` on everything else.

```
Gil     Dong    left   for    Seoul
B-PER   I-PER   O      O      B-LOC
```

`I-PER` only makes sense after `B-PER` or `I-PER`. If you put a linear classifier on top of BERT and pick each token's tag independently, the model does not know that constraint. It can output `O` followed by `I-PER`: an entity with no beginning. Post-processing then has to decide whether to drop or repair that span.

## What a CRF adds

A CRF splits the score into two kinds.

- emission: the score for a token being each tag. The encoder produces it.
- transition: the score for one tag following another. The CRF learns it.

The score of a path is the start transition, plus the emissions of every token, plus the transitions between neighboring tags, plus the end transition. Training raises the gold path's score relative to all possible paths, and inference finds the highest-scoring path with the Viterbi algorithm.

![Picking the best tag per token gives O, I-PER, O, but adding transition scores and picking the best whole path gives B-PER, I-PER, O as the top path](/images/crf_viterbi_lattice_en.svg)

The numbers in the figure are hand-picked for illustration. With three tags and three tokens there are 3³ = 27 possible paths. I scored all of them and compared with the `decode` result of `pytorch-crf`: the path Viterbi picked equals the top of the exhaustive ranking. The log-likelihood also matched "path score − log-sum-exp over all path scores".

| Rank | Path | Score |
|---|---|---|
| 1 | B-PER I-PER O | 6.7 |
| 2 | B-PER I-PER I-PER | 5.4 |
| 3 | O O O | 4.9 |
| 4 | B-PER O O | 4.5 |
| 5 | O B-PER O | 4.2 |
| 12 | O I-PER O (best tag per token) | 1.8 |

Picking the best tag per token gives the path ranked 12th. It sits 4.9 points below the top path, which is a factor of 134 in path probability. Because the transition from `O` to `I-PER` scores −4.0, the per-token best combination has the largest emission sum (5.4) and still drops to a path score of 1.8.

## Code

```python
import torch
import torch.nn as nn
from torch.nn.utils.rnn import pad_sequence
from torchcrf import CRF
from transformers import AutoModel


def first_subword_mask(word_ids):
    # word_ids() -> a mask that is True only at the first subword of each word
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
        # (B, T, K) tag scores for every subword
        e = self.classifier(self.dropout(h))
        # keep first subwords only: a sequence of words
        words = [e[b][first_mask[b]] for b in range(e.size(0))]
        lengths = torch.tensor([len(w) for w in words], device=e.device)
        padded = pad_sequence(words, batch_first=True)  # (B, W, K)
        mask = (torch.arange(padded.size(1), device=e.device)[None, :]
                < lengths[:, None])
        return padded, mask

    def forward(self, input_ids, attention_mask, first_mask, tags=None):
        emissions, mask = self._word_emissions(
            input_ids, attention_mask, first_mask)
        # tags: (B, W) word-level gold labels. Padding positions may be 0
        if tags is not None:
            return -self.crf(emissions, tags, mask=mask, reduction="mean")
        # a list of word-level tag sequences
        return self.crf.decode(emissions, mask=mask)
```

Three things to notice.

- **Run the CRF over words, not subwords.** Gather the first-subword scores of each word into a word sequence. Do not hide the other subword positions with the mask. This CRF assumes the mask is contiguous from the start, so a mask with the second position hidden gave a different log-likelihood than the same words packed together (−1.37 versus −4.98, tested with random transition scores). It is wrong without any error. If you put `-100` as the gold tag at the hidden positions, it crashes with `IndexError: index -100 is out of bounds for dimension 1 with size 33` when there are 33 tags, and with more than 100 tags that also passes without an error.
- **Decoding comes out per word.** No code is needed to map subword positions back to words.
- **The first position must be on.** A sentence with no words raises `ValueError: mask of the first timestep must all be on`. Filter those out beforehand.

I checked the loss, the backward pass, and that the decoded lengths equal the word counts, using a small randomly initialized BERT.

## Blocking impossible transitions by construction

Learned transition scores can penalize `O → I-PER` heavily, but they do not guarantee zero. To forbid it outright, pin the impossible cells to a very small value.

```python
import torch

# 0=O 1=B-PER 2=I-PER 3=B-LOC 4=I-LOC
I_OF = {2: 1, 4: 3}  # I-x may only follow B-x or I-x of the same type


def forbid_invalid(crf):
    with torch.no_grad():
        for i_tag, b_tag in I_OF.items():
            crf.start_transitions[i_tag] = -1e4  # a sentence cannot start with I
            for prev in range(crf.num_tags):
                if prev not in (b_tag, i_tag):
                    crf.transitions[prev, i_tag] = -1e4
```

I tested it with random scores: 2,000 sentences, 16,000 tokens, decoded from emissions drawn from a normal distribution with standard deviation 2.

| Method | Impossible transitions |
|---|---|
| per-token argmax | 4,169 |
| CRF with the constraint above | 0 |

These are random scores, not the rate of a trained model. It only confirms that blocking by construction guarantees zero.

One caution. If the gold labels contain BIO violations, the loss of that sentence jumps by ten thousand. On the same sentence the loss was 2.96 for a valid gold sequence and 10,004.8 for one with `I-PER` right after `O`. Count the BIO violations in your training data before adding constraints.

## A CRF is not always required

- How often an independent classifier produces impossible combinations, and how much accuracy a CRF adds, depends on the model and the data. I did not measure either with a trained model here, so measure on your own data.
- The CRF loss costs extra compute proportional to the sequence length times the square of the number of tags.
- You can train with softmax and block impossible transitions only at decoding time. You get the structural guarantee without paying to train a CRF.
- Repairing an orphan `I-X` into `B-X` in post-processing is also common. That repair does not enter the score.

## See also

- [Requests Arrive One at a Time, but Compute Likes Batches — Dynamic Batching with asyncio](/en/posts/dynamic-batching-with-asyncio/)
- [gRPC and REST in One Process — One Schema, Two Adapters](/en/posts/one-schema-two-adapters-grpc-rest/)
