/**
 * Headers the proxy stamps on every request it passes through, so server code
 * that only has `headers()` (not the Request) knows the method and path.
 *
 * 🔴 The proxy OVERWRITES these — a browser sending its own copy has it
 * replaced — and `getSessionUser` treats a missing stamp as a write, so the
 * read-only gate fails closed. Edge-safe: no imports.
 */
export const REQUEST_METHOD_HEADER = "x-dash-method";
export const REQUEST_PATH_HEADER = "x-dash-path";

export function stampRequest(req: { method: string; headers: Headers; nextUrl: { pathname: string } }): Headers {
  const h = new Headers(req.headers);
  h.set(REQUEST_METHOD_HEADER, req.method.toUpperCase());
  h.set(REQUEST_PATH_HEADER, req.nextUrl.pathname);
  return h;
}
