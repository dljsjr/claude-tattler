// Runtime directory resolution. Ported from sandpiper-ai
// `extensions/tattler/tattler-runtime-dir.ts`.
//
// Peers find each other by scanning one directory, so this must resolve to
// the same path that Sandpiper uses: `<base>/<namespace>`.

import { mkdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sanitizeFilename } from './sanitize.ts';

export const TATTLER_RUNTIME_NAMESPACE_ENV_KEY = 'TATTLER_RUNTIME_NAMESPACE';
export const XDG_RUNTIME_DIR_ENV_KEY = 'XDG_RUNTIME_DIR';
/** Sandpiper derives this from its `.sandpiper` config directory name. */
export const DEFAULT_RUNTIME_NAMESPACE = 'sandpiper';

export interface RuntimeDirOptions {
  /** Use this exact directory. Skips base and namespace resolution. */
  readonly runtimeDir?: string;
  /** Namespace to use when `TATTLER_RUNTIME_NAMESPACE` is not set. */
  readonly namespace?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}

export function normalizeRuntimeNamespace(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  const namespace = sanitizeFilename(trimmed.replace(/^\.+/, ''));
  return namespace.length > 0 ? namespace : undefined;
}

/** Environment first, then the configured namespace, then `sandpiper`. */
export function resolveRuntimeNamespace(options: RuntimeDirOptions = {}): string {
  const env = options.env ?? process.env;
  return (
    normalizeRuntimeNamespace(env[TATTLER_RUNTIME_NAMESPACE_ENV_KEY]) ??
    normalizeRuntimeNamespace(options.namespace) ??
    DEFAULT_RUNTIME_NAMESPACE
  );
}

async function firstDefined<T>(candidates: Array<() => Promise<T>>): Promise<T> {
  for (const candidate of candidates) {
    try {
      return await candidate();
    } catch {
      // Try the next candidate.
    }
  }
  throw new Error("Couldn't locate a usable runtime directory base!");
}

async function xdgBasedir(env: NodeJS.ProcessEnv): Promise<string> {
  const xdgRuntimeDir = env[XDG_RUNTIME_DIR_ENV_KEY];
  if (!xdgRuntimeDir) {
    throw new Error(`${XDG_RUNTIME_DIR_ENV_KEY} not set in environment`);
  }
  await mkdir(xdgRuntimeDir, { recursive: true });
  return xdgRuntimeDir;
}

async function darwinBasedir(): Promise<string> {
  const osTmpdir = tmpdir();
  await mkdir(osTmpdir, { recursive: true });
  return osTmpdir;
}

async function linuxBasedir(): Promise<string> {
  const uid = process.getuid?.();
  if (uid === undefined) {
    throw new Error('Unable to determine UID');
  }
  const runDir = `/run/user/${uid}`;
  if (!(await stat(runDir)).isDirectory()) {
    throw new Error(`${runDir} is not a directory`);
  }
  return runDir;
}

async function tmpBasedir(env: NodeJS.ProcessEnv): Promise<string> {
  const base = env.TMPDIR ? env.TMPDIR : '/tmp';
  await mkdir(base, { recursive: true });
  return base;
}

/**
 * Selection policy:
 * - `$XDG_RUNTIME_DIR/<namespace>` when the variable is set, on every OS.
 * - macOS: `os.tmpdir()/<namespace>`.
 * - Linux: `/run/user/<uid>/<namespace>`.
 * - Fallback: `${TMPDIR:-/tmp}/<namespace>`.
 */
export async function resolveRuntimeDir(options: RuntimeDirOptions = {}): Promise<string> {
  if (options.runtimeDir) {
    await mkdir(options.runtimeDir, { recursive: true, mode: 0o700 });
    return options.runtimeDir;
  }

  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const base = await firstDefined([
    () => xdgBasedir(env),
    platform === 'darwin' ? darwinBasedir : linuxBasedir,
    () => tmpBasedir(env),
  ]);

  const runtimeDir = join(base, resolveRuntimeNamespace(options));
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  return runtimeDir;
}

export async function isUsableRuntimeDir(runtimeDir: string): Promise<boolean> {
  try {
    return (await stat(runtimeDir)).isDirectory();
  } catch {
    return false;
  }
}
