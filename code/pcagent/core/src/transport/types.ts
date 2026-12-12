import type { ComputeTarget } from "../types.ts";

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface BackgroundSpawnSpec {
  cwd: string;
  command: string;
  env?: Record<string, string>;
  logPath: string;
  pidFile: string;
  exitCodeFile: string;
  tmuxSession?: string;
}

export interface BackgroundSpawnResult {
  pid: number;
  tmuxSession?: string;
}

export interface RemoteTransport {
  exec(target: ComputeTarget, command: string, options?: ExecOptions): Promise<ExecResult>;
  spawnBackground(target: ComputeTarget, spec: BackgroundSpawnSpec): Promise<BackgroundSpawnResult>;
  upload(target: ComputeTarget, localPath: string, remotePath: string): Promise<void>;
  download(target: ComputeTarget, remotePath: string, localPath: string): Promise<void>;
  close?(targetId?: string): Promise<void>;
}
