# pi-repair-session

An extension for the [pi coding agent](https://pi.dev) that keeps sessions **resumable**: it repairs malformed tool calls and scrubs poisoned history before it is replayed to any provider.

## The problem

Some providers (observed with Agnes / OpenRouter / Kilo gateways) can stream back a tool call with an **empty `id` and/or empty `name`**:

```json
{ "type": "toolCall", "id": "", "name": "", "arguments": { ... } }
```

pi persists that turn into the session `.jsonl`. From then on, every request that replays the history is rejected by strict OpenAI-compatible backends with:

```
400 ... messages[N]: missing field `tool_call_id` ...
```

Switching models or providers does not help — the corruption lives in the session history, not in the provider config. The session is effectively bricked; only starting a new session or hand-editing the JSONL recovers it.

## What it does

Two deterministic lines of defense, both pure functions of their input:

| Hook | When | What |
|------|------|------|
| `message_end` | right after the assistant message is finalized, before it is persisted | synthesizes a deterministic id for tool calls that lack one (FNV-1a of the message timestamp, the block and its slot — same input, same id, no randomness) |
| `context` | before every outgoing LLM request, on every provider | repairs invalid ids that still have a usable name and rewrites the matching tool result to the new id; drops what cannot be sent — a bad id, an empty name, an orphaned result, a turn pi itself will not replay |

pi replaces the finalized message in agent state, so the tool result that follows carries the repaired id: the call and its result stay consistent.

The `context` scrub is what makes an **already-poisoned session resumable**. A turn whose call lost its id but kept its name is repaired and kept, so the model still sees its own call and the tool output. A call that cannot be repaired is dropped together with its result, so the history never contains half a pair; the rest of the message (text, thinking) survives.

What happens to a broken call:

| Situation | `message_end` | `context` |
|---|---|---|
| valid id, valid name | untouched | untouched |
| invalid id, usable name | new deterministic id | repaired: new id, and the matching result is rewritten to it |
| valid id, empty name | untouched | call and its result dropped |
| invalid id, empty name | new id | call and its result dropped |
| turn with `stopReason: "error"` / `"aborted"` | untouched | turn and its results dropped |
| tool result without a call | — | dropped |

The on-disk `.jsonl` is never rewritten by the scrub.

Properties:

- provider-agnostic — works no matter which provider the session is resumed on;
- zero token cost — a clean history is left untouched (the hook returns nothing), so pi keeps the cached prefix;
- deterministic — no inference, no schema introspection, no randomness;
- one pass over the history per request — O(history), no per-message allocation on the clean path.

## Install

From npm:

```
pi install npm:pi-repair-session
```

Pin a version for a reproducible setup:

```
pi install npm:pi-repair-session@0.1.4
```

Or follow the repository branch, which picks up fixes without waiting for a release:

```
pi install git:github.com/VadimAib/pi-repair-session
```

Either way, the declaration lands in `~/.pi/agent/settings.json`:

```json
{ "packages": ["npm:pi-repair-session"] }
```

Restart pi (or `/reload`).

## Debug logging

The extension is silent by default: the `context` hook fires before every request, so logging there would repeat on every turn. Set `PI_REPAIR_SESSION_DEBUG=1` to log each repair and scrub, plus the `[pi-repair-session] active` banner on load.

## Limitations

- It guards the *session*, not the upstream provider — the provider that emitted the malformed call will keep emitting it.
- A tool call with an unrecoverable empty `name` is dropped on replay, and its result is lost with it — the API would reject the raw form anyway.
- A turn pi itself refuses to replay (`stopReason: "error"` or `"aborted"`) is dropped together with its tool results.
- Empty ids carry no information, so a turn with several of them is paired with its results in order of appearance.
- Out of scope: billing/credit errors (402), compaction livelocks, and provider-side data loss in parallel tool batches.

## License

MIT

---

Last updated 2026-12-17, v0.1.4. See [CHANGELOG.md](CHANGELOG.md).
