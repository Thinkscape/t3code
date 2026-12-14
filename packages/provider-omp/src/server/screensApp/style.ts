/**
 * The card's stylesheet: colors, fonts and radius come only from `hostContext.styles.variables`;
 * `--fb-*` are per-theme fallbacks for a host that sends none. `--color-background-info` is a
 * solid hue in T3, so info text sits on `--info-surface` (that hue tinted into the page).
 */
export const SCREENS_APP_CSS = String.raw`
:root {
  --fb-bg: #ffffff; --fb-bg2: #f6f6f7; --fb-bg3: #ececee; --fb-text: #18181b; --fb-text2: #5f5f68;
  --fb-border: #dcdce0; --fb-input: #c9c9cf; --fb-ring: #3b82f6; --fb-danger-bg: #fdecec;
  --fb-danger: #b42318; --fb-warn-bg: #fff6e0; --fb-warn: #8a5a00; --fb-info-bg: #3b82f6; --fb-info: #1d4ed8;
  --fb-success: #15803d;
  --bg: var(--color-background-primary, var(--fb-bg));
  --bg2: var(--color-background-secondary, var(--fb-bg2));
  --bg3: var(--color-background-tertiary, var(--fb-bg3));
  --text: var(--color-text-primary, var(--fb-text));
  --text2: var(--color-text-secondary, var(--fb-text2));
  --border: var(--color-border-primary, var(--fb-border));
  --input: var(--color-border-secondary, var(--fb-input));
  --ring: var(--color-ring-primary, var(--fb-ring));
  --danger-bg: var(--color-background-danger, var(--fb-danger-bg));
  --danger: var(--color-text-danger, var(--fb-danger));
  --warn-bg: var(--color-background-warning, var(--fb-warn-bg));
  --warn: var(--color-text-warning, var(--fb-warn));
  --info-bg: var(--color-background-info, var(--fb-info-bg));
  --info: var(--color-text-info, var(--fb-info));
  --info-surface: color-mix(in srgb, var(--info-bg) 12%, var(--bg));
  --success: var(--color-text-success, var(--fb-success));
  --inverse-bg: var(--color-background-inverse, var(--fb-text));
  --inverse: var(--color-text-inverse, var(--fb-bg));
  --radius: var(--border-radius-md, 8px);
  --ctl: 30px;
  color-scheme: light;
}
:root[data-theme="dark"] {
  --fb-bg: #18181b; --fb-bg2: #202024; --fb-bg3: #2a2a30; --fb-text: #f4f4f5; --fb-text2: #a1a1aa;
  --fb-border: #34343b; --fb-input: #45454d; --fb-ring: #60a5fa; --fb-danger-bg: #3a1716;
  --fb-danger: #fca5a5; --fb-warn-bg: #3a2c0c; --fb-warn: #fcd34d; --fb-info-bg: #3b82f6; --fb-info: #93c5fd;
  --fb-success: #86efac;
  color-scheme: dark;
}
:root.touch { --ctl: 40px; }
@media (pointer: coarse) { :root { --ctl: 40px; } }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--bg); color: var(--text); }
body { font: 13px/1.45 var(--font-sans, system-ui, -apple-system, "Segoe UI", sans-serif); -webkit-text-size-adjust: 100%; }
:root.fullscreen, :root.fullscreen body { height: 100%; overflow: hidden; }
#app { display: flex; flex-direction: column; min-width: 0; }
:root.fullscreen #app { height: 100%; }
.mono, code, pre { font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 12px; }
pre { white-space: pre-wrap; word-break: break-word; margin: 0; padding: 8px; background: var(--bg2); border: 1px solid var(--border); border-radius: var(--radius); max-height: 320px; overflow: auto; }
header.top { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 8px 12px; border-bottom: 1px solid var(--border); }
header.top h1 { font-size: 14px; font-weight: 600; margin: 0; }
header.top .env { color: var(--text2); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 40ch; }
header.top .spacer { flex: 1; }
main { padding: 8px 12px 12px; display: flex; flex-direction: column; gap: 10px; min-height: 0; }
:root.fullscreen main { flex: 1; overflow: auto; }
.scroll { max-height: 560px; overflow: auto; overscroll-behavior: contain; }
:root.fullscreen .scroll { max-height: none; overflow: visible; }
footer.bar { position: sticky; bottom: 0; background: var(--bg); border-top: 1px solid var(--border); padding: 8px 12px; display: flex; flex-direction: column; gap: 6px; }
footer.bar .actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
footer.bar ul.diff { margin: 0; padding-left: 18px; max-height: 140px; overflow: auto; color: var(--text2); }
footer.bar ul.diff b { color: var(--text); font-weight: 600; }
button, select, input, textarea { font: inherit; color: inherit; }
button { min-height: var(--ctl); padding: 0 12px; border: 1px solid var(--input); border-radius: var(--radius); background: var(--bg2); cursor: pointer; white-space: nowrap; }
button:hover:not(:disabled) { background: var(--bg3); }
button.primary { background: var(--inverse-bg); color: var(--inverse); border-color: var(--inverse-bg); }
button.primary:hover:not(:disabled) { background: var(--inverse-bg); opacity: .9; }
button.danger { color: var(--danger); }
button.link { border: none; background: none; padding: 0 4px; text-decoration: underline; min-height: 0; }
button.icon { padding: 0; width: var(--ctl); }
button:disabled, select:disabled, input:disabled, textarea:disabled { opacity: .5; cursor: not-allowed; }
select, input[type="text"], input[type="search"], input[type="number"], textarea { min-height: var(--ctl); border: 1px solid var(--input); border-radius: var(--radius); background: var(--bg); padding: 4px 8px; min-width: 0; max-width: 100%; }
textarea { width: 100%; min-height: 80px; resize: vertical; line-height: 1.4; }
input[type="number"] { width: 9ch; }
input.wide, select.wide { width: 100%; }
:focus-visible { outline: 2px solid var(--ring); outline-offset: 1px; }
input[type="checkbox"], input[type="radio"] { width: 16px; height: 16px; margin: 0; accent-color: var(--inverse-bg); }
:root.touch input[type="checkbox"], :root.touch input[type="radio"] { width: 22px; height: 22px; }
label.check { display: inline-flex; align-items: center; gap: 8px; min-height: var(--ctl); cursor: pointer; }
.switch { position: relative; width: 40px; height: 22px; min-height: 0; padding: 0; border-radius: 11px; background: var(--bg3); border: 1px solid var(--input); flex: none; }
:root.touch .switch { width: 52px; height: 30px; border-radius: 15px; }
.switch::after { content: ""; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: var(--text2); transition: left .12s; }
:root.touch .switch::after { width: 24px; height: 24px; }
.switch[aria-checked="true"] { background: var(--inverse-bg); border-color: var(--inverse-bg); }
.switch[aria-checked="true"]::after { left: 20px; background: var(--inverse); }
:root.touch .switch[aria-checked="true"]::after { left: 24px; }
.switch:hover:not(:disabled) { background: var(--bg3); }
.switch[aria-checked="true"]:hover:not(:disabled) { background: var(--inverse-bg); }
.tabs { display: flex; gap: 4px; flex-wrap: wrap; border-bottom: 1px solid var(--border); padding-bottom: 6px; }
.tabs button { border-color: transparent; background: none; }
.tabs button[aria-selected="true"] { background: var(--bg3); border-color: var(--border); font-weight: 600; }
.seg { display: inline-flex; border: 1px solid var(--input); border-radius: var(--radius); overflow: hidden; }
.seg button { border: none; border-radius: 0; background: none; }
.seg button[aria-pressed="true"] { background: var(--bg3); font-weight: 600; }
h2 { font-size: 13px; font-weight: 600; margin: 12px 0 4px; }
h3 { font-size: 12px; font-weight: 600; margin: 10px 0 2px; color: var(--text2); text-transform: uppercase; letter-spacing: .04em; }
.section { display: flex; flex-direction: column; gap: 6px; }
.section > * { flex-shrink: 0; }
.row { display: flex; gap: 12px; align-items: flex-start; justify-content: space-between; padding: 8px 0; border-bottom: 1px solid var(--border); }
.row.dirty { box-shadow: inset 3px 0 0 var(--ring); padding-left: 8px; }
.row .info { flex: 1 1 220px; min-width: 0; }
.row .ctl { flex: 0 1 auto; display: flex; flex-direction: column; align-items: flex-end; gap: 4px; max-width: 60%; }
.row .label { font-weight: 600; }
.row .desc { color: var(--text2); }
.row .warn { color: var(--warn); }
.row .err { color: var(--danger); }
.row .meta { display: flex; gap: 4px; flex-wrap: wrap; margin-top: 2px; }
@media (max-width: 560px) {
  .row { flex-direction: column; }
  .row .ctl { align-items: stretch; max-width: 100%; width: 100%; }
}
.badge { display: inline-block; font-size: 11px; padding: 0 6px; border-radius: 999px; border: 1px solid var(--border); color: var(--text2); background: var(--bg2); white-space: nowrap; }
.badge.accent { color: var(--info); background: var(--info-surface); border-color: transparent; }
.badge.warn { color: var(--warn); background: var(--warn-bg); border-color: transparent; }
.badge.ok { color: var(--success); }
.badge.danger { color: var(--danger); background: var(--danger-bg); border-color: transparent; }
.muted { color: var(--text2); }
.small { font-size: 12px; }
.banner { border-radius: var(--radius); padding: 8px 10px; display: flex; gap: 8px; align-items: flex-start; flex-wrap: wrap; }
.banner .msg { flex: 1 1 200px; }
.banner.error { background: var(--danger-bg); color: var(--danger); }
.banner.warn { background: var(--warn-bg); color: var(--warn); }
.banner.info { background: var(--info-surface); color: var(--info); }
.banner ul { margin: 4px 0 0; padding-left: 18px; }
.confirm { border: 1px solid var(--border); border-radius: var(--radius); padding: 10px; background: var(--bg2); display: flex; flex-direction: column; gap: 8px; }
.confirm .actions { display: flex; gap: 8px; flex-wrap: wrap; }
.card { border: 1px solid var(--border); border-radius: var(--radius); padding: 10px; display: flex; flex-direction: column; gap: 8px; background: var(--bg); }
.card.sub { background: var(--bg2); }
.grid { display: grid; grid-template-columns: minmax(120px, max-content) 1fr; gap: 6px 12px; align-items: center; }
@media (max-width: 560px) { .grid { grid-template-columns: 1fr; } }
.inline { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.stack { display: flex; flex-direction: column; gap: 4px; }
.optlist { display: flex; flex-direction: column; gap: 2px; border: 1px solid var(--border); border-radius: var(--radius); padding: 4px; max-height: 280px; overflow: auto; width: 100%; min-width: 240px; }
.optlist label { display: flex; gap: 8px; align-items: flex-start; padding: 4px 6px; border-radius: var(--radius); cursor: pointer; min-height: var(--ctl); }
.optlist label:hover { background: var(--bg2); }
.optlist input { margin-top: 2px; flex: none; }
.optlist .desc { color: var(--text2); font-size: 12px; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: 6px 8px 6px 0; border-bottom: 1px solid var(--border); vertical-align: top; }
th { font-weight: 600; color: var(--text2); font-size: 12px; }
.tablewrap { overflow-x: auto; flex: none; }
.picker { display: flex; flex-direction: column; gap: 6px; }
.picker .results { display: flex; flex-direction: column; max-height: 260px; overflow: auto; border: 1px solid var(--border); border-radius: var(--radius); }
.picker .results button { border: none; border-radius: 0; text-align: left; display: flex; flex-direction: column; align-items: flex-start; justify-content: center; padding: 4px 8px; background: none; white-space: normal; }
.picker .results button[aria-selected="true"] { background: var(--bg3); }
.empty { color: var(--text2); padding: 12px 0; }
.spin::before { content: ""; display: inline-block; width: 10px; height: 10px; border: 2px solid currentColor; border-right-color: transparent; border-radius: 50%; animation: spin .8s linear infinite; margin-right: 6px; vertical-align: -1px; }
@keyframes spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .spin::before { animation: none; } .switch::after { transition: none; } }
details > summary { cursor: pointer; min-height: var(--ctl); display: flex; align-items: center; }
.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
`;
