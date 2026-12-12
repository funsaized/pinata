import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { promisify } from "node:util";
import { processIdentitySchema, processKey, type ProcessIdentity } from "./contracts.ts";
import { observeWindowsProcess } from "./windows-helper.ts";

const executeFile = promisify(execFile);

async function linuxBootId(): Promise<string> {
  const id = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
  if (!id) throw new Error("Linux boot identity is unavailable");
  return id;
}

function disappeared(error: unknown): boolean {
  return (
    error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ESRCH")
  );
}

function linuxProcess(pid: number, stat: string, boot: string): ProcessIdentity {
  // comm can contain spaces, newlines and closing parentheses. The fields
  // after its final delimiter start with state (3) and include starttime (22).
  const end = stat.lastIndexOf(")");
  if (!stat.startsWith(String(pid) + " (") || end < 0)
    throw new Error("Process observation contains an unrecognized row");
  const fields = stat.slice(end + 2).split(/\s+/, 20);
  if (!/^\d+$/.test(fields[19])) throw new Error("Process start identity is incomplete");
  return processIdentitySchema.parse({
    pid,
    parent: Number(fields[1]),
    group: Number(fields[2]),
    state: fields[0],
    startIdentity: "linux:" + boot + ":" + fields[19],
  });
}

async function linuxProcesses(): Promise<ProcessIdentity[]> {
  const [names, boot] = await Promise.all([readdir("/proc"), linuxBootId()]);
  const pids = names
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
    .sort((a, b) => a - b);
  const processes: ProcessIdentity[] = [];
  // Keep only one proc file open per scan. Yield to pending stop messages
  // and output drains even on hosts with thousands of processes.
  for (const [index, pid] of pids.entries()) {
    if (index && index % 32 === 0) await setImmediate();
    try {
      const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
      processes.push(linuxProcess(pid, stat, boot));
    } catch (error) {
      if (!disappeared(error)) throw error;
    }
  }
  if (!processes.some((entry) => entry.pid === process.pid))
    throw new Error("Linux process table omits its observer");
  return processes;
}

export async function observeProcesses(): Promise<ProcessIdentity[]> {
  if (process.platform === "darwin") return processRows();
  if (process.platform !== "linux")
    throw new Error(`POSIX process observation is unavailable on ${process.platform}`);
  try {
    return await linuxProcesses();
  } catch (error) {
    // A restricted proc mount may deny individual reads. Discard the
    // partial table and fall back to the original full observation.
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "EACCES" || error.code === "EPERM")
    )
      return processRows();
    throw error;
  }
}

async function processRows(): Promise<ProcessIdentity[]> {
  const { stdout } = await executeFile("ps", ["-axo", "pid=,ppid=,pgid=,stat=,lstart="], {
    maxBuffer: 16 * 1024 * 1024,
    timeout: 5000,
  });
  const processes: ProcessIdentity[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const fields = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!fields) throw new Error("Process observation contains an unrecognized row");
    processes.push(
      processIdentitySchema.parse({
        pid: Number(fields[1]),
        parent: Number(fields[2]),
        group: Number(fields[3]),
        state: fields[4],
        startIdentity: `${process.platform}:${fields[5]}`,
      }),
    );
  }
  return processes;
}

export async function observeProcess(pid: number): Promise<ProcessIdentity | undefined> {
  if (process.platform === "win32") return observeWindowsProcess(pid);
  if (process.platform !== "linux")
    return (await observeProcesses()).find((identity) => identity.pid === pid);
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  const [stat, boot] = await Promise.all([
    readFile("/proc/" + pid + "/stat", "utf8").catch((error: unknown) => {
      if (disappeared(error)) return undefined;
      throw error;
    }),
    linuxBootId(),
  ]);
  return stat === undefined ? undefined : linuxProcess(pid, stat, boot);
}

export function activeProcess(identity: ProcessIdentity): boolean {
  // A zombie has no executing instructions or open userspace resources. Keeping it
  // visible in evidence avoids waiting for an unrelated init process to reap it.
  return !identity.state.startsWith("Z") && !identity.state.startsWith("X");
}

export function observeScope(
  processes: ProcessIdentity[],
  guardianPid: number,
  enrolled: ProcessIdentity[],
): { enrolled: ProcessIdentity[]; escaped: ProcessIdentity[] } {
  const descendants = new Set<number>([guardianPid]);
  for (;;) {
    let added = false;
    for (const process of processes)
      if (descendants.has(process.parent) && !descendants.has(process.pid)) {
        descendants.add(process.pid);
        added = true;
      }
    if (!added) break;
  }
  const current = processes.filter(
    (process) => process.group === guardianPid || descendants.has(process.pid),
  );
  const byPid = new Map(enrolled.map((process) => [process.pid, process]));
  for (const process of current) byPid.set(process.pid, process);
  const escaped = processes.filter(
    (process) => byPid.has(process.pid) && process.group !== guardianPid && activeProcess(process),
  );
  return { enrolled: [...byPid.values()], escaped };
}

export function remainingActivity(
  processes: ProcessIdentity[],
  guardianPid: number,
  enrolled: ProcessIdentity[],
): ProcessIdentity[] {
  const identities = new Set(enrolled.map(processKey));
  const pids = new Set(enrolled.map((identity) => identity.pid));
  // A potentially reused PID is uncertainty, not permission to signal it. This
  // observation never sends a signal, including after the group leader disappears.
  return processes.filter(
    (identity) =>
      activeProcess(identity) &&
      (identity.group === guardianPid ||
        identities.has(processKey(identity)) ||
        pids.has(identity.pid)),
  );
}
