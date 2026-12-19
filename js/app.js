import { EncryptedVault, defaultPayload } from "./crypto-store.js";
import { DaemonClient, checkHost } from "./daemon-client.js";
import { GeminiAgentRunner, DEFAULT_MODEL } from "./gemini-loop.js";
import { createUI } from "./ui.js";
import { ScriptLibrary, generateScript, normalizeScripts } from "./script-library.js";
import { takePairingFromUrl } from "./pairing.js";
import { testGemini, testGithub, testDaemon, timeAgo } from "./connections.js";
import { cacheInfo, purgeAppCache, storageInfo, requestPersistence, formatBytes } from "./appcache.js";

const APP_VERSION = "v0.5.0";
const PROTO = 2;
const AUTO_LOCK_MS = 15 * 60 * 1000;
const SKILL_EXT = /\.(md|markdown|txt|ya?ml|json)$/i;
const SKILL_MAX_BYTES = 20000;

const DEFAULT_SKILLS = [
  { name: "Host Diagnostics", source: "pwa", instructions: "Check current working directory, disk usage (df -h), memory (free -m), and active services without destructive changes." },
  { name: "Script Dry-Check & Run", source: "pwa", instructions: "Inspect target files if needed, write clean shell/python scripts, run them, and report stdout, stderr, and exit status." },
];

const state = {
  mode: "step", // safest default; Loose is opt-in
  activeProfileId: null,
  editingProfileId: null,
  currentDir: "",
  rootDir: "",
  openedFile: null, // { path, eol }
  pendingPair: null, // from a pairing link, waiting for the user to confirm
  pairAccepted: false,
  remembered: false, // this device opens without the passphrase
  conn: {},
  targetInfo: null,
  skills: [...DEFAULT_SKILLS],
  secrets: defaultPayload(),
};

const vault = new EncryptedVault();
let ui;
let daemon;
let agentRunner;
let lockTimer;
let selectSeq = 0;
let filesSeq = 0;

const say = (msg) => ui.appendLog(msg.endsWith("\n") ? msg : `${msg}\n`);
const activeProfile = () => state.secrets.profiles.find((p) => p.id === state.activeProfileId) || null;
const profileCwd = () => activeProfile()?.cwd || state.rootDir || state.currentDir;
const normalize = (l) => ({ ...defaultPayload(), ...l, profiles: Array.isArray(l?.profiles) ? l.profiles : [], prefs: { ...defaultPayload().prefs, ...(l?.prefs || {}) }, scripts: normalizeScripts(l?.scripts) });
const guard = (label, fn) => async (...a) => { try { await fn(...a); } catch (e) { say(`[${label}] ${e.message}`); } };

// ---------- script library (encrypted, in the vault payload) ----------
const library = new ScriptLibrary({ read: () => state.secrets.scripts, write: (list) => { state.secrets.scripts = list; }, persist: () => persist() });
let assistBusy = false;

function refreshLibrary(selectedId = "") {
  const unlocked = vault.status().unlocked;
  ui.setLibraryEnabled(unlocked);
  ui.renderLibrary(unlocked ? library.list() : [], selectedId);
}

// ---------- connection indicators ----------
const CONN = ["daemon", "gemini", "github"];
function setConn(name, result) {
  const r = { at: Date.now(), ...result };
  state.conn[name] = r;
  const age = r.state === "testing" || r.state === "unset" ? "" : ` · ${timeAgo(r.at)}`;
  ui.setConnection(name, r.state, `${r.summary}${age}`);
}

function refreshDaemonChip(detail = "") {
  if (!activeProfile()) return setConn("daemon", { state: "unset", summary: "No target selected" });
  const st = daemon.status;
  if (st === "connected") return setConn("daemon", { state: "ok", summary: state.targetInfo ? `Connected · ${state.targetInfo.hostname} · daemon ${state.targetInfo.version}` : "Connected" });
  if (st === "connecting") return setConn("daemon", { state: "testing", summary: "Connecting…" });
  if (st === "auth_failed") return setConn("daemon", { state: "fail", summary: detail || "Token rejected by the daemon" });
  return setConn("daemon", { state: "fail", summary: detail ? `Disconnected (${detail})` : "Disconnected" });
}

