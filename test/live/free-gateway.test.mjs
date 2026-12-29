// Offline proof for the free-gateway relay and the free-route predicates.
//
// Runs under plain `node --test` (the `test` script globs
// `packages/*/test/*.test.mjs` and `test/**/*.test.mjs`) with NO network: the
// relay's outbound fetch is injected, so every assertion here is local (the
// only sockets are loopback). These tests guard the safety invariants of the
// optional live suite:
//   * money: live prices are numeric STRINGS — "0" authorizes, "0.000"
//     authorizes, "-1", blank, boolean, null, absent, and positive values do
//     not; a route only ever reaches the relay when its catalog proved free;
//   * shape: only concrete `owner/model:free` ids are routes at all;
//   * forwarding: an admitted request carries exactly the four smoke fields
//     (messages, model, stream, max_tokens) to the fixed provider base with
//     the real bearer and `redirect: "error"` — client fallback/router/tools
//     fields and the client's own headers never leave the relay;
//   * resilience: non-2xx upstream answers are verified once, never retried;
//     the 30s upstream deadline aborts; client disconnects cancel upstream.
import assert from "node:assert/strict";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";

import {
  catalogEntryVerdict,
  isConcreteFreeCatalogId,
  parseExplicitRoutes,
  parseRouteSelector,
  priceStatus,
  PROVIDER_NAMES,
  PROVIDERS,
  rankFreeRoutes,
  resolveProviderCredential,
  selectRoutes,
} from "./free-routes.mjs";
import {
  createFreeGateway,
  FORWARD_MAX_TOKENS,
  PROVIDER_CHAT_URLS,
  publicSelectorFromSmokeIdentity,
  renderSmokeProvidersYaml,
  toSmokeSelector,
} from "./free-gateway.mjs";

const REAL_KILO_KEY = "test-kilo-real-key";
const REAL_OPENROUTER_KEY = "test-openrouter-real-key";

/** A verifiable free text-chat catalog row; pass pricing to make it paid/unknown. */
function textCatalogEntry(id, pricing = { prompt: "0", completion: "0" }) {
  return {
    id,
    pricing,
    architecture: { output_modalities: ["text"] },
    supported_parameters: ["max_tokens"],
    context_length: 32_768,
  };
}

function abortError() {
  const err = new Error("aborted");
  err.name = "AbortError";
  return err;
}

/** Injected upstream fetch that answers with a small SSE body and records its call. */
function sseUpstream(calls, { status = 200, contentType = "text/event-stream", chunks } = {}) {
  const list = chunks ?? ["data: hello\n\n", "data: [DONE]\n\n"];
  return async (input, init = {}) => {
    calls.push({ input, init });
    if (status !== 200) {
      return { ok: false, status, headers: { get: () => null }, body: null };
    }
    const body = new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder();
        for (const chunk of list) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    return { ok: true, status, headers: { get: (k) => (k === "content-type" ? contentType : null) }, body };
  };
}

/** Injected upstream fetch that never answers and rejects only when its signal aborts. */
function hangingUpstream(calls) {
  return (input, init = {}) => {
    calls.push({ input, init });
    const { signal } = init;
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(abortError()), { once: true });
    });
  };
}

