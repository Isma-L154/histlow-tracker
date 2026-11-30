/**
 * That a game page is stored where the next request finds it.
 *
 * Cloudflare's cache refuses a `private` response without saying so, so a page
 * stored that way is rebuilt on every request and nothing reports it.
 */
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serve } from "./serve.ts";
import { APP_ID, stubSteam } from "./steam-stub.ts";

const PAGE = `https://howtoachieve.cloudils.com/game/${APP_ID}`;

/** The edge cache, replaced by a map that refuses what Cloudflare refuses, as silently. */
function stubCache() {
  const entries = new Map<string, Response>();
  const keyOf = (key: RequestInfo | URL) => (key instanceof Request ? key.url : String(key));
  vi.spyOn(caches.default, "match").mockImplementation(async (key) => entries.get(keyOf(key))?.clone());
  vi.spyOn(caches.default, "put").mockImplementation(async (key, response) => {
    if (/private|no-store/.test(response.headers.get("Cache-Control") ?? "")) return;
    entries.set(keyOf(key), response.clone());
  });
  return entries;
}

function only(entries: Map<string, Response>): [string, Response] {
  expect(entries.size).toBe(1);
  return [...entries.entries()][0]!;
}

describe("the cached game page", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("stores a copy a shared cache accepts, and sends the browser a private one", async () => {
    stubSteam();
    const entries = stubCache();

    const response = await serve(new Request(PAGE));

    const [, stored] = only(entries);
    expect(stored.headers.get("Cache-Control")).toBe(`public, s-maxage=${env.CACHE_SECONDS}`);
    expect(response.headers.get("Cache-Control")).toBe(`private, max-age=${env.CACHE_SECONDS}`);
  });

  it("answers a repeated request without Steam, exactly as the first", async () => {
    const steam = stubSteam();
    stubCache();
    const first = await serve(new Request(PAGE));
    steam.mockClear();

    const second = await serve(new Request(PAGE));

    expect(steam).not.toHaveBeenCalled();
    expect(await second.text()).toBe(await first.text());
    expect([...second.headers]).toEqual([...first.headers]);
  });

  it("does not keep a page built while Steam was failing", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("down", { status: 503 }));
    const entries = stubCache();

    const response = await serve(new Request(PAGE));

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(entries.size).toBe(0);
  });

  it("keeps the page of an unknown game, so walking ids costs once each", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      String(input instanceof Request ? input.url : input).includes("appdetails")
        ? Response.json({ [APP_ID]: { success: false } })
        : Response.json({ game: {}, achievementpercentages: { achievements: [] } }),
    );
    const entries = stubCache();

    const response = await serve(new Request(PAGE));

    expect(response.status).toBe(200);
    expect(entries.size).toBe(1);
  });

  it("starts empty after a publish", async () => {
    stubSteam();
    const entries = stubCache();
    for (const id of ["first", "second"]) {
      await serve(new Request(PAGE), { ...env, CF_VERSION: { id, tag: "", timestamp: "" } });
    }
    expect(entries.size).toBe(2);
  });

  it("keeps the two languages apart", async () => {
    stubSteam();
    const entries = stubCache();
    for (const language of ["es-ES", "en-US"]) {
      await serve(new Request(PAGE, { headers: { "Accept-Language": language } }));
    }
    expect(entries.size).toBe(2);
  });
});