async function runTest(name) {
  setConn(name, { state: "testing", summary: "Testing…" });
  let r;
  if (name === "daemon") r = await testDaemon(daemon, { appProto: PROTO });
  else if (name === "gemini") r = await testGemini({ apiKey: state.secrets.geminiKey, model: state.secrets.geminiModel });
  else r = await testGithub({ repo: state.secrets.githubRepo, path: state.secrets.githubPath, token: state.secrets.githubToken });
  setConn(name, r);
  return r;
}
const safeTest = (n) => runTest(n).catch((e) => setConn(n, { state: "fail", summary: e.message }));
const testAll = () => Promise.all(CONN.map(safeTest));
const testApis = () => Promise.all(["gemini", "github"].map(safeTest)); // cheap and free: run after unlock / saving keys

// ---------- vault ----------
async function persist(okMsg) {
  try {
    await vault.save(state.secrets);
    if (okMsg) ui.setVaultMessage(okMsg);
    return true;
  } catch (e) {
    ui.setVaultMessage(e.message);
    say(`[Vault] ${e.message}`);
    return false;
  }
}

function refreshVaultUi() {
  const st = vault.status();
  ui.setVaultState(st);
  if (st.blocked) ui.setVaultMessage(st.blocked);
  else if (st.mode === "plain") ui.setVaultMessage("Secrets are stored UNENCRYPTED (this page is not a secure context).");
  else if (!st.stored) ui.setVaultMessage("New vault: choose a passphrase (8+ chars) and enter it twice.");
  else if (!st.unlocked) ui.setVaultMessage("Vault locked — enter passphrase & Unlock.");
  else ui.setVaultMessage("Vault unlocked (AES-GCM, PBKDF2-SHA256).");
  void syncRemember();
}

async function syncRemember() {
  const st = vault.status();
  state.remembered = await vault.isRemembered();
  ui.setRemember({ visible: st.mode === "aes-gcm" && !st.blocked, checked: st.unlocked ? state.remembered : undefined });
}

function restoreSkills() {
  const c = state.secrets.skillsCache;
  const items = Array.isArray(c?.items) ? c.items.filter((x) => x && typeof x.name === "string" && typeof x.instructions === "string") : [];
  state.skills = [...DEFAULT_SKILLS, ...items.map((x) => ({ name: x.name, source: "github", instructions: x.instructions }))];
  ui.renderSkills(state.skills);
  const idx = state.skills.findIndex((x) => x.name === state.secrets.prefs.skillName);
  ui.setSkillIndex(idx >= 0 ? idx : 0);
  if (items.length) say(`[Skills] Restored ${items.length} GitHub skill(s) synced ${timeAgo(c.fetchedAt)}.`);
}

async function savePrefs(patch) { // remembered across sessions inside the vault; silent
  if (!vault.status().unlocked) return;
  const next = { ...state.secrets.prefs, ...patch };
  if (JSON.stringify(next) === JSON.stringify(state.secrets.prefs)) return;
  state.secrets.prefs = next;
  await persist();
}

async function applyLoaded(loaded) {
  state.secrets = normalize(loaded);
  restoreSkills();
  refreshLibrary();
  ui.populateSecretsForm(state.secrets);
  ui.renderProfiles(state.secrets.profiles, state.activeProfileId);
  ui.clearPassphrase();
  ui.setMaxSteps(state.secrets.prefs.maxSteps);
  refreshVaultUi();
  armAutoLock();
  const last = state.secrets.profiles.find((p) => p.id === state.secrets.prefs.lastProfileId) || state.secrets.profiles[0];
  if (last && !state.activeProfileId) await selectProfile(last.id);
  if (state.pairAccepted && state.pendingPair) await completePairing();
  void testApis();
}

