import type { Api, JsonObject, JsonValue, Model, Message } from "@earendil-works/pi-ai";
import {
  buildSessionProjection,
  parseSessionEntries,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { validateConversation } from "../agent/conversation.ts";
import { type ArtifactPort, type SessionCheckpoint } from "../contracts/backend.ts";
import { DomainError, type ArtifactRef } from "../contracts/common.ts";
import {
  conversationSeedSchema,
  seedMessageSchema,
  type ConversationSeed,
  type SeedMessage,
} from "../contracts/context.ts";
import { canonicalJson } from "../contracts/digest.ts";
import { materializeConversation } from "../storage/conversation.ts";
import { readVerifiedBytes } from "../storage/artifact-reader.ts";
import { syncDirectory, writeSynced } from "../storage/io.ts";

const privateKey =
  /^(?:api[-_]?key|access[-_]?token|refresh[-_]?token|authorization|cookie|password|secret|credentials?|delegation[-_]?token|host[-_]?token)$/i;

function redactText(text: string, secrets: readonly string[]): string {
  let redacted = text;
  for (const secret of secrets) if (secret) redacted = redacted.split(secret).join("[redacted]");
  return redacted;
}

function redact(value: JsonValue, secrets: readonly string[]): JsonValue {
  if (typeof value === "string") return redactText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redact(item, secrets));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !privateKey.test(key))
        .map(([key, item]) => [key, redact(item, secrets)]),
    );
  return value;
}

type ToolResult = Extract<SeedMessage, { role: "toolResult" }>;
type ToolPair = { name: string; result?: ToolResult | null };

function filterPairs(seed: ConversationSeed): ConversationSeed {
  const messages: SeedMessage[] = [];
  const retainedResults = new Set<SeedMessage>();
  const usedIds = new Set<string>();
  const omissions = [...seed.omissions];
  for (const [index, message] of seed.messages.entries()) {
    if (message.role === "toolResult") {
      if (retainedResults.has(message)) messages.push(message);
      else
        omissions.push({
          source: message.source,
          reason: "Tool result has no completed unique call",
        });
      continue;
    }
    if (message.role !== "assistant") {
      messages.push(message);
      continue;
    }
    // A repeated ID invalidates every call with that ID in this turn.
    // A repeated matching result also stays ambiguous, even on a third hit.
    const calls = new Map<string, ToolPair | null>();
    for (const part of message.content) {
      if (part.type === "toolCall")
        calls.set(part.id, calls.has(part.id) ? null : { name: part.name });
    }
    for (let next = index + 1; next < seed.messages.length; next++) {
      const result = seed.messages[next];
      if (result.role !== "toolResult") break;
      const call = calls.get(result.toolCallId);
      if (call && call.name === result.toolName)
        call.result = call.result === undefined ? result : null;
    }
    const content = message.content.filter((part) => {
      if (part.type !== "toolCall") return true;
      const result = calls.get(part.id)?.result;
      if (!result || usedIds.has(part.id)) {
        omissions.push({
          source: message.source,
          reason: "Tool call lacks a completed unique result",
        });
        return false;
      }
      usedIds.add(part.id);
      retainedResults.add(result);
      return true;
    });
    if (content.length) messages.push({ ...message, content });
  }
  return { ...seed, messages, omissions };
}

function validateSeed(input: unknown): ConversationSeed {
  const seed = conversationSeedSchema.parse(input);
  const filtered = filterPairs(seed);
  // Filtering only drops messages or parts. Dropping a part records an
  // omission. An already empty assistant message disappears without one.
  if (
    filtered.messages.length !== seed.messages.length ||
    filtered.omissions.length !== seed.omissions.length
  )
    throw new DomainError(
      "context_unavailable",
      "Parent conversation seed contains incomplete tool pairs",
    );
  return seed;
}

// This is a data projection of one immutable parent branch. No session is forked,
// no custom entry is imported and no tool or host capability is installed.
export async function freezeConversationSeed(options: {
  checkpoint: SessionCheckpoint;
  artifacts: ArtifactPort;
  redactValues?: readonly string[];
}): Promise<{ artifact: ArtifactRef; seed: ConversationSeed }> {
  try {
    const checkpoint = options.checkpoint;
    if (checkpoint.format !== "pi")
      throw new DomainError("context_unavailable", "Parent checkpoint format is unsupported");
    const bytes = await materializeConversation(checkpoint.artifact, options.artifacts);
    if (validateConversation(bytes).id !== checkpoint.id)
      throw new DomainError("context_unavailable", "Parent checkpoint identity changed");
    const entries = parseSessionEntries(bytes.toString("utf8")).filter(
      (entry) => entry.type !== "session",
    );
    if (!entries.some((entry) => entry.id === checkpoint.branch))
      throw new DomainError("context_unavailable", "Parent checkpoint branch is missing");
    const projection = buildSessionProjection(entries, checkpoint.branch);
    const seed: ConversationSeed = {
      schemaVersion: 1,
      source: checkpoint,
      messages: [],
      summaries: [],
      omissions: [],
    };
    const secrets = options.redactValues ?? [];
    for (const { sourceEntry, messages } of projection.entries) {
      const source = sourceEntry.id;
      if (sourceEntry.type === "compaction" || sourceEntry.type === "branch_summary") {
        if (messages.length && sourceEntry.summary) {
          seed.summaries.push({ source, kind: sourceEntry.type });
          seed.messages.push({
            role: "user",
            source,
            content: [{ type: "text", text: redactText(sourceEntry.summary, secrets) }],
          });
        }
        continue;
      }
      if (sourceEntry.type !== "message") {
        seed.omissions.push({ source, reason: `Host entry ${sourceEntry.type} is not inherited` });
        continue;
      }
      for (const message of messages) {
        if (
          message.role !== "user" &&
          message.role !== "assistant" &&
          message.role !== "toolResult"
        ) {
          seed.omissions.push({ source, reason: "Host message is not inherited" });
          continue;
        }
        if (
          message.role === "assistant" &&
          !["stop", "length", "toolUse"].includes(message.stopReason)
        ) {
          seed.omissions.push({ source, reason: "Incomplete assistant response" });
          continue;
        }
        const content =
          typeof message.content === "string"
            ? [{ type: "text" as const, text: message.content }]
            : message.content;
        const filtered = content.flatMap<unknown>((part) => {
          if (part.type === "text") return [{ type: "text", text: redactText(part.text, secrets) }];
          if (part.type === "image" && message.role !== "assistant")
            return [{ type: "image", data: part.data, mimeType: part.mimeType }];
          if (part.type === "toolCall" && message.role === "assistant")
            return [
              {
                type: "toolCall",
                id: part.id,
                name: part.name,
                arguments: redact(part.arguments, secrets),
              },
            ];
          return [];
        });
        seed.messages.push(
          seedMessageSchema.parse({
            role: message.role,
            source,
            content: filtered,
            ...(message.role === "toolResult"
              ? {
                  toolCallId: message.toolCallId,
                  toolName: message.toolName,
                  isError: message.isError,
                }
              : {}),
          }),
        );
      }
    }
    const filtered = conversationSeedSchema.parse(filterPairs(seed));
    const artifact = await options.artifacts.put(Buffer.from(canonicalJson(filtered)));
    return { artifact, seed: filtered };
  } catch (cause) {
    if (cause instanceof DomainError) throw cause;
    throw new DomainError("context_unavailable", "Parent checkpoint cannot be imported");
  }
}

