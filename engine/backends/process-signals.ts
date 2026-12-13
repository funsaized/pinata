import { watch, type FSWatcher } from "node:fs";
import { z } from "zod";
import { identitySchema, revisionSchema } from "../contracts/common.ts";
import {
  activityLimit,
  activityTail,
  progressObservationSchema,
  type BackendObservation,
  type WorkerProgress,
} from "../contracts/backend.ts";
import { ControlClient } from "./supervision/client.ts";
import type { RelayMessage, SupervisorIdentity } from "./supervision/contracts.ts";

const activitySchema = z.strictObject({
  source: identitySchema,
  ordinal: revisionSchema,
  offset: revisionSchema,
  text: z.string().max(activityLimit),
});
type Activity = z.infer<typeof activitySchema>;

export type TransportSignals = {
  readonly version: number;
  notify(): void;
  wake(): void;
  wait(version: number, signal?: AbortSignal): Promise<void>;
};

// Files remain authoritative. A disconnected or older guardian only increases
// discovery latency; reconciliation still reads every durable ordinal in order.
export class ProcessSignals implements TransportSignals {
  private readonly identity: SupervisorIdentity;
  private readonly topic: string;
  private readonly topics: string[];
  private readonly waiters = new Set<() => void>();
  private readonly pending = new Map<string, RelayMessage["value"]>();
  private readonly watcher?: FSWatcher;
  private watchError?: Error;
  private client?: ControlClient;
  private connecting?: Promise<void>;
  private sending?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private retryAt = 0;
  private closed = false;
  private revision = 0;
  private display?: Activity;
  private latestProgress?: WorkerProgress;
  private text = "";
  private offset = 0;
  private failure?: Error;

  constructor(identity: SupervisorIdentity, side: "worker" | "coordinator", incoming?: string) {
    this.identity = identity;
    this.topic = side;
    this.topics = side === "worker" ? ["coordinator"] : ["worker", "activity", "progress"];
    if (!incoming) return;
    // A relay can miss a wake in either direction. A filename is only a
    // hint to retry the next durable ordinal, never evidence of delivery.
    try {
      const watcher = watch(incoming, { persistent: false }, (_kind, name) => {
        if (!name || name.endsWith(".json")) this.wake();
      });
      this.watcher = watcher;
      watcher.on("error", (error) => {
        this.watchError = error;
        watcher.close();
      });
    } catch (error) {
      // An older run can lack the directory. Both relay and polling work
      // even if the filesystem or host cannot provide a watch.
      this.watchError = error instanceof Error ? error : new Error(String(error));
    }
  }

  get version(): number {
    return this.revision;
  }

  get activity(): Activity | undefined {
    return this.display ? { ...this.display } : undefined;
  }

  get progress(): WorkerProgress | undefined {
    return this.latestProgress;
  }

  get diagnostic(): string | undefined {
    return (this.failure ?? this.watchError)?.message;
  }

  connect(): Promise<void> {
    if (this.closed || (this.client && !this.client.disconnected)) return Promise.resolve();
    if (this.connecting) return this.connecting;
    if (performance.now() < this.retryAt) return Promise.resolve();
    const operation = (async () => {
      let client: ControlClient | undefined;
      try {
        client = await ControlClient.open(
          this.identity,
          () => {},
          (message) => {
            if (this.closed) return;
            if (message.topic === "progress") {
              const progress = progressObservationSchema.parse(message.value);
              if (progress.ordinal > (this.latestProgress?.ordinal ?? -1))
                this.latestProgress = progress;
            } else if (message.topic === "activity") {
              const activity = activitySchema.parse(message.value);
              if (
                !this.display ||
                activity.source !== this.display.source ||
                activity.ordinal > this.display.ordinal
              )
                this.display = activity;
            }
            this.wake();
          },
        );
        if (this.closed) {
          client.close();
          return;
        }
        this.client = client;
        await client.request({ action: "subscribe", topics: this.topics });
        this.failure = undefined;
        void client.closed.then(() => this.wake());
        this.schedule();
      } catch (error) {
        client?.close();
        this.failure = error instanceof Error ? error : new Error(String(error));
        this.retryAt = performance.now() + 1000;
      }
    })();
    this.connecting = operation.finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  wake(): void {
    if (this.closed) return;
    this.revision++;
    for (const resolve of this.waiters) resolve();
  }

  notify(): void {
    this.pending.set(this.topic, null);
    this.schedule();
  }

  publishActivity(observation: Extract<BackendObservation, { kind: "activity" }>): void {
    this.offset += observation.text.length;
    this.text = activityTail(this.text, observation.text);
    this.pending.set("activity", {
      source: observation.source,
      ordinal: observation.ordinal,
      offset: this.offset,
      text: this.text,
    });
    this.schedule();
  }

  publishProgress(progress: WorkerProgress): void {
    this.pending.set("progress", progress);
    this.schedule();
  }

  private schedule(): void {
    if (this.closed || this.sending || !this.pending.size || performance.now() < this.retryAt)
      return;
    // Durable commands and replies are ready to read. Wake the other end
    // without flushing a display update early or resetting its timer.
    if (this.pending.has(this.topic)) void this.send("hint");
    if (this.timer || !(this.pending.has("activity") || this.pending.has("progress"))) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, 16);
    this.timer.unref();
  }

  flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    return this.send("all");
  }

  private send(scope: "hint" | "all"): Promise<void> {
    if (this.closed) return Promise.resolve();
    // A final flush must drain snapshots queued during a hint, even when
    // the caller closes the connection immediately after awaiting it.
    const operation = (this.sending ?? Promise.resolve()).then(async () => {
      await this.connect();
      if (!this.client || this.client.disconnected || this.closed) return;
      const client = this.client;
      const entries = [...this.pending].filter(
        ([topic]) => scope === "all" || topic === this.topic,
      );
      for (const [topic] of entries) this.pending.delete(topic);
      try {
        for (const [topic, value] of entries)
          await client.request({ action: "relay", topic, value });
      } catch (error) {
        this.failure = error instanceof Error ? error : new Error(String(error));
        this.retryAt = performance.now() + 1000;
        client.close();
        // Keep only the newest snapshot/hint per topic for the next connection.
        for (const [topic, value] of entries)
          if (!this.pending.has(topic)) this.pending.set(topic, value);
      }
    });
    this.sending = operation;
    return operation.finally(() => {
      if (this.sending !== operation) return;
      this.sending = undefined;
      this.schedule();
    });
  }

  wait(version: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    void this.connect();
    if (this.closed || version !== this.revision) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.waiters.delete(finish);
        signal?.removeEventListener("abort", abort);
      };
      const finish = () => {
        cleanup();
        resolve();
      };
      const abort = () => {
        cleanup();
        reject(signal?.reason);
      };
      const timer = setTimeout(finish, 1000);
      this.waiters.add(finish);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  close(): void {
    if (this.closed) return;
    this.wake();
    this.closed = true;
    this.watcher?.close();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
    this.client?.close();
  }
}
