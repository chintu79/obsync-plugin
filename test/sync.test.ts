import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NodeVaultAdapter } from "../src/core/node-adapter";
import { Store } from "../src/core/store";
import { SyncEngine, hexOf } from "../src/core/engine";
import { SyncServer, runClientSession } from "../src/core/session";
import { listSnapshots } from "../src/core/versioning";
import { HttpClientTransport, startRpcServer, RPC_PATH, HttpServerHandle, pingMessage } from "../src/core/transport";

interface Vault {
  root: string;
  adapter: NodeVaultAdapter;
  store: Store;
  engine: SyncEngine;
}

async function makeVault(deviceId: string, files: Record<string, string>): Promise<Vault> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `obsync-sync-${deviceId}-`));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  const adapter = new NodeVaultAdapter(root);
  const store = new Store(adapter);
  const engine = new SyncEngine(adapter, store, deviceId);
  await engine.init();
  await engine.initialIndex();
  return { root, adapter, store, engine };
}

let serverVault: Vault;
let server: HttpServerHandle | null = null;
let url = "";

beforeAll(async () => {
  server = null;
});

async function resetServerVault() {
  await server?.close();
  serverVault = await makeVault("server", {
    "notes/hello.md": "# Hello from server",
    "notes/ideas.md": "server idea",
  });
  const syncServer = new SyncServer(serverVault.engine, serverVault.adapter);
  server = await startRpcServer((msg) => syncServer.handle(msg), 0);
  url = `http://127.0.0.1:${server.port}${RPC_PATH}`;
}

beforeEach(async () => {
  await resetServerVault();
});

afterAll(async () => {
  await server?.close();
});

async function clientTransport() {
  return HttpClientTransport.forNode(url);
}