function resetSession() {
  daemon.disconnect();
  agentRunner.abort();
  vault.lock();
  state.secrets = defaultPayload();
  state.activeProfileId = null;
  state.targetInfo = null;
  state.editingProfileId = null;
  state.skills = [...DEFAULT_SKILLS];
  ui.renderSkills(state.skills);
  ui.populateSecretsForm(state.secrets);
  ui.clearProfileForm();
  ui.setProfileEditing(false);
  ui.renderProfiles([], null);
  ui.setStatus("disconnected", "Locked");
  CONN.forEach((n) => setConn(n, { state: "unset", summary: "Locked" }));
  refreshLibrary();
}

async function lockVault() { // an explicit lock also forgets "remember this device"
  await vault.forget();
  state.remembered = false;
  resetSession();
  refreshVaultUi();
}

function armAutoLock() {
  clearTimeout(lockTimer);
  if (vault.mode !== "aes-gcm" || !vault.isUnlocked() || state.remembered) return; // remembered devices do not auto-lock
  lockTimer = setTimeout(() => {
    if (agentRunner.running || daemon.activeJobIds().length) return armAutoLock(); // never lock mid-job
    say("[Vault] Auto-locked after inactivity.");
    lockVault();
  }, AUTO_LOCK_MS);
}

// ---------- targets ----------
async function selectProfile(id) {
  const token = ++selectSeq;
  state.activeProfileId = id || null;
  state.targetInfo = null;
  const prof = activeProfile();
  ui.renderProfiles(state.secrets.profiles, state.activeProfileId);
  if (!prof) {
    daemon.disconnect();
    ui.setStatus("disconnected", "No target");
    refreshDaemonChip();
    return;
  }
  void savePrefs({ lastProfileId: prof.id });
  const hc = checkHost(prof.host);
  if (hc.level === "error") return say(`[Target] ${hc.message}`);
  if (hc.level === "warn") say(`[Target] ${hc.message}`);
  daemon.connect(prof); // WebSocket (ticket) — started from a user tap so the browser can show its Local Network prompt
  try {
    const info = await daemon.api("GET", "/info");
    if (token !== selectSeq) return;
    state.targetInfo = info;
    state.rootDir = info.root || info.cwd;
    if (info.proto !== PROTO) say(`[Target] Daemon protocol ${info.proto} ≠ app protocol ${PROTO}; update the daemon.`);
    ui.setStatus(daemon.status, `${info.hostname} (${prof.host}:${prof.port})`);
    refreshDaemonChip();
    try {
      await refreshFiles(prof.cwd || state.rootDir);
    } catch (_) {
      await refreshFiles(state.rootDir); // saved cwd missing / outside root → fall back to the daemon root
    }
  } catch (err) {
    if (token === selectSeq) say(`[Target] ${err.message}`);
  }
}

async function saveProfile(input) {
  const hc = checkHost(input.host);
  if (hc.level === "error") return ui.setVaultMessage(hc.message);
  if (!(input.port >= 1 && input.port <= 65535)) return ui.setVaultMessage("Port must be 1–65535.");
  if (!input.token) return ui.setVaultMessage("The daemon token is required.");
  const before = state.secrets.profiles.slice();
  let profile;
  if (state.editingProfileId) {
    const idx = state.secrets.profiles.findIndex((p) => p.id === state.editingProfileId);
    profile = { ...state.secrets.profiles[idx], ...input };
    state.secrets.profiles[idx] = profile;
  } else {
    const idx = state.secrets.profiles.findIndex((p) => p.host === input.host && p.port === input.port);
    if (idx >= 0) { // same host:port = same target: update (e.g. re-pairing after a token change) instead of duplicating
      profile = { ...state.secrets.profiles[idx], ...input };
      state.secrets.profiles[idx] = profile;
    } else {
      profile = { ...input, id: `p-${Date.now()}` };
      state.secrets.profiles.push(profile);
    }
  }
  if (!(await persist(`Saved target "${profile.name}"`))) {
    state.secrets.profiles = before; // do not keep an unsaved profile in memory
    return;
  }
  state.editingProfileId = null;
  ui.setProfileEditing(false);
  ui.clearProfileForm();
  await selectProfile(profile.id);
}

async function deleteProfile() {
  const prof = activeProfile();
  if (!prof || !window.confirm(`Delete target "${prof.name}"?`)) return;
  const before = state.secrets.profiles.slice();
  state.secrets.profiles = before.filter((p) => p.id !== prof.id);
  if (!(await persist(`Deleted target "${prof.name}"`))) { state.secrets.profiles = before; return; }
  await selectProfile(state.secrets.profiles[0]?.id || null);
}

