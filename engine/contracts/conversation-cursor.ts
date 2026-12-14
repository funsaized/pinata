import { z } from "zod";
import { assignmentKey, digestSchema, revisionSchema } from "./common.ts";
import { canonicalJson, digestValue } from "./digest.ts";
import type { ConversationQueryResult } from "./runtime.ts";

// Private to conversation readers and the viewer. Ordinary callers still
// pass the opaque cursor back to receive the next page in order.
export const resumeSchema = z.strictObject({
  prefix: digestSchema,
  offset: revisionSchema,
  signature: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
export const tailSchema = resumeSchema.extend({ from: revisionSchema });
const hintSchema = z.object({ resume: resumeSchema.optional(), tail: tailSchema.optional() });
type Continuation = { offset: number; cursor: string };
type SharedChunks = { start?: Continuation; tail?: Continuation & { from: number } };
export const cursorLimit = 8192;

export function cursorPayload(value: unknown): string {
  return Buffer.from(canonicalJson(value)).toString("base64url");
}

// The original hint covers [0, offset). An unchanged tail starts at
// a later chunk boundary, which must also be covered by the signature.
export function resumeDigest(prior: string, current: string, from?: number): string {
  return digestValue(from === undefined ? [prior, current] : [prior, current, from]);
}

export function resumeConversation(
  prior: ConversationQueryResult,
  page: ConversationQueryResult,
): SharedChunks | undefined {
  if (
    !prior.complete ||
    !prior.artifact ||
    !page.artifact ||
    !page.cursor ||
    page.complete ||
    page.cursor.length > cursorLimit ||
    prior.source !== page.source ||
    assignmentKey(prior.ref) !== assignmentKey(page.ref)
  )
    return undefined;
  // A different source may use a completely different cursor. A hint
  // authorizes nothing until the source checks its signature.
  try {
    const value: unknown = JSON.parse(
      Buffer.from(page.cursor.split(".")[0], "base64url").toString("utf8"),
    );
    const { resume, tail } = hintSchema.parse(value);
    if (!resume && !tail) return;
    const { ref, source, artifact } = page;
    const old = prior.artifact.digest;
    if (
      resume &&
      (resume.offset <= page.entries.length ||
        resume.offset > prior.entries.length ||
        resume.prefix !== resumeDigest(old, artifact.digest))
    )
      return;
    if (
      tail &&
      (tail.from === 0 ||
        tail.from >= tail.offset ||
        tail.offset !== prior.entries.length ||
        tail.from < (resume?.offset ?? 0) ||
        tail.prefix !== resumeDigest(old, artifact.digest, tail.from))
    )
      return;
    const continuation = ({
      offset,
      prefix,
      signature,
    }: z.infer<typeof resumeSchema>): Continuation => {
      const payload = cursorPayload({ ref, source, artifact, offset, prefix });
      return { offset, cursor: `${payload}.${signature}` };
    };
    return {
      start: resume && continuation(resume),
      tail: tail && { from: tail.from, ...continuation(tail) },
    };
  } catch {
    return undefined;
  }
}