/** Raw POST against the relay on loopback; resolves {status, contentType, text}. */
function postJson({ port, urlPath, bearer, body }) {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  const headers = { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) };
  if (bearer !== undefined) headers.authorization = `Bearer ${bearer}`;
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: urlPath, method: "POST", headers },
      (res) => {
        let text = "";
        res.on("data", (d) => {
          text += d;
        });
        res.on("end", () => resolve({ status: res.statusCode, contentType: res.headers["content-type"], text }));
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

// ---------------------------------------------------------------------------
// free-routes: the zero-price gate
// ---------------------------------------------------------------------------

test("priceStatus accepts only finite numeric zero, string or number", () => {
  assert.equal(priceStatus(0), "zero");
  assert.equal(priceStatus(-0), "zero");
  assert.equal(priceStatus("0"), "zero");
  assert.equal(priceStatus("0.000"), "zero");
  assert.equal(priceStatus(undefined), "unknown");
  assert.equal(priceStatus(null), "unknown");
  assert.equal(priceStatus(true), "unknown");
  assert.equal(priceStatus(false), "unknown");
  assert.equal(priceStatus(""), "unknown");
  assert.equal(priceStatus("   "), "unknown");
  assert.equal(priceStatus("free"), "unknown");
  assert.equal(priceStatus(Number.NaN), "unknown");
  assert.equal(priceStatus(Number.POSITIVE_INFINITY), "unknown");
  assert.equal(priceStatus("-1"), "nonzero");
  assert.equal(priceStatus(0.0001), "nonzero");
  assert.equal(priceStatus("1e-9"), "nonzero");
});

test("catalog prices that are unavailable, unknown, or positive do not authorize a turn", () => {
  const id = "z-ai/glm-4.5-air:free";
  // Kilo rows normally carry `isFree: true`; the no-flag rows are built below
  // by overriding it to undefined.
  const entry = (pricing, extra = { isFree: true }) => ({ id, pricing, ...extra });

  // Missing / null / blank / boolean pricing is unknown → not free.
  assert.equal(catalogEntryVerdict({ id }, "kilo").free, false);
  assert.equal(catalogEntryVerdict({ id, pricing: null }, "kilo").free, false);
  assert.equal(catalogEntryVerdict(entry(undefined), "kilo").free, false);
  assert.equal(catalogEntryVerdict(entry({ prompt: "", completion: "0" }), "kilo").free, false);
  assert.equal(catalogEntryVerdict(entry({ prompt: null, completion: 0 }), "kilo").free, false);
  assert.equal(catalogEntryVerdict(entry({ prompt: true, completion: 0 }), "kilo").free, false);

  // Live shape: numeric-string zeros pass; negative strings ("−1") do not.
  assert.equal(catalogEntryVerdict(entry({ prompt: "0", completion: "0", discount: 0 }), "kilo").free, true);
  assert.equal(catalogEntryVerdict(entry({ prompt: 0, completion: 0 }), "kilo").free, true);
  const rejected = catalogEntryVerdict(entry({ prompt: "-1", completion: "-1" }), "kilo");
  assert.equal(rejected.free, false);
  assert.match(rejected.reason, /nonzero/);

  // Other monetary fields, when present, must be zero too; a discount field is
  // not a charge and is ignored.
  assert.equal(catalogEntryVerdict(entry({ prompt: "0", completion: "0", image: "0" }), "kilo").free, true);
  assert.equal(
    catalogEntryVerdict(entry({ prompt: 0, completion: 0, input_cache_read: "0.01" }), "kilo").free,
    false,
  );
  assert.equal(
    catalogEntryVerdict(entry({ prompt: 0, completion: 0, web_search: "unknown-currency" }), "kilo").free,
    false,
  );
  assert.equal(
    catalogEntryVerdict(entry({ prompt: 0, completion: 0, internal_reasoning: null }), "kilo").free,
    false,
  );
  assert.equal(
    catalogEntryVerdict(entry({ prompt: 0, completion: 0, input_cache_write: "0" }), "kilo").free,
    true,
  );

  // Kilo's row must carry `isFree === true`; openrouter only needs the price
  // proof plus the `:free` id.
  assert.equal(catalogEntryVerdict(entry({ prompt: "0", completion: "0" }, { isFree: false }), "kilo").free, false);
  assert.equal(catalogEntryVerdict(entry({ prompt: "0", completion: "0" }, { isFree: true }), "kilo").free, true);
  assert.equal(catalogEntryVerdict({ id, pricing: { prompt: "0", completion: "0" } }, "openrouter").free, true);

  // Reasons name the catalog id and field, never a credential.
  const reason = catalogEntryVerdict(entry({ prompt: 1, completion: 0 }), "kilo").reason;
  assert.match(reason, /z-ai\/glm-4\.5-air:free/);
  assert.match(reason, /prompt/);
});

test("concrete free ids: shape, :free marker, no alias or URL or pin", () => {
  assert.equal(isConcreteFreeCatalogId("z-ai/glm-4.5-air:free"), true);
  assert.equal(isConcreteFreeCatalogId("meta-llama/llama-3.3-70b-instruct:free"), true);
  assert.equal(isConcreteFreeCatalogId("inclusionai/ling-3.2-flash:free"), true);
  assert.equal(isConcreteFreeCatalogId("owner./model:free"), false);
  assert.equal(isConcreteFreeCatalogId("owner/model.:free"), false);
  assert.equal(isConcreteFreeCatalogId("owner.with.dot/model.1:free"), true);

  assert.equal(isConcreteFreeCatalogId("kilo-auto/free"), false); // routing alias, no :free
  assert.equal(isConcreteFreeCatalogId("reflection/beam-free"), false);
  assert.equal(isConcreteFreeCatalogId("kilo-auto/free:free"), false); // alias owner
  assert.equal(isConcreteFreeCatalogId("auto/anything:free"), false); // alias owner, belt and braces
  assert.equal(isConcreteFreeCatalogId("z-ai/glm-4.5-air"), false); // no :free suffix
  assert.equal(isConcreteFreeCatalogId("https://evil.example/a:free"), false);
  assert.equal(isConcreteFreeCatalogId("z-ai/glm@v1:free"), false); // upstream pin marker
  assert.equal(isConcreteFreeCatalogId("z-ai/glm 4:free"), false); // whitespace
  assert.equal(isConcreteFreeCatalogId(" z-ai/glm:free"), false);
  assert.equal(isConcreteFreeCatalogId(":free"), false);
  assert.equal(isConcreteFreeCatalogId("z-ai:free"), false);
  assert.equal(isConcreteFreeCatalogId("z-ai/.:free"), false);
  assert.equal(isConcreteFreeCatalogId(""), false);
  assert.equal(isConcreteFreeCatalogId(undefined), false);
  assert.equal(isConcreteFreeCatalogId(42), false);
});

test("explicit OMP_LIVE_ROUTES accepts two or the historical three distinct selectors, in supplied order", () => {
  const two = parseExplicitRoutes("openrouter/owner/beta-8b:free,kilo/owner/alpha-3b:free");
  assert.equal(two.ok, true);
  assert.deepEqual(two.routes.map((r) => r.selector), [
    "openrouter/owner/beta-8b:free",
    "kilo/owner/alpha-3b:free",
  ]);

  const raw =
    "kilo/z-ai/glm-4.5-air:free,openrouter/meta-llama/llama-3.3-70b-instruct:free,kilo/deepseek/deepseek-r1:free";
  const parsed = parseExplicitRoutes(raw);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.routes.map((r) => r.selector), [
    "kilo/z-ai/glm-4.5-air:free",
    "openrouter/meta-llama/llama-3.3-70b-instruct:free",
    "kilo/deepseek/deepseek-r1:free",
  ]);
  // The consumer takes the last two supplied routes as the pool.
  assert.deepEqual(parsed.routes.slice(-2).map((r) => r.selector), [
    "openrouter/meta-llama/llama-3.3-70b-instruct:free",
    "kilo/deepseek/deepseek-r1:free",
  ]);

  // One or four entries are not accepted.
  assert.equal(parseExplicitRoutes("kilo/z-ai/glm-4.5-air:free").ok, false);
  assert.equal(
    parseExplicitRoutes("kilo/a/one:free,kilo/b/two:free,kilo/c/three:free,kilo/d/four:free").ok,
    false,
  );
  // Duplicates are rejected in both the two- and three-entry shapes.
  assert.equal(parseExplicitRoutes("kilo/z-ai/glm-4.5-air:free,kilo/z-ai/glm-4.5-air:free").ok, false);
  assert.equal(
    parseExplicitRoutes("kilo/z-ai/glm-4.5-air:free,kilo/deepseek/deepseek-r1:free,kilo/z-ai/glm-4.5-air:free").ok,
    false,
  );
  // Unknown provider.
  assert.equal(parseExplicitRoutes("gpt/z-ai/glm-4.5-air:free,kilo/deepseek/deepseek-r1:free").ok, false);
  // Whitespace inside a selector.
  assert.equal(parseExplicitRoutes("kilo/ not-free,kilo/deepseek/deepseek-r1:free").ok, false);

  const single = parseRouteSelector("openrouter/meta-llama/llama-3.3-70b-instruct:free");
  assert.equal(single.ok, true);
  assert.equal(single.route.provider, "openrouter");
  assert.equal(parseRouteSelector("kilo-auto/free:free").ok, false);
  assert.equal(parseRouteSelector(" reflection/beam-free").ok, false);
  assert.equal(parseRouteSelector("mid-dash,comma:free").ok, false);
});

