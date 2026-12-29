import * as THREE from "three";
import type { VehicleState } from "./physics";

export type ReactionRacer = {
  mesh: THREE.Object3D;
  state: VehicleState;
  stun: number;
  finished: boolean;
};
export type RiderReaction = {
  racerIndex: number;
  kind: "drift" | "boost" | "collision" | "stun" | "overtake";
};
type Sighting = { along: number; step: number };
type Memory = {
  state: VehicleState;
  boost: number;
  collision: number;
  stun: boolean;
  charged: boolean;
  turbo: boolean;
  boosting: boolean;
  cooling: number;
  /** Rivals met so far. An entry only counts if it was also seen last step. */
  overtakes: Map<THREE.Object3D, Sighting>;
  step: number;
};

/** Shared result for the many steps in which nobody has anything to say. */
const SILENCE = Object.freeze([]) as unknown as RiderReaction[];

/** Transition detector kept independent of rendering so pauses and event cooldowns are testable. */
export class RiderReactionDirector {
  private memory = new WeakMap<THREE.Object3D, Memory>();

  clear() {
    this.memory = new WeakMap();
  }

  update(
    dt: number,
    racers: readonly ReactionRacer[],
    active: boolean,
  ): RiderReaction[] {
    if (!active || !Number.isFinite(dt) || dt <= 0) return SILENCE;
    dt = Math.min(dt, 0.1);
    let reactions = SILENCE;
    for (let racerIndex = 0; racerIndex < racers.length; racerIndex++) {
      const racer = racers[racerIndex];
      const s = racer.state;
      let previous = this.memory.get(racer.mesh);
      // A recovery creates a fresh VehicleState; never turn its jumps into a joke.
      const initial = !previous || previous.state !== s;
      if (initial) {
        previous = {
          state: s,
          boost: s.boost,
          collision: s.collision,
          stun: racer.stun > 0,
          charged: s.driftCharge >= 0.45,
          turbo: s.driftTurbo > 0,
          boosting: false,
          cooling: previous?.cooling ?? 0,
          overtakes: new Map(),
          step: 0,
        };
        this.memory.set(racer.mesh, previous);
      }
      const p = previous!;
      p.cooling = Math.max(0, p.cooling - dt);
      let overtook = false;
      p.step++;
      // An actual nearby pass: travel in the same direction, move from behind to ahead.
      // Hysteresis avoids firing on tiny side-by-side changes or oncoming traffic.
      if (!racer.finished && s.speed > 6) {
        for (let i = 0; i < racers.length; i++) {
          const other = racers[i];
          if (other === racer || other.finished || !other.mesh.visible)
            continue;
          const dx = other.state.x - s.x,
            dz = other.state.z - s.z;
          if (
            Math.hypot(dx, dz) > 10 ||
            Math.cos(other.state.yaw - s.yaw) < 0.86
          )
            continue;
          const along = dx * Math.sin(s.yaw) + dz * Math.cos(s.yaw);
          const lateral = Math.abs(dx * Math.cos(s.yaw) - dz * Math.sin(s.yaw));
          if (lateral > 3.5) continue;
          // Updated in place: even Map.clear() would allocate on every step.
          let sighting = p.overtakes.get(other.mesh);
          if (!sighting) {
            sighting = { along, step: -1 };
            p.overtakes.set(other.mesh, sighting);
          }
          const known = sighting.step === p.step - 1;
          const passed = known && sighting.along > 0.8 && along < -1.1;
          if (passed) overtook = true;
          if (!known || passed || along > 0.8) sighting.along = along;
          sighting.step = p.step;
        }
      }
      const boosting = s.boost < p.boost - dt * 0.1 && s.speed > 9;
      let kind: RiderReaction["kind"] | null = null;
      if (
        !initial &&
        !racer.finished &&
        racer.mesh.visible &&
        p.cooling === 0
      ) {
        if (racer.stun > 0 && !p.stun) kind = "stun";
        else if (s.collision > 0.25 && s.collision > p.collision + 0.16)
          kind = "collision";
        else if (overtook) kind = "overtake";
        else if (s.driftTurbo > 0 && !p.turbo) kind = "drift";
        else if (s.driftCharge >= 0.45 && !p.charged) kind = "drift";
        else if (boosting && !p.boosting) kind = "boost";
      }
      if (kind) {
        if (reactions === SILENCE) reactions = [];
        reactions.push({ racerIndex, kind });
        p.cooling = 10;
      }
      p.boosting = boosting;
      p.boost = s.boost;
      p.collision = s.collision;
      p.stun = racer.stun > 0;
      p.charged = s.driftCharge >= 0.45;
      p.turbo = s.driftTurbo > 0;
    }
    return reactions;
  }
}

