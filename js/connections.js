// Connection testers for the three things the app talks to. Each returns
//   { state: "ok" | "warn" | "fail" | "unset", summary, detail, ms, at }
// Gemini is checked with a models lookup (free: no tokens are spent); GitHub with a repo + folder lookup.
import { DEFAULT_MODEL } from "./gemini-loop.js";

const res = (state, summary, ms = null, detail = "") => ({ state, summary, detail, ms, at: Date.now() });
const unset = (summary) => res("unset", summary);
const defaultFetch = (...a) => globalThis.fetch(...a);

export function timeAgo(at, now = Date.now()) {
  if (!at) return "";
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

async function timed(fetchImpl, url, opts, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const resp = await fetchImpl(url, { ...opts, signal: ctl.signal });
    return { resp, ms: Date.now() - t0 };
  } catch (err) {
    err.timedOut = ctl.signal.aborted;
    err.ms = Date.now() - t0;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function testGemini({ apiKey, model, fetchImpl = defaultFetch, timeoutMs = 10000 } = {}) {
  if (!apiKey) return unset("No API key saved");
  const name = String(model || DEFAULT_MODEL).replace(/^models\//, "");
  try {
    const { resp, ms } = await timed(fetchImpl, `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(name)}`,
      { headers: { "x-goog-api-key": apiKey } }, timeoutMs); // header, never the URL
    const msg = (await resp.json().catch(() => ({})))?.error?.message || "";
    if (resp.ok) return res("ok", `Key valid · ${name} available`, ms);
    if (resp.status === 400 && /api key/i.test(msg)) return res("fail", "Key rejected by Google (invalid key)", ms, msg);
    if (resp.status === 401 || resp.status === 403) return res("fail", "Key not accepted (permission denied, API not enabled, or key restricted)", ms, msg);
    if (resp.status === 404) return res("warn", `Model "${name}" is not available for this key. Change it in Config`, ms, msg);
    if (resp.status === 429) return res("warn", "Rate limited right now (the key itself works)", ms, msg);
    return res("fail", `Google API error ${resp.status}`, ms, msg);
  } catch (err) {
    return res("fail", err.timedOut ? "Timed out reaching Google" : "Cannot reach Google (offline or blocked)", err.ms ?? null, err.message);
  }
}

export async function testGithub({ repo, path, token, fetchImpl = defaultFetch, timeoutMs = 10000 } = {}) {
  if (!repo) return unset("No repo set");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    return res("fail", /^[\w.-]+$/.test(repo) ? `"${repo}" is only an owner. Enter owner/repo, e.g. ${repo}/remote-deck-skills` : "Repo must look like owner/repo");
  }
  const headers = { Accept: "application/vnd.github+json", ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  try {
    const first = await timed(fetchImpl, `https://api.github.com/repos/${repo}`, { headers }, timeoutMs);
    const left1 = first.resp.headers?.get?.("x-ratelimit-remaining");
    const st = first.resp.status;
    if (st === 401) return res("fail", "Token rejected by GitHub (expired or revoked)", first.ms);
    if (st === 403) return left1 === "0" ? res("warn", "GitHub rate limit reached. Add a token to raise it", first.ms) : res("fail", "GitHub refused access (403)", first.ms);
    if (st === 404) return res("fail", token ? "Repo not found, or this token cannot see it" : "Repo not found (private? add a token)", first.ms);
    if (!first.resp.ok) return res("fail", `GitHub API error ${st}`, first.ms);

    const folder = String(path || "skills").replace(/^\/+|\/+$/g, "");
    const url = `https://api.github.com/repos/${repo}/contents/${folder.split("/").map(encodeURIComponent).join("/")}`;
    const second = await timed(fetchImpl, url, { headers }, timeoutMs);
    const left = second.resp.headers?.get?.("x-ratelimit-remaining") ?? left1;
    const ms = first.ms + second.ms;
    const tail = left != null ? ` · ${left} API calls left` : "";
    if (second.resp.status === 404) return res("warn", `Repo reachable, but folder "${folder}" not found${tail}`, ms);
    if (!second.resp.ok) return res("warn", `Repo reachable; folder lookup failed (${second.resp.status})${tail}`, ms);
    const body = await second.resp.json().catch(() => null);
    if (!Array.isArray(body)) return res("warn", `"${folder}" is a file, not a folder${tail}`, ms);
    return res("ok", `Repo reachable · ${body.length} item(s) in ${folder}/${tail}`, ms);
  } catch (err) {
    return res("fail", err.timedOut ? "Timed out reaching GitHub" : "Cannot reach GitHub (offline or blocked)", err.ms ?? null, err.message);
  }
}

export async function testDaemon(daemon, { appProto = 2 } = {}) {
  if (!daemon?.profile) return unset("No target selected");
  const t0 = Date.now();
  try {
    await daemon.api("GET", "/health", null, { timeoutMs: 8000 });           // reachable + CORS
    const info = await daemon.api("GET", "/info", null, { timeoutMs: 8000 }); // token accepted
    const ms = Date.now() - t0;
    if (info.proto !== appProto) return res("warn", `Daemon speaks protocol ${info.proto}, the app expects ${appProto}. Update one of them`, ms);
    if (daemon.status !== "connected") return res("warn", `HTTP and token OK (${ms} ms) but the WebSocket is ${daemon.status}`, ms);
    return res("ok", `Daemon ${info.version} · ${info.hostname} · ${ms} ms`, ms);
  } catch (err) {
    const ms = Date.now() - t0;
    if (err.kind === "http" && err.status === 401) return res("fail", "Token rejected by the daemon (401). Re-pair or fix the token", ms);
    return res("fail", err.message || "Daemon unreachable", ms);
  }
}
