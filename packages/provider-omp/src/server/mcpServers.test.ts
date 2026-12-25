import { expect, it } from "@effect/vitest";

import { OMP_MCP_STARTUP_WIDGET } from "./mcpExtensionSource.ts";
import { ompMcpStartupReport, ompMcpToolOrigin } from "./mcpServers.ts";

const report = (line: string, widgetKey = OMP_MCP_STARTUP_WIDGET) => ({
  type: "extension_ui_request",
  method: "setWidget",
  widgetKey,
  widgetLines: [line],
});

it("reads startup reports, dropping entries it can't use", () => {
  const servers = [
    { name: "notes", status: "failed", needsAuth: true },
    { name: "later", status: "connecting" },
    { status: "connected" },
  ];
  expect(ompMcpStartupReport(report(JSON.stringify({ servers })))).toEqual([servers[0]]);
  expect(ompMcpStartupReport(report("{"))).toEqual([]);
  expect(ompMcpStartupReport(report("{}", "another"))).toBeUndefined();
});

it("finds the server a tool belongs to, the longest name first", () => {
  const servers = ["chrome", "chrome-devtools"];
  expect(ompMcpToolOrigin("mcp__chrome_devtools_new_page", servers)).toEqual({
    serverName: "chrome-devtools",
    toolName: "new_page",
  });
  expect(ompMcpToolOrigin("mcp__chrome_open", servers)).toEqual({
    serverName: "chrome",
    toolName: "open",
  });
  expect(ompMcpToolOrigin("mcp__t3-code__html_render", servers)).toBeUndefined();
  expect(ompMcpToolOrigin("bash", servers)).toBeUndefined();
});
