import { EventEmitter } from 'events';
import { execFile } from 'child_process';
import { rm, stat } from 'fs/promises';
import {
  describe,
  it,
  expect,
  afterEach,
  beforeEach,
  jest,
} from '@jest/globals';
import type * as t from '@/types';
import { spawnLocalProcess } from '@/tools/local/LocalExecutionEngine';

jest.mock('child_process', () => ({
  ...jest.requireActual<typeof import('child_process')>('child_process'),
  execFile: jest.fn(),
}));

/**
 * Every child here is a fake given through `exec.spawn`: no real process runs, so nothing can
 * write gigabytes to the temp folder (the real `yes` of the upstream suite did, on Windows).
 */
type FakeChildOptions = {
  pid?: number;
  /** The signals that make the child exit, as the shell does; its pipes stay open unless `closeAfterBurst`. */
  exitsOn: string[];
  /** The child has already exited when the engine gets it (a shell that left a descendant behind). */
  alreadyExited?: boolean;
  /** Chunks the pipe still delivers after the kill, as a descendant that holds it does. */
  chunksAfterKill: number;
  closeAfterBurst: boolean;
  chunkBytes: number;
  /** Emit chunks from the start until the kill (the `yes` case); otherwise stay silent. */
  writesUntilKilled: boolean;
};

type FakeChild = EventEmitter & {
  pid?: number;
  exitCode: number | null;
  signalCode: string | null;
  stdout: EventEmitter & { destroy: () => void };
  stderr: EventEmitter & { destroy: () => void };
  kill: (signal?: string) => boolean;
  killSignals: string[];
  destroyedPipes: string[];
  /** Ends the child as taskkill /F does on Windows: exit code 1, no signal, then `close`. */
  endAsTaskkillDoes: () => void;
};

function createFakeChild(options: FakeChildOptions): FakeChild {
  const chunk = Buffer.alloc(options.chunkBytes, 'y');
  const destroyedPipes: string[] = [];
  // `destroy` does not stop these pipes: the engine must stop reading them itself.
  const stdout = Object.assign(new EventEmitter(), {
    destroy: (): void => {
      destroyedPipes.push('stdout');
    },
  });
  const stderr = Object.assign(new EventEmitter(), {
    destroy: (): void => {
      destroyedPipes.push('stderr');
    },
  });
  let exited = options.alreadyExited === true;
  const child = Object.assign(new EventEmitter(), {
    pid: options.pid,
    exitCode: (exited ? 0 : null) as number | null,
    signalCode: null as string | null,
    stdout,
    stderr,
    destroyedPipes,
    endAsTaskkillDoes: (): void => {
      if (exited) return;
      exited = true;
      setImmediate(() => {
        child.exitCode = 1;
        child.emit('exit', 1, null);
        child.emit('close', 1, null);
      });
    },
    killSignals: [] as string[],
    kill: (signal: string = 'SIGTERM'): boolean => {
      child.killSignals.push(signal);
      if (!exited && options.exitsOn.includes(signal)) {
        exited = true;
        setImmediate(() => {
          child.signalCode = signal;
          child.emit('exit', null, signal);
        });
      }
      if (child.killSignals.length > 1) {
        return true;
      }
      let remaining = options.chunksAfterKill;
      const burst = (): void => {
        if (remaining <= 0) {
          if (options.closeAfterBurst) {
            child.emit('close', null, signal);
          }
          return;
        }
        remaining -= 1;
        stdout.emit('data', chunk);
        setImmediate(burst);
      };
      setImmediate(burst);
      return true;
    },
  });
  if (options.writesUntilKilled) {
    const write = (): void => {
      if (child.killSignals.length > 0) {
        return;
      }
      stdout.emit('data', chunk);
      setImmediate(write);
    };
    setImmediate(write);
  }
  return child;
}

function launcherOf(child: FakeChild): t.LocalSpawn {
  return (() => child) as unknown as t.LocalSpawn;
}

/** Room for the spill file's section headers and its `[stdout] ` prefix on each chunk. */
const SPILL_HEADER_ALLOWANCE_BYTES = 1024;

const createdSpillPaths: string[] = [];

afterEach(async () => {
  await Promise.all(
    createdSpillPaths.splice(0).map((path) => rm(path, { force: true }))
  );
  jest.mocked(execFile).mockReset();
});

