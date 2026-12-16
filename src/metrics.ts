import { isSiteOrigin, type SiteEvent } from "./site-events.ts";

const sent = new Set<SiteEvent>();

export function count(event: SiteEvent) {
  if (
    !isSiteOrigin(location.origin) ||
    sent.has(event) ||
    navigator.webdriver ||
    navigator.doNotTrack === "1" ||
    (navigator as Navigator & { globalPrivacyControl?: boolean })
      .globalPrivacyControl
  )
    return;
  sent.add(event);
  void fetch("/_events/" + event, {
    method: "POST",
    credentials: "omit",
    referrerPolicy: "origin",
    headers: { "X-Site-Event": "1" },
    redirect: "error",
    keepalive: true,
  }).catch(() => {});
}

export function countVisiblePage() {
  function visible() {
    if (document.visibilityState !== "visible") return;
    document.removeEventListener("visibilitychange", visible);
    count("view");
  }
  document.addEventListener("visibilitychange", visible);
  visible();
}
