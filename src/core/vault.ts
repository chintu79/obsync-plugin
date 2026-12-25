/**
 * The single seam that lets `src/core/` run inside Obsidian (desktop Node,
 * mobile Capacitor) and also in plain Node for vitest. Implementations:
 * - ObsidianVaultAdapter (plugin; uses this.app.vault.adapter + vault API)
 * - NodeVaultAdapter (tests; uses node:fs)
 *
 * `path` is always Obsidian-style "/"-separated, relative.
 */

export interface FileEntry {
  path: string;
}

export interface VaultAdapter {
  /** List all files in the vault (recursive), Obsidian style. */
  listFiles(): Promise<string[]>;

  /** Full content for a file, as UTF-8 string. */
  readText(path: string): Promise<string>;

  /** Raw bytes for a file. Throws if missing. */
  readBinary(path: string): Promise<Uint8Array>;

  /** Write (create) a file, overwriting if present. */
  write(path: string, data: Uint8Array | string): Promise<void>;

  /** Remove a file. */
  remove(path: string): Promise<void>;

  /** Rename/move a file. */
  rename(from: string, to: string): Promise<void>;

  /** Ensure a directory exists. */
  mkdir(path: string): Promise<void>;

  /** True if the path exists. */
  exists(path: string): Promise<boolean>;

  /** True if path is a file (not a dir). */
  isFile(path: string): Promise<boolean>;

  /** stat-ish: [mtime epoch millis, size bytes]. */
  stat(path: string): Promise<{ mtime: number; size: number } | null>;
}

/**
 * Write `data` to `path` via a sibling `.tmp` file and rename so a crash or
 * failed write cannot leave a truncated file behind. When `backup` is true,
 * the previous contents of `path` are first copied to `${path}.bak`.
 *
 * Both `.tmp` and `.bak` suffixes are already ignored by the vault scanner.
 */
export async function atomicWrite(
  vault: VaultAdapter,
  path: string,
  data: Uint8Array | string,
  options?: { backup?: boolean }
): Promise<void> {
  const tmp = `${path}.tmp`;
  await vault.write(tmp, data);

  if (options?.backup && (await vault.exists(path))) {
    const bak = `${path}.bak`;
    const bakTmp = `${bak}.tmp`;
    const prev = await vault.readBinary(path);
    await vault.write(bakTmp, prev);
    await replaceFile(vault, bakTmp, bak);
  }

  await replaceFile(vault, tmp, path);
}

async function replaceFile(
  vault: VaultAdapter,
  from: string,
  to: string
): Promise<void> {
  try {
    await vault.rename(from, to);
  } catch {
    // Some adapters (e.g. Obsidian/Windows) refuse to rename over an existing file.
    if (await vault.exists(to)) {
      await vault.remove(to);
    }
    await vault.rename(from, to);
  }
}