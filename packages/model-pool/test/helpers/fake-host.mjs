// Fake OMP host for the `/model-pool` command surface.
//
// Mirrors the structural contract `src/index.ts` depends on: `pi.on`,
// `pi.setModel`, `pi.logger`, an optional `pi.registerCommand`, and an optional
// `pi.registerProvider` / `pi.unregisterProvider` pair (the pool models are
// published through it). Dialogs are driven by queues so a test can script
// exactly what the user picks and can leave a queue empty to exercise
// "cancelled". Nothing here touches the network or the filesystem.

function parseSelector(spec) {
  // Rich rows (provider, id, name, kind, reasoning, thinking, ...) pass through unchanged.
  if (spec !== null && typeof spec === "object") return { ...spec };
  const slash = spec.indexOf("/");
  return slash >= 0
    ? { provider: spec.slice(0, slash), id: spec.slice(slash + 1) }
    : { provider: "", id: spec };
}

// `:level` may trail the whole selector or the id segment, and `@upstream` may
// sit on either side of the colon. Only the level token is an effort request:
// `provider/id:high`, `provider/id:high@upstream` and
// `provider/id@upstream:high` all mean "set level `level` for `provider/id`".
const ROUTE_RE = "[A-Za-z0-9-]+(?:/[A-Za-z0-9-]+)*";
const RE_COLON_AT_ROUTE = new RegExp(`^(.+?):([A-Za-z][A-Za-z0-9]*)@(${ROUTE_RE})$`);
const RE_AT_ROUTE_COLON = new RegExp(`^(.+?)@(${ROUTE_RE}):([A-Za-z][A-Za-z0-9]*)$`);
const RE_AT_ROUTE_ONLY = new RegExp(`^(.+?)@(${ROUTE_RE})$`);
const RE_PLAIN_COLON = /^(.+?):([A-Za-z][A-Za-z0-9]*)$/;

function parseEffortSelector(spec) {
  const text = String(spec ?? "").trim();
  const viaColon = text.match(RE_COLON_AT_ROUTE);
  if (viaColon) return { body: viaColon[1], level: viaColon[2], upstream: viaColon[3] };
  const viaRoute = text.match(RE_AT_ROUTE_COLON);
  if (viaRoute) return { body: viaRoute[1], upstream: viaRoute[2], level: viaRoute[3] };
  const routeOnly = text.match(RE_AT_ROUTE_ONLY);
  if (routeOnly) return { body: routeOnly[1], upstream: routeOnly[2], level: undefined };
  const plain = text.match(RE_PLAIN_COLON);
  if (plain) return { body: plain[1], upstream: undefined, level: plain[2] };
  return { body: text, upstream: undefined, level: undefined };
}

const KNOWN_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

// A case-sensitive unique prefix of at least two characters resolves to the
// canonical level; `:hi` is `high` because no other level starts with "hi".
function canonicalLevel(token) {
  const tokenText = String(token ?? "");
  if (!tokenText) return undefined;
  if (KNOWN_LEVELS.includes(tokenText)) return tokenText;
  const hits = KNOWN_LEVELS.filter((level) => level.startsWith(tokenText));
  return hits.length === 1 ? hits[0] : undefined;
}

// Bare role name -> ordered selector array. Tests may dispatch by role; the
// registry never invents a default mapping on its own.
function normalizeRoleMap(roles = {}) {
  const out = {};
  for (const [name, selectors] of Object.entries(roles)) {
    out[String(name).replace(/^@/, "")] = [...selectors];
  }
  return out;
}

export function makeModels(available, currentSpec, roles = {}) {
  const parsed = available.map(parseSelector);
  const models = normalizeRoleMap(roles);
  let current;

  function findPlain(text) {
    const want = String(text ?? "").trim();
    if (!want || want.startsWith("@")) return undefined;
    return (
      parsed.find((m) => `${m.provider}/${m.id}` === want || m.id === want) ??
      undefined
    );
  }

  function resolveCanonical(text) {
    const want = String(text ?? "").trim();
    if (!want || want.startsWith("@")) return undefined;
    // Exact literal identities only: the row whose `provider/id` equals the
    // whole selector, or — when the selector itself is bare — the row whose
    // bare id equals it. A selector that names a route never falls back to its
    // tail, so a listed colon-tier id (`p/x:free`) resolves as the whole
    // literal and its tail is never mistaken for a bare id.
    return (
      parsed.find((m) => `${m.provider}/${m.id}` === want) ??
      (want.includes("/") ? undefined : parsed.find((m) => m.id === want)) ??
      undefined
    );
  }

  function resolveAlias(base, level) {
    const bare = String(base ?? "").replace(/^@/, "");
    const selectors = models[bare];
    if (!selectors || selectors.length === 0) return undefined; // unknown alias
    for (const sel of selectors) {
      const hit = find(sel);
      if (hit) return { ...hit };
    }
    return undefined; // exhausted: every entry unresolvable
  }

  function find(spec) {
    const text = String(spec ?? "").trim();
    const parsedSel = parseEffortSelector(text);
    const body = text.startsWith("@") ? text : parsedSel.body;
    const level = parsedSel.level;

    if (text.startsWith("@")) {
      // `@alias[:level]` is a role selector. The FIRST resolving configured
      // entry wins; an unknown alias or an exhausted list is `undefined`.
      const at = body.indexOf(":");
      if (at > 0 && level) {
        const canonical = canonicalLevel(level);
        if (!canonical) return undefined;
        const hit = resolveAlias(body.slice(0, at), canonical);
        if (!hit) return undefined;
        return { ...hit };
      }
      const hit = resolveAlias(body.replace(/^@/, ""));
      return hit ? { ...hit } : undefined;
    }

    // Full literal identities, including colon-tier ids, win before any
    // effort-suffix parsing: a listed id that carries a colon is the model the
    // writer pinned, and the caller receives exactly that registry row. Only a
    // selector with no literal row of its own falls back to its suffix-stripped
    // body, so `p/x:high` still resolves `p/x` for the effort request.
    return resolveCanonical(text) ?? resolveCanonical(body) ?? undefined;
  }

  if (currentSpec !== undefined && currentSpec !== null) current = typeof currentSpec === "object" ? { ...currentSpec } : find(currentSpec);

  return {
    list: () => parsed.map((m) => ({ ...m })),
    current: () => (current ? { ...current } : undefined),
    resolve: (spec) => find(spec),
    setCurrent: (spec) => {
      current = spec === undefined || spec === null ? undefined : find(spec);
    },
    models,
  };
}

