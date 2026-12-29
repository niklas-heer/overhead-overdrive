import { ITEM_INFO, type Equipment } from "../items";
import { DRIFT_READY_CHARGE, type VehicleState } from "../physics";
import { lapStatus, raceTime, type Point } from "../race-progress";

interface MapRacer {
  state: Point;
  color: string;
  finished: boolean;
}
interface HudRacer extends MapRacer {
  state: VehicleState;
  name: string;
  laps: number;
  lapTimes: readonly number[];
  finishTime: number;
  recoveryGrace: number;
}
export interface HudFrame<T extends HudRacer = HudRacer> {
  racers: readonly T[];
  equipment: readonly Equipment[];
  progress: (r: T) => number;
  position: number;
  raceTime: number;
  tour: boolean;
  trial: boolean;
  ghost?: { name: string; time: number } | null;
  touch: boolean;
  boosting: boolean;
  overheated: boolean;
  hitFlash: number;
  nextCheckpoint: Point | null;
  cameraYaw: number;
}

function standingRow(index: number) {
  const root = document.createElement("div");
  root.className = "standing hidden";
  const rank = document.createElement("b");
  rank.textContent = String(index + 1);
  const dot = document.createElement("i");
  const label = document.createElement("span");
  const name = document.createTextNode("");
  const detail = document.createElement("small");
  const badge = document.createElement("span");
  label.append(name, detail);
  root.append(rank, dot, label, badge);
  return {
    root,
    rank,
    dot,
    name,
    detail,
    badge,
    hidden: true,
    you: false,
    trialHidden: false,
    nameText: "",
    detailText: "",
    badgeText: "",
    color: "",
  };
}
const clamp = (value: number) => Math.max(0, Math.min(1, value));

export class HudController {
  private readonly nodes = new Map<string, HTMLElement>();
  private readonly textCache = new Map<string, string>();
  private readonly classCache = new Map<string, boolean>();
  private readonly styleCache = new Map<string, string>();
  private readonly attrCache = new Map<string, string>();
  private readonly rows = Array.from({ length: 4 }, (_, i) => standingRow(i));
  private readonly order = [0, 1, 2, 3];
  private readonly scores = new Float64Array(4);
  private readonly ctx: CanvasRenderingContext2D;
  private readonly staticMap = document.createElement("canvas");
  private scale = 1;
  private ox = 0;
  private oz = 0;
  private lastLap = 0;
  private splitUntil = 0;
  private priority = -Infinity;
  private messageUntil = 0;
  private lastMinimapAt = -Infinity;

  constructor(root: HTMLElement = document.getElementById("hud")!) {
    this.nodes.set(root.id, root);
    for (const node of root.querySelectorAll<HTMLElement>("[id]"))
      this.nodes.set(node.id, node);
    this.nodes.set("position-block", root.querySelector(".position")!);
    this.nodes.set("start-frame", root.querySelector(".start-frame")!);
    this.node("standings").replaceChildren(...this.rows.map((row) => row.root));
    const canvas = this.node("minimap") as HTMLCanvasElement;
    this.ctx = canvas.getContext("2d")!;
    this.staticMap.width = canvas.width;
    this.staticMap.height = canvas.height;
  }