// ---------- pairing (link from `remote-deck-pair`) ----------
function showPendingPair() {
  const p = state.pendingPair;
  if (!p) return ui.hidePairing();
  ui.showPairing(`Pair with "${p.name}" at ${p.host}:${p.port}? This adds it as a target in this app.`);
}

async function completePairing() {
  const p = state.pendingPair;
  if (!p) return;
  state.pendingPair = null;
  state.pairAccepted = false;
  ui.hidePairing();
  await saveProfile({ name: p.name, host: p.host, port: p.port, token: p.token, cwd: "" });
  say(`[Pair] "${p.name}" (${p.host}:${p.port}) added.`);
}

async function acceptPairing() {
  if (!state.pendingPair) return;
  const st = vault.status();
  if (st.blocked) return ui.showPairing(st.blocked, { canAccept: false });
  if (!st.unlocked) { // aes mode with no/locked vault: finish automatically once the user has created/unlocked it
    state.pairAccepted = true;
    ui.openTab("tab-settings");
    ui.showPairing(st.stored ? "Unlock your vault below; the target is added automatically." : "Choose a passphrase below (twice); the target is added automatically.", { canAccept: false });
    return;
  }
  await completePairing();
}

// ---------- files ----------
async function refreshFiles(dirPath, offset = 0, append = false) {
  const seq = ++filesSeq;
  const res = await daemon.api("GET", `/files?path=${encodeURIComponent(dirPath)}&offset=${offset}&limit=200`);
  if (seq !== filesSeq) return; // a newer navigation won
  state.currentDir = res.path;
  ui.renderFiles(res, state.rootDir, {
    onNavigate: (d) => refreshFiles(d).catch((e) => say(`[Files] ${e.message}`)),
    onOpenFile: (f) => openFile(f).catch((e) => say(`[File] ${e.message}`)),
    onMore: (off) => refreshFiles(res.path, off, true).catch((e) => say(`[Files] ${e.message}`)),
  }, append);
}

async function openFile(filePath) {
  const res = await daemon.api("GET", `/file?path=${encodeURIComponent(filePath)}`);
  state.openedFile = { path: res.path, eol: res.eol };
  ui.showFileEditor(res.path, res.content);
}

// ---------- skills ----------
async function syncGithubSkills() {
  const { githubRepo, githubPath, githubToken } = state.secrets;
  if (!/^[\w.-]+\/[\w.-]+$/.test(githubRepo || "")) {
    return say(/^[\w.-]+$/.test(githubRepo || "") ? `[Skills] "${githubRepo}" is only an owner. Use owner/repo in Config, e.g. ${githubRepo}/remote-deck-skills.` : "[Skills] Set the GitHub repo as owner/repo in Config first.");
  }
  const folder = (githubPath || "skills").replace(/^\/+|\/+$/g, "").split("/").map(encodeURIComponent).join("/");
  const auth = githubToken ? { Authorization: `Bearer ${githubToken}` } : {};
  const resp = await fetch(`https://api.github.com/repos/${githubRepo}/contents/${folder}`, { headers: { Accept: "application/vnd.github+json", ...auth } });
  const items = await resp.json().catch(() => null);
  if (!resp.ok) {
    const limited = resp.headers.get("x-ratelimit-remaining") === "0" ? " (rate limited — add a GitHub token)" : "";
    throw new Error(`${items?.message || `GitHub API ${resp.status}`}${limited}`);
  }
  if (!Array.isArray(items)) throw new Error("That GitHub path is a file, not a folder.");
  const files = items.filter((i) => i.type === "file" && SKILL_EXT.test(i.name) && i.size <= SKILL_MAX_BYTES).slice(0, 20);
  const skipped = items.length - files.length;
  const fetched = await Promise.all(files.map(async (f) => {
    const r = await fetch(f.url, { headers: { Accept: "application/vnd.github.raw+json", ...auth } }); // API URL: CORS-safe for private repos too
    if (!r.ok) throw new Error(`${f.name}: GitHub API ${r.status}`);
    return { name: f.name, source: "github", instructions: await r.text() };
  }));
  state.skills = [...DEFAULT_SKILLS, ...fetched];
  state.secrets.skillsCache = { fetchedAt: Date.now(), items: fetched.map(({ name, instructions }) => ({ name, instructions })) };
  ui.renderSkills(state.skills);
  await persist(); // kept in the vault: no need to sync again after every restart
  say(`[Skills] Loaded ${fetched.length} skill(s) from GitHub${skipped ? ` (${skipped} skipped: not text, too large, or over 20 files)` : ""}. Skill text becomes part of the agent's instructions — only sync repos you control.`);
}