test("Kilo's public catalog is opt-in and supplies only verified free routes", async () => {
  const freeRows = ["owner/one:free", "owner/two:free", "owner/three:free"].map(id => ({
    id,
    isFree: true,
    pricing: { prompt: "0", completion: "0" },
  }));
  const paid = { ...freeRows[0], id: "owner/paid:free", pricing: { prompt: "1", completion: "1" } };
  const toolsOnly = { ...freeRows[0], id: "owner/toolcall-1b:free", supported_parameters: ["tools"] };
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ data: [paid, toolsOnly, ...freeRows] }) };
  };
  const publicKilo = { OMP_LIVE_KILO_ANONYMOUS: "1" };
  assert.equal((await selectRoutes({}, { fetchImpl })).status, "skip");
  assert.equal(calls.length, 0);
  assert.equal(await resolveProviderCredential("openrouter", publicKilo), undefined);
  assert.equal(await resolveProviderCredential("kilo", { ...publicKilo, KILO_API_KEY: REAL_KILO_KEY }), REAL_KILO_KEY);

  const selected = await selectRoutes(publicKilo, { fetchImpl });
  assert.equal(selected.status, "ok");
  // Exactly the two best verified routes: all three rows tie on size,
  // reasoning, and context, so lexical order puts "three" ahead of "two".
  assert.deepEqual(selected.routes.map(route => route.selector), [
    "kilo/owner/one:free",
    "kilo/owner/three:free",
  ]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://ai-gateway.kilo.ai/api/v1/models");
  assert.equal(Object.hasOwn(calls[0].options.headers, "authorization"), false);

  const explicit = await selectRoutes({
    ...publicKilo,
    OMP_LIVE_ROUTES: "kilo/owner/one:free,kilo/owner/two:free,kilo/owner/paid:free",
  }, { fetchImpl });
  assert.equal(explicit.status, "fail");
  assert.match(explicit.reason, /nonzero/);

  const unsupported = await selectRoutes({
    ...publicKilo,
    OMP_LIVE_ROUTES: "kilo/owner/one:free,kilo/owner/two:free,kilo/owner/toolcall-1b:free",
  }, { fetchImpl });
  assert.equal(unsupported.status, "fail");
  assert.match(unsupported.reason, /bounded text chat/);

  // A two-route explicit override is returned in supplied order, not ranked.
  const explicitTwo = await selectRoutes({
    ...publicKilo,
    OMP_LIVE_ROUTES: "kilo/owner/two:free,kilo/owner/one:free",
  }, { fetchImpl });
  assert.equal(explicitTwo.status, "ok");
  assert.deepEqual(explicitTwo.routes.map(route => route.selector), [
    "kilo/owner/two:free",
    "kilo/owner/one:free",
  ]);
});

test("OpenRouter's authenticated account catalog yields exactly the two best verified free routes", async () => {
  const alpha = textCatalogEntry("owner/alpha-3b:free");
  const beta = textCatalogEntry("owner/beta-8b:free");
  const gamma = textCatalogEntry("owner/gamma-70b:free");
  const paid = textCatalogEntry("owner/paid-1b:free", { prompt: "0.0001", completion: "0" });
  const env = { OPENROUTER_API_KEY: REAL_OPENROUTER_KEY };
  const fetchRows = (rows, calls) => async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ data: rows }) };
  };

  // Three eligible rows plus a paid one (which would rank first on size):
  // ranking picks exactly alpha and beta, never a third/pin route. There is
  // no row for a retired free model — selection comes from what the account
  // catalog actually offers now, never from a hardcoded pin.
  const calls = [];
  const selected = await selectRoutes(env, { fetchImpl: fetchRows([gamma, paid, beta, alpha], calls) });
  assert.equal(selected.status, "ok");
  assert.deepEqual(selected.routes.map(route => route.selector), [
    "openrouter/owner/alpha-3b:free",
    "openrouter/owner/beta-8b:free",
  ]);
  assert.equal(PROVIDERS.openrouter.modelsUrl, "https://openrouter.ai/api/v1/models/user");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://openrouter.ai/api/v1/models/user");
  assert.equal(calls[0].options.headers.authorization, `Bearer ${REAL_OPENROUTER_KEY}`);

  // Exactly two eligible rows (the third row is paid) is enough: no retired
  // third route needs replacing.
  const twoEligible = await selectRoutes(env, { fetchImpl: fetchRows([paid, beta, alpha], []) });
  assert.equal(twoEligible.status, "ok");
  assert.deepEqual(twoEligible.routes.map(route => route.catalogId), [
    "owner/alpha-3b:free",
    "owner/beta-8b:free",
  ]);
});

