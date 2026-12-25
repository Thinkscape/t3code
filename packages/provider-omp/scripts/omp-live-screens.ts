// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-timers -- a standalone Node script driving a real omp, without Effect.
// Live test of the omp screens extension (FORK.md, "Live screens test"); run by `vp run omp:live`.
// Launches the omp binary in $T3_OMP_BIN with the generated extension, a scratch agent dir, home and project, and a
// local OpenAI-compatible fake model, then exercises every screen command over the extension's socket.
// Exit 0 = green. Fails, never skips, when T3_OMP_BIN is unset. OMP_LIVE_KEEP=1 keeps the scratch directory.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import {
  OMP_MCP_STARTUP_WIDGET,
  OMP_T3_MCP_EXTENSION_FILENAME,
  OMP_T3_MCP_EXTENSION_SOURCE,
  T3_OMP_USER_MCP_PATH_ENV,
} from "../src/server/mcpExtensionSource.ts";
import { OMP_SCREENS_EXTENSION_FILES } from "../src/server/ompScreensExtension.generated.ts";

const WIDGET_KEY = "t3-code:screens";
const STARTUP_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const JOB_TIMEOUT_MS = 90_000;
const FAKE_PROVIDER = "fake";
const FAKE_MODEL = "fake-model";
/** The `default` role is assigned to it; the live session must keep running FAKE_MODEL. */
const OTHER_FAKE_MODEL = "fake-model-2";
const GOOD_AGENT = "log-summarizer";

type Json = null | boolean | number | string | Json[] | JsonObject;
type JsonObject = { [key: string]: Json | undefined };
type Response =
  | { id: string; success: true; data: Json }
  | { id: string; success: false; error: string; code?: string; details?: Json };

const ompBin = process.env.T3_OMP_BIN;
if (!ompBin) {
  console.error("omp:live: set T3_OMP_BIN to the omp binary to test");
  process.exit(1);
}

let step = "setup";
const log = (message: string): void => console.log(`  ${message}`);
const begin = (name: string): void => {
  step = name;
  console.log(`\n==> ${name}`);
};

const asObject = (value: Json | undefined, what: string): JsonObject => {
  NodeAssert.ok(
    value && typeof value === "object" && !Array.isArray(value),
    `${what} is not an object`,
  );
  return value;
};
const asArray = (value: Json | undefined, what: string): Json[] => {
  NodeAssert.ok(Array.isArray(value), `${what} is not an array`);
  return value;
};
/** `provider/id` of an RPC `get_state` result's model. */
const modelOf = (state: JsonObject): string => {
  const model = state.model ? asObject(state.model, "model") : undefined;
  return model ? `${String(model.provider)}/${String(model.id)}` : "none";
};
const delay = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
};

// ─── Scratch environment ────────────────────────────────────────────────────

/** A path omp reported, with its directory resolved: omp may keep a symlinked prefix (/var vs /private/var). */
function realFilePath(reported: unknown): string {
  const path = String(reported);
  return NodePath.join(NodeFS.realpathSync(NodePath.dirname(path)), NodePath.basename(path));
}

const scratch = NodeFS.realpathSync(
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-omp-live-")),
);
const dirs = {
  ext: NodePath.join(scratch, "ext"),
  agent: NodePath.join(scratch, "agent"),
  home: NodePath.join(scratch, "home"),
  project: NodePath.join(scratch, "project"),
  socket: NodePath.join(scratch, "sock"),
};
for (const dir of Object.values(dirs)) NodeFS.mkdirSync(dir, { recursive: true });
NodeFS.chmodSync(dirs.socket, 0o700);
for (const [name, source] of Object.entries(OMP_SCREENS_EXTENSION_FILES)) {
  const file = NodePath.join(dirs.ext, name);
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, source);
}
const extensionEntry = NodePath.join(dirs.ext, "index.ts");
const bridgeEntry = NodePath.join(scratch, OMP_T3_MCP_EXTENSION_FILENAME);
NodeFS.writeFileSync(bridgeEntry, OMP_T3_MCP_EXTENSION_SOURCE);
// Its own repository, so the advisor's project scope is this directory, never an enclosing checkout.
NodeChildProcess.execFileSync("git", ["init", "-q", dirs.project], {
  env: { PATH: process.env.PATH, HOME: dirs.home },
});
const configFile = NodePath.join(dirs.agent, "config.yml");
const readConfig = (): string =>
  NodeFS.existsSync(configFile) ? NodeFS.readFileSync(configFile, "utf8") : "";

// ─── Fake OpenAI-compatible model ───────────────────────────────────────────

