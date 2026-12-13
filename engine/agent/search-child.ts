// This entry point has no Pi imports. Each invocation uses its own
// argument vector, pipes, counters and abort signal.
import { runSearch, type SearchDispatch, type SearchReply } from "./ripgrep.ts";

const active = new Map<number, AbortController>();

function cancel(): void {
  for (const controller of active.values()) controller.abort();
  if (process.connected) process.disconnect();
}

function reply(message: SearchReply): void {
  active.delete(message.id);
  if (process.connected)
    process.send?.(message, undefined, undefined, (error) => {
      if (error) cancel();
    });
}

process.on("disconnect", cancel);
process.on("SIGTERM", cancel);
process.on("SIGINT", cancel);
process.on("message", ({ id, request }: SearchDispatch) => {
  if (!request) {
    active.get(id)?.abort();
    return;
  }
  const controller = new AbortController();
  active.set(id, controller);
  void runSearch(request, controller.signal, { supervised: true }).then(
    (result) => reply({ id, result }),
    (error: unknown) =>
      reply({ id, error: error instanceof Error ? error.message : String(error) }),
  );
});
if (process.connected)
  process.send?.("ready", undefined, undefined, (error) => {
    if (error) cancel();
  });
