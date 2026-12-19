// DaemonClient v0.2: http:// API + auto-reconnecting ws:// with one-time tickets,
// job tracking (re-attach with replay), heartbeat, backoff and stale-socket guards.

export class DaemonError extends Error {
  constructor(message, kind = "http", status = 0) {
    super(message);
    this.kind = kind; // "network" | "http" | "config"
    this.status = status;
  }
}

const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;

/** Validate a profile host. Browsers only allow ws:// from an HTTPS page for IP literals and *.local. */
export function checkHost(host, pageProtocol = globalThis.location?.protocol) {
  const h = String(host || "").trim();
  if (!h) return { level: "error", message: "Host is required." };
  if (/[\s/@?#]/.test(h) || h.includes("://")) return { level: "error", message: "Enter only the IP address or hostname (no http://, path or port)." };
  const literal = IPV4.test(h) || h.includes(":") || h.toLowerCase().endsWith(".local") || h === "localhost";
  if (!literal && pageProtocol === "https:") {
    return { level: "warn", message: "Custom hostnames are blocked as mixed content from an HTTPS page. Use the IP address or a .local name." };
  }
  return { level: "ok", message: "" };
}

export function hostForUrl(host) {
  const h = String(host).trim();
  return h.includes(":") && !h.startsWith("[") ? `[${h}]` : h;
}

/** 'granted' | 'prompt' | 'denied' | 'unsupported' (Chrome's Local Network Access permission). */
export async function localNetworkState() {
  try {
    const st = await navigator.permissions.query({ name: "local-network" });
    return st.state;
  } catch (_) {
    return "unsupported";
  }
}

export class DaemonClient {
  constructor({ onOutput, onExit, onError, onStatus, onNotice, hbInterval = 15000, hbStale = 40000, backoffBase = 1000 } = {}) {
    this.onOutput = onOutput || (() => {});
    this.onExit = onExit || (() => {});
    this.onError = onError || (() => {});
    this.onStatus = onStatus || (() => {});
    this.onNotice = onNotice || (() => {});
    this.hbInterval = hbInterval;
    this.hbStale = hbStale;
    this.backoffBase = backoffBase;
    this.profile = null;
    this.ws = null;
    this.gen = 0; // bumped on every user-initiated connect/disconnect; stale async work checks it
    this.backoff = 0;
    this.manualClose = true;
    this.reconnectTimer = null;
    this.hbTimer = null;
    this.lastRx = 0;
    this.jobs = new Map(); // id -> { lastSeq }
    this.waiters = new Map(); // id -> { buf, resolve, timer }
    this.status = "disconnected";
    if (typeof document !== "undefined" && typeof addEventListener === "function") {
      document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && this._wake());
      addEventListener("online", () => this._wake());
      addEventListener("pageshow", () => this._wake());
    }
  }

  httpBase() {
    if (!this.profile || !this.profile.host || !this.profile.port) return null;
    return `http://${hostForUrl(this.profile.host)}:${this.profile.port}`;
  }

  _setStatus(state, detail = "") {
    this.status = state;
    this.onStatus(state, detail);
  }

  async _networkHint(timedOut) {
    const parts = [timedOut ? `Timed out reaching ${this.httpBase()}.` : `Cannot reach ${this.httpBase()}.`];
    if ((await localNetworkState()) === "denied") {
      parts.push("Local network access is blocked for this site: allow it in the browser's site settings (Chrome: Site settings → Local network).");
    } else {
      parts.push(`Check the IP/port, that the daemon is running, and that its allowed_origins contains ${globalThis.location?.origin ?? "this page's origin"}.`);
    }
    return parts.join(" ");
  }

  async api(method, path, body = null, { timeoutMs = 15000 } = {}) {
    const base = this.httpBase();
    if (!base) throw new DaemonError("No active target profile", "config");
    const headers = {};
    if (this.profile.token) headers.Authorization = `Bearer ${this.profile.token}`;
    if (body !== null) headers["Content-Type"] = "application/json";
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(`${base}${path}`, {
        method, headers, signal: ctl.signal, cache: "no-store",
        body: body !== null ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      throw new DaemonError(await this._networkHint(ctl.signal.aborted), "network");
    } finally {
      clearTimeout(timer);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new DaemonError(data.error || `HTTP ${res.status}`, "http", res.status);
    return data;
  }

  // ---------- connection ----------
  connect(profile) {
    this._teardown(true);
    this.profile = profile || null;
    this.manualClose = false;
    this.gen += 1;
    this.backoff = 0;
    if (!this.httpBase()) return this._setStatus("disconnected");
    this._open(this.gen);
  }

  disconnect() {
    this.manualClose = true;
    this.gen += 1;
    this._teardown(true);
    this._setStatus("disconnected");
  }

  _teardown(clearJobs) {
    clearTimeout(this.reconnectTimer);
    this._stopHeartbeat();
    const s = this.ws;
    this.ws = null;
    if (s) {
      s.onopen = s.onmessage = s.onclose = s.onerror = null;
      try { s.close(); } catch (_) { /* already closing */ }
    }
    if (clearJobs) {
      for (const [id, w] of this.waiters) { clearTimeout(w.timer); w.resolve({ output: w.buf, error: "Disconnected from target" }); this.waiters.delete(id); }
      this.jobs.clear();
    }
  }

  async _open(gen) {
    if (gen !== this.gen) return;
    this._setStatus("connecting");
    let ticket;
    try {
      ticket = (await this.api("POST", "/ws-ticket", {})).ticket;
    } catch (err) {
      if (gen !== this.gen) return;
      if (err.kind === "http" && err.status === 401) return this._setStatus("auth_failed", "Token rejected by the daemon (401). Fix the token in the target profile.");
      if (err.kind === "http" && err.status === 403) return this._setStatus("auth_failed", err.message);
      this.onNotice(err.message);
      return this._scheduleReconnect(gen, err.status === 429 ? 3 : null);
    }
    if (gen !== this.gen) return;
    let socket;
    try {
      socket = new WebSocket(`ws://${hostForUrl(this.profile.host)}:${this.profile.port}/ws?ticket=${encodeURIComponent(ticket)}`);
    } catch (err) {
      this.onNotice(`Browser refused ws:// (${err.message}). From an HTTPS page use an IP address or .local host.`);
      return this._setStatus("disconnected", "ws:// blocked by browser");
    }
    this.ws = socket;
    this.lastRx = Date.now();
    socket.onopen = () => {
      if (this.ws !== socket) return;
      this.backoff = 0;
      this.lastRx = Date.now();
      this._startHeartbeat(socket);
      this._reattachJobs();
      this._setStatus("connected");
    };
    socket.onmessage = (ev) => {
      if (this.ws !== socket) return;
      this.lastRx = Date.now();
      this._handle(ev.data);
    };
    socket.onclose = () => this._drop(socket, gen);
    socket.onerror = () => { /* close always follows */ };
  }

  _drop(socket, gen) {
    if (this.ws !== socket) return;
    this.ws = null;
    this._stopHeartbeat();
    socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
    try { socket.close(); } catch (_) { /* ignore */ }
    this._scheduleReconnect(gen);
  }

  _scheduleReconnect(gen, minExp = null) {
    if (this.manualClose || gen !== this.gen) return;
    clearTimeout(this.reconnectTimer);
    const exp = Math.max(this.backoff, minExp ?? 0);
    const delay = Math.min(30000, this.backoffBase * 2 ** exp) * (0.8 + Math.random() * 0.4);
    this.backoff = Math.min(exp + 1, 5);
    this._setStatus("disconnected", `retrying in ${Math.max(1, Math.round(delay / 1000))}s`);
    this.reconnectTimer = setTimeout(() => this._open(gen), delay);
  }

  _wake() {
    if (this.manualClose || !this.profile || this.status === "auth_failed") return;
    if (this.ws) {
      if (Date.now() - this.lastRx > this.hbInterval) { try { this.ws.send(JSON.stringify({ type: "ping", t: Date.now() })); } catch (_) { this._drop(this.ws, this.gen); } }
      return;
    }
    clearTimeout(this.reconnectTimer);
    this.backoff = 0;
    this._open(this.gen);
  }

  _startHeartbeat(socket) {
    this._stopHeartbeat();
    this.hbTimer = setInterval(() => {
      if (this.ws !== socket) return;
      if (Date.now() - this.lastRx > this.hbStale) return this._drop(socket, this.gen); // half-open socket
      try { socket.send(JSON.stringify({ type: "ping", t: Date.now() })); } catch (_) { this._drop(socket, this.gen); }
    }, this.hbInterval);
  }

  _stopHeartbeat() { clearInterval(this.hbTimer); this.hbTimer = null; }

  // ---------- frames ----------
  sendFrame(frame) {
    if (!this.ws || this.ws.readyState !== 1) throw new DaemonError(`Not connected to the daemon (${this.status})`, "network");
    this.ws.send(JSON.stringify(frame));
  }

  _reattachJobs() {
    for (const [id, j] of this.jobs) {
      try { this.sendFrame({ type: "attach", id, since: j.lastSeq }); } catch (_) { /* retried on next open */ }
    }
  }

  _handle(raw) {
    let m;
    try { m = JSON.parse(raw); } catch (e) { return this.onError({ id: null, message: `Bad frame from daemon: ${e.message}` }); }
    if (m.type === "pong" || m.type === "hello" || m.type === "started" || m.type === "jobs") return;
    if (m.id && m.seq != null) {
      const j = this.jobs.get(m.id);
      if (j) { if (m.seq <= j.lastSeq) return; j.lastSeq = m.seq; }
    }
    if (m.type === "output") {
      const w = this.waiters.get(m.id);
      if (w) { w.buf += m.data; if (w.buf.length > 40000) w.buf = w.buf.slice(-20000); }
      this.onOutput(m);
    } else if (m.type === "gap") {
      this.onOutput({ id: m.id, stream: "stderr", data: `\n[missed ${m.missed} output frames while disconnected]\n` });
    } else if (m.type === "exit") {
      this._finish(m.id, { exit: m });
      this.onExit(m);
    } else if (m.type === "error") {
      if (m.id && this.jobs.has(m.id)) this._finish(m.id, { error: m.message });
      this.onError(m);
    }
  }

  _finish(id, result) {
    this.jobs.delete(id);
    const w = this.waiters.get(id);
    if (w) { clearTimeout(w.timer); this.waiters.delete(id); w.resolve({ output: w.buf, ...result }); }
  }

  _waitForJob(id, timeoutMs) {
    return new Promise((resolve) => {
      const w = { buf: "", resolve, timer: null };
      w.timer = setTimeout(() => { this.waiters.delete(id); resolve({ output: w.buf, timedOut: true }); }, timeoutMs);
      this.waiters.set(id, w);
    });
  }

  _start(payload, waitMs = 0) {
    const id = `job-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const done = waitMs ? this._waitForJob(id, waitMs) : null; // register before sending: no race
    this.jobs.set(id, { lastSeq: 0 });
    try {
      this.sendFrame({ ...payload, id });
    } catch (err) {
      this.jobs.delete(id);
      const w = this.waiters.get(id);
      if (w) { clearTimeout(w.timer); this.waiters.delete(id); }
      throw err;
    }
    return { id, done };
  }

  exec(cmd, cwd, timeout = 30) { return this._start({ type: "exec", cmd, cwd, timeout }).id; }
  runScript(filename, content, cwd, timeout = 60) { return this._start({ type: "run_script", filename, content, cwd, timeout }).id; }
  /** Returns { id, done } where done resolves to { output, exit? | error? | timedOut? }. */
  execJob(cmd, cwd, timeout = 30) { return this._start({ type: "exec", cmd, cwd, timeout }, (timeout + 20) * 1000); }
  scriptJob(filename, content, cwd, timeout = 60) { return this._start({ type: "run_script", filename, content, cwd, timeout }, (timeout + 20) * 1000); }

  activeJobIds() { return [...this.jobs.keys()]; }

  /** Abort one job, or every job this client is tracking. Returns how many abort frames were sent. */
  abort(id = null) {
    const ids = id ? [id] : this.activeJobIds();
    ids.forEach((jid) => this.sendFrame({ type: "abort", id: jid }));
    return ids.length;
  }
}
