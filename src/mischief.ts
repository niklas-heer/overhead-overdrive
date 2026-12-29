import * as THREE from "three";
import {
  hideInstance,
  mergeParts,
  place,
  pooledMesh,
  type MeshPart,
} from "./effects";
import type { VehicleState } from "./physics";
import { TrackedResources } from "./render-kit";
import type { Track } from "./world";

export type MischiefEvent = {
  racerIndex: number;
  kind: "papers" | "rattle" | "leaves";
  title: string;
};

/** Name used by the split physics step; identical to `MischiefEvent`. */
export type MomentEvent = MischiefEvent;

type Particle = {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  age: number;
  spin: number;
  size: number;
};

/** A narrow optional line rewards confident driving without leaving the safe road. */
export function momentLane(curve: THREE.Curve<THREE.Vector3>, track: Track) {
  const fraction =
    track.theme === "indoor" ? 0.26 : track.theme === "campus" ? 0.4 : 0.61;
  const center = curve.getPointAt(fraction);
  const tangent = curve.getTangentAt(fraction).normalize();
  const right = new THREE.Vector3(tangent.z, 0, -tangent.x);
  center.addScaledVector(right, -track.width * 0.21);
  return { center, tangent, right, halfWidth: 1.2, halfLength: 4.1 };
}

/** Applies one speed reward only while travelling forward along the painted lane. */
export function crossMomentLane(
  state: VehicleState,
  lane: ReturnType<typeof momentLane>,
): boolean {
  const dx = state.x - lane.center.x,
    dz = state.z - lane.center.z;
  if (
    Math.abs(dx * lane.right.x + dz * lane.right.z) > lane.halfWidth ||
    Math.abs(dx * lane.tangent.x + dz * lane.tangent.z) > lane.halfLength
  )
    return false;
  const speed = Math.hypot(state.vx, state.vz);
  const along = state.vx * lane.tangent.x + state.vz * lane.tangent.z;
  if (speed < 5 || along < speed * 0.65) return false;
  const impulse = Math.max(0, Math.min(2.8, 27 - speed));
  state.vx += (state.vx / speed) * impulse;
  state.vz += (state.vz / speed) * impulse;
  state.speed = Math.hypot(state.vx, state.vz);
  state.boost = Math.min(1, state.boost + 0.12);
  return true;
}

type LaneMemory = { cooldown: number; triggered: boolean };

const NO_EVENTS = Object.freeze([]) as unknown as MomentEvent[];
const FRAGMENTS = 96;
const FRAGMENT_LIFE = 3.2;
/** Just above the painted lane, so settled scraps never sink into it. */
const FLOOR = 0.128;
const INK = "#294653";
const CREAM = "#fff0c7";
const PINK = "#ef6c70";
const MINT = "#62c5ad";
const TITLES: Record<MischiefEvent["kind"], string> = {
  papers: "HOMEWORK? AIRMAIL!",
  rattle: "RATTLE EXPRESS!",
  leaves: "LEAF IT TO ME!",
};
const FRAGMENT_COLORS: Record<MischiefEvent["kind"], readonly string[]> = {
  papers: ["#fff2d1", "#fbe6ad", "#eef3ec"],
  rattle: ["#fff2d1"],
  leaves: ["#dda441", "#b96b37", "#f6ce62"],
};
/** The caretaker's eyes are the last two boxes of its merged body. */
const EYE_VERTICES = 72;
const EYE_HEIGHT = 0.36;

const box = (
  x: number,
  y: number,
  z: number,
  w: number,
  h: number,
  d: number,
  color: string,
  rotation: readonly [number, number, number] = [0, 0, 0],
): MeshPart => ({
  geometry: new THREE.BoxGeometry(1, 1, 1),
  color,
  matrix: place(x, y, z, rotation, [w, h, d]),
});

/**
 * Drive `stepPhysics` from the fixed simulation step and `updateVisuals` once
 * per drawn frame, or call `update` for both. Pass the player first; events can
 * drive a short toast or sound. Owns and disposes all its geometry.
 */
