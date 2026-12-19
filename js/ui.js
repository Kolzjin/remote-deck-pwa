// UI v0.2: DOM built with textContent (no innerHTML with host-controlled strings), bounded+batched log.
const MAX_LOG_CHARS = 200000;
const CONN_NAMES = ["daemon", "gemini", "github"];
const DOT = { ok: "dot-on", warn: "dot-warn", fail: "dot-error", testing: "dot-connecting", unset: "dot-off" };

export function createUI(handlers) {
  const $ = (id) => document.getElementById(id);
  const el = {
    statusDot: $("status-dot"), targetSelect: $("target-select"), targetMeta: $("target-meta"), versionBadge: $("version-badge"),
    envBanner: $("env-banner"), pairBox: $("pair-box"), pairText: $("pair-text"), pairAccept: $("pair-accept-btn"),
    skillSelect: $("skill-select"), modeLooseBtn: $("mode-loose-btn"), modeStepBtn: $("mode-step-btn"),
    maxStepsInput: $("max-steps-input"), agentPrompt: $("agent-prompt"),
    approvalBox: $("approval-box"), approvalPreview: $("approval-preview"),
    scriptFilename: $("script-filename"), scriptEditor: $("script-editor"),
    breadcrumbs: $("breadcrumbs"), fileList: $("file-list"), openFileLabel: $("open-file-label"), fileEditor: $("file-editor"),
    quickCmdInput: $("quick-cmd-input"), consoleOutput: $("console-output"), autoscrollBtn: $("autoscroll-btn"),
    vaultRow: $("vault-row"), vaultPassphrase: $("vault-passphrase"), vaultConfirm: $("vault-passphrase-confirm"),
    unlockBtn: $("unlock-vault-btn"), lockBtn: $("lock-btn"), vaultStatus: $("vault-status"),
    geminiKeyInput: $("gemini-key-input"), geminiModelInput: $("gemini-model-input"),
    githubRepoInput: $("github-repo-input"), githubPathInput: $("github-path-input"), githubTokenInput: $("github-token-input"),
    profileName: $("profile-name"), profileHost: $("profile-host"), profilePort: $("profile-port"),
    profileToken: $("profile-token"), profileCwd: $("profile-cwd"), hostHint: $("host-hint"),
    rememberRow: $("remember-row"), rememberChk: $("remember-device-chk"), rememberHint: $("remember-hint"),
    appInfo: $("app-info"), storageInfo: $("storage-info"), persistBtn: $("persist-btn"), backupFile: $("backup-file-input"),
    libSelect: $("script-library-select"), libLoad: $("script-load-btn"), libSave: $("script-save-btn"), libDelete: $("script-delete-btn"),
    libHint: $("lib-hint"), libForm: $("lib-form"), libName: $("lib-name"), libFilename: $("lib-filename"), libDesc: $("lib-desc"),
    assistInput: $("assist-input"), assistBtn: $("assist-btn"), assistMsg: $("assist-msg"),
    saveProfileBtn: $("add-profile-btn"), editProfileBtn: $("edit-profile-btn"), deleteProfileBtn: $("delete-profile-btn"),
  };

  let autoScroll = true;

  // ----- log: one text node, appended in batches, capped -----
  const logNode = document.createTextNode("");
  el.consoleOutput.replaceChildren(logNode);
  let pending = "";
  let flushTimer = null;
  function flushLog() {
    flushTimer = null;
    if (!pending) return;
    logNode.appendData(pending);
    pending = "";
    if (logNode.length > MAX_LOG_CHARS) logNode.deleteData(0, logNode.length - Math.floor(MAX_LOG_CHARS * 0.8));
    if (autoScroll) el.consoleOutput.scrollTop = el.consoleOutput.scrollHeight;
  }

  const activateTab = (id) => {
    document.querySelectorAll(".nav-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === id));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
    $(id).classList.add("active");
  };
  document.querySelectorAll(".nav-btn").forEach((btn) => btn.addEventListener("click", () => activateTab(btn.dataset.tab)));

  $("indent-btn").addEventListener("click", () => {
    const { selectionStart: s, selectionEnd: e, value: v } = el.scriptEditor;
    el.scriptEditor.value = v.slice(0, s) + "  " + v.slice(e);
    el.scriptEditor.selectionStart = el.scriptEditor.selectionEnd = s + 2;
    el.scriptEditor.focus();
  });

  const setMode = (m) => {
    el.modeLooseBtn.classList.toggle("active", m === "loose");
    el.modeStepBtn.classList.toggle("active", m === "step");
  };
  el.modeLooseBtn.addEventListener("click", () => { setMode("loose"); handlers.onModeChange("loose"); });
  el.modeStepBtn.addEventListener("click", () => { setMode("step"); handlers.onModeChange("step"); });

  el.autoscrollBtn.addEventListener("click", () => {
    autoScroll = !autoScroll;
    el.autoscrollBtn.classList.toggle("active", autoScroll);
  });
  $("pair-accept-btn").addEventListener("click", () => handlers.onPairAccept());
  $("pair-dismiss-btn").addEventListener("click", () => handlers.onPairDismiss());
  $("clear-logs-btn").addEventListener("click", () => { pending = ""; logNode.data = ""; });

  const scriptName = () => el.scriptFilename.value.trim() || "scratchpad.sh";
  $("run-script-btn").addEventListener("click", () => handlers.onRunScript(scriptName(), el.scriptEditor.value));
  $("save-script-btn").addEventListener("click", () => handlers.onSaveScript(scriptName(), el.scriptEditor.value));
  $("abort-job-btn").addEventListener("click", () => handlers.onAbort());
  $("agent-start-btn").addEventListener("click", () => handlers.onStartAgent(el.agentPrompt.value.trim(), Number(el.maxStepsInput.value) || 4));
  $("agent-stop-btn").addEventListener("click", () => handlers.onStopAgent());

  // Script Library + one-shot AI assist (above the scratchpad)
  const assistLabel = () => (el.scriptEditor.value.trim() ? "Refine" : "Generate");
  const syncAssistLabel = () => { if (!el.assistBtn.disabled) el.assistBtn.textContent = assistLabel(); };
  el.scriptEditor.addEventListener("input", syncAssistLabel);
  el.libLoad.addEventListener("click", () => handlers.onLibraryLoad(el.libSelect.value));
  el.libSave.addEventListener("click", () => handlers.onLibrarySave(el.libSelect.value));
  el.libDelete.addEventListener("click", () => handlers.onLibraryDelete(el.libSelect.value));
  $("lib-form-save-btn").addEventListener("click", () => handlers.onLibraryCreate({ name: el.libName.value, filename: el.libFilename.value, description: el.libDesc.value }));
  $("lib-form-cancel-btn").addEventListener("click", () => el.libForm.classList.add("hidden"));
  el.assistBtn.addEventListener("click", () => handlers.onAssistGenerate(el.assistInput.value));
  el.assistInput.addEventListener("keydown", (e) => { if (e.key === "Enter") handlers.onAssistGenerate(el.assistInput.value); });
  $("quick-cmd-btn").addEventListener("click", () => { if (el.quickCmdInput.value.trim()) handlers.onExec(el.quickCmdInput.value.trim()); });
  el.quickCmdInput.addEventListener("keydown", (e) => { if (e.key === "Enter" && el.quickCmdInput.value.trim()) handlers.onExec(el.quickCmdInput.value.trim()); });
  $("git-status-btn").addEventListener("click", () => handlers.onGitStatus());
  $("git-pull-btn").addEventListener("click", () => handlers.onGitPull());
  $("save-opened-file-btn").addEventListener("click", () => handlers.onSaveOpenedFile(el.fileEditor.value));
  $("sync-skills-btn").addEventListener("click", () => handlers.onSyncGithubSkills());
  $("load-repo-skills-btn").addEventListener("click", () => handlers.onLoadRepoSkills());

  el.unlockBtn.addEventListener("click", () => handlers.onUnlockVault(el.vaultPassphrase.value, el.vaultConfirm.value, el.rememberChk.checked));
  el.lockBtn.addEventListener("click", () => handlers.onLockVault());
  $("save-secrets-btn").addEventListener("click", () => handlers.onSaveSecrets({
    geminiKey: el.geminiKeyInput.value.trim(),
    geminiModel: el.geminiModelInput.value.trim(),
    githubRepo: el.githubRepoInput.value.trim(),
    githubPath: el.githubPathInput.value.trim() || "skills",
    githubToken: el.githubTokenInput.value.trim(),
  }));

  const getProfileForm = () => ({
    name: el.profileName.value.trim() || el.profileHost.value.trim(),
    host: el.profileHost.value.trim(),
    port: Number(el.profilePort.value) || 8765,
    token: el.profileToken.value.trim(),
    cwd: el.profileCwd.value.trim(),
  });
  el.saveProfileBtn.addEventListener("click", () => handlers.onSaveProfile(getProfileForm()));
  el.editProfileBtn.addEventListener("click", () => handlers.onEditProfile());
  el.deleteProfileBtn.addEventListener("click", () => handlers.onDeleteProfile());
  el.profileHost.addEventListener("input", () => handlers.onHostInput(el.profileHost.value));
  $("test-conn-btn").addEventListener("click", () => handlers.onTestHealth());
  el.targetSelect.addEventListener("change", () => handlers.onSelectProfile(el.targetSelect.value));
  el.skillSelect.addEventListener("change", () => handlers.onSkillChange(el.skillSelect.value));
  el.maxStepsInput.addEventListener("change", () => handlers.onMaxStepsChange(Number(el.maxStepsInput.value)));

  // connection indicators: header chips + rows in Config
  const conns = Object.fromEntries(CONN_NAMES.map((n) => [n, { chip: $(`chip-${n}`), chipDot: $(`chip-dot-${n}`), rowDot: $(`row-dot-${n}`), rowMsg: $(`row-msg-${n}`), btn: $(`test-${n}-btn`) }]));
  for (const n of CONN_NAMES) {
    conns[n].chip.addEventListener("click", () => { activateTab("tab-settings"); handlers.onTestConnection(n); });
    conns[n].btn.addEventListener("click", () => handlers.onTestConnection(n));
  }
  $("test-all-btn").addEventListener("click", () => handlers.onTestAll());

  // device: cache, storage, backup, remember
  el.rememberChk.addEventListener("change", () => handlers.onRememberChange(el.rememberChk.checked));
  el.persistBtn.addEventListener("click", () => handlers.onRequestPersistence());
  $("purge-cache-btn").addEventListener("click", () => handlers.onPurgeCache());
  $("export-backup-btn").addEventListener("click", () => handlers.onExportBackup());
  $("import-backup-btn").addEventListener("click", () => el.backupFile.click());
  el.backupFile.addEventListener("change", async () => {
    const f = el.backupFile.files?.[0];
    if (!f) return;
    const text = await f.text();
    el.backupFile.value = ""; // allow picking the same file again
    await handlers.onImportBackup(text, f.name);
  });

  const mkSpan = (cls, text) => { const s = document.createElement("span"); if (cls) s.className = cls; s.textContent = text; return s; };

  return {
    el,
    setMode,
    appendLog(text) {
      pending += text;
      if (pending.length > MAX_LOG_CHARS) pending = pending.slice(-MAX_LOG_CHARS);
      if (!flushTimer) flushTimer = setTimeout(flushLog, 50);
    },
    setStatus(state, metaText) {
      el.statusDot.className = "dot " + (state === "connected" ? "dot-on" : state === "connecting" ? "dot-connecting" : state === "auth_failed" ? "dot-error" : "dot-off");
      if (metaText !== undefined) el.targetMeta.textContent = metaText;
    },
    openTab: activateTab,
    showPairing(text, { canAccept = true } = {}) {
      el.pairText.textContent = text;
      el.pairAccept.classList.toggle("hidden", !canAccept);
      el.pairBox.classList.remove("hidden");
    },
    hidePairing() { el.pairBox.classList.add("hidden"); },
    showBanner(text, level = "info") {
      el.envBanner.textContent = text;
      el.envBanner.className = `banner ${level}`;
    },
    renderProfiles(profiles, activeId) {
      el.targetSelect.replaceChildren();
      if (!profiles.length) {
        const o = document.createElement("option");
        o.value = ""; o.textContent = "No targets yet (Config tab)";
        el.targetSelect.appendChild(o);
        return;
      }
      profiles.forEach((p) => {
        const opt = document.createElement("option");
        opt.value = p.id;
        opt.textContent = `${p.name} (${p.host}:${p.port})`;
        opt.selected = p.id === activeId;
        el.targetSelect.appendChild(opt);
      });
    },
    renderSkills(skills) {
      el.skillSelect.replaceChildren();
      skills.forEach((s, idx) => {
        const opt = document.createElement("option");
        opt.value = String(idx);
        opt.textContent = `[${s.source}] ${s.name}`;
        el.skillSelect.appendChild(opt);
      });
    },
    /** res: { path, entries, total, offset, truncated }. Breadcrumbs are relative to the daemon's root. */
    renderFiles(res, root, { onNavigate, onOpenFile, onMore }, append = false) {
      const path = res.path;
      const base = root && (path === root || path.startsWith(root.replace(/\/+$/, "") + "/")) ? root.replace(/\/+$/, "") : "";
      const crumb = (label, target) => {
        const b = mkSpan("crumb", label);
        b.addEventListener("click", () => onNavigate(target));
        el.breadcrumbs.appendChild(b);
      };
      el.breadcrumbs.replaceChildren();
      crumb(base ? `⌂ ${base.split("/").pop() || "root"}` : "/", base || "/");
      let acc = base;
      for (const part of path.slice(base.length).split("/").filter(Boolean)) { acc += "/" + part; crumb(part, acc); }

      if (!append) el.fileList.replaceChildren();
      el.fileList.querySelector(".file-more")?.remove();
      for (const entry of res.entries || []) {
        const li = document.createElement("li");
        li.className = "file-item";
        const full = `${path.replace(/\/+$/, "")}/${entry.name}`;
        li.append(mkSpan("", `${entry.type === "dir" ? "📁" : "📄"} ${entry.name}`), mkSpan("meta", entry.type === "dir" ? "dir" : `${entry.size}B`));
        li.addEventListener("click", () => (entry.type === "dir" ? onNavigate(full) : onOpenFile(full)));
        el.fileList.appendChild(li);
      }
      if (res.truncated) {
        const more = document.createElement("li");
        more.className = "file-item file-more";
        const shown = (res.offset || 0) + (res.entries || []).length;
        more.textContent = `Load more… (${shown}/${res.total})`;
        more.addEventListener("click", () => onMore(shown));
        el.fileList.appendChild(more);
      }
    },
    showFileEditor(filePath, content) {
      el.openFileLabel.textContent = filePath;
      el.fileEditor.value = content;
    },
    /** Resolves with the call (approve) or null (reject, or Stop pressed via `signal`). */
    promptApproval(call, signal) {
      return new Promise((resolve) => {
        const approve = $("approve-step-btn");
        const reject = $("reject-step-btn");
        const done = (v) => {
          el.approvalBox.classList.add("hidden");
          approve.onclick = reject.onclick = null;
          signal?.removeEventListener("abort", onAbort);
          resolve(v);
        };
        const onAbort = () => done(null);
        const args = call.args || {};
        el.approvalPreview.textContent = args.script_content
          ? `${call.name} ${JSON.stringify({ ...args, script_content: undefined }, null, 2)}\n--- script ---\n${args.script_content}`
          : JSON.stringify(call, null, 2);
        el.approvalBox.classList.remove("hidden");
        approve.onclick = () => done(call);
        reject.onclick = () => done(null);
        if (signal?.aborted) return onAbort();
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    populateSecretsForm(secrets) {
      el.geminiKeyInput.value = secrets.geminiKey || "";
      el.geminiModelInput.value = secrets.geminiModel || "";
      el.githubRepoInput.value = secrets.githubRepo || "";
      el.githubPathInput.value = secrets.githubPath || "skills";
      el.githubTokenInput.value = secrets.githubToken || "";
    },
    fillProfileForm(p) {
      el.profileName.value = p.name || ""; el.profileHost.value = p.host || ""; el.profilePort.value = p.port || 8765;
      el.profileToken.value = p.token || ""; el.profileCwd.value = p.cwd || "";
    },
    clearProfileForm() {
      el.profileName.value = ""; el.profileHost.value = ""; el.profilePort.value = 8765; el.profileToken.value = ""; el.profileCwd.value = "";
      el.hostHint.classList.add("hidden");
    },
    setProfileEditing(editing) { el.saveProfileBtn.textContent = editing ? "Update Target" : "Save Target"; },
    setHostHint(check) {
      el.hostHint.textContent = check.message;
      el.hostHint.classList.toggle("hidden", !check.message);
    },
    setVaultMessage(msg) { el.vaultStatus.textContent = msg; },
    setVaultState(st) {
      const needsPass = st.mode === "aes-gcm" && !st.unlocked && !st.blocked;
      el.vaultRow.classList.toggle("hidden", !needsPass);
      el.vaultConfirm.classList.toggle("hidden", !(needsPass && !st.stored));
      el.unlockBtn.textContent = st.stored ? "Unlock" : "Create vault";
      el.lockBtn.classList.toggle("hidden", !(st.mode === "aes-gcm" && st.unlocked));
    },
    clearPassphrase() { el.vaultPassphrase.value = ""; el.vaultConfirm.value = ""; },
    setConnection(name, state, text) {
      const c = conns[name];
      const cls = `dot ${DOT[state] || "dot-off"}`;
      c.chipDot.className = cls;
      c.rowDot.className = cls;
      c.rowMsg.textContent = text;
      c.chip.setAttribute("title", `${name}: ${text}`);
    },
    setRemember({ visible, checked }) {
      el.rememberRow.classList.toggle("hidden", !visible);
      el.rememberHint.classList.toggle("hidden", !visible);
      if (checked !== undefined) el.rememberChk.checked = Boolean(checked);
    },
    setAppInfo(text) { el.appInfo.textContent = text; },
    setStorageInfo(text, { canRequest = false } = {}) {
      el.storageInfo.textContent = text;
      el.persistBtn.classList.toggle("hidden", !canRequest);
    },
    setMaxSteps(n) { el.maxStepsInput.value = String(n); },
    renderLibrary(list, selectedId = "") {
      el.libSelect.replaceChildren();
      const none = document.createElement("option");
      none.value = ""; none.textContent = "— Saved scripts —";
      el.libSelect.appendChild(none);
      for (const s of list) {
        const o = document.createElement("option");
        o.value = s.id; o.textContent = `${s.name} (${s.filename})`;
        el.libSelect.appendChild(o);
      }
      el.libSelect.value = list.some((s) => s.id === selectedId) ? selectedId : "";
    },
    setLibraryEnabled(enabled) { // locked vault: no library, politely
      for (const c of [el.libSelect, el.libLoad, el.libSave, el.libDelete]) c.disabled = !enabled;
      el.libHint.classList.toggle("hidden", enabled);
      if (!enabled) el.libForm.classList.add("hidden");
    },
    getScript() { return { filename: el.scriptFilename.value.trim() || "scratchpad.sh", content: el.scriptEditor.value }; },
    setScript({ filename, content }) {
      if (filename !== undefined) el.scriptFilename.value = filename;
      if (content !== undefined) el.scriptEditor.value = content;
      syncAssistLabel();
    },
    showLibraryForm({ name = "", filename = "", description = "" } = {}) {
      el.libName.value = name; el.libFilename.value = filename; el.libDesc.value = description;
      el.libForm.classList.remove("hidden");
      el.libName.focus?.();
    },
    hideLibraryForm() { el.libForm.classList.add("hidden"); },
    setAssistBusy(busy) {
      el.assistBtn.disabled = busy;
      el.assistInput.disabled = busy;
      el.assistBtn.textContent = busy ? "Working…" : assistLabel();
    },
    setAssistMessage(text, kind = "info") {
      el.assistMsg.textContent = text;
      el.assistMsg.className = `conn-msg ${kind === "error" ? "error" : kind === "ok" ? "ok" : ""}`.trim();
      el.assistMsg.classList.toggle("hidden", !text);
    },
    setSkillIndex(i) { el.skillSelect.value = String(i); },
    downloadText(filename, text, type = "application/json") {
      const url = URL.createObjectURL(new Blob([text], { type }));
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body?.appendChild(a);
      a.click();
      a.remove?.();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    },
  };
}
