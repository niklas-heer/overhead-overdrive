import type { Room, SchoolRecord } from "./online-client";
import { raceTime } from "./race-progress";
export { raceTime };
export class OnlineUI {
  private busy = false;
  private hasRoom = false;
  readonly element: HTMLElement;
  constructor() {
    const app = document.querySelector("#app")!;
    const existing = app.querySelector<HTMLElement>("#online");
    this.element = existing ?? document.createElement("section");
    this.element.id = "online";
    const keepVisible =
      existing !== null && !existing.classList.contains("hidden");
    this.element.className = keepVisible
      ? "panel online-panel"
      : "panel online-panel hidden";
    this.element.innerHTML = `
      <div class="club-heading">
        <div><span class="eyebrow">AFTER-SCHOOL CLUB / NOTICEBOARD</span><h2>School <em>records.</em></h2></div>
        <div class="online-identity">
          <label for="online-name">YOUR CLUB NAME</label>
          <input id="online-name" maxlength="20" autocomplete="nickname" placeholder="The Doodler">
          <span>Public on school records · no signup</span>
        </div>
      </div>
      <div id="online-status" class="online-status" role="status" aria-live="polite"></div>
      <div class="online-grid">
        <section class="online-card">
          <span class="tiny">01 / SCHOOL RECORDS</span><h3>Beat the bell.</h3>
          <p>Race three laps against the clock or challenge a ghost. The server checks every time.</p>
          <div class="online-filters">
            <label>PLAYGROUND<select id="online-track"></select></label>
            <label>TROLLEY<select id="online-setup"></select></label>
            <label>RECORDS<select id="online-period"><option value="week">This week</option><option value="all">All time</option></select></label>
          </div>
          <p id="online-ghost-note" class="online-ghost-note"></p>
          <button id="online-trial" class="primary">SET A SCHOOL RECORD ↗</button>
          <button id="online-refresh" class="text-button">REFRESH RECORDS ↻</button>
          <ol id="online-records" class="online-records" aria-label="School records"></ol>
        </section>
        <section class="online-card">
          <span class="tiny">02 / PRIVATE FRIEND ROOMS</span><h3>Borrow together.</h3>
          <p>Invite up to three friends. School bots take the spare projectors when you start.</p>
          <button id="online-create" class="primary">OPEN THE CLUB ↗</button>
          <label class="join-label" for="online-code">GOT AN INVITE?</label>
          <div class="online-join"><input id="online-code" maxlength="128" placeholder="Paste room code or invite link" autocomplete="off"><button id="online-join" class="secondary">JOIN</button></div>
          <div id="online-room" class="hidden">
            <div class="room-title"><strong>THE CLUB IS OPEN</strong><button id="online-copy" class="text-button">COPY INVITE ↗</button></div>
            <ol id="online-players" class="online-players" aria-label="Room roster"></ol>
            <p id="online-room-note"></p>
            <button id="online-room-start" class="primary">RING THE START BELL ↗</button>
            <button id="online-leave" class="text-button">LEAVE CLUB</button>
          </div>
        </section>
      </div>
      <button id="online-back" class="secondary">BACK TO THE PLAYGROUND</button>`;
    if (!this.element.parentElement) app.append(this.element);
    try {
      this.input("online-name").value =
        localStorage.getItem("overdrive-club-name") || "The Doodler";
    } catch {}
  }
  el<T extends HTMLElement = HTMLElement>(id: string) {
    return this.element.querySelector<T>("#" + id)!;
  }
  input(id: string) {
    return this.el<HTMLInputElement>(id);
  }
  status(message: string, error = false) {
    const el = this.el("online-status");
    el.textContent = message;
    el.classList.toggle("is-error", error);
  }
  setBusy(busy: boolean) {
    this.busy = busy;
    this.element
      .querySelectorAll<HTMLButtonElement>("button")
      .forEach((b) => (b.disabled = busy));
    for (const id of ["online-create", "online-join"])
      this.el<HTMLButtonElement>(id).disabled = busy || this.hasRoom;
  }
  records(records: SchoolRecord[], onGhost: (id: string) => void) {
    const list = this.el("online-records");
    list.replaceChildren();
    if (!records.length) {
      const li = document.createElement("li");
      li.textContent = "An empty noticeboard. Make the first mark.";
      list.append(li);
    }
    records.forEach((r, i) => {
      const row = document.createElement("li");
      const position = document.createElement("b");
      position.textContent = String(i + 1).padStart(2, "0");
      const name = document.createElement("span");
      name.textContent = r.name;
      const time = document.createElement("strong");
      time.textContent = raceTime(r.time);
      const race = document.createElement("button");
      race.className = "text-button";
      race.textContent = "RACE GHOST ↗";
      race.onclick = () => onGhost(r.ghostId);
      row.append(position, name, time, race);
      list.append(row);
    });
  }
  room(room: Room | null, ownId?: string) {
    this.hasRoom = !!room;
    this.setBusy(this.busy);
    this.el("online-room").classList.toggle("hidden", !room);
    if (!room) return;
    const list = this.el("online-players");
    list.replaceChildren();
    for (let i = 0; i < 4; i++) {
      const p = room.players[i];
      const row = document.createElement("li");
      const dot = document.createElement("i");
      dot.style.background =
        p && /^#[0-9a-f]{6}$/i.test(p.color) ? p.color : "#a9bdb6";
      const name = document.createElement("span");
      name.textContent = p?.name ?? "Open slot";
      row.append(dot, name);
      const badges =
        !p || p.bot
          ? ["SCHOOL BOT"]
          : [
              p.id === room.hostId ? "HOST" : "READY",
              ...(p.id === ownId ? ["YOU"] : []),
            ];
      if (!p) row.className = "vacant";
      for (const badge of badges) {
        const tag = document.createElement("small");
        tag.textContent = badge;
        row.append(tag);
      }
      list.append(row);
    }
    this.el("online-room-note").textContent =
      room.hostId === ownId
        ? "Everyone in? Ring the bell when you’re ready."
        : "Waiting for your host to ring the bell…";
    this.el("online-room-start").classList.toggle(
      "hidden",
      room.hostId !== ownId || room.status !== "lobby",
    );
  }
}