// One delegated command has a single frozen parent checkpoint. Keep only
// the reference, and let each child verify and import its own copy.
export function childContextForCommand(
  checkpoint: SessionCheckpoint | undefined,
  artifacts: ArtifactPort,
): () => Promise<ArtifactRef> {
  let pending: Promise<ArtifactRef> | undefined;
  return async () => {
    if (!checkpoint)
      throw new DomainError(
        "context_unavailable",
        "Delegating parent has no captured conversation",
      );
    pending ??= freezeConversationSeed({ checkpoint, artifacts }).then((result) => result.artifact);
    return { ...(await pending) };
  };
}

export async function readConversationSeed(
  ref: ArtifactRef,
  artifacts: ArtifactPort,
): Promise<ConversationSeed> {
  try {
    const bytes = await readVerifiedBytes(
      ref,
      artifacts,
      () => new DomainError("context_unavailable", "Parent conversation seed content changed"),
    );
    return validateSeed(JSON.parse(bytes.toString("utf8")));
  } catch (cause) {
    if (cause instanceof DomainError) throw cause;
    throw new DomainError("context_unavailable", "Parent conversation seed is unavailable");
  }
}

type SeedModel = Pick<Model<Api>, "api" | "provider" | "id">;

export async function initializeConversationSeed(
  manager: SessionManager,
  options: { ref: ArtifactRef; artifacts: ArtifactPort; model: SeedModel },
): Promise<SessionManager> {
  const seed = await readConversationSeed(options.ref, options.artifacts);
  const path = manager.getSessionFile();
  const header = manager.getHeader();
  // Pi persists each appended message synchronously. Stage long imports in
  // a fresh Pi manager, limiting the extra serialized copy for large inputs.
  if (
    !path ||
    !header ||
    manager.getEntryCount() ||
    seed.messages.length < 256 ||
    options.ref.size > 8 * 1024 * 1024
  ) {
    appendSeed(manager, seed, options.model);
    return manager;
  }
  const staged = SessionManager.inMemory(manager.getCwd());
  appendSeed(staged, seed, options.model);
  const records = [header, ...staged.getEntries()].map((entry) => JSON.stringify(entry));
  const directory = manager.getSessionDir();
  await writeSynced(path, Buffer.from(records.join("\n") + "\n"), "session-seed");
  await syncDirectory(directory);
  const restored = SessionManager.open(path, directory, manager.getCwd());
  const entries = [restored.getHeader(), ...restored.getEntries()];
  if (
    restored.getLeafId() !== staged.getLeafId() ||
    entries.length !== records.length ||
    entries.some((entry, index) => JSON.stringify(entry) !== records[index])
  )
    throw new DomainError("context_unavailable", "Imported parent session changed on disk");
  return restored;
}

export function importConversationSeed(
  manager: SessionManager,
  seed: ConversationSeed,
  model: SeedModel,
): void {
  appendSeed(manager, validateSeed(seed), model);
}

function appendSeed(manager: SessionManager, seed: ConversationSeed, model: SeedModel): void {
  for (const item of seed.messages) {
    let message: Message;
    const timestamp = Date.now();
    switch (item.role) {
      case "user":
        message = { role: "user", content: item.content, timestamp };
        break;
      case "toolResult":
        message = {
          role: "toolResult",
          toolCallId: item.toolCallId,
          toolName: item.toolName,
          isError: item.isError,
          content: item.content,
          timestamp,
        };
        break;
      case "assistant":
        message = {
          role: "assistant",
          content: item.content.map((part) =>
            part.type === "toolCall" ? { ...part, arguments: part.arguments as JsonObject } : part,
          ),
          api: model.api,
          provider: model.provider,
          model: model.id,
          timestamp,
          stopReason: item.content.some((part) => part.type === "toolCall") ? "toolUse" : "stop",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        };
        break;
    }
    manager.appendMessage(message);
  }
}