export class SchoolMischief {
  readonly group = new THREE.Group();
  readonly lane: ReturnType<typeof momentLane>;
  private readonly tracked = new TrackedResources();
  private readonly material: THREE.MeshStandardMaterial;
  private readonly particles: Particle[];
  private readonly fragments: THREE.InstancedMesh;
  private readonly dummy = new THREE.Object3D();
  private readonly cleaner = new THREE.Group();
  private readonly cleanerBody: THREE.Mesh;
  private readonly brush: THREE.Mesh;
  private readonly stack: THREE.Mesh | null = null;
  private memory = new WeakMap<VehicleState, LaneMemory>();
  private readonly robotCenter: THREE.Vector3;
  private readonly robotRight: THREE.Vector3;
  private readonly kind: MischiefEvent["kind"];
  private readonly track: Track;
  private time = 0;
  private cursor = 0;
  private robotOffset = 0;
  private burst = 0;
  private activeFragments = 0;
  private approaching = false;
  private startled = false;

  constructor(
    scene: THREE.Scene,
    world: { curve: THREE.Curve<THREE.Vector3> },
    track: Track,
  ) {
    this.track = track;
    this.kind =
      track.theme === "indoor"
        ? "papers"
        : track.theme === "campus"
          ? "rattle"
          : "leaves";
    this.group.name = `school-mischief-${track.id}`;
    scene.add(this.group);
    this.lane = momentLane(world.curve, track);
    this.material = this.tracked.mat(
      new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.65 }),
    );
    const accent = track.theme === "park" ? "#edaa38" : "#f0c548";
    const heading = Math.atan2(this.lane.tangent.x, this.lane.tangent.z);

    const lane = this.merged("optional-speed-lane", this.laneParts(accent));
    lane.position.copy(this.lane.center);
    lane.rotation.y = heading;
    lane.receiveShadow = true;
    this.group.add(lane);

    const pile =
      this.kind === "papers"
        ? this.bookParts()
        : this.kind === "leaves"
          ? this.leafParts(accent)
          : [];
    if (pile.length > 0) {
      this.stack = this.merged("mischief-stack", pile);
      this.stack.position
        .copy(this.lane.center)
        .addScaledVector(this.lane.right, -1.9);
      this.stack.rotation.y = heading;
      this.stack.receiveShadow = true;
      this.group.add(this.stack);
    }

    this.fragments = this.buildFragments();
    this.group.add(this.fragments);
    this.particles = Array.from({ length: FRAGMENTS }, (_, i) => ({
      x: 0,
      y: 0,
      z: 0,
      vx: 0,
      vy: 0,
      vz: 0,
      age: 99,
      spin: i * 2.399,
      size: 0,
    }));

    // The school caretaker robot is deliberately non-solid: it yields, never traps a racer.
    const at = track.theme === "indoor" ? 0.72 : 0.82;
    this.robotCenter = world.curve.getPointAt(at);
    const rt = world.curve.getTangentAt(at);
    this.robotRight = new THREE.Vector3(rt.z, 0, -rt.x).normalize();
    this.cleaner.name = "anxious-caretaker";
    this.group.add(this.cleaner);
    this.cleanerBody = this.merged("caretaker-body", [
      {
        geometry: new THREE.CylinderGeometry(0.52, 0.57, 0.3, 16),
        color: MINT,
        matrix: place(0, 0.26, 0),
      },
      box(0, 0.34, 0.49, 0.65, 0.19, 0.075, INK),
      box(0, 0.46, 0, 0.2, 0.09, 0.2, accent),
      box(-0.17, EYE_HEIGHT, 0.535, 0.11, 0.07, 0.025, CREAM),
      box(0.17, EYE_HEIGHT, 0.535, 0.11, 0.07, 0.025, CREAM),
    ]);
    this.brush = this.merged(
      "caretaker-brush",
      Array.from({ length: 6 }, (_, i) =>
        box(0, 0, 0, 0.74, 0.04, 0.035, CREAM, [0, (i * Math.PI) / 6, 0]),
      ),
    );
    this.brush.position.set(0, 0.12, 0.58);
    // The body shades its own brush, so one shadow caster is enough.
    this.cleanerBody.castShadow = true;
    this.cleaner.add(this.cleanerBody, this.brush);
    this.reset();
  }

  private merged(name: string, parts: readonly MeshPart[]): THREE.Mesh {
    const mesh = new THREE.Mesh(
      this.tracked.geo(mergeParts(parts)),
      this.material,
    );
    mesh.name = name;
    return mesh;
  }

  private laneParts(accent: string): MeshPart[] {
    const parts = [box(0, 0.083, 0, 2.6, 0.035, 8.8, INK)];
    for (const side of [-1, 1])
      parts.push(box(side * 1.27, 0.107, 0, 0.07, 0.02, 8.8, accent));
    // Low, unmistakably directional floor chevrons; nothing floats in the camera view.
    for (let z = -3; z <= 3; z += 1.5) {
      for (const side of [-1, 1])
        parts.push(
          box(side * 0.39, 0.112, z, 0.15, 0.015, 1.1, accent, [
            0,
            -side * 0.78,
            0,
          ]),
        );
      if (this.kind === "rattle")
        parts.push(box(0, 0.121, z - 0.6, 2.2, 0.028, 0.12, CREAM));
    }
    // Small pennants make the textured maintenance lane feel intentionally playable.
    if (this.kind === "rattle")
      for (const side of [-1, 1])
        parts.push(
          box(side * 1.65, 0.6, -3.9, 0.06, 1, 0.06, INK),
          box(side * 1.48, 0.94, -3.9, 0.4, 0.26, 0.025, accent),
        );
    return parts;
  }

  /** Forgotten exercise books and a small stack of loose worksheets. */
  private bookParts(): MeshPart[] {
    const parts: MeshPart[] = [];
    for (let i = 0; i < 5; i++) {
      const book = place(Math.sin(i * 3) * 0.08, 0.12 + i * 0.18, 0, [
        0,
        Math.sin(i * 2) * 0.18,
        0,
      ]);
      const cover = box(0, 0, 0, 0.85, 0.16, 0.63, i % 2 ? PINK : MINT),
        pages = box(0.025, 0, 0.015, 0.83, 0.11, 0.59, CREAM);
      cover.matrix!.premultiply(book);
      pages.matrix!.premultiply(book);
      parts.push(cover, pages);
    }
    for (let i = 0; i < 5; i++)
      parts.push(
        box(0, 1.02 + i * 0.012, 0, 0.63, 0.01, 0.78, CREAM, [0, i * 0.08, 0]),
      );
    return parts;
  }

  private leafParts(accent: string): MeshPart[] {
    return Array.from({ length: 14 }, (_, i) =>
      box(
        Math.sin(i * 7) * 0.65,
        0.12 + (i % 3) * 0.055,
        Math.cos(i * 3) * 0.6,
        0.26,
        0.025,
        0.48,
        i % 3 ? accent : PINK,
        [0, i * 1.8, Math.sin(i) * 0.4],
      ),
    );
  }

  private buildFragments(): THREE.InstancedMesh {
    const parts: MeshPart[] = [];
    if (this.kind === "leaves") {
      const leaf = new THREE.Shape();
      leaf.moveTo(0, -0.5);
      leaf.quadraticCurveTo(0.56, -0.05, 0, 0.5);
      leaf.quadraticCurveTo(-0.56, -0.05, 0, -0.5);
      parts.push(
        { geometry: new THREE.ShapeGeometry(leaf, 4), color: "#ffffff" },
        box(0, -0.08, 0, 0.03, 0.8, 0.012, "#a8784a"),
      );
    } else {
      parts.push({
        geometry: new THREE.PlaneGeometry(1, 1),
        color: "#ffffff",
      });
      // Ruled lines make airborne homework recognisable as homework.
      if (this.kind === "papers")
        for (const y of [-0.27, -0.09, 0.09, 0.27])
          parts.push(box(0, y, 0, 0.72, 0.03, 0.01, "#87a3aa"));
    }
    const mesh = pooledMesh(
      this.tracked.geo(mergeParts(parts)),
      this.tracked.mat(
        new THREE.MeshStandardMaterial({
          vertexColors: true,
          side: THREE.DoubleSide,
          roughness: 0.86,
        }),
      ),
      FRAGMENTS,
    );
    mesh.name = "mischief-fragments";
    const palette = FRAGMENT_COLORS[this.kind],
      color = new THREE.Color();
    for (let i = 0; i < FRAGMENTS; i++)
      mesh.setColorAt(i, color.set(palette[i % palette.length]));
    return mesh;
  }

  /** Fills particle slots only; `updateVisuals` sends them to the GPU. */
  private scatter(state: VehicleState) {
    const amount = this.kind === "rattle" ? 12 : 34;
    for (let i = 0; i < amount; i++) {
      const p = this.particles[this.cursor++ % FRAGMENTS];
      const angle = p.spin + this.time * 1.7;
      if (p.age >= FRAGMENT_LIFE) this.activeFragments++;
      p.x = state.x + Math.sin(angle) * 0.85;
      p.z = state.z + Math.cos(angle) * 0.85;
      p.y = 0.18;
      p.vx = state.vx * 0.3 + Math.sin(angle) * 2;
      p.vz = state.vz * 0.3 + Math.cos(angle) * 2;
      p.vy = 2.5 + (i % 5) * 0.42;
      p.age = 0;
      p.size =
        this.kind === "rattle" ? 0.06 : this.kind === "papers" ? 0.38 : 0.26;
    }
    this.burst = 1;
  }

  /** Authoritative lane rewards only: no matrices, no allocation while quiet. */
  stepPhysics(dt: number, states: readonly VehicleState[]): MomentEvent[] {
    if (!Number.isFinite(dt) || dt <= 0) return NO_EVENTS;
    dt = Math.min(dt, 0.05);
    let events = NO_EVENTS;
    let approaching = false;
    for (let racerIndex = 0; racerIndex < states.length; racerIndex++) {
      const state = states[racerIndex];
      let memory = this.memory.get(state);
      if (!memory) {
        memory = { cooldown: 0, triggered: false };
        this.memory.set(state, memory);
      }
      if (memory.cooldown > 0)
        memory.cooldown = Math.max(0, memory.cooldown - dt);
      const dx = state.x - this.lane.center.x;
      const dz = state.z - this.lane.center.z;
      const outside =
        Math.abs(dx * this.lane.right.x + dz * this.lane.right.z) >
          this.lane.halfWidth + 0.8 ||
        Math.abs(dx * this.lane.tangent.x + dz * this.lane.tangent.z) >
          this.lane.halfLength + 1;
      if (outside) memory.triggered = false;
      if (
        memory.cooldown === 0 &&
        !memory.triggered &&
        crossMomentLane(state, this.lane)
      ) {
        memory.triggered = true;
        memory.cooldown = 4;
        if (this.kind === "rattle")
          state.wobble = Math.max(-0.13, Math.min(0.13, state.wobble + 0.07));
        this.scatter(state);
        if (events === NO_EVENTS) events = [];
        events.push({ racerIndex, kind: this.kind, title: TITLES[this.kind] });
      }
      const rx = state.x - this.robotCenter.x,
        rz = state.z - this.robotCenter.z;
      // Squared distances: Math.hypot would box a number per racer per step.
      approaching ||=
        rx * rx + rz * rz < 144 &&
        state.vx * state.vx + state.vz * state.vz > 4;
    }
    this.approaching = approaching;
    return events;
  }

  /** Cosmetic animation, once per drawn frame. A zero `dt` freezes it. */
  updateVisuals(dt: number): void {
    if (!Number.isFinite(dt) || dt <= 0) return;
    dt = Math.min(dt, 0.05);
    this.time += dt;
    if (this.stack && this.burst > 0) {
      this.burst = Math.max(0, this.burst - dt * 1.8);
      this.stack.rotation.z = Math.sin(this.time * 20) * this.burst * 0.1;
    }
    if (this.activeFragments > 0) this.updateFragments(dt);
    this.updateCaretaker(dt);
  }

  update(
    dt: number,
    states: readonly VehicleState[],
    active = true,
  ): MischiefEvent[] {
    if (!active) return NO_EVENTS;
    const events = this.stepPhysics(dt, states);
    this.updateVisuals(dt);
    return events;
  }

  private updateFragments(dt: number) {
    const drag = Math.exp(-dt * 0.9),
      // Gravel drops; paper and leaves reach a slow, swaying terminal speed.
      terminal = this.kind === "rattle" ? -6 : -1.15,
      gravity = this.kind === "rattle" ? 7 : 4.6;
    for (let i = 0; i < FRAGMENTS; i++) {
      const p = this.particles[i];
      if (p.age >= FRAGMENT_LIFE) continue;
      p.age += dt;
      if (p.age >= FRAGMENT_LIFE) {
        this.activeFragments--;
        hideInstance(this.fragments, i);
        continue;
      }
      const phase = p.age * 5.2 + p.spin,
        turn = p.spin + p.age * 1.8;
      if (p.y > FLOOR || p.vy > 0) {
        p.vx *= drag;
        p.vz *= drag;
        p.vy = Math.max(terminal, p.vy - gravity * dt);
        const sway =
          this.kind !== "rattle" && p.vy < 0 ? Math.sin(phase) * 1.1 : 0;
        p.x += (p.vx + Math.sin(p.spin) * sway) * dt;
        p.z += (p.vz + Math.cos(p.spin) * sway) * dt;
        p.y = Math.max(FLOOR, p.y + p.vy * dt);
        // Tumbling eases to a flat glide as the scrap nears the floor.
        const loose = Math.min(1, (p.y - FLOOR) * 1.4);
        this.dummy.rotation.set(
          -Math.PI / 2 + Math.sin(phase) * 1.15 * loose,
          Math.cos(phase * 0.8) * 0.75 * loose,
          turn,
        );
      } else {
        // Settled: one last short slide, then still.
        const grip = Math.exp(-dt * 7);
        p.vx *= grip;
        p.vz *= grip;
        p.x += p.vx * dt;
        p.z += p.vz * dt;
        this.dummy.rotation.set(-Math.PI / 2, 0, p.spin);
      }
      const size = p.size * Math.min(1, (FRAGMENT_LIFE - p.age) * 2.5);
      this.dummy.position.set(p.x, p.y + (i % 6) * 0.002, p.z);
      this.dummy.scale.set(size, size * 1.35, size);
      this.dummy.updateMatrix();
      this.fragments.setMatrixAt(i, this.dummy.matrix);
    }
    this.fragments.visible = this.activeFragments > 0;
    if (this.activeFragments > 0)
      this.fragments.instanceMatrix.needsUpdate = true;
  }

  private updateCaretaker(dt: number) {
    const approaching = this.approaching;
    const edge = this.track.width * 0.5 + 0.35;
    const desired = approaching
      ? this.robotOffset >= 0
        ? edge
        : -edge
      : Math.sin(this.time * 0.33) * (edge - 0.8);
    const reach = dt * (approaching ? 8 : 1.1);
    this.robotOffset += THREE.MathUtils.clamp(
      desired - this.robotOffset,
      -reach,
      reach,
    );
    this.cleaner.position
      .copy(this.robotCenter)
      .addScaledVector(this.robotRight, this.robotOffset);
    this.cleaner.rotation.y =
      Math.atan2(this.robotRight.x, this.robotRight.z) +
      (desired < this.robotOffset ? Math.PI : 0);
    this.cleaner.rotation.z = approaching
      ? Math.sin(this.time * 27) * 0.035
      : 0;
    this.brush.rotation.y += dt * (approaching ? 20 : 5);
    this.setStartled(approaching);
  }

  /** Widens the merged eyes in place; uploads only when the expression changes. */
  private setStartled(startled: boolean) {
    if (startled === this.startled) return;
    this.startled = startled;
    const half = startled ? 0.065 : 0.035;
    const position = this.cleanerBody.geometry.attributes
      .position as THREE.BufferAttribute;
    for (let i = position.count - EYE_VERTICES; i < position.count; i++)
      position.setY(
        i,
        EYE_HEIGHT + (position.getY(i) > EYE_HEIGHT ? half : -half),
      );
    position.needsUpdate = true;
  }

  /** Restarts the scene in place; no mesh, geometry or material is rebuilt. */
  reset() {
    this.time = this.cursor = this.burst = 0;
    this.memory = new WeakMap();
    this.approaching = false;
    this.setStartled(false);
    this.robotOffset = this.track.width * 0.5 + 0.35;
    this.cleaner.position
      .copy(this.robotCenter)
      .addScaledVector(this.robotRight, this.robotOffset);
    this.cleaner.rotation.z = 0;
    if (this.stack) this.stack.rotation.z = 0;
    if (this.activeFragments > 0)
      for (let i = 0; i < FRAGMENTS; i++) hideInstance(this.fragments, i);
    for (const p of this.particles) p.age = 99;
    this.activeFragments = 0;
    this.fragments.visible = false;
  }

  dispose() {
    this.group.removeFromParent();
    this.fragments.dispose();
    this.tracked.dispose();
    this.memory = new WeakMap();
  }
}
