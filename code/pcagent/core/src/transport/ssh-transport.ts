import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, posix } from "node:path";
import type { ComputeTarget } from "../types.ts";
import { resolveTargetSshConnection } from "../config/targets.ts";
import type {
  BackgroundSpawnResult,
  BackgroundSpawnSpec,
  ExecOptions,
  ExecResult,
  RemoteTransport,
} from "./types.ts";

/**
 * Quote a single argument safely for POSIX sh / bash without invoking local shell interpolation.
 */
export function shellQuotePosix(value: string): string {
  if (value.length === 0) return "''";
  return `'${value.replace(/'/g, `'\"'\"'`)}'`;
}

/**
 * Build a deterministic POSIX bash command that respects cwd, explicit env vars, and non-interactive PATH.
 */
export function buildRemoteShellCommand(
  command: string,
  options: { cwd?: string; env?: Record<string, string>; condaBin?: string } = {},
): string {
  const parts: string[] = [];
  if (options.condaBin) {
    const condaDir = posix.dirname(options.condaBin);
    parts.push(`export PATH=${shellQuotePosix(condaDir)}:"$PATH"`);
  }
  if (options.env) {
    for (const [key, val] of Object.entries(options.env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        throw new Error(`Invalid environment variable name: ${key}`);
      }
      parts.push(`export ${key}=${shellQuotePosix(val)}`);
    }
  }
  if (options.cwd) {
    parts.push(`cd ${shellQuotePosix(options.cwd)}`);
  }
  parts.push(command);
  return parts.join(" && ");
}

/**
 * Build discrete argv for OpenSSH `ssh` so aliases containing `#` (e.g. `benzhuang_5090#gpu`)
 * are passed directly to the OS executable without shell comment truncation.
 */
export function buildOpenSshExecArgs(target: ComputeTarget, remoteCommand: string): string[] {
  return [
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=15",
    "-o",
    "ServerAliveInterval=30",
    "-o",
    "ServerAliveCountMax=3",
    "--",
    target.sshAlias,
    `bash -lc ${shellQuotePosix(remoteCommand)}`,
  ];
}

export function buildOpenScpUploadArgs(target: ComputeTarget, localPath: string, remotePath: string): string[] {
  return [
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=15",
    "--",
    localPath,
    `${target.sshAlias}:${remotePath}`,
  ];
}

export function buildOpenScpDownloadArgs(target: ComputeTarget, remotePath: string, localPath: string): string[] {
  return [
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=15",
    "--",
    `${target.sshAlias}:${remotePath}`,
    localPath,
  ];
}

/**
 * Build the remote background launcher command.
 * Uses named tmux session when tmux is available, falling back to setsid/nohup,
 * and ALWAYS writes the exact child PID and exit code to deterministic files.
 */
export function buildBackgroundLaunchCommand(spec: BackgroundSpawnSpec): string {
  const envExports = Object.entries(spec.env ?? {})
    .map(([k, v]) => `export ${k}=${shellQuotePosix(v)}`)
    .join("; ");
  const inner = [
    envExports,
    `cd ${shellQuotePosix(spec.cwd)}`,
    `echo $$ > ${shellQuotePosix(spec.pidFile)}`,
    `(${spec.command}) >> ${shellQuotePosix(spec.logPath)} 2>&1`,
    `rc=$?`,
    `echo "$rc" > ${shellQuotePosix(spec.exitCodeFile)}`,
    `exit "$rc"`,
  ]
    .filter(Boolean)
    .join("; ");

  const mkdirLog = `mkdir -p ${shellQuotePosix(posix.dirname(spec.logPath))} ${shellQuotePosix(posix.dirname(spec.pidFile))}`;
  const rmOld = `rm -f ${shellQuotePosix(spec.pidFile)} ${shellQuotePosix(spec.exitCodeFile)}`;

  // A trailing `&` must never be followed by `;` or `&&`, so the nohup form is
  // always wrapped in a subshell `( ... & )` before being embedded into a
  // compound command (otherwise bash reports `未预期的记号 ";"`).
  const nohupFallback = `( nohup bash -lc ${shellQuotePosix(inner)} >/dev/null 2>&1 < /dev/null & )`;

  if (spec.tmuxSession) {
    const tmuxCmd = `tmux new-session -d -s ${shellQuotePosix(spec.tmuxSession)} ${shellQuotePosix(`bash -lc ${shellQuotePosix(inner)}`)}`;
    return [
      mkdirLog,
      rmOld,
      `if command -v tmux >/dev/null 2>&1; then ${tmuxCmd}; else ${nohupFallback}; fi`,
      `for i in $(seq 1 50); do [ -s ${shellQuotePosix(spec.pidFile)} ] && break; sleep 0.1; done`,
      `cat ${shellQuotePosix(spec.pidFile)}`,
    ].join(" && ");
  }

  return [
    mkdirLog,
    rmOld,
    nohupFallback,
    `for i in $(seq 1 50); do [ -s ${shellQuotePosix(spec.pidFile)} ] && break; sleep 0.1; done`,
    `cat ${shellQuotePosix(spec.pidFile)}`,
  ].join(" && ");
}

