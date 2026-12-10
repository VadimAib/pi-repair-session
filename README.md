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

Two deterministic lines of defense, both non-destructive to the on-disk session file:

| Hook | When | What |
|------|------|------|
| `message_end` | right after the assistant message is finalized, before it is persisted | synthesizes a deterministic id for tool calls that lack one (FNV-1a of the block — same input, same id, no randomness) |
| `context` | before every outgoing LLM request, on every provider | strips tool calls with a bad/empty `id` or `name` and orphaned tool results; drops assistant messages left empty after the scrub |

The `context` scrub is what makes an **already-poisoned session resumable**: the bad pair is simply never transmitted.

Properties:

- provider-agnostic — works no matter which provider the session is resumed on;
- zero token cost — clean history passes through byte-identical (request cache prefixes are preserved);
- allocation-free on the clean path, O(history) per request;
- no schema introspection, no inference — fully deterministic.

## Install

```
pi install git:github.com/VadimAib/pi-repair-session
```

or add to `~/.pi/agent/settings.json`:

```json
{ "packages": ["git:github.com/VadimAib/pi-repair-session"] }
```

Restart pi (or `/reload`). The extension prints `[pi-repair-session] active` on load and logs every repair/scrub action it takes.

## Limitations

- It guards the *session*, not the upstream provider — the provider that emitted the malformed call will keep emitting it.
- A tool call with an unrecoverable empty `name` is dropped on replay (its result is lost with it) — the API would reject the raw form anyway.
- Out of scope: billing/credit errors (402), compaction livelocks, and provider-side data loss in parallel tool batches.

## License

MIT