describe('a local process stays bounded after its kill', () => {
  it('ends the call when the killed child exits but its pipes never close', async () => {
    const child = createFakeChild({
      exitsOn: ['SIGTERM', 'SIGKILL'],
      chunksAfterKill: 50,
      closeAfterBurst: false,
      chunkBytes: 16 * 1024,
      writesUntilKilled: true,
    });
    const start = Date.now();

    const result = await spawnLocalProcess(
      'yes',
      [],
      {
        exec: { spawn: launcherOf(child) },
        sandbox: { enabled: false },
        timeoutMs: 30_000,
        maxSpawnedBytes: 64 * 1024,
        // A memory cap above everything emitted: this case opens no spill file.
        maxOutputChars: 10_000_000,
      },
      { internal: true }
    );
    if (result.fullOutputPath != null) {
      createdSpillPaths.push(result.fullOutputPath);
    }

    expect(result.overflowKilled).toBe(true);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout.length).toBeLessThanOrEqual(64 * 1024);
    expect(child.destroyedPipes.sort()).toEqual(['stderr', 'stdout']);
    // Before the kill escalation (2 s) would end it.
    expect(Date.now() - start).toBeLessThan(1500);
  }, 3000);

  it('writes nothing past the cap once the child is killed', async () => {
    const hardKillBytes = 256 * 1024;
    const child = createFakeChild({
      exitsOn: ['SIGTERM', 'SIGKILL'],
      chunksAfterKill: 200,
      closeAfterBurst: true,
      chunkBytes: 16 * 1024,
      writesUntilKilled: true,
    });

    const result = await spawnLocalProcess(
      'yes',
      [],
      {
        exec: { spawn: launcherOf(child) },
        sandbox: { enabled: false },
        timeoutMs: 30_000,
        maxSpawnedBytes: hardKillBytes,
        maxOutputChars: 1000,
      },
      { internal: true }
    );
    if (result.fullOutputPath != null) {
      createdSpillPaths.push(result.fullOutputPath);
    }

    expect(result.overflowKilled).toBe(true);
    expect(result.fullOutputPath).toBeDefined();
    const spill = await stat(result.fullOutputPath as string);
    expect(spill.size).toBeLessThanOrEqual(
      hardKillBytes + SPILL_HEADER_ALLOWANCE_BYTES
    );
  }, 3000);

  it('ends at the end of the kill escalation when the child ignores every signal', async () => {
    const child = createFakeChild({
      exitsOn: [],
      chunksAfterKill: 0,
      closeAfterBurst: false,
      chunkBytes: 1,
      writesUntilKilled: false,
    });
    const start = Date.now();

    const result = await spawnLocalProcess(
      'sleep',
      ['1000'],
      {
        exec: { spawn: launcherOf(child) },
        sandbox: { enabled: false },
        timeoutMs: 50,
      },
      { internal: true }
    );

    expect(result.timedOut).toBe(true);
    expect(child.killSignals).toEqual(['SIGTERM', 'SIGKILL']);
    // Never seen dead: reported as killed by the SIGKILL it was sent.
    expect(result.signal).toBe('SIGKILL');
    expect(result.exitCode).toBe(137);
    expect(Date.now() - start).toBeLessThan(3500);
  }, 5000);

  it('reports the signal of a child that dies of the escalation SIGKILL', async () => {
    const child = createFakeChild({
      exitsOn: ['SIGKILL'],
      chunksAfterKill: 0,
      closeAfterBurst: false,
      chunkBytes: 1,
      writesUntilKilled: false,
    });

    const result = await spawnLocalProcess(
      'sleep',
      ['1000'],
      {
        exec: { spawn: launcherOf(child) },
        sandbox: { enabled: false },
        timeoutMs: 50,
      },
      { internal: true }
    );

    expect(result.timedOut).toBe(true);
    expect(result.signal).toBe('SIGKILL');
    expect(result.exitCode).toBe(137);
  }, 5000);
});

