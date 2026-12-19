// Pairing link v1:  https://<pwa>/#pair=<base64url(JSON {v:1, n:name, h:host, p:port, t:token})>
// The payload lives in the URL *fragment*: it is never sent to the web server (GitHub Pages) and we strip it from the
// address bar / history immediately, before anything else runs.
import { checkHost } from "./daemon-client.js";

export class PairingError extends Error {}

export function decodeB64Url(s) {
  const b = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b + "=".repeat((4 - (b.length % 4)) % 4));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

/** Returns { name, host, port, token }, or null when `hash` is not a pairing link. Throws PairingError when it is a broken one. */
export function parsePairing(hash) {
  if (!String(hash || "").startsWith("#pair=")) return null;
  const m = /^#pair=([A-Za-z0-9_-]+)$/.exec(hash);
  if (!m) throw new PairingError("This pairing link is damaged. Run `sudo remote-deck-pair` on the device and use the new link.");
  let data;
  try { data = JSON.parse(decodeB64Url(m[1])); } catch (_) { throw new PairingError("This pairing link is damaged. Run `sudo remote-deck-pair` on the device and use the new link."); }
  if (!data || typeof data !== "object" || data.v !== 1) throw new PairingError("This pairing link was made by a different version of Remote Deck.");
  const host = String(data.h ?? "").trim();
  const port = Number(data.p);
  const token = String(data.t ?? "");
  const hc = checkHost(host, "http:"); // syntax only here; hostname-vs-HTTPS advice is shown when connecting
  if (hc.level === "error") throw new PairingError(`The pairing link has an invalid address: ${hc.message}`);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new PairingError("The pairing link has an invalid port.");
  if (token.length < 16 || token.length > 256) throw new PairingError("The pairing link has an invalid token.");
  const name = String(data.n ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, 40) || host;
  return { name, host, port, token };
}

/** Reads a pairing link from the current URL and removes it from the address bar. -> null | { pair } | { error } */
export function takePairingFromUrl(loc = globalThis.location, hist = globalThis.history) {
  const hash = loc?.hash || "";
  if (!hash.startsWith("#pair=")) return null;
  try { hist?.replaceState?.(null, "", (loc.pathname || "/") + (loc.search || "")); } catch (_) { /* best effort */ }
  try { return { pair: parsePairing(hash) }; } catch (e) { return { error: e.message }; }
}
