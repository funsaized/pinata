import { hash } from "node:crypto";

// Object member ordering is not part of a command's identity. Array ordering is.
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new TypeError("Value is not JSON data");
    return encoded;
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const fields = value as Record<string, unknown>;
  let json = "{";
  let separator = "";
  for (const key of Object.keys(fields).sort()) {
    const field = fields[key];
    if (field === undefined) continue;
    json += separator + JSON.stringify(key) + ":" + canonicalJson(field);
    separator = ",";
  }
  return json + "}";
}

export function digestValue(value: unknown): string {
  return hash("sha256", canonicalJson(value));
}
