import { win32 } from 'path';
import { execFile } from 'child_process';
import type { ChildProcess } from 'child_process';

/**
 * How long a killed child that has exited may still deliver what its pipes hold before the call
 * ends without waiting for `close`. A descendant that keeps the pipe (Windows: `yes.exe` started
 * by `bash.exe`) never lets `close` come.
 */
export const KILLED_CHILD_DRAIN_MS = 200;

/** How long taskkill may run before it counts as failed and the shell is killed alone. */
export const TASKKILL_TIMEOUT_MS = 1500;

/** taskkill by its absolute path, so a `taskkill` earlier in PATH is never run. */
export function taskkillPath(): string {
  const systemRoot = process.env.SystemRoot;
  return systemRoot != null && systemRoot !== ''
    ? win32.join(systemRoot, 'System32', 'taskkill.exe')
    : 'taskkill';
}

/** The taskkill arguments that end a process and every process it started. */
export function windowsTreeKillArguments(pid: number): string[] {
  return ['/PID', String(pid), '/T', '/F'];
}

/** The signal each child's last taskkill stood for, kept from its launch until it fails. */
const treeKillSignals = new WeakMap<ChildProcess, NodeJS.Signals>();

/**
 * Windows has no process group: `child.kill` ends the shell alone and leaves the command it
 * started running, writing into the pipe. taskkill /T /F ends the whole tree. It has to find the
 * shell alive to walk its tree, so `child.kill` comes only when taskkill fails. A shell that has
 * already exited is left alone: its pid may now belong to another process, which taskkill /F
 * would end with all its children.
 */
export function killWindowsProcessTree(
  child: ChildProcess,
  signal: NodeJS.Signals,
  killChildAlone: () => void
): void {
  if (child.exitCode != null || child.signalCode != null) {
    return;
  }
  if (child.pid == null) {
    killChildAlone();
    return;
  }
  // Kept before taskkill answers: the child's exit may come first.
  treeKillSignals.set(child, signal);
  execFile(
    taskkillPath(),
    windowsTreeKillArguments(child.pid),
    { windowsHide: true, timeout: TASKKILL_TIMEOUT_MS },
    (error) => {
      if (error != null) {
        treeKillSignals.delete(child);
        // eslint-disable-next-line no-console
        console.warn(
          '[@librechat/agents] taskkill could not end the process tree; killing the shell alone:',
          error.message
        );
        killChildAlone();
      }
    }
  );
}

/**
 * Stops reading a child's pipes, so a descendant that holds them can neither keep the call open
 * nor fill memory or disk.
 */
export function releaseChildPipes(child: ChildProcess): void {
  child.stdout?.destroy();
  child.stderr?.destroy();
}

/**
 * Node reports the signal of a `child.kill` on Windows, but a tree ended by our taskkill /F exits
 * with code 1 and no signal: it reads as killed by the signal that taskkill stood for.
 */
export function reportWindowsTreeKill(
  child: ChildProcess,
  exitCode: number | null,
  signal: NodeJS.Signals | null
): [number | null, NodeJS.Signals | null] {
  const sentSignal = treeKillSignals.get(child);
  if (signal != null || sentSignal === undefined) {
    return [exitCode, signal];
  }
  return [null, sentSignal];
}
