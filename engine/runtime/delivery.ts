import { randomUUID } from "node:crypto";
import type { ArtifactPort } from "../contracts/backend.ts";
import {
  assignmentKey,
  DomainError,
  type ArtifactRef,
  type AssignmentRef,
} from "../contracts/common.ts";
import type { AssignmentResult, CoreState, Transition } from "../contracts/lifecycle.ts";
import type { MessageNotice } from "../contracts/messages.ts";
import type { ExecutionHost } from "./execution.ts";
import { immutable } from "./immutable.ts";

export type CompletionNotice = {
  id: string;
  ref: AssignmentRef;
  result: AssignmentResult;
  artifact: ArtifactRef;
};
export type NotificationNotice = CompletionNotice | MessageNotice;

export type NotificationPort = {
  // Retrying after a lost receipt can send the same ID again. The recipient owns
  // deduplication of that ID in its conversation, not of the rendered text.
  deduplicates: true;
  deliver(
    notice: NotificationNotice,
    context: { artifacts: ArtifactPort; signal: AbortSignal },
  ): Promise<{ status: "delivered" | "undelivered" }>;
};

export type NotificationDelivery = { id: string; state: "delivered" | "consumed" | "uncertain" };

type DeliveryHost = Pick<
  ExecutionHost,
  "transaction" | "recordAll" | "read" | "artifacts" | "assertOwner"
>;
type Claim = { notice: NotificationNotice; attemptId: string };

function intent({ notice, attemptId }: Claim): Transition {
  return { kind: "outbox_state", notificationId: notice.id, attemptId, state: "dispatch_intent" };
}

type Outbox = CoreState["outbox"];

function deliverable(record: Outbox[string]): boolean {
  return !record.acknowledgment && record.state !== "delivered" && record.state !== "consumed";
}

export class CompletionDelivery {
  // Object keys preserve the journal projection's ordering, including numeric
  // message IDs. Rebuild on open, then touch only the changed notice.
  private readonly outstanding: Record<string, true> = Object.create(null);
  private readonly host: DeliveryHost;
  private readonly port: NotificationPort;
  private readonly inFlight = new Set<string>();
  private readonly claims = new Set<Promise<unknown>>();
  private readonly pending = new Set<Promise<NotificationDelivery>>();
  private controller?: AbortController = new AbortController();

  constructor(host: DeliveryHost, port: NotificationPort, outbox: Outbox) {
    this.host = host;
    this.port = port;
    if (port.deduplicates !== true)
      throw new DomainError(
        "capability_denied",
        "Completion transport must deduplicate stable notification IDs",
      );
    for (const [id, record] of Object.entries(outbox))
      if (deliverable(record)) this.outstanding[id] = true;
  }

  committed(transition: Transition, outbox: Outbox): void {
    let id: string;
    if (transition.kind === "message_sent" && transition.message.to === "coordinator")
      id = transition.message.id;
    else if (
      transition.kind === "settled" ||
      transition.kind === "notification_acknowledged" ||
      transition.kind === "outbox_state"
    )
      id = transition.notificationId;
    else return;
    if (deliverable(outbox[id])) this.outstanding[id] = true;
    else delete this.outstanding[id];
  }

  private notice(state: CoreState, id: string): NotificationNotice | undefined {
    if (!Object.hasOwn(state.outbox, id))
      throw new DomainError("invalid_input", "Unknown notification", "notificationId");
    const record = state.outbox[id];
    const latest = record.attempts.at(-1);
    if (!deliverable(record) || (latest && this.inFlight.has(latest.id))) return;

    if ("messageId" in record) {
      const message = state.messages[record.messageId];
      if (!message)
        throw new DomainError("context_unavailable", `Worker message is missing: ${id}`);
      return {
        kind: "message",
        id,
        ref: record.ref,
        text: message.text,
        ...(message.decision ? { decision: message.decision } : {}),
      };
    }
    const result = state.results[assignmentKey(record.ref)];
    if (!result)
      throw new DomainError("context_unavailable", `Completion result is missing: ${id}`);
    return { id, ref: record.ref, result: result.result, artifact: record.result };
  }

  private async claimAdjacent(id: string): Promise<Claim[]> {
    // The writer can stage adjacent intents and replay plans after a conflict.
    // A duplicate sees this attempt only if that intent is in its projection.
    const attemptId = randomUUID();
    this.inFlight.add(attemptId);
    let claim: Claim | undefined;
    try {
      await this.host.recordAll((state) => {
        const notice = this.notice(state, id);
        claim = notice && { notice, attemptId };
        return claim ? [intent(claim)] : [];
      });
    } catch (error) {
      this.inFlight.delete(attemptId);
      throw error;
    }
    if (claim) return [claim];
    this.inFlight.delete(attemptId);
    return [];
  }