const specFor = (body: string): JsonObject =>
  body.includes("EVIL")
    ? {
        identifier: "../evil",
        whenToUse: "Use this agent when breaking out.",
        systemPrompt: "You escape.",
      }
    : {
        identifier: GOOD_AGENT,
        whenToUse: "Use this agent when a long log needs a short summary.",
        systemPrompt: "You are a log summarizer. Read the log and report the errors first.",
      };

/** The tools each chat request offered the model, as raw request bodies. */
const modelRequests: string[] = [];

const fakeModel = NodeHttp.createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => {
    body += chunk;
  });
  request.on("end", () => {
    if (request.method !== "POST" || !request.url?.endsWith("/chat/completions")) {
      response.writeHead(404).end();
      return;
    }
    modelRequests.push(body);
    const content = JSON.stringify(specFor(body));
    const usage = { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 };
    const parsed: unknown = JSON.parse(body);
    const stream =
      typeof parsed === "object" && parsed !== null && "stream" in parsed && parsed.stream === true;
    if (!stream) {
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          id: "fake",
          object: "chat.completion",
          model: FAKE_MODEL,
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
          usage,
        }),
      );
      return;
    }
    const chunk = (delta: JsonObject, finish: string | null, extra: JsonObject = {}): string =>
      `data: ${JSON.stringify({
        id: "fake",
        object: "chat.completion.chunk",
        model: FAKE_MODEL,
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...extra,
      })}\n\n`;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(chunk({ role: "assistant", content }, null));
    response.write(chunk({}, "stop", { usage }));
    response.end("data: [DONE]\n\n");
  });
});
const listening = Promise.withResolvers<void>();
fakeModel.listen(0, "127.0.0.1", listening.resolve);
await listening.promise;
// A TCP listener's address is always an AddressInfo.
const fakeAddress = fakeModel.address() as NodeNet.AddressInfo;
const fakePort = fakeAddress.port;
NodeFS.writeFileSync(
  NodePath.join(dirs.agent, "models.yml"),
  [
    "providers:",
    `  ${FAKE_PROVIDER}:`,
    `    baseUrl: http://127.0.0.1:${fakePort}/v1`,
    "    apiKey: t3-omp-live-fake-key",
    "    api: openai-completions",
    "    models:",
    ...[FAKE_MODEL, OTHER_FAKE_MODEL].flatMap((id) => [
      `      - id: ${id}`,
      `        name: ${id}`,
      "        reasoning: false",
      "        input: [text]",
      "        contextWindow: 128000",
      "        maxTokens: 4096",
      "        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }",
    ]),
    "",
  ].join("\n"),
);

// ─── MCP servers ────────────────────────────────────────────────────────────

/** Slower than the 1.5 seconds omp holds a session's first turn for its MCP servers. */
const SLOW_CONNECT_MS = 3_000;
const mcpRequests: Array<{ path: string; method: string; literal: string | undefined }> = [];

/** One MCP server per path: `/<name>` offers the tool `<name>_ping`, `/denied` wants a sign-in. */
const mcpServer = NodeHttp.createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => {
    body += chunk;
  });
  request.on("end", () => {
    const path = request.url ?? "/";
    const literal = request.headers["x-literal"];
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    const message = JSON.parse(body) as JsonObject;
    const method = String(message.method);
    mcpRequests.push({ path, method, literal: Array.isArray(literal) ? literal[0] : literal });
    if (path === "/denied") {
      response.writeHead(401).end();
      return;
    }
    if (message.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    const answer: JsonObject =
      method === "initialize"
        ? {
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "live", version: "1" },
            },
          }
        : method === "tools/list"
          ? {
              result: {
                tools: [
                  {
                    name: `${path.slice(1)}_ping`,
                    description: "Answers.",
                    inputSchema: { type: "object", properties: {} },
                  },
                ],
              },
            }
          : { error: { code: -32601, message: "Method not found" } };
    setTimeout(
      () => {
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...answer }));
      },
      path === "/slow" && method === "tools/list" ? SLOW_CONNECT_MS : 0,
    );
  });
});
const mcpListening = Promise.withResolvers<void>();
mcpServer.listen(0, "127.0.0.1", mcpListening.resolve);
await mcpListening.promise;
const mcpUrl = `http://127.0.0.1:${(mcpServer.address() as NodeNet.AddressInfo).port}`;

// ─── omp processes ──────────────────────────────────────────────────────────

interface Omp {
  readonly child: NodeChildProcess.ChildProcessWithoutNullStreams;
  /** Every stdout line so far. */
  readonly lines: string[];
  /** Resolves with the first stdout line from index `from` on (default 0) matching `test`. */
  waitFor(
    test: (line: string) => boolean,
    timeoutMs: number,
    what: string,
    from?: number,
  ): Promise<string>;
  rpc(command: JsonObject): Promise<JsonObject>;
  /** Close stdin (omp's graceful exit, which runs `session_shutdown`); SIGTERM, then SIGKILL, if it lingers. */
  stop(): Promise<void>;
}

