// Script Library (vault-backed CRUD) + one-shot Gemini "Script Assist".
// Nothing in here talks to the daemon: the assist only RETURNS text; the caller puts it in the scratchpad for review.

export const MAX_SCRIPTS = 200;
export const MAX_SCRIPT_CHARS = 100000;
const ASSIST_SYSTEM = "Return ONLY a ready-to-run, non-interactive script for Raspberry Pi OS (Bash by default, or Python if requested). No markdown code fences, no explanations, no interactive prompts. For Bash, start with #!/usr/bin/env bash and set -euo pipefail.";

export class LibraryError extends Error {}
export class ScriptAssistError extends Error {
  constructor(message, kind) { super(message); this.kind = kind; } // no_key | empty_instruction | too_large | rate_limit | auth | model | server | network | timeout | blocked | empty | api
}

export const newId = () => globalThis.crypto?.randomUUID?.() ?? `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export function sanitizeFilename(name) {
  const base = String(name ?? "").split(/[\\/]/).pop().trim().replace(/\s+/g, "_").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64);
  return base && base !== "." && base !== ".." ? base : "script.sh";
}

/** Older vaults have no `scripts`: gives []. Drops malformed entries instead of failing to unlock. */
export function normalizeScripts(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const s of raw) {
    if (!s || typeof s !== "object" || typeof s.name !== "string" || !s.name.trim() || typeof s.content !== "string") continue;
    const id = typeof s.id === "string" && s.id ? s.id : newId();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id, name: s.name.trim().slice(0, 80), description: typeof s.description === "string" ? s.description.slice(0, 200) : "",
      filename: sanitizeFilename(s.filename), content: s.content.slice(0, MAX_SCRIPT_CHARS), updatedAt: Number.isFinite(s.updatedAt) ? s.updatedAt : 0,
    });
    if (out.length >= MAX_SCRIPTS) break;
  }
  return out;
}

/**
 * CRUD over the vault payload. `read()` returns the current array, `write(arr)` replaces it, `persist()` saves the vault
 * (the app's existing save: resolves true/false). Every change persists immediately and rolls back if saving fails.
 */
export class ScriptLibrary {
  constructor({ read, write, persist, now = Date.now }) { Object.assign(this, { read, write, persist, now }); }

  list() { return [...this.read()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" })); }
  get(id) { return this.read().find((s) => s.id === id) || null; }

  /** Create (no id) or update (id). On update, omitted fields keep their stored value. */
  async save({ id, name, description, filename, content }) {
    const before = this.read();
    const existing = id ? before.find((s) => s.id === id) : null;
    if (id && !existing) throw new LibraryError("That script no longer exists.");
    const next = {
      id: existing?.id ?? newId(),
      name: String(name ?? existing?.name ?? "").trim(),
      description: String(description ?? existing?.description ?? "").trim().slice(0, 200),
      filename: sanitizeFilename(filename ?? existing?.filename),
      content: String(content ?? existing?.content ?? ""),
      updatedAt: this.now(),
    };
    if (!next.name) throw new LibraryError("Give the script a name.");
    if (next.name.length > 80) throw new LibraryError("The name is too long (80 characters max).");
    if (!next.content.trim()) throw new LibraryError("The script is empty.");
    if (next.content.length > MAX_SCRIPT_CHARS) throw new LibraryError(`The script is too large (${MAX_SCRIPT_CHARS / 1000} KB max).`);
    if (before.some((s) => s.id !== next.id && s.name.toLowerCase() === next.name.toLowerCase())) throw new LibraryError(`A script named "${next.name}" already exists.`);
    if (!existing && before.length >= MAX_SCRIPTS) throw new LibraryError(`The library is full (${MAX_SCRIPTS} scripts).`);
    await this._commit(existing ? before.map((s) => (s.id === next.id ? next : s)) : [...before, next], before);
    return next;
  }

  async remove(id) {
    const before = this.read();
    if (!before.some((s) => s.id === id)) throw new LibraryError("That script no longer exists.");
    await this._commit(before.filter((s) => s.id !== id), before);
  }

  async _commit(next, before) {
    this.write(next);
    let ok = false;
    try { ok = await this.persist(); } catch (_) { ok = false; }
    if (!ok) { this.write(before); throw new LibraryError("Could not save to the encrypted vault (is it unlocked?). Nothing was changed."); }
  }
}

/** Removes accidental markdown fences. A fenced block wins over surrounding chatter; one-sided fences are trimmed. */
export function stripFences(text) {
  let t = String(text ?? "").replace(/\r\n/g, "\n").trim();
  const block = /```[\w+.-]*[ \t]*\n([\s\S]*?)\n?```/.exec(t);
  if (block) t = block[1];
  else t = t.replace(/^```[\w+.-]*[ \t]*\n?/, "").replace(/\n?```\s*$/, "");
  t = t.trim();
  return t ? `${t}\n` : "";
}

/**
 * One non-streaming generateContent call with the key/model already stored in the vault. Returns the script text only:
 * it never runs, saves or sends anything to the daemon.
 */
export async function generateScript({ apiKey, model, instruction, current = "", fetchImpl = (...a) => globalThis.fetch(...a), timeoutMs = 60000, signal } = {}) {
  if (!apiKey) throw new ScriptAssistError("No Gemini API key available. Add it in Config → Gemini API Key, then Save Secrets.", "no_key");
  const ask = String(instruction ?? "").trim();
  if (!ask) throw new ScriptAssistError("Describe what the script should do first.", "empty_instruction");
  if (String(current).length > MAX_SCRIPT_CHARS) throw new ScriptAssistError(`The scratchpad is too large to send (${MAX_SCRIPT_CHARS / 1000} KB max).`, "too_large");
  const user = String(current).trim()
    ? `Instruction: ${ask}\n\nCurrent script (apply the instruction to it and return the complete updated script):\n${current}`
    : `Instruction: ${ask}`;
  const name = String(model || "").replace(/^models\//, "");
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  signal?.addEventListener("abort", () => ctl.abort(), { once: true });
  let resp;
  try {
    resp = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(name)}:generateContent`, {
      method: "POST", signal: ctl.signal,
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey }, // header, never the URL
      body: JSON.stringify({ system_instruction: { parts: [{ text: ASSIST_SYSTEM }] }, contents: [{ role: "user", parts: [{ text: user }] }] }),
    });
  } catch (err) {
    if (ctl.signal.aborted) throw new ScriptAssistError(signal?.aborted ? "Cancelled." : "Gemini took too long to answer. Try again.", "timeout");
    throw new ScriptAssistError("Could not reach Gemini (offline or blocked). Check the connection and try again.", "network");
  } finally {
    clearTimeout(timer);
  }
  const data = await resp.json().catch(() => ({}));
  const msg = data?.error?.message || "";
  if (!resp.ok) {
    if (resp.status === 429) throw new ScriptAssistError("Gemini rate limit reached (429). Wait a minute and try again.", "rate_limit");
    if (resp.status === 401 || resp.status === 403 || (resp.status === 400 && /api key/i.test(msg))) throw new ScriptAssistError("Gemini rejected the API key. Check it in Config (Connections → Gemini API → Test).", "auth");
    if (resp.status === 404) throw new ScriptAssistError(`Model "${name}" is not available for this key. Change it in Config.`, "model");
    if (resp.status >= 500) throw new ScriptAssistError(`Gemini is having trouble (${resp.status}). Try again in a moment.`, "server");
    throw new ScriptAssistError(`Gemini error ${resp.status}${msg ? `: ${msg}` : ""}`, "api");
  }
  const cand = data?.candidates?.[0];
  const text = (cand?.content?.parts || []).map((p) => p.text).filter(Boolean).join("");
  if (!text.trim()) {
    const why = data?.promptFeedback?.blockReason || cand?.finishReason;
    const blocked = Boolean(why) && why !== "STOP"; // STOP = finished normally, just with no text
    throw new ScriptAssistError(blocked ? `Gemini returned no script (${why}). Rephrase the request.` : "Gemini returned an empty answer. Try again.", blocked ? "blocked" : "empty");
  }
  const script = stripFences(text);
  if (!script) throw new ScriptAssistError("Gemini returned an empty script. Try again.", "empty");
  return script;
}
