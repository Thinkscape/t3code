// oxlint-disable effecttsgo/node-builtin-import -- attachment ids are synchronous randomUUID helpers, as in apps/server/src/attachmentStore.ts
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import type { ServerSettings, ServerSettingsError } from "@t3tools/contracts/settings";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  injectMcpAppCsp,
  MCP_APP_MAX_HTML_BYTES,
  MCP_APP_OUTPUT_KEY,
  type McpAppReference,
} from "@t3tools/shared/mcpApp";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Predicate from "effect/Predicate";

import { OMP_SCREENS_EXTENSION_PROTOCOL } from "./ompScreensExtension.generated.ts";
import type { OmpRpcRecord } from "./rpc.ts";
import {
  makeOmpScreenMcpApps,
  OMP_SCREENS,
  OMP_SCREENS_CONTRACT_VERSION,
  OMP_UI_SERVER,
  type OmpScreen,
  type OmpScreenRpc,
} from "./screenTools.ts";
import { OMP_SCREENS_APP_HTML } from "./screensApp/index.ts";

const OMP_SCREEN_TITLES: Record<OmpScreen, string> = {
  settings: "omp settings",
  "model-roles": "omp model roles",
  advisor: "omp advisor",
  agents: "omp agents",
};

/**
 * Widget key under which the screens extension reports, on every `session_start`, one JSON line:
 * `{protocol, screens, session?, reason?}`. The adapter consumes it; it is never shown.
 */
export const OMP_SCREENS_WIDGET = "t3-code:screens";

/** omp's screens before any report arrives, and after a report T3 cannot use. */
export const NO_OMP_SCREENS: ReadonlySet<OmpScreen> = new Set();

/** What the screens extension last reported for a session. */
export interface OmpScreensReport {
  readonly screens: ReadonlySet<OmpScreen>;
  /** Why the extension serves no screens, as it reported it. */
  readonly reason?: string;
}

const UNUSABLE_REPORT: OmpScreensReport = { screens: NO_OMP_SCREENS };
const MAX_REASON_CHARS = 200;

/**
 * A `t3-code:screens` widget report, or undefined for any other frame. A report of another
 * protocol or one T3 cannot read lists no screens; screens T3 does not know are ignored.
 */
export function ompScreensReport(event: OmpRpcRecord): OmpScreensReport | undefined {
  if (
    event["type"] !== "extension_ui_request" ||
    event["method"] !== "setWidget" ||
    event["widgetKey"] !== OMP_SCREENS_WIDGET
  ) {
    return undefined;
  }
  const lines = event["widgetLines"];
  const line = Array.isArray(lines) ? lines[0] : undefined;
  if (typeof line !== "string") return UNUSABLE_REPORT;
  let report: unknown;
  try {
    report = JSON.parse(line);
  } catch {
    return UNUSABLE_REPORT;
  }
  if (!Predicate.isObject(report) || report["protocol"] !== OMP_SCREENS_EXTENSION_PROTOCOL) {
    return UNUSABLE_REPORT;
  }
  const listed = report["screens"];
  const screens = Array.isArray(listed)
    ? new Set(OMP_SCREENS.filter((screen) => listed.includes(screen)))
    : NO_OMP_SCREENS;
  // One line for the failed card.
  const reason = Predicate.isString(report["reason"])
    ? (report["reason"].split("\n")[0] ?? "").trim().slice(0, MAX_REASON_CHARS)
    : "";
  return {
    screens: screens.size === 0 ? NO_OMP_SCREENS : screens,
    ...(reason.length === 0 ? {} : { reason }),
  };
}

/**
 * Why `screen`'s card cannot open in a session whose latest report is `report` (undefined: none
 * arrived), or undefined when it can.
 */
export function ompScreenUnavailableReason(
  report: OmpScreensReport | undefined,
  screen: OmpScreen,
): string | undefined {
  if (report?.screens.has(screen) === true) return undefined;
  if (report?.reason !== undefined) return report.reason;
  return report !== undefined && report.screens.size > 0
    ? "omp's screens extension does not offer this screen"
    : "omp's screens extension is not running in this session";
}

// apps/server/src/attachmentStore.ts `createAttachmentId(threadId, "html")`, which this package
// cannot import. Thread deletion finds a thread's attachments by this id format.
const ATTACHMENT_ID_THREAD_SEGMENT_MAX_CHARS = 80;
const PENDING_ATTACHMENT_THREAD_SEGMENT = "pending";

function toSafeThreadAttachmentSegment(threadId: string): string | null {
  const segment = threadId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gi, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, ATTACHMENT_ID_THREAD_SEGMENT_MAX_CHARS)
    .replace(/[-_]+$/g, "");
  if (segment.length === 0) {
    return null;
  }
  return segment === PENDING_ATTACHMENT_THREAD_SEGMENT ? "_pending" : segment;
}

/** `<thread segment>-<uuid>-html`; the `-html` suffix makes the asset route serve a sandboxed document. */
export function createOmpScreenAttachmentId(threadId: string): string | null {
  const threadSegment = toSafeThreadAttachmentSegment(threadId);
  return threadSegment === null ? null : `${threadSegment}-${NodeCrypto.randomUUID()}-html`;
}