test("OpenRouter auto-selection skips unless two distinct eligible routes remain", async () => {
  const alpha = textCatalogEntry("owner/alpha-3b:free");
  const beta = textCatalogEntry("owner/beta-8b:free");
  const paid = textCatalogEntry("owner/paid-1b:free", { prompt: "0.0001", completion: "0" });
  const unknown = textCatalogEntry("owner/unknown-2b:free", { prompt: null, completion: "0" });
  const env = { OPENROUTER_API_KEY: REAL_OPENROUTER_KEY };
  const fetchRows = (rows) => async () => ({ ok: true, json: async () => ({ data: rows }) });

  // One eligible route plus paid and price-unknown rows: no fallback, a skip.
  const onlyOne = await selectRoutes(env, { fetchImpl: fetchRows([paid, unknown, alpha]) });
  assert.equal(onlyOne.status, "skip");
  assert.deepEqual(onlyOne.routes, []);
  assert.match(onlyOne.reason, /only 1 verifiably free/);

  // Duplicate catalog rows count once, so they cannot manufacture a pair.
  const duplicated = await selectRoutes(env, { fetchImpl: fetchRows([alpha, { ...alpha }, paid]) });
  assert.equal(duplicated.status, "skip");
  assert.deepEqual(duplicated.routes, []);
  assert.match(duplicated.reason, /only 1 verifiably free/);

  // Without a key the authenticated account catalog is never requested.
  const calls = [];
  const tracking = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ data: [alpha, beta] }) };
  };
  assert.equal((await selectRoutes({}, { fetchImpl: tracking })).status, "skip");
  assert.equal(calls.length, 0);
});

test("explicit OpenRouter routes are verified against /models/user, all of them, in supplied order", async () => {
  const alpha = textCatalogEntry("owner/alpha-3b:free");
  const beta = textCatalogEntry("owner/beta-8b:free");
  const gamma = textCatalogEntry("owner/gamma-70b:free");
  const paid = textCatalogEntry("owner/paid-1b:free", { prompt: "0.0001", completion: "0" });
  const unknown = textCatalogEntry("owner/unknown-2b:free", { prompt: null, completion: "0" });
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ data: [alpha, beta, gamma, paid, unknown] }) };
  };
  const env = { OPENROUTER_API_KEY: REAL_OPENROUTER_KEY };

  const two = await selectRoutes({
    ...env,
    OMP_LIVE_ROUTES: "openrouter/owner/beta-8b:free,openrouter/owner/alpha-3b:free",
  }, { fetchImpl });
  assert.equal(two.status, "ok");
  assert.deepEqual(two.routes.map(route => route.selector), [
    "openrouter/owner/beta-8b:free",
    "openrouter/owner/alpha-3b:free",
  ]);
  assert.equal(calls.at(-1).url, "https://openrouter.ai/api/v1/models/user");
  assert.equal(calls.at(-1).options.headers.authorization, `Bearer ${REAL_OPENROUTER_KEY}`);

  const three = await selectRoutes({
    ...env,
    OMP_LIVE_ROUTES: "openrouter/owner/gamma-70b:free,openrouter/owner/beta-8b:free,openrouter/owner/alpha-3b:free",
  }, { fetchImpl });
  assert.equal(three.status, "ok");
  assert.deepEqual(three.routes.map(route => route.selector), [
    "openrouter/owner/gamma-70b:free",
    "openrouter/owner/beta-8b:free",
    "openrouter/owner/alpha-3b:free",
  ]);
  assert.deepEqual(three.routes.slice(-2).map(route => route.selector), [
    "openrouter/owner/beta-8b:free",
    "openrouter/owner/alpha-3b:free",
  ]);

  // The historical leading entry is verified too, even though the consumer
  // pool is only the last two routes.
  const paidExtra = await selectRoutes({
    ...env,
    OMP_LIVE_ROUTES: "openrouter/owner/paid-1b:free,openrouter/owner/beta-8b:free,openrouter/owner/alpha-3b:free",
  }, { fetchImpl });
  assert.equal(paidExtra.status, "fail");
  assert.match(paidExtra.reason, /owner\/paid-1b:free/);
  assert.match(paidExtra.reason, /nonzero/);

  const unknownExplicit = await selectRoutes({
    ...env,
    OMP_LIVE_ROUTES: "openrouter/owner/alpha-3b:free,openrouter/owner/unknown-2b:free",
  }, { fetchImpl });
  assert.equal(unknownExplicit.status, "fail");
  assert.match(unknownExplicit.reason, /owner\/unknown-2b:free/);
  assert.match(unknownExplicit.reason, /not a comparable number/);

  // A retired model absent from the account catalog cannot be verified.
  const retired = await selectRoutes({
    ...env,
    OMP_LIVE_ROUTES: "openrouter/owner/alpha-3b:free,openrouter/owner/retired-1b:free",
  }, { fetchImpl });
  assert.equal(retired.status, "skip");
  assert.match(retired.reason, /absent from the live openrouter catalog/);
});

