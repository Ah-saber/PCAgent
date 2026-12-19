import { randomUUID } from "node:crypto";
import type { StudioObjectEdit, WorkbenchCommandEvent } from "../types.ts";

export type EmitWorkbenchCommandInput = Omit<WorkbenchCommandEvent, "seq" | "timestamp">;

export type WorkbenchEventListener = (event: WorkbenchCommandEvent) => void;

/**
 * In-process pub/sub command bus allowing Pi agent tools and RunManager lifecycle hooks
 * to drive the embedded PCAgent Web Workbench in real time over SSE (`/api/pcagent/events`).
 */
export class WorkbenchEventBus {
  private seq = 0;
  private readonly history: WorkbenchCommandEvent[] = [];
  private readonly maxHistory: number;
  private readonly listeners = new Set<WorkbenchEventListener>();
  private readonly pendingEdits = new Map<string, (error?: string) => void>();

  constructor(maxHistory = 100) {
    this.maxHistory = maxHistory;
  }

  emit(input: EmitWorkbenchCommandInput): WorkbenchCommandEvent {
    const event: WorkbenchCommandEvent = {
      seq: ++this.seq,
      timestamp: new Date().toISOString(),
      ...input,
    };
    // Live viewport edits and medical view updates should not replay on SSE reconnect and override user navigation.
    if (!event.sceneEdit && !event.medicalView) this.history.push(event);
    if (this.history.length > this.maxHistory) {
      this.history.shift();
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // never let a single broken SSE subscriber block other listeners
      }
    }
    return event;
  }

  requestSceneEdit(edits: StudioObjectEdit[]): Promise<void> {
    const id = randomUUID();
    const timeout = 12_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.finishSceneEdit(id, "视口未确认修改。请检查当前场景并重新选中对象。"), timeout);
      this.pendingEdits.set(id, (error) => {
        clearTimeout(timer);
        if (error) reject(new Error(error));
        else resolve();
      });
      this.emit({ action: "edit_scene", sceneEdit: { id, edits, expiresAt: Date.now() + timeout } });
    });
  }

  finishSceneEdit(id: string, error?: string): boolean {
    const finish = this.pendingEdits.get(id);
    if (!finish) return false;
    this.pendingEdits.delete(id);
    finish(error);
    return true;
  }

  subscribe(listener: WorkbenchEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getRecent(afterSeq = 0): WorkbenchCommandEvent[] {
    return this.history.filter((e) => e.seq > afterSeq);
  }

  getLatestSeq(): number {
    return this.seq;
  }
}
