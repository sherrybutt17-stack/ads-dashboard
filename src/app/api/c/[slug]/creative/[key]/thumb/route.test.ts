import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * The creative preview route loads its client through the session's scope.
 *
 * 🔴 The guard in front of it (`clientAccessGuard`) passes every agency
 * operator for every slug, so the client lookup is the tenant check. A slug
 * outside the caller's scope — another agency's, or an agency a support agent
 * isn't assigned to — must answer 404 without fetching anything.
 */

vi.mock("@/db", () => ({
  get db() {
    throw new Error("route tests do not reach the database");
  },
  schema: {},
}));

const session = { userId: "u-1", agencyId: "agency-1", role: "agency", slugs: [] };
vi.mock("@/lib/auth", () => ({
  clientAccessGuard: async () => null,
  getSessionUser: async () => session,
}));

const getClientForSession = vi.fn();
vi.mock("@/lib/clients", () => ({
  getClientForSession: (s: unknown, slug: string) => getClientForSession(s, slug),
}));

const loadThumb = vi.fn();
vi.mock("@/lib/meta/thumbs", () => ({
  loadThumb: (...args: unknown[]) => loadThumb(...args),
  parseThumbRef: (key: string) => (key.startsWith("img.") ? { kind: "image", hash: key.slice(4) } : null),
}));
vi.mock("@/lib/tiktok/thumbs", () => ({
  loadTiktokPicture: vi.fn(),
  parseTiktokPictureRef: () => null,
}));

const { GET } = await import("./route");

const call = (slug: string, key: string) =>
  GET(new NextRequest(`http://localhost/api/c/${slug}/creative/${key}/thumb`), {
    params: Promise.resolve({ slug, key }),
  });

beforeEach(() => {
  getClientForSession.mockReset();
  loadThumb.mockReset();
});

describe("creative preview", () => {
  it("🔴 a client outside the caller's scope is not found, and nothing is fetched", async () => {
    getClientForSession.mockResolvedValue(null);
    const res = await call("someone-elses-client", "img.abc123");
    expect(res.status).toBe(404);
    expect(getClientForSession).toHaveBeenCalledWith(session, "someone-elses-client");
    expect(loadThumb).not.toHaveBeenCalled();
  });

  it("serves the caller's own client's creative", async () => {
    getClientForSession.mockResolvedValue({ id: "c-1", agencyId: "agency-1", slug: "acme" });
    loadThumb.mockResolvedValue({ bytes: Buffer.from([1, 2, 3]), contentType: "image/jpeg" });
    const res = await call("acme", "img.abc123");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/jpeg");
    expect(loadThumb).toHaveBeenCalledWith(expect.objectContaining({ id: "c-1" }), expect.anything(), { refresh: true });
  });
});