  private node(id: string) {
    return this.nodes.get(id)!;
  }
  setText(id: string, value: string) {
    if (this.textCache.get(id) === value) return;
    this.textCache.set(id, value);
    this.node(id).textContent = value;
  }
  setClass(id: string, name: string, on: boolean) {
    const key = `${id}\0${name}`;
    if (this.classCache.get(key) === on) return;
    this.classCache.set(key, on);
    this.node(id).classList.toggle(name, on);
  }
  private setStyle(id: string, key: string, value: string) {
    const cacheKey = `${id}\0${key}`;
    if (this.styleCache.get(cacheKey) === value) return;
    this.styleCache.set(cacheKey, value);
    this.node(id).style.setProperty(key, value);
  }
  setScaleX(id: string, value: number) {
    this.setStyle(
      id,
      "transform",
      `scaleX(${Math.round(clamp(value) * 1000) / 1000})`,
    );
  }
  setAttr(id: string, name: string, value: string) {
    const key = `${id}\0${name}`;
    if (this.attrCache.get(key) === value) return;
    this.attrCache.set(key, value);
    this.node(id).setAttribute(name, value);
  }
  setCountdown(text: string) {
    this.setText("countdown", text);
    this.setAttr("start-frame", "data-count", text);
  }
  reset() {
    this.lastLap = this.splitUntil = 0;
    this.lastMinimapAt = -Infinity;
    this.setText("lap-split", "");
    this.setCountdown("");
    this.clearMessage();
  }
  announce(text: string, seconds = 2, priority = 0) {
    const now = performance.now();
    if (now < this.messageUntil && priority < this.priority) return;
    this.priority = priority;
    this.messageUntil = now + seconds * 1000;
    this.setText("race-message", text);
  }
  clearMessage(priority = Infinity) {
    if (priority < this.priority) return;
    this.messageUntil = 0;
    this.priority = -Infinity;
    this.setText("race-message", "");
  }
  private updateSplit(laps: readonly number[], now: number) {
    if (laps.length !== this.lastLap) {
      this.lastLap = laps.length;
      const lap = laps.at(-1),
        previous = laps.at(-2);
      if (lap === undefined) this.splitUntil = 0;
      else {
        const delta =
          previous === undefined
            ? ""
            : `  /  ${lap < previous ? "−" : "+"}${Math.abs(lap - previous).toFixed(2)} s`;
        this.setText(
          "lap-split",
          `LAP ${laps.length}  ·  ${raceTime(lap)}${delta}`,
        );
        this.setClass(
          "lap-split",
          "faster",
          previous !== undefined && lap < previous,
        );
        this.splitUntil = now + 2500;
      }
    }
    if (now >= this.splitUntil) this.setText("lap-split", "");
  }

  private standings<T extends HudRacer>({
    racers,
    equipment,
    progress,
    tour,
    trial,
    ghost,
  }: HudFrame<T>) {
    const count = tour ? 0 : trial ? 1 : Math.min(racers.length, 4);
    for (let i = 0; i < count; i++) {
      this.order[i] = i;
      const r = racers[i];
      this.scores[i] = r.finished ? 1e9 - r.finishTime : progress(r);
    }
    // Zero-allocation insertion sort over at most 4 racers.
    for (let i = 1; i < count; i++) {
      const idx = this.order[i];
      const score = this.scores[idx];
      let j = i - 1;
      while (j >= 0 && this.scores[this.order[j]] < score) {
        this.order[j + 1] = this.order[j];
        j--;
      }
      this.order[j + 1] = idx;
    }
    for (let i = 0; i < this.rows.length; i++) {
      const row = this.rows[i];
      const isHidden = i >= count;
      if (row.hidden !== isHidden) {
        row.hidden = isHidden;
        row.root.classList.toggle("hidden", isHidden);
      }
      if (isHidden) continue;
      const index = this.order[i],
        r = racers[index],
        e = equipment[index];
      const isYou = index === 0;
      if (row.you !== isYou) {
        row.you = isYou;
        row.root.classList.toggle("you", isYou);
      }
      if (row.trialHidden !== trial) {
        row.trialHidden = trial;
        row.rank.classList.toggle("hidden", trial);
        row.dot.classList.toggle("hidden", trial);
      }
      const name = trial ? (ghost ? `GHOST · ${ghost.name}` : "SOLO") : r.name;
      const status = trial
        ? ghost
          ? raceTime(ghost.time)
          : "SERVER-VERIFIED TIME TRIAL"
        : r.recoveryGrace > 0
          ? "RECOVERING · 2 SEC"
          : lapStatus(r.laps, r.finished);
      const badge = trial
        ? ""
        : e.shield > 0
          ? "◇"
          : e.item === "laser"
            ? "↗"
            : "";
      if (row.nameText !== name) {
        row.nameText = name;
        row.name.data = name;
      }
      if (row.detailText !== status) {
        row.detailText = status;
        row.detail.textContent = status;
      }
      if (row.badgeText !== badge) {
        row.badgeText = badge;
        row.badge.textContent = badge;
      }
      if (row.color !== r.color) {
        row.color = r.color;
        row.dot.style.setProperty("--dot", r.color);
      }
    }
  }

