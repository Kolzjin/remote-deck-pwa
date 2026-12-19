// Vault v2. AES-GCM + PBKDF2 when the page is a secure context; otherwise an explicit
// *unencrypted* mode (crypto.subtle does not exist on plain http://). Never overwrites a vault it cannot read.

const BASE_KEY = "remote_deck_vault_v2";
const LEGACY_KEY = "remote_deck_encrypted_vault_v1";
export const KDF_ITER = 600000;
const LEGACY_ITER = 150000;
const enc = new TextEncoder();
const dec = new TextDecoder();

export class VaultError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

export const defaultPayload = () => ({
  geminiKey: "", geminiModel: "", githubRepo: "", githubPath: "skills", githubToken: "", profiles: [],
  skillsCache: null, // last GitHub skill sync: { fetchedAt, items: [{ name, source, instructions }] }
  scripts: [], // Script Library: [{ id, name, description, filename, content, updatedAt }]
  prefs: { lastProfileId: "", skillName: "", maxSteps: 4 },
});

/** Keeps a non-extractable CryptoKey between sessions ("remember this device"). IndexedDB can store CryptoKey objects. */
export class IdbKeyStore {
  constructor(name = "remote-deck-keystore") { this.name = name; }
  _open() {
    return new Promise((resolve, reject) => {
      const r = indexedDB.open(this.name, 1);
      r.onupgradeneeded = () => r.result.createObjectStore("keys");
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }
  async _run(mode, fn) {
    const db = await this._open();
    return new Promise((resolve, reject) => {
      const req = fn(db.transaction("keys", mode).objectStore("keys"));
      req.onsuccess = () => { db.close?.(); resolve(req.result); };
      req.onerror = () => reject(req.error);
    });
  }
  get(id) { return this._run("readonly", (st) => st.get(id)); }
  put(id, value) { return this._run("readwrite", (st) => st.put(value, id)); }
  delete(id) { return this._run("readwrite", (st) => st.delete(id)); }
}
export class MemoryKeyStore {
  constructor() { this.m = new Map(); }
  async get(id) { return this.m.get(id); }
  async put(id, v) { this.m.set(id, v); }
  async delete(id) { this.m.delete(id); }
}
const defaultKeystore = () => (typeof indexedDB !== "undefined" ? new IdbKeyStore() : null);

const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export function cryptoAvailable() {
  return globalThis.isSecureContext !== false && !!globalThis.crypto?.subtle;
}

export class EncryptedVault {
  constructor({ storage = globalThis.localStorage, iterations = KDF_ITER, scope, keystore = defaultKeystore() } = {}) {
    this.storage = storage;
    this.keystore = keystore;
    this.iter = iterations;
    this.mode = cryptoAvailable() ? "aes-gcm" : "plain";
    const dir = scope ?? (globalThis.location?.pathname || "/").replace(/[^/]*$/, ""); // per-path: GitHub Pages shares one origin
    this.key = `${BASE_KEY}:${dir}`;
    this.cryptoKey = null;
    this.salt = null;
    this.cached = null; // decrypted payload for plain records
    this.persisted = false;
  }

  _record() {
    const raw = this.storage.getItem(this.key);
    if (raw) { try { return JSON.parse(raw); } catch (_) { return { corrupt: true }; } }
    const legacy = this.storage.getItem(LEGACY_KEY);
    if (legacy) { try { return { ...JSON.parse(legacy), legacy: true }; } catch (_) { return { corrupt: true }; } }
    return null;
  }

  status() {
    const rec = this._record();
    const storedMode = !rec ? null : rec.corrupt ? "corrupt" : rec.mode === "plain" ? "plain" : "aes-gcm";
    let unlocked = false;
    if (storedMode === null) unlocked = this.mode === "plain";
    else if (storedMode === "plain") unlocked = true;
    else if (storedMode === "aes-gcm") unlocked = this.mode === "aes-gcm" && !!this.cryptoKey;
    let blocked = null;
    if (storedMode === "corrupt") blocked = "Stored vault is corrupted.";
    else if (this.mode === "plain" && storedMode === "aes-gcm") blocked = "This vault is encrypted, but this page is not a secure context (plain http). Open the HTTPS copy of the app to unlock it.";
    return { stored: !!rec, storedMode, mode: this.mode, unlocked, blocked };
  }

  async _derive(passphrase, salt, iter) {
    const base = await crypto.subtle.importKey("raw", enc.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
    return crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: iter, hash: "SHA-256" }, base,
      { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  }

  /** Create the first vault. Refuses if one exists. */
  async create(passphrase) {
    if (this._record()) throw new VaultError("A vault already exists; unlock it instead.", "exists");
    if (this.mode === "aes-gcm") {
      if (!passphrase || passphrase.length < 8) throw new VaultError("Use a passphrase of at least 8 characters.", "weak");
      this.salt = crypto.getRandomValues(new Uint8Array(16));
      this.cryptoKey = await this._derive(passphrase, this.salt, this.iter);
    }
    const payload = defaultPayload();
    await this._write(payload);
    return payload;
  }

  async unlock(passphrase = "") {
    const rec = this._record();
    if (!rec) throw new VaultError("No vault yet.", "none");
    if (rec.corrupt) throw new VaultError("Stored vault is corrupted.", "corrupt");
    if (rec.mode === "plain") {
      const payload = { ...defaultPayload(), ...JSON.parse(rec.data) };
      if (this.mode === "aes-gcm" && passphrase) { // upgrade to encrypted on next save
        if (passphrase.length < 8) throw new VaultError("Use a passphrase of at least 8 characters.", "weak");
        this.salt = crypto.getRandomValues(new Uint8Array(16));
        this.cryptoKey = await this._derive(passphrase, this.salt, this.iter);
      }
      return payload;
    }
    if (this.mode !== "aes-gcm") throw new VaultError("Encrypted vault cannot be opened on an insecure page.", "insecure");
    const iter = rec.iter || LEGACY_ITER;
    const salt = unb64(rec.salt);
    const key = await this._derive(passphrase, salt, iter);
    let payload;
    try {
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(rec.iv) }, key, unb64(rec.data));
      payload = { ...defaultPayload(), ...JSON.parse(dec.decode(plain)) };
    } catch (_) {
      throw new VaultError("Wrong passphrase or corrupted vault.", "bad_passphrase");
    }
    if (rec.legacy || iter !== this.iter) { // migrate to v2 params
      this.salt = crypto.getRandomValues(new Uint8Array(16));
      this.cryptoKey = await this._derive(passphrase, this.salt, this.iter);
      await this._write(payload);
      this.storage.removeItem(LEGACY_KEY);
    } else {
      this.salt = salt;
      this.cryptoKey = key;
    }
    return payload;
  }

  async save(payload) {
    const st = this.status();
    if (st.blocked) throw new VaultError(st.blocked, "blocked");
    if (!st.unlocked) {
      if (!st.stored) throw new VaultError("Create the vault first (set a passphrase).", "none");
      throw new VaultError("Vault is locked. Unlock it before saving (saving now would overwrite it).", "locked");
    }
    await this._write(payload);
  }

  async _write(payload) {
    let rec;
    if (this.cryptoKey) {
      const iv = crypto.getRandomValues(new Uint8Array(12)); // fresh IV per save; key + salt are cached
      const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, this.cryptoKey, enc.encode(JSON.stringify(payload)));
      rec = { v: 2, mode: "aes-gcm", kdf: "PBKDF2-SHA256", iter: this.iter, salt: b64(this.salt), iv: b64(iv), data: b64(ct) };
    } else {
      rec = { v: 2, mode: "plain", data: JSON.stringify(payload) };
    }
    this.storage.setItem(this.key, JSON.stringify(rec));
    if (!this.persisted) { this.persisted = true; try { navigator.storage?.persist?.(); } catch (_) { /* best effort */ } }
  }

