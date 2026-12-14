/**
 * `agents` screen: omp's /agents hub. Enabled state and overrides staged for one `agents_apply`;
 * "New agent" runs the generation job, then saves the server-held spec with `agents_save`.
 */
export const SCREENS_APP_AGENTS_JS = String.raw`
var AGENT_SOURCES = [
  { id: "project", label: "Project" },
  { id: "user", label: "User" },
  { id: "bundled", label: "Bundled" },
];
var OVERRIDE_KINDS = ["model", "prewalk", "advisor"];

SCREENS.agents = {
  title: "Agents",
  mount: function () {
    var state = {
      base: null,
      disabled: {},      // name → desired disabled flag (only entries that differ)
      overrides: { model: {}, prewalk: {}, advisor: {} },  // name → staged override ("" clears)
      custom: {},        // "kind:name" → pattern field shown for prewalk/advisor
      invalid: {},       // "overrides.model.<name>" / "disabled[i]" → message
      filter: "",
      busy: false,
      loadError: null,
      gen: null,         // { description, jobId?, status, text?, spec?, error?, scope, savedPath? }
    };

    function agentsList() { return state.base ? state.base.agents || [] : []; }

    function isDirty() {
      return Object.keys(state.disabled).length > 0 || OVERRIDE_KINDS.some(function (kind) { return Object.keys(state.overrides[kind]).length > 0; });
    }

    function clearDraft() {
      state.disabled = {};
      state.overrides = { model: {}, prewalk: {}, advisor: {} };
      state.custom = {};
      state.invalid = {};
    }

    /** Drop staged values that the reloaded rows already hold. */
    function pruneDraft() {
      var byName = {};
      agentsList().forEach(function (a) { byName[a.name] = a; });
      Object.keys(state.disabled).forEach(function (name) {
        if (!byName[name] || byName[name].disabled === state.disabled[name]) delete state.disabled[name];
      });
      OVERRIDE_KINDS.forEach(function (kind) {
        Object.keys(state.overrides[kind]).forEach(function (name) {
          var agent = byName[name];
          if (!agent || ((agent.overrides || {})[kind] || "") === state.overrides[kind][name]) delete state.overrides[kind][name];
        });
      });
    }

    function load(keepDraft) {
      state.loadError = null;
      if (!state.base) render();
      return callTool("agents_get", {}).then(function (data) {
        state.base = data;
        if (keepDraft) pruneDraft();
        else clearDraft();
        render();
      }, function (error) {
        state.loadError = error;
        showError(error, { what: "Loading agents failed", retry: function () { load(keepDraft); } });
        render();
      });
    }

    function isDisabled(agent) {
      return Object.prototype.hasOwnProperty.call(state.disabled, agent.name) ? state.disabled[agent.name] : !!agent.disabled;
    }

    function overrideValue(agent, kind) {
      var staged = state.overrides[kind];
      if (Object.prototype.hasOwnProperty.call(staged, agent.name)) return staged[agent.name];
      return (agent.overrides || {})[kind] || "";
    }

    function setDisabled(agent, disabled) {
      if (!!agent.disabled === disabled) delete state.disabled[agent.name];
      else state.disabled[agent.name] = disabled;
      render();
    }

    function setOverride(agent, kind, value) {
      var trimmed = String(value).trim();
      delete state.invalid["overrides." + kind + "." + agent.name];
      if (((agent.overrides || {})[kind] || "") === trimmed) delete state.overrides[kind][agent.name];
      else state.overrides[kind][agent.name] = trimmed;
      render();
    }

    function apply() {
      if (!isDirty() || state.busy) return;
      var args = { revision: state.base.revision };
      if (Object.keys(state.disabled).length) {
        // The complete desired disabled set among discovered agents.
        args.disabled = agentsList().filter(isDisabled).map(function (a) { return a.name; });
      }
      var overrides = {};
      OVERRIDE_KINDS.forEach(function (kind) {
        if (Object.keys(state.overrides[kind]).length) overrides[kind] = clone(state.overrides[kind]);
      });
      if (Object.keys(overrides).length) args.overrides = overrides;
      state.busy = true;
      clearBanner();
      render();
      callTool("agents_apply", args).then(function (result) {
        state.busy = false;
        state.base = { revision: result.revision, agents: result.agents };
        clearDraft();
        showNotice("Saved agent settings.");
        render();
      }, function (error) {
        state.busy = false;
        var disabledNames = args.disabled || [];
        state.invalid = showError(error, {
          what: "Saving failed",
          retry: apply,
          label: function (path) {
            var m = /^disabled\[(\d+)\]$/.exec(path);
            return m && disabledNames[Number(m[1])] ? "disable " + disabledNames[Number(m[1])] : path;
          },
        });
        render();
      });
    }

    // ─── New agent ──────────────────────────────────────────────────────

    function startGeneration() {
      var gen = state.gen;
      var description = gen.description.trim();
      if (!description) { showBanner("error", "Describe what the agent should do."); return; }
      gen.status = "starting";
      gen.error = null;
      gen.text = "";
      gen.spec = null;
      gen.savedPath = null;
      render();
      callTool("agents_generate_start", { description: description }).then(function (job) {
        gen.jobId = job.jobId;
        gen.status = "running";
        render();
        return pollJob("agents_generate_status", job.jobId, function (status) {
          if (state.gen !== gen) return;
          if (typeof status.text === "string" && status.text !== gen.text) { gen.text = status.text; render(); }
        });
      }).then(function (status) {
        if (state.gen !== gen) return;
        gen.status = "done";
        gen.spec = status.spec || null;
        if (typeof status.text === "string") gen.text = status.text;
        if (!gen.spec) { gen.status = "failed"; gen.error = "The model returned no usable agent spec."; }
        render();
      }, function (error) {
        if (state.gen !== gen) return;
        gen.status = gen.jobId ? "failed" : "idle";
        gen.error = error.message;
        if (!gen.jobId) showError(error, { what: "Starting generation failed", retry: startGeneration });
        render();
      });
    }

    function saveGenerated() {
      var gen = state.gen;
      if (!gen || !gen.jobId || !gen.spec) return;
      gen.status = "saving";
      render();
      callTool("agents_save", { jobId: gen.jobId, scope: gen.scope }).then(function (result) {
        gen.status = "saved";
        gen.savedPath = result.path;
        state.base = { revision: typeof result.revision === "string" ? result.revision : state.base.revision, agents: result.agents || agentsList() };
        pruneDraft();
        showNotice("Created " + gen.spec.identifier + (result.path ? " at " + result.path : "") + ".");
        state.gen = null;
        render();
      }, function (error) {
        gen.status = "done";
        showError(error, { what: "Saving the agent failed", retry: saveGenerated });
        render();
      });
    }

    function generatorCard() {
      var gen = state.gen;
      var running = gen.status === "starting" || gen.status === "running";
      return h("div", { class: "card sub" },
        h("h2", { text: "New agent" }),
        h("label", { class: "stack" },
          h("span", { class: "label", text: "What should this agent do, and when should omp use it?" }),
          h("textarea", { fk: "ag-gen-desc", rows: 4, disabled: running || gen.status === "saving", value: gen.description, placeholder: "e.g. Reviews database migrations for locking and rollback safety before they merge.", oninput: function (event) { gen.description = event.target.value; } })
        ),
        h("div", { class: "inline" },
          h("button", { type: "button", class: gen.spec ? "" : "primary", fk: "ag-gen-go", disabled: running || gen.status === "saving", onclick: startGeneration },
            running ? h("span", { class: "spin", text: "Drafting…" }) : gen.spec || gen.status === "failed" ? "Draft again" : "Draft agent"),
          h("button", { type: "button", fk: "ag-gen-cancel", disabled: gen.status === "saving", text: "Close", onclick: function () { state.gen = null; render(); } })
        ),
        running ? h("div", { class: "muted small", text: "Generating with your model; this can take a minute. Closing this panel does not stop the job." }) : null,
        gen.error ? h("div", { class: "banner error" }, h("div", { class: "msg", text: gen.error })) : null,
        gen.text && !gen.spec ? h("pre", { attrs: { "data-sk": "ag-gen-text" }, text: gen.text }) : null,
        gen.spec ? h("div", { class: "stack" },
          h("div", { class: "grid" },
            h("span", { class: "label", text: "Identifier" }), h("code", { text: gen.spec.identifier }),
            h("span", { class: "label", text: "When to use" }), h("span", { text: gen.spec.whenToUse })
          ),
          h("details", null, h("summary", { text: "System prompt" }), h("pre", { text: gen.spec.systemPrompt })),
          h("div", { class: "inline" },
            h("span", { class: "label", text: "Save to" }),
            selectControl([{ value: "project", label: "This project (.omp/agents)" }, { value: "user", label: "My user agents" }], gen.scope, function (value) { gen.scope = value; render(); }, { fk: "ag-gen-scope", label: "Save scope", disabled: gen.status === "saving" }),
            h("button", { type: "button", class: "primary", fk: "ag-gen-save", disabled: gen.status === "saving", onclick: saveGenerated },
              gen.status === "saving" ? h("span", { class: "spin", text: "Saving…" }) : "Create agent")
          )
        ) : null
      );
    }

    // ─── Rows ───────────────────────────────────────────────────────────

    function onOffControl(agent, kind) {
      var value = overrideValue(agent, kind);
      var customKey = kind + ":" + agent.name;
      var mode = value === "" ? "" : value === "on" || value === "off" ? value : "pattern";
      if (state.custom[customKey] && mode === "") mode = "pattern";
      var fk = "ag:" + agent.name + ":" + kind;
      return h("div", { class: "inline" },
        selectControl([
          { value: "", label: "Agent default" },
          { value: "on", label: "On" },
          { value: "off", label: "Off" },
          { value: "pattern", label: "Model pattern…" },
        ], mode, function (next) {
          if (next === "pattern") { state.custom[customKey] = true; if (mode !== "pattern") setOverride(agent, kind, ""); else render(); return; }
          delete state.custom[customKey];
          setOverride(agent, kind, next);
        }, { fk: fk + ":mode", disabled: state.busy, label: kind + " override for " + agent.name }),
        mode === "pattern" ? h("input", {
          type: "text",
          fk: fk + ":pattern",
          disabled: state.busy,
          value: value === "on" || value === "off" ? "" : value,
          placeholder: "provider/model or @role",
          attrs: { "aria-label": kind + " model pattern for " + agent.name },
          onchange: function (event) { setOverride(agent, kind, event.target.value); },
          onkeydown: function (event) { if (event.key === "Enter") event.target.blur(); },
        }) : null
      );
    }

    function agentRow(agent) {
      var disabled = isDisabled(agent);
      var effective = agent.effective || {};
      var dirty = Object.prototype.hasOwnProperty.call(state.disabled, agent.name) ||
        OVERRIDE_KINDS.some(function (kind) { return Object.prototype.hasOwnProperty.call(state.overrides[kind], agent.name); });
      var errors = OVERRIDE_KINDS.map(function (kind) { return state.invalid["overrides." + kind + "." + agent.name]; }).filter(Boolean);
      var modelValue = overrideValue(agent, "model");
      return h("div", { class: "row" + (dirty ? " dirty" : "") },
        h("div", { class: "info" },
          h("div", { class: "inline" }, h("span", { class: "label", text: agent.name }), disabled ? badge("disabled", "warn") : null),
          agent.description ? h("div", { class: "desc", text: agent.description }) : null,
          agent.filePath ? h("div", { class: "mono muted small", text: agent.filePath }) : null,
          h("div", { class: "meta" },
            badge("model: " + (effective.model || effective.modelPatterns || "session model"), effective.model ? "accent" : "", effective.modelPatterns ? "Patterns: " + effective.modelPatterns : undefined),
            badge("prewalk: " + (effective.prewalk || "off"), effective.prewalk ? "accent" : ""),
            badge("advisor: " + (effective.advisor || "off"), effective.advisor ? "accent" : "")
          ),
          errors.map(function (message) { return h("div", { class: "err", text: message }); }),
          agent.promptPreview ? h("details", null, h("summary", { class: "small muted", text: "Prompt preview" }), h("pre", { text: agent.promptPreview })) : null
        ),
        h("div", { class: "ctl" },
          h("label", { class: "check" }, "Enabled", switchControl(!disabled, function (on) { setDisabled(agent, !on); }, { fk: "ag:" + agent.name + ":enabled", disabled: state.busy, label: "Enable " + agent.name })),
          h("label", { class: "inline" }, h("span", { class: "small muted", text: "Model" }),
            h("input", {
              type: "text",
              fk: "ag:" + agent.name + ":model",
              disabled: state.busy,
              value: modelValue,
              placeholder: effective.modelPatterns || "session model",
              attrs: { "aria-label": "Model override for " + agent.name, title: "Comma-separated model patterns; empty uses the agent's own." },
              onchange: function (event) { setOverride(agent, "model", event.target.value); },
              onkeydown: function (event) { if (event.key === "Enter") event.target.blur(); },
            })
          ),
          h("label", { class: "inline" }, h("span", { class: "small muted", text: "Prewalk" }), onOffControl(agent, "prewalk")),
          h("label", { class: "inline" }, h("span", { class: "small muted", text: "Advisor" }), onOffControl(agent, "advisor"))
        )
      );
    }

    function render() {
      if (!state.base) {
        setBody(state.loadError ? null : loading());
        renderFooter();
        return;
      }
      var needle = state.filter.toLowerCase();
      var visible = agentsList().filter(function (agent) {
        return !needle || (agent.name + " " + (agent.description || "")).toLowerCase().indexOf(needle) >= 0;
      });
      setBody([
        h("div", { class: "inline" },
          h("input", { type: "search", fk: "ag-filter", placeholder: "Search agents", value: state.filter, style: "flex:1", attrs: { "aria-label": "Search agents" }, oninput: function (event) { state.filter = event.target.value; render(); } }),
          state.gen ? null : h("button", { type: "button", fk: "ag-new", disabled: state.busy, text: "+ New agent", onclick: function () {
            state.gen = { description: "", status: "idle", scope: "project", text: "", spec: null, error: null };
            render();
            var area = document.querySelector('[data-fk="ag-gen-desc"]');
            if (area) area.focus();
          } })
        ),
        state.gen ? generatorCard() : null,
        h("div", { class: "scroll", attrs: { "data-sk": "ag-body" } },
          visible.length ? null : h("div", { class: "empty", text: agentsList().length ? "No agents match." : "No agents found." }),
          AGENT_SOURCES.map(function (source) {
            var group = visible.filter(function (agent) { return agent.source === source.id; });
            return group.length ? [h("h3", { text: source.label + " (" + group.length + ")" }), group.map(agentRow)] : null;
          })
        ),
      ]);
      renderFooter();
    }

    function renderFooter() {
      if (!state.base || !isDirty()) { setFooter(null); return; }
      var lines = [];
      Object.keys(state.disabled).forEach(function (name) {
        lines.push(h("li", null, h("b", { text: name }), state.disabled[name] ? ": disable" : ": enable"));
      });
      OVERRIDE_KINDS.forEach(function (kind) {
        Object.keys(state.overrides[kind]).forEach(function (name) {
          var value = state.overrides[kind][name];
          lines.push(h("li", null, h("b", { text: name }), " " + kind + ": " + (value === "" ? "clear override" : value)));
        });
      });
      setFooter([
        h("div", { class: "muted small", text: "Pending changes" }),
        h("ul", { class: "diff" }, lines),
        h("div", { class: "actions" },
          h("button", { type: "button", class: "primary", fk: "ag-apply", disabled: state.busy, onclick: apply }, state.busy ? h("span", { class: "spin", text: "Saving…" }) : "Apply " + plural(lines.length, "change")),
          h("button", { type: "button", fk: "ag-discard", disabled: state.busy, text: "Discard", onclick: function () { clearDraft(); render(); } })
        ),
      ]);
      renderHeader();
    }

    load(false);
    return { isDirty: isDirty, reload: function (keepDraft) { clearBanner(); return load(keepDraft); } };
  },
};
`;