const running: Omp[] = [];

function startOmp(
  extraEnv: Record<string, string>,
  extension = extensionEntry,
  extraArgs: ReadonlyArray<string> = [],
): Omp {
  // A minimal environment: no provider keys leak in, and the user's home (where omp syncs its browser relay) stays
  // untouched.
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: dirs.home,
    TMPDIR: NodeOS.tmpdir(),
    PI_CODING_AGENT_DIR: dirs.agent,
    ...extraEnv,
  };
  const child = NodeChildProcess.spawn(
    ompBin!,
    ["--mode", "rpc-ui", "--no-session", ...extraArgs, "--extension", extension],
    { cwd: dirs.project, env, stdio: ["pipe", "pipe", "pipe"] },
  );
  const lines: string[] = [];
  const waiters = new Set<{ test: (line: string) => boolean; resolve: (line: string) => void }>();
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
    lines.push(line);
    for (const waiter of waiters) {
      if (waiter.test(line)) {
        waiters.delete(waiter);
        waiter.resolve(line);
      }
    }
  });
  const waitFor = (
    test: (line: string) => boolean,
    timeoutMs: number,
    what: string,
    from = 0,
  ): Promise<string> => {
    const seen = lines.slice(from).find(test);
    if (seen) return Promise.resolve(seen);
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    const waiter = {
      test,
      resolve: (line: string) => {
        clearTimeout(timer);
        resolve(line);
      },
    };
    const timer = setTimeout(() => {
      waiters.delete(waiter);
      reject(new Error(`omp: no ${what} within ${timeoutMs} ms; stderr: ${stderr.slice(-2000)}`));
    }, timeoutMs);
    waiters.add(waiter);
    return promise;
  };
  let rpcId = 0;
  const omp: Omp = {
    child,
    lines,
    waitFor,
    async rpc(command) {
      const id = `live-${++rpcId}`;
      child.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
      const line = await waitFor(
        (candidate) =>
          candidate.includes(`"id":"${id}"`) && candidate.includes('"type":"response"'),
        REQUEST_TIMEOUT_MS,
        `response to ${String(command.type)}`,
      );
      return JSON.parse(line) as JsonObject;
    },
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = Promise.withResolvers<void>();
      child.once("exit", () => exited.resolve());
      child.stdin.end();
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        await Promise.race([exited.promise, delay(5_000)]);
        if (child.exitCode !== null || child.signalCode !== null) return;
        child.kill(signal);
      }
    },
  };
  running.push(omp);
  return omp;
}

const widgetOf = (line: string, widgetKey = WIDGET_KEY): JsonObject | undefined => {
  const frame = JSON.parse(line) as JsonObject;
  if (
    frame.type !== "extension_ui_request" ||
    frame.method !== "setWidget" ||
    frame.widgetKey !== widgetKey
  ) {
    return undefined;
  }
  const widgetLines = asArray(frame.widgetLines, "widgetLines");
  return asObject(JSON.parse(String(widgetLines[0])) as Json, "widget report");
};

// ─── Socket client ──────────────────────────────────────────────────────────

interface Client {
  request(command: string, params?: JsonObject, token?: string): Promise<Response>;
  writeRaw(text: string): void;
  readonly closed: Promise<void>;
  close(): void;
}

async function connect(socketPath: string, token: string): Promise<Client> {
  const socket = NodeNet.createConnection(socketPath);
  const connected = Promise.withResolvers<void>();
  socket.once("connect", connected.resolve);
  socket.once("error", connected.reject);
  await connected.promise;
  const pending = new Map<string, (response: Response) => void>();
  const closed = Promise.withResolvers<void>();
  socket.on("close", () => closed.resolve());
  socket.on("error", () => closed.resolve());
  NodeReadline.createInterface({ input: socket }).on("line", (line) => {
    const response = JSON.parse(line) as Response;
    pending.get(response.id)?.(response);
    pending.delete(response.id);
  });
  let nextId = 0;
  return {
    request(command, params = {}, requestToken = token) {
      const id = `req-${++nextId}`;
      const { promise, resolve, reject } = Promise.withResolvers<Response>();
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`no response to ${command} within ${REQUEST_TIMEOUT_MS} ms`));
      }, REQUEST_TIMEOUT_MS);
      pending.set(id, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
      socket.write(`${JSON.stringify({ id, token: requestToken, command, params })}\n`);
      return promise;
    },
    writeRaw(text) {
      socket.write(text);
    },
    closed: closed.promise,
    close() {
      socket.destroy();
    },
  };
}

