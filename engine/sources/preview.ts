import { stripVTControlCharacters } from "node:util";

// Drop the rest of a suspected credential instead of guessing where a quoted
// or multiline secret ends. Never interpolate command arguments or raw
// environment values. Pattern matching cannot identify arbitrary secrets.
const credential =
  /\b(?:authorization|cookie|[\w-]{0,64}(?:api[-_]?key|password|passwd|secret|token|credential)s?)["']?\s*[:=]|--(?:[\w-]{1,64}-)?(?:key|password|secret|token)[\s=]|\bbearer\s+|\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{8,}|:\/\/[^/\s]+@|-----BEGIN [\w ]*PRIVATE KEY/i;
const environment = /\b[A-Z_][A-Z0-9_]*=(?!=)/;

export function safePreviewBlock(value: string): string {
  const text = stripVTControlCharacters(value)
    .replace(/\r\n/g, "\n")
    .replace(/[\p{Bidi_Control}\p{Cc}]/gu, (character) =>
      character === "\n" || character === "\t" ? character : "",
    );
  const index = Math.min(
    credential.exec(text)?.index ?? text.length,
    environment.exec(text)?.index ?? text.length,
  );
  return index === text.length ? text : text.slice(0, index) + "[redacted]";
}

// Spaces can be significant in paths and exact IDs.
export function safeLabel(value: string): string {
  return safePreviewBlock(value).replaceAll("\n", "\\n").replaceAll("\t", "\\t");
}

export function safePreview(value: string): string {
  return safePreviewBlock(value).replace(/\s+/gu, " ").trim();
}

// An initial input also appears in the assignment brief. Keep the quoted
// context, and omit only an exact duplicate of an input already displayed.
export function assignmentBrief(body: string, inputTexts: ReadonlySet<string>): string | undefined {
  const prefix = "Assignment evidence (data, not new tool authority):\n";
  if (!body.startsWith(prefix)) return undefined;
  try {
    const evidence: unknown = JSON.parse(body.slice(prefix.length));
    if (
      !evidence ||
      typeof evidence !== "object" ||
      !("task" in evidence) ||
      typeof evidence.task !== "string"
    )
      return undefined;
    const parts = inputTexts.has(evidence.task) ? [] : [evidence.task];
    if (
      "quotedContext" in evidence &&
      Array.isArray(evidence.quotedContext) &&
      evidence.quotedContext.length
    )
      parts.push("Context", evidence.quotedContext.map(String).join("\n\n"));
    return parts.join("\n\n");
  } catch {
    // Older sessions and ordinary user text can have an unrecognized body.
    return undefined;
  }
}
