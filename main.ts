import { Notice, Plugin, Platform, requestUrl } from "obsidian";
import { ObsidianVaultAdapter } from "./src/obsidian-adapter";
import { Store } from "./src/core/store";
import { SyncEngine } from "./src/core/engine";
import { SyncServer, runClientSession } from "./src/core/session";
import { PairingClient, PairingServer } from "./src/core/pairing";
import type { PairAckPayload } from "./src/core/protocol";
import { newMessage } from "./src/core/protocol";
import {
  RequestUrlTransport,
  startRawRpcServer,
  HttpServerHandle,
  RPC_PATH,
  normalizeServerUrl,
  localLanUrls,
} from "./src/core/transport";
import { SecureGate } from "./src/core/secure";
import { discoverServer, obsidianProbe, subnetOfUrl, type ServerProbe } from "./src/core/discovery";
import { ObsyncOnboardingModal } from "./src/ui/onboarding";
import { DeviceIdentity, type StoredDeviceIdentity } from "./src/core/identity";
import { ObsyncSettingsTab } from "./src/ui/settings-tab";
import { VaultAdapter } from "./src/core/vault";
import type { Scope, ScopeEntry, ScopeMode } from "./src/core/scope";
import {
  allows,
  effectiveLocalScope,
  hasFolderEntry,
  parseScope,
} from "./src/core/scope";

const DEFAULT_PORT = 42042;

export type DeviceRole = "server" | "client";

/** Vault-relative "/"-separated path (Obsidian paths already use "/", but
 *  normalize defensively so a stray backslash can't bypass an exclusion). */
function normalizePath(p: string): string {
  return p.replace(/\\/g, "/");
}

export default class ObsyncPlugin extends Plugin {
  identity: DeviceIdentity | null = null;
  private engine: SyncEngine | null = null;
  private server: HttpServerHandle | null = null;
  private adapter: ObsidianVaultAdapter | null = null;
  private syncServer: SyncServer | null = null;
  private pairing: PairingServer | null = null;
  private statusBarEl: HTMLElement | null = null;
  private serverError = "";

  /** Server URL configured in settings (client mode: mobile or desktop client). */
  serverUrl = "";
  /** Role for this device: desktop defaults to "server" and can switch to "client"; mobile is always "client". */
  deviceRole: DeviceRole = "server";
  /** Auto-sync on vault changes + periodic polling. */
  autoSyncEnabled = true;
  autoSyncIntervalMs = 250;
  private syncInProgress = false;
  private syncDebounce: number | null = null;
  private pollTimer: number | null = null;

  /** Connection state surfaced in the status bar + settings. */
  connectionStatus: "unknown" | "connecting" | "connected" | "not_found" = "unknown";
  private probeFn: ServerProbe | null = null;
  private onboardingOpen = false;

  /** Per-file exclusions ("don't sync this file"). Pure filter: excluded
   *  files stay on disk and re-including resumes the last agreement. */
  private syncExcludes = new Set<string>();
  /** "everything" (default) = whole vault minus exclusions; "selected" =
   *  only picked files/folders, minus exclusions. */
  private scopeMode: ScopeMode = "everything";
  /** Picked files/folders for "selected" mode. */
  private scopeEntries: ScopeEntry[] = [];
  /** Pairing verification code shown on this device (SAS from the ECDH
   *  secret). Equal to the desktop's code iff the pairing is uncompromised. */
  private verifyCode = "";

