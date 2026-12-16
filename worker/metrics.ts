import { isSiteOrigin, siteEvents } from "../src/site-events.ts";

export interface CounterBindings {
  COUNTERS?: { record(event: string): Promise<boolean> };
  EVENT_LIMIT?: {
    limit(options: { key: string }): Promise<{ success: boolean }>;
  };
}

// The only data crossing the service binding is one approved action name.
export async function recordEvent(
  req: Request,
  env: CounterBindings,
): Promise<Response> {
  const url = new URL(req.url);
  const event = url.pathname.slice("/_events/".length);
  if (!siteEvents.some((name) => name === event) || url.search)
    return new Response(null, { status: 404 });
  if (req.method !== "POST")
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const headers = req.headers;
  if (
    !isSiteOrigin(url.origin) ||
    headers.get("Origin") !== url.origin ||
    headers.get("Sec-Fetch-Site") !== "same-origin" ||
    headers.get("X-Site-Event") !== "1" ||
    headers.get("DNT") === "1" ||
    headers.get("Sec-GPC") === "1" ||
    /bot|crawler|spider|headless/i.test(headers.get("User-Agent") ?? "") ||
    (req.body !== null && headers.get("Content-Length") !== "0")
  )
    return new Response(null, { status: 204 });
  try {
    if (req.body && (await req.arrayBuffer()).byteLength)
      return new Response(null, { status: 204 });
    if (!env.COUNTERS || !env.EVENT_LIMIT)
      return new Response(null, { status: 503 });
    const { success } = await env.EVENT_LIMIT.limit({ key: event });
    if (!success) return new Response(null, { status: 429 });
    if (await env.COUNTERS.record(event))
      return new Response(null, { status: 204 });
  } catch {
    // No retry. The write may have succeeded before the connection failed.
  }
  return new Response(null, { status: 503 });
}
