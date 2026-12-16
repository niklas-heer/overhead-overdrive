import { expect, test } from "vitest";
import { count, countVisiblePage } from "./metrics.ts";
import { siteOrigin, siteOrigins } from "./site-events.ts";

test("only visible pages count, once per action and without credentials or a payload", async () => {
  const page = Object.assign(new EventTarget(), { visibilityState: "hidden" });
  const browser = {
    webdriver: false,
    doNotTrack: "0",
    globalPrivacyControl: false,
  };
  const calls: { path: string; options: RequestInit }[] = [];
  const mocks = {
    document: page,
    location: { origin: siteOrigin },
    navigator: browser,
    fetch: async (path: string, options: RequestInit) => {
      calls.push({ path, options });
      throw new Error("offline");
    },
  };
  const original = Object.getOwnPropertyDescriptors(globalThis);
  try {
    for (const [key, value] of Object.entries(mocks))
      Object.defineProperty(globalThis, key, { configurable: true, value });
    countVisiblePage();
    expect(calls).toHaveLength(0);
    page.visibilityState = "visible";
    page.dispatchEvent(new Event("visibilitychange"));
    page.dispatchEvent(new Event("visibilitychange"));
    count("view");
    browser.webdriver = true;
    count("race");
    browser.webdriver = false;
    browser.doNotTrack = "1";
    count("race");
    browser.doNotTrack = "0";
    browser.globalPrivacyControl = true;
    count("race");
    browser.globalPrivacyControl = false;
    mocks.location.origin = "https://elsewhere.example";
    count("race");
    mocks.location.origin = siteOrigin;
    expect(calls).toHaveLength(1);
    count("race");
    count("race");
    mocks.location.origin = siteOrigins[1];
    count("finish");
    count("finish");
    await Promise.resolve();
    expect(calls.map((c) => c.path)).toEqual([
      "/_events/view",
      "/_events/race",
      "/_events/finish",
    ]);
    for (const { options } of calls) {
      expect(options).toMatchObject({
        method: "POST",
        credentials: "omit",
        referrerPolicy: "origin",
        redirect: "error",
        headers: { "X-Site-Event": "1" },
      });
      expect(options.body).toBeUndefined();
    }
  } finally {
    for (const key of Object.keys(mocks)) {
      const descriptor = Reflect.get(original, key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
