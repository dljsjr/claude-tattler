// Identity files and peer discovery. Ported from sandpiper-ai
// `extensions/tattler/tattler-identity.ts` and the identity-file part of
// `index.ts`.

import { lstat, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, extname, join, normalize } from 'node:path';
import { isSocketAlive, probeSocket } from './ipc.ts';
import { isRecord, serializeIdentity, type TattlerIdentity } from './protocol.ts';
import { isUsableRuntimeDir } from './runtime-dir.ts';
import { sanitizeFilename } from './sanitize.ts';

const PROBE_CONCURRENCY = 16;

export interface PeerIdentity {
  readonly name: string;
  readonly shortId: string;
  readonly socketPath: string;
}

/** The longest sanitized name an identity file can carry: 255 bytes less `.id`. */
const MAX_IDENTITY_NAME_BYTES = 252;

/** The part of a name that survives in a file name. Empty when nothing does. */
export function identityFileStem(name: string): string {
  let stem = sanitizeFilename(name);
  while (Buffer.byteLength(stem, 'utf8') > MAX_IDENTITY_NAME_BYTES) {
    stem = [...stem].slice(0, -1).join('');
  }
  return stem;
}

export function identityFilePath(runtimeDir: string, name: string): string {
  return normalize(join(runtimeDir, `${identityFileStem(name)}.id`));
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function isSocketFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isSocket();
  } catch {
    return false;
  }
}

/** Reads an identity file. Returns undefined for a missing or malformed file. */
export async function readIdentityFile(identityFile: string): Promise<PeerIdentity | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(identityFile, { encoding: 'utf8' }));
    if (
      isRecord(parsed) &&
      typeof parsed.name === 'string' &&
      typeof parsed.socketPath === 'string' &&
      typeof parsed.shortId === 'string'
    ) {
      return { name: parsed.name, shortId: parsed.shortId, socketPath: parsed.socketPath };
    }
  } catch {
    // Skip a file that cannot be read or parsed.
  }
  return undefined;
}

/**
 * Writes `<runtimeDir>/<sanitized name>.id`. The file appears whole and in one
 * step, in place of one left by an earlier run of the same name.
 */
export async function writeIdentityFile(runtimeDir: string, identity: TattlerIdentity): Promise<string> {
  const idFilePath = identityFilePath(runtimeDir, identity.name);
  // The temporary name is short and does not end in `.id`, so no peer reads it.
  const temporaryPath = join(runtimeDir, `.identity-${process.pid}-${Date.now().toString(36)}.tmp`);
  try {
    await writeFile(temporaryPath, serializeIdentity(identity), { mode: 0o644 });
    await rename(temporaryPath, idFilePath);
  } catch (err) {
    await unlink(temporaryPath).catch(() => {});
    throw err;
  }
  return idFilePath;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const run = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

function byName(a: PeerIdentity, b: PeerIdentity): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/**
 * Lists peers with a live socket. Peers that wrote an identity file come
 * first. A live socket with no identity file is named `session:<shortId>`.
 * The caller's own socket is never listed.
 */
export async function listPeers(runtimeDir: string, ownSocketPath?: string): Promise<PeerIdentity[]> {
  if (!(await isUsableRuntimeDir(runtimeDir))) {
    return [];
  }

  const own = ownSocketPath === undefined ? undefined : normalize(ownSocketPath);
  const socketFiles = new Set<string>();
  const identityFiles: string[] = [];
  for (const entry of await readdir(runtimeDir, { withFileTypes: true })) {
    const entryPath = normalize(join(runtimeDir, entry.name));
    if (entry.isSocket()) {
      if (entryPath !== own) {
        socketFiles.add(entryPath);
      }
    } else if (extname(entry.name) === '.id') {
      identityFiles.push(entryPath);
    }
  }

  const probes = new Map<string, Promise<boolean>>();
  const probe = (socketPath: string): Promise<boolean> => {
    let result = probes.get(socketPath);
    if (!result) {
      result = isSocketFile(socketPath).then((isSocket) => (isSocket ? isSocketAlive(socketPath) : false));
      probes.set(socketPath, result);
    }
    return result;
  };

  const named = (
    await mapWithConcurrency(identityFiles, PROBE_CONCURRENCY, async (idFile) => {
      const identity = await readIdentityFile(idFile);
      if (!identity || normalize(identity.socketPath) === own) {
        return undefined;
      }
      return (await probe(identity.socketPath)) ? identity : undefined;
    })
  ).filter((identity): identity is PeerIdentity => identity !== undefined);

  for (const identity of named) {
    socketFiles.delete(normalize(identity.socketPath));
  }

  const unnamed = (
    await mapWithConcurrency([...socketFiles], PROBE_CONCURRENCY, async (socketPath) => {
      if (!(await probe(socketPath))) {
        return undefined;
      }
      const shortId = basename(socketPath, extname(socketPath));
      return { name: `session:${shortId}`, shortId, socketPath };
    })
  ).filter((identity): identity is PeerIdentity => identity !== undefined);

  return [...named.sort(byName), ...unnamed.sort(byName)];
}

export interface SweepDeadEndpointsOptions {
  /**
   * Files younger than this are kept: a session creates its socket file when
   * it binds, a moment before it listens, and a probe in between is refused.
   */
  readonly minAgeMs: number;
}

/**
 * Removes the socket files no process listens on, and the identity files that
 * point at a missing or dead socket, so sessions that were killed do not leave
 * them behind. It acts on every session's files. Returns the removed paths.
 *
 * Only a refused connection counts as dead. A socket that times out is kept.
 */
export async function sweepDeadEndpoints(runtimeDir: string, options: SweepDeadEndpointsOptions): Promise<string[]> {
  const isOldEnough = async (path: string): Promise<boolean> => {
    const fileStat = await lstat(path).catch(() => undefined);
    return fileStat !== undefined && Date.now() - fileStat.mtimeMs >= options.minAgeMs;
  };
  const remove = (path: string): Promise<string | undefined> =>
    unlink(path).then(
      () => path,
      () => undefined,
    );

  const entries = await readdir(runtimeDir, { withFileTypes: true });
  const sockets = entries.filter((entry) => entry.isSocket()).map((entry) => join(runtimeDir, entry.name));
  const identityFiles = entries
    .filter((entry) => entry.isFile() && extname(entry.name) === '.id')
    .map((entry) => join(runtimeDir, entry.name));

  const removedSockets = await mapWithConcurrency(sockets, PROBE_CONCURRENCY, async (path) =>
    (await isOldEnough(path)) && (await probeSocket(path)) === 'refused' ? remove(path) : undefined,
  );
  const removedIdentityFiles = await mapWithConcurrency(identityFiles, PROBE_CONCURRENCY, async (path) => {
    if (!(await isOldEnough(path))) {
      return undefined;
    }
    const socketPath = await readIdentitySocketPath(path);
    if (socketPath === undefined) {
      return undefined;
    }
    const socketGone = !(await exists(socketPath));
    return socketGone || (await probeSocket(socketPath)) === 'refused' ? remove(path) : undefined;
  });
  return [...removedSockets, ...removedIdentityFiles].filter((path): path is string => path !== undefined);
}

async function readIdentitySocketPath(identityFile: string): Promise<string | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(identityFile, { encoding: 'utf8' }));
    if (isRecord(parsed) && typeof parsed.socketPath === 'string') {
      return parsed.socketPath;
    }
  } catch {
    // A file that cannot be read or parsed is kept.
  }
  return undefined;
}