async function loadRepoSkills() {
  const skillDir = `${state.currentDir.replace(/\/+$/, "")}/skills`;
  const res = await daemon.api("GET", `/files?path=${encodeURIComponent(skillDir)}&limit=100`);
  const wanted = (res.entries || []).filter((e) => e.type === "file" && SKILL_EXT.test(e.name) && e.size <= SKILL_MAX_BYTES);
  const loaded = await Promise.all(wanted.map(async (e) => {
    const f = await daemon.api("GET", `/file?path=${encodeURIComponent(`${res.path}/${e.name}`)}`);
    return { name: e.name, source: "host-repo", instructions: f.content };
  }));
  state.skills = [...DEFAULT_SKILLS, ...loaded];
  ui.renderSkills(state.skills);
  say(`[Skills] Loaded ${loaded.length} skill(s) from ${res.path}.`);
}

// ---------- device: cache, storage, backup ----------
async function refreshAppInfo() {
  const ci = await cacheInfo().catch(() => ({ supported: false, caches: [], files: 0 }));
  const cacheTxt = !ci.supported ? "no offline cache on this page (plain http)" : ci.caches.length
    ? `offline cache ${ci.caches.map((c) => c.name.replace("remote-deck-cache-", "")).join(", ")} (${ci.files} files)` : "offline cache empty";
  ui.setAppInfo(`App ${APP_VERSION} · ${cacheTxt}`);
  const si = await storageInfo();
  ui.setStorageInfo(!si.supported ? "Storage: this browser does not report its storage status."
    : `Storage: ${si.persisted ? "persistent ✓ (the browser will not evict your data)" : "best-effort (the browser may evict it when space runs low)"}${si.usage != null ? ` · ${formatBytes(si.usage)} used` : ""}`,
  { canRequest: si.supported && !si.persisted });
}

async function purgeCache() {
  const warn = [
    (agentRunner.running || daemon.activeJobIds().length) && "A job or agent run is active and will be interrupted.",
    navigator.onLine === false && "You appear to be offline: the app may not start until you are back online.",
  ].filter(Boolean).join(" ");
  if (warn && !window.confirm(`${warn} Purge anyway?`)) return;
  const r = await purgeAppCache();
  say(r.supported ? `[Cache] Removed ${r.cachesDeleted} cache(s) and ${r.registrationsRemoved} service worker(s). Keys, settings and targets were not touched. Reloading…`
    : "[Cache] This page has no service-worker cache (plain http). Reloading anyway…");
  setTimeout(() => location.reload(), 400);
}

async function importBackup(text) {
  const hadVault = vault.status().stored;
  if (hadVault && !window.confirm("Replace the vault on this device with this backup? The keys and targets stored here now will be lost.")) return;
  const r = await vault.importBackup(text, { overwrite: hadVault });
  resetSession();
  refreshVaultUi();
  say(r.encrypted ? "[Backup] Imported. Enter your passphrase to unlock it." : "[Backup] Imported (unencrypted backup).");
  if (!r.encrypted) await applyLoaded(await vault.unlock());
}