  update<T extends HudRacer>(frame: HudFrame<T>) {
    const {
      racers,
      equipment,
      tour,
      trial,
      boosting,
      overheated,
      touch,
      hitFlash,
    } = frame;
    const player = racers[0],
      s = player.state,
      e = equipment[0];
    const now = performance.now();
    if (this.messageUntil && now >= this.messageUntil) this.clearMessage();
    this.updateSplit(player.lapTimes, now);
    this.standings(frame);
    this.setText(
      "timer",
      raceTime(player.finished ? player.finishTime : frame.raceTime),
    );
    this.setText(
      "lap",
      tour ? "FREE DRIVE" : `LAP ${Math.min(3, player.laps + 1)} / 3`,
    );
    this.setText("position", String(frame.position));
    this.setClass("position-block", "hidden", tour || trial);

    const info = !trial && e.item ? ITEM_INFO[e.item] : null;
    this.setText(
      "item-name",
      trial
        ? "TIME TRIAL"
        : info
          ? info.name + (e.item === "laser" ? ` ×${e.charges}` : "")
          : "FIND A PICKUP",
    );
    this.setText(
      "item-hint",
      trial
        ? "Pure racing · boost and caster kicks"
        : (info?.hint ?? "Drive through a glowing supply box"),
    );
    this.setText("item-icon", info?.icon ?? "＋");
    this.setText("item-key", e.cooldown > 0 ? "…" : "E");
    this.setClass("item-slot", "loaded", !!info);
    this.setStyle("item-slot", "--item-color", info?.color ?? "#a9bdb6");
    this.setText(
      "status-badges",
      e.stun > 0
        ? "LASER HIT · RECOVERING"
        : e.shield > 0
          ? `SHIELDED · ${Math.ceil(e.shield)}s`
          : e.turbo > 0
            ? "CAPACITOR KICK"
            : "",
    );
    this.setStyle(
      "hit-flash",
      "opacity",
      String(Math.round(clamp(hitFlash) * 100) / 100),
    );

    const kmh = Math.round(Math.abs(s.speed) * 3.6),
      ready = s.driftCharge >= DRIFT_READY_CHARGE;
    this.setText("speed", String(kmh));
    this.setAttr(
      "speed-arc",
      "stroke-dashoffset",
      String(100 - Math.round(100 * clamp(kmh / 120))),
    );
    this.setScaleX("boost-bar", s.boost);
    this.setText("boost-value", `${Math.round(s.boost * 100)}%`);
    this.setScaleX("heat-bar", s.heat);
    this.setClass("hud", "locked", overheated);
    this.setText(
      "heat-label",
      overheated ? "BOOST LOCKED · COOLING" : "LAMP HEAT",
    );
    this.setScaleX("drift-charge", s.driftCharge);
    this.setClass("drift-charge", "ready", ready);
    this.setClass("drift-label", "hot", ready || s.driftTurbo > 0);
    this.setText(
      "drift-label",
      s.driftTurbo > 0
        ? "CASTER KICK!"
        : ready
          ? touch
            ? "RELEASE DRIFT → KICK!"
            : "RELEASE SPACE → KICK!"
          : s.driftCharge > 0
            ? "CHARGING CASTERS"
            : overheated
              ? "LAMP COOLING"
              : s.drifting
                ? "CASTER CHAOS"
                : boosting
                  ? "LAMP OVERDRIVE"
                  : "READY TO ROLL",
    );
    this.setText(
      "next-turn",
      trial
        ? "BOOST & CASTER KICKS · RECOVER +2 SEC"
        : ready
          ? "RELEASE DRIFT FOR A SPEED KICK"
          : frame.raceTime < 8
            ? touch
              ? "DRIFT + STEER · CHARGE A KICK"
              : "SPACE + STEER · CHARGE A DRIFT KICK"
            : "GOLD CHEVRONS · A CHEEKY SPEED KICK",
    );
    if (now - this.lastMinimapAt >= 32) {
      this.lastMinimapAt = now;
      this.drawMinimap(
        racers,
        frame.nextCheckpoint,
        frame.cameraYaw,
        tour || trial,
      );
    }
  }