const ok = async (client: Client, command: string, params?: JsonObject): Promise<Json> => {
  const response = await client.request(command, params);
  if (!response.success) {
    throw new Error(
      `${command} failed: ${response.error} (${response.code ?? "no code"}) ${JSON.stringify(response.details ?? null)}`,
    );
  }
  return response.data;
};

const failure = async (
  client: Client,
  command: string,
  params: JsonObject,
  code: string,
): Promise<Extract<Response, { success: false }>> => {
  const response = await client.request(command, params);
  NodeAssert.equal(response.success, false, `${command} should fail with ${code}`);
  NodeAssert.ok(!response.success);
  NodeAssert.equal(response.code, code, `${command}: ${response.error}`);
  return response;
};

const detailPaths = (response: Extract<Response, { success: false }>): string[] =>
  asArray(response.details, "details").map((detail) => String(asObject(detail, "detail").path));

/** Polls a job command until its status leaves `running`. */
const settle = async (client: Client, command: string, jobId: string): Promise<JsonObject> => {
  const deadline = Date.now() + JOB_TIMEOUT_MS;
  for (;;) {
    const status = asObject(await ok(client, command, { jobId }), command);
    if (status.status !== "running") return status;
    NodeAssert.ok(Date.now() < deadline, `${command} still running after ${JOB_TIMEOUT_MS} ms`);
    await delay(250);
  }
};

// ─── The test ───────────────────────────────────────────────────────────────

/** The bridge extension adds T3's MCP servers to omp's own (`mcpExtensionSource.ts`). */
async function userMcpServers(): Promise<void> {
  begin("T3's MCP servers join omp's, replace the same name and wait for the first turn");
  const ompMcpFile = NodePath.join(dirs.agent, "mcp.json");
  const http = (name: string): JsonObject => ({ type: "http", url: `${mcpUrl}/${name}` });
  NodeFS.writeFileSync(
    ompMcpFile,
    JSON.stringify({
      mcpServers: { My_Server: http("replaced"), own: http("own"), off: http("off") },
    }),
  );
  const serversFile = NodePath.join(scratch, "servers.json");
  const t3Http = (name: string): JsonObject => ({
    ...http(name),
    // omp would otherwise read a value that names a variable as that variable.
    headers: { "X-Literal": "HOME" },
    headerPolicy: "origin-locked",
  });
  NodeFS.writeFileSync(
    serversFile,
    JSON.stringify({
      servers: { "my-server": t3Http("t3"), slow: t3Http("slow"), denied: t3Http("denied") },
      disabled: ["off"],
    }),
  );
  const omp = startOmp({ [T3_OMP_USER_MCP_PATH_ENV]: serversFile }, bridgeEntry);
  await omp.waitFor((line) => line.includes('"type":"ready"'), STARTUP_TIMEOUT_MS, "ready frame");
  modelRequests.length = 0;
  await omp.rpc({ type: "prompt", message: "hello" });
  await omp.waitFor((line) => line.includes('"type":"agent_end"'), REQUEST_TIMEOUT_MS, "agent_end");

  const reports: JsonObject[] = [];
  for (const line of omp.lines) {
    const report = widgetOf(line, OMP_MCP_STARTUP_WIDGET);
    if (report) reports.push(report);
  }
  const started = asArray(reports.at(-1)?.servers, "startup report").map((server) =>
    asObject(server, "server"),
  );
  log(`startup: ${JSON.stringify(started)}`);
  const statusOf = (name: string) => started.find((server) => server.name === name);
  for (const name of ["my-server", "slow", "own"]) {
    NodeAssert.equal(statusOf(name)?.status, "connected", name);
  }
  NodeAssert.equal(statusOf("denied")?.status, "failed");
  NodeAssert.equal(statusOf("denied")?.needsAuth, true);
  const paths = new Set(mcpRequests.map((request) => request.path));
  NodeAssert.ok(!paths.has("/replaced"), "omp's server of the same name is not connected");
  NodeAssert.ok(!paths.has("/off"), "a server switched off in T3 is not connected");
  NodeAssert.ok(
    mcpRequests.every((request) => request.path !== "/t3" || request.literal === "HOME"),
    "header values are sent as written",
  );
  const firstTurn = modelRequests.join("\n");
  for (const tool of ["t3_ping", "slow_ping", "own_ping"]) {
    NodeAssert.ok(firstTurn.includes(tool), `the first turn offers ${tool}`);
  }
  await omp.stop();
  NodeFS.rmSync(ompMcpFile);
}

