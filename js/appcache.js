// Device-side housekeeping: the service-worker cache (inspect / purge) and storage persistence.
// Nothing here touches localStorage or the vault: purging the app cache never loses secrets, targets or settings.

const PREFIX = "remote-deck-cache-";
const defaultScope = () => new URL("./", globalThis.location?.href || "http://localhost/").href;

export async function cacheInfo({ cachesApi = globalThis.caches, prefix = PREFIX } = {}) {
  if (!cachesApi) return { supported: false, caches: [], files: 0 };
  const list = [];
  for (const name of await cachesApi.keys()) {
    if (!name.startsWith(prefix)) continue;
    list.push({ name, entries: (await (await cachesApi.open(name)).keys()).length });
  }
  return { supported: true, caches: list, files: list.reduce((n, c) => n + c.entries, 0) };
}

/** Deletes this app's caches and unregisters this app's service worker (only its own scope: Pages shares one origin). */
export async function purgeAppCache({ cachesApi = globalThis.caches, swApi = globalThis.navigator?.serviceWorker, scope = defaultScope(), prefix = PREFIX } = {}) {
  const res = { supported: Boolean(cachesApi || swApi?.getRegistrations), cachesDeleted: 0, registrationsRemoved: 0 };
  if (cachesApi) {
    for (const name of await cachesApi.keys()) if (name.startsWith(prefix) && (await cachesApi.delete(name))) res.cachesDeleted += 1;
  }
  if (swApi?.getRegistrations) {
    for (const reg of await swApi.getRegistrations()) if (reg.scope === scope && (await reg.unregister())) res.registrationsRemoved += 1;
  }
  return res;
}

export async function storageInfo(storage = globalThis.navigator?.storage) {
  if (!storage) return { supported: false, persisted: false, usage: null, quota: null };
  let persisted = false, usage = null, quota = null;
  try { persisted = storage.persisted ? Boolean(await storage.persisted()) : false; } catch (_) { /* unsupported */ }
  try { const e = await storage.estimate?.(); usage = e?.usage ?? null; quota = e?.quota ?? null; } catch (_) { /* unsupported */ }
  return { supported: true, persisted, usage, quota };
}

export async function requestPersistence(storage = globalThis.navigator?.storage) {
  try { return Boolean(await storage?.persist?.()); } catch (_) { return false; }
}

export function formatBytes(n) {
  if (n == null) return "?";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
