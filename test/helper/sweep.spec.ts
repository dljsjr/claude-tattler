import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { sweepDeadEndpoints } from '../../plugin/helper/identity.ts';
import { probeSocket } from '../../plugin/helper/ipc.ts';
import {
  RUNTIMES,
  runCleanups,
  socketPathIn,
  startBareSocket,
  startListener,
  tempRuntimeDir,
  waitFor,
} from './support.ts';

afterEach(runCleanups);

/** A socket file whose server is gone, as a killed session leaves it. */
function deadSocket(path: string): void {
  const script = `require('node:net').createServer().listen(${JSON.stringify(path)}, () => process.kill(process.pid, 'SIGKILL'))`;
  spawnSync(process.execPath, ['-e', script]);
  if (!existsSync(path)) throw new Error(`expected a leftover socket file at ${path}`);
}

function age(path: string, seconds: number): void {
  const time = new Date(Date.now() - seconds * 1000);
  utimesSync(path, time, time);
}

function identityFile(dir: string, name: string, socketPath: string): string {
  const path = join(dir, `${name}.id`);
  writeFileSync(
    path,
    `${JSON.stringify({ id: 'x', name, shortId: name, socketPath, format: 'tattler.identity.v0' })}\n`,
  );
  return path;
}

describe('probeSocket', () => {
  test('tells a live socket, a dead socket and a missing path apart', async () => {
    const dir = tempRuntimeDir();
    const live = socketPathIn(dir, 'live');
    const dead = socketPathIn(dir, 'dead');
    await startBareSocket(live);
    deadSocket(dead);

    expect(await probeSocket(live)).toBe('alive');
    expect(await probeSocket(dead)).toBe('refused');
    expect(await probeSocket(socketPathIn(dir, 'missing'))).toBe('unknown');
  });
});

describe('sweepDeadEndpoints', () => {
  test('removes old dead sockets and the identity files that point at them, and keeps live ones', async () => {
    const dir = tempRuntimeDir();
    const dead = socketPathIn(dir, 'dead');
    const live = socketPathIn(dir, 'live');
    deadSocket(dead);
    await startBareSocket(live);
    const deadId = identityFile(dir, 'dead-agent', dead);
    const liveId = identityFile(dir, 'live-agent', live);
    for (const path of [dead, live, deadId, liveId]) age(path, 60);

    const removed = await sweepDeadEndpoints(dir, { minAgeMs: 10_000 });

    expect(removed.sort()).toEqual([dead, deadId].sort());
    expect(existsSync(live)).toBe(true);
    expect(existsSync(liveId)).toBe(true);
  });

  test('keeps a dead socket younger than the minimum age, which may be a session between bind and listen', async () => {
    const dir = tempRuntimeDir();
    const young = socketPathIn(dir, 'young');
    deadSocket(young);
    const youngId = identityFile(dir, 'young-agent', young);

    expect(await sweepDeadEndpoints(dir, { minAgeMs: 10_000 })).toEqual([]);
    expect(existsSync(young)).toBe(true);
    expect(existsSync(youngId)).toBe(true);
  });

  test('removes an old identity file whose socket file is already gone, and keeps files it cannot read', async () => {
    const dir = tempRuntimeDir();
    const orphan = identityFile(dir, 'orphan', socketPathIn(dir, 'missing'));
    const unreadable = join(dir, 'garbled.id');
    writeFileSync(unreadable, 'not json');
    const noSocketPath = join(dir, 'partial.id');
    writeFileSync(noSocketPath, '{"name":"partial"}');
    for (const path of [orphan, unreadable, noSocketPath]) age(path, 60);

    expect(await sweepDeadEndpoints(dir, { minAgeMs: 10_000 })).toEqual([orphan]);
    expect(existsSync(unreadable)).toBe(true);
    expect(existsSync(noSocketPath)).toBe(true);
  });
});

for (const runtime of RUNTIMES) {
  describe(`sweep at startup, helper under ${runtime}`, () => {
    test('a starting helper clears old dead endpoints and leaves live and young ones', async () => {
      const dir = tempRuntimeDir();
      const dead = socketPathIn(dir, 'dead');
      const young = socketPathIn(dir, 'young');
      const live = socketPathIn(dir, 'live');
      deadSocket(dead);
      deadSocket(young);
      await startBareSocket(live);
      const deadId = identityFile(dir, 'dead-agent', dead);
      const liveId = identityFile(dir, 'live-agent', live);
      for (const path of [dead, deadId, live, liveId]) age(path, 60);

      const listener = await startListener({ runtime, runtimeDir: dir, sessionId: '11111111-2222-3333-4444-555555555555' });

      await waitFor(() => !existsSync(dead) && !existsSync(deadId), 5_000, 'dead endpoints to be swept');
      expect(existsSync(young)).toBe(true);
      expect(existsSync(live)).toBe(true);
      expect(existsSync(liveId)).toBe(true);
      expect(existsSync(listener.ready.identity.socketPath)).toBe(true);
      expect(existsSync(listener.ready.idFile)).toBe(true);
    });
  });
}

const SANDPIPER_DIR = process.env.SANDPIPER_AI_DIR ?? join(homedir(), 'git/@sandpiper/projects/sandpiper-ai');
const SANDPIPER_IDENTITY = join(SANDPIPER_DIR, 'extensions/tattler/tattler-identity.ts');
const sandpiperHasSweep =
  existsSync(SANDPIPER_IDENTITY) && existsSync(join(SANDPIPER_DIR, 'node_modules/uuid'));

for (const runtime of RUNTIMES) {
  describe.skipIf(!sandpiperHasSweep)(`Sandpiper sweep interop, helper under ${runtime}`, () => {
    test("Sandpiper's sweep keeps a live helper's files however old they are", async () => {
      const sandpiper = (await import(SANDPIPER_IDENTITY)) as {
        sweepDeadEndpoints?: (dir: string, options: { minAgeMs: number }) => Promise<string[]>;
      };
      if (!sandpiper.sweepDeadEndpoints) return;

      const dir = tempRuntimeDir();
      const listener = await startListener({ runtime, runtimeDir: dir, sessionId: '11111111-2222-3333-4444-555555555555' });
      age(listener.ready.identity.socketPath, 3600);
      age(listener.ready.idFile, 3600);

      expect(await sandpiper.sweepDeadEndpoints(dir, { minAgeMs: 10_000 })).toEqual([]);
      expect(existsSync(listener.ready.identity.socketPath)).toBe(true);
      expect(existsSync(listener.ready.idFile)).toBe(true);
    });

    test("Sandpiper's sweep removes what a killed helper leaves behind", async () => {
      const sandpiper = (await import(SANDPIPER_IDENTITY)) as {
        sweepDeadEndpoints?: (dir: string, options: { minAgeMs: number }) => Promise<string[]>;
      };
      if (!sandpiper.sweepDeadEndpoints) return;

      const dir = tempRuntimeDir();
      const listener = await startListener({ runtime, runtimeDir: dir, sessionId: '11111111-2222-3333-4444-555555555555' });
      await listener.stop('SIGKILL');
      age(listener.ready.identity.socketPath, 60);
      age(listener.ready.idFile, 60);

      const removed = await sandpiper.sweepDeadEndpoints(dir, { minAgeMs: 10_000 });
      expect(removed.sort()).toEqual([listener.ready.identity.socketPath, listener.ready.idFile].sort());
    });
  });
}
