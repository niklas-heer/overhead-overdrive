import { expect, test, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
}));

const { default: worker } = await import("./index.ts");

const primary = "https://overhead-overdrive.nheer.io";
const compat = "https://overhead-overdrive.niklas-heer.workers.dev";

test("worker serves /api/online on primary and compatibility origins without cross-origin mixing", async () => {
  const forwarded: string[] = [];
  const env = {
    ONLINE_ORIGIN: primary,
    ONLINE_EXTRA_ORIGINS: compat,
    CLUB: {
      getByName(name: string) {
        expect(name).toBe("club");
        return {
          async fetch(request: Request) {
            forwarded.push(request.url);
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          },
        };
      },
    },
  };
  const call = (request: Request, customEnv = env) =>
    worker.fetch(
      request as unknown as Parameters<typeof worker.fetch>[0],
      customEnv as unknown as Parameters<typeof worker.fetch>[1],
    );

  expect((await call(new Request(`${primary}/other`))).status).toBe(404);
  expect(
    (
      await call(
        new Request(`${primary}/api/online`, {
          method: "POST",
          headers: { Origin: primary },
        }),
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await call(
        new Request(`${compat}/api/online`, {
          method: "POST",
          headers: { Origin: compat },
        }),
      )
    ).status,
  ).toBe(200);
  expect(
    (await call(new Request(`${compat}/api/online?action=status`))).status,
  ).toBe(200);

  // Reject cross-origin requests between allowed hosts and unknown HTTPS origins.
  expect(
    (
      await call(
        new Request(`${primary}/api/online`, {
          method: "POST",
          headers: { Origin: compat },
        }),
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await call(
        new Request(`${compat}/api/online`, {
          method: "POST",
          headers: { Origin: primary },
        }),
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await call(
        new Request("https://evil.example/api/online", {
          method: "POST",
          headers: { Origin: "https://evil.example" },
        }),
      )
    ).status,
  ).toBe(403);

  // Upgrade plain HTTP to HTTPS on the matching allowed host or the canonical host.
  const upgradedPrimary = await call(
    new Request("http://overhead-overdrive.nheer.io/api/online?action=status"),
  );
  expect(upgradedPrimary.status).toBe(308);
  expect(upgradedPrimary.headers.get("location")).toBe(
    `${primary}/api/online?action=status`,
  );
  const upgradedCompat = await call(
    new Request(
      "http://overhead-overdrive.niklas-heer.workers.dev/api/online?action=status",
    ),
  );
  expect(upgradedCompat.status).toBe(308);
  expect(upgradedCompat.headers.get("location")).toBe(
    `${compat}/api/online?action=status`,
  );
  const upgradedUnknown = await call(
    new Request("http://unknown.example/api/online?action=status"),
  );
  expect(upgradedUnknown.status).toBe(308);
  expect(upgradedUnknown.headers.get("location")).toBe(
    `${primary}/api/online?action=status`,
  );

  // Fail closed when origin configuration is malformed.
  expect(
    (
      await call(new Request(`${primary}/api/online`), {
        ...env,
        ONLINE_EXTRA_ORIGINS: "https://invalid.example/path",
      })
    ).status,
  ).toBe(503);

  expect(forwarded).toEqual([
    `${primary}/api/online`,
    `${compat}/api/online`,
    `${compat}/api/online?action=status`,
  ]);
});
