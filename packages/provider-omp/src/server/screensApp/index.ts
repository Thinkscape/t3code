/**
 * The `omp-ui` MCP App: one self-contained document (CSP allows no external resources).
 * Each module is browser JavaScript source text, joined here inside one strict-mode IIFE.
 */
import { SCREENS_APP_ADVISOR_JS } from "./advisorScreen.ts";
import { SCREENS_APP_AGENTS_JS } from "./agentsScreen.ts";
import { SCREENS_APP_CORE_JS } from "./core.ts";
import { SCREENS_APP_MODEL_ROLES_JS } from "./modelRolesScreen.ts";
import { SCREENS_APP_SETTINGS_JS } from "./settingsScreen.ts";
import { SCREENS_APP_CSS } from "./style.ts";

const script = [
  '(function () {\n"use strict";',
  SCREENS_APP_CORE_JS,
  SCREENS_APP_SETTINGS_JS,
  SCREENS_APP_MODEL_ROLES_JS,
  SCREENS_APP_ADVISOR_JS,
  SCREENS_APP_AGENTS_JS,
  "boot();\n})();",
].join("\n");

export const OMP_SCREENS_APP_HTML = [
  "<!doctype html>",
  '<html lang="en">',
  "<head>",
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  "<title>omp</title>",
  `<style>${SCREENS_APP_CSS}</style>`,
  "</head>",
  "<body>",
  '<div id="app"></div>',
  `<script>${script}</script>`,
  "</body>",
  "</html>",
].join("\n");
