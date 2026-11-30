/**
 * The documents the Worker writes itself: a shell translated before its first
 * paint, and a game page described so a shared link previews as the game.
 */

import { known, logFailure } from "./http.ts";
import { steamClient, unknownGame, type GameAchievements } from "./steam.ts";
import { describeGame } from "./preview.ts";
import { prerenderGame } from "./game-body.ts";
import { cardArt } from "./art.ts";
import { localise, pageCacheKey } from "./language.ts";
import { key } from "./edge-cache.ts";

/** Translates an asset response if it is HTML, and passes anything else through. */
export async function translated(response: Response, language: string): Promise<Response> {
  if (!(response.headers.get("Content-Type") ?? "").includes("text/html")) return response;

  const out = new Response(localise(await response.text(), language), response);

  // Cloudflare's cache honours only `Vary: Accept-Encoding`, so `private` is
  // what keeps one reader's language from the next. `Vary` is still sent for
  // caches that do honour it.
  out.headers.set("Cache-Control", "private, max-age=0, must-revalidate");
  out.headers.append("Vary", "Accept-Language");

  // The body changed but the validator was inherited. Left alone, a browser
  // holding the English copy would revalidate, get a 304, and keep English.
  const etag = out.headers.get("ETag");
  if (etag) out.headers.set("ETag", etag.replace(/"$/, `-${language}"`));

  return out;
}

/**
 * One game's page, with the title, art and achievements in the HTML for
 * preview bots, which do not run JavaScript, and search engines, which may not
 * fetch the API. An unknown game still gets the shell; the client
 * reports the problem in the reader's own language.
 *
 * Cached under a key this Worker owns, because the language is part of the
 * answer and `Vary` cannot carry it. Not rate limited: every answer here is
 * cacheable, an unknown id included, so walking ids costs once per colo per day.
 */
export async function gamePage(
  appId: number,
  url: URL,
  env: Env,
  language: string,
  ctx: ExecutionContext,
): Promise<Response> {
  const page = `${url.origin}/game/${appId}`;

  const cache = caches.default;
  const canonical = pageCacheKey(appId, language);
  const cacheKey = key(url, canonical, env);
  const hit = await cache.match(cacheKey);
  if (hit) return forBrowser(hit, env);

  let game: GameAchievements | null = null;
  let complete = true;
  try {
    game = await steamClient(env).gameAchievements(appId, null);
  } catch (error) {
    // An unknown id is a normal answer. Anything else is the operator's to know,
    // and nobody else would ever report it.
    if (!unknownGame(error)) {
      complete = false;
      logFailure("game page lookup failed", error);
    }
  }

  let described: string;
  try {
    // Independent, so probing for the larger art costs no extra wall time.
    const [shell, art] = await Promise.all([
      env.ASSETS.fetch(new URL("/index.html", url.origin)),
      cardArt(game?.headerImage),
    ]);
    const body = game ? prerenderGame(await shell.text(), game) : { html: await shell.text(), missed: [] };
    const rewrite = describeGame(localise(body.html, language), game, page, art);

    // A pattern that matches nothing changes nothing and says nothing.
    const missed = [...body.missed, ...rewrite.missed];
    if (missed.length > 0) {
      logFailure("game page rewrite found no match", `tags: ${missed.join(", ")}`);
    }
    described = rewrite.html;
  } catch (error) {
    logFailure("game page shell unavailable", error);
    return known(500, "error.500");
  }

  const response = new Response(described, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      // Kept nowhere when Steam failed: the next reader may find it working.
      "Cache-Control": complete ? `public, s-maxage=${env.CACHE_SECONDS}` : "private, no-store",
      Vary: "Accept-Language",
    },
  });
  if (!complete) return response;

  ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return forBrowser(response, env);
}

/**
 * The stored page as a reader receives it. The edge cache silently refuses a
 * `private` response, so the copy it holds cannot carry the header the browser
 * needs: anybody else's shared cache would be right for one language only.
 */
function forBrowser(stored: Response, env: Env): Response {
  const response = new Response(stored.body, stored);
  response.headers.set("Cache-Control", `private, max-age=${env.CACHE_SECONDS}`);
  return response;
}
