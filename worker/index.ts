import { DurableObject } from "cloudflare:workers";
import { createOnlineHandler } from "../server/online.ts";
import { LocalStore, type Entries, type Entry } from "../server/store.ts";

import { type CounterBindings, recordEvent } from "./metrics.ts";

interface Env extends CounterBindings {
  CLUB: DurableObjectNamespace<Club>;
  ONLINE_ORIGIN: string;
}

class SqlEntries implements Entries {
  constructor(private sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS entries (
      key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER NOT NULL
    )`);
    sql.exec("CREATE INDEX IF NOT EXISTS expiry ON entries(expires)");
  }

  get(key: string) {
    const row = this.sql
      .exec<{ value: string; expires: number }>(
        "SELECT value, expires FROM entries WHERE key = ?",
        key,
      )
      .toArray()[0];
    return row && { value: JSON.parse(row.value), until: row.expires };
  }

  set(key: string, entry: Entry) {
    this.sql.exec(
      "INSERT OR REPLACE INTO entries VALUES (?, ?, ?)",
      key,
      JSON.stringify(entry.value),
      entry.until,
    );
  }

  delete(key: string) {
    this.sql.exec("DELETE FROM entries WHERE key = ?", key);
  }
}

// Stream into the shared bounded JSON reader, including requests without Content-Length.
async function* chunks(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return;
      yield chunk.value;
    }
  } finally {
    await reader.cancel();
  }
}

export class Club extends DurableObject<Env> {
  private handler = createOnlineHandler(
    new LocalStore(new SqlEntries(this.ctx.storage.sql)),
  );

  async fetch(request: Request) {
    const headers = new Headers();
    let body = "";
    const response = {
      statusCode: 200,
      setHeader(key: string, value: string) {
        headers.set(key, value);
      },
      end(value: string) {
        body = value;
      },
    };
    await this.handler(
      {
        url: request.url,
        method: request.method,
        headers: Object.fromEntries(request.headers),
        rawHeaders: Array.from(request.headers).flat(),
        socket: {
          remoteAddress: request.headers.get("cf-connecting-ip") ?? "unknown",
        },
        [Symbol.asyncIterator]: () => chunks(request),
      },
      response,
    );
    // Expiration is enforced at read time. Periodically reclaim abandoned entries.
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > Date.now() + 3600000)
      await this.scheduleCleanup();
    return new Response(body, { status: response.statusCode, headers });
  }

  private async scheduleCleanup() {
    const { expiry } = this.ctx.storage.sql
      .exec<{ expiry: number | null }>(
        "SELECT MIN(expires) AS expiry FROM entries",
      )
      .one();
    if (expiry !== null)
      await this.ctx.storage.setAlarm(Math.max(Date.now() + 3600000, expiry));
  }

  async alarm() {
    this.ctx.storage.sql.exec(
      "DELETE FROM entries WHERE expires <= ?",
      Date.now(),
    );
    await this.scheduleCleanup();
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/_events/")) return recordEvent(request, env);
    if (url.pathname !== "/api/online")
      return new Response(null, { status: 404 });
    if (
      url.protocol === "http:" &&
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    )
      return Response.redirect(
        env.ONLINE_ORIGIN + url.pathname + url.search,
        308,
      );
    if (url.protocol === "https:" && url.origin !== env.ONLINE_ORIGIN)
      return new Response(null, { status: 403 });
    return env.CLUB.getByName("club").fetch(request);
  },
} satisfies ExportedHandler<Env>;
