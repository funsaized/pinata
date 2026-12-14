import {
  applicationJournalSchema,
  type ApplicationJournal,
  type ApplicationOperation,
} from "../contracts/application.ts";
import { DomainError } from "../contracts/common.ts";
import { canonicalJson } from "../contracts/digest.ts";
import { decodeRecordArray } from "../storage/record-array.ts";

export function* decodeApplicationJournal(bytes: Buffer): Generator<void, ApplicationJournal> {
  const journal = yield* decodeRecordArray(bytes, {
    field: "operations",
    nextField: "revision",
    firstKey: "afterCursors",
    schema: applicationJournalSchema,
    rows: applicationJournalSchema.shape.operations,
  });
  if (journal) return journal;
  const input: unknown = JSON.parse(bytes.toString("utf8"));
  const parsed = applicationJournalSchema.safeParse(input);
  if (!parsed.success)
    throw new DomainError(
      "context_unavailable",
      "Application journal lacks authoritative phase and cursor evidence; explicit reconstruction is required",
    );
  return parsed.data;
}

export function* indexApplicationOperations(
  journal: ApplicationJournal,
): Generator<void, Map<string, ApplicationOperation>> {
  const byId = new Map<string, ApplicationOperation>();
  for (const [index, operation] of journal.operations.entries()) {
    byId.set(operation.id, operation);
    if ((index + 1) % 256 === 0) yield;
  }
  if (byId.size !== journal.operations.length)
    throw new DomainError("conflict", "Application journal contains inconsistent authority");
  return byId;
}

// The terminal revision must carry the exact same history as its intent.
// Keep that prefix inside one locked operation. The next inspection, handoff
// or recovery always starts with an independent read of the whole journal.
export type ApplicationHistory = {
  operations: ApplicationOperation[];
  blocks: Buffer[];
};

export function* encodeApplicationJournal(
  journal: ApplicationJournal,
  previous?: ApplicationHistory,
): Generator<void, { bytes: Buffer; history?: ApplicationHistory }> {
  if (journal.operations.length <= 32)
    return { bytes: Buffer.from(canonicalJson(applicationJournalSchema.parse(journal))) };

  // Snapshot the active operation and cursors before yielding. All earlier
  // operations came from this reader's private, validated journal.
  const tail = applicationJournalSchema.parse({
    ...journal,
    operations: journal.operations.slice(-1),
  });
  const encoded = canonicalJson(tail);
  const marker = ',"operations":[';
  const split = encoded.indexOf(marker) + marker.length;
  const operations = journal.operations.slice(0, -1);
  let history = previous;
  if (history) {
    if (
      history.operations.length !== operations.length ||
      history.operations.some((entry, index) => entry !== operations[index])
    )
      throw new DomainError("conflict", "Application history changed after intent");
  } else {
    const blocks: Buffer[] = [];
    for (let index = 0; index < operations.length; index += 8) {
      const group = applicationJournalSchema.shape.operations.parse(
        operations.slice(index, index + 8),
      );
      blocks.push(Buffer.from(canonicalJson(group).slice(1, -1) + ","));
      yield;
    }
    history = { operations, blocks };
  }
  const bytes = Buffer.concat([
    Buffer.from(encoded.slice(0, split)),
    ...history.blocks,
    Buffer.from(encoded.slice(split)),
  ]);
  return { bytes, history };
}