const PHRASES: Record<RiderReaction["kind"], readonly string[]> = {
  drift: ["I meant that!", "Perfectly planned."],
  boost: ["Out of syllabus!", "Late for physics!"],
  collision: ["That was a wall.", "Minor correction!"],
  stun: ["Rude!", "No laser pens!"],
  overtake: ["Excuse me!", "Passing my exams!"],
};
type Bubble = {
  sprite: THREE.Sprite;
  /** Null without a DOM, where reactions still time but draw nothing. */
  context: CanvasRenderingContext2D | null;
  texture: THREE.CanvasTexture | null;
  owner: THREE.Object3D | null;
  /** The speaker's head, found once when they start talking. */
  head: THREE.Object3D | null;
  age: number;
};

const PAPER = "#fff8df";
const INK = "#293e4a";
const LETTERING =
  'bold 48px "Chalkboard SE", "Comic Sans MS", "Comic Neue", "Trebuchet MS", sans-serif';

/** Index-card outline with hand-cut edges; the tail points down at the speaker. */
function traceCard(
  c: CanvasRenderingContext2D,
  rival: boolean,
  x: number,
  y: number,
) {
  c.beginPath();
  c.moveTo(x + 37, y + 21);
  c.quadraticCurveTo(x + 150, y + 11, x + 262, y + 17);
  c.quadraticCurveTo(x + 390, y + 24, x + 474, y + 15);
  c.quadraticCurveTo(x + 488, y + 17, x + 487, y + 34);
  c.quadraticCurveTo(x + 480, y + 108, x + 489, y + 181);
  c.quadraticCurveTo(x + 489, y + 196, x + 472, y + 195);
  if (rival) {
    c.lineTo(x + 421, y + 192);
    c.quadraticCurveTo(x + 428, y + 222, x + 446, y + 240);
    c.quadraticCurveTo(x + 392, y + 228, x + 360, y + 194);
  }
  c.quadraticCurveTo(x + 250, y + 200, x + 152, y + 194);
  if (!rival) {
    c.quadraticCurveTo(x + 120, y + 228, x + 66, y + 240);
    c.quadraticCurveTo(x + 84, y + 222, x + 91, y + 192);
  }
  c.lineTo(x + 40, y + 196);
  c.quadraticCurveTo(x + 23, y + 196, x + 25, y + 178);
  c.quadraticCurveTo(x + 32, y + 108, x + 23, y + 38);
  c.quadraticCurveTo(x + 23, y + 22, x + 37, y + 21);
  c.closePath();
}

/** At most two short, world-sized comic reactions: the player and one nearby rival.
 * Update after racer animation and the camera. active=false freezes the existing cue.
 * clear() on track changes, race restart, or returning to the menu. */
export class RiderFeedback {
  readonly group = new THREE.Group();
  private readonly director = new RiderReactionDirector();
  private readonly bubbles: Bubble[] = [];
  private readonly phraseCounts = new Map<RiderReaction["kind"], number>();
  private readonly right = new THREE.Vector3();
  private readonly position = new THREE.Vector3();
  private readonly duration = 1.25;

  constructor(scene: THREE.Scene) {
    this.group.name = "rider-reactions";
    scene.add(this.group);
    for (let i = 0; i < 2; i++) {
      let context: CanvasRenderingContext2D | null = null;
      let texture: THREE.CanvasTexture | null = null;
      if (typeof document !== "undefined") {
        const canvas = document.createElement("canvas");
        canvas.width = 512;
        canvas.height = 256;
        context = canvas.getContext("2d");
        texture = new THREE.CanvasTexture(canvas);
        texture.colorSpace = THREE.SRGBColorSpace;
        texture.anisotropy = 4;
      }
      const material = new THREE.SpriteMaterial({
        map: texture,
        transparent: true,
        depthTest: true,
        depthWrite: false,
        toneMapped: false,
        opacity: 0,
      });
      const sprite = new THREE.Sprite(material);
      sprite.name = i === 0 ? "player-aside" : "rival-aside";
      sprite.visible = false;
      sprite.scale.set(1.2, 0.6, 1);
      this.group.add(sprite);
      this.bubbles.push({
        sprite,
        context,
        texture,
        owner: null,
        head: null,
        age: 99,
      });
    }
  }

  private say(
    bubble: Bubble,
    text: string,
    owner: THREE.Object3D,
    rival: boolean,
  ) {
    if (bubble.context) this.letter(bubble.context, text, rival);
    if (bubble.texture) bubble.texture.needsUpdate = true;
    bubble.owner = owner;
    bubble.head = owner.getObjectByName("rider-head") ?? null;
    bubble.age = 0;
    bubble.sprite.visible = true;
  }