describe("desktop sync round-trip", () => {
  it("answers ping for zero-config discovery", async () => {
    const transport = await clientTransport();
    const reply = await transport.exchange(pingMessage());
    expect(reply.message_type).toBe("operation_ack");
    expect((reply.payload as { ok: boolean }).ok).toBe(true);
  });

  it("client pulls server files it lacks", async () => {
    const client = await makeVault("client", {});
    const report = await runClientSession(client.engine, await clientTransport());
    expect(report.pulled_files).toBe(2);
    expect(fs.readFileSync(path.join(client.root, "notes/hello.md"), "utf8")).toBe(
      "# Hello from server"
    );
    expect(fs.readFileSync(path.join(client.root, "notes/ideas.md"), "utf8")).toBe("server idea");
    // client index agrees with the pulled content
    const manifest = await client.engine.buildManifest();
    expect(manifest.files.length).toBe(2);
    expect(manifest.files.every((f) => f.synced_hash !== null)).toBe(true);
  });

  it("client pushes files only it has", async () => {
    const client = await makeVault("client", { "mynotes/private.md": "only on client" });
    const report = await runClientSession(client.engine, await clientTransport());
    expect(report.pushed_files).toBe(1);
    expect(fs.readFileSync(path.join(serverVault.root, "mynotes/private.md"), "utf8")).toBe(
      "only on client"
    );
  });

  it("server-then-client edit is an update, not a conflict", async () => {
    // server file agreed on first
    await makeVault("seed", {}); // ensure server state known
    const client = await makeVault("client", {});
    await runClientSession(client.engine, await clientTransport());

    // both edit: client first, sync (agreement), then server edits
    fs.writeFileSync(path.join(client.root, "notes/ideas.md"), "client edited idea");
    await client.engine.refreshIndex(false);
    await runClientSession(client.engine, await clientTransport());

    fs.writeFileSync(path.join(serverVault.root, "notes/ideas.md"), "server edited idea");
    await serverVault.engine.refreshIndex(true);

    // fresh client that has the agreement should pull server's newer edit
    const client2 = await makeVault("client2", {});
    await runClientSession(client2.engine, await clientTransport());
    expect(fs.readFileSync(path.join(client2.root, "notes/ideas.md"), "utf8")).toBe(
      "server edited idea"
    );
  });

  it("remote tombstone deletes local file", async () => {
    const client = await makeVault("client", {});
    await runClientSession(client.engine, await clientTransport());
    // server deletes one file
    fs.rmSync(path.join(serverVault.root, "notes/ideas.md"));
    await serverVault.engine.refreshIndex(true);

    await runClientSession(client.engine, await clientTransport());
    expect(fs.existsSync(path.join(client.root, "notes/ideas.md"))).toBe(false);
  });

  it("local tombstone pushes a deletion to the server", async () => {
    const client = await makeVault("client", {});
    await runClientSession(client.engine, await clientTransport());
    // An explicit delete on the client (e.g. via the plugin's UI) tombstones
    // the file; the next session pushes that tombstone to the server.
    await client.engine.applyOperation({ op: "delete", path: "notes/ideas.md" });
    await runClientSession(client.engine, await clientTransport());
    expect(fs.existsSync(path.join(serverVault.root, "notes/ideas.md"))).toBe(false);
  });

  it("a failing conflict file does not block pulling new files", async () => {
    // Establish agreement on notes/ideas.md on BOTH sides: the client pushes
    // its copy, and the server's recordRemoteFile sets synced_hash there too.
    const client = await makeVault("client", { "notes/ideas.md": "agreed idea" });
    await runClientSession(client.engine, await clientTransport());

    // Server gains a brand-new file the client must receive.
    fs.writeFileSync(path.join(serverVault.root, "notes/new.md"), "brand new");
    await serverVault.engine.refreshIndex(true);

    // Both sides edit ideas.md → genuine conflict on the next session.
    fs.writeFileSync(path.join(client.root, "notes/ideas.md"), "client edit");
    await client.engine.refreshIndex(false);
    fs.writeFileSync(path.join(serverVault.root, "notes/ideas.md"), "server edit");
    await serverVault.engine.refreshIndex(true);

    // Force the conflict-copy allocation to fail for that path: a chronically
    // failing file must not abort the session and starve the new note.
    const orig = client.engine.planConflictCopy.bind(client.engine);
    client.engine.planConflictCopy = async (p, h, f) => {
      if (p === "notes/ideas.md") throw new Error("boom");
      return orig(p, h, f);
    };

    const report = await runClientSession(client.engine, await clientTransport());
    expect(fs.readFileSync(path.join(client.root, "notes/new.md"), "utf8")).toBe("brand new");
    expect(report.pulled_files).toBe(1);
    // The failing file is untouched by the session (no abort, no overwrite).
    expect(fs.readFileSync(path.join(client.root, "notes/ideas.md"), "utf8")).toBe("client edit");
  });

  it("conflict copy falls back to a timestamped name when 16 are taken", async () => {
    // Agreement on BOTH sides (client push sets server synced_hash too).
    const client = await makeVault("client", { "notes/ideas.md": "agreed idea" });
    await runClientSession(client.engine, await clientTransport());

    // Both sides edit ideas.md → genuine conflict on the next session.
    fs.writeFileSync(path.join(client.root, "notes/ideas.md"), "client edit");
    await client.engine.refreshIndex(false);
    fs.writeFileSync(path.join(serverVault.root, "notes/ideas.md"), "server edit");
    await serverVault.engine.refreshIndex(true);

    const remote = await serverVault.engine.buildManifest();
    const remoteState = remote.files.find((f) => f.relative_path === "notes/ideas.md")!;
    const hash8 = hexOf(remoteState.content_hash.slice(0, 4));

    // Pre-fill the base conflict copy plus all 16 hash-suffixed names, like a
    // chronically-conflicting file that has been through many sessions.
    const dir = path.join(client.root, "notes");
    fs.writeFileSync(path.join(dir, "ideas.conflict-client.md"), "stale");
    for (let i = 0; i < 16; i++) {
      const suffix = i === 0 ? `-${hash8}` : `-${hash8}-${i}`;
      fs.writeFileSync(path.join(dir, `ideas.conflict-client${suffix}.md`), "stale");
    }

    const report = await runClientSession(client.engine, await clientTransport());
    // Session survives and the conflict still lands under a timestamped name.
    const stamped = fs.readdirSync(dir).filter(
      (n) => n.startsWith("ideas.conflict-client-") && /-(\d{13})\.md$/.test(n)
    );
    expect(stamped.length).toBe(1);
    expect(report.conflicts).toBe(1);
  });

  it("a file recreated after deletion survives the next session", async () => {
    const client = await makeVault("client", {});
    await runClientSession(client.engine, await clientTransport()); // agreement

    // Server deletes ideas.md (authoritative) → tombstone → client applies it.
    fs.rmSync(path.join(serverVault.root, "notes/ideas.md"));
    await serverVault.engine.refreshIndex(true);
    await runClientSession(client.engine, await clientTransport());
    expect(fs.existsSync(path.join(client.root, "notes/ideas.md"))).toBe(false);

    // Server recreates the file. The stale tombstone must NOT re-delete it,
    // and the client must pull the recreated copy instead.
    fs.writeFileSync(path.join(serverVault.root, "notes/ideas.md"), "recreated");
    await serverVault.engine.refreshIndex(true);
    const report = await runClientSession(client.engine, await clientTransport());
    expect(fs.readFileSync(path.join(serverVault.root, "notes/ideas.md"), "utf8")).toBe("recreated");
    expect(fs.readFileSync(path.join(client.root, "notes/ideas.md"), "utf8")).toBe("recreated");
    expect(report.pulled_files).toBe(1);
  });

  it("a client's stale tombstone does not re-delete a recreated server file", async () => {
    const client = await makeVault("client", { "notes/ideas.md": "agreed idea" });
    await runClientSession(client.engine, await clientTransport()); // agreement (push)

    // Client deletes locally, but the server edits (recreates) the file after.
    await client.engine.applyOperation({ op: "delete", path: "notes/ideas.md" });
    fs.writeFileSync(path.join(serverVault.root, "notes/ideas.md"), "server v2");
    await serverVault.engine.refreshIndex(true);

    // The remote file is newer than the client's deletion → it must win.
    const report = await runClientSession(client.engine, await clientTransport());
    expect(fs.existsSync(path.join(serverVault.root, "notes/ideas.md"))).toBe(true);
    expect(fs.readFileSync(path.join(serverVault.root, "notes/ideas.md"), "utf8")).toBe("server v2");
    expect(fs.readFileSync(path.join(client.root, "notes/ideas.md"), "utf8")).toBe("server v2");
    expect(report.pulled_files).toBe(1);
    // The client's tombstone is retired, so no deletion is pushed back.
    const clientManifest = await client.engine.buildManifest();
    expect(clientManifest.tombstones.some((t) => t.relative_path === "notes/ideas.md")).toBe(false);
  });

  it("a file that disappears server-side mid-pull is skipped, not fatal", async () => {
    // Simulate the disk race: the file exists when the manifest is built but
    // readBinary fails during the chunk exchange (server tombstoned it, a
    // watcher moved it, etc.). The session must not abort and every other file
    // must still reach the client.
    const failing = new NodeVaultAdapter(serverVault.root);
    const origRead = failing.readBinary.bind(failing);
    failing.readBinary = async (rel: string) => {
      if (rel === "notes/ideas.md") throw new Error("boom: file gone");
      return origRead(rel);
    };
    const failingServer = new SyncServer(serverVault.engine, failing);
    const failingSrv = await startRpcServer((msg) => failingServer.handle(msg), 0);
    const failingUrl = `http://127.0.0.1:${failingSrv.port}${RPC_PATH}`;

    const client = await makeVault("client", {});
    const report = await runClientSession(client.engine, HttpClientTransport.forNode(failingUrl));
    expect(fs.existsSync(path.join(client.root, "notes/hello.md"))).toBe(true);
    expect(fs.existsSync(path.join(client.root, "notes/ideas.md"))).toBe(false);
    expect(report.pulled_files).toBe(1);
    await failingSrv.close();
  });

  it("snapshots previous file content before overwriting during sync", async () => {
    const client = await makeVault("client", {});
    await runClientSession(client.engine, await clientTransport());

    // Server updates notes/ideas.md → client overwrites its old copy on pull.
    fs.writeFileSync(path.join(serverVault.root, "notes/ideas.md"), "server v2");
    await serverVault.engine.refreshIndex(true);
    await runClientSession(client.engine, await clientTransport());

    const clientSnaps = await listSnapshots(client.adapter, "notes/ideas.md");
    expect(clientSnaps.length).toBe(1);
    expect(clientSnaps[0].relative_path).toBe("notes/ideas.md");

    // Client updates notes/ideas.md → server overwrites its copy on push.
    fs.writeFileSync(path.join(client.root, "notes/ideas.md"), "client v3");
    await client.engine.refreshIndex(false);
    await runClientSession(client.engine, await clientTransport());

    const serverSnaps = await listSnapshots(serverVault.adapter, "notes/ideas.md");
    expect(serverSnaps.length).toBe(1);
    expect(serverSnaps[0].relative_path).toBe("notes/ideas.md");
  });

  it("rejects pulled files whose content hash does not match the manifest", async () => {
    const tampered = new NodeVaultAdapter(serverVault.root);
    const origRead = tampered.readBinary.bind(tampered);
    tampered.readBinary = async (rel: string) => {
      if (rel === "notes/ideas.md") return new TextEncoder().encode("corrupted bytes");
      return origRead(rel);
    };
    const badServer = new SyncServer(serverVault.engine, tampered);
    const badSrv = await startRpcServer((msg) => badServer.handle(msg), 0);
    const badUrl = `http://127.0.0.1:${badSrv.port}${RPC_PATH}`;

    const client = await makeVault("client", {});
    const report = await runClientSession(client.engine, HttpClientTransport.forNode(badUrl));
    expect(fs.existsSync(path.join(client.root, "notes/hello.md"))).toBe(true);
    expect(fs.existsSync(path.join(client.root, "notes/ideas.md"))).toBe(false);
    expect(report.pulled_files).toBe(1);
    await badSrv.close();
  });

  it("does not mark a push synced when the server rejects the operation", async () => {
    const scopedServer = new SyncServer(serverVault.engine, serverVault.adapter, () => ({
      entries: [],
      excludes: ["notes/local.md"],
    }));
    const srv = await startRpcServer((msg) => scopedServer.handle(msg), 0);
    const scopedUrl = `http://127.0.0.1:${srv.port}${RPC_PATH}`;

    const client = await makeVault("client", { "notes/local.md": "stay local" });
    const report = await runClientSession(client.engine, HttpClientTransport.forNode(scopedUrl));
    expect(report.pushed_files).toBe(0);
    const state = await client.store.getFileState("notes/local.md");
    expect(state?.synced_hash).toBeNull();
    await srv.close();
  });

  it("isolates concurrent chunk uploads from different clients with the same request_id", async () => {
    const syncServer = new SyncServer(serverVault.engine, serverVault.adapter);
    const opA = await syncServer.handle(
      {
        version: 1,
        message_type: "sync_operation",
        request_id: 1,
        payload: { operation_type: 0, relative_path: "a.md", size: 5, modified_at: 100 },
      },
      "session-a"
    );
    const opB = await syncServer.handle(
      {
        version: 1,
        message_type: "sync_operation",
        request_id: 1,
        payload: { operation_type: 0, relative_path: "b.md", size: 5, modified_at: 100 },
      },
      "session-b"
    );
    expect((opA.payload as { ok: boolean }).ok).toBe(true);
    expect((opB.payload as { ok: boolean }).ok).toBe(true);

    const chunkA = await syncServer.handle(
      {
        version: 1,
        message_type: "file_chunk",
        request_id: 1,
        payload: { relative_path: "a.md", offset: 0, data_b64: btoa("alpha"), is_last: true },
      },
      "session-a"
    );
    const chunkB = await syncServer.handle(
      {
        version: 1,
        message_type: "file_chunk",
        request_id: 1,
        payload: { relative_path: "b.md", offset: 0, data_b64: btoa("bravo"), is_last: true },
      },
      "session-b"
    );
    expect((chunkA.payload as { ok: boolean }).ok).toBe(true);
    expect((chunkB.payload as { ok: boolean }).ok).toBe(true);
    expect(fs.readFileSync(path.join(serverVault.root, "a.md"), "utf8")).toBe("alpha");
    expect(fs.readFileSync(path.join(serverVault.root, "b.md"), "utf8")).toBe("bravo");
  });
});
