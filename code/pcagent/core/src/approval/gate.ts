import { randomUUID } from "node:crypto";
import type { ApprovalRequest, ApprovalStatus } from "../types.ts";

export type ApprovalMode = "auto" | "ask";

interface PendingEntry {
  request: ApprovalRequest;
  resolve: (decision: ApprovalRequest) => void;
  timer?: NodeJS.Timeout;
}

export type ApprovalListener = (requests: ApprovalRequest[]) => void;

const HIGH_RISK_PATTERNS = [
  /\bkillall\b/i,
  /\bpkill\s+-[a-zA-Z0-9]*f\b/i,
  /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f\s+\/(?:\s|$)/,
  /\bshutdown\b|\breboot\b|\bmkfs\b/i,
];

/**
 * Detect destructive commands that should always require explicit human approval even in `auto` mode.
 */
export function isHighRiskRemoteCommand(command: string): boolean {
  return HIGH_RISK_PATTERNS.some((re) => re.test(command));
}

/**
 * Execution approval gate for `ssh_exec`.
 * - `auto` mode (default, Pi Auto behavior): executes normal commands immediately and logs them to history;
 *   only escalates high-risk destructive commands (e.g. `killall`, `pkill -f`, `rm -rf /`) for human approval.
 * - `ask` mode: blocks every command until explicitly approved or rejected in the UI.
 */
export class ApprovalGate {
  private readonly pending = new Map<string, PendingEntry>();
  private readonly history: ApprovalRequest[] = [];
  private readonly listeners = new Set<ApprovalListener>();
  private readonly defaultTimeoutMs: number;
  private mode: ApprovalMode;

  constructor(options: { defaultTimeoutMs?: number; defaultMode?: ApprovalMode } = {}) {
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 10 * 60 * 1000;
    this.mode = options.defaultMode ?? "auto";
  }

  getMode(): ApprovalMode {
    return this.mode;
  }

  setMode(next: ApprovalMode): ApprovalMode {
    this.mode = next;
    this.notify();
    return this.mode;
  }

  requestApproval(input: {
    targetId: string;
    sshAlias: string;
    cwd: string;
    command: string;
    reason: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<ApprovalRequest> {
    const id = `appr_${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const request: ApprovalRequest = {
      id,
      targetId: input.targetId,
      sshAlias: input.sshAlias,
      cwd: input.cwd,
      command: input.command,
      reason: input.reason,
      createdAt: now,
      status: "pending",
    };

    if (this.mode === "auto" && !isHighRiskRemoteCommand(input.command)) {
      const autoApproved: ApprovalRequest = {
        ...request,
        status: "approved",
        decidedAt: now,
        decisionNote: "Auto-approved (Pi Auto mode)",
      };
      this.history.push(autoApproved);
      if (this.history.length > 200) this.history.splice(0, this.history.length - 200);
      this.notify();
      return Promise.resolve(autoApproved);
    }

    const timeoutMs = input.timeoutMs ?? this.defaultTimeoutMs;
    return new Promise<ApprovalRequest>((resolve) => {
      const entry: PendingEntry = { request, resolve };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.settle(id, "timed_out", "Approval request timed out");
        }, timeoutMs);
        entry.timer.unref?.();
      }
      if (input.signal) {
        if (input.signal.aborted) {
          const aborted: ApprovalRequest = {
            ...request,
            status: "rejected",
            decidedAt: new Date().toISOString(),
            decisionNote: "Aborted",
          };
          this.history.push(aborted);
          resolve(aborted);
          return;
        }
        input.signal.addEventListener(
          "abort",
          () => this.settle(id, "rejected", "Cancelled by caller"),
          { once: true },
        );
      }
      this.pending.set(id, entry);
      this.notify();
    });
  }

  approve(id: string, note?: string): ApprovalRequest | null {
    return this.settle(id, "approved", note);
  }

  reject(id: string, note?: string): ApprovalRequest | null {
    return this.settle(id, "rejected", note ?? "Rejected by user");
  }

  listPending(): ApprovalRequest[] {
    return [...this.pending.values()].map((entry) => ({ ...entry.request }));
  }

  listRecent(limit = 30): ApprovalRequest[] {
    return [
      ...this.listPending(),
      ...this.history.slice(-limit).reverse().map((r) => ({ ...r })),
    ];
  }

  subscribe(listener: ApprovalListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private settle(id: string, status: Exclude<ApprovalStatus, "pending">, note?: string): ApprovalRequest | null {
    const entry = this.pending.get(id);
    if (!entry) return null;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    const settled: ApprovalRequest = {
      ...entry.request,
      status,
      decidedAt: new Date().toISOString(),
      ...(note ? { decisionNote: note } : {}),
    };
    this.history.push(settled);
    if (this.history.length > 200) this.history.splice(0, this.history.length - 200);
    entry.resolve(settled);
    this.notify();
    return settled;
  }

  private notify(): void {
    const snapshot = this.listPending();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // ignore subscriber errors
      }
    }
  }
}