interface PooledSsh2Session {
  // Typed loosely so @pcagent/core does not fail typecheck if ssh2 is optional at build time.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sftp?: any;
  ready: boolean;
}

export interface SshTransportOptions {
  /** Prefer ssh2 persistent connection pool when private key is readable; fallback to OpenSSH CLI. */
  preferPersistentPool?: boolean;
  sshBinary?: string;
  scpBinary?: string;
  defaultTimeoutMs?: number;
}

/**
 * Production SSH transport:
 * 1. Keeps persistent SSH + SFTP sessions per ComputeTarget via `ssh2` when available (fast polling, no handshake churn).
 * 2. Transparently reconnects on dropped connections, or falls back to local OpenSSH (`ssh`/`scp`) with safe discrete argv
 *    so aliases with `#` (e.g. `benzhuang_5090#gpu`) work reliably on Windows without shell parsing bugs.
 */
export class SshTransportAdapter implements RemoteTransport {
  private readonly pool = new Map<string, PooledSsh2Session>();
  private readonly preferPersistentPool: boolean;
  private readonly sshBinary: string;
  private readonly scpBinary: string;
  private readonly defaultTimeoutMs: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private ssh2Module: any | null | undefined;

  constructor(options: SshTransportOptions = {}) {
    this.preferPersistentPool = options.preferPersistentPool ?? true;
    this.sshBinary = options.sshBinary ?? "ssh";
    this.scpBinary = options.scpBinary ?? "scp";
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 120_000;
  }

  async exec(target: ComputeTarget, command: string, options: ExecOptions = {}): Promise<ExecResult> {
    const wrapped = buildRemoteShellCommand(command, {
      cwd: options.cwd,
      env: options.env,
      condaBin: target.condaBin,
    });
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;

    const pooled = await this.tryGetPooledSession(target);
    if (pooled) {
      try {
        return await this.execOverSsh2(pooled, wrapped, timeoutMs, options.signal);
      } catch (err) {
        this.dropPoolEntry(target.id);
        // Retry once with a fresh persistent connection before falling back to OpenSSH CLI.
        const retryPooled = await this.tryGetPooledSession(target);
        if (retryPooled) {
          try {
            return await this.execOverSsh2(retryPooled, wrapped, timeoutMs, options.signal);
          } catch {
            this.dropPoolEntry(target.id);
          }
        }
        // Fallback to native OpenSSH binary
        return this.execViaOpenSsh(target, wrapped, timeoutMs, options.signal);
      }
    }

    return this.execViaOpenSsh(target, wrapped, timeoutMs, options.signal);
  }

  async spawnBackground(target: ComputeTarget, spec: BackgroundSpawnSpec): Promise<BackgroundSpawnResult> {
    const launcher = buildBackgroundLaunchCommand(spec);
    const res = await this.exec(target, launcher, { timeoutMs: 30_000 });
    if (res.exitCode !== 0) {
      throw new Error(`Failed to spawn background job (exit ${res.exitCode}): ${res.stderr || res.stdout}`);
    }
    const pidText = res.stdout.trim().split(/\s+/).pop() ?? "";
    const pid = Number.parseInt(pidText, 10);
    if (!Number.isFinite(pid) || pid <= 0) {
      throw new Error(`Failed to capture remote PID from launcher output: ${JSON.stringify(res.stdout)}`);
    }
    return { pid, tmuxSession: spec.tmuxSession };
  }

  async upload(target: ComputeTarget, localPath: string, remotePath: string): Promise<void> {
    const remoteDir = posix.dirname(remotePath);
    await this.exec(target, `mkdir -p ${shellQuotePosix(remoteDir)}`, { timeoutMs: 15_000 });

    const pooled = await this.tryGetPooledSession(target);
    if (pooled) {
      try {
        const sftp = await this.getSftp(pooled);
        await new Promise<void>((resolve, reject) => {
          sftp.fastPut(localPath, remotePath, (err: Error | null) => (err ? reject(err) : resolve()));
        });
        return;
      } catch {
        this.dropPoolEntry(target.id);
      }
    }

    const args = buildOpenScpUploadArgs(target, localPath, remotePath);
    const res = await runChildProcess(this.scpBinary, args, 300_000);
    if (res.exitCode !== 0) {
      throw new Error(`SCP upload failed (${localPath} -> ${remotePath}): ${res.stderr || res.stdout}`);
    }
  }

