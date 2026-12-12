import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ComputeTarget } from "../types.ts";
import type {
  BackgroundSpawnResult,
  BackgroundSpawnSpec,
  ExecOptions,
  ExecResult,
  RemoteTransport,
} from "./types.ts";

export interface RecordedExecCall {
  targetId: string;
  sshAlias: string;
  command: string;
  options?: ExecOptions;
}

export type ExecHandler = (
  target: ComputeTarget,
  command: string,
  options?: ExecOptions,
) => ExecResult | Promise<ExecResult>;

/**
 * Deterministic in-memory/temp-fs RemoteTransport adapter for offline automated unit tests
 * and local Windows UI verification without touching real RTX 5090 GPUs.
 */
export class FakeTransportAdapter implements RemoteTransport {
  readonly execCalls: RecordedExecCall[] = [];
  readonly backgroundSpawns: Array<{ targetId: string; spec: BackgroundSpawnSpec; pid: number }> = [];
  readonly uploadedFiles = new Map<string, Buffer>();
  readonly remoteFiles = new Map<string, Buffer>();
  readonly killedPids: number[] = [];
  private nextPid = 41000;
  private readonly handlers: Array<{ match: RegExp | ((cmd: string) => boolean); handler: ExecHandler }> = [];
  private defaultHandler: ExecHandler = () => ({ exitCode: 0, stdout: "", stderr: "" });

  setDefaultHandler(handler: ExecHandler): void {
    this.defaultHandler = handler;
  }

  onCommand(match: RegExp | ((cmd: string) => boolean), handler: ExecHandler): void {
    this.handlers.push({ match, handler });
  }

  seedRemoteFile(remotePath: string, content: string | Buffer): void {
    this.remoteFiles.set(remotePath, typeof content === "string" ? Buffer.from(content, "utf8") : content);
  }

  async exec(target: ComputeTarget, command: string, options?: ExecOptions): Promise<ExecResult> {
    this.execCalls.push({ targetId: target.id, sshAlias: target.sshAlias, command, options });

    // Track kill commands so tests can verify exact PID cancellation guardrails.
    const killMatch = command.match(/\bkill\s+(?:-[A-Z0-9]+\s+)?(\d+)\b/);
    if (killMatch) {
      this.killedPids.push(Number.parseInt(killMatch[1], 10));
    }

    for (const entry of this.handlers) {
      const matched = typeof entry.match === "function" ? entry.match(command) : entry.match.test(command);
      if (matched) {
        return entry.handler(target, command, options);
      }
    }
    return this.defaultHandler(target, command, options);
  }

  async spawnBackground(target: ComputeTarget, spec: BackgroundSpawnSpec): Promise<BackgroundSpawnResult> {
    const pid = this.nextPid++;
    this.backgroundSpawns.push({ targetId: target.id, spec, pid });
    this.seedRemoteFile(spec.pidFile, `${pid}\n`);
    return { pid, tmuxSession: spec.tmuxSession };
  }

  async upload(_target: ComputeTarget, localPath: string, remotePath: string): Promise<void> {
    const buf = readFileSync(localPath);
    this.uploadedFiles.set(remotePath, buf);
    this.remoteFiles.set(remotePath, buf);
  }

  async download(_target: ComputeTarget, remotePath: string, localPath: string): Promise<void> {
    const buf = this.remoteFiles.get(remotePath);
    if (!buf) {
      if (existsSync(remotePath)) {
        mkdirSync(dirname(localPath), { recursive: true });
        copyFileSync(remotePath, localPath);
        return;
      }
      throw new Error(`Fake remote file not found: ${remotePath}`);
    }
    mkdirSync(dirname(localPath), { recursive: true });
    writeFileSync(localPath, buf);
  }

  async close(): Promise<void> {
    // no-op
  }

  getRemoteText(remotePath: string): string | undefined {
    const buf = this.remoteFiles.get(remotePath);
    return buf ? buf.toString("utf8") : undefined;
  }

  writeRemoteRelative(root: string, rel: string, content: string | Buffer): string {
    const p = join(root, rel).replace(/\\/g, "/");
    this.seedRemoteFile(p, content);
    return p;
  }
}