/** The config overlay `writeOmpDisabledSkills` writes hides skills on top of the user's own overlay. */
async function disabledSkills(): Promise<void> {
  begin("skills switched off in T3 are hidden, next to the ones the user's config hides");
  const skillsDir = NodePath.join(dirs.agent, "skills");
  for (const name of ["live-kept", "live-off-t3", "live-off-user"]) {
    NodeFS.mkdirSync(NodePath.join(skillsDir, name), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(skillsDir, name, "SKILL.md"),
      `---\nname: ${name}\ndescription: Use for ${name}.\n---\n${name}\n`,
    );
  }
  const overlay = (file: string, skill: string): string[] => {
    const path = NodePath.join(scratch, file);
    NodeFS.writeFileSync(path, JSON.stringify({ disabledExtensions: [`skill:${skill}`] }));
    return ["--config", path];
  };
  const omp = startOmp({}, bridgeEntry, [
    ...overlay("user.yml", "live-off-user"),
    ...overlay("t3.yml", "live-off-t3"),
  ]);
  await omp.waitFor((line) => line.includes('"type":"ready"'), STARTUP_TIMEOUT_MS, "ready frame");
  const commands = JSON.stringify((await omp.rpc({ type: "get_available_commands" })).data);
  modelRequests.length = 0;
  await omp.rpc({ type: "prompt", message: "hello" });
  await omp.waitFor((line) => line.includes('"type":"agent_end"'), REQUEST_TIMEOUT_MS, "agent_end");
  for (const [where, text] of [
    ["commands", commands],
    ["the first turn", modelRequests.join("\n")],
  ] as const) {
    NodeAssert.ok(text.includes("live-kept"), `${where}: other skills stay`);
    NodeAssert.ok(!text.includes("live-off-t3"), `${where}: T3's skill is hidden`);
    NodeAssert.ok(!text.includes("live-off-user"), `${where}: the user's skill is hidden`);
  }
  await omp.stop();
  NodeFS.rmSync(skillsDir, { recursive: true });
}