  cacheMinimap(
    curve: { getSpacedPoints(n: number): Point[] },
    startPoint: Point,
    startTangent: Point,
    accent: string,
  ) {
    const points = curve.getSpacedPoints(160);
    const xs = points.map((p) => p.x),
      zs = points.map((p) => p.z);
    const minX = Math.min(...xs),
      minZ = Math.min(...zs);
    const w = Math.max(...xs) - minX,
      h = Math.max(...zs) - minZ;
    const { width, height } = this.staticMap;
    this.scale = Math.min((width - 36) / w, (height - 36) / h);
    this.ox = width / 2 - (minX + w / 2) * this.scale;
    this.oz = height / 2 - (minZ + h / 2) * this.scale;
    const ctx = this.staticMap.getContext("2d")!;
    ctx.clearRect(0, 0, width, height);
    ctx.lineJoin = "round";
    ctx.beginPath();
    for (const p of points)
      ctx.lineTo(this.ox + p.x * this.scale, this.oz + p.z * this.scale);
    ctx.closePath();
    ctx.strokeStyle = "#f4efdc42";
    ctx.lineWidth = 11;
    ctx.stroke();
    ctx.strokeStyle = accent;
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.save();
    ctx.translate(
      this.ox + startPoint.x * this.scale,
      this.oz + startPoint.z * this.scale,
    );
    ctx.rotate(Math.atan2(startTangent.z, startTangent.x));
    ctx.fillStyle = "#f4efdc";
    ctx.fillRect(-2, -9, 4, 18);
    ctx.restore();
  }

  /** World-fixed map. Yaw is measured from +Z towards +X, in radians. */
  drawMinimap(
    racers: readonly MapRacer[],
    nextCheckpoint: Point | null,
    cameraYaw: number,
    solo = false,
  ) {
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.staticMap.width, this.staticMap.height);
    ctx.drawImage(this.staticMap, 0, 0);
    if (nextCheckpoint) {
      ctx.beginPath();
      ctx.arc(
        this.ox + nextCheckpoint.x * this.scale,
        this.oz + nextCheckpoint.z * this.scale,
        6,
        0,
        Math.PI * 2,
      );
      ctx.strokeStyle = "#ffd36b";
      ctx.lineWidth = 2;
      ctx.stroke();
    }
    for (let i = solo ? 0 : racers.length - 1; i >= 0; i--) {
      const r = racers[i];
      if (i && r.finished) continue;
      const x = this.ox + r.state.x * this.scale,
        y = this.oz + r.state.z * this.scale;
      ctx.beginPath();
      if (i) ctx.arc(x, y, 4.5, 0, Math.PI * 2);
      else {
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(-cameraYaw);
        ctx.moveTo(0, 10);
        ctx.lineTo(-7, -7);
        ctx.lineTo(0, -4);
        ctx.lineTo(7, -7);
        ctx.closePath();
        ctx.restore();
      }
      ctx.fillStyle = r.color;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = i ? "#102326" : "#f4efdc";
      ctx.stroke();
    }
  }
}