test("ranking keeps the pre-existing order across providers", () => {
  // paramBillions only matches digits immediately followed by "b" (so
  // "deepseek-r1" has no recognizable bill and sorts last), then nonreasoning
  // wins inside a parameter tie, then the larger context, then lexical.
  const route = (selector, context = 0, params = []) => ({
    selector,
    catalogId: selector.split("/").slice(1).join("/"),
    entry: { context_length: context, supported_parameters: params },
  });
  const tiny = route("kilo/tiny-model/1b:free", 32_768);
  const beta3b = route("openrouter/beta-3b:free", 4_000);
  const alpha3b = route("kilo/alpha-3b:free", 8_192, ["reasoning"]);
  const gamma4b = route("kilo/z-ai/gamma-4b:free", 196_608, ["reasoning"]);
  const glm4b = route("kilo/z-ai/glm-4b:free", 98_304, ["reasoning"]);
  const deepseek = route("openrouter/deepseek/deepseek-r1:free", 163_840);
  const ranked = rankFreeRoutes([glm4b, alpha3b, deepseek, tiny, beta3b, gamma4b]);
  assert.deepEqual(
    ranked.map((r) => r.selector),
    [
      "kilo/tiny-model/1b:free",
      "openrouter/beta-3b:free",
      "kilo/alpha-3b:free",
      "kilo/z-ai/gamma-4b:free",
      "kilo/z-ai/glm-4b:free",
      "openrouter/deepseek/deepseek-r1:free",
    ],
  );
  // "Same bases by construct": the relay forwards to the URLs the catalogs came from.
  assert.equal(PROVIDER_CHAT_URLS.kilo, PROVIDERS.kilo.chatUrl);
  assert.equal(PROVIDER_CHAT_URLS.openrouter, PROVIDERS.openrouter.chatUrl);
});

test("require-OpenRouter mode probes verified routes, Kilo only as a distinct backup", async () => {
  const env = {
    OMP_LIVE_REQUIRE_OPENROUTER: "1",
    OPENROUTER_API_KEY: REAL_OPENROUTER_KEY,
    OMP_LIVE_KILO_ANONYMOUS: "1",
  };
  const withTools = id => ({ ...textCatalogEntry(id), supported_parameters: ["max_tokens", "tools"] });
  const kilo = (id) => ({ ...textCatalogEntry(id), isFree: true });
  const paid = textCatalogEntry("owner/paid-1b:free", { prompt: "0.0001", completion: "0" });
  // Catalogs are served per provider; chat probes answer 200 only for ids in
  // `available` (429 otherwise), like a rate-limited free route would.
  const run = async ({ openRouterRows, kiloRows, available, replies = {} }) => {
    const calls = [];
    const fetchImpl = async (url, options) => {
      const href = String(url);
      if (href === PROVIDERS.openrouter.modelsUrl || href === PROVIDERS.kilo.modelsUrl) {
        const rows = href === PROVIDERS.openrouter.modelsUrl ? openRouterRows : kiloRows;
        return { ok: true, json: async () => ({ data: rows }) };
      }
      const model = JSON.parse(options.body).model;
      calls.push({ url: href, options, model });
      if (replies[model]) return replies[model];
      if (!available.has(model)) return new Response(null, { status: 429 });
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: "OK" } }] });
    };
    return { calls, selected: await selectRoutes(env, { fetchImpl }) };
  };
  const ids = (routes) => routes.map((route) => route.catalogId).sort();
  const providers = (routes) => routes.map((route) => route.provider);

  // Two available OpenRouter routes win outright; the paid row would rank
  // first on size but is never probed, because the catalog verdict excludes it.
  const alpha = "owner/alpha-3b:free";
  const beta = "owner/beta-8b:free";
  const backup = "owner/backup-4b:free";
  const twoOpenRouter = await run({
    openRouterRows: [paid, withTools(beta), textCatalogEntry(alpha)],
    kiloRows: [kilo(backup)],
    available: new Set([alpha, beta, backup]),
  });
  assert.equal(twoOpenRouter.selected.status, "ok");
  assert.deepEqual(providers(twoOpenRouter.selected.routes), ["openrouter", "openrouter"]);
  assert.deepEqual(ids(twoOpenRouter.selected.routes), [alpha, beta].sort());
  assert.equal(twoOpenRouter.calls.some((call) => call.model === paid.id), false);
  assert.equal(twoOpenRouter.selected.routes.at(-1).catalogId, beta, "resume on the tool-capable model, not the smaller text-only one");
  const textOnly = await run({
    openRouterRows: [textCatalogEntry(alpha), textCatalogEntry(beta)],
    kiloRows: [kilo(backup)], available: new Set([alpha, beta, backup]),
  });
  assert.equal(textOnly.selected.status, "fail");
  assert.equal(textOnly.calls.length, 0, "no requests without an eligible function target");

  const broken = ["owner/error-1b:free", "owner/empty-1b:free", "owner/stream-1b:free"];
  const recovered = await run({
    openRouterRows: [...broken, alpha, beta].map(withTools),
    kiloRows: [],
    available: new Set([alpha, beta]),
    replies: {
      [broken[0]]: Response.json({ error: { message: "unavailable" } }),
      [broken[1]]: Response.json({ choices: [{ finish_reason: "stop", message: { content: " " } }] }),
      [broken[2]]: new Response('data: {"error":{"message":"unavailable"}}\n\n'),
    },
  });
  assert.deepEqual(ids(recovered.selected.routes), [alpha, beta].sort());

  for (const prefix of ["", `openrouter/${beta},`]) {
    const result = await selectRoutes({
      ...env, OMP_LIVE_ROUTES: `${prefix}openrouter/${alpha},kilo/${backup}`,
    }, { fetchImpl: async () => assert.fail("invalid resume route must not contact a provider") });
    assert.equal(result.status, "fail");
    assert.match(result.reason, /resumed route/);
  }

  // One limited + one available OpenRouter route: the anonymous Kilo backup
  // supplies the first slot, without the OpenRouter key being forwarded.
  const limited = "owner/limited-2b:free";
  const availableModel = "owner/available-3b:free";
  const withBackup = await run({
    openRouterRows: [paid, withTools(limited), withTools(availableModel)],
    kiloRows: [kilo(backup)],
    available: new Set([availableModel, backup]),
  });
  assert.equal(withBackup.selected.status, "ok");
  assert.deepEqual(providers(withBackup.selected.routes), ["kilo", "openrouter"]);
  assert.deepEqual(ids(withBackup.selected.routes), [availableModel, backup].sort());
  assert.equal(withBackup.calls.some((call) => call.model === limited), true, "the limited route was probed");
  const openRouterProbe = withBackup.calls.find((call) => call.url === PROVIDERS.openrouter.chatUrl);
  assert.equal(openRouterProbe.options.method, "POST");
  assert.equal(openRouterProbe.options.headers.authorization, `Bearer ${REAL_OPENROUTER_KEY}`);
  const kiloProbe = withBackup.calls.find((call) => call.url === PROVIDERS.kilo.chatUrl);
  assert.ok(kiloProbe, "the Kilo backup was probed");
  assert.equal(Object.hasOwn(kiloProbe.options.headers, "authorization"), false);

  // The same catalog id on both providers counts once: Kilo must supply a
  // different model, not a second copy of the selected OpenRouter route.
  const shared = "owner/shared-1b:free";
  const distinctBackup = "owner/distinct-9b:free";
  const duplicated = await run({
    openRouterRows: [withTools(shared), withTools("owner/other-2b:free")],
    kiloRows: [kilo(shared), kilo(distinctBackup)],
    available: new Set([shared, distinctBackup]),
  });
  assert.equal(duplicated.selected.status, "ok");
  assert.deepEqual(providers(duplicated.selected.routes), ["kilo", "openrouter"]);
  assert.deepEqual(ids(duplicated.selected.routes), [distinctBackup, shared].sort());

  // Every OpenRouter candidate rate-limited: a public Kilo route alone can
  // never satisfy the pair, so selection is not ok.
  const allLimited = await run({
    openRouterRows: [withTools(limited), withTools("owner/limited-2-5b:free")],
    kiloRows: [kilo(backup)],
    available: new Set([backup]),
  });
  assert.notEqual(allLimited.selected.status, "ok");
  assert.deepEqual(allLimited.selected.routes, []);
  assert.equal(allLimited.calls.some((call) => call.model === limited), true, "the limited route was probed");

  // No eligible OpenRouter row at all (paid only): still not ok, and the
  // paid row is never probed.
  const noEligible = await run({
    openRouterRows: [paid],
    kiloRows: [kilo(backup), kilo("owner/backup-2-5b:free")],
    available: new Set([backup, "owner/backup-2-5b:free"]),
  });
  assert.notEqual(noEligible.selected.status, "ok");
  assert.deepEqual(noEligible.selected.routes, []);
  assert.equal(noEligible.calls.some((call) => call.model === paid.id), false);
});

