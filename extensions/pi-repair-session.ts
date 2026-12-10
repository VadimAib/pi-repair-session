import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * pi-repair-session (minimal, deterministic).
 *
 * One observed break class: a provider streams a toolCall with empty `id`/`name`,
 * pi persists it, and every later request to ANY provider is rejected:
 *   400 ... missing field `tool_call_id` ...
 *
 * Two lines of defense, both pure functions of their input:
 *   - `message_end`: repair the finalized assistant message BEFORE it is
 *     persisted — synthesize a deterministic id for tool calls that lack one.
 *     (Empty `name` is left alone: the call will fail as "tool not found",
 *     but the history stays valid and the session survives.)
 *   - `context`: before every outgoing request, strip from the history copy
 *     any toolCall with a bad/empty id or name and any orphaned toolResult.
 *     The on-disk .jsonl is never modified — an already-poisoned session
 *     becomes resumable.
 *
 * No schema introspection, no inference, no token cost. Extending for a new
 * break class = one filter rule in `scrubHistory`.
 */

// ---------------------------------------------------------------------------

const ID_RE = /^[A-Za-z0-9_|-]+$/;
const isCall = (b: { type: string; [k: string]: unknown }): b is {
  type: "toolCall";
  id?: string;
  name?: string;
  arguments?: unknown;
} => b.type === "toolCall";

function validId(id: unknown): boolean {
  return typeof id === "string" && id.length > 0 && ID_RE.test(id);
}

function log(...args: unknown[]): void {
  console.log("[pi-repair-session]", ...args);
}

/** Deterministic id: FNV-1a of the call's JSON + slot index. */
function repairId(slot: number, block: unknown): string {
  const s = JSON.stringify(block) + String(slot);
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

export function repairAssistantContent(
  content: unknown[],
): { content: unknown[]; changed: boolean; note?: string } {
  // Fast path: no invalid call ids -> zero allocation, no copy.
  if (!content.some((b) => isCall(b) && !validId((b as { id?: unknown }).id))) {
    return { content, changed: false };
  }
  let changed = false;
  const notes: string[] = [];
  const out = content.map((b, i) => {
    if (!isCall(b) || validId(b.id)) return b;
    const c = { ...b, id: repairId(i, b) };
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
): { messages: unknown[]; changed: boolean; note?: string } {
  // ids of tool calls that survive the scrub
  const keep = new Set<string>();
  for (const m of messages) {
    const mm = m as { role?: string; content?: unknown };
    if (mm.role === "assistant" && Array.isArray(mm.content)) {
      for (const b of mm.content) {
        if (isCall(b) && validId(b.id) && typeof b.name === "string" && b.name.length > 0) {
          keep.add(b.id);
        }
      }
    }
  }

  let changed = false;
  const notes: string[] = [];
  // Lazy allocation: a clean history produces zero new arrays.
  let out: unknown[] | null = null;
  const push = (x: unknown): void => {
    (out ??= []).push(x);
  };

  for (const m of messages) {
    const mm = m as { role?: string; toolCallId?: string; content?: unknown };

    if (mm.role === "toolResult") {
      // R: orphaned / invalid tool result
      if (!validId(mm.toolCallId) || !keep.has(mm.toolCallId)) {
        changed = true;
        notes.push(`dropped toolResult (toolCallId=${JSON.stringify(mm.toolCallId ?? null)})`);
        continue;
      }
      push(m);
      continue;
    }

    if (mm.role === "assistant" && Array.isArray(mm.content)) {
      const content = mm.content as { type: string; text?: string; [k: string]: unknown }[];
      const filtered = content.filter((b) => {
        if (!isCall(b)) return true;
        if (validId(b.id) && typeof b.name === "string" && b.name.length > 0) return true;
        changed = true;
        notes.push(`dropped malformed toolCall "${b.name ?? "?"}" (id=${JSON.stringify(b.id ?? null)})`);
        return false;
      });
      if (filtered.length !== content.length) {
        const hasSubstance = filtered.some(
          (b) => b.type === "thinking" || (b.type === "text" && b.text?.trim().length),
        );
        if (!hasSubstance) {
          notes.push("dropped assistant message left empty after scrub");
          continue;
        }
        push({ ...mm, content: filtered });
        continue;
      }
    }
    push(m);
  }

  return changed
    ? { messages: out ?? [], changed, note: notes.join("; ") }
    : { messages: null as unknown, changed: false };
}

// ---------------------------------------------------------------------------
// wiring
// ---------------------------------------------------------------------------

export default function sessionGuard(pi: ExtensionAPI): void {
  // The `context` hook fires before EVERY request, so a poisoned entry would
  // otherwise re-log the same note on every turn. Report each distinct scrub
  // once per session; set PI_REPAIR_SESSION_DEBUG=1 to log every occurrence.
  const debug = !!process.env.PI_REPAIR_SESSION_DEBUG;
  const reported = new Set<string>();
  const report = (note: string): void => {
    if (debug) return log(note);
    if (reported.has(note)) return;
    reported.add(note);
    log(note);
  };

  pi.on("message_end", async (event) => {
    const msg = event.message as { role?: string; content?: unknown };
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return;
    const { content, changed, note } = repairAssistantContent(msg.content as unknown[]);
    if (!changed) return;
    report(note ?? "");
    return { message: { ...(event.message as object), content } };
  });

  pi.on("context", async (event) => {
    const { messages, changed, note } = scrubHistory(event.messages as unknown[]);
    if (!changed) return;
    report(note ?? "");
    return { messages: messages as unknown[] };
  });

  log("active");
}
