import { safePreview } from "../sources/preview.ts";
import { agentAccent, type Paint } from "./palette.ts";
import { requestedAccess } from "./projection.ts";
import type { ScreenRouter } from "./router.ts";
import { fit, lines } from "./text.ts";

export function welcome(
  router: ScreenRouter,
  width: number,
  height: number,
  paint: Paint,
  ascii: boolean,
): string[] {
  if (!router.source.capabilities.control)
    return lines("No assignments in this saved run. Esc goes back.", width);
  const definitions = router.definitions?.map((entry) => entry.definition);
  const first = definitions?.find((entry) => entry.name === "scout") ?? definitions?.[0];
  const body: string[] = [];
  if (width >= 40 && height >= 17) {
    const candy = ascii
      ? ["        |", "    /\\  |   /|", "   <  '=== /", "    \\=====|", "     |   |    * ."]
      : ["        │", "    ╱╲  │   ╱❯", "   ◀ •▀▀▀▀▀╱", "    ╲▰▰▰▰▰│", "     ╵   ╵    ✦ ·"];
    const colors = ["border", "accent.pink", "accent.yellow", "accent.cyan", "accent.pink"];
    candy.forEach((line, index) => body.push(paint(colors[index], line)));
    body.push("");
  }
  if (!first) {
    body.push(
      ...lines(
        router.discoveryError
          ? "Agent discovery failed. " + safePreview(router.discoveryError)
          : definitions
            ? "No agents found. Add a definition in .pi/pinata/agents/."
            : "Looking for agents...",
        width,
      ),
      "Esc back to Pi",
    );
    return body;
  }
  body.push(
    paint("strong", "Start a worker"),
    ...lines(`Esc back to Pi. Send @${first.name} alone to preview, or give it a task.`, width),
    ...lines(`@${first.name} Where does this project start?`, width).map((line) =>
      paint("accent.cyan", line),
    ),
    "",
    paint("strong", "Available agents"),
  );
  for (const definition of definitions ?? []) {
    const name = "@" + definition.name;
    body.push(
      paint(agentAccent(definition.name), name) +
        "  " +
        paint("muted", requestedAccess(definition)),
      "  " + fit(safePreview(definition.handoffDescription), width - 2),
    );
  }
  if (body.length > height && height >= 6)
    body[height - 1] = paint("muted", "Type @ in Pi for all agents");
  return body;
}
