import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { killProcessTree, POSIX_TERM_GRACE_MS } from './process-killer.js';
import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { captureCreatedAt, identityState, pidExists } from './process-identity.js';
import { hasWindowsJobReceipt, prepareWindowsLaunch, startWindowsJobObserver, type WindowsJobReceipt } from './windows-job.js';
export interface ProcessResult {
  stdout: string; stderr: string; exitCode: number | null; error?: string; stopped: boolean;
}

const trackingFailure = (error: unknown) => 'PROCESS_TRACKING_FAILED: ' + (error instanceof Error ? error.message : String(error));

export async function runManagedProcess(executable: string, args: string[], options: {
  cwd?: string; signal?: AbortSignal; timeoutMs?: number; jobToken?: string;
  windowsJob?: WindowsJobReceipt & { beforeLaunch: () => () => void };
  onSpawn?: (pid: number, createdAt?: string) => void; onExit?: (pid: number) => void; onOutput?: () => void;
  onStdoutChunk?: (chunk: Buffer) => void; streamingOutput?: boolean; env?: Record<string, string>;
} = {}): Promise<ProcessResult> {
  if (options.signal?.aborted) return { stdout: '', stderr: '', exitCode: null, error: 'CANCELLED', stopped: true };
  const env = { ...process.env, ...options.env }, cwd = options.cwd ?? process.cwd();
  const jobToken = process.platform === 'win32' ? undefined : options.jobToken ?? crypto.randomUUID();
  if (jobToken) env.AGY_MCP_JOB_TOKEN = jobToken;
  const proof = process.platform === 'win32' ? options.windowsJob : undefined;
  let undoLaunch: (() => void) | undefined;
  let windows: ReturnType<typeof prepareWindowsLaunch> | undefined, observerPid: number | undefined;
  if (process.platform === 'win32') {
    try {
      windows = prepareWindowsLaunch(executable, args, cwd, env, proof);
      // The observer cannot create an AGY process, so preparation failures here have not armed the lease.
      if (proof) observerPid = await startWindowsJobObserver(windows.launcher, proof);
    } catch (error) { return { stdout: '', stderr: '', exitCode: null, error: 'JOB_LAUNCHER_FAILED: ' + String(error), stopped: true }; }
    if (options.signal?.aborted) return { stdout: '', stderr: '', exitCode: null, error: 'CANCELLED', stopped: true };
    // Persist the possibility of execution BEFORE starting the launcher; a crash after spawn
    // but before recording its PID cannot leave a claim that nothing ever ran.
    try { undoLaunch = proof?.beforeLaunch(); }
    catch (error) { return { stdout: '', stderr: '', exitCode: null, error: 'LEASE_START_FAILED: ' + String(error), stopped: true }; }
  }
  return new Promise(resolve => {
    function notCreated(error: unknown): ProcessResult {
      try { undoLaunch?.(); }
      catch (failure) {
        return { stdout: '', stderr: String(failure), exitCode: null, error: 'PROCESS_TERMINATION_UNCONFIRMED', stopped: false };
      }
      return { stdout: '', stderr: '', exitCode: null, error: 'SPAWN_FAILED: ' + String(error), stopped: true };
    }
    let child;
    try {
      child = spawn(windows?.executable ?? executable, windows?.args ?? args, {
        cwd, env: windows?.env ?? env, windowsHide: true, detached: !windows, stdio: 'pipe'
      });
    } catch (error) { resolve(notCreated(error)); return; }
    const spawnedAt = Date.now();
    if (proof) child.once('exit', () => {
      if (!hasWindowsJobReceipt(proof)) {
        try { fs.writeFileSync(proof.file + '.stop', proof.token, { mode: 0o600 }); }
        catch { /* A missing receipt cannot allow the workspace to be reclaimed. */ }
      }
    });
    let createdAt: string | undefined;
    let stdout = '', stderr = '', error: string | undefined, settled = false;
    const stdoutDecoder = new StringDecoder('utf8'), stderrDecoder = new StringDecoder('utf8');
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    let stopping: Promise<boolean> | undefined;

    const finish = (exitCode: number | null, stopped: boolean) => {
      if (settled) return; settled = true;
      clearTimeout(timer); clearTimeout(stopTimer); options.signal?.removeEventListener('abort', abort);
      resolve({ stdout, stderr, exitCode, error, stopped });
    };

    const stop = (reason: string) => {
      error ??= reason;
      if (!stopping) {
        // POSIX 的 SIGTERM 宽限期计入停止期限，避免宽限期未到就判定停止未确认。
        stopTimer = setTimeout(() => { error = 'PROCESS_TERMINATION_UNCONFIRMED'; finish(null, false); },
          10000 + (process.platform === 'win32' ? 0 : POSIX_TERM_GRACE_MS));
        stopping = (async () => {
          if (child.pid === undefined) return false;
          if (process.platform === 'win32' && !createdAt) {
            // ChildProcess 持有原实例句柄；没有创建标识时不按裸 PID 杀树。
            child.kill('SIGKILL');
            return identityState(child.pid) === 'EXITED';
          }
          return (await killProcessTree(child.pid, createdAt, jobToken, { onDiagnostic: message => {
            if (!settled) {
              stderr = (stderr + '\nAGY_MCP_STOP_DIAGNOSTIC: ' + message).slice(-8192);
              if (/^[\uDC00-\uDFFF]/.test(stderr)) stderr = stderr.slice(1);
            }
          } })).verifiedTerminated;
        })().catch(() => { error = 'PROCESS_TERMINATION_UNCONFIRMED'; return false; });
      }
    };

    const abort = () => stop(typeof options.signal?.reason === 'string' ? options.signal.reason : 'CANCELLED');

    const append = (stream: 'stdout' | 'stderr', buffer: Buffer) => {
      if (settled) return;
      if (stream === 'stdout') {
        try { options.onStdoutChunk?.(buffer); }
        catch (error) { stop('CLI_STREAM_ERROR: ' + (error instanceof Error ? error.message : String(error))); }
        // 流模式由事件解析器直接解码，不保留第二份文本。
        if (!options.streamingOutput) {
          const remaining = 5 * 1024 * 1024 - stdout.length, text = stdoutDecoder.write(buffer);
          stdout += text.slice(0, remaining);
          if (text.length > remaining) stop('OUTPUT_LIMIT_EXCEEDED');
        }
      } else {
        const combined = stderr + stderrDecoder.write(buffer);
        if (combined.includes('AGY_MCP_JOB_FAILURE:')) error = 'PROCESS_TERMINATION_UNCONFIRMED';
        stderr = combined.slice(-8192);
        if (/^[\uDC00-\uDFFF]/.test(stderr)) stderr = stderr.slice(1);
      }
      try { options.onOutput?.(); } catch (error) { stop(trackingFailure(error)); }
    };

    child.stdout.on('data', c => append('stdout', c));
    child.stderr.on('data', c => append('stderr', c));
    child.on('error', e => {
      if (settled) return;
      // 仅在创建明确报错且从未获得 PID 时撤销登记，不能因缺少 PID 忽略输出或关闭事件。
      if (child.pid === undefined) {
        const failure = notCreated(e);
        error = failure.error; stderr = failure.stderr;
        finish(null, failure.stopped);
      } else error = `SPAWN_FAILED: ${e.message}`;
    });

    child.on('close', async code => {
      if (settled) return;
      let verified = stopping ? await stopping : error !== 'PROCESS_TERMINATION_UNCONFIRMED';
      if (proof) {
        const until = Date.now() + 4000;
        while (!hasWindowsJobReceipt(proof) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 50));
        verified = hasWindowsJobReceipt(proof);
        if (verified && error === 'PROCESS_TERMINATION_UNCONFIRMED') error = 'JOB_LAUNCHER_FAILED';
        // This optional drain is only for the auxiliary observer's file handles; its PID does not authorize release.
        if (verified && observerPid) {
          const drainBy = Date.now() + 1500;
          while (pidExists(observerPid) && Date.now() < drainBy) await new Promise(resolve => setTimeout(resolve, 25));
        }
      } else if (!windows && child.pid && !(await killProcessTree(child.pid, undefined, jobToken)).verifiedTerminated) verified = false;
      if (!verified) error = 'PROCESS_TERMINATION_UNCONFIRMED';
      else if (child.pid) {
        try { options.onExit?.(child.pid); } catch (failure) { error ??= trackingFailure(failure); }
      }
      finish(code, verified);
    });

    if (child.pid) {
      createdAt = captureCreatedAt(child.pid);
      // 不登记在本次 spawn 返回以后才创建的同号进程。
      if (createdAt && BigInt(createdAt) / 10000n - 11644473600000n > BigInt(spawnedAt + 1)) createdAt = undefined;
      try { options.onSpawn?.(child.pid, createdAt); }
      catch (error) { stop(trackingFailure(error)); }
    }

    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
    if ((options.timeoutMs ?? 0) > 0) timer = setTimeout(() => stop('TIMEOUT'), options.timeoutMs);
    child.stdin.end();
  });
}
