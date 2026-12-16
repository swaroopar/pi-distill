# pi-distill

Reads pi session files and writes a failure-pattern report. This is the
"experience observability" step of AHE (Agentic Harness Engineering,
arXiv 2604.25850): traces → per-session facts → pattern counts.

No LLM, no dependencies, no build. Node >= 23.6.

## Run

```bash
node distill.ts                      # all sessions in ~/.pi/agent/sessions
node distill.ts --since 2026-12-01   # only newer sessions
node distill.ts --out /some/dir      # default: ./out/<today>/
```

Options: `--sessions DIR`, `--models FILE` (pi models.json, only `contextWindow` is read), `--out DIR`, `--since YYYY-MM-DD`.

## Output

- `sessions.jsonl` — one line of facts per session: model, tool calls, errors, end state,
  max context size, compactions, loop-police detections, detected patterns with step numbers.
- `report.md` — pattern counts, per-model table, loops vs compaction, top tool errors, example sessions.

## Patterns

| pattern | rule |
|---|---|
| `loop_police:<LABEL>` | a loop-police warning (stream message or blocked tool call) |
| `repeat_same_result` | same tool + args with the same result ≥3× in the last 20 calls |
| `repeat_same_error` | same tool + args with the same error ≥2× |
| `alternation` | A-B-A-B-A-B tool calls |
| `loop_after_compaction` | any loop pattern within 15 tool calls after a compaction |
| `malformed_tool_call` | validation / parse / edit-format errors |
| `tool_error` | any tool result with `isError` |
| `provider_error` | model reply ended with `stopReason: error` |
| `length_stop` | model reply hit max tokens |
| `context_pressure` | peak context ≥80% of the model's `contextWindow` |

Steps are tool-call indices within the session. Session branches are read in file order.
