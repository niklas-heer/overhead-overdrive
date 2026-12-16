+++
schema_version = 1
id = "01M9Y2KS8YAKZ7BDVWQERF6F9D"
title = "Host racing and online competition on Cloudflare"
date = "2026-12-16"
status = "accepted"
tags = []
supersedes = []
superseded_by = []
depends_on = []
related_to = []
+++
Serve the Vite build as Cloudflare static assets. Send only `/api/online` to a Worker. One SQLite-backed Durable Object owns the four rooms, race passes, quotas, records and ghosts. The migration request covers both hosting and storage.

The previous Vercel function depended on an Upstash database that Vercel reported as uninstalled on 2026-12-16. Its hostname no longer resolved. We could not recover the old boards or ghosts at cutover. A separate database service would add a network round trip to every room update. Keeping the competition together lets the existing limits and single-use passes work across requests without a second provider.

All players share one object. Replay verification can delay other rooms, so keep the room and replay limits. Revisit this choice if traffic grows. Browser preferences and offline times stay on the origin where the player saved them. New sessions use a fresh signing key. Keep the legacy site available for offline records.
