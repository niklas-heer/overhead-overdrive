export const siteOrigin = "https://overhead-overdrive.niklas-heer.workers.dev";
export const siteEvents = [
  "view",
  "race",
  "free-drive",
  "time-trial",
  "club-race",
  "finish",
] as const;
export type SiteEvent = (typeof siteEvents)[number];