  async download(target: ComputeTarget, remotePath: string, localPath: string): Promise<void> {
    mkdirSync(dirname(localPath), { recursive: true });

    const pooled = await this.tryGetPooledSession(target);
    if (pooled) {
      try {
        const sftp = await this.getSftp(pooled);
        await new Promise<void>((resolve, reject) => {
          sftp.fastGet(remotePath, localPath, (err: Error | null) => (err ? reject(err) : resolve()));
        });
        return;
      } catch {
        this.dropPoolEntry(target.id);
      }
    }

    const args = buildOpenScpDownloadArgs(target, remotePath, localPath);
    const res = await runChildProcess(this.scpBinary, args, 600_000);
    if (res.exitCode !== 0) {
      throw new Error(`SCP download failed (${remotePath} -> ${localPath}): ${res.stderr || res.stdout}`);
    }
  }

  async close(targetId?: string): Promise<void> {
    if (targetId) {
      this.dropPoolEntry(targetId);
      return;
    }
    for (const id of [...this.pool.keys()]) {
      this.dropPoolEntry(id);
    }
  }

  private dropPoolEntry(targetId: string): void {
    const entry = this.pool.get(targetId);
    if (!entry) return;
    this.pool.delete(targetId);
    try {
      entry.sftp?.end?.();
    } catch {
      // ignore
    }
    try {
      entry.client?.end?.();
    } catch {
      // ignore
    }
  }

  private async loadSsh2(): Promise<unknown | null> {
    if (this.ssh2Module !== undefined) return this.ssh2Module;
    try {
      const moduleName = "ssh2";
      const mod = await import(moduleName);
      this.ssh2Module = mod;
      return mod;
    } catch {
      this.ssh2Module = null;
      return null;
    }
  }

  private async tryGetPooledSession(target: ComputeTarget): Promise<PooledSsh2Session | null> {
    if (!this.preferPersistentPool) return null;
    const existing = this.pool.get(target.id);
    if (existing?.ready) return existing;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ssh2 = (await this.loadSsh2()) as any;
    if (!ssh2?.Client) return null;

    const conn = resolveTargetSshConnection(target);
    if (!conn.identityFile || !existsSync(conn.identityFile)) return null;

    let privateKey: Buffer;
    try {
      privateKey = readFileSync(conn.identityFile);
    } catch {
      return null;
    }

    const client = new ssh2.Client();
    const session: PooledSsh2Session = { client, ready: false };

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          client.destroy();
          reject(new Error(`SSH connect timeout to ${conn.host}:${conn.port}`));
        }, 15_000);
        client
          .once("ready", () => {
            clearTimeout(timer);
            session.ready = true;
            resolve();
          })
          .once("error", (err: Error) => {
            clearTimeout(timer);
            reject(err);
          })
          .once("close", () => {
            session.ready = false;
            if (this.pool.get(target.id) === session) {
              this.pool.delete(target.id);
            }
          })
          .connect({
            host: conn.host,
            port: conn.port,
            username: conn.username,
            privateKey,
            keepaliveInterval: 15_000,
            keepaliveCountMax: 4,
            readyTimeout: 15_000,
          });
      });
      this.pool.set(target.id, session);
      return session;
    } catch {
      return null;
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async getSftp(session: PooledSsh2Session): Promise<any> {
    if (session.sftp) return session.sftp;
    const sftp = await new Promise((resolve, reject) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      session.client.sftp((err: Error | null, handle: any) => (err ? reject(err) : resolve(handle)));
    });
    session.sftp = sftp;
    return sftp;
  }

  private execOverSsh2(
    session: PooledSsh2Session,
    remoteCommand: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ExecResult> {
    return new Promise((resolve, reject) => {
      const cmd = `bash -lc ${shellQuotePosix(remoteCommand)}`;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      session.client.exec(cmd, (err: Error | null, stream: any) => {
        if (err) {
          reject(err);
          return;
        }
        let stdout = "";
        let stderr = "";
        let settled = false;
        let timedOut = false;

        const finish = (exitCode: number) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve({ exitCode, stdout, stderr, timedOut });
        };

        const onAbort = () => {
          try {
            stream.close();
          } catch {
            // ignore
          }
          finish(130);
        };
        if (signal) {
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        }

        const timer = setTimeout(() => {
          timedOut = true;
          try {
            stream.close();
          } catch {
            // ignore
          }
          finish(124);
        }, timeoutMs);

        stream.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });
        stream.stderr?.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        stream.on("close", (code: number | null) => {
          finish(code ?? 0);
        });
        stream.on("error", (streamErr: Error) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(streamErr);
          }
        });
      });
    });
  }

  private execViaOpenSsh(
    target: ComputeTarget,
    remoteCommand: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ExecResult> {
    const args = buildOpenSshExecArgs(target, remoteCommand);
    return runChildProcess(this.sshBinary, args, timeoutMs, signal);
  }
}

function runChildProcess(
  binary: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ exitCode, stdout, stderr, timedOut });
    };

    const onAbort = () => {
      child.kill();
      finish(130);
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
      finish(124);
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    child.on("close", (code) => {
      finish(code ?? 1);
    });
  });
}
