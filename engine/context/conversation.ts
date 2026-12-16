import { type BigIntStats, lstatSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { Api, JsonObject, JsonValue, Model, Message } from "@earendil-works/pi-ai";
import { type SessionProjection, SessionManager } from "@earendil-works/pi-coding-agent";
import { validateSessionBytes } from "../agent/conversation.ts";
import {
  sessionCheckpointSchema,
  type ArtifactPort,
  type SessionCheckpoint,
} from "../contracts/backend.ts";
import { DomainError, type ArtifactRef } from "../contracts/common.ts";
import {
  conversationSeedSchema,
  seedMessageSchema,
  type ConversationSeed,
  type SeedMessage,
} from "../contracts/context.ts";
import { materializeConversation } from "../storage/conversation.ts";
import { readVerifiedBytes } from "../storage/artifact-reader.ts";
import { syncDirectory, writeSynced } from "../storage/io.ts";
import { finishReplay } from "../storage/replay.ts";
import { sameFileState } from "../workspace/paths.ts";
import { decodeSeed, encodeSeed, parentProjection } from "./seed-codec.ts";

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
    if (!message.content.some((part) => part.type === "toolCall")) {
      if (message.content.length) messages.push(message);
      continue;
    }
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

function validatePairs(seed: ConversationSeed): ConversationSeed {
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
    const checkpoint = sessionCheckpointSchema.parse(options.checkpoint);
    const secrets = [...(options.redactValues ?? [])];
    const { artifacts } = options;
    if (checkpoint.format !== "pi")
      throw new DomainError("context_unavailable", "Parent checkpoint format is unsupported");
    const bytes = await materializeConversation(checkpoint.artifact, artifacts);
    const saved = await validateSessionBytes(bytes);
    if (saved.id !== checkpoint.id)
      throw new DomainError("context_unavailable", "Parent checkpoint identity changed");
    const projection = await finishReplay(
      parentProjection(bytes, checkpoint.branch, saved.entries),
    );
    const seed = await finishReplay(projectSeed(projection, checkpoint, secrets));
    const artifact = await artifacts.put(await finishReplay(encodeSeed(seed)));
    return { artifact, seed };
  } catch (cause) {
    if (cause instanceof DomainError) throw cause;
    throw new DomainError("context_unavailable", "Parent checkpoint cannot be imported");
  }
}