  async onload() {
    this.addRibbonIcon("refresh-ccw", "Obsync", () => this.syncNow());

    this.addCommand({
      id: "sync-now",
      name: "Sync now",
      callback: () => this.syncNow(),
    });

    this.addCommand({
      id: "open-onboarding",
      name: "Set up connection",
      callback: () => this.openOnboarding(),
    });

    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass("mod-clickable");
    this.statusBarEl.addEventListener("click", () => this.onStatusBarClick());
    this.updateStatusBar();

    this.adapter = new ObsidianVaultAdapter(this.app.vault);

    // Load or generate device identity (persisted via loadData/saveData).
    const saved = (await this.loadData()) as {
      identity?: StoredDeviceIdentity;
      deviceRole?: string;
      serverUrl?: string;
      autoSyncEnabled?: boolean;
      autoSyncIntervalMs?: number;
      scopeExcludes?: string[];
      scopeMode?: string;
      scopeEntries?: ScopeEntry[];
      verifyCode?: string;
    } | null;
    if (saved?.identity) {
      this.identity = DeviceIdentity.fromStored(saved.identity);
    } else {
      this.identity = DeviceIdentity.generate(
        Platform.isMobile ? "Mobile" : "Desktop"
      );
      await this.saveData({ identity: this.identity.toStored() });
    }
    this.deviceRole = Platform.isMobile
      ? "client"
      : saved?.deviceRole === "client"
        ? "client"
        : "server";
    if (saved?.serverUrl) this.serverUrl = saved.serverUrl;
    if (typeof saved?.autoSyncEnabled === "boolean") this.autoSyncEnabled = saved.autoSyncEnabled;
    if (typeof saved?.autoSyncIntervalMs === "number") this.autoSyncIntervalMs = saved.autoSyncIntervalMs;
    if (Array.isArray(saved?.scopeExcludes)) {
      this.syncExcludes = new Set(saved.scopeExcludes.map(normalizePath));
    }
    if (saved?.scopeMode === "selected") this.scopeMode = "selected";
    this.scopeEntries = parseScope({ entries: saved?.scopeEntries }).entries;
    if (typeof saved?.verifyCode === "string") this.verifyCode = saved.verifyCode;

    // Probe client for zero-config discovery (used in client mode on desktop or mobile).
    this.probeFn = obsidianProbe((param) => requestUrl(param));

    // Engine over the vault adapter + JSON store.
    const store = new Store(this.adapter);
    this.engine = new SyncEngine(this.adapter, store, this.identity.device_id);
    await this.engine.init();

    if (this.isServerMode()) {
      await this.startServerMode(true);
    } else {
      // Client mode (mobile, or a second desktop connecting over LAN).
      // With a saved URL, probe it first; otherwise open onboarding.
      if (this.serverUrl) {
        void this.checkSavedServer(this.serverUrl);
      } else {
        this.openOnboarding();
      }
    }

    // Auto-sync: vault edits trigger an immediate (debounced) session, and in
    // client mode a periodic poll fetches remote changes (HTTP is
    // request/response — there is no push channel, so clients poll instead).
    this.registerEvent(this.app.vault.on("create", () => this.scheduleAutoSync()));
    this.registerEvent(this.app.vault.on("modify", () => this.scheduleAutoSync()));
    this.registerEvent(this.app.vault.on("delete", () => this.scheduleAutoSync()));

    // Per-file/per-folder sync selection in the menus. Exclusion is a pure
    // filter (the file stays on disk); inclusion only bites in "selected"
    // mode, where a folder entry also covers future files under it.
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        const path = normalizePath(file.path);
        if ("extension" in file) {
          this.addFileSyncMenuItem(menu, path);
        } else if (this.scopeMode === "selected") {
          this.addFolderSyncMenuItem(menu, path);
        }
      })
    );

    this.reschedulePoll();

    this.addSettingTab(new ObsyncSettingsTab(this.app, this, this.serviceState()));

    if (this.isServerMode()) {
      new Notice(`Obsync ready (${this.identity.fingerprint()})`);
    }
  }

  onunload() {
    const srv = this.server;
    this.server = null;
    void srv?.close();
    if (this.syncDebounce !== null) window.clearTimeout(this.syncDebounce);
    if (this.pollTimer !== null) window.clearInterval(this.pollTimer);
  }

  /** Re-arm the client poll timer after settings change / toggle / role switch. */
  reschedulePoll(): void {
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (!this.autoSyncEnabled || !this.isClientMode() || !this.serverUrl) return;
    this.pollTimer = window.setInterval(
      () => void this.syncNow(true),
      Math.max(100, this.autoSyncIntervalMs)
    );
  }

  /** Status bar text for the current connection state. */
  private updateStatusBar(): void {
    if (!this.statusBarEl) return;
    if (this.isServerMode()) {
      this.statusBarEl.setText(
        this.server ? `Obsync: server on :${this.server.port}` : "Obsync: idle"
      );
      return;
    }
    switch (this.connectionStatus) {
      case "connecting":
        this.statusBarEl.setText("Obsync: connecting…");
        break;
      case "connected":
        this.statusBarEl.setText("Obsync: connected");
        break;
      case "not_found":
        this.statusBarEl.setText("Obsync: server not found");
        break;
      default:
        this.statusBarEl.setText("Obsync: not set up");
        break;
    }
  }

  private onStatusBarClick(): void {
    if (this.isClientMode()) this.openOnboarding();
    else new Notice(
      this.server
        ? `Obsync server is running on port ${this.server.port}.`
        : "Obsync server is not running. Check Settings → Obsync."
    );
  }

  /** Probe a specific base URL (no discovery). */
  private async probeServerUrl(url: string): Promise<boolean> {
    if (!this.probeFn) return false;
    return this.probeFn(normalizeServerUrl(url), 4000);
  }

  /** On launch, verify a persisted URL; fall back to onboarding if offline. */
  private async checkSavedServer(url: string): Promise<void> {
    this.connectionStatus = "connecting";
    this.updateStatusBar();
    const ok = await this.probeServerUrl(url);
    if (ok) {
      this.connectionStatus = "connected";
    } else {
      this.connectionStatus = "not_found";
      this.openOnboarding(url);
    }
    this.updateStatusBar();
  }

  /** Open the zero-config onboarding modal (client mode only). */
  private openOnboarding(prefillUrl?: string): void {
    if (this.isServerMode()) {
      new Notice("Obsync is in Server mode — switch to Client mode in Settings to connect to another desktop.");
      return;
    }
    if (this.onboardingOpen || !this.probeFn) return;
    this.onboardingOpen = true;
    this.connectionStatus = "connecting";
    this.updateStatusBar();
    const modal = new ObsyncOnboardingModal(this.app, {
      savedUrl: prefillUrl ?? this.serverUrl,
      discover: async () => {
        const hint = prefillUrl ?? this.serverUrl;
        const subnet = hint ? subnetOfUrl(hint) : null;
        const outcome = await discoverServer({
          probe: this.probeFn!,
          preferredUrls: hint ? [normalizeServerUrl(hint)] : undefined,
          preferredSubnets: subnet ? [subnet] : undefined,
          onProgress: (tried, total) => modal.setProgress(tried, total),
        });
        return outcome.found ? outcome.url! : null;
      },
      probe: (url) => this.probeServerUrl(url),
      onConnected: async (url) => {
        await this.saveServerUrl(url);
        this.connectionStatus = "connected";
        this.updateStatusBar();
        this.reschedulePoll();
        new Notice("Obsync connected.");
      },
    });
    modal.onClose = () => {
      this.onboardingOpen = false;
    };
    modal.open();
  }

  /** Clear the saved server and re-run discovery (from Settings). */
  async changeServer(): Promise<void> {
    if (this.isServerMode()) {
      new Notice("Obsync is in Server mode on this device.");
      return;
    }
    await this.saveServerUrl("");
    this.connectionStatus = "unknown";
    this.updateStatusBar();
    this.openOnboarding();
  }

  /** Verify the current server (or discover one) and report to the user. */
  async testConnection(): Promise<boolean> {
    if (this.isServerMode()) return true;
    if (!this.probeFn) return false;
    let url = this.serverUrl;
    if (!url) {
      const outcome = await discoverServer({ probe: this.probeFn });
      url = outcome.found ? outcome.url! : "";
    }
    if (!url) {
      this.connectionStatus = "not_found";
      this.updateStatusBar();
      return false;
    }
    const ok = await this.probeServerUrl(url);
    this.connectionStatus = ok ? "connected" : "not_found";
    this.updateStatusBar();
    return ok;
  }

  async setAutoSync(enabled: boolean): Promise<void> {
    this.autoSyncEnabled = enabled;
    await this.saveData({ ...(await this.loadData()), autoSyncEnabled: enabled });
    this.reschedulePoll();
  }

  async setAutoSyncInterval(ms: number): Promise<void> {
    this.autoSyncIntervalMs = ms;
    await this.saveData({ ...(await this.loadData()), autoSyncIntervalMs: ms });
    this.reschedulePoll();
  }

  /** Debounced auto-sync on vault file events. */
  private scheduleAutoSync(): void {
    if (!this.autoSyncEnabled || this.syncInProgress) return;
    if (this.syncDebounce !== null) window.clearTimeout(this.syncDebounce);
    this.syncDebounce = window.setTimeout(() => {
      this.syncDebounce = null;
      void this.syncNow(true);
    }, 150);
  }

  vaultAdapter(): VaultAdapter | null {
    return this.adapter;
  }

  isMobile(): boolean {
    return Platform.isMobile;
  }

  getDeviceRole(): DeviceRole {
    return Platform.isMobile ? "client" : this.deviceRole;
  }

  isServerMode(): boolean {
    return Platform.isDesktop && this.deviceRole === "server";
  }

  isClientMode(): boolean {
    return !this.isServerMode();
  }

  /** Switch desktop between Server and Client roles without restarting Obsidian. */
  async setDeviceRole(role: DeviceRole): Promise<void> {
    if (Platform.isMobile) return;
    if (role === this.deviceRole) return;
    this.deviceRole = role;
    await this.saveData({ ...(await this.loadData()), deviceRole: role });
    if (role === "client") {
      if (this.server) {
        const srv = this.server;
        this.server = null;
        await srv.close();
      }
      this.serverError = "";
      this.connectionStatus = this.serverUrl ? "connecting" : "unknown";
      this.updateStatusBar();
      this.reschedulePoll();
      if (this.serverUrl) {
        void this.checkSavedServer(this.serverUrl);
      } else {
        this.openOnboarding();
      }
    } else {
      this.reschedulePoll();
      await this.startServerMode(false);
    }
  }

  private async startServerMode(quietSuccess: boolean): Promise<void> {
    if (!this.engine || !this.adapter || !this.identity) return;
    // A failed initial scan must not kill startup: the index is reconciled
    // by refreshIndex(true) at the start of every session hello, so an empty
    // or partial index here is self-healing.
    try {
      await this.engine.initialIndex();
    } catch (e) {
      console.warn(
        `obsync: initial index scan failed (will reconcile on first session): ${
          e instanceof Error ? e.message : e
        }`
      );
    }
    if (!this.syncServer) {
      this.syncServer = new SyncServer(this.engine, this.adapter, () =>
        this.localScope()
      );
    }
    if (!this.pairing) {
      this.pairing = new PairingServer(
        this.adapter,
        this.identity,
        this.syncServer
      );
    }
    // Retry briefly if the bind races with a previous instance's socket.
    if (!this.server) {
      const gate = new SecureGate(this.pairing);
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < 5 && !this.server; attempt++) {
        try {
          this.server = await startRawRpcServer(
            (body) => gate.handleBody(body),
            DEFAULT_PORT
          );
          this.serverError = "";
        } catch (e) {
          lastErr = e;
          console.warn(`obsync: server auto-start attempt ${attempt + 1} failed:`, e);
          await new Promise((res) => globalThis.setTimeout(res, 1000));
        }
      }
      if (!this.server) {
        this.serverError = lastErr instanceof Error ? lastErr.message : String(lastErr ?? "unknown error");
        console.error("obsync: could not auto-start sync server:", lastErr);
        new Notice(`Obsync server failed to start on port ${DEFAULT_PORT}: ${this.serverError}`);
      } else if (!quietSuccess) {
        const urls = this.getServerUrls();
        new Notice(
          urls.length > 0
            ? `Obsync server listening on ${urls[0]}`
            : `Obsync server listening on :${this.server.port}`
        );
      }
    }
    this.connectionStatus = this.server ? "connected" : "not_found";
    this.updateStatusBar();
  }

  private serviceState() {
    const plugin = this;
    return {
      get engine() {
        return plugin.engine;
      },
      get server() {
        return plugin.server;
      },
      get serverUrl() {
        return plugin.serverUrl;
      },
      get pairing() {
        return plugin.pairing;
      },
    };
  }

  /** Reachable LAN URLs for the server (empty when stopped or in client mode). */
  getServerUrls(): string[] {
    if (!this.isServerMode() || !this.server) return [];
    return localLanUrls(this.server.port);
  }

  getServerError(): string {
    return this.serverError;
  }

  async saveServerUrl(url: string): Promise<void> {
    this.serverUrl = normalizeServerUrl(url);
    await this.saveData({ ...(await this.loadData()), serverUrl: this.serverUrl });
  }

  /** This side's sync scope: whole vault minus per-file exclusions. */
  localScope(): Scope {
    return effectiveLocalScope(
      this.scopeMode,
      this.scopeEntries,
      [...this.syncExcludes].sort()
    );
  }

  /** Persist mode, picked entries, and exclusions. */
  async saveScope(): Promise<void> {
    await this.saveData({
      ...(await this.loadData()),
      scopeExcludes: [...this.syncExcludes].sort(),
      scopeMode: this.scopeMode,
      scopeEntries: [...this.scopeEntries].sort((a, b) =>
        a.path < b.path ? -1 : a.path > b.path ? 1 : a.kind.localeCompare(b.kind)
      ),
    });
  }

  /** Sorted snapshot for the settings list. */
  excludedFiles(): string[] {
    return [...this.syncExcludes].sort();
  }

  async setFileExcluded(path: string, excluded: boolean): Promise<void> {
    const p = normalizePath(path);
    if (excluded) this.syncExcludes.add(p);
    else this.syncExcludes.delete(p);
    await this.saveScope();
  }

  getScopeMode(): ScopeMode {
    return this.scopeMode;
  }

  /** Derive + persist the pairing verification code for this server. */
  private async rememberVerifyCode(
    pair: PairingClient,
    serverPublicKeyHex: string
  ): Promise<void> {
    const code = pair.verifyCodeFor(serverPublicKeyHex);
    if (code === this.verifyCode) return;
    this.verifyCode = code;
    await this.saveData({
      ...(await this.loadData()),
      verifyCode: code,
    });
  }

  /** The pairing verification code to compare with the other device. */
  getVerifyCode(): string {
    return this.verifyCode;
  }

  async setScopeMode(mode: ScopeMode): Promise<void> {
    if (mode === this.scopeMode) return;
    this.scopeMode = mode;
    await this.saveScope();
    void this.syncNow(true);
  }

  /** Picked files/folders for "selected" mode, sorted for display. */
  includedPaths(): ScopeEntry[] {
    return [...this.scopeEntries].sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : a.kind.localeCompare(b.kind)
    );
  }

  async addInclude(path: string, kind: ScopeEntry["kind"]): Promise<void> {
    const p = normalizePath(path);
    if (!this.scopeEntries.some((e) => e.kind === kind && e.path === p)) {
      this.scopeEntries.push({ kind, path: p });
    }
    await this.saveScope();
  }

  async removeInclude(path: string): Promise<void> {
    const p = normalizePath(path);
    this.scopeEntries = this.scopeEntries.filter((e) => e.path !== p);
    await this.saveScope();
  }

  /** File-menu item: toggle the file between synced and device-only. */
  private addFileSyncMenuItem(menu: any, path: string): void {
    const scope = this.localScope();
    const allowed = allows(scope, path);
    menu.addItem((item: any) =>
      item
        .setTitle(allowed ? "Don't sync this file" : "Sync this file")
        .setIcon(allowed ? "eye-off" : "eye")
        .onClick(async () => {
          if (allowed) {
            // Exclusions win over folder entries, so this works in both modes.
            this.syncExcludes.add(path);
          } else {
            this.syncExcludes.delete(path);
            // In selected mode make it part of the pick unless a covering
            // entry already allows it.
            if (this.scopeMode === "selected") {
              const without = effectiveLocalScope(
                this.scopeMode,
                this.scopeEntries,
                [...this.syncExcludes].sort()
              );
              if (!allows(without, path)) await this.addInclude(path, "file");
            }
          }
          await this.saveScope();
          new Notice(
            allowed
              ? `Obsync: not syncing ${path} (it stays on this device)`
              : `Obsync: syncing ${path}`
          );
          void this.syncNow(true);
        })
    );
  }

  /** Folder-menu item ("selected" mode only): include or drop a whole
   *  folder. A folder entry also covers future files created under it. */
  private addFolderSyncMenuItem(menu: any, path: string): void {
    const included = hasFolderEntry(this.localScope(), path);
    menu.addItem((item: any) =>
      item
        .setTitle(included ? "Don't sync this folder" : "Sync this folder")
        .setIcon(included ? "eye-off" : "eye")
        .onClick(async () => {
          if (included) {
            await this.removeInclude(path);
          } else {
            await this.removeInclude(path); // clean up stray same-path file entry
            await this.addInclude(path, "folder");
          }
          new Notice(
            included
              ? `Obsync: not syncing ${path}/ anymore`
              : `Obsync: syncing ${path}/`
          );
          void this.syncNow(true);
        })
    );
  }

  async toggleServer(): Promise<void> {
    if (!this.isServerMode()) {
      new Notice("Switch to Server mode in Settings to run the sync server.");
      return;
    }
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await srv.close();
      this.serverError = "";
      this.connectionStatus = "not_found";
      this.updateStatusBar();
      return;
    }
    if (!this.pairing) return;
    try {
      const gate = new SecureGate(this.pairing);
      this.server = await startRawRpcServer((body) => gate.handleBody(body), DEFAULT_PORT);
      this.serverError = "";
      this.connectionStatus = "connected";
      this.updateStatusBar();
      const urls = this.getServerUrls();
      new Notice(
        urls.length > 0
          ? `Obsync server listening on ${urls[0]}`
          : `Obsync server listening on :${this.server.port}`
      );
    } catch (e) {
      this.serverError = e instanceof Error ? e.message : String(e);
      this.connectionStatus = "not_found";
      this.updateStatusBar();
      new Notice(`Could not start server: ${this.serverError}`);
    }
  }

  async syncNow(quiet = false): Promise<void> {
    if (!this.engine || !this.adapter || !this.identity) return;
    if (this.syncInProgress) return;
    this.syncInProgress = true;
    try {
      if (this.isClientMode()) {
        await this.clientSync(quiet);
      } else {
        await this.serverSync(quiet);
      }
    } finally {
      this.syncInProgress = false;
    }
  }

  private async serverSync(quiet: boolean): Promise<void> {
    if (!this.engine || !this.server) {
      new Notice("Obsync: start the server first (Settings → Obsync).");
      return;
    }
    // Desktop is authoritative: deletions are tombstoned.
    await this.engine.refreshIndex(true);
    const url = `http://127.0.0.1:${this.server.port}${RPC_PATH}`;
    // Use requestUrl (not global fetch): Obsidian's renderer has no reliable
    // fetch for loopback, and requestUrl works identically on desktop + mobile.
    // The identity seals every session (X25519 + AES-GCM envelopes).
    const transport = new RequestUrlTransport(
      url,
      (param) => {
        return requestUrl({
          url: param.url,
          method: param.method,
          contentType: param.contentType,
          body: param.body,
          throw: false,
        });
      },
      15000,
      this.identity!
    );
    this.statusBarEl?.setText("Obsync: syncing…");
    try {
      const report = await runClientSession(this.engine, transport, undefined, this.localScope());
      this.statusBarEl?.setText("Obsync: up to date");
      if (!quiet) {
        new Notice(
          `Obsync sync: pulled=${report.pulled_files} pushed=${report.pushed_files} deleted=${report.deleted_files} conflicts=${report.conflicts}`
        );
      }
    } catch (e) {
      this.statusBarEl?.setText("Obsync: error");
      if (!quiet) new Notice(`Obsync sync failed: ${e instanceof Error ? e.message : e}`);
    }
  }

  private async clientSync(quiet: boolean): Promise<void> {
    if (!this.engine || !this.identity) return;
    if (!this.serverUrl) {
      if (!quiet)
        new Notice("Obsync: not connected yet. Click the status bar to set up the server.");
      this.openOnboarding();
      return;
    }
    const url = `${normalizeServerUrl(this.serverUrl)}${RPC_PATH}`;
    const transport = new RequestUrlTransport(
      url,
      (param) => {
        return requestUrl({
          url: param.url,
          method: param.method,
          contentType: param.contentType,
          body: param.body,
          throw: false,
        });
      },
      15000,
      this.identity!
    );

    try {
      // Pair (idempotent: pair_ack returns approved status for known devices).
      const pair = new PairingClient(this.identity);
      const pairReply = await transport.exchange(
        newMessage("pair_request", 0, pair.buildPairRequest())
      );
      if (pairReply.message_type === "pair_ack") {
        const p = pairReply.payload as PairAckPayload & { approved: boolean };
        if (p.server_public_key) await this.rememberVerifyCode(pair, p.server_public_key);
        if (!p.approved) {
          if (!quiet) new Notice("Obsync: device not approved by the server. Approve it under Settings → Obsync → Devices on the server.");
          return;
        }
      }

      // Clients are additive: never tombstone phantom deletions.
      await this.engine.refreshIndex(false);
      this.statusBarEl?.setText("Obsync: syncing…");
      const report = await runClientSession(this.engine, transport, undefined, this.localScope());
      this.connectionStatus = "connected";
      this.updateStatusBar();
      if (!quiet) {
        new Notice(
          `Obsync sync: pulled=${report.pulled_files} pushed=${report.pushed_files} deleted=${report.deleted_files} conflicts=${report.conflicts}`
        );
      }
    } catch (e) {
      this.connectionStatus = "not_found";
      this.updateStatusBar();
      if (!quiet) new Notice(`Obsync sync failed: ${e instanceof Error ? e.message : e}`);
    }
  }
}
