/** What omp reports about MCP servers: how they started, and which one a tool belongs to. */
import * as Predicate from "effect/Predicate";

import { OMP_MCP_STARTUP_WIDGET } from "./mcpExtensionSource.ts";
import type { OmpRpcRecord } from "./rpc.ts";

export interface OmpMcpStartup {
  readonly name: string;
  readonly status: "connected" | "failed";
  /** The server refused omp for want of a sign-in. */
  readonly needsAuth: boolean;
}

/** The injected extension's `OMP_MCP_STARTUP_WIDGET` report, or undefined for any other frame. */
export function ompMcpStartupReport(event: OmpRpcRecord): ReadonlyArray<OmpMcpStartup> | undefined {
  if (
    event["type"] !== "extension_ui_request" ||
    event["method"] !== "setWidget" ||
    event["widgetKey"] !== OMP_MCP_STARTUP_WIDGET
  ) {
    return undefined;
  }
  const lines = event["widgetLines"];
  const line = Array.isArray(lines) ? lines[0] : undefined;
  if (typeof line !== "string") return [];
  let report: unknown;
  try {
    report = JSON.parse(line);
  } catch {
    return [];
  }
  const servers = Predicate.isObject(report) ? report["servers"] : undefined;
  if (!Array.isArray(servers)) return [];
  return servers.flatMap((server: unknown) => {
    if (!Predicate.isObject(server) || typeof server["name"] !== "string") return [];
    const status = server["status"];
    return status === "connected" || status === "failed"
      ? [{ name: server["name"], status, needsAuth: server["needsAuth"] === true }]
      : [];
  });
}

/**
 * The server and tool behind an omp MCP tool name, for the servers T3 gave it. omp names a tool
 * `mcp__<server>_<tool>` with the server name reduced to `[a-z0-9_]`, so only the known names
 * tell where the server ends; the longest match wins.
 */
export function ompMcpToolOrigin(
  toolName: string,
  servers: ReadonlyArray<string>,
): { readonly serverName: string; readonly toolName: string } | undefined {
  if (!toolName.startsWith("mcp__")) return undefined;
  let origin: { serverName: string; toolName: string } | undefined;
  for (const serverName of servers) {
    const prefix = `mcp__${serverName.replace(/[^a-z0-9]+/g, "_").replace(/_+$/, "")}_`;
    if (!toolName.startsWith(prefix) || toolName.length === prefix.length) continue;
    const tool = toolName.slice(prefix.length);
    if (origin === undefined || tool.length < origin.toolName.length) {
      origin = { serverName, toolName: tool };
    }
  }
  return origin;
}