// ---------- init ----------
function init() {
  ui = createUI({
    onModeChange: (m) => {
      state.mode = m;
      if (m === "loose") say("[Mode] Autonomous: the agent runs commands without asking. File contents and command output are untrusted input to the model.");
    },
    onRunScript: (filename, content) => { try { daemon.runScript(filename, content, profileCwd(), 60); } catch (e) { say(`[Run] ${e.message}`); } },
    onSaveScript: guard("Save", async (filename, content) => {
      const target = `${profileCwd().replace(/\/+$/, "")}/${filename.replace(/[\\/]/g, "_")}`;
      await daemon.api("POST", "/file", { path: target, content, chmod_x: true });
      say(`[Saved] ${target}`);
    }),
    onAbort: () => {
      try { say(daemon.abort() ? "[Abort] Abort sent to running job(s)." : "[Abort] No running jobs."); } catch (e) { say(`[Abort] ${e.message}`); }
    },
    onExec: (cmd) => { try { daemon.exec(cmd, profileCwd(), 30); } catch (e) { say(`[Exec] ${e.message}`); } },
    onGitStatus: guard("Git", async () => {
      const st = await daemon.api("GET", `/git/status?path=${encodeURIComponent(state.currentDir)}`);
      say(`[Git] branch=${st.branch} dirty=${st.dirty} (${st.summary})`);
    }),
    onGitPull: guard("Git Pull", async () => {
      const res = await daemon.api("POST", "/git/pull", { path: state.currentDir }, { timeoutMs: 200000 });
      say(`[Git Pull] ${res.stdout}`);
    }),
    onSaveOpenedFile: guard("Save", async (content) => {
      if (!state.openedFile) return;
      const body = state.openedFile.eol === "crlf" ? content.replace(/\r?\n/g, "\r\n") : content; // textarea normalises to LF
      await daemon.api("POST", "/file", { path: state.openedFile.path, content: body, chmod_x: false });
      say(`[Updated] ${state.openedFile.path}`);
    }),
    onSyncGithubSkills: guard("GitHub Error", syncGithubSkills),
    onLoadRepoSkills: guard("Repo Skills Error", loadRepoSkills),
    onUnlockVault: async (pass, confirm, remember) => {
      try {
        const st = vault.status();
        if (!st.stored && pass !== confirm) return ui.setVaultMessage("Passphrases do not match.");
        await applyLoaded(st.stored ? await vault.unlock(pass) : await vault.create(pass));
        if (remember) await vault.remember().catch((e) => say(`[Vault] ${e.message}`));
        await syncRemember();
        armAutoLock();
      } catch (e) {
        ui.setVaultMessage(e.message);
      }
    },
    onLockVault: () => lockVault(),
    onRememberChange: async (checked) => {
      if (!vault.status().unlocked) return; // a tick while locked applies at the next unlock
      try {
        if (checked) { await vault.remember(); say("[Vault] This device now opens without the passphrase."); }
        else { await vault.forget(); say("[Vault] The passphrase is required again next time."); }
      } catch (e) { say(`[Vault] ${e.message}`); }
      await syncRemember();
      armAutoLock();
    },
    onSaveSecrets: async (patch) => {
      const before = state.secrets;
      state.secrets = { ...state.secrets, ...patch };
      if (!(await persist("Secrets saved."))) { state.secrets = before; return; }
      void testApis();
    },
    onTestConnection: guard("Test", async (name) => { await safeTest(name); }),
    onTestAll: guard("Test", testAll),
    onLibraryLoad: guard("Library", async (id) => {
      const s = library.get(id);
      if (!s) return say("[Library] Pick a saved script first.");
      const cur = ui.getScript();
      if (cur.content.trim() && cur.content !== s.content && !window.confirm(`Replace the scratchpad with "${s.name}"?`)) return;
      ui.setScript({ filename: s.filename, content: s.content });
      ui.setAssistMessage("", "info");
      say(`[Library] Loaded "${s.name}" into the scratchpad.`);
    }),
    onLibrarySave: guard("Library", async (id) => {
      const cur = ui.getScript();
      if (!cur.content.trim()) return say("[Library] The scratchpad is empty: nothing to save.");
      if (id && library.get(id)) { // a script is selected: update it in place
        const s = await library.save({ id, filename: cur.filename, content: cur.content });
        refreshLibrary(s.id);
        return say(`[Library] Updated "${s.name}".`);
      }
      ui.showLibraryForm({ name: cur.filename.replace(/\.[^.]+$/, ""), filename: cur.filename, description: "" }); // new: ask for name/filename inline
    }),
    onLibraryCreate: guard("Library", async ({ name, filename, description }) => {
      const cur = ui.getScript();
      const s = await library.save({ name, filename: filename || cur.filename, description, content: cur.content });
      ui.hideLibraryForm();
      refreshLibrary(s.id);
      say(`[Library] Saved "${s.name}" (${s.filename}).`);
    }),
    onLibraryDelete: guard("Library", async (id) => {
      const s = library.get(id);
      if (!s) return say("[Library] Pick a saved script first.");
      if (!window.confirm(`Delete "${s.name}" from the library?`)) return;
      await library.remove(id);
      refreshLibrary();
      say(`[Library] Deleted "${s.name}".`);
    }),
    onAssistGenerate: async (instruction) => { // one request; only fills the scratchpad: never saves, never runs
      if (assistBusy) return;
      if (!state.secrets.geminiKey) {
        return ui.setAssistMessage(vault.status().unlocked ? "No Gemini API key saved. Add it in Config → Gemini API key, then Save Secrets."
          : "The vault is locked, so your Gemini key is not available. Unlock it in Config first.", "error");
      }
      assistBusy = true;
      ui.setAssistBusy(true);
      ui.setAssistMessage("Asking Gemini… (nothing is saved or run)", "info");
      try {
        const script = await generateScript({ apiKey: state.secrets.geminiKey, model: state.secrets.geminiModel || DEFAULT_MODEL, instruction, current: ui.getScript().content });
        ui.setScript({ content: script });
        ui.setAssistMessage(`Done: ${script.split("\n").length - 1} lines are in the scratchpad. Review them, then Save File or Run Script yourself. Nothing was saved or run.`, "ok");
        say("[Assist] Script placed in the scratchpad (not saved, not run).");
      } catch (e) {
        ui.setAssistMessage(e.message, "error");
      } finally {
        assistBusy = false;
        ui.setAssistBusy(false);
      }
    },
    onSkillChange: (idx) => { void savePrefs({ skillName: state.skills[Number(idx)]?.name || "" }); },
    onMaxStepsChange: (n) => { void savePrefs({ maxSteps: Math.min(12, Math.max(1, Math.floor(n) || 4)) }); },
    onPurgeCache: guard("Cache", purgeCache),
    onRequestPersistence: guard("Storage", async () => {
      say((await requestPersistence()) ? "[Storage] Persistent storage granted: the browser will not evict your data." : "[Storage] The browser declined. Installing the app to the home screen usually helps.");
      await refreshAppInfo();
    }),
    onExportBackup: guard("Backup", async () => {
      const { text, encrypted } = vault.exportBackup();
      if (!encrypted && !window.confirm("This page stores secrets unencrypted, so the backup file will contain your keys in clear text. Export anyway?")) return;
      ui.downloadText(`remote-deck-backup-${new Date().toISOString().slice(0, 10)}.json`, text);
      say(encrypted ? "[Backup] Exported. It is encrypted: you need your passphrase to restore it." : "[Backup] Exported UNENCRYPTED. Keep the file private.");
    }),
    onImportBackup: guard("Backup", importBackup),
    onSaveProfile: guard("Target", saveProfile),
    onEditProfile: () => {
      const p = activeProfile();
      if (!p) return say("[Target] Select a target to edit first.");
      state.editingProfileId = p.id;
      ui.fillProfileForm(p);
      ui.setProfileEditing(true);
      ui.setHostHint(checkHost(p.host));
    },
    onDeleteProfile: guard("Target", deleteProfile),
    onHostInput: (v) => ui.setHostHint(checkHost(v)),
    onSelectProfile: (id) => selectProfile(id),
    onPairAccept: guard("Pair", acceptPairing),
    onPairDismiss: () => { state.pendingPair = null; state.pairAccepted = false; ui.hidePairing(); },
    onTestHealth: guard("Health Error", async () => {
      if (!activeProfile()) return say("[Health] Save or select a target first.");
      say(`[Daemon] ${(await runTest("daemon")).summary}`);
    }),
    onStartAgent: async (prompt, maxSteps) => {
      if (!prompt) return;
      if (agentRunner.running) return say("[Agent] Already running — press Stop first.");
      if (!state.secrets.geminiKey) return say("[Agent] Add your Gemini API key in Config first.");
      if (!activeProfile()) return say("[Agent] Select a target first.");
      try {
        await agentRunner.run({
          apiKey: state.secrets.geminiKey,
          model: state.secrets.geminiModel || DEFAULT_MODEL,
          prompt,
          skill: state.skills[Number(ui.el.skillSelect.value) || 0] || null,
          targetInfo: state.targetInfo,
          mode: state.mode,
          maxSteps,
          defaultCwd: profileCwd(),
        });
      } catch (e) {
        say(`[Agent Error] ${e.message}`);
      }
    },
    onStopAgent: () => { agentRunner.abort(); say("[Agent] Stop requested."); },
  });

  daemon = new DaemonClient({
    onOutput: (m) => ui.appendLog(m.data || ""),
    onExit: (m) => say(`\n[Exit code=${m.code} status=${m.status} in ${m.duration_ms}ms]`),
    onError: (m) => say(`\n[Error] ${m.message}`),
    onNotice: (t) => say(`[Net] ${t}`),
    onStatus: (st, detail) => {
      const prof = activeProfile();
      const base = prof ? `${prof.host}:${prof.port}` : "No target";
      const meta = st === "connected" && state.targetInfo ? `${state.targetInfo.hostname} (${base})` : detail ? `${base} — ${detail}` : base;
      ui.setStatus(st, meta);
      refreshDaemonChip(detail);
    },
  });

  agentRunner = new GeminiAgentRunner({
    daemonClient: daemon,
    onLog: (t) => ui.appendLog(t),
    onApprovalNeeded: (call, signal) => ui.promptApproval(call, signal),
  });

  ui.el.versionBadge.textContent = APP_VERSION;
  const link = takePairingFromUrl(); // strips #pair=... from the address bar before anything else
  if (link?.error) ui.showPairing(link.error, { canAccept: false }); // own box: the environment banner below must not overwrite it
  else if (link?.pair) { state.pendingPair = link.pair; showPendingPair(); }
  ui.setMode(state.mode);
  ui.renderSkills(state.skills);
  ui.renderProfiles([], null);
  CONN.forEach((n) => setConn(n, { state: "unset", summary: "Not tested" }));
  refreshLibrary();
  void refreshAppInfo();

  if (!window.isSecureContext) ui.showBanner("Plain-http page: secrets are stored UNENCRYPTED and offline/install features are unavailable. Use the HTTPS-hosted copy for encryption.", "warn");
  else if (location.protocol === "https:") ui.showBanner("HTTPS page: add targets by IP or .local name. The browser may ask for Local Network permission on first connect — allow it.", "info");

  ["pointerdown", "keydown"].forEach((ev) => addEventListener(ev, armAutoLock, { passive: true }));

  const st = vault.status();
  refreshVaultUi();
  if (st.mode === "plain" && !st.blocked) { // no passphrase in plain mode: load straight away
    (async () => {
      try { await applyLoaded(st.stored ? await vault.unlock() : defaultPayload()); } catch (e) { ui.setVaultMessage(e.message); }
    })();
  } else if (st.mode === "aes-gcm" && st.stored && !st.blocked) { // "remember this device": open without the passphrase
    (async () => {
      try {
        const remembered = await vault.autoUnlock();
        if (remembered) { await applyLoaded(remembered); await syncRemember(); armAutoLock(); }
      } catch (_) { /* the passphrase prompt stays */ }
    })();
  }

  if ("serviceWorker" in navigator && window.isSecureContext) {
    navigator.serviceWorker.addEventListener("message", (ev) => {
      if (ev.data?.type === "sw-activated" && `v${ev.data.version}` !== APP_VERSION) ui.showBanner(`Updated to v${ev.data.version} — reload the app to apply.`, "warn");
    });
    window.addEventListener("load", () => navigator.serviceWorker.register("./sw.js").catch(() => {}));
  }
}

init();