// ---------------------------------------------------------------------------
// relay: local admissions, forwarding shape, upstream handling
// ---------------------------------------------------------------------------

const SMOKE_MODEL = "z-ai/glm-4.5-air:free";
const SMOKE_SELECTORS = [
  { selector: "kilo/z-ai/glm-4.5-air:free", provider: "kilo", catalogId: SMOKE_MODEL },
];
const PROMPT = "Reply with exactly: OK";
const CHAT_BODY = {
  messages: [{ role: "user", content: PROMPT }],
  model: SMOKE_MODEL,
  stream: true,
  max_tokens: 8_000,
};

async function withGateway(options, run) {
  const gateway = await createFreeGateway(options);
  try {
    return await run(gateway);
  } finally {
    await gateway.close();
  }
}

test("local rejections never touch the upstream fetch", async () => {
  const calls = [];
  await withGateway(
    {
      routes: SMOKE_SELECTORS,
      providerKeys: { kilo: REAL_KILO_KEY },
      fetchImpl: sseUpstream(calls),
    },
    async (gateway) => {
      const wrongBearer = await postJson({
        port: gateway.port,
        urlPath: "/kilo/v1/chat/completions",
        bearer: "wrong-bearer",
        body: CHAT_BODY,
      });
      assert.equal(wrongBearer.status, 401);

      const absentBearer = await postJson({
        port: gateway.port,
        urlPath: "/kilo/v1/chat/completions",
        body: CHAT_BODY,
      });
      assert.equal(absentBearer.status, 401);

      const badPath = await postJson({ port: gateway.port, urlPath: "/v1/chat/completions", bearer: gateway.bearer, body: CHAT_BODY });
      assert.equal(badPath.status, 404);

      const nonChatPath = await postJson({
        port: gateway.port,
        urlPath: "/kilo/v1/embeddings",
        bearer: gateway.bearer,
        body: CHAT_BODY,
      });
      assert.equal(nonChatPath.status, 404);

      const malformed = await postJson({
        port: gateway.port,
        urlPath: "/kilo/v1/chat/completions",
        bearer: gateway.bearer,
        body: "{not json",
      });
      assert.equal(malformed.status, 400);

      const unlistedModel = await postJson({
        port: gateway.port,
        urlPath: "/kilo/v1/chat/completions",
        bearer: gateway.bearer,
        body: { ...CHAT_BODY, model: "some/paid-model:free" },
      });
      assert.equal(unlistedModel.status, 403);

      const unknownProvider = await postJson({
        port: gateway.port,
        urlPath: "/gpt/v1/chat/completions",
        bearer: gateway.bearer,
        body: CHAT_BODY,
      });
      assert.equal(unknownProvider.status, 404);

      const notChat = await postJson({
        port: gateway.port,
        urlPath: "/kilo/v1/chat/completions",
        bearer: gateway.bearer,
        body: { model: SMOKE_MODEL },
      });
      assert.equal(notChat.status, 400);

      assert.equal(calls.length, 0, "no upstream call may be triggered by a rejected request");
      assert.equal(gateway.snapshot().admitted, 0);
    },
  );
});

