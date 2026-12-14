/**
 * `settings` screen: omp's /settings panel in `settings_get` order. The client-side draft is
 * re-sent as `settings_get {draft}` after each edit; Apply sends `settings_apply`.
 */
export const SCREENS_APP_SETTINGS_JS = String.raw`
var PROVENANCE_REASON = {
  project: "Set in this project's settings; edit it there.",
  overlay: "Set by T3 Code's omp config overlay.",
  env: "Set by an environment variable.",
  runtime: "Set by a command-line flag for this session.",
};

SCREENS.settings = {
  title: "Settings",
  mount: function () {
    var state = {
      panel: null,          // last settings_get response (visibility, options, order)
      stored: {},           // path → stored entry (value, provenance, writable) from the last undrafted load
      revision: "",
      draft: {},            // path → display value to set
      unset: {},            // path → true: reset the global value to its default
      tab: null,
      filter: "",
      open: {},             // path → submenu list expanded
      invalid: {},          // path → server validation message
      busy: false,
      loadError: null,
      refreshSeq: 0,
    };

    function isDirty() {
      return Object.keys(state.draft).length > 0 || Object.keys(state.unset).length > 0;
    }

    function entryLabel(path) {
      var entry = state.stored[path];
      return entry ? entry.label : path;
    }

    function load(keepDraft) {
      state.loadError = null;
      if (!state.panel) setBody(loading());
      var draft = keepDraft ? visibilityDraft() : undefined;
      return callTool("settings_get", {}).then(function (panel) {
        adoptStored(panel);
        if (!keepDraft) { state.draft = {}; state.unset = {}; state.invalid = {}; }
        else pruneDraft();
        state.panel = panel;
        render();
        if (keepDraft && isDirty()) return refreshVisibility(draft);
      }, function (error) {
        state.loadError = error;
        showError(error, { what: "Loading settings failed", retry: function () { load(keepDraft); } });
        render();
      });
    }

    function adoptStored(panel) {
      state.revision = panel.revision;
      state.stored = {};
      (panel.entries || []).forEach(function (entry) { state.stored[entry.path] = entry; });
      if (!state.tab || !(panel.tabs || []).some(function (tab) { return tab.id === state.tab; })) {
        state.tab = panel.tabs && panel.tabs[0] ? panel.tabs[0].id : null;
      }
    }

    /** Drop draft values that now equal the stored value, and edits to rows that became read-only. */
    function pruneDraft() {
      Object.keys(state.draft).forEach(function (path) {
        var entry = state.stored[path];
        if (!entry || !entry.writable || entry.secret || sameJson(entry.value, state.draft[path])) delete state.draft[path];
      });
      Object.keys(state.unset).forEach(function (path) {
        var entry = state.stored[path];
        if (!entry || !entry.writable || entry.provenance !== "global") delete state.unset[path];
      });
    }

    function visibilityDraft() {
      var draft = clone(state.draft);
      // Invalid draft entries are ignored for visibility, so a raw default is safe to pass.
      Object.keys(state.unset).forEach(function (path) {
        if (state.stored[path]) draft[path] = state.stored[path].defaultValue;
      });
      return draft;
    }

    function refreshVisibility(draft) {
      var seq = ++state.refreshSeq;
      return callTool("settings_get", { draft: draft || visibilityDraft() }).then(function (panel) {
        if (seq !== state.refreshSeq) return;
        if (panel.revision !== state.revision) {
          showBanner("warn", "Settings changed elsewhere since this card loaded. Reload to see them; your changes are kept.", [
            { label: "Reload, keep my changes", onClick: function () { load(true); } },
          ]);
        }
        state.panel = panel;
        render();
      }, function (error) {
        if (seq !== state.refreshSeq) return;
        showError(error, { what: "Refreshing the panel failed", retry: function () { refreshVisibility(); } });
      });
    }
    var refreshSoon = debounce(function () { refreshVisibility(); }, 150);

    function currentValue(entry) {
      if (Object.prototype.hasOwnProperty.call(state.draft, entry.path)) return state.draft[entry.path];
      if (state.unset[entry.path]) return entry.defaultValue;
      var stored = state.stored[entry.path];
      return stored ? stored.value : entry.value;
    }

    function setValue(entry, value) {
      var stored = state.stored[entry.path] || entry;
      delete state.unset[entry.path];
      delete state.invalid[entry.path];
      if (sameJson(value, stored.value)) delete state.draft[entry.path];
      else state.draft[entry.path] = value;
      render();
      refreshSoon();
    }

    function resetToDefault(entry) {
      delete state.draft[entry.path];
      delete state.invalid[entry.path];
      state.unset[entry.path] = true;
      render();
      refreshSoon();
    }

    function revert(entry) {
      delete state.draft[entry.path];
      delete state.unset[entry.path];
      delete state.invalid[entry.path];
      render();
      refreshSoon();
    }

    function apply() {
      if (!isDirty() || state.busy) return;
      state.busy = true;
      clearBanner();
      renderFooter();
      var args = { revision: state.revision };
      if (Object.keys(state.draft).length) args.set = clone(state.draft);
      var unset = Object.keys(state.unset);
      if (unset.length) args.unset = unset;
      callTool("settings_apply", args).then(function (result) {
        state.busy = false;
        state.draft = {};
        state.unset = {};
        state.invalid = {};
        adoptStored(result.panel);
        state.panel = result.panel;
        var applied = Array.isArray(result.applied) ? result.applied : [];
        showNotice("Saved " + plural(applied.length, "setting") + ".");
        render();
      }, function (error) {
        state.busy = false;
        state.invalid = showError(error, { what: "Saving failed", label: entryLabel, retry: apply });
        render();
      });
    }

    function displayValue(entry, value) {
      if (entry.secret) return entry.credentialSet ? "set" : "not set";
      switch (entry.control) {
        case "boolean":
          return value === true ? "On" : "Off";
        case "enum":
        case "submenu": {
          var option = (entry.options || []).find(function (o) { return o.value === value; });
          return option ? option.label : value === undefined || value === null ? "" : String(value);
        }
        case "multiselect": {
          var list = Array.isArray(value) ? value : [];
          if (!list.length) return entry.ordered ? "default" : "none";
          return list.map(function (v) {
            var o = (entry.options || []).find(function (opt) { return opt.value === v; });
            return o ? o.label : v;
          }).join(entry.ordered ? " → " : ", ");
        }
        case "providerLimits": {
          var pairs = Object.keys(value || {}).sort().map(function (k) { return k + ": " + value[k]; });
          return pairs.length ? pairs.join(", ") : "Unlimited";
        }
        default:
          return value === undefined || value === null || value === "" ? "(empty)" : String(value);
      }
    }

    // ─── Controls ───────────────────────────────────────────────────────

    function control(entry, value, locked) {
      var fk = "s:" + entry.path;
      if (entry.secret) {
        return h("div", { class: "stack" },
          badge(entry.credentialSet ? "Set" : "Not set", entry.credentialSet ? "ok" : ""),
          h("span", { class: "muted small", text: "Credentials are managed in the terminal." })
        );
      }
      switch (entry.control) {
        case "boolean":
          return switchControl(value === true, function (next) { setValue(entry, next); }, { fk: fk, disabled: locked, label: entry.label });
        case "enum":
          return selectControl(entry.options || [], value === undefined ? "" : String(value), function (next) { setValue(entry, next); }, { fk: fk, disabled: locked, label: entry.label });
        case "submenu":
          return submenu(entry, value, locked, fk);
        case "text":
          return h("input", {
            type: "text",
            class: "wide",
            fk: fk,
            disabled: locked,
            value: value === undefined || value === null ? "" : String(value),
            placeholder: entry.defaultValue === undefined || entry.defaultValue === null || typeof entry.defaultValue === "object" ? "" : String(entry.defaultValue),
            attrs: { "aria-label": entry.label },
            onchange: function (event) { setValue(entry, event.target.value); },
            onkeydown: function (event) { if (event.key === "Enter") event.target.blur(); },
          });
        case "multiselect":
          return multiselect(entry, Array.isArray(value) ? value : [], locked, fk);
        case "providerLimits":
          return providerLimits(entry, value && typeof value === "object" ? value : {}, locked, fk);
        default:
          return h("span", { class: "muted", text: displayValue(entry, value) });
      }
    }

    function submenu(entry, value, locked, fk) {
      var options = entry.options || [];
      var current = options.find(function (o) { return o.value === value; });
      var expanded = !!state.open[entry.path];
      var toggle = h("button", {
        type: "button",
        fk: fk,
        disabled: locked,
        attrs: { "aria-expanded": expanded ? "true" : "false" },
        onclick: function () { state.open[entry.path] = !expanded; render(); },
        text: (current ? current.label : value === undefined || value === null ? "(none)" : String(value)) + (expanded ? " ▴" : " ▾"),
      });
      if (!expanded || locked) return toggle;
      var name = "opt-" + entry.path;
      return h("div", { class: "stack", style: "width:100%" }, toggle,
        h("div", { class: "optlist", attrs: { role: "radiogroup", "aria-label": entry.label, "data-sk": "sk-" + entry.path } },
          options.map(function (option, index) {
            return h("label", null,
              h("input", {
                type: "radio",
                name: name,
                fk: fk + ":" + index,
                checked: option.value === value,
                onchange: function () { state.open[entry.path] = false; setValue(entry, option.value); },
              }),
              h("span", null,
                h("div", { text: option.label }),
                option.description ? h("div", { class: "desc", text: option.description }) : null
              )
            );
          })
        )
      );
    }

    function multiselect(entry, value, locked, fk) {
      var options = entry.options || [];
      var labelOf = function (v) {
        var o = options.find(function (opt) { return opt.value === v; });
        return o || { value: v, label: v };
      };
      var selected = value.slice();
      var rest = options.filter(function (o) { return selected.indexOf(o.value) < 0; });
      var toggle = function (v, on) {
        var next = selected.filter(function (x) { return x !== v; });
        if (on) next.push(v);
        setValue(entry, next);
      };
      var row = function (option, index, isOn) {
        return h("div", { class: "inline" },
          h("label", { class: "check", style: "flex:1" },
            h("input", { type: "checkbox", fk: fk + ":" + option.value, checked: isOn, disabled: locked, onchange: function (event) { toggle(option.value, event.target.checked); } }),
            h("span", null,
              entry.ordered && isOn ? h("span", { class: "muted", text: (index + 1) + ". " }) : null,
              option.label,
              option.description ? h("div", { class: "desc", text: option.description }) : null
            )
          ),
          entry.ordered && isOn ? [
            h("button", { type: "button", class: "icon", fk: fk + ":" + option.value + ":up", disabled: locked || index === 0, attrs: { "aria-label": "Move " + option.label + " up" }, text: "↑", onclick: function () { setValue(entry, moveItem(selected, index, -1)); } }),
            h("button", { type: "button", class: "icon", fk: fk + ":" + option.value + ":down", disabled: locked || index === selected.length - 1, attrs: { "aria-label": "Move " + option.label + " down" }, text: "↓", onclick: function () { setValue(entry, moveItem(selected, index, 1)); } }),
          ] : null
        );
      };
      return h("div", { class: "optlist", attrs: { role: "group", "aria-label": entry.label, "data-sk": "sk-" + entry.path } },
        entry.ordered && !selected.length ? h("div", { class: "muted small", text: "Default order. Check entries to set an explicit order." }) : null,
        (entry.ordered ? selected.map(labelOf) : options.filter(function (o) { return selected.indexOf(o.value) >= 0; })).map(function (option, index) { return row(option, index, true); }),
        (entry.ordered ? rest : options.filter(function (o) { return selected.indexOf(o.value) < 0; })).map(function (option) { return row(option, -1, false); })
      );
    }

    function providerLimits(entry, value, locked, fk) {
      var providers = (entry.options || []).map(function (o) { return o.value; });
      Object.keys(value).forEach(function (id) { if (providers.indexOf(id) < 0) providers.push(id); });
      providers.sort();
      var update = function (id, text) {
        var next = clone(value);
        var trimmed = String(text).trim();
        if (trimmed === "") delete next[id];
        else {
          var n = Number(trimmed);
          if (!Number.isInteger(n) || n < 1) {
            state.invalid[entry.path] = "Limits are positive whole numbers; leave empty for no limit.";
            render();
            return;
          }
          next[id] = n;
        }
        setValue(entry, next);
      };
      return h("div", { class: "stack", style: "width:100%" },
        h("div", { class: "tablewrap optlist", attrs: { "data-sk": "sk-" + entry.path } },
          h("table", null,
            h("thead", null, h("tr", null, h("th", { text: "Provider" }), h("th", { text: "Max in-flight requests" }))),
            h("tbody", null, providers.map(function (id) {
              return h("tr", null,
                h("td", { class: "mono", text: id }),
                h("td", null, h("input", {
                  type: "number",
                  min: "1",
                  step: "1",
                  fk: fk + ":" + id,
                  disabled: locked,
                  value: value[id] === undefined ? "" : String(value[id]),
                  placeholder: "∞",
                  attrs: { "aria-label": id + " limit" },
                  onchange: function (event) { update(id, event.target.value); },
                }))
              );
            }))
          )
        ),
        Object.keys(value).length ? h("button", { type: "button", disabled: locked, text: "Clear all limits", onclick: function () { setValue(entry, {}); } }) : null
      );
    }

    // ─── Rows ───────────────────────────────────────────────────────────

    function rowFor(entry) {
      var stored = state.stored[entry.path] || entry;
      var value = currentValue(entry);
      var locked = !stored.writable || !!stored.secret || state.busy;
      var drafted = Object.prototype.hasOwnProperty.call(state.draft, entry.path);
      var unsetting = !!state.unset[entry.path];
      var reason = !stored.writable && !stored.secret
        ? PROVENANCE_REASON[stored.provenance] || "Not editable from T3 Code."
        : null;
      return h("div", { class: "row" + (drafted || unsetting ? " dirty" : "") },
        h("div", { class: "info" },
          h("div", { class: "label", text: entry.label }),
          entry.description ? h("div", { class: "desc", text: entry.description }) : null,
          entry.warning ? h("div", { class: "warn", text: "⚠ " + entry.warning }) : null,
          reason ? h("div", { class: "muted small", text: "🔒 " + reason }) : null,
          state.invalid[entry.path] ? h("div", { class: "err", text: state.invalid[entry.path] }) : null,
          h("div", { class: "meta" },
            stored.provenance && stored.provenance !== "default" ? badge(stored.provenance, stored.provenance === "global" ? "" : "warn", "Effective value comes from: " + stored.provenance) : badge("default"),
            entry.terminalOnly ? badge("terminal only", "", "Affects only omp's terminal UI") : null,
            unsetting ? badge("will reset to default", "accent") : drafted ? badge("was: " + displayValue(entry, stored.value), "accent") : null
          )
        ),
        h("div", { class: "ctl" },
          control(entry, value, locked),
          drafted || unsetting
            ? h("button", { type: "button", class: "link", fk: "s:" + entry.path + ":revert", onclick: function () { revert(entry); }, text: "Undo" })
            : stored.writable && stored.provenance === "global" && !stored.secret
              ? h("button", { type: "button", class: "link", fk: "s:" + entry.path + ":reset", disabled: state.busy, onclick: function () { resetToDefault(entry); }, text: "Reset to default" })
              : null
        )
      );
    }

    function matchesFilter(entry) {
      if (!state.filter) return true;
      var needle = state.filter.toLowerCase();
      return (entry.label + " " + entry.description + " " + entry.path).toLowerCase().indexOf(needle) >= 0;
    }

    function rowsFor(entries) {
      var out = [];
      var group;
      entries.forEach(function (entry) {
        if (entry.group && entry.group !== group) {
          out.push(h("h3", { text: entry.group }));
          group = entry.group;
        }
        out.push(rowFor(entry));
      });
      return out;
    }

    function render() {
      if (!state.panel) {
        setBody(state.loadError ? null : loading());
        renderFooter();
        return;
      }
      var panel = state.panel;
      var entries = (panel.entries || []).filter(function (entry) { return entry.visible !== false; });
      var tabs = panel.tabs || [];
      var tabLabel = {};
      tabs.forEach(function (tab) { tabLabel[tab.id] = tab.label; });
      var content;
      if (state.filter) {
        var hits = entries.filter(matchesFilter);
        var byTab = [];
        tabs.forEach(function (tab) {
          var inTab = hits.filter(function (entry) { return entry.tab === tab.id; });
          if (inTab.length) byTab.push(h("h2", { text: tab.label }), rowsFor(inTab));
        });
        content = byTab.length ? byTab : h("div", { class: "empty", text: "No settings match." });
      } else {
        var inTab = entries.filter(function (entry) { return entry.tab === state.tab; });
        content = inTab.length ? rowsFor(inTab) : h("div", { class: "empty", text: "Nothing on this tab applies right now." });
      }
      setBody([
        h("div", { class: "inline" },
          h("input", {
            type: "search",
            class: "wide",
            fk: "s-filter",
            placeholder: "Search settings",
            value: state.filter,
            attrs: { "aria-label": "Search settings" },
            oninput: function (event) { state.filter = event.target.value; render(); },
          })
        ),
        state.filter ? null : h("div", { class: "tabs", attrs: { role: "tablist", "aria-label": "Settings tabs" } },
          tabs.map(function (tab) {
            var count = Object.keys(state.draft).concat(Object.keys(state.unset)).filter(function (path) {
              return state.stored[path] && state.stored[path].tab === tab.id;
            }).length;
            return h("button", {
              type: "button",
              fk: "tab:" + tab.id,
              attrs: { role: "tab", "aria-selected": tab.id === state.tab ? "true" : "false" },
              onclick: function () { state.tab = tab.id; render(); },
              onkeydown: function (event) {
                var index = tabs.indexOf(tab);
                var next = event.key === "ArrowRight" ? tabs[index + 1] : event.key === "ArrowLeft" ? tabs[index - 1] : null;
                if (next) { state.tab = next.id; render(); var el = document.querySelector('[data-fk="tab:' + cssEscape(next.id) + '"]'); if (el) el.focus(); }
              },
            }, tab.label, count ? " (" + count + ")" : null);
          })
        ),
        h("div", { class: "scroll", attrs: { role: state.filter ? null : "tabpanel", "data-sk": "s-body" } }, content),
        h("div", { class: "muted small", text: "Plugins and sign-in stay in the terminal. Changes take effect for new turns." }),
      ]);
      renderFooter();
    }

    function renderFooter() {
      if (!isDirty()) { setFooter(null); return; }
      var lines = [];
      Object.keys(state.draft).forEach(function (path) {
        var entry = state.stored[path];
        if (!entry) return;
        lines.push(h("li", null, h("b", { text: entry.label }), ": " + displayValue(entry, entry.value) + " → " + displayValue(entry, state.draft[path])));
      });
      Object.keys(state.unset).forEach(function (path) {
        var entry = state.stored[path];
        if (!entry) return;
        lines.push(h("li", null, h("b", { text: entry.label }), ": reset to default (" + displayValue(entry, entry.defaultValue) + ")"));
      });
      setFooter([
        h("div", { class: "muted small", text: "Pending changes" }),
        h("ul", { class: "diff" }, lines),
        h("div", { class: "actions" },
          h("button", { type: "button", class: "primary", fk: "s-apply", disabled: state.busy, onclick: apply }, state.busy ? h("span", { class: "spin", text: "Saving…" }) : "Apply " + plural(lines.length, "change")),
          h("button", { type: "button", fk: "s-discard", disabled: state.busy, text: "Discard", onclick: function () { state.draft = {}; state.unset = {}; state.invalid = {}; render(); refreshVisibility({}); } })
        ),
      ]);
      renderHeader();
    }

    load(false);
    return { isDirty: isDirty, reload: function (keepDraft) { clearBanner(); return load(keepDraft); } };
  },
};
`;
