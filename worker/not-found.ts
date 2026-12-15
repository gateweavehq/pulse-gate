export function notFound(request: Request) {
  const path = new URL(request.url).pathname;
  const headers = { Vary: "Accept" };
  if (!/^\/(?:api|agents|mcp|\.well-known)(?:\/|$)/.test(path) &&
      request.headers.get("Accept")?.includes("text/html")) {
    return new Response(`<!doctype html><html lang="en"><meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Page not found · PulseGate</title><link rel="stylesheet" href="/styles.css">
      <main><h1>404 · Page not found</h1><a href="/">Back to PulseGate</a></main></html>`,
      { status: 404, headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
  }
  return Response.json({ error: "not_found" }, { status: 404, headers });
}