test("admitted requests forward only chat content and fixed generation settings to the provider base", async () => {
  const calls = [];
  await withGateway(
    { routes: SMOKE_SELECTORS, providerKeys: { kilo: REAL_KILO_KEY }, fetchImpl: sseUpstream(calls) },
    async (gateway) => {
      const clientBody = {
        ...CHAT_BODY,
        stream: false,
        temperature: 0.7,
        tools: [{ type: "function", function: { name: "read", parameters: {} } }],
        tool_choice: "auto",
        router: "fallback:paid-model",
        fallbacks: ["paid/model"],
        models: ["paid/model"],
        provider: { order: ["paid"] },
        max_completion_tokens: 4096,
        stream_options: { include_usage: true },
      };
      const response = await postJson({
        port: gateway.port,
        urlPath: "/kilo/v1/chat/completions",
        bearer: gateway.bearer,
        body: clientBody,
      });
      assert.equal(response.status, 200);
      assert.equal(response.contentType, "text/event-stream");

      assert.equal(calls.length, 1, "exactly one upstream connection per admitted request");
      const [call] = calls;
      assert.equal(call.input, PROVIDERS.kilo.chatUrl); // same base that served the catalog
      assert.equal(call.init.method, "POST");
      assert.equal(call.init.redirect, "error");
      assert.deepEqual(Object.keys(call.init.headers).sort(), ["accept", "authorization", "content-type"]);
      assert.equal(call.init.headers.authorization, `Bearer ${REAL_KILO_KEY}`);

      const forwarded = JSON.parse(call.init.body);
      assert.deepEqual(Object.keys(forwarded).sort(), ["max_tokens", "messages", "model", "stream", "temperature"]);
      assert.equal(forwarded.temperature, 0);
      assert.equal(forwarded.model, SMOKE_MODEL); // the exact verified id
      assert.equal(forwarded.stream, true);
      assert.equal(forwarded.max_tokens, FORWARD_MAX_TOKENS);
      assert.deepEqual(forwarded.messages, [{ role: "user", content: PROMPT }]);

      // SSE bytes and content type reached the client untouched.
      assert.equal(response.text, "data: hello\n\ndata: [DONE]\n\n");
    },
  );
});

test("anonymous relay access omits Authorization only for Kilo and denies paid models", async () => {
  const calls = [];
  await withGateway(
    {
      routes: SMOKE_SELECTORS,
      providerKeys: { kilo: "", openrouter: "" },
      fetchImpl: sseUpstream(calls),
    },
    async gateway => {
      const send = (provider, body) => postJson({
        port: gateway.port,
        urlPath: `/${provider}/v1/chat/completions`,
        bearer: gateway.bearer,
        body,
      });
      assert.equal((await send("openrouter", CHAT_BODY)).status, 500);
      assert.equal((await send("kilo", { ...CHAT_BODY, model: "owner/paid-model" })).status, 403);
      assert.equal(calls.length, 0);

      assert.equal((await send("kilo", { ...CHAT_BODY, fallbacks: ["owner/paid-model"] })).status, 200);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].input, "https://ai-gateway.kilo.ai/api/v1/chat/completions");
      assert.equal(Object.hasOwn(calls[0].init.headers, "authorization"), false);
      assert.equal(Object.hasOwn(JSON.parse(calls[0].init.body), "fallbacks"), false);
    },
  );
});

test("a non-2xx upstream answer is passed through and never retried", async () => {
  const calls = [];
  await withGateway(
    { routes: SMOKE_SELECTORS, providerKeys: { kilo: REAL_KILO_KEY }, fetchImpl: sseUpstream(calls, { status: 429 }) },
    async (gateway) => {
      const response = await postJson({
        port: gateway.port,
        urlPath: "/kilo/v1/chat/completions",
        bearer: gateway.bearer,
        body: CHAT_BODY,
      });
      assert.equal(response.status, 429);
      assert.equal(calls.length, 1, "no retry after an upstream rejection");
      const snapshot = gateway.snapshot();
      assert.equal(snapshot.admitted, 1);
      assert.deepEqual(snapshot.bySelector[`kilo/${SMOKE_MODEL}`].statuses, [429]);
    },
  );
});

test("the upstream deadline aborts the request and answers 504", async () => {
  const calls = [];
  await withGateway(
    { routes: SMOKE_SELECTORS, providerKeys: { kilo: REAL_KILO_KEY }, fetchImpl: hangingUpstream(calls), upstreamTimeoutMs: 120 },
    async (gateway) => {
      const response = await postJson({
        port: gateway.port,
        urlPath: "/kilo/v1/chat/completions",
        bearer: gateway.bearer,
        body: CHAT_BODY,
      });
      assert.equal(response.status, 504);
      assert.equal(calls.length, 1, "the deadline never produces a second attempt");
      assert.equal(gateway.snapshot().bySelector[`kilo/${SMOKE_MODEL}`].statuses.at(-1), "timeout");
    },
  );
});

test("a body that stalls after the headers is still aborted by the deadline", async () => {
  const calls = [];
  await withGateway(
    {
      routes: SMOKE_SELECTORS,
      providerKeys: { kilo: REAL_KILO_KEY },
      fetchImpl: stalledBodyUpstream(calls),
      upstreamTimeoutMs: 120,
    },
    async (gateway) => {
      // Without a live deadline this promise never settles: the stub sends
      // headers and then nothing, forever. Race it so a regression fails fast
      // instead of hanging the suite.
      const response = await Promise.race([
        postJson({
          port: gateway.port,
          urlPath: "/kilo/v1/chat/completions",
          bearer: gateway.bearer,
          body: CHAT_BODY,
        }),
        new Promise((_, reject) => setTimeout(() => reject(new Error("relay never ended the stalled stream")), 3000)),
      ]);
      assert.equal(response.status, 200, "headers reached the client before the stall");
      assert.equal(response.text, "");
      assert.equal(calls.length, 1, "the deadline never produces a second attempt");
      assert.equal(
        gateway.snapshot().bySelector[`kilo/${SMOKE_MODEL}`].statuses.at(-1),
        "timeout",
        "the stalled body is recorded as a timeout so the caller can skip it",
      );
    },
  );
});

