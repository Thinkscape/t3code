/**
 * `advisor` screen: omp's /advisor configure editor for one WATCHDOG.yml (project or user); fields
 * it does not show round-trip untouched. Save → `advisor_save`. Stats refresh only on demand.
 */
export const SCREENS_APP_ADVISOR_JS = String.raw`
var REVIEW_MODES = [
  { value: "turn", label: "Every turn", description: "Review every primary turn (tool-call round)." },
  { value: "agent-end", label: "Agent end", description: "Review only at agent end (once per run)." },
];
var SYNC_BACKLOG = [
  { value: "", label: "Inherit (advisor.syncBacklog setting)" },
  { value: "off", label: "off: never wait" },
  { value: "1", label: "1: wait until fewer than 1 remain" },
  { value: "3", label: "3: wait until fewer than 3 remain" },
  { value: "5", label: "5: wait until fewer than 5 remain" },
  { value: "strict", label: "strict: wait for all, no cap" },
];

SCREENS.advisor = {
  title: "Advisor",
  mount: function () {
    var state = {
      scope: "project",
      base: null,
      doc: null,
      saved: null,       // JSON of the doc as loaded, for dirty checks
      chooser: null,     // { index, node }
      busy: false,
      loadError: null,
      statsSeq: 0,
      statsLoading: false,
    };

    function editableDoc(doc) {
      var copy = clone(doc || { advisors: [] });
      delete copy.warnings;
      if (!Array.isArray(copy.advisors)) copy.advisors = [];
      return copy;
    }

    function isDirty() {
      return !!state.doc && JSON.stringify(normalized(state.doc)) !== state.saved;
    }

    /** The doc as saved: empty text and default values dropped like the terminal editor does. */
    function normalized(doc) {
      var out = clone(doc);
      if (typeof out.instructions === "string" && !out.instructions.trim()) delete out.instructions;
      if (out.maxNotesPerUpdate === undefined || out.maxNotesPerUpdate === null) delete out.maxNotesPerUpdate;
      out.advisors = out.advisors.map(function (advisor) {
        var a = clone(advisor);
        ["instructions", "model"].forEach(function (key) {
          if (typeof a[key] === "string" && !a[key].trim()) delete a[key];
        });
        ["maxNotesPerUpdate", "reviewInterval", "reviewMode", "syncBacklog", "enabled", "tools"].forEach(function (key) {
          if (a[key] === undefined || a[key] === null) delete a[key];
        });
        return a;
      });
      return out;
    }

    function load(scope, keepDraft) {
      state.loadError = null;
      if (!state.base || state.base.scope !== scope) { state.base = null; render(); }
      return callTool("advisor_get", { scope: scope }).then(function (data) {
        state.scope = scope;
        state.base = data;
        state.saved = JSON.stringify(normalized(editableDoc(data.doc)));
        if (!keepDraft || !state.doc) { state.doc = editableDoc(data.doc); state.chooser = null; }
        render();
      }, function (error) {
        state.loadError = error;
        showError(error, { what: "Loading the advisor config failed", retry: function () { load(scope, keepDraft); } });
        render();
      });
    }

    /** On demand only: app tool calls reset T3's idle timer, so polling would keep omp alive. */
    function refreshStats() {
      if (!state.base || state.busy) return;
      var seq = ++state.statsSeq;
      var scope = state.scope;
      state.statsLoading = true;
      render();
      callTool("advisor_get", { scope: scope }).then(function (data) {
        if (seq !== state.statsSeq) return;
        state.statsLoading = false;
        if (scope !== state.scope || !state.base) { render(); return; }
        var changedElsewhere = data.revision !== state.base.revision;
        state.base.stats = data.stats;
        if (changedElsewhere && !isDirty()) {
          state.base = data;
          state.doc = editableDoc(data.doc);
          state.saved = JSON.stringify(normalized(state.doc));
        } else if (changedElsewhere) {
          showBanner("warn", "This file changed elsewhere. Reload to see it; your changes are kept.", [
            { label: "Reload, keep my changes", onClick: function () { load(state.scope, true); } },
          ]);
        }
        render();
      }, function (error) {
        if (seq !== state.statsSeq) return;
        state.statsLoading = false;
        showError(error, { what: "Refreshing stats failed", retry: refreshStats });
        render();
      });
    }

    function switchScope(next) {
      if (next === state.scope) return;
      var go = function () { state.doc = null; clearBanner(); load(next, false); };
      if (isDirty()) {
        askConfirm("Switch to the " + next + " file and discard unsaved changes to the " + state.scope + " file?", "Discard and switch", go);
        return;
      }
      go();
    }

    function save() {
      if (state.busy) return;
      var doc = normalized(state.doc);
      var unnamed = doc.advisors.findIndex(function (a) { return !String(a.name || "").trim(); });
      if (unnamed >= 0) { showBanner("error", "Advisor " + (unnamed + 1) + " needs a name."); return; }
      state.busy = true;
      clearBanner();
      render();
      callTool("advisor_save", { scope: state.scope, revision: state.base.revision, doc: doc }).then(function (result) {
        state.busy = false;
        state.base = result.state;
        state.doc = editableDoc(result.state.doc);
        state.saved = JSON.stringify(normalized(state.doc));
        state.chooser = null;
        showNotice("Saved " + (result.state.path || "WATCHDOG.yml") + "; advisors were rebuilt.");
        render();
      }, function (error) {
        state.busy = false;
        showError(error, { what: "Saving failed", retry: save });
        render();
      });
    }

    function edit(change) {
      change(state.doc);
      render();
    }

    function numberOrUndefined(text) {
      var trimmed = String(text).trim();
      if (!trimmed) return undefined;
      var n = Number(trimmed);
      return Number.isInteger(n) && n >= 1 ? n : NaN;
    }

    // ─── Advisor card ───────────────────────────────────────────────────

    function toolsEditor(advisor, index) {
      var available = state.base.availableToolNames || [];
      var defaults = state.base.defaultToolNames || [];
      var selected = Array.isArray(advisor.tools) ? advisor.tools : defaults;
      var commit = function (next) {
        // Mirrors the terminal: empty grants none, exactly the defaults clears the key.
        if (next.length === 0) advisor.tools = [];
        else if (next.length === defaults.length && next.every(function (n) { return defaults.indexOf(n) >= 0; })) delete advisor.tools;
        else advisor.tools = available.filter(function (n) { return next.indexOf(n) >= 0; });
        render();
      };
      return h("div", { class: "stack" },
        h("div", { class: "muted small" },
          "Default: " + (defaults.length ? defaults.join(", ") : "none"),
          Array.isArray(advisor.tools) ? [" · ", h("button", { type: "button", class: "link", text: "Use defaults", onclick: function () { delete advisor.tools; render(); } })] : " (in use)"
        ),
        h("div", { class: "optlist", attrs: { role: "group", "aria-label": "Tools", "data-sk": "adv-tools-" + index } },
          available.map(function (name) {
            var on = selected.indexOf(name) >= 0;
            return h("label", null,
              h("input", { type: "checkbox", fk: "adv:" + index + ":tool:" + name, checked: on, disabled: state.busy, onchange: function (event) {
                var next = selected.filter(function (n) { return n !== name; });
                if (event.target.checked) next.push(name);
                commit(next);
              } }),
              h("span", { class: "mono", text: name }),
              defaults.indexOf(name) >= 0 ? badge("default") : null
            );
          })
        )
      );
    }

    function advisorCard(advisor, index) {
      var fk = "adv:" + index + ":";
      var modelLabel = advisor.model && advisor.model.trim() ? advisor.model : (state.base.defaultModelLabel || "advisor role default") + " (default)";
      var chooser = state.chooser && state.chooser.index === index ? state.chooser.node : null;
      var openChooser = function () {
        state.chooser = {
          index: index,
          node: modelChooser({
            key: "adv-chooser",
            thinking: true,
            confirmLabel: "Use model",
            onCancel: function () { state.chooser = null; render(); },
            onPick: function (pick) { advisor.model = pick.selector; state.chooser = null; render(); },
          }),
        };
        render();
      };
      var notes = advisor.maxNotesPerUpdate;
      return h("div", { class: "card" },
        h("div", { class: "inline" },
          switchControl(advisor.enabled !== false, function (on) { edit(function () { if (on) delete advisor.enabled; else advisor.enabled = false; }); }, { fk: fk + "enabled", disabled: state.busy, label: "Enable advisor " + (advisor.name || index + 1) }),
          h("input", { type: "text", fk: fk + "name", value: advisor.name || "", placeholder: "Name", disabled: state.busy, style: "flex:1", attrs: { "aria-label": "Advisor name" }, oninput: function (event) { advisor.name = event.target.value; renderFooter(); } }),
          h("button", { type: "button", class: "icon", fk: fk + "up", disabled: state.busy || index === 0, attrs: { "aria-label": "Move up" }, text: "↑", onclick: function () { edit(function (doc) { doc.advisors = moveItem(doc.advisors, index, -1); }); } }),
          h("button", { type: "button", class: "icon", fk: fk + "down", disabled: state.busy || index === state.doc.advisors.length - 1, attrs: { "aria-label": "Move down" }, text: "↓", onclick: function () { edit(function (doc) { doc.advisors = moveItem(doc.advisors, index, 1); }); } }),
          h("button", { type: "button", class: "danger", fk: fk + "delete", disabled: state.busy, text: "Delete", onclick: function () { state.chooser = null; edit(function (doc) { doc.advisors.splice(index, 1); }); } })
        ),
        h("div", { class: "grid" },
          h("span", { class: "label", text: "Model" }),
          h("div", { class: "inline" },
            h("code", { text: modelLabel }),
            h("button", { type: "button", fk: fk + "model", disabled: state.busy, text: "Choose", onclick: openChooser }),
            advisor.model ? h("button", { type: "button", class: "link", fk: fk + "model-reset", text: "Use advisor-role default", onclick: function () { edit(function () { delete advisor.model; }); } }) : null
          ),
          h("span", { class: "label", text: "Review" }),
          h("div", { class: "inline" },
            selectControl(REVIEW_MODES, advisor.reviewMode || "turn", function (value) { edit(function () { if (value === "turn") delete advisor.reviewMode; else advisor.reviewMode = value; }); }, { fk: fk + "review", disabled: state.busy, label: "Review mode" }),
            h("label", { class: "inline" }, "every",
              h("input", { type: "number", min: "1", step: "1", fk: fk + "interval", disabled: state.busy, value: String(advisor.reviewInterval || 1), attrs: { "aria-label": "Review interval" }, onchange: function (event) {
                var n = numberOrUndefined(event.target.value);
                if (n !== n) { showBanner("error", "Review interval must be a positive whole number."); render(); return; }
                edit(function () { if (n === undefined || n === 1) delete advisor.reviewInterval; else advisor.reviewInterval = n; });
              } }),
              "eligible updates")
          ),
          h("span", { class: "label", text: "Sync backlog" }),
          selectControl(SYNC_BACKLOG, advisor.syncBacklog || "", function (value) { edit(function () { if (value) advisor.syncBacklog = value; else delete advisor.syncBacklog; }); }, { fk: fk + "sync", disabled: state.busy, label: "Sync backlog" }),
          h("span", { class: "label", text: "Max notes per update" }),
          h("input", { type: "number", min: "1", step: "1", fk: fk + "notes", disabled: state.busy, value: notes === undefined ? "" : String(notes), placeholder: "4", attrs: { "aria-label": "Max notes per update" }, onchange: function (event) {
            var n = numberOrUndefined(event.target.value);
            if (n !== n) { showBanner("error", "Max notes must be a positive whole number."); render(); return; }
            edit(function () { if (n === undefined) delete advisor.maxNotesPerUpdate; else advisor.maxNotesPerUpdate = n; });
          } })
        ),
        chooser,
        h("details", { open: Array.isArray(advisor.tools) ? true : undefined }, h("summary", { text: "Tools: " + (Array.isArray(advisor.tools) ? (advisor.tools.length ? advisor.tools.join(", ") : "none") : "defaults") }), toolsEditor(advisor, index)),
        h("label", { class: "stack" }, h("span", { class: "label", text: "Instructions" }),
          h("textarea", { fk: fk + "instructions", disabled: state.busy, value: advisor.instructions || "", rows: 4, placeholder: "What this advisor watches for (specializes the shared instructions).", oninput: function (event) { advisor.instructions = event.target.value; renderFooter(); } })
        )
      );
    }

    function statsSection() {
      var stats = state.base.stats || [];
      if (!stats.length) return h("div", { class: "muted small", text: "No advisors are running in this session." });
      return h("div", { class: "tablewrap" }, h("table", null,
        h("thead", null, h("tr", null, h("th", { text: "Advisor" }), h("th", { text: "Status" }), h("th", { text: "Tokens in / out / cached" }), h("th", { text: "Context" }), h("th", { text: "Cost" }))),
        h("tbody", null, stats.map(function (s) {
          var tokens = s.tokens || {};
          var pct = s.contextWindow ? Math.round((s.contextTokens || 0) / s.contextWindow * 100) : null;
          return h("tr", null,
            h("td", { text: s.name }),
            h("td", null, badge(s.status)),
            h("td", { class: "mono", text: formatCount(tokens.input) + " / " + formatCount(tokens.output) + " / " + formatCount(tokens.cacheRead) }),
            h("td", { class: "mono", text: formatCount(s.contextTokens) + (s.contextWindow ? " / " + formatCount(s.contextWindow) + " (" + pct + "%)" : "") }),
            h("td", { class: "mono", text: "$" + (typeof s.cost === "number" ? s.cost.toFixed(4) : "0") })
          );
        }))
      ));
    }

    function render() {
      var scopeSwitch = h("div", { class: "inline" },
        h("span", { class: "label", text: "File" }),
        h("div", { class: "seg", attrs: { role: "group", "aria-label": "Config scope" } },
          ["project", "user"].map(function (scope) {
            return h("button", { type: "button", fk: "adv-scope:" + scope, disabled: state.busy, attrs: { "aria-pressed": state.scope === scope ? "true" : "false" }, text: scope === "project" ? "Project" : "User", onclick: function () { switchScope(scope); } });
          })
        ),
        state.base && state.base.path ? h("code", { class: "muted", text: state.base.path }) : null
      );
      if (!state.base || !state.doc) {
        setBody([scopeSwitch, state.loadError ? null : loading()]);
        renderFooter();
        return;
      }
      var doc = state.doc;
      var warnings = state.base.doc && Array.isArray(state.base.doc.warnings) ? state.base.doc.warnings : [];
      setBody([
        scopeSwitch,
        warnings.length ? h("div", { class: "banner warn" }, h("div", { class: "msg" }, h("div", { text: "Problems found while loading this file (affected entries were dropped):" }), h("ul", null, warnings.map(function (w) { return h("li", { text: w }); })))) : null,
        h("div", { class: "scroll section", attrs: { "data-sk": "adv-body" } },
          h("h2", { text: "Shared" }),
          h("label", { class: "stack" }, h("span", { class: "label", text: "Shared instructions" }),
            h("textarea", { fk: "adv-instructions", disabled: state.busy, value: doc.instructions || "", rows: 4, placeholder: "Instructions every advisor in this file gets.", oninput: function (event) { doc.instructions = event.target.value; renderFooter(); } })
          ),
          h("div", { class: "inline" },
            h("span", { class: "label", text: "Max notes per update" }),
            h("input", { type: "number", min: "1", step: "1", fk: "adv-notes", disabled: state.busy, value: doc.maxNotesPerUpdate === undefined ? "" : String(doc.maxNotesPerUpdate), placeholder: "4", attrs: { "aria-label": "Max notes per update for all advisors" }, onchange: function (event) {
              var n = numberOrUndefined(event.target.value);
              if (n !== n) { showBanner("error", "Max notes must be a positive whole number."); render(); return; }
              edit(function () { if (n === undefined) delete doc.maxNotesPerUpdate; else doc.maxNotesPerUpdate = n; });
            } })
          ),
          h("h2", { text: "Advisors" }),
          doc.advisors.length ? null : h("div", { class: "empty", text: "No advisors in this file. Add one below." }),
          doc.advisors.map(advisorCard),
          h("div", null, h("button", { type: "button", fk: "adv-add", disabled: state.busy, text: "+ Add advisor", onclick: function () {
            edit(function (d) { d.advisors.push({ name: "Advisor " + (d.advisors.length + 1) }); });
          } })),
          h("div", { class: "inline" },
            h("h2", { text: "Stats" }),
            h("button", { type: "button", fk: "adv-stats", disabled: state.busy || state.statsLoading, onclick: refreshStats },
              state.statsLoading ? h("span", { class: "spin", text: "Refreshing" }) : "Refresh stats")
          ),
          statsSection()
        ),
      ]);
      renderFooter();
    }

    function renderFooter() {
      if (!isDirty()) { setFooter(null); renderHeader(); return; }
      setFooter([
        h("div", { class: "muted small", text: "Unsaved changes to the " + state.scope + " WATCHDOG.yml" + (state.base && state.base.path ? " (" + state.base.path + ")" : "") }),
        h("div", { class: "actions" },
          h("button", { type: "button", class: "primary", fk: "adv-save", disabled: state.busy, onclick: save }, state.busy ? h("span", { class: "spin", text: "Saving…" }) : "Save and apply"),
          h("button", { type: "button", fk: "adv-discard", disabled: state.busy, text: "Discard", onclick: function () {
            state.doc = editableDoc(state.base.doc);
            state.chooser = null;
            render();
          } })
        ),
      ]);
      renderHeader();
    }

    load(state.scope, false);
    return { isDirty: isDirty, reload: function (keepDraft) { clearBanner(); return load(state.scope, keepDraft); } };
  },
};
`;
