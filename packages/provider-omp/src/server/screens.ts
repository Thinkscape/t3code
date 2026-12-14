// oxlint-disable effecttsgo/node-builtin-import -- attachment ids are synchronous randomUUID helpers, as in apps/server/src/attachmentStore.ts
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import type { ServerSettings, ServerSettingsError } from "@t3tools/contracts";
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

import type { OmpRpcError, OmpRpcRecord, OmpRpcTimeoutError } from "./rpc.ts";
import {
  makeOmpScreenMcpApps,
  OMP_SCREENS_CONTRACT_VERSION,
  OMP_UI_SERVER,
  type OmpScreen,
  type OmpScreenRpc,
  type OmpScreenRpcFailure,
} from "./screenTools.ts";
import { OMP_SCREENS_APP_HTML } from "./screensApp/index.ts";

const OMP_SCREENS: ReadonlyArray<OmpScreen> = ["settings", "model-roles", "advisor", "agents"];
const NO_SCREENS: ReadonlySet<OmpScreen> = new Set();

const OMP_SCREEN_TITLES: Record<OmpScreen, string> = {
  settings: "omp settings",
  "model-roles": "omp model roles",
  advisor: "omp advisor",
  agents: "omp agents",
};

/** The screens omp's `ready` frame lists in `hostScreens`; absent or unknown entries mean none. */
export function parseOmpHostScreens(ready: unknown): ReadonlySet<OmpScreen> {
  const listed = Predicate.isObject(ready) ? ready["hostScreens"] : undefined;
  if (!Array.isArray(listed)) return NO_SCREENS;
  const screens = new Set(OMP_SCREENS.filter((screen) => listed.includes(screen)));
  return screens.size === 0 ? NO_SCREENS : screens;
}

/**
 * Reads the connected omp's screens from its `ready` frame. The set is fixed once the frame
 * arrives, so later reads return the same object.
 */
export function makeOmpHostScreensReader(
  readyFrame: () => OmpRpcRecord | undefined,
): () => ReadonlySet<OmpScreen> {
  let screens: ReadonlySet<OmpScreen> | undefined;
  return () => {
    if (screens !== undefined) return screens;
    const ready = readyFrame();
    if (ready === undefined) return NO_SCREENS;
    screens = parseOmpHostScreens(ready);
    return screens;
  };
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

/** What the `omp-ui.<screen>` dynamic_tool item shows; `output` is absent when the snapshot failed. */
export interface OmpScreenCard {
  readonly screen: OmpScreen;
  readonly toolName: string;
  readonly title: string;
  readonly input: {
    readonly screen: OmpScreen;
    readonly contractVersion: number;
    readonly environment: string;
  };
  readonly output?: {
    readonly [MCP_APP_OUTPUT_KEY]: McpAppReference;
    readonly result: { readonly content: ReadonlyArray<unknown> };
  };
}

export const prepareOmpScreenCard = Effect.fn("OmpScreens.prepareCard")(function* (input: {
  readonly attachmentsDir: string;
  readonly threadId: string;
  readonly screen: OmpScreen;
  readonly settings: Effect.Effect<ServerSettings, ServerSettingsError>;
}) {
  const environment = yield* ompScreenEnvironmentLabel(input.settings);
  const reference = yield* snapshotOmpScreenApp({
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
    ...(reference === undefined
      ? {}
      : { output: { [MCP_APP_OUTPUT_KEY]: reference, result: { content: [] } } }),
  } satisfies OmpScreenCard;
});

export function ompScreenRpcFailure(error: OmpRpcError | OmpRpcTimeoutError): OmpScreenRpcFailure {
  if (error._tag === "OmpRpcTimeoutError") return { code: "timeout", message: error.message };
  const response = error.response;
  if (response !== undefined) {
    return {
      message: response.message,
      ...(response.code === undefined ? {} : { code: response.code }),
      ...(response.details === undefined ? {} : { details: response.details }),
    };
  }
  // No answer from omp: its process or pipe is gone; a new message reconnects the thread.
  return { code: "session-stopped", message: error.message };
}

/** Sends app tool calls as omp RPC commands on one session; params are the command's fields. */
export function makeOmpScreenRpc(
  request: (record: OmpRpcRecord) => Effect.Effect<unknown, OmpRpcError | OmpRpcTimeoutError>,
): OmpScreenRpc {
  return {
    request: (command, params) =>
      request({ ...params, type: command }).pipe(Effect.mapError(ompScreenRpcFailure)),
  };
}

/**
 * The session's `omp-ui` MCP App server. omp's `ready` frame may still be unread when the
 * session opens, so the tools are built from the screens known at each call.
 */
export function makeOmpSessionScreenApps(input: {
  readonly rpc: OmpScreenRpc;
  readonly hostScreens: () => ReadonlySet<OmpScreen>;
}): ProviderAdapter.ProviderAdapterV2McpApps {
  let built:
    | {
        readonly screens: ReadonlySet<OmpScreen>;
        readonly apps: ProviderAdapter.ProviderAdapterV2McpApps;
      }
    | undefined;
  const apps = () => {
    const screens = input.hostScreens();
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
