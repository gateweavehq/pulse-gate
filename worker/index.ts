import { notFound } from "./not-found.js";
const draftRoutes = new Set([
  "/challenge",
  "/verify",
  "/redeem",
  "/.well-known/jwks.json",
]);

export default {
  fetch(request: Request): Response {
    const { pathname } = new URL(request.url);
    if (draftRoutes.has(pathname)) {
      return Response.json({ error: "approval_unavailable" }, { status: 503 });
    }
    return notFound(request);
  },
};
