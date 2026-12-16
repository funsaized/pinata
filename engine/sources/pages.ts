import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  artifactRefSchema,
  canonicalJson,
  commandReceiptSchema,
  surfaceReplySchema,
  type RuntimeQuery,
  digestValue,
  DomainError,
  revisionSchema,
  toolPageRequestSchema,
  toolPageSchema,
  type ArtifactPort,
  type ArtifactRef,
  type ToolPage,
} from "../contracts/index.ts";
import { digestBytes } from "../storage/io.ts";
import { VerifiedPages } from "../storage/page-cache.ts";

export const toolContentBytes = 32 * 1024;
const cursorSchema = z.strictObject({ artifact: artifactRefSchema, offset: revisionSchema });
type PageCursor = z.infer<typeof cursorSchema>;
// Tool cursors already give byte offsets. Even the first continuation
// can discard unrelated bytes while verifying an oversized file.
const toolIndex = {
  window(offset: number, size: number) {
    if (offset >= size) return;
    return { start: offset, end: Math.min(size, offset + toolContentBytes) };
  },
  reopen(bytes: Buffer, origin = 0) {
    return { bytes, origin };
  },
};
const verified = new VerifiedPages(
  (bytes) => ({ value: toolIndex.reopen(bytes), decodedBytes: 0 }),
  toolIndex,
);

// A page cursor grants access only to bytes already exposed by this presentation
// adapter. Every continuation checks the retained artifact.
export class ToolPages {
  private readonly artifacts: ArtifactPort;
  private readonly scope: string;
  private readonly secret = randomBytes(32);

  constructor(options: { artifacts: ArtifactPort; scope: string }) {
    this.artifacts = options.artifacts;
    this.scope = digestValue(options.scope);
  }

  async format(value: unknown): Promise<string> {
    const text = canonicalJson(value);
    // A UTF-16 code unit contributes at most three UTF-8 bytes.
    if (text.length * 3 <= toolContentBytes) return text;
    const bytes = Buffer.from(text);
    if (bytes.length <= toolContentBytes) return text;
    try {
      const artifact = await this.artifacts.put(bytes);
      this.verify(bytes, artifact);
      return this.page(bytes, { artifact, offset: 0 }).content;
    } catch {
      // The operation already returned. A presentation/storage failure cannot
      // turn its accepted mutation into an invitation to dispatch it again.
      const surface = surfaceReplySchema.safeParse(value);
      const response =
        surface.success && surface.data.status === "ok" ? surface.data.response : undefined;
      const receipt = commandReceiptSchema.safeParse(
        response?.method === "execute" ? response.result : value,
      );
      let query: RuntimeQuery = { kind: "status" };
      if (receipt.success) query = { kind: "receipt", requestId: receipt.data.requestId };
      else if (
        response?.method === "query" &&
        response.result.kind === "result" &&
        response.result.result
      )
        query = { kind: "result", ref: response.result.result.ref };
      // An unusually long caller-supplied identity must not overflow the fallback.
      if (Buffer.byteLength(canonicalJson(query)) > toolContentBytes / 2)
        query = { kind: "status" };
      return canonicalJson({
        status: "error",
        error: {
          code: "context_unavailable",
          message: `Output paging failed; this is a display failure, not an execution outcome. The original reply remains in tool details. Use pinata_status with ${canonicalJson({ query })}; do not repeat a mutation under a new request ID.`,
        },
      });
    }
  }

  async read(cursor: string): Promise<ToolPage> {
    const request = toolPageRequestSchema.safeParse({ cursor });
    if (!request.success)
      throw new DomainError(
        "invalid_input",
        "Tool page cursor is invalid; re-query the original read operation",
        "cursor",
      );
    const value = this.decode(request.data.cursor);
    let slice;
    try {
      slice = await verified.read(this.artifacts, value.artifact, value.offset);
    } catch (cause) {
      const error = new DomainError(
        "context_unavailable",
        "Retained tool output is unavailable or changed; re-query the original read operation",
      );
      error.cause = cause;
      throw error;
    }
    const { bytes, origin } = slice;
    const offset = value.offset - origin;
    if (offset >= bytes.length || (bytes[offset] & 0xc0) === 0x80)
      throw new DomainError("invalid_input", "Tool page cursor has an invalid byte boundary");
    return this.page(bytes, value, origin).page;
  }

  private verify(bytes: Buffer, artifact: ArtifactRef): void {
    if (bytes.length !== artifact.size || digestBytes(bytes) !== artifact.digest)
      throw new DomainError("context_unavailable", "Tool output artifact integrity failure");
  }

  private page(bytes: Buffer, cursor: PageCursor, origin = 0): { page: ToolPage; content: string } {
    const offset = cursor.offset - origin;
    let length = Math.min(toolContentBytes - 1024, bytes.length - offset);
    for (;;) {
      let end = offset + length;
      while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
      const nextOffset = origin + end;
      const complete = nextOffset === cursor.artifact.size;
      const page = toolPageSchema.parse({
        schemaVersion: 1,
        kind: "tool_output_page",
        encoding: "json-utf8",
        digest: cursor.artifact.digest,
        totalBytes: cursor.artifact.size,
        offset: cursor.offset,
        nextOffset,
        complete,
        text: bytes.subarray(offset, end).toString("utf8"),
        ...(!complete
          ? { nextCursor: this.encode({ ...cursor, offset: nextOffset }), readNext: "pinata_page" }
          : {}),
      });
      const content = canonicalJson(page);
      if (Buffer.byteLength(content) <= toolContentBytes) return { page, content };
      // Escaping a JSON text fragment can expand it. Bound the actual envelope,
      // and always cut at a UTF-8 boundary so concatenated text remains exact.
      length = Math.floor(length / 2);
      if (length < 4)
        throw new DomainError("unsupported", "Tool page metadata exceeds the content limit");
    }
  }

  private encode(cursor: PageCursor): string {
    const payload = Buffer.from(canonicalJson(cursor)).toString("base64url");
    const signature = createHmac("sha256", this.secret)
      .update(this.scope)
      .update(payload)
      .digest("base64url");
    return `${payload}.${signature}`;
  }

  private decode(cursor: string): PageCursor {
    try {
      const parts = cursor.split(".");
      if (parts.length !== 2) throw new Error("Invalid cursor framing");
      const expected = createHmac("sha256", this.secret)
        .update(this.scope)
        .update(parts[0])
        .digest();
      const supplied = Buffer.from(parts[1], "base64url");
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
        throw new Error("Invalid cursor signature");
      return cursorSchema.parse(JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")));
    } catch {
      throw new DomainError(
        "invalid_input",
        "Tool page cursor expired, changed or belongs to another host; re-query the original read operation",
        "cursor",
      );
    }
  }
}
