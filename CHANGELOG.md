# Changelog

## [0.1.4] - 2026-12-17

Correctness release. Five defects in the scrub path are fixed; the extension now
also repairs already-poisoned turns instead of discarding them.

### Fixed

- **Orphaned tool results.** The keep-set was built from every assistant call
  before filtering, so a message holding one malformed and one valid call could be
  dropped while the valid call's result survived — the exact `400` this extension
  exists to prevent. The keep-set is now built from surviving calls only.
- **Valid ids were dropped.** The id whitelist rejected `.`, `:`, `/`, `+`, `=`
  and the `|`-separated ids of OpenAI Responses providers (github-copilot,
  openai-codex, opencode). pi sanitizes ids per provider, so dropping them was pure
  data loss. Ids are now rejected only when no provider could accept them back:
  empty, longer than 512 characters, or containing whitespace/control characters.
- **Duplicate synthesized ids.** The id hash covered only the call block and its
  slot, so the same call in two turns produced one id and a duplicate
  `tool_call_id`. The message timestamp is now part of the hash.
- **Errored and aborted turns.** pi never replays assistant messages with
  `stopReason: "error" | "aborted"`, but their tool results were kept and sent as
  orphans. Such turns are now dropped with their results.
- **Crash on corrupted history.** A `null` or `undefined` content block threw
  inside the guard, disabling it on exactly the sessions it targets.

### Changed

- An invalid tool-call id with a usable name is now **repaired** in the outgoing
  history instead of dropped: the call gets a deterministic id and the matching
  tool result is rewritten to it, so the turn survives. Previously the whole turn
  was lost. Pairing is FIFO within a turn, the only signal an empty id carries.
- `scrubHistory` returns `messages: null` on the clean path instead of a value
  typed as `unknown[]`.
- A surviving tool call now counts as message substance, so a message is no longer
  dropped when a valid call remains after the scrub.

### Added

- Test suite (46 tests, `node:test`, no dependencies) and a benchmark for the
  clean path of the `context` hook. Both live in the local dev workspace and are
  not published.
- ADR 0001 recording why the scrub repairs poisoned turns instead of dropping
  them.
- `engines` (`>=22.19.0`, matching pi) and a `peerDependencies` entry for the host
  package.

## [0.1.3] - 2026-12-10

- Silent by default: no TUI noise, no `active` banner. Set
  `PI_REPAIR_SESSION_DEBUG=1` to log repairs and scrubs.
- Published to npm.

## [0.1.2] - 2026-12-10

- Report each distinct scrub note once per session. Not published.

## [0.1.1] - 2026-12-10

- First release: `message_end` repair and `context` scrub.
