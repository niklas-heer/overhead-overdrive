export const siteOrigin = "https://overhead-overdrive.nheer.io";
export const siteOrigins = [
  siteOrigin,
  "https://overhead-overdrive.niklas-heer.workers.dev",
] as const;
export function isSiteOrigin(origin: string | null): boolean {
  return origin !== null && (siteOrigins as readonly string[]).includes(origin);
}
export const siteEvents = [
  "view",
  "race",
  "free-drive",
  "time-trial",
  "club-race",
  "finish",
] as const;
export type SiteEvent = (typeof siteEvents)[number];
