/**
 * Shared client runtime: the MCP Apps guest bridge (matches `client-runtime/src/mcpApps/host.ts`),
 * DOM helpers, the shell and the model chooser. No backticks or `${` inside (`String.raw`).
 */
export const SCREENS_APP_CORE_JS = String.raw`
var CONTRACT_VERSION = 1;
var MCP_APP_PROTOCOL_VERSION = "2026-01-26";
var SCREENS = {};

// ─── Bridge ────────────────────────────────────────────────────────────────

var bridge = (function () {
  var nextId = 1;
  var pending = new Map();
  var handlers = {};
  var requestHandlers = {};
  function post(message) {
    window.parent.postMessage(message, "*");
  }
  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var message = event.data;
    if (!message || message.jsonrpc !== "2.0") return;
    if (typeof message.method !== "string") {
      if (message.id === undefined) return;
      var waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error) waiter.reject(new BridgeError(message.error.message || "Request failed.", message.error.code));
      else waiter.resolve(message.result);
      return;
    }
    var params = message.params && typeof message.params === "object" ? message.params : {};
    if (message.id !== undefined && message.id !== null) {
      var handle = requestHandlers[message.method];
      if (!handle) {
        post({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found: " + message.method } });
        return;
      }
      Promise.resolve()
        .then(function () { return handle(params); })
        .then(
          function (result) { post({ jsonrpc: "2.0", id: message.id, result: result || {} }); },
          function (error) { post({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: String(error && error.message || error) } }); }
        );
      return;
    }
    var handler = handlers[message.method];
    if (handler) handler(params);
  });
  return {
    request: function (method, params) {
      return new Promise(function (resolve, reject) {
        var id = nextId++;
        pending.set(id, { resolve: resolve, reject: reject });
        post({ jsonrpc: "2.0", id: id, method: method, params: params || {} });
      });
    },
    notify: function (method, params) {
      post({ jsonrpc: "2.0", method: method, params: params || {} });
    },
    on: function (method, handler) { handlers[method] = handler; },
    onRequest: function (method, handler) { requestHandlers[method] = handler; },
  };
})();

function BridgeError(message, code) {
  this.name = "BridgeError";
  this.message = message;
  this.rpcCode = code;
}
BridgeError.prototype = Object.create(Error.prototype);

/** A failed tool call: an omp error code ("stale_revision", "invalid", …) or a host-side reason. */
function AppError(code, message, details) {
  this.name = "AppError";
  this.code = code;
  this.message = message;
  this.details = details;
}
AppError.prototype = Object.create(Error.prototype);

function hostFailureCode(message) {
  if (/not running|send a message in the thread/i.test(message)) return "session-stopped";
  if (/declined by the user/i.test(message)) return "declined";
  if (/document was closed/i.test(message)) return "closed";
  return "request-failed";
}

function resultText(result) {
  var content = result && Array.isArray(result.content) ? result.content : [];
  for (var i = 0; i < content.length; i++) {
    if (content[i] && content[i].type === "text" && typeof content[i].text === "string") return content[i].text;
  }
  return "";
}

/** Calls an omp-ui tool; resolves with its structuredContent, rejects with an AppError. */
function callTool(name, args) {
  return bridge.request("tools/call", { name: name, arguments: args || {} }).then(
    function (result) {
      if (result && result.isError) {
        var sc = result.structuredContent && typeof result.structuredContent === "object" ? result.structuredContent : {};
        throw new AppError(
          typeof sc.code === "string" ? sc.code : "error",
          typeof sc.message === "string" && sc.message ? sc.message : resultText(result) || "The request failed.",
          sc.details
        );
      }
      return result && result.structuredContent && typeof result.structuredContent === "object" ? result.structuredContent : {};
    },
    function (error) {
      var message = error && error.message ? error.message : "Request failed.";
      throw new AppError(hostFailureCode(message), message);
    }
  );
}

// ─── DOM helpers ───────────────────────────────────────────────────────────

/**
 * h("button", { class: "primary", onclick: fn, attrs: { "aria-label": "x" } }, children…); null
 * children are skipped. "fk" sets data-fk, the key that keeps focus and caret across re-renders.
 */
function h(tag, props) {
  var node = document.createElement(tag);
  if (props) {
    for (var key in props) {
      var value = props[key];
      if (value === undefined || value === null || value === false && key !== "value" && key !== "checked") continue;
      if (key === "class") node.className = value;
      else if (key === "text") node.textContent = value;
      else if (key === "fk") node.setAttribute("data-fk", value);
      else if (key === "attrs") { for (var name in value) if (value[name] !== undefined && value[name] !== null && value[name] !== false) node.setAttribute(name, value[name] === true ? "" : String(value[name])); }
      else if (key === "style") node.setAttribute("style", value);
      else if (key.slice(0, 2) === "on" && typeof value === "function") node.addEventListener(key.slice(2), value);
      else if (key === "value" || key === "checked" || key === "disabled" || key === "selected" || key === "type" || key === "placeholder" || key === "id" || key === "title" || key === "rows" || key === "min" || key === "max" || key === "step" || key === "name" || key === "htmlFor") node[key] = value;
      else node.setAttribute(key, value === true ? "" : String(value));
    }
  }
  for (var i = 2; i < arguments.length; i++) append(node, arguments[i]);
  return node;
}

function append(parent, child) {
  if (child === undefined || child === null || child === false || child === true) return;
  if (Array.isArray(child)) { for (var i = 0; i < child.length; i++) append(parent, child[i]); return; }
  parent.appendChild(typeof child === "string" || typeof child === "number" ? document.createTextNode(String(child)) : child);
}

/** Replaces a container's children, keeping focus, caret and scroll positions by data-fk / data-sk. */
function renderInto(container, content) {
  var active = document.activeElement;
  var focusKey = active && active.getAttribute ? active.getAttribute("data-fk") : null;
  var selection = null;
  if (focusKey && typeof active.selectionStart === "number") {
    try { selection = [active.selectionStart, active.selectionEnd]; } catch (e) { selection = null; }
  }
  var scrolls = {};
  var scrolled = container.querySelectorAll("[data-sk]");
  for (var i = 0; i < scrolled.length; i++) scrolls[scrolled[i].getAttribute("data-sk")] = scrolled[i].scrollTop;
  container.textContent = "";
  append(container, content);
  var restored = container.querySelectorAll("[data-sk]");
  for (var j = 0; j < restored.length; j++) {
    var top = scrolls[restored[j].getAttribute("data-sk")];
    if (top) restored[j].scrollTop = top;
  }
  if (focusKey) {
    var next = container.querySelector('[data-fk="' + cssEscape(focusKey) + '"]');
    if (next && !next.disabled) {
      next.focus({ preventScroll: true });
      if (selection && typeof next.setSelectionRange === "function") {
        try { next.setSelectionRange(selection[0], selection[1]); } catch (e) { /* not a text field */ }
      }
    }
  }
}

function cssEscape(value) {
  return String(value).replace(/["\\]/g, "\\$&");
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function debounce(fn, ms) {
  var timer = null;
  return function () {
    clearTimeout(timer);
    timer = setTimeout(fn, ms);
  };
}

function moveItem(list, index, delta) {
  var target = index + delta;
  if (target < 0 || target >= list.length) return list;
  var next = list.slice();
  var item = next[index];
  next[index] = next[target];
  next[target] = item;
  return next;
}

/** An on/off switch button. */
function switchControl(checked, onChange, options) {
  options = options || {};
  return h("button", {
    class: "switch",
    type: "button",
    fk: options.fk,
    disabled: options.disabled,
    attrs: { role: "switch", "aria-checked": checked ? "true" : "false", "aria-label": options.label },
    onclick: function () { onChange(!checked); },
  });
}

function selectControl(options, value, onChange, props) {
  props = props || {};
  var found = false;
  var nodes = options.map(function (option) {
    if (option.value === value) found = true;
    return h("option", { value: option.value, selected: option.value === value, text: option.label === undefined ? option.value : option.label });
  });
  if (!found && value !== undefined && value !== null) nodes.unshift(h("option", { value: String(value), selected: true, text: String(value) }));
  return h("select", {
    fk: props.fk,
    class: props.class,
    disabled: props.disabled,
    attrs: { "aria-label": props.label },
    onchange: function (event) { onChange(event.target.value); },
  }, nodes);
}

function badge(text, kind, title) {
  return h("span", { class: "badge" + (kind ? " " + kind : ""), text: text, title: title });
}

function plural(count, word) {
  return count + " " + word + (count === 1 ? "" : "s");
}

function formatCount(value) {
  if (typeof value !== "number" || !isFinite(value)) return "0";
  if (value >= 1000000) return (Math.round(value / 100000) / 10) + "M";
  if (value >= 1000) return (Math.round(value / 100) / 10) + "k";
  return String(value);
}

function formatTime(ms) {
  if (typeof ms !== "number") return "";
  try { return new Date(ms).toLocaleString(); } catch (e) { return ""; }
}

// ─── Shell ─────────────────────────────────────────────────────────────────

var shell = {
  input: null,
  hostContext: {},
  screen: null,
  screenApi: null,
  banner: null,
  prompt: null,
  timers: [],
};

function isTouch() {
  var caps = shell.hostContext.deviceCapabilities;
  if (caps && typeof caps.touch === "boolean") return caps.touch;
  return window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
}

function displayMode() {
  return shell.hostContext.displayMode || "inline";
}

function canFullscreen() {
  var modes = shell.hostContext.availableDisplayModes;
  return Array.isArray(modes) && modes.indexOf("fullscreen") >= 0;
}

function applyHostContext(changes) {
  if (!changes || typeof changes !== "object") return;
  for (var key in changes) shell.hostContext[key] = changes[key];
  var root = document.documentElement;
  if (changes.styles && changes.styles.variables) {
    var variables = changes.styles.variables;
    for (var name in variables) {
      if (/^--[\w-]+$/.test(name) && typeof variables[name] === "string") root.style.setProperty(name, variables[name]);
    }
  }
  if (changes.theme === "light" || changes.theme === "dark") {
    root.setAttribute("data-theme", changes.theme);
    root.style.colorScheme = changes.theme;
  }
  root.classList.toggle("touch", !!isTouch());
  root.classList.toggle("fullscreen", displayMode() === "fullscreen");
  if ("displayMode" in changes || "availableDisplayModes" in changes) renderHeader();
}

function initialTheme() {
  try {
    var scheme = new URLSearchParams(location.search).get("t3-color-scheme");
    if (scheme === "light" || scheme === "dark") document.documentElement.setAttribute("data-theme", scheme);
    else if (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) document.documentElement.setAttribute("data-theme", "dark");
  } catch (e) { /* opaque origin without a query */ }
}

var els = {};

function buildShell() {
  var app = document.getElementById("app");
  els.header = h("header", { class: "top" });
  els.banner = h("div", { attrs: { role: "alert", "aria-live": "polite" } });
  els.prompt = h("div");
  els.body = h("div", { class: "section" });
  els.main = h("main", null, els.banner, els.prompt, els.body);
  els.footer = h("footer", { class: "bar", hidden: true });
  app.textContent = "";
  append(app, [els.header, els.main, els.footer]);
  renderHeader();
}

function screenTitle() {
  if (shell.screen && SCREENS[shell.screen]) return SCREENS[shell.screen].title;
  return "omp";
}

function renderHeader() {
  if (!els.header) return;
  var input = shell.input || {};
  var dirty = shell.screenApi && shell.screenApi.isDirty();
  var fullscreen = displayMode() === "fullscreen";
  renderInto(els.header, [
    h("h1", { text: screenTitle() }),
    typeof input.environment === "string" && input.environment
      ? h("span", { class: "env", text: input.environment, title: input.environment })
      : null,
    dirty ? badge("Unsaved changes", "accent") : null,
    h("span", { class: "spacer" }),
    shell.screenApi
      ? h("button", { type: "button", fk: "hdr-reload", onclick: onReloadClick, text: "Reload" })
      : null,
    canFullscreen() && shell.screenApi
      ? h("button", {
          type: "button",
          fk: "hdr-fullscreen",
          onclick: fullscreen ? exitFullscreen : onFullscreenClick,
          text: fullscreen ? "Exit full screen" : "Open full screen",
        })
      : null,
    // In full screen the host's own chrome exits; Close only collapses the inline card.
    fullscreen ? null : h("button", { type: "button", fk: "hdr-close", onclick: onCloseClick, text: "Close" }),
  ]);
}

/** Asks the host to collapse the card; every T3 client shows "app was closed · Show app" instead. */
function onCloseClick() {
  if (shell.screenApi && shell.screenApi.isDirty()) {
    askConfirm("Close and discard your unsaved changes?", "Discard and close", requestTeardown);
    return;
  }
  requestTeardown();
}

function requestTeardown() {
  bridge.notify("ui/notifications/request-teardown", {});
}

function onReloadClick() {
  if (!shell.screenApi) return;
  if (shell.screenApi.isDirty()) {
    askConfirm("Reload and discard your unsaved changes?", "Discard and reload", function () {
      shell.screenApi.reload(false);
    }, "Reload, keep changes", function () {
      shell.screenApi.reload(true);
    });
    return;
  }
  shell.screenApi.reload(false);
}

function requestFullscreen() {
  bridge.request("ui/request-display-mode", { mode: "fullscreen" }).then(function (result) {
    if (result && result.mode) applyHostContext({ displayMode: result.mode });
  }, function (error) {
    showBanner("error", "Full screen is not available: " + (error && error.message || "the host refused."));
  });
}

function onFullscreenClick() {
  // iOS reloads the document when it goes full screen, which loses a staged draft.
  if (isTouch() && shell.screenApi && shell.screenApi.isDirty()) {
    askConfirm(
      "Opening full screen may reload this card on this device and lose your unsaved changes. Apply them first, or continue anyway?",
      "Open full screen anyway",
      requestFullscreen
    );
    return;
  }
  requestFullscreen();
}

function exitFullscreen() {
  bridge.request("ui/request-display-mode", { mode: "inline" }).then(function (result) {
    if (result && result.mode) applyHostContext({ displayMode: result.mode });
  }, function () { /* the host's own chrome still exits */ });
}

/** An inline confirmation (sandboxed frames cannot open window.confirm). */
function askConfirm(message, okLabel, onOk, altLabel, onAlt) {
  var done = function (fn) {
    return function () {
      renderInto(els.prompt, null);
      if (fn) fn();
    };
  };
  renderInto(els.prompt, h("div", { class: "confirm", attrs: { role: "alertdialog", "aria-label": message } },
    h("div", { text: message }),
    h("div", { class: "actions" },
      h("button", { type: "button", class: "primary", fk: "confirm-ok", onclick: done(onOk), text: okLabel }),
      altLabel ? h("button", { type: "button", onclick: done(onAlt), text: altLabel }) : null,
      h("button", { type: "button", onclick: done(null), text: "Cancel" })
    )
  ));
  var ok = els.prompt.querySelector('[data-fk="confirm-ok"]');
  if (ok) ok.focus();
}

function clearBanner() {
  renderInto(els.banner, null);
}

/** kind: "error" | "warn" | "info"; actions: [{ label, onClick }]; list: extra lines. */
function showBanner(kind, message, actions, list) {
  renderInto(els.banner, h("div", { class: "banner " + kind },
    h("div", { class: "msg" },
      h("div", { text: message }),
      list && list.length ? h("ul", null, list.map(function (line) { return h("li", { text: line }); })) : null
    ),
    (actions || []).map(function (action) {
      return h("button", { type: "button", onclick: function () { clearBanner(); action.onClick(); }, text: action.label });
    }),
    h("button", { type: "button", class: "icon", attrs: { "aria-label": "Dismiss" }, onclick: clearBanner, text: "×" })
  ));
}

/**
 * Shows a failed request. A staged draft always stays; "retry" re-runs the failed step.
 * Returns the invalid details (path → message) for screens that mark rows.
 */
function showError(error, context) {
  context = context || {};
  var code = error && error.code;
  var message = error && error.message ? error.message : String(error);
  if (code === "declined") {
    showBanner("info", "Cancelled. Nothing was changed.");
    return {};
  }
  if (code === "stale_revision") {
    showBanner(
      "warn",
      "This configuration changed elsewhere (another client, omp process or a file edit). Reload to get the latest; your unsaved changes are kept and re-applied on top.",
      [{ label: "Reload, keep my changes", onClick: function () { if (shell.screenApi) shell.screenApi.reload(true); } }]
    );
    return {};
  }
  if (code === "session-stopped" || code === "closed") {
    showBanner(
      "warn",
      "The omp session for this thread is not running. Send a message in this thread to reconnect, then try again. Your unsaved changes are kept.",
      context.retry ? [{ label: "Try again", onClick: context.retry }] : []
    );
    return {};
  }
  var byPath = {};
  var lines = [];
  if (code === "invalid" && Array.isArray(error.details)) {
    error.details.forEach(function (detail) {
      if (!detail || typeof detail !== "object") return;
      var path = typeof detail.path === "string" ? detail.path : "";
      var text = typeof detail.message === "string" ? detail.message : "invalid";
      if (path) byPath[path] = text;
      lines.push((context.label ? context.label(path) : path) + ": " + text);
    });
  }
  showBanner("error", (context.what ? context.what + ": " : "") + message, context.retry ? [{ label: "Try again", onClick: context.retry }] : [], lines);
  return byPath;
}

function showNotice(message) {
  showBanner("info", message);
}

/** The sticky footer: pending-change summary and actions. Pass null to hide it. */
function setFooter(content) {
  els.footer.hidden = !content;
  renderInto(els.footer, content);
}

function setBody(content) {
  renderInto(els.body, content);
  renderHeader();
}

/** Job polling only (pollJob): app tool calls reset T3's idle timer. Stops on teardown. */
function every(ms, fn) {
  var id = setInterval(fn, ms);
  shell.timers.push(id);
  return function () {
    clearInterval(id);
    shell.timers = shell.timers.filter(function (t) { return t !== id; });
  };
}

/** Polls a job's status tool every second until it is no longer running. */
function pollJob(statusTool, jobId, onUpdate) {
  return new Promise(function (resolve, reject) {
    var busy = false;
    var stop = every(1000, function () {
      if (busy) return;
      busy = true;
      callTool(statusTool, { jobId: jobId }).then(function (status) {
        busy = false;
        if (onUpdate) onUpdate(status);
        if (status.status === "running") return;
        stop();
        if (status.status === "failed") reject(new AppError("job_failed", status.error || "The job failed."));
        else resolve(status);
      }, function (error) {
        busy = false;
        stop();
        reject(error);
      });
    });
  });
}

function showOutdated(text) {
  shell.screenApi = null;
  setFooter(null);
  renderHeader();
  setBody(h("div", { class: "banner warn" }, h("div", { class: "msg", text: text || "This card is outdated: run the command again." })));
}

function loading(text) {
  return h("div", { class: "empty spin", text: text || "Loading…" });
}

// ─── Model chooser (model_picker) ──────────────────────────────────────────

/**
 * Search-as-you-type model list backed by model_picker; returns its root node, which redraws itself.
 * opts: key, thinking, scopes, initialScope, confirmLabel, onPick({ selector, scope, … }), onCancel.
 */
function modelChooser(opts) {
  var state = { query: "", rows: [], total: 0, loading: true, error: null, selected: null, thinking: "", scope: opts.initialScope || (opts.scopes && opts.scopes[0]) || undefined, seq: 0 };
  var root = h("div", { class: "picker card sub" });
  var key = opts.key || "chooser";

  function search() {
    var seq = ++state.seq;
    state.loading = true;
    draw();
    callTool("model_picker", { query: state.query, limit: 40 }).then(function (result) {
      if (seq !== state.seq) return;
      state.loading = false;
      state.error = null;
      state.rows = Array.isArray(result.rows) ? result.rows.filter(function (row) { return !row.role; }) : [];
      state.total = typeof result.total === "number" ? result.total : state.rows.length;
      draw();
    }, function (error) {
      if (seq !== state.seq) return;
      state.loading = false;
      state.error = error;
      draw();
    });
  }
  var searchSoon = debounce(search, 200);

  function selector() {
    if (!state.selected) return "";
    var base = state.selected.provider + "/" + state.selected.id;
    return state.thinking ? base + ":" + state.thinking : base;
  }

  function draw() {
    var selected = state.selected;
    var levels = selected && Array.isArray(selected.thinking) ? selected.thinking : [];
    renderInto(root, [
      h("div", { class: "inline" },
        h("input", {
          type: "search",
          class: "wide",
          fk: key + "-q",
          placeholder: "Search models (provider/ limits to a provider)",
          value: state.query,
          attrs: { "aria-label": "Search models" },
          oninput: function (event) { state.query = event.target.value; searchSoon(); },
          onkeydown: function (event) {
            if (event.key === "Enter" && state.rows[0] && !state.selected) { event.preventDefault(); pick(state.rows[0]); }
            if (event.key === "Escape" && opts.onCancel) opts.onCancel();
          },
        })
      ),
      state.error ? h("div", { class: "banner error" }, h("div", { class: "msg", text: "Model search failed: " + state.error.message })) : null,
      h("div", { class: "results", attrs: { role: "listbox", "aria-label": "Models", "data-sk": key + "-results" } },
        state.loading && state.rows.length === 0 ? loading("Searching…") : null,
        !state.loading && state.rows.length === 0 && !state.error ? h("div", { class: "empty", text: "No models match." }) : null,
        state.rows.map(function (row, index) {
          var isSelected = selected && selected.provider === row.provider && selected.id === row.id;
          return h("button", {
            type: "button",
            fk: key + "-r" + index,
            attrs: { role: "option", "aria-selected": isSelected ? "true" : "false" },
            onclick: function () { pick(row); },
          },
            h("span", null, row.name || row.id, row.current ? " " : null, row.current ? badge("current") : null,
              (row.roles || []).map(function (role) { return [" ", badge(role.label || role.role, role.auto ? "" : "accent")]; })),
            h("span", { class: "mono muted", text: row.provider + "/" + row.id })
          );
        })
      ),
      state.total > state.rows.length ? h("div", { class: "muted small", text: "Showing " + state.rows.length + " of " + state.total + "; refine the search." }) : null,
      selected
        ? h("div", { class: "inline" },
            h("span", null, "Selected: ", h("code", { text: selected.provider + "/" + selected.id })),
            opts.thinking !== false && levels.length
              ? selectControl(
                  [{ value: "", label: "Model default thinking" }].concat(levels.map(function (level) { return { value: level, label: "Thinking: " + level }; })),
                  state.thinking,
                  function (value) { state.thinking = value; draw(); },
                  { fk: key + "-thinking", label: "Thinking level" }
                )
              : null,
            opts.scopes && opts.scopes.length > 1
              ? selectControl(
                  opts.scopes.map(function (scope) { return { value: scope, label: scope === "project" ? "Save for this project" : "Save globally" }; }),
                  state.scope,
                  function (value) { state.scope = value; draw(); },
                  { fk: key + "-scope", label: "Scope" }
                )
              : null
          )
        : null,
      h("div", { class: "inline" },
        h("button", {
          type: "button",
          class: "primary",
          fk: key + "-ok",
          disabled: !selected,
          text: opts.confirmLabel || "Use model",
          onclick: function () {
            opts.onPick({ selector: selector(), provider: selected.provider, id: selected.id, thinkingLevel: state.thinking || undefined, scope: state.scope });
          },
        }),
        opts.onCancel ? h("button", { type: "button", text: "Cancel", onclick: opts.onCancel }) : null
      ),
    ]);
  }

  function pick(row) {
    state.selected = row;
    state.thinking = "";
    draw();
  }

  draw();
  search();
  return root;
}

// ─── Boot ──────────────────────────────────────────────────────────────────

function routeToolInput(args) {
  var input = args && typeof args === "object" ? args : {};
  shell.input = input;
  if (input.contractVersion !== CONTRACT_VERSION || typeof input.screen !== "string" || !SCREENS[input.screen]) {
    shell.screen = null;
    showOutdated("This card is outdated: run the command again.");
    return;
  }
  if (shell.screen === input.screen && shell.screenApi) {
    renderHeader();
    return;
  }
  shell.screen = input.screen;
  clearBanner();
  setFooter(null);
  shell.screenApi = SCREENS[input.screen].mount();
  renderHeader();
}

function reportSize() {
  var app = document.getElementById("app");
  var last = { width: 0, height: 0 };
  var send = function () {
    var rect = app.getBoundingClientRect();
    var size = { width: Math.ceil(rect.width), height: Math.ceil(rect.height) };
    if (size.width === last.width && size.height === last.height) return;
    last = size;
    bridge.notify("ui/notifications/size-changed", size);
  };
  if (typeof ResizeObserver === "function") new ResizeObserver(send).observe(app);
  send();
}

function boot() {
  initialTheme();
  buildShell();
  setBody(loading("Connecting…"));
  bridge.on("ui/notifications/tool-input", function (params) {
    routeToolInput(params.arguments);
  });
  bridge.on("ui/notifications/tool-input-partial", function () { /* the full input follows */ });
  bridge.on("ui/notifications/tool-result", function () { /* screen tools return no data */ });
  bridge.on("ui/notifications/tool-cancelled", function () { /* nothing runs on the card's behalf */ });
  bridge.on("ui/notifications/host-context-changed", applyHostContext);
  bridge.onRequest("ui/resource-teardown", function () {
    shell.timers.forEach(function (id) { clearInterval(id); });
    shell.timers = [];
    return {};
  });
  bridge.onRequest("ping", function () { return {}; });
  bridge.request("ui/initialize", {
    protocolVersion: MCP_APP_PROTOCOL_VERSION,
    appInfo: { name: "omp-screens", version: String(CONTRACT_VERSION) },
    appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
  }).then(function (result) {
    applyHostContext(result && result.hostContext);
    bridge.notify("ui/notifications/initialized", {});
    reportSize();
  }, function (error) {
    setBody(h("div", { class: "banner error" }, h("div", { class: "msg", text: "This card could not connect to T3 Code: " + (error && error.message || "no host") })));
  });
}
`;