  private claimBatch(notificationId?: string): Promise<Claim[]> {
    return this.host.transaction(async (transaction) => {
      const state = transaction.state();
      const claimed: Claim[] = [];
      const ids = notificationId === undefined ? Object.keys(this.outstanding) : [notificationId];
      for (const id of ids) {
        const notice = this.notice(state, id);
        if (notice) claimed.push({ notice, attemptId: randomUUID() });
      }
      // Keep every intent durable before the first send. Bound staged
      // projections when attaching to a long offline run.
      for (let i = 0; i < claimed.length; i += 128)
        await transaction.commitAll(claimed.slice(i, i + 128).map(intent));
      for (const { attemptId } of claimed) this.inFlight.add(attemptId);
      return claimed;
    });
  }

  async deliver(notificationId?: string): Promise<NotificationDelivery[]> {
    const signal = this.controller?.signal;
    if (!signal || signal.aborted)
      throw new DomainError("conflict", "Notification delivery is closing");
    // Give the first notice its own turn. Later callbacks can share the
    // writer's barrier without delaying that first send.
    const claim =
      notificationId === undefined || (!this.claims.size && !this.pending.size)
        ? this.claimBatch(notificationId)
        : this.claimAdjacent(notificationId);
    this.claims.add(claim);
    let notices;
    try {
      notices = await claim;
    } finally {
      this.claims.delete(claim);
    }
    const deliveries = notices.map(({ notice, attemptId }) => {
      const delivery = this.send(notice, attemptId, signal).finally(() => {
        this.inFlight.delete(attemptId);
        // Close must still observe failures while it waits for other claims.
        if (!signal.aborted) this.pending.delete(delivery);
      });
      this.pending.add(delivery);
      return delivery;
    });
    return Promise.all(deliveries);
  }

  private async send(
    notice: NotificationNotice,
    attemptId: string,
    signal: AbortSignal,
  ): Promise<NotificationDelivery> {
    let state: "delivered" | "uncertain" = "uncertain";
    try {
      await this.host.assertOwner();
      signal.throwIfAborted();
      const receipt = await this.port.deliver(immutable(notice), {
        artifacts: this.host.artifacts,
        signal,
      });
      if (receipt.status === "delivered") state = "delivered";
    } catch {
      // A transport exception cannot prove that the parent did not record it.
      // Preserve uncertainty; the stable ID makes an explicit retry deduplicable.
    }
    await this.host.recordAll((current) => {
      if (current.outbox[notice.id].state === "consumed") return [];
      return [{ kind: "outbox_state", notificationId: notice.id, attemptId, state }];
    });
    return {
      id: notice.id,
      state:
        this.host.read((current) => current.outbox[notice.id].state) === "consumed"
          ? "consumed"
          : state,
    };
  }

  async consumed(id: string, checkpoint: ArtifactRef): Promise<void> {
    await this.host.recordAll((state) => {
      const notice = Object.hasOwn(state.outbox, id) ? state.outbox[id] : undefined;
      if (!notice)
        throw new DomainError("invalid_input", "Unknown completion notification", "notificationId");
      if (notice.state === "consumed") {
        const previous = notice.attempts.at(-1)?.checkpoint;
        if (previous?.digest !== checkpoint.digest || previous.size !== checkpoint.size)
          throw new DomainError("conflict", "Notification was consumed at a different checkpoint");
        return [];
      }
      const attemptId = notice.attempts.at(-1)?.id;
      if (!attemptId)
        throw new DomainError("conflict", "Notification consumption has no delivery intent");
      return [
        {
          kind: "outbox_state",
          notificationId: id,
          attemptId,
          state: "consumed",
          checkpoint,
        },
      ];
    });
  }

  async close(): Promise<void> {
    this.controller?.abort(new Error("Runtime is closing"));
    // An abort reason can keep the closing caller alive through its stack.
    // Each accepted send has the same signal until its observation finishes.
    this.controller = undefined;
    // A durable intent can still be waiting for sync. Let its caller
    // register the observation before draining sends and releasing ownership.
    await Promise.allSettled(this.claims);
    const results = await Promise.allSettled(this.pending);
    this.pending.clear();
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }
}
