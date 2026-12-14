import { describe, expect, it } from "@effect/vitest";

import { OMP_SCREENS_APP_HTML } from "./index.ts";

const scripts = [...OMP_SCREENS_APP_HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
  (match) => match[1] ?? "",
);

describe("OMP_SCREENS_APP_HTML", () => {
  it("is one complete, self-contained document", () => {
    expect(OMP_SCREENS_APP_HTML.startsWith("<!doctype html>")).toBe(true);
    expect(OMP_SCREENS_APP_HTML).toMatch(
      /<html[^>]*>[\s\S]*<head>[\s\S]*<\/head>[\s\S]*<body>[\s\S]*<\/body>\s*<\/html>$/,
    );
    // CSP default-src 'none': nothing may load from elsewhere.
    expect(OMP_SCREENS_APP_HTML).not.toMatch(/https?:\/\//i);
    expect(OMP_SCREENS_APP_HTML).not.toMatch(/\b(?:src|href)\s*=/i);
    expect(OMP_SCREENS_APP_HTML).not.toMatch(/@import|url\(/i);
    expect(new TextEncoder().encode(OMP_SCREENS_APP_HTML).byteLength).toBeLessThan(300 * 1024);
  });

  it("never sets info text on T3's solid info hue", () => {
    // T3's --color-background-info is blue-500; blue-700 text on it is about 1.8:1.
    const rules = [...OMP_SCREENS_APP_HTML.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
    const infoText = rules.filter(([, , body]) => /(?:^|;)\s*color:\s*var\(--info\)/.test(body!));
    expect(infoText.map(([, selector]) => selector!.trim())).toEqual([
      ".badge.accent",
      ".banner.info",
    ]);
    for (const [, , body] of infoText) {
      expect(body).toMatch(/background:\s*var\(--info-surface\)/);
    }
    expect(OMP_SCREENS_APP_HTML).toContain(
      "--info-surface: color-mix(in srgb, var(--info-bg) 12%, var(--bg));",
    );
    expect(OMP_SCREENS_APP_HTML).not.toMatch(
      /background:\s*var\(--(?:info-bg|color-background-info)\)/,
    );
  });

  it("carries exactly one script, and it parses", () => {
    expect(scripts).toHaveLength(1);
    // A syntax error in any screen module would leave every card blank.
    expect(() => new Function(scripts[0]!)).not.toThrow();
  });

  it("speaks the MCP Apps bridge T3's host implements", () => {
    for (const method of [
      "ui/initialize",
      "ui/notifications/initialized",
      "tools/call",
      "ui/request-display-mode",
      "ui/notifications/size-changed",
      "ui/notifications/tool-input",
      "ui/notifications/tool-result",
      "ui/notifications/host-context-changed",
      "ui/resource-teardown",
      "ui/notifications/request-teardown",
    ]) {
      expect(scripts[0]).toContain(JSON.stringify(method));
    }
  });

  it("calls every omp-ui app tool by its contract name", () => {
    for (const tool of [
      "settings_get",
      "settings_apply",
      "model_picker",
      "roles_get",
      "roles_apply",
      "roles_refresh_start",
      "roles_refresh_status",
      "advisor_get",
      "advisor_save",
      "agents_get",
      "agents_apply",
      "agents_generate_start",
      "agents_generate_status",
      "agents_save",
    ]) {
      expect(scripts[0]).toContain(JSON.stringify(tool));
    }
  });
});
