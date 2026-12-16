import type { TestContext } from "node:test";
import type { RuntimeSource } from "../../engine/sources/runtime.ts";
import { ScreenRouter, type RouterOptions } from "../../engine/ui/router.ts";

export async function startRouter(
  t: TestContext,
  source: RuntimeSource,
  options?: RouterOptions,
): Promise<ScreenRouter> {
  const router = new ScreenRouter(source, options);
  t.after(() => router.dispose());
  await router.start();
  return router;
}