function makeCtx(host, kind, models, overrides) {
  const ctx = {
    agent: { kind, name: kind, id: kind === "main" ? "Main" : "sub" },
    models,
    ui: host.ui,
    hasUI: true,
    isIdle: () => true,
  };
  return Object.assign(ctx, overrides);
}

/**
 * Create a fake host.
 *
 * `options.registerCommand`:
 *   - `true` (default): `pi.registerCommand` captures name + options.
 *   - `false`: the host exposes no `registerCommand` at all.
 *   - `"throw"`: the host has one that throws when called.
 */
export function createFakeHost(options = {}) {
  const handlers = {};
  const logs = [];
  const notified = [];
  const setModels = [];
  const effortCalls = [];
  // Every `registerProvider` call, in order: [name, config]. `pool` models are
  // published this way, so a test can assert the host really saw them.
  const providers = [];
  const unregisteredProviders = [];
  // What the host currently has published, so a provider that was removed is
  // not reported as still live.
  const published = new Map();
  const command = { registered: false, name: undefined, options: undefined };
  const queues = { select: [], input: [], confirm: [] };
  // Every dialog invocation, for "no dialog was shown" assertions.
  const calls = { select: [], input: [], confirm: [] };

  const ui = {
    select: async (title, opts) => {
      calls.select.push([title, opts]);
      if (queues.select.length === 0) return undefined;
      const next = queues.select.shift();
      const result = typeof next === "function" ? next(title, opts) : next;
      if (typeof result === "string") {
        const labels = (opts ?? []).map((o) => (typeof o === "string" ? o : o.label));
        if (!labels.includes(result)) {
          throw new Error(
            `fake-host ui.select("${title}"): scripted choice ${JSON.stringify(result)} is not in options [${labels.join(", ")}]`,
          );
        }
      }
      return result;
    },
    input: async (title, placeholder) => {
      calls.input.push([title, placeholder]);
      if (queues.input.length === 0) return undefined;
      const next = queues.input.shift();
      return typeof next === "function" ? next(title, placeholder) : next;
    },
    confirm: async (title, message) => {
      calls.confirm.push([title, message]);
      if (queues.confirm.length === 0) return false;
      const next = queues.confirm.shift();
      return typeof next === "function" ? next(title, message) : next;
    },
    notify: (message, type) => {
      notified.push([message, type]);
    },
  };

  const pi = {
    on: (event, handler) => {
      handlers[event] = handler;
    },
    setModel: async (model) => {
      setModels.push(model);
    },
    setThinkingLevel: (level) => {
      effortCalls.push(level);
    },
    logger: {
      info: (...args) => logs.push(["info", args.join(" ")]),
      warn: (...args) => logs.push(["warn", args.join(" ")]),
      debug: (...args) => logs.push(["debug", args.join(" ")]),
      error: (...args) => logs.push(["error", args.join(" ")]),
    },
  };
  if (options.registerProvider !== false) {
    pi.registerProvider = (name, config) => {
      providers.push([name, config]);
      published.set(name, config);
    };
    pi.unregisterProvider = (name) => {
      unregisteredProviders.push(name);
      published.delete(name);
    };
  }

  const registerCommandMode =
    options.registerCommand === undefined ? true : options.registerCommand;
  if (registerCommandMode !== false) {
    pi.registerCommand = (name, opts) => {
      if (registerCommandMode === "throw") throw new Error("host refuses command registration");
      command.registered = true;
      command.name = name;
      command.options = opts;
    };
  }

  const host = {
    pi,
    ui,
    handlers,
    logs,
    notified,
    setModels,
    providers,
    unregisteredProviders,
    calls,
    queues,
    command,
    pushSelect: (value) => queues.select.push(value),
    pushInput: (value) => queues.input.push(value),
    pushConfirm: (value) => queues.confirm.push(value),
    models: makeModels,
    effortCalls,
    mainCtx: (models, overrides = {}) => makeCtx(host, "main", models, overrides),
    /** Models the host currently has published under one provider name. */
    registeredModels: (name) => {
      const config = published.get(name);
      return config !== undefined && Array.isArray(config.models) ? config.models : [];
    },
    subCtx: (models, overrides = {}) => makeCtx(host, "sub", models, overrides),
  };

  return host;
}
