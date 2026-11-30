/*
 * Cloudflare Pages entry point.
 *
 * Pages runs this for every request (static files included), so the whole
 * app, page and API alike, is served by the same code as the standalone
 * Worker in worker/index.js. Settings and secrets go in the Pages project:
 * Settings, Variables and Secrets (Production).
 *
 * Pages provides env.ASSETS for the static files in the build output
 * directory (`public`), exactly as the Worker's [assets] binding does.
 */
import app from "../worker/index.js";

export async function onRequest(context) {
  return app.fetch(context.request, context.env, context);
}
