---
name: system-one
description: Use Clairic for typed extraction and estimation, or Jev and Clef for classification, yes/no judgments, and scoring.
disable-model-invocation: true
---

# System One

Use Clairic to return values and Jev or Clef to judge against predefined answers. Use code for deterministic rules and arithmetic.

## Extraction: Clairic

Call `cf ai run @cf/cloudflare/<model> --body …` with a `state` and named `fields`. Each field has a `type` and can include `instructions` or constraints. Types: `text`, `number`, `boolean`, `enum`, `object`, `list`, `date`, `time`, `datetime`, `duration`, `compute` (derived number), and `estimate` or `forecast` (distributions over possible values).

```sh
cf ai run @cf/cloudflare/clairic-flash --body '{"model":"clairic-flash","state":"Invoice INV-42: $12.50 due.","fields":{"invoice_number":{"type":"text"},"total":{"type":"number","decimals":2}}}'
```

## Decisions: Jev or Clef

Pass `state` and named `questions`, each with a `type` and `instructions`. Use `noul` for the probability of yes, `choice` for unordered options (`criteria` map), and `score` for an ordered rubric (`criteria` list).

Start with Pi's native Jev when available. Run this in `codemode`:

```js
const result = await models.classify({ provider: "typesafe", id: "jev-latest" }, {
  state: "Checkout fails for every customer.",
  questions: { urgent: { type: "noul", instructions: "Does this need immediate attention?" } },
});
if (result.stopReason === "stop") text(result.answers);
else text(result.errorMessage);
```

For Workers AI, use the same `state` and `questions` in `cf ai run @cf/cloudflare/clef-flash --body …` with `model: "clef-flash"` in the JSON body. Use Clef Omni when the input includes audio.

## Workers AI budget

| Model | Use for | USD / 1M input tokens | Approx. free input/day if used alone |
|---|---|---:|---:|
| `clairic-flash` | Default extraction and estimation | $0.10 | 1.10M |
| `clairic` | Extraction when it performs better on your examples | $0.24 | 458K |
| `clef-flash` | Default Workers AI classification and scoring | $0.038 | 2.89M |
| `clef` | Decisions needing more context than Flash | $0.24 | 458K |
| `clef-omni` | Decisions with audio | $0.15 | 733K |

Workers AI shares **10,000 free Neurons/day** across models, resetting at 00:00 UTC. Workers Free stops at the limit; Workers Paid charges $0.011 per 1,000 Neurons above it. Direct TypeSafe Jev calls do not use this allowance. Check [current Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) before large batches.

## Inputs and results

Serialize real CLI payloads as JSON rather than interpolating source text into shell commands. Send only what the task needs and ask before sending sensitive content to any provider. Flag missing, invalid, or uncertain answers rather than guessing; `null` means Clairic couldn't determine the value. If `cf` authentication fails, ask the user to run `cf auth login --scopes ai:read`.