/** Writes the card document into the thread's attachments, as apps/server's McpAppSnapshot does. */
export const snapshotOmpScreenApp = Effect.fn("OmpScreens.snapshot")(function* (input: {
  readonly attachmentsDir: string;
  readonly threadId: string;
  readonly screen: OmpScreen;
  readonly html: string;
}) {
  if (Buffer.byteLength(input.html, "utf8") > MCP_APP_MAX_HTML_BYTES) {
    yield* Effect.logWarning("omp screen document exceeds the MCP app size limit.", {
      screen: input.screen,
    });
    return undefined;
  }
  const attachmentId = createOmpScreenAttachmentId(input.threadId);
  if (attachmentId === null) return undefined;
  // The id holds only [a-z0-9_-], so the file stays inside attachmentsDir.
  const filePath = NodePath.join(input.attachmentsDir, `${attachmentId}.html`);
  const fileSystem = yield* FileSystem.FileSystem;
  // Failed or interrupted writes remove documents that thread deletion cannot yet find.
  yield* fileSystem
    .writeFileString(filePath, injectMcpAppCsp(input.html, undefined))
    .pipe(Effect.onError(() => fileSystem.remove(filePath, { force: true }).pipe(Effect.ignore)));
  return {
    attachmentId,
    server: OMP_UI_SERVER,
    tool: input.screen,
    resourceUri: `ui://${OMP_UI_SERVER}/${input.screen}`,
  } satisfies McpAppReference;
});

/** The environment name the card's header shows: T3's `environmentName`, else the host name. */
const ompScreenEnvironmentLabel = Effect.fnUntraced(function* (
  settings: Effect.Effect<ServerSettings, ServerSettingsError>,
) {
  const name = yield* settings.pipe(
    Effect.map((current) => current.environmentName.trim()),
    Effect.orElseSucceed(() => ""),
  );
  return name.length > 0 ? name : yield* HostProcess.Hostname;
});

/** What the `omp-ui.<screen>` dynamic_tool item shows: the app card, or why it cannot open. */
export interface OmpScreenCard {
  readonly screen: OmpScreen;
  readonly toolName: string;
  readonly title: string;
  readonly input: {
    readonly screen: OmpScreen;
    readonly contractVersion: number;
    readonly environment: string;
  };
  readonly output:
    | {
        readonly [MCP_APP_OUTPUT_KEY]: McpAppReference;
        readonly result: { readonly content: ReadonlyArray<unknown> };
      }
    | { readonly failure: string };
}

/** The card for `screen`; with `unavailable` set it is a failed item showing that reason. */
export const prepareOmpScreenCard = Effect.fn("OmpScreens.prepareCard")(function* (input: {
  readonly attachmentsDir: string;
  readonly threadId: string;
  readonly screen: OmpScreen;
  readonly settings: Effect.Effect<ServerSettings, ServerSettingsError>;
  readonly unavailable: string | undefined;
}) {
  const environment = yield* ompScreenEnvironmentLabel(input.settings);
  const reference =
    input.unavailable !== undefined
      ? undefined
      : yield* snapshotOmpScreenApp({
          attachmentsDir: input.attachmentsDir,
          threadId: input.threadId,
          screen: input.screen,
          html: OMP_SCREENS_APP_HTML,
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not store the omp screen document.", {
              screen: input.screen,
              cause,
            }).pipe(Effect.as(undefined)),
          ),
        );
  return {
    screen: input.screen,
    toolName: `${OMP_UI_SERVER}.${input.screen}`,
    title: OMP_SCREEN_TITLES[input.screen],
    input: { screen: input.screen, contractVersion: OMP_SCREENS_CONTRACT_VERSION, environment },
    output:
      reference === undefined
        ? { failure: input.unavailable ?? "T3 could not store the card's document" }
        : { [MCP_APP_OUTPUT_KEY]: reference, result: { content: [] } },
  } satisfies OmpScreenCard;
});

/**
 * The session's `omp-ui` MCP App server. omp may report its screens after the session opens, and
 * again on each `session_start`, so the tools are built from the latest report at each call.
 */
export function makeOmpSessionScreenApps(input: {
  readonly rpc: OmpScreenRpc;
  readonly screens: () => ReadonlySet<OmpScreen>;
}): ProviderAdapter.ProviderAdapterMcpApps {
  let built:
    | {
        readonly screens: ReadonlySet<OmpScreen>;
        readonly apps: ProviderAdapter.ProviderAdapterMcpApps;
      }
    | undefined;
  const apps = () => {
    const screens = input.screens();
    if (built?.screens !== screens) {
      built = {
        screens,
        apps: makeOmpScreenMcpApps({ rpc: input.rpc, screens, html: OMP_SCREENS_APP_HTML }),
      };
    }
    return built.apps;
  };
  return {
    listTools: (call) => Effect.suspend(() => apps().listTools(call)),
    callTool: (call) => Effect.suspend(() => apps().callTool(call)),
    readResource: (call) => Effect.suspend(() => apps().readResource(call)),
  };
}