  /** A cream index card, outlined and lettered with the same fat marker. */
  private letter(c: CanvasRenderingContext2D, text: string, rival: boolean) {
    c.clearRect(0, 0, 512, 256);
    c.lineCap = c.lineJoin = "round";
    // A tight paper shadow lifts the card off a busy corridor.
    c.fillStyle = "rgba(24, 38, 44, 0.3)";
    traceCard(c, rival, 7, 9);
    c.fill();
    c.fillStyle = PAPER;
    traceCard(c, rival, 0, 0);
    c.fill();
    // Printed index-card rules stay faint enough to read through.
    c.lineWidth = 2;
    c.strokeStyle = "rgba(83, 151, 170, 0.28)";
    c.beginPath();
    for (let y = 82; y < 190; y += 34) {
      c.moveTo(34, y);
      c.lineTo(478, y + 1);
    }
    c.stroke();
    c.strokeStyle = "rgba(226, 92, 92, 0.5)";
    c.beginPath();
    c.moveTo(33, 49);
    c.lineTo(479, 48);
    c.stroke();
    // Two passes that do not quite agree give the line its marker wobble.
    c.strokeStyle = INK;
    c.lineWidth = 7;
    traceCard(c, rival, 0, 0);
    c.stroke();
    c.lineWidth = 3;
    traceCard(c, rival, 1.5, -2);
    c.stroke();

    c.fillStyle = INK;
    c.font = LETTERING;
    c.textAlign = "center";
    c.textBaseline = "middle";
    const lines: string[] = [];
    let line = "";
    for (const word of text.split(" ")) {
      const next = line ? `${line} ${word}` : word;
      if (c.measureText(next).width > 405 && line) {
        lines.push(line);
        line = word;
      } else line = next;
    }
    lines.push(line);
    lines.forEach((value, i) => {
      c.save();
      c.translate(256, 112 + (i - (lines.length - 1) / 2) * 54);
      c.rotate(i % 2 ? 0.014 : -0.022);
      c.fillText(value, 0, 0);
      c.restore();
    });
  }

  update(
    dt: number,
    camera: THREE.Camera,
    racers: readonly ReactionRacer[],
    active: boolean,
  ) {
    const safeDt =
      active && Number.isFinite(dt) && dt > 0 ? Math.min(dt, 0.1) : 0;
    for (const bubble of this.bubbles) bubble.age += safeDt;
    const cues = this.director.update(safeDt, racers, active);
    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i];
      const racer = racers[cue.racerIndex];
      const rival = cue.racerIndex !== 0;
      const bubble = this.bubbles[rival ? 1 : 0];
      if (bubble.age < this.duration) continue;
      racer.mesh.getWorldPosition(this.position);
      if (rival && this.position.distanceTo(camera.position) > 18) continue;
      const count = this.phraseCounts.get(cue.kind) ?? 0;
      this.phraseCounts.set(cue.kind, count + 1);
      const phrases = PHRASES[cue.kind];
      this.say(bubble, phrases[count % phrases.length], racer.mesh, rival);
    }
    this.right.set(1, 0, 0).applyQuaternion(camera.quaternion);
    for (let index = 0; index < this.bubbles.length; index++) {
      const bubble = this.bubbles[index];
      const owner = bubble.owner;
      if (
        !owner ||
        bubble.age >= this.duration ||
        !owner.visible ||
        !owner.parent
      ) {
        bubble.sprite.visible = false;
        continue;
      }
      if (bubble.head) bubble.head.getWorldPosition(this.position);
      else {
        owner.getWorldPosition(this.position);
        this.position.y += 2.5;
      }
      this.position.y += 0.48;
      this.position.addScaledVector(this.right, index === 0 ? 0.91 : -0.91);
      bubble.sprite.position.copy(this.position);
      const distance = this.position.distanceTo(camera.position);
      const fade = THREE.MathUtils.clamp((24 - distance) / 12, 0, 1);
      const life = Math.min(
        1,
        bubble.age / 0.11,
        (this.duration - bubble.age) / 0.26,
      );
      bubble.sprite.material.opacity = fade * life * 0.95;
      bubble.sprite.visible = fade > 0;
      const pop = 1 + Math.sin(Math.min(1, bubble.age / 0.18) * Math.PI) * 0.07;
      bubble.sprite.scale.set(1.2 * pop, 0.6 * pop, 1);
    }
  }

  clear() {
    this.director.clear();
    this.phraseCounts.clear();
    for (const bubble of this.bubbles) {
      bubble.owner = bubble.head = null;
      bubble.age = 99;
      bubble.sprite.visible = false;
    }
  }

  dispose() {
    this.clear();
    this.group.removeFromParent();
    for (const bubble of this.bubbles) {
      bubble.texture?.dispose();
      bubble.sprite.material.dispose();
    }
  }
}
