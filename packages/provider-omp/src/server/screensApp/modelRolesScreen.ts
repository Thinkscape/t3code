/**
 * `model-roles` screen: omp's /roles hub (roles, fallback chains, cycle order, providers), staged
 * and saved with one `roles_apply`; assignments only persist (T3 owns the thread's live model).
 */
export const SCREENS_APP_MODEL_ROLES_JS = String.raw`
SCREENS["model-roles"] = {
  title: "Model roles",
  mount: function () {
    var state = {
      base: null,
      assign: {},        // role → { selector, scope? }
      unassign: {},      // role → { scope? }
      chains: null,      // draft fallbackChains (null = unchanged)
      cycle: null,       // draft cycleOrder (null = unchanged)
      disabled: null,    // draft disabled provider ids (null = unchanged)
      chooser: null,     // { kind: "role"|"newRole"|"chain", role?, key?, node }
      newRole: "",
      newChainKey: "",
      refreshing: {},    // provider id → true while its refresh job runs
      busy: false,
      loadError: null,
    };

    function chainsNow() { return state.chains || (state.base ? state.base.fallbackChains || {} : {}); }
    function cycleNow() { return state.cycle || (state.base ? state.base.cycleOrder || [] : []); }
    function disabledNow() {
      if (state.disabled) return state.disabled;
      return state.base ? (state.base.providers || []).filter(function (p) { return p.disabled; }).map(function (p) { return p.id; }) : [];
    }

    function changedChainKeys() {
      if (!state.chains || !state.base) return [];
      var before = state.base.fallbackChains || {};
      var keys = {};
      Object.keys(before).concat(Object.keys(state.chains)).forEach(function (key) { keys[key] = true; });
      return Object.keys(keys).filter(function (key) { return !sameJson(before[key] || [], state.chains[key] || []); });
    }

    function cycleChanged() { return !!state.cycle && !!state.base && !sameJson(state.cycle, state.base.cycleOrder || []); }
    function disabledChanged() {
      if (!state.disabled || !state.base) return false;
      var before = (state.base.providers || []).filter(function (p) { return p.disabled; }).map(function (p) { return p.id; }).sort();
      return !sameJson(state.disabled.slice().sort(), before);
    }

    function isDirty() {
      return Object.keys(state.assign).length > 0 || Object.keys(state.unassign).length > 0 ||
        changedChainKeys().length > 0 || cycleChanged() || disabledChanged();
    }

    function clearDraft() {
      state.assign = {};
      state.unassign = {};
      state.chains = null;
      state.cycle = null;
      state.disabled = null;
      state.chooser = null;
    }

    function scopes() {
      return state.base && state.base.storage === "project" ? ["project", "global"] : ["global"];
    }

    function load(keepDraft) {
      state.loadError = null;
      if (!state.base) render();
      return callTool("roles_get", {}).then(function (data) {
        state.base = data;
        if (!keepDraft) clearDraft();
        render();
      }, function (error) {
        state.loadError = error;
        showError(error, { what: "Loading model roles failed", retry: function () { load(keepDraft); } });
        render();
      });
    }

    function apply() {
      if (!isDirty() || state.busy) return;
      var args = { revision: state.base.revision };
      var assign = Object.keys(state.assign).map(function (role) {
        var a = state.assign[role];
        return a.scope ? { role: role, selector: a.selector, scope: a.scope } : { role: role, selector: a.selector };
      });
      if (assign.length) args.assign = assign;
      var unassign = Object.keys(state.unassign).map(function (role) {
        var u = state.unassign[role];
        return u.scope ? { role: role, scope: u.scope } : { role: role };
      });
      if (unassign.length) args.unassign = unassign;
      var keys = changedChainKeys();
      if (keys.length) {
        args.fallbackChains = {};
        keys.forEach(function (key) { args.fallbackChains[key] = (state.chains[key] || []).slice(); });
      }
      if (cycleChanged()) args.cycleOrder = state.cycle.slice();
      if (disabledChanged()) args.disabledProviders = state.disabled.slice();
      state.busy = true;
      clearBanner();
      render();
      callTool("roles_apply", args).then(function (result) {
        state.busy = false;
        state.base = result.state;
        clearDraft();
        showNotice("Saved. New turns use these roles; this thread's current model is unchanged.");
        render();
      }, function (error) {
        state.busy = false;
        showError(error, { what: "Saving failed", retry: apply });
        render();
      });
    }

    function refreshProvider(provider) {
      if (state.refreshing[provider.id]) return;
      state.refreshing[provider.id] = true;
      render();
      callTool("roles_refresh_start", { provider: provider.id }).then(function (job) {
        return pollJob("roles_refresh_status", job.jobId);
      }).then(function (status) {
        delete state.refreshing[provider.id];
        if (status.state) state.base = status.state;
        showNotice("Refreshed " + (provider.label || provider.id) + ".");
        render();
      }, function (error) {
        delete state.refreshing[provider.id];
        showError(error, { what: "Refreshing " + (provider.label || provider.id) + " failed", retry: function () { refreshProvider(provider); } });
        render();
      });
    }

    // ─── Chooser ────────────────────────────────────────────────────────

    function openChooser(spec) {
      var key = "mr-chooser";
      spec.node = modelChooser({
        key: key,
        thinking: true,
        scopes: spec.kind === "chain" ? null : scopes(),
        initialScope: scopes()[0],
        confirmLabel: spec.kind === "chain" ? "Add to chain" : "Stage assignment",
        onCancel: function () { state.chooser = null; render(); },
        onPick: function (pick) {
          if (spec.kind === "chain") {
            var chains = clone(chainsNow());
            var list = chains[spec.key] || [];
            if (list.indexOf(pick.selector) < 0) list.push(pick.selector);
            chains[spec.key] = list;
            state.chains = chains;
          } else {
            var role = spec.kind === "newRole" ? state.newRole.trim() : spec.role;
            if (!role) { showBanner("error", "Enter a role name first."); return; }
            var scope = scopes().length > 1 ? pick.scope : undefined;
            delete state.unassign[role];
            state.assign[role] = scope ? { selector: pick.selector, scope: scope } : { selector: pick.selector };
            if (spec.kind === "newRole") state.newRole = "";
          }
          state.chooser = null;
          render();
        },
      });
      state.chooser = spec;
      render();
      var input = spec.node.querySelector("input");
      if (input) input.focus();
    }

    function chooserFor(kind, id) {
      var c = state.chooser;
      if (!c || c.kind !== kind) return null;
      if ((kind === "role" && c.role !== id) || (kind === "chain" && c.key !== id)) return null;
      return c.node;
    }

    // ─── Sections ───────────────────────────────────────────────────────

    function effectiveText(effective) {
      if (!effective) return "auto";
      var text = effective.provider + "/" + effective.id;
      if (effective.thinkingLevel) text += ":" + effective.thinkingLevel;
      return text;
    }

    function rolesSection() {
      var base = state.base;
      var showProject = base.storage === "project" || (base.roles || []).some(function (r) { return r.projectSelector; });
      var rows = (base.roles || []).map(function (role) {
        var staged = state.assign[role.role];
        var unstaged = state.unassign[role.role];
        var configured = role.source === "project" ? role.projectSelector : role.source === "global" ? role.globalSelector : undefined;
        var locked = !role.writable || state.busy;
        return [
          h("tr", { class: staged || unstaged ? "dirty" : "" },
            h("td", null, h("div", { class: "label", text: role.label || role.role }), role.label && role.label !== role.role ? h("div", { class: "mono muted small", text: role.role }) : null, role.builtin ? null : badge("custom")),
            h("td", { class: "mono" }, role.globalSelector || h("span", { class: "muted", text: "not set" })),
            showProject ? h("td", { class: "mono" }, role.projectSelector || h("span", { class: "muted", text: "not set" })) : null,
            h("td", null, badge(role.source, role.source === "default" ? "" : "accent")),
            h("td", null,
              h("div", { class: "mono", text: effectiveText(role.effective) }),
              role.effective && role.effective.name ? h("div", { class: "muted small", text: role.effective.name }) : null,
              staged ? h("div", null, badge("→ " + staged.selector + (staged.scope ? " (" + staged.scope + ")" : ""), "accent")) : null,
              unstaged ? h("div", null, badge("→ unassign" + (unstaged.scope ? " (" + unstaged.scope + ")" : ""), "accent")) : null,
              !role.writable ? h("div", { class: "muted small", text: "🔒 Set by T3's config overlay or the environment." }) : null
            ),
            h("td", null, h("div", { class: "inline" },
              h("button", { type: "button", fk: "mr-assign:" + role.role, disabled: locked, text: "Change", onclick: function () { openChooser({ kind: "role", role: role.role }); } }),
              staged || unstaged
                ? h("button", { type: "button", fk: "mr-undo:" + role.role, text: "Undo", onclick: function () { delete state.assign[role.role]; delete state.unassign[role.role]; render(); } })
                : configured
                  ? h("button", {
                      type: "button",
                      fk: "mr-unassign:" + role.role,
                      disabled: locked,
                      text: "Unassign",
                      title: "Clear the configured model; the role falls back to auto-selection.",
                      onclick: function () {
                        state.unassign[role.role] = base.storage === "project" ? { scope: role.source === "project" ? "project" : "global" } : {};
                        render();
                      },
                    })
                  : null
            ))
          ),
          chooserFor("role", role.role) ? h("tr", null, h("td", { attrs: { colspan: showProject ? 6 : 5 } }, chooserFor("role", role.role))) : null,
        ];
      });
      // Roles staged under a new name have no row yet.
      Object.keys(state.assign).forEach(function (name) {
        if ((base.roles || []).some(function (r) { return r.role === name; })) return;
        var staged = state.assign[name];
        rows.push(h("tr", { class: "dirty" },
          h("td", null, h("div", { class: "label", text: name }), badge("new")),
          h("td", null), showProject ? h("td", null) : null, h("td", null),
          h("td", null, badge("→ " + staged.selector + (staged.scope ? " (" + staged.scope + ")" : ""), "accent")),
          h("td", null, h("button", { type: "button", text: "Undo", onclick: function () { delete state.assign[name]; render(); } }))
        ));
      });
      return h("div", { class: "section" },
        h("h2", { text: "Roles" }),
        base.storage === "project" ? h("div", { class: "muted small", text: "Role edits default to this project's settings; pick “Save globally” in the chooser to change your global roles." }) : null,
        h("div", { class: "tablewrap", attrs: { "data-sk": "mr-roles" } }, h("table", null,
          h("thead", null, h("tr", null,
            h("th", { text: "Role" }), h("th", { text: "Global" }), showProject ? h("th", { text: "Project" }) : null,
            h("th", { text: "Source" }), h("th", { text: "Effective model" }), h("th", { attrs: { "aria-label": "Actions" } })
          )),
          h("tbody", null, rows)
        )),
        h("div", { class: "inline" },
          h("input", { type: "text", fk: "mr-newrole", placeholder: "New custom role name", value: state.newRole, attrs: { "aria-label": "New custom role name" }, oninput: function (event) { state.newRole = event.target.value; } }),
          h("button", { type: "button", fk: "mr-newrole-btn", disabled: state.busy, text: "Choose model for new role", onclick: function () {
            if (!state.newRole.trim()) { showBanner("error", "Enter a role name first."); return; }
            openChooser({ kind: "newRole" });
          } })
        ),
        chooserFor("newRole") ? chooserFor("newRole") : null
      );
    }

    function chainsSection() {
      var chains = chainsNow();
      var keys = Object.keys(chains).filter(function (key) { return (chains[key] || []).length > 0 || state.chains; });
      var setChain = function (key, list) {
        var next = clone(chains);
        next[key] = list;
        state.chains = next;
        render();
      };
      var roleNames = (state.base.roles || []).map(function (r) { return r.role; });
      return h("div", { class: "section" },
        h("h2", { text: "Fallback chains" }),
        h("div", { class: "muted small", text: "Models tried in order when a role's model fails. Keys are a role, provider/model-id or provider/*." }),
        keys.length ? null : h("div", { class: "empty", text: "No fallback chains." }),
        keys.map(function (key) {
          var list = chains[key] || [];
          return h("div", { class: "card sub" },
            h("div", { class: "inline" }, h("b", { class: "mono", text: key }), list.length ? null : badge("will be removed", "warn")),
            list.map(function (selector, index) {
              return h("div", { class: "inline" },
                h("span", { class: "muted", text: (index + 1) + "." }),
                h("code", { text: selector, style: "flex:1" }),
                h("button", { type: "button", class: "icon", fk: "mr-c:" + key + ":" + index + ":up", disabled: index === 0, attrs: { "aria-label": "Move up" }, text: "↑", onclick: function () { setChain(key, moveItem(list, index, -1)); } }),
                h("button", { type: "button", class: "icon", fk: "mr-c:" + key + ":" + index + ":down", disabled: index === list.length - 1, attrs: { "aria-label": "Move down" }, text: "↓", onclick: function () { setChain(key, moveItem(list, index, 1)); } }),
                h("button", { type: "button", class: "icon danger", fk: "mr-c:" + key + ":" + index + ":rm", attrs: { "aria-label": "Remove " + selector }, text: "×", onclick: function () { setChain(key, list.filter(function (_, i) { return i !== index; })); } })
              );
            }),
            h("div", { class: "inline" },
              h("button", { type: "button", fk: "mr-c:" + key + ":add", text: "Add model", onclick: function () { openChooser({ kind: "chain", key: key }); } }),
              list.length ? h("button", { type: "button", class: "danger", text: "Clear chain", onclick: function () { setChain(key, []); } }) : null
            ),
            chooserFor("chain", key)
          );
        }),
        h("div", { class: "inline" },
          h("input", { type: "text", fk: "mr-newchain", placeholder: "Chain key (role, provider/model or provider/*)", value: state.newChainKey, attrs: { list: "mr-role-names", "aria-label": "New fallback chain key" }, oninput: function (event) { state.newChainKey = event.target.value; } }),
          h("datalist", { id: "mr-role-names" }, roleNames.map(function (name) { return h("option", { value: name }); })),
          h("button", { type: "button", text: "Add chain", onclick: function () {
            var key = state.newChainKey.trim();
            if (!key) return;
            state.newChainKey = "";
            if (!chains[key]) setChain(key, []);
            openChooser({ kind: "chain", key: key });
          } })
        )
      );
    }

    function cycleSection() {
      var order = cycleNow();
      var roles = state.base.roles || [];
      var labelOf = function (name) {
        var r = roles.find(function (x) { return x.role === name; });
        return r ? r.label || r.role : name;
      };
      var missing = roles.filter(function (r) { return order.indexOf(r.role) < 0; });
      return h("div", { class: "section" },
        h("h2", { text: "Quick-switch cycle order" }),
        h("div", { class: "muted small", text: "The roles omp's model cycle steps through, in order." }),
        order.length ? null : h("div", { class: "empty", text: "Empty: omp uses its default cycle." }),
        order.map(function (name, index) {
          return h("div", { class: "inline" },
            h("span", { class: "muted", text: (index + 1) + "." }),
            h("span", { text: labelOf(name), style: "flex:1" }),
            h("button", { type: "button", class: "icon", fk: "mr-cy:" + name + ":up", disabled: index === 0, attrs: { "aria-label": "Move " + labelOf(name) + " up" }, text: "↑", onclick: function () { state.cycle = moveItem(order, index, -1); render(); } }),
            h("button", { type: "button", class: "icon", fk: "mr-cy:" + name + ":down", disabled: index === order.length - 1, attrs: { "aria-label": "Move " + labelOf(name) + " down" }, text: "↓", onclick: function () { state.cycle = moveItem(order, index, 1); render(); } }),
            h("button", { type: "button", class: "icon danger", fk: "mr-cy:" + name + ":rm", attrs: { "aria-label": "Remove " + labelOf(name) }, text: "×", onclick: function () { state.cycle = order.filter(function (x) { return x !== name; }); render(); } })
          );
        }),
        missing.length ? h("div", { class: "inline" },
          selectControl(
            [{ value: "", label: "Add a role to the cycle…" }].concat(missing.map(function (r) { return { value: r.role, label: r.label || r.role }; })),
            "",
            function (value) { if (value) { state.cycle = order.concat([value]); render(); } },
            { fk: "mr-cy-add", label: "Add a role to the cycle" }
          )
        ) : null
      );
    }

    function providersSection() {
      var disabled = disabledNow();
      var providers = state.base.providers || [];
      // Older omp sends no refresh field: refresh stays offered.
      var refreshInfo = state.base.refresh;
      var canRefresh = !refreshInfo || refreshInfo.available !== false;
      return h("div", { class: "section" },
        h("h2", { text: "Providers" }),
        h("div", { class: "banner info" }, h("div", { class: "msg", text: "Signing in to a provider (/login) stays in the omp terminal. Disabled providers are hidden from model choices." })),
        canRefresh ? null : h("div", { class: "muted small", text: refreshInfo.reason || "Refreshing provider models is not available in this session." }),
        providers.length ? h("div", { class: "tablewrap", attrs: { "data-sk": "mr-providers" } }, h("table", null,
          h("thead", null, h("tr", null, h("th", { text: "Provider" }), h("th", { text: "Status" }), h("th", { text: "Enabled" }), canRefresh ? h("th", { attrs: { "aria-label": "Refresh" } }) : null)),
          h("tbody", null, providers.map(function (provider) {
            var off = disabled.indexOf(provider.id) >= 0;
            var refreshing = !!state.refreshing[provider.id];
            return h("tr", null,
              h("td", null, h("div", { text: provider.label || provider.id }), h("div", { class: "mono muted small", text: provider.id })),
              h("td", null,
                h("div", { class: "inline" }, badge(provider.status), provider.authenticated ? badge("signed in", "ok") : badge("not signed in")),
                provider.fetchedAt ? h("div", { class: "muted small", text: "Fetched " + formatTime(provider.fetchedAt) }) : null,
                provider.error ? h("div", { class: "err small", text: provider.error }) : null
              ),
              h("td", null, switchControl(!off, function (on) {
                var next = disabled.filter(function (id) { return id !== provider.id; });
                if (!on) next.push(provider.id);
                state.disabled = next;
                render();
              }, { fk: "mr-p:" + provider.id, disabled: state.busy, label: "Enable " + (provider.label || provider.id) })),
              canRefresh ? h("td", null, h("button", { type: "button", fk: "mr-p:" + provider.id + ":refresh", disabled: refreshing, onclick: function () { refreshProvider(provider); } },
                refreshing ? h("span", { class: "spin", text: "Refreshing" }) : "Refresh")) : null
            );
          }))
        )) : h("div", { class: "empty", text: "No providers." })
      );
    }

    function render() {
      if (!state.base) {
        setBody(state.loadError ? null : loading());
        renderFooter();
        return;
      }
      setBody(h("div", { class: "scroll section", attrs: { "data-sk": "mr-body" } },
        rolesSection(), chainsSection(), cycleSection(), providersSection()
      ));
      renderFooter();
    }

    function renderFooter() {
      if (!state.base || !isDirty()) { setFooter(null); return; }
      var lines = [];
      Object.keys(state.assign).forEach(function (role) {
        var a = state.assign[role];
        lines.push(h("li", null, h("b", { text: role }), " → " + a.selector + (a.scope ? " (" + a.scope + ")" : "")));
      });
      Object.keys(state.unassign).forEach(function (role) {
        var u = state.unassign[role];
        lines.push(h("li", null, h("b", { text: role }), ": unassign" + (u.scope ? " (" + u.scope + ")" : "")));
      });
      changedChainKeys().forEach(function (key) {
        var list = state.chains[key] || [];
        lines.push(h("li", null, h("b", { text: "Fallbacks " + key }), ": " + (list.length ? list.join(" → ") : "removed")));
      });
      if (cycleChanged()) lines.push(h("li", null, h("b", { text: "Cycle order" }), ": " + (state.cycle.length ? state.cycle.join(" → ") : "default")));
      if (disabledChanged()) lines.push(h("li", null, h("b", { text: "Disabled providers" }), ": " + (state.disabled.length ? state.disabled.join(", ") : "none")));
      setFooter([
        h("div", { class: "muted small", text: "Pending changes" }),
        h("ul", { class: "diff" }, lines),
        h("div", { class: "actions" },
          h("button", { type: "button", class: "primary", fk: "mr-apply", disabled: state.busy, onclick: apply }, state.busy ? h("span", { class: "spin", text: "Saving…" }) : "Apply " + plural(lines.length, "change")),
          h("button", { type: "button", fk: "mr-discard", disabled: state.busy, text: "Discard", onclick: function () { clearDraft(); render(); } })
        ),
      ]);
      renderHeader();
    }

    load(false);
    return { isDirty: isDirty, reload: function (keepDraft) { clearBanner(); return load(keepDraft); } };
  },
};
`;
