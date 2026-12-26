# Deep Diagnostic process matching: evaluation

Synthetic cases for ADR-027. No client data.

| File | Cases | Use |
|---|---|---|
| `cases.jsonl` | 16 | Used for tuning |
| `holdout.jsonl` | 10 | Used once to widen the keyword vocabulary, so no longer unseen |
| `holdout-2.jsonl` | 8 | Unseen by the keyword matcher; the prompt author had read it |
| `holdout-3.jsonl` | 10 | Written after the first prompt; led to one prompt change, so no longer unseen |
| `holdout-4.jsonl` | 10 | Written after the second prompt; its wrong hours led to the third |
| `holdout-5.jsonl` | 20 | About hours: ranges, per day or month, per head, minutes. Led to the fourth prompt |
| `holdout-6.jsonl` | 20 | Same kind, written after the fourth prompt. Do not tune on it: write new cases instead |

`results/*.prompt-N.json` are the raw replies to earlier prompts. "Invented" hours in the score are hours given to a
process for which the answer key lists none; in `dd-08`, `ho-06`, `ho-09` and `h2-06` the client did give hours and the key
does not say which process they belong to.

## Run

Use a key with a small credit limit, not the production key. `--budget` (USD) stops new calls once it is spent.

```bash
OPENROUTER_KEY_FILE=<file> node run.mjs --runs 2 --budget 0.25
```

Raw matches go to `results/<model>.json`. Score them from the dashboard repository, with the validation the report uses:

```bash
EVAL_DIR=<this folder> EVAL_RESULTS=results/<model>.json npx vitest --run lib/processExtraction.eval.test.ts
```

Without `EVAL_RESULTS` the same command scores the keyword matcher.

Pass marks for the AI matcher: 90% of expected processes found, 85% precision, no forbidden process, every quote real,
all stated hours right.
