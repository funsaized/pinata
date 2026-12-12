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
const hintSchema = z.object({ resume: resumeSchema.optional() });
export const cursorLimit = 8192;

export function cursorPayload(value: unknown): string {
  return Buffer.from(canonicalJson(value)).toString("base64url");
}

export function resumeConversation(
  prior: ConversationQueryResult,
  page: ConversationQueryResult,
): { offset: number; cursor: string } | undefined {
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
  // authorizes nothing until the source checks the second signature.
  try {
    const value: unknown = JSON.parse(
      Buffer.from(page.cursor.split(".")[0], "base64url").toString("utf8"),
    );
    const { resume } = hintSchema.parse(value);
    if (!resume) return undefined;
    const { prefix, offset, signature } = resume;
    if (
      offset <= page.entries.length ||
      offset > prior.entries.length ||
      prefix !== digestValue([prior.artifact.digest, page.artifact.digest])
    )
      return undefined;
    const { ref, source, artifact } = page;
    const payload = cursorPayload({ ref, source, artifact, offset, prefix });
    return { offset, cursor: `${payload}.${signature}` };
  } catch {
    return undefined;
  }
}