/** Headers immediately, then a body that never emits or closes until aborted. */
function stalledBodyUpstream(calls) {
  return (input, init = {}) => {
    calls.push({ input, init });
    const { signal } = init;
    const body = new ReadableStream({
      start(controller) {
        signal?.addEventListener(
          "abort",
          () => {
            try {
              controller.error(abortError());
            } catch {
              // Already terminated; nothing to signal.
            }
          },
          { once: true },
        );
      },
    });
    return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }));
  };
}

test("a client disconnect cancels the in-flight upstream request", async () => {
  const calls = [];
  await withGateway(
    { routes: SMOKE_SELECTORS, providerKeys: { kilo: REAL_KILO_KEY }, fetchImpl: hangingUpstream(calls) },
    async (gateway) => {
      const payload = JSON.stringify(CHAT_BODY);
      await new Promise((resolveDone) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: gateway.port,
            path: "/kilo/v1/chat/completions",
            method: "POST",
            headers: {
              authorization: `Bearer ${gateway.bearer}`,
              "content-type": "application/json",
              "content-length": String(Buffer.byteLength(payload)),
            },
          },
          (res) => {
            // Headers arrived only if the upstream answered; with a hanging
            // upstream this never fires, so destroying below is the flow.
            res.resume();
          },
        );
        req.on("error", () => resolveDone()); // expected: our own destroy
        req.end(payload);
        (async () => {
          // Bounded: if the relay rejects the request locally, `calls` never
          // fills and this loop would hang instead of failing the assertion.
          const deadline = Date.now() + 2000;
          while (calls.length === 0 && Date.now() < deadline) await sleep(5);
          await sleep(20);
          req.destroy();
          resolveDone();
        })();
      });
      assert.equal(calls.length, 1, "the request was admitted before the disconnect");
      for (let i = 0; i < 100 && !calls[0].init.signal.aborted; i += 1) {
        await sleep(10);
      }
      assert.equal(calls[0].init.signal.aborted, true, "upstream was cancelled on client disconnect");
    },
  );
});

// The suite above binds a handful of loopback sockets only; no test reaches
// the internet.
test("translation helpers and generated yaml stay within the smoke namespace", () => {
  assert.equal(toSmokeSelector("kilo/z-ai/glm-4.5-air:free"), "smoke-kilo/z-ai/glm-4.5-air:free");
  assert.equal(
    toSmokeSelector("openrouter/meta-llama/llama-3.3-70b-instruct:free"),
    "smoke-openrouter/meta-llama/llama-3.3-70b-instruct:free",
  );
  assert.equal(toSmokeSelector("gpt/z-ai/glm-4.5-air:free"), null);
  assert.equal(toSmokeSelector("free"), null);
  assert.equal(publicSelectorFromSmokeIdentity("smoke-kilo/z-ai/glm-4.5-air:free"), "kilo/z-ai/glm-4.5-air:free");
  assert.equal(publicSelectorFromSmokeIdentity("kilo/z-ai/glm-4.5-air:free"), null);
  assert.equal(publicSelectorFromSmokeIdentity("other/thing"), null);

  const routes = [
    { selector: "kilo/z-ai/glm-4.5-air:free", provider: "kilo", catalogId: "z-ai/glm-4.5-air:free", entry: { context_length: 98_304, max_completion_tokens: 49152 } },
    { selector: "openrouter/meta-llama/llama-3.3-70b-instruct:free", provider: "openrouter", catalogId: "meta-llama/llama-3.3-70b-instruct:free", entry: {} },
    { selector: "kilo/deepseek/deepseek-r1:free", provider: "kilo", catalogId: "deepseek/deepseek-r1:free", entry: { context_length: 163_840 } },
  ];
  const yaml = renderSmokeProvidersYaml({ routes, bearer: "smoke-per-run-bearer", port: 41_987 });
  assert.match(yaml, /smoke-kilo:/);
  assert.match(yaml, /smoke-openrouter:/);
  assert.match(yaml, /apiKey: smoke-per-run-bearer/);
  assert.match(yaml, /- id: "z-ai\/glm-4\.5-air:free"/);
  assert.match(yaml, /- id: "meta-llama\/llama-3\.3-70b-instruct:free"/);
  assert.match(yaml, /- id: "deepseek\/deepseek-r1:free"/);
  assert.match(yaml, /contextWindow: 98304/);
  assert.match(yaml, /contextWindow: 163840/);
  assert.equal((yaml.match(/baseUrl: http:\/\/127\.0\.0\.1:41987/g) ?? []).length, 2);
  // The public catalog selectors appear only as comments; OMP must not be able
  // to resolve them inside the sandbox.
  assert.match(yaml, /# public selector: kilo\/z-ai\/glm-4\.5-air:free/);
  assert.doesNotMatch(yaml, /^ {0,2}[a-z-]*:\s*kilo\//m);
  assert.doesNotMatch(yaml, /reasoning: true/);
  // Exactly two provider blocks (one per provider present in the supplied routes).
  assert.equal((yaml.match(/^  smoke-[a-z]+:$/gm) ?? []).length, 2);
});

// Provider-count sanity for whatever `node --test` glob pulls this file in.
assert.deepEqual(PROVIDER_NAMES, ["kilo", "openrouter"]);
