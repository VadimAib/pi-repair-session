import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * pi-repair-session (deterministic).
 *
 * One observed break class: a provider streams a toolCall with empty `id`/`name`,
 * pi persists it, and every later request to ANY provider is rejected:
 *   400 ... missing field `tool_call_id` ...
 *
 * Two lines of defense, both pure functions of their input:
 *   - `message_end`: repair the finalized assistant message BEFORE it is
 *     persisted — synthesize a deterministic id for tool calls that lack one.
 *     pi replaces the message in agent state in place, so the tool result that
 *     follows carries the repaired id.
 *   - `context`: before every outgoing request, make the history copy valid —
 *     repair empty ids that still have a usable name, drop what cannot be sent
 *     (bad id, empty name, orphaned result, turn pi itself will not replay).
 *     The on-disk .jsonl is never modified — an already-poisoned session
 *     becomes resumable.
 *
 * No schema introspection, no inference, no token cost. Extending for a new
 * break class = one filter rule in `scrubHistory`.
 */

// ---------------------------------------------------------------------------

/**
 * An id is unusable only if no provider could accept it back: empty, absurdly
 * long, or carrying whitespace/control characters. Everything else is left
 * alone — pi sanitizes ids per provider (`replace(/[^a-zA-Z0-9_-]/g, "_")`),
 * and OpenAI Responses ids legitimately contain `|`, `+`, `/` and `=`.
 */
const MAX_ID_LENGTH = 512;
const BAD_ID_CHARS = /[\s\u0000-\u001f\u007f]/;

function validId(id: unknown): boolean {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id.length <= MAX_ID_LENGTH &&
    !BAD_ID_CHARS.test(id)
  );
}

function validName(name: unknown): boolean {
  return typeof name === "string" && name.trim().length > 0;
}

/** Null-safe: a corrupted session file can hold null/undefined blocks. */
const isCall = (b: unknown): b is {
  type: "toolCall";
  id?: string;
  name?: string;
  arguments?: unknown;
} => !!b && typeof b === "object" && (b as { type?: unknown }).type === "toolCall";

function log(...args: unknown[]): void {
  console.log("[pi-repair-session]", ...args);
}

