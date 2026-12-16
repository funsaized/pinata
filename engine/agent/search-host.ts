import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  guarded,
  runSearch,
  type MatchHandler,
  type SearchDispatch,
  type SearchMatches,
  type SearchReply,
  type SearchRequest,
} from "./ripgrep.ts";

type Pending = {
  resolve(value: SearchMatches | undefined): void;
  reject(reason: Error): void;
  scope: SearchScope;
};

// A direct search inherits the current host environment. Bypass an older
// launcher if that environment has changed or is no longer readable.
function hostContext(): string | undefined {
  try {
    const context = [
      process.cwd(),
      process.geteuid?.(),
      process.getegid?.(),
      process.getgroups?.(),
      process.env,
    ];
    return createHash("sha256").update(JSON.stringify(context)).digest("hex");
  } catch {
    return undefined;
  }
}

class SearchHost {
  private readonly context: string;
  private readonly child: ChildProcess;
  private readonly exited: Promise<void>;
  private isReady = false;
  private readonly pending = new Map<number, Pending>();
  private next = 0;

  static start(): SearchHost | undefined {
    const context = hostContext();
    if (!context) return;
    try {
      return new SearchHost(context);
    } catch {
      // A synchronous spawn failure still permits an ordinary search.
      return undefined;
    }
  }

  private constructor(context: string) {
    this.context = context;
    this.child = spawn(
      "/usr/bin/setpriv",
      guarded(process.execPath, [
        "--import",
        new URL("../typescript.mjs", import.meta.url).href,
        fileURLToPath(new URL("./search-child.ts", import.meta.url)),
      ]),
      { stdio: ["ignore", "ignore", "ignore", "ipc"] },
    );
    // No stdio pipes need draining. Node can emit exit without close
    // when the parent disconnects the IPC channel.
    this.exited = new Promise((resolve) => {
      this.child.once("exit", () => {
        this.isReady = false;
        for (const task of this.pending.values()) {
          task.scope.unconfirmed = "Search launcher exited before confirming ripgrep exit";
          task.reject(new Error(task.scope.unconfirmed));
        }
        this.pending.clear();
        resolve();
      });
      this.child.on("error", () => {
        if (!this.child.pid) resolve();
        else this.disconnect();
      });
    });
    this.child.on("message", (message: "ready" | SearchReply) => {
      if (message === "ready") {
        this.isReady = true;
        return;
      }
      const task = this.pending.get(message.id);
      if (!task) return;
      this.pending.delete(message.id);
      if (message.error !== undefined) task.reject(new Error(message.error));
      else task.resolve(message.result);
    });
  }

  private disconnect(): void {
    if (this.child.connected) this.child.disconnect();
  }

  private send(message: SearchDispatch): void {
    if (this.child.connected)
      this.child.send(message, (error) => {
        if (error) this.disconnect();
      });
  }

  async run(
    scope: SearchScope,
    request: SearchRequest,
    signal: AbortSignal,
  ): Promise<SearchMatches | undefined> {
    // Never hold an approved search behind startup. Missing Linux
    // utilities or restricted procfs also leave the direct path intact.
    if (!this.isReady || !this.child.connected || this.context !== hostContext())
      return runSearch(request, signal);
    if (signal.aborted) throw new Error("Operation aborted");
    const id = this.next++;
    const abort = () => this.send({ id });
    signal.addEventListener("abort", abort, { once: true });
    try {
      const result = await new Promise<SearchMatches | undefined>((resolve, reject) => {
        this.pending.set(id, { scope, resolve, reject });
        this.send({ id, request });
      });
      if (signal.aborted) throw new Error("Operation aborted");
      return result;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  stop(): Promise<void> {
    this.disconnect();
    return this.exited;
  }
}

export class SearchScope {
  unconfirmed?: string;
  private readonly group: SearchGroup;
  private readonly controller = new AbortController();
  private readonly pending = new Set<Promise<SearchMatches | undefined>>();
  private stopping?: Promise<string | undefined>;

  constructor(group: SearchGroup) {
    this.group = group;
  }

  async run(
    request: SearchRequest,
    signal?: AbortSignal,
    onMatch?: MatchHandler,
  ): Promise<SearchMatches | undefined> {
    const stopped = this.controller.signal;
    const cancellation = signal ? AbortSignal.any([stopped, signal]) : stopped;
    if (cancellation.aborted) throw new Error("Operation aborted");
    const result = this.group.search(this, request, cancellation, onMatch);
    this.pending.add(result);
    try {
      return await result;
    } finally {
      this.pending.delete(result);
    }
  }

  stop(): Promise<string | undefined> {
    return (this.stopping ??= this.close());
  }

  private async close(): Promise<string | undefined> {
    this.controller.abort();
    await Promise.allSettled(this.pending);
    await this.group.leave();
    return this.unconfirmed;
  }
}

// A large Node process pays for copying its page tables on every fork.
// Only overlap within one checkout and owner can justify a smaller parent.
// No worker sees another worker's requests, results or cancellation signal.
export class SearchGroup {
  private cwd?: string;
  private owner?: string;
  private active = 0;
  private host?: SearchHost;
  private busy = 0;
  private idle?: NodeJS.Timeout;
  private closing = Promise.resolve();

  private retire(): void {
    clearTimeout(this.idle);
    this.idle = undefined;
    const host = this.host;
    this.host = undefined;
    if (host) this.closing = Promise.all([this.closing, host.stop()]).then(() => {});
  }

  join(owner: string, cwd: string): SearchScope | undefined {
    if (
      process.platform !== "linux" ||
      process.versions.bun ||
      process.versions.electron ||
      process.env.NODE_OPTIONS ||
      process.permission
    )
      return;
    if (this.active && (this.cwd !== cwd || this.owner !== owner)) return;
    this.owner = owner;
    this.cwd = cwd;
    this.active++;
    return new SearchScope(this);
  }

  async leave(): Promise<void> {
    if (--this.active) return;
    this.cwd = undefined;
    this.owner = undefined;
    this.retire();
    await this.closing;
  }

  async search(
    scope: SearchScope,
    request: SearchRequest,
    signal: AbortSignal,
    onMatch?: MatchHandler,
  ): Promise<SearchMatches | undefined> {
    clearTimeout(this.idle);
    this.busy++;
    try {
      // Stream large searches in the calling process. Only bounded
      // replies need to cross the IPC channel.
      if (onMatch) return await runSearch(request, signal, { onMatch });
      if (!this.host && this.active >= 10 && this.busy >= 2 && !process.env.NODE_OPTIONS)
        this.host = SearchHost.start();
      if (!this.host) return await runSearch(request, signal);
      return await this.host.run(scope, request, signal);
    } finally {
      this.busy--;
      if (!this.busy && this.host) this.idle = setTimeout(() => this.retire(), 100);
    }
  }
}