describe('a local process on Windows', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const systemRoot = process.env.SystemRoot;

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    process.env.SystemRoot = 'C:\\Windows';
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', platform!);
    if (systemRoot == null) {
      delete process.env.SystemRoot;
    } else {
      process.env.SystemRoot = systemRoot;
    }
  });

  it('kills the whole process tree with taskkill /T, by its absolute path and with a timeout', async () => {
    const child = createFakeChild({
      pid: 4242,
      exitsOn: ['SIGTERM', 'SIGKILL'],
      chunksAfterKill: 0,
      closeAfterBurst: true,
      chunkBytes: 16 * 1024,
      writesUntilKilled: true,
    });
    // taskkill ends the tree: the fake sees it as its own death.
    jest.mocked(execFile).mockImplementation(((
      _file: string,
      _args: readonly string[],
      _options: unknown,
      callback: (error: Error | null) => void
    ) => {
      child.kill('SIGKILL');
      callback(null);
    }) as unknown as typeof execFile);

    const result = await spawnLocalProcess(
      'yes',
      [],
      {
        exec: { spawn: launcherOf(child) },
        sandbox: { enabled: false },
        timeoutMs: 30_000,
        maxSpawnedBytes: 64 * 1024,
        maxOutputChars: 10_000_000,
      },
      { internal: true }
    );

    expect(result.overflowKilled).toBe(true);
    const call = jest.mocked(execFile).mock.calls[0];
    expect(call.slice(0, 2)).toEqual([
      'C:\\Windows\\System32\\taskkill.exe',
      ['/PID', '4242', '/T', '/F'],
    ]);
    expect(call[2]).toMatchObject({
      windowsHide: true,
      timeout: expect.any(Number),
    });
  }, 5000);

  it('never runs taskkill for a shell that has already exited: its pid may belong to another process now', async () => {
    const child = createFakeChild({
      pid: 4242,
      alreadyExited: true,
      exitsOn: [],
      chunksAfterKill: 0,
      closeAfterBurst: false,
      chunkBytes: 1,
      writesUntilKilled: false,
    });

    const result = await spawnLocalProcess(
      'sleep',
      ['1000'],
      {
        exec: { spawn: launcherOf(child) },
        sandbox: { enabled: false },
        timeoutMs: 50,
      },
      { internal: true }
    );

    expect(result.timedOut).toBe(true);
    expect(jest.mocked(execFile)).not.toHaveBeenCalled();
  }, 5000);

  it('says taskkill failed, then kills the shell alone', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const child = createFakeChild({
      pid: 4242,
      exitsOn: ['SIGTERM', 'SIGKILL'],
      chunksAfterKill: 0,
      closeAfterBurst: true,
      chunkBytes: 16 * 1024,
      writesUntilKilled: true,
    });
    jest.mocked(execFile).mockImplementation(((
      _file: string,
      _args: readonly string[],
      _options: unknown,
      callback: (error: Error | null) => void
    ) => {
      callback(new Error('Access is denied.'));
    }) as unknown as typeof execFile);

    try {
      const result = await spawnLocalProcess(
        'yes',
        [],
        {
          exec: { spawn: launcherOf(child) },
          sandbox: { enabled: false },
          timeoutMs: 30_000,
          maxSpawnedBytes: 64 * 1024,
          maxOutputChars: 10_000_000,
        },
        { internal: true }
      );

      expect(result.overflowKilled).toBe(true);
      expect(child.killSignals).toEqual(['SIGTERM']);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('taskkill'),
        expect.stringContaining('Access is denied.')
      );
    } finally {
      warn.mockRestore();
    }
  }, 5000);

  it('kills the shell alone when it has no pid', async () => {
    const child = createFakeChild({
      exitsOn: ['SIGTERM', 'SIGKILL'],
      chunksAfterKill: 0,
      closeAfterBurst: true,
      chunkBytes: 16 * 1024,
      writesUntilKilled: true,
    });

    const result = await spawnLocalProcess(
      'yes',
      [],
      {
        exec: { spawn: launcherOf(child) },
        sandbox: { enabled: false },
        timeoutMs: 30_000,
        maxSpawnedBytes: 64 * 1024,
        maxOutputChars: 10_000_000,
      },
      { internal: true }
    );

    expect(result.overflowKilled).toBe(true);
    expect(child.killSignals).toEqual(['SIGTERM']);
    expect(jest.mocked(execFile)).not.toHaveBeenCalled();
  }, 5000);

  it('reports the SIGTERM it sent when its taskkill ends the tree', async () => {
    const child = createFakeChild({
      pid: 4242,
      exitsOn: [],
      chunksAfterKill: 0,
      closeAfterBurst: false,
      chunkBytes: 1,
      writesUntilKilled: false,
    });
    jest.mocked(execFile).mockImplementation(((
      _file: string,
      _args: readonly string[],
      _options: unknown,
      callback: (error: Error | null) => void
    ) => {
      child.endAsTaskkillDoes();
      setImmediate(() => callback(null));
    }) as unknown as typeof execFile);

    const result = await spawnLocalProcess(
      'sleep',
      ['1000'],
      {
        exec: { spawn: launcherOf(child) },
        sandbox: { enabled: false },
        timeoutMs: 50,
      },
      { internal: true }
    );

    expect(result.timedOut).toBe(true);
    expect(result.signal).toBe('SIGTERM');
    expect(result.exitCode).toBe(143);
  }, 5000);

  it('reports the SIGKILL it sent when the escalation taskkill ends the tree', async () => {
    const child = createFakeChild({
      pid: 4242,
      exitsOn: [],
      chunksAfterKill: 0,
      closeAfterBurst: false,
      chunkBytes: 1,
      writesUntilKilled: false,
    });
    let taskkillRuns = 0;
    // The first taskkill leaves the tree alive (a process that resists); the second ends it.
    jest.mocked(execFile).mockImplementation(((
      _file: string,
      _args: readonly string[],
      _options: unknown,
      callback: (error: Error | null) => void
    ) => {
      taskkillRuns += 1;
      if (taskkillRuns > 1) {
        child.endAsTaskkillDoes();
      }
      setImmediate(() => callback(null));
    }) as unknown as typeof execFile);

    const result = await spawnLocalProcess(
      'sleep',
      ['1000'],
      {
        exec: { spawn: launcherOf(child) },
        sandbox: { enabled: false },
        timeoutMs: 50,
      },
      { internal: true }
    );

    expect(taskkillRuns).toBe(2);
    expect(result.timedOut).toBe(true);
    expect(result.signal).toBe('SIGKILL');
    expect(result.exitCode).toBe(137);
  }, 5000);
});