  lock() { this.cryptoKey = null; this.salt = null; }

  // ----- remember this device: skip the passphrase next time (opt-in; anyone using this browser profile can open the app) -----
  async remember() {
    if (!this.keystore) throw new VaultError("This browser cannot keep a key between sessions.", "unsupported");
    if (this.mode !== "aes-gcm") throw new VaultError("Nothing to remember: secrets are not encrypted on this page.", "plain");
    if (!this.cryptoKey || !this.salt) throw new VaultError("Unlock the vault first.", "locked");
    await this.keystore.put(this.key, { key: this.cryptoKey, salt: b64(this.salt), iter: this.iter });
  }

  async isRemembered() {
    try { return Boolean(this.keystore && (await this.keystore.get(this.key))); } catch (_) { return false; }
  }

  async forget() {
    try { await this.keystore?.delete(this.key); } catch (_) { /* nothing stored */ }
  }

  /** Unlocks with the remembered key. Returns the payload, or null (and forgets) if it no longer matches the vault. */
  async autoUnlock() {
    if (this.mode !== "aes-gcm" || !this.keystore) return null;
    const rec = this._record();
    if (!rec || rec.corrupt || rec.mode === "plain" || rec.legacy || rec.iter !== this.iter) return null;
    let entry;
    try { entry = await this.keystore.get(this.key); } catch (_) { return null; }
    if (!entry) return null;
    if (entry.salt !== rec.salt) { await this.forget(); return null; } // vault was re-keyed since
    try {
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(rec.iv) }, entry.key, unb64(rec.data));
      const payload = { ...defaultPayload(), ...JSON.parse(dec.decode(plain)) };
      this.cryptoKey = entry.key;
      this.salt = unb64(rec.salt);
      return payload;
    } catch (_) {
      await this.forget();
      return null;
    }
  }

  // ----- backup: the stored record as a file (already encrypted unless this page runs in plain mode) -----
  exportBackup() {
    const rec = this._record();
    if (!rec || rec.corrupt) throw new VaultError("Nothing to back up yet. Save something first.", "none");
    const { legacy, ...record } = rec;
    const encrypted = record.mode !== "plain";
    return { encrypted, text: JSON.stringify({ app: "remote-deck", kind: "vault-backup", v: 1, exportedAt: new Date().toISOString(), encrypted, record }, null, 2) };
  }

  async importBackup(text, { overwrite = false } = {}) {
    let b;
    try { b = JSON.parse(text); } catch (_) { throw new VaultError("That file is not a Remote Deck backup (not JSON).", "bad_backup"); }
    const r = b?.record;
    const valid = b?.app === "remote-deck" && b?.kind === "vault-backup" && b?.v === 1 && r && typeof r === "object" &&
      ((r.mode === "plain" && typeof r.data === "string") || (typeof r.salt === "string" && typeof r.iv === "string" && typeof r.data === "string"));
    if (!valid) throw new VaultError("That file is not a Remote Deck backup.", "bad_backup");
    if (this._record() && !overwrite) throw new VaultError("A vault already exists on this device. Importing would replace it.", "exists");
    this.storage.setItem(this.key, JSON.stringify(r));
    this.storage.removeItem(LEGACY_KEY);
    this.lock();
    await this.forget(); // a remembered key belongs to the vault that was just replaced
    return { encrypted: r.mode !== "plain" };
  }
  isUnlocked() { return this.status().unlocked; }
}
