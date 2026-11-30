import { NextRequest, NextResponse } from "next/server";
import { clientAccessGuard, getSessionUser } from "@/lib/auth";
import { getClientForSession } from "@/lib/clients";
import { loadThumb, parseThumbRef } from "@/lib/meta/thumbs";
import { loadTiktokPicture, parseTiktokPictureRef } from "@/lib/tiktok/thumbs";

export const runtime = "nodejs";

/**
 * An ad creative's preview image, fetched by us and served from our own origin.
 *
 * 🔴 **Why this exists rather than pointing `<img>` straight at Meta.** The grid
 * rendered the stored `thumbnail_url` directly, and a large share of cards read
 * "Preview expired" while that exact URL returned `200 image/jpeg` to the
 * server. Three separate causes, none of them visible from the server side:
 *
 *   1. **A quarter of our creatives carry a `www.facebook.com/ads/image/?d=…`
 *      URL** rather than an `fbcdn.net` one — Meta returns whichever it likes,
 *      per creative. A `facebook.com` host with `/ads/` in the path is blocked
 *      outright by uBlock Origin, Brave, Safari's content blockers and plenty
 *      of corporate DNS. The image was never broken; the browser refused to ask
 *      for it, and `onError` reported that as an expiry.
 *   2. Browsers attach the viewer's own Facebook cookies to a `facebook.com`
 *      request, so the response depends on who is looking and whether they hold
 *      a role on someone else's ad account. A client viewing their own
 *      dashboard is precisely the person who does not.
 *   3. The signed URLs do genuinely expire (~2 weeks), so between syncs they
 *      die, and a dead preview reads as a broken dashboard.
 *
 * Proxying fixes all three at once, and as a side effect stops every card view
 * announcing to Meta which dashboard is being read — something the inline
 * `<img referrerPolicy="no-referrer">` could mitigate but never prevent.
 *
 * Slug-scoped for the same reason as the branding logo route: `src/proxy.ts`
 * 403s the whole `/api/` tree for client-role users, so an id-only path would
 * work for the agency and break for the client — the person the dashboard is
 * for.
 *
 * Keyed by `creative_key` (the `image_hash` / `video_id`), not by row id,
 * because that is the identity the grid groups on: one asset commonly runs
 * under several ads, and the card represents the asset. An ad with no single
 * asset (Dynamic Creative, carousels) is asked for as `ad.<ad id>`. The
 * fetching itself lives in `src/lib/meta/thumbs.ts`, shared with board PDFs and
 * share links.
 */
export async function GET(
  _req: NextRequest,
  ctx: { params: Promise<{ slug: string; key: string }> },
) {
  const { slug, key } = await ctx.params;

  // Checked here, not merely in the proxy. The proxy carve-out makes the route
  // reachable; this is what makes it authorized.
  const denied = await clientAccessGuard(slug);
  if (denied) return denied;

  /*
   * 🔴 Loaded through the session's scope, not by bare slug. The guard above
   * only proves the caller may reach SOME client by that slug's tier — every
   * agency operator passes it for every slug — so a bare lookup served another
   * agency's (or, for a support agent, an unassigned agency's) creatives to
   * anyone holding a slug and a creative key. Not found and not yours read
   * the same: 404.
   */
  const client = await getClientForSession(await getSessionUser(), slug);
  if (!client) return new NextResponse(null, { status: 404 });

  const segment = decodeURIComponent(key);

  /*
   * A TikTok picture (`tt.` ref): the stored bytes, scoped to this client. Never
   * re-resolved here — TikTok's URLs live hours, so the sync keeps the picture
   * itself, and one with none stored shows the typed placeholder.
   */
  const tiktokKey = parseTiktokPictureRef(segment);
  const ref = tiktokKey ? null : parseThumbRef(segment);
  if (!tiktokKey && !ref) return new NextResponse(null, { status: 404 });

  /*
   * Refreshes from Meta only once the stored URL has actually stopped working —
   * never speculatively, or one page load would be thirty Graph calls.
   */
  const image = tiktokKey
    ? await loadTiktokPicture(client.id, tiktokKey)
    : await loadThumb(client, ref!, { refresh: true });

  // No placeholder bytes: the grid already renders a typed fallback card, which
  // says more than a grey square would.
  if (!image) return new NextResponse(null, { status: 404 });

  return new NextResponse(new Uint8Array(image.bytes), {
    headers: {
      "Content-Type": image.contentType,
      "Content-Length": String(image.bytes.length),
      /*
       * Cached hard: a creative's image is immutable, because Meta mints a new
       * ad rather than repainting an existing one. `private` because the URL is
       * tenant-scoped and a shared cache must never hand one client's creative
       * to another.
       */
      "Cache-Control": "private, max-age=86400, stale-while-revalidate=604800",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": "inline",
    },
  });
}
