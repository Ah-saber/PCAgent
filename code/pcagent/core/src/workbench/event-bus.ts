import type { WorkbenchCommandAction, WorkbenchCommandEvent, WorkbenchTabKey } from "../types.ts";

export interface EmitWorkbenchCommandInput {
  action: WorkbenchCommandAction;
  tab?: WorkbenchTabKey;
  runId?: string;
  assetId?: string;
  filePath?: string;
  fileName?: string;
  scenePath?: string;
  objectName?: string;
  imagePath?: string;
  label?: string;
  showVideo?: boolean;
  message?: string;
}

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

  constructor(maxHistory = 100) {
    this.maxHistory = maxHistory;
  }

  emit(input: EmitWorkbenchCommandInput): WorkbenchCommandEvent {
    const event: WorkbenchCommandEvent = {
      seq: ++this.seq,
      timestamp: new Date().toISOString(),
      ...input,
    };
    this.history.push(event);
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