function* projectSeed(
  projection: SessionProjection,
  checkpoint: SessionCheckpoint,
  secrets: readonly string[],
): Generator<void, ConversationSeed> {
  const seed: ConversationSeed = {
    schemaVersion: 1,
    source: checkpoint,
    messages: [],
    summaries: [],
    omissions: [],
  };
  let index = 0;
  for (const { sourceEntry, messages } of projection.entries) {
    if (++index % 128 === 0) yield;
    const source = sourceEntry.id;
    if (sourceEntry.type === "compaction" || sourceEntry.type === "branch_summary") {
      if (messages.length && sourceEntry.summary) {
        seed.summaries.push({ source, kind: sourceEntry.type });
        seed.messages.push(
          seedMessageSchema.parse({
            role: "user",
            source,
            content: [{ type: "text", text: redactText(sourceEntry.summary, secrets) }],
          }),
        );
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
  const filtered = filterPairs(seed);
  // Every message was parsed with seedMessageSchema above. Pair filtering
  // can only remove messages and parts. Validate the remaining fields once.
  return {
    ...conversationSeedSchema.parse({ ...filtered, messages: [] }),
    messages: filtered.messages,
  };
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
    return validatePairs(await finishReplay(decodeSeed(bytes)));
  } catch (cause) {
    if (cause instanceof DomainError) throw cause;
    throw new DomainError("context_unavailable", "Parent conversation seed is unavailable");
  }
}

type SeedModel = Pick<Model<Api>, "api" | "provider" | "id">;
type ChildFile = {
  manager: SessionManager;
  path: string;
  parent: BigIntStats;
  header: string;
  signal?: AbortSignal;
};

function unchangedChild(file: ChildFile, count = 0, leaf: string | null = null): void {
  const { path, parent, manager, header, signal } = file;
  signal?.throwIfAborted();
  const current = statSync(dirname(path), { bigint: true });
  if (
    current.dev !== parent.dev ||
    current.ino !== parent.ino ||
    manager.getSessionFile() !== path ||
    manager.getEntryCount() !== count ||
    manager.getLeafId() !== leaf ||
    JSON.stringify(manager.getHeader()) !== header
  )
    throw new DomainError("context_unavailable", "Child session changed during parent import");
}

function childFileState(path: string, expected?: BigIntStats): BigIntStats {
  const state = lstatSync(path, { bigint: true });
  if (!state.isFile() || state.nlink !== 1n || (expected && !sameFileState(state, expected)))
    throw new DomainError("context_unavailable", "Imported parent session changed on disk");
  return state;
}

export async function initializeConversationSeed(
  manager: SessionManager,
  options: { ref: ArtifactRef; artifacts: ArtifactPort; model: SeedModel; signal?: AbortSignal },
): Promise<SessionManager> {
  const { signal, ref } = options;
  signal?.throwIfAborted();
  const { api, provider, id } = options.model;
  const model = { api, provider, id };
  const size = ref.size;
  const path = manager.getSessionFile();
  const header = manager.getHeader();
  const fresh =
    path && header && manager.getEntryCount() === 0
      ? {
          manager,
          path,
          header: JSON.stringify(header),
          parent: statSync(dirname(path), { bigint: true }),
          signal,
        }
      : undefined;
  const seed = await readConversationSeed(ref, options.artifacts);
  signal?.throwIfAborted();
  if (fresh) unchangedChild(fresh);
  if (!fresh || seed.messages.length < 256) {
    appendSeed(manager, seed, model);
    return manager;
  }
  // Pi appends synchronously. For ordinary imports, stage privately and
  // let Pi reopen the file. A very large reopen stalls the host and keeps
  // two managers alive. Use the original manager in slices in that case.
  if (size > 8 * 1024 * 1024) {
    await appendLargeSeed(fresh, seed, model);
    return manager;
  }
  return publishSeed(fresh, seed, model);
}

export function importConversationSeed(
  manager: SessionManager,
  seed: ConversationSeed,
  model: SeedModel,
): void {
  appendSeed(manager, validatePairs(conversationSeedSchema.parse(seed)), model);
}

function appendSeed(manager: SessionManager, seed: ConversationSeed, model: SeedModel): void {
  const steps = appendMessages(manager, seed, model);
  while (!steps.next().done) {
    // Importing into an existing manager is synchronous.
  }
}

function* appendMessages(
  manager: SessionManager,
  seed: ConversationSeed,
  model: SeedModel,
): Generator<void> {
  let index = 0;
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
    if (++index % 128 === 0) yield;
  }
}

// Pi creates the file exclusively and opens the path again for every
// append. Check the parent, file and manager before resuming a write.
// The private session isn't handed to extensions until import succeeds.
async function appendLargeSeed(
  file: ChildFile,
  seed: ConversationSeed,
  model: SeedModel,
): Promise<void> {
  const { manager, path } = file;
  const steps = appendMessages(manager, seed, model);
  for (;;) {
    const until = performance.now() + 2;
    do {
      if (steps.next().done) return;
    } while (performance.now() < until);
    const state = childFileState(path);
    const leaf = manager.getLeafId();
    const count = manager.getEntryCount();
    await setImmediate();
    unchangedChild(file, count, leaf);
    childFileState(path, state);
  }
}

function* sessionBlocks(header: string, manager: SessionManager): Generator<void, Buffer[]> {
  let block = header + "\n";
  const blocks: Buffer[] = [];
  for (const [i, entry] of manager.getEntries().entries()) {
    block += JSON.stringify(entry) + "\n";
    if (i % 128 === 127 || block.length >= 256 * 1024) {
      blocks.push(Buffer.from(block));
      block = "";
      yield;
    }
  }
  if (block) blocks.push(Buffer.from(block));
  return blocks;
}

async function publishSeed(
  file: ChildFile,
  seed: ConversationSeed,
  model: SeedModel,
): Promise<SessionManager> {
  const { manager, path, header } = file;
  const cwd = manager.getCwd();
  const directory = manager.getSessionDir();
  const staged = SessionManager.inMemory(cwd);
  await finishReplay(appendMessages(staged, seed, model));
  const blocks = await finishReplay(sessionBlocks(header, staged));
  unchangedChild(file);
  await writeSynced(path, blocks, "session-seed");
  await syncDirectory(directory);
  unchangedChild(file);
  const written = childFileState(path);
  if (written.size !== BigInt(blocks.reduce((n, b) => n + b.length, 0)))
    throw new DomainError("context_unavailable", "Imported parent session changed on disk");
  const restored = SessionManager.open(path, directory, cwd);
  const actual = await finishReplay(sessionBlocks(JSON.stringify(restored.getHeader()), restored));
  unchangedChild(file);
  childFileState(path, written);
  if (
    restored.getLeafId() !== staged.getLeafId() ||
    actual.length !== blocks.length ||
    actual.some((block, i) => !block.equals(blocks[i]))
  )
    throw new DomainError("context_unavailable", "Imported parent session changed on disk");
  return restored;
}