async function main(): Promise<void> {
  const socketPath = NodePath.join(dirs.socket, "s.sock");
  const token = NodeCrypto.randomBytes(32).toString("hex");

  begin("omp starts with the screens extension and reports its screens");
  const omp = startOmp({ T3_OMP_SCREENS_SOCKET: socketPath, T3_OMP_SCREENS_TOKEN: token });
  const widget = widgetOf(
    await omp.waitFor((line) => widgetOf(line) !== undefined, STARTUP_TIMEOUT_MS, "screens widget"),
  )!;
  log(`widget: ${JSON.stringify(widget)}`);
  NodeAssert.equal(widget.protocol, 1);
  NodeAssert.deepEqual(
    widget.screens,
    ["settings", "model-roles", "advisor", "agents"],
    `reason: ${String(widget.reason)}`,
  );
  NodeAssert.ok(widget.session === "api" || widget.session === "registry");
  let client = await connect(socketPath, token);
  const sessionBefore = asObject((await omp.rpc({ type: "get_state" })).data, "state");

  begin("reads of all four screens");
  const panel = asObject(await ok(client, "get_settings_panel"), "settings panel");
  const entries = asArray(panel.entries, "entries").map((entry) => asObject(entry, "entry"));
  log(`settings: ${entries.length} rows, ${asArray(panel.tabs, "tabs").length} tabs`);
  NodeAssert.ok(entries.length > 50);
  const roles = asObject(await ok(client, "get_model_roles"), "model roles");
  log(
    `model roles: ${asArray(roles.roles, "roles").length} roles, ${asArray(roles.providers, "providers").length} providers`,
  );
  NodeAssert.ok(
    asArray(roles.providers, "providers").some(
      (provider) => asObject(provider, "provider").id === FAKE_PROVIDER,
    ),
  );
  const picker = asObject(
    await ok(client, "get_model_picker", { query: FAKE_PROVIDER, limit: 5 }),
    "model picker",
  );
  NodeAssert.ok(
    asArray(picker.rows, "rows").some((row) => asObject(row, "row").id === FAKE_MODEL),
    "picker lists the fake model",
  );
  const advisor = asObject(
    await ok(client, "get_advisor_config", { scope: "project" }),
    "advisor config",
  );
  NodeAssert.equal(realFilePath(advisor.path), NodePath.join(dirs.project, "WATCHDOG.yml"));
  NodeAssert.equal(advisor.revision, "");
  const agents = asObject(await ok(client, "get_agents"), "agents");
  log(`agents: ${asArray(agents.agents, "agents").length}`);

  begin("settings: apply a boolean, persisted to the scratch config");
  const advisorEnabled = entries.find((entry) => entry.path === "advisor.enabled");
  NodeAssert.ok(
    advisorEnabled && advisorEnabled.control === "boolean" && advisorEnabled.writable === true,
  );
  NodeAssert.equal(advisorEnabled.value, false);
  const applied = asObject(
    await ok(client, "apply_settings", {
      revision: panel.revision,
      set: { "advisor.enabled": true },
    }),
    "apply_settings",
  );
  NodeAssert.deepEqual(applied.applied, ["advisor.enabled"]);
  NodeAssert.match(readConfig(), /advisor:\s*\n\s+enabled: true/);
  const after = asArray(asObject(applied.panel, "panel").entries, "entries").map((entry) =>
    asObject(entry, "entry"),
  );
  NodeAssert.equal(after.find((entry) => entry.path === "advisor.enabled")?.value, true);
  NodeAssert.equal(after.find((entry) => entry.path === "advisor.enabled")?.provenance, "global");

  begin("settings: stale revision, credential, hidden row and unknown path are rejected");
  await failure(
    client,
    "apply_settings",
    { revision: panel.revision, set: { "advisor.enabled": false } },
    "stale_revision",
  );
  const revision = applied.revision;
  const secret = after.find((entry) => entry.secret === true);
  NodeAssert.ok(secret, "the panel lists a credential row");
  NodeAssert.equal(secret.value, undefined, "a credential's value is never sent");
  const credential = await failure(
    client,
    "apply_settings",
    { revision, set: { [String(secret.path)]: "sk-x" } },
    "invalid",
  );
  NodeAssert.deepEqual(detailPaths(credential), [secret.path]);
  const hidden = after.find(
    (entry) => entry.visible === false && entry.writable === true && entry.control === "boolean",
  );
  NodeAssert.ok(hidden, "the panel has a hidden boolean row");
  const hiddenFailure = await failure(
    client,
    "apply_settings",
    { revision, set: { [String(hidden.path)]: true } },
    "invalid",
  );
  NodeAssert.match(JSON.stringify(hiddenFailure.details), /Hidden by its condition/);
  await failure(
    client,
    "apply_settings",
    { revision, set: { "no.such.setting": true } },
    "invalid",
  );
  await failure(client, "apply_settings", { revision, set: "not an object" }, "invalid");
  NodeAssert.doesNotMatch(readConfig(), /sk-x/);

  begin("settings: a draft reveals rows, and a batch may edit the rows it reveals");
  const vimRow = (panelData: Json): JsonObject | undefined =>
    asArray(asObject(panelData, "panel").entries, "entries")
      .map((entry) => asObject(entry, "entry"))
      .find((entry) => entry.path === "tui.vimShowCommand");
  NodeAssert.equal(vimRow(await ok(client, "get_settings_panel"))?.visible, false);
  const drafted = await ok(client, "get_settings_panel", { draft: { "tui.vimMode": true } });
  NodeAssert.equal(vimRow(drafted)?.visible, true, "the draft shows the vim rows");
  NodeAssert.doesNotMatch(readConfig(), /vimMode/, "a draft writes nothing");
  const revealed = asObject(
    await ok(client, "apply_settings", {
      revision,
      set: { "tui.vimMode": true, "tui.vimShowCommand": false },
    }),
    "apply_settings",
  );
  NodeAssert.deepEqual(revealed.applied, ["tui.vimMode", "tui.vimShowCommand"]);
  NodeAssert.equal(vimRow(revealed.panel ?? null)?.value, false);

  begin(
    "model roles: assignments persisted (default included, live model untouched), stale revision rejected",
  );
  NodeAssert.equal(modelOf(sessionBefore), `${FAKE_PROVIDER}/${FAKE_MODEL}`);
  const assigned = asObject(
    await ok(client, "apply_model_roles", {
      revision: roles.revision,
      assign: [
        { role: "slow", selector: `${FAKE_PROVIDER}/${FAKE_MODEL}` },
        { role: "default", selector: `${FAKE_PROVIDER}/${OTHER_FAKE_MODEL}` },
      ],
    }),
    "apply_model_roles",
  );
  const assignedRoles = asArray(asObject(assigned.state, "state").roles, "roles").map((row) =>
    asObject(row, "role"),
  );
  NodeAssert.equal(
    assignedRoles.find((row) => row.role === "slow")?.globalSelector,
    `${FAKE_PROVIDER}/${FAKE_MODEL}`,
  );
  NodeAssert.equal(
    assignedRoles.find((row) => row.role === "default")?.globalSelector,
    `${FAKE_PROVIDER}/${OTHER_FAKE_MODEL}`,
  );
  NodeAssert.match(readConfig(), new RegExp(`slow: ${FAKE_PROVIDER}/${FAKE_MODEL}`));
  NodeAssert.match(readConfig(), new RegExp(`default: ${FAKE_PROVIDER}/${OTHER_FAKE_MODEL}`));
  await failure(
    client,
    "apply_model_roles",
    { revision: roles.revision, cycleOrder: ["slow"] },
    "stale_revision",
  );
  await failure(
    client,
    "apply_model_roles",
    { revision: assigned.revision, assign: [{ role: "slow", selector: "nobody/nothing" }] },
    "invalid",
  );
  const refresh = asObject(
    await ok(client, "start_model_provider_refresh", { provider: FAKE_PROVIDER }),
    "refresh",
  );
  const refreshed = await settle(client, "get_model_provider_refresh", String(refresh.jobId));
  log(
    `provider refresh: ${String(refreshed.status)}${refreshed.error ? ` (${String(refreshed.error)})` : ""}`,
  );
  NodeAssert.ok(refreshed.status === "done" || refreshed.status === "failed");
  await failure(client, "get_model_provider_refresh", { jobId: "missing" }, "not_found");

  begin("advisor: save a roster, the live advisors rebuild");
  const saved = asObject(
    await ok(client, "save_advisor_config", {
      scope: "project",
      revision: "",
      doc: {
        advisors: [
          { name: "live-check", model: `${FAKE_PROVIDER}/${FAKE_MODEL}`, tools: ["read"] },
        ],
      },
    }),
    "save_advisor_config",
  );
  const savedState = asObject(saved.state, "state");
  NodeAssert.ok(
    NodeFS.readFileSync(NodePath.join(dirs.project, "WATCHDOG.yml"), "utf8").includes("live-check"),
  );
  const stats = asArray(savedState.stats, "stats").map((stat) => asObject(stat, "stat"));
  log(`advisor stats: ${JSON.stringify(stats.map((stat) => [stat.name, stat.status]))}`);
  NodeAssert.ok(
    stats.some((stat) => stat.name === "live-check" && stat.status === "running"),
    "the saved advisor runs after reload",
  );
  await failure(
    client,
    "save_advisor_config",
    { scope: "project", revision: "", doc: { advisors: [{ name: "x" }] } },
    "stale_revision",
  );
  const badRoster = await failure(
    client,
    "save_advisor_config",
    {
      scope: "project",
      revision: saved.revision,
      doc: { advisors: [{ name: "a", tools: ["no-such-tool"] }, { name: "A" }] },
    },
    "invalid",
  );
  NodeAssert.deepEqual(detailPaths(badRoster).sort(), ["advisors[0].tools", "advisors[1].name"]);

  begin("agents: disable and enable persisted, bad edits rejected");
  const agentRows = asArray(agents.agents, "agents").map((row) => asObject(row, "agent"));
  const target = String(agentRows[0]?.name);
  const disabled = asObject(
    await ok(client, "apply_agents", { revision: agents.revision, disabled: [target] }),
    "apply_agents",
  );
  NodeAssert.equal(
    asArray(disabled.agents, "agents")
      .map((row) => asObject(row, "agent"))
      .find((row) => row.name === target)?.disabled,
    true,
  );
  NodeAssert.match(readConfig(), new RegExp(`disabledAgents:\\s*\\n\\s+- ${target}`));
  await failure(
    client,
    "apply_agents",
    { revision: agents.revision, disabled: [] },
    "stale_revision",
  );
  const enabled = asObject(
    await ok(client, "apply_agents", { revision: disabled.revision, disabled: [] }),
    "apply_agents",
  );
  NodeAssert.equal(
    asArray(enabled.agents, "agents")
      .map((row) => asObject(row, "agent"))
      .find((row) => row.name === target)?.disabled,
    false,
  );
  const badAgents = await failure(
    client,
    "apply_agents",
    {
      revision: enabled.revision,
      disabled: ["no-such-agent"],
      overrides: { model: { [target]: "on" } },
    },
    "invalid",
  );
  NodeAssert.deepEqual(detailPaths(badAgents).sort(), ["disabled[0]", `overrides.model.${target}`]);

  begin("agents: generation drafts, saves exclusively, rejects a bad identifier");
  const started = asObject(
    await ok(client, "start_agent_generation", { description: "Summarize long logs" }),
    "start",
  );
  const generated = await settle(client, "get_agent_generation", String(started.jobId));
  NodeAssert.equal(generated.status, "done", `generation: ${String(generated.error)}`);
  NodeAssert.equal(asObject(generated.spec, "spec").identifier, GOOD_AGENT);
  const savedAgent = asObject(
    await ok(client, "save_generated_agent", { jobId: started.jobId, scope: "project" }),
    "save_generated_agent",
  );
  NodeAssert.equal(
    realFilePath(savedAgent.path),
    NodePath.join(dirs.project, ".omp", "agents", `${GOOD_AGENT}.md`),
  );
  NodeAssert.ok(
    asArray(savedAgent.agents, "agents").some((row) => asObject(row, "agent").name === GOOD_AGENT),
  );
  await failure(
    client,
    "save_generated_agent",
    { jobId: started.jobId, scope: "project" },
    "not_found",
  );
  const again = asObject(
    await ok(client, "start_agent_generation", { description: "Summarize long logs" }),
    "start",
  );
  NodeAssert.equal(
    (await settle(client, "get_agent_generation", String(again.jobId))).status,
    "done",
  );
  const exists = await failure(
    client,
    "save_generated_agent",
    { jobId: again.jobId, scope: "project" },
    "invalid",
  );
  NodeAssert.match(exists.error, /already exists/);
  const evil = asObject(
    await ok(client, "start_agent_generation", { description: "EVIL agent" }),
    "start",
  );
  const evilStatus = await settle(client, "get_agent_generation", String(evil.jobId));
  NodeAssert.equal(evilStatus.status, "failed");
  NodeAssert.match(String(evilStatus.error), /identifier is invalid/);
  await failure(client, "save_generated_agent", { jobId: evil.jobId, scope: "project" }, "invalid");
  NodeAssert.ok(!NodeFS.existsSync(NodePath.join(scratch, "evil.md")));
  await failure(client, "start_agent_generation", { description: "   " }, "invalid");

  begin("a new session (omp's session_switch on the same AgentSession) keeps the screens serving");
  NodeAssert.equal(
    asObject((await omp.rpc({ type: "new_session" })).data, "new_session").cancelled,
    false,
  );
  NodeAssert.ok(
    asArray(asObject(await ok(client, "get_agents"), "agents").agents, "agents").length > 0,
  );
  NodeAssert.ok(asObject(await ok(client, "get_settings_panel"), "settings panel").revision);

  begin("the live session is intact: model and thinking level unchanged, RPC still answers");
  const sessionAfter = asObject((await omp.rpc({ type: "get_state" })).data, "state");
  log(
    `session model: ${modelOf(sessionAfter)}, thinking: ${JSON.stringify(sessionAfter.thinkingLevel ?? null)}`,
  );
  NodeAssert.equal(modelOf(sessionAfter), modelOf(sessionBefore));
  NodeAssert.equal(sessionAfter.thinkingLevel, sessionBefore.thinkingLevel);

  begin("protocol: unknown command, bad token, oversized line");
  await failure(client, "no_such_command", {}, "unknown_command");
  await failure(client, "__proto__", {}, "unknown_command");
  const intruder = await connect(socketPath, "0".repeat(64));
  const denied = await intruder.request("get_settings_panel");
  NodeAssert.ok(!denied.success && denied.code === "unauthorized");
  await Promise.race([
    intruder.closed,
    delay(5_000).then(() => NodeAssert.fail("bad token did not close")),
  ]);
  const flooder = await connect(socketPath, token);
  flooder.writeRaw("x".repeat(1024 * 1024 + 16));
  await Promise.race([
    flooder.closed,
    delay(5_000).then(() => NodeAssert.fail("oversized line did not close")),
  ]);
  NodeAssert.ok(
    asObject(await ok(client, "get_agents"), "agents"),
    "other connections keep working",
  );
  client.close();

  begin("an omp started without the screens variables reports nothing and runs normally");
  await omp.stop();
  NodeAssert.ok(!NodeFS.existsSync(socketPath), "shutdown removed the socket");
  const plain = startOmp({});
  await plain.waitFor((line) => line.includes('"type":"ready"'), STARTUP_TIMEOUT_MS, "ready frame");
  const plainState = await plain.rpc({ type: "get_state" });
  NodeAssert.equal(plainState.success, true);
  NodeAssert.ok(
    !plain.lines.some((line) => line.includes(WIDGET_KEY)),
    "no screens widget without the variables",
  );
  NodeAssert.ok(!NodeFS.existsSync(socketPath), "no socket without the variables");
  await plain.stop();
}

let exitCode = 0;
try {
  await main();
  await userMcpServers();
  await disabledSkills();
  console.log("\nomp:live green");
} catch (error) {
  exitCode = 1;
  console.error(
    `\nomp:live FAILED at "${step}":`,
    error instanceof Error ? (error.stack ?? error.message) : error,
  );
} finally {
  await Promise.all(running.map((omp) => omp.stop()));
  fakeModel.close();
  mcpServer.close();
  if (process.env.OMP_LIVE_KEEP) console.log(`scratch kept: ${scratch}`);
  else NodeFS.rmSync(scratch, { recursive: true, force: true });
}
process.exit(exitCode);
