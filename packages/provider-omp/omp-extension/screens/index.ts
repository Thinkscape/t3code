/**
 * T3's omp screens extension: with `T3_OMP_SCREENS_SOCKET` and `T3_OMP_SCREENS_TOKEN` set, serves omp's screens on that
 * socket and reports `{ protocol, screens, session }` (or `{ protocol, screens: [], reason }`) as the `t3-code:screens`
 * widget. Nothing here may throw into omp: a failing screens extension must leave omp working.
 */
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type * as Screens from "./screens.ts";

const SOCKET_ENV = "T3_OMP_SCREENS_SOCKET";
const TOKEN_ENV = "T3_OMP_SCREENS_TOKEN";
const WIDGET_KEY = "t3-code:screens";
const PROTOCOL = 1;

function env(name: string): string | undefined {
  const value = process.env[name];
  return value && value.length > 0 ? value : undefined;
}

function report(ctx: ExtensionContext, line: object): void {
  try {
    ctx.ui.setWidget(WIDGET_KEY, [JSON.stringify({ protocol: PROTOCOL, ...line })]);
  } catch {
    // No UI to report to; the screens stay unavailable to T3.
  }
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default async function t3ScreensExtension(omp: ExtensionAPI): Promise<void> {
  const socketPath = env(SOCKET_ENV);
  const token = env(TOKEN_ENV);
  if (!socketPath || !token) return;

  // Imported here, not statically, so a module this omp cannot load is reported instead of failing the extension.
  let screens: typeof Screens | undefined;
  let importFailure: string | undefined;
  try {
    screens = await import("./screens.ts");
  } catch (error) {
    importFailure = `import failed: ${reasonOf(error)}`;
  }

  let running: { stop(): void } | undefined;
  const stop = (): void => {
    const server = running;
    running = undefined;
    try {
      server?.stop();
    } catch {
      // The listener is gone either way.
    }
  };

  omp.on("session_start", (_event, ctx) => {
    try {
      if (ctx.agent?.kind === "sub") return;
      stop();
      if (!screens) {
        report(ctx, { screens: [], reason: importFailure ?? "import failed" });
        return;
      }
      const started = screens.startScreens(ctx, () => omp.getThinkingLevel(), socketPath, token);
      if ("reason" in started) {
        report(ctx, { screens: [], reason: started.reason });
        return;
      }
      running = started.server;
      report(ctx, { screens: [...screens.SCREENS], session: started.session });
    } catch (error) {
      stop();
      report(ctx, { screens: [], reason: reasonOf(error) });
    }
  });

  omp.on("session_shutdown", () => {
    stop();
  });
}
