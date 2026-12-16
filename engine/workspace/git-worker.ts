import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, type FileHandle } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { canonicalJson, digestValue } from "../contracts/digest.ts";
import { digestBytes, publishImmutable } from "../storage/io.ts";
import { setupEnvironment } from "./setup-environment.ts";
import {
  gitRequestSchema,
  gitNoticeSchema,
  type BlobInput,
  blobImportArguments,
} from "./git-protocol.ts";

const directory = process.argv[2];
if (!directory) throw new Error("Git command worker requires its private request directory");
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

async function capture(source: Readable, file: FileHandle): Promise<string> {
  const hash = createHash("sha256");
  try {
    for await (const chunk of source) {
      const bytes = Buffer.from(chunk);
      hash.update(bytes);
      await file.writeFile(bytes);
    }
    await file.sync();
  } finally {
    await file.close();
  }
  return hash.digest("hex");
}

async function readBlobs(root: string, input: BlobInput): Promise<Buffer> {
  const stage = join(root, `tree-${input.stage}`);
  const path = join(stage, `blobs-${input.digest}`);
  if (!(await lstat(stage)).isDirectory()) throw new Error("Git blob stage is not a directory");
  const entry = await lstat(path, { bigint: true });
  if (!entry.isFile() || entry.size !== BigInt(input.size))
    throw new Error("Git blob input has the wrong type or size");
  const file = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || info.dev !== entry.dev || info.ino !== entry.ino)
      throw new Error("Git blob input changed before opening");
    const bytes = Buffer.allocUnsafe(input.size + 1);
    let total = 0;
    while (total < bytes.length) {
      const { bytesRead } = await file.read(bytes, total, bytes.length - total, null);
      if (!bytesRead) break;
      total += bytesRead;
    }
    const body = bytes.subarray(0, total);
    if (total !== input.size || digestBytes(body) !== input.digest)
      throw new Error("Git blob input changed before import");
    return body;
  } finally {
    await file.close();
  }
}

for await (const line of lines) {
  const notice = gitNoticeSchema.parse(JSON.parse(line));
  const id = typeof notice === "string" ? notice : notice.id;
  const request = gitRequestSchema.parse(
    JSON.parse(await readFile(join(directory, "requests", `${id}.json`), "utf8")),
  );
  if (request.id !== id) throw new Error("Git request identity changed");
  const requestDigest = digestValue(request);
  // The private staged stream contains Git directives. Authenticate the
  // request with the live notice before trusting its expected input digest.
  if (typeof notice !== "string" && (!request.blobs || notice.requestDigest !== requestDigest))
    throw new Error("Git import request changed before dispatch");
  if (
    request.blobs &&
    (typeof notice === "string" ||
      request.program ||
      request.input !== undefined ||
      request.args.length < blobImportArguments.length ||
      request.args
        .slice(-blobImportArguments.length)
        .some((arg, i) => arg !== blobImportArguments[i]))
  )
    throw new Error("Invalid Git blob import request");
  const input = request.blobs ? await readBlobs(directory, request.blobs) : request.input;
  const resultDirectory = join(directory, "results", id);
  await mkdir(resultDirectory, { mode: 0o700 });
  // Setup selects environment names at execution time. Secret values are never
  // written to command requests, result metadata or supervisor payload records.
  const env: Record<string, string> = request.program
    ? setupEnvironment(request.program.passEnv, request.program.sourceRoot)
    : {};
  if (request.program) {
    if (Object.keys(request.env).length)
      throw new Error("Setup request cannot serialize environment overrides");
  } else {
    for (const [key, value] of Object.entries(process.env))
      if (value !== undefined && !key.startsWith("GIT_")) env[key] = value;
    Object.assign(env, {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(directory, "empty.config"),
      GIT_TERMINAL_PROMPT: "0",
      GIT_NO_LAZY_FETCH: "1",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_LITERAL_PATHSPECS: "1",
      LC_ALL: "C",
      ...request.env,
    });
  }
  // Open sinks before spawning. Node resumes unread stdio when a child exits;
  // awaiting a file open before attaching the readers can discard fast output.
  const stdoutFile = await open(join(resultDirectory, "stdout.bin"), "wx", 0o600);
  let stderrFile: FileHandle;
  try {
    stderrFile = await open(join(resultDirectory, "stderr.bin"), "wx", 0o600);
  } catch (error) {
    await stdoutFile.close();
    throw error;
  }
  const child = spawn(request.program?.executable ?? "git", request.args, {
    cwd: request.cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let error: string | undefined;
  let signal: string | null = null;
  const exited = new Promise<number | null>((resolve) => {
    child.once("error", (cause) => {
      error = cause.message;
    });
    child.once("close", (code, exitSignal) => {
      signal = exitSignal;
      resolve(code);
    });
  });
  // Argument rejection can close stdin before consuming it; preserve Git's own
  // exit code and stderr instead of replacing them with a transport EPIPE.
  child.stdin.on("error", (cause: NodeJS.ErrnoException) => {
    if (cause.code !== "EPIPE") error = cause.message;
  });
  child.stdin.end(input);
  const [code, stdout, stderr] = await Promise.all([
    exited,
    capture(child.stdout, stdoutFile),
    capture(child.stderr, stderrFile),
  ]);
  const result = {
    id,
    requestDigest,
    code,
    signal,
    stdout,
    stderr,
    ...(error ? { error } : {}),
  };
  await publishImmutable(
    join(resultDirectory, "result.json"),
    Buffer.from(canonicalJson(result)),
    "git-result",
  );
  process.stdout.write(JSON.stringify(id) + "\n");
}