/** Deterministic id: FNV-1a of salt + block + slot index. */
function repairId(slot: number, block: unknown, salt: string): string {
  const s = `${salt}\u0000${JSON.stringify(block)}\u0000${slot}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `call_repair_${h.toString(16)}_${slot}`;
}

// ---------------------------------------------------------------------------
// stage 1: repair before persistence (message_end)
// ---------------------------------------------------------------------------

/**
 * @param salt Stable per message (the message timestamp). Without it, the same
 *   call in two turns would synthesize the same id and produce a duplicate.
 */
export function repairAssistantContent(
  content: unknown[],
  salt = "",
): { content: unknown[]; changed: boolean; note?: string } {
  // Fast path: no invalid call ids -> zero allocation, no copy.
  if (!content.some((b) => isCall(b) && !validId(b.id))) {
    return { content, changed: false };
  }
  let changed = false;
  const notes: string[] = [];
  const out = content.map((b, i) => {
    if (!isCall(b) || validId(b.id)) return b;
    const c = { ...b, id: repairId(i, b, salt) };
    changed = true;
    notes.push(`synthesized id "${c.id}" for tool call "${b.name ?? "?"}"`);
    return c;
  });
  return changed ? { content: out, changed, note: notes.join("; ") } : { content, changed };
}

// ---------------------------------------------------------------------------
// stage 2: scrub the outgoing history copy (context)
// ---------------------------------------------------------------------------

export function scrubHistory(
  messages: unknown[],
): { messages: unknown[] | null; changed: boolean; note?: string } {
  let changed = false;
  const notes: string[] = [];
  // ids of tool calls that survive the scrub
  const keep = new Set<string>();
  // ids synthesized for empty-id calls, consumed FIFO by the results that follow
  const pending: string[] = [];
  // Lazy allocation: a clean history produces zero new arrays.
  let out: unknown[] | null = null;
  const push = (x: unknown): void => {
    (out ??= []).push(x);
  };

  for (let mi = 0; mi < messages.length; mi++) {
    const m = messages[mi];
    const mm = m as {
      role?: string;
      toolCallId?: string;
      content?: unknown;
      stopReason?: string;
      timestamp?: number;
    };

    if (mm.role === "toolResult") {
      if (!validId(mm.toolCallId) && pending.length > 0) {
        const repaired = pending.shift() as string;
        changed = true;
        notes.push(`repaired toolResult id -> "${repaired}"`);
        push({ ...mm, toolCallId: repaired });
        continue;
      }
      // R: orphaned / invalid tool result
      if (!validId(mm.toolCallId) || !keep.has(mm.toolCallId)) {
        changed = true;
        notes.push(`dropped toolResult (toolCallId=${JSON.stringify(mm.toolCallId ?? null)})`);
        continue;
      }
      push(m);
      continue;
    }

    if (mm.role === "assistant") {
      // pi never replays errored/aborted turns (transformMessages skips them),
      // so neither their calls nor their results may survive here.
      if (mm.stopReason === "error" || mm.stopReason === "aborted") {
        changed = true;
        pending.length = 0;
        notes.push(`dropped assistant turn (stopReason=${mm.stopReason})`);
        continue;
      }
      if (Array.isArray(mm.content)) {
        const content = mm.content as { type: string; text?: string; [k: string]: unknown }[];
        // A new turn cannot answer calls left pending by the previous one.
        pending.length = 0;
        // Fast path: a clean message is never copied.
        const needsRepair = content.some((b) => isCall(b) && (!validId(b.id) || !validName(b.name)));
        const repaired = !needsRepair
          ? content
          : content.map((b, i) => {
              if (!isCall(b) || (validId(b.id) && validName(b.name))) return b;
              if (!validId(b.id) && validName(b.name)) {
                // Salt: message timestamp + position. Stable for a history prefix,
                // so prompt caching keeps working, but unique per message.
                const id = repairId(i, b, `${mm.timestamp ?? ""}:${mi}`);
                pending.push(id);
                changed = true;
                notes.push(`repaired toolCall id -> "${id}"`);
                return { ...b, id };
              }
              return b;
            });
        const filtered = repaired.filter((b) => {
          if (!isCall(b)) return true;
          if (validId(b.id) && validName(b.name)) return true;
          changed = true;
          notes.push(`dropped malformed toolCall "${b.name ?? "?"}" (id=${JSON.stringify(b.id ?? null)})`);
          return false;
        });
        if (filtered.length !== content.length || repaired !== content) {
          // A surviving toolCall is substance too: dropping the whole turn would
          // also throw away a call that was perfectly valid.
          const hasSubstance = filtered.some(
            (b) =>
              !!b &&
              typeof b === "object" &&
              (b.type === "thinking" ||
                b.type === "toolCall" ||
                (b.type === "text" && b.text?.trim().length)),
          );
          if (!hasSubstance) {
            pending.length = 0;
            notes.push("dropped assistant message left empty after scrub");
            continue;
          }
          // Only calls that actually survive may keep their results.
          for (const b of filtered) if (isCall(b)) keep.add(b.id as string);
          push({ ...mm, content: filtered });
          continue;
        }
        for (const b of content) if (isCall(b)) keep.add(b.id as string);
      }
    }
    // A user message ends the turn: nothing may claim a pending repair after it.
    if (mm.role === "user") pending.length = 0;
    push(m);
  }

  return changed
    ? { messages: out ?? [], changed, note: notes.join("; ") }
    : { messages: null, changed };
}

// ---------------------------------------------------------------------------
// wiring
// ---------------------------------------------------------------------------

export default function sessionGuard(pi: ExtensionAPI): void {
  // Silent by default: the `context` hook fires before every request, so any
  // logging here would repeat on every turn and clutter the TUI. Set
  // PI_REPAIR_SESSION_DEBUG=1 to log each repair/scrub action.
  const debug = !!process.env.PI_REPAIR_SESSION_DEBUG;

  pi.on("message_end", async (event) => {
    const msg = event.message as { role?: string; content?: unknown; timestamp?: number };
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return;
    // The timestamp keeps the synthesized id unique per turn while staying
    // deterministic for the same message.
    const { content, changed, note } = repairAssistantContent(
      msg.content as unknown[],
      String(msg.timestamp ?? ""),
    );
    if (!changed) return;
    if (debug) log(note ?? "");
    return { message: { ...(event.message as object), content } };
  });

  pi.on("context", async (event) => {
    const { messages, changed, note } = scrubHistory(event.messages as unknown[]);
    if (!changed) return;
    if (debug) log(note ?? "");
    return { messages: messages as unknown[] };
  });

  if (debug) log("active");
}
