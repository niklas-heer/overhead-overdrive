import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { DRIFT_READY_CHARGE, FIXED_STEP, type VehicleState } from "./physics";
import type { PresentationCue, PresentationFrame } from "./presentation";
import { TrackedResources } from "./render-kit";

/* ---------------------------------------------------------------------------
 * Shared building blocks for the batched effect, supply and mischief meshes.
 * ------------------------------------------------------------------------- */

export type MeshPart = {
  geometry: THREE.BufferGeometry;
  color: string;
  /** Vertex alpha; needs a transparent material to have any effect. */
  alpha?: number;
  /** Self-illumination, read by materials from `fadeMaterial`. */
  glow?: number;
  matrix?: THREE.Matrix4;
};

/** Build-time transform helper. Rotation is an XYZ Euler, like Object3D. */
export function place(
  x: number,
  y: number,
  z: number,
  rotation: readonly [number, number, number] = [0, 0, 0],
  scale: readonly [number, number, number] = [1, 1, 1],
): THREE.Matrix4 {
  return new THREE.Matrix4().compose(
    new THREE.Vector3(x, y, z),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(...rotation)),
    new THREE.Vector3(...scale),
  );
}

/**
 * Bakes parts into one vertex-coloured geometry, in the given order. Source
 * geometries are read, never kept: each distinct one is disposed here.
 */
export function mergeParts(parts: readonly MeshPart[]): THREE.BufferGeometry {
  const color = new THREE.Color();
  const baked = parts.map((part) => {
    const g = part.geometry.index
      ? part.geometry.toNonIndexed()
      : part.geometry.clone();
    for (const name of Object.keys(g.attributes))
      if (name !== "position" && name !== "normal") g.deleteAttribute(name);
    if (part.matrix) g.applyMatrix4(part.matrix);
    color.set(part.color);
    const count = g.attributes.position.count;
    const colors = new Float32Array(count * 4);
    for (let i = 0; i < count; i++)
      colors.set([color.r, color.g, color.b, part.alpha ?? 1], i * 4);
    g.setAttribute("color", new THREE.BufferAttribute(colors, 4));
    g.setAttribute(
      "glow",
      new THREE.BufferAttribute(
        new Float32Array(count).fill(part.glow ?? 0),
        1,
      ),
    );
    return g;
  });
  const merged = mergeGeometries(baked);
  for (const g of new Set(parts.map((part) => part.geometry))) g.dispose();
  for (const g of baked) g.dispose();
  if (!merged) throw new Error("Effect parts could not be merged");
  return merged;
}

/** Teaches a built-in material the per-instance `fade` and per-vertex `glow`. */
export function fadeMaterial<T extends THREE.Material>(material: T): T {
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        `#include <common>
        attribute float fade;
        attribute float glow;
        varying float vFade;
        varying float vGlow;`,
      )
      .replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
        vFade = fade;
        vGlow = glow;`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
        varying float vFade;
        varying float vGlow;`,
      )
      .replace(
        "#include <color_fragment>",
        `#include <color_fragment>
        diffuseColor.a *= vFade;`,
      )
      .replace(
        "#include <emissivemap_fragment>",
        `#include <emissivemap_fragment>
        totalEmissiveRadiance += diffuseColor.rgb * vGlow;`,
      );
  };
  material.customProgramCacheKey = () => "overdrive-fade";
  return material;
}

/** Adds the per-instance opacity consumed by `fadeMaterial`. */
export function addFade(
  geometry: THREE.BufferGeometry,
  count: number,
  initial = 0,
): THREE.InstancedBufferAttribute {
  const fade = new THREE.InstancedBufferAttribute(
    new Float32Array(count).fill(initial),
    1,
  );
  fade.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute("fade", fade);
  return fade;
}

/** Collapses an instance to nothing without touching the GPU. */
export function hideInstance(mesh: THREE.InstancedMesh, index: number): void {
  const array = mesh.instanceMatrix.array as Float32Array;
  array.fill(0, index * 16, index * 16 + 15);
  array[index * 16 + 15] = 1;
}

/** A pool whose instances all start hidden; bounds span the course, so no culling. */
export function pooledMesh(
  geometry: THREE.BufferGeometry,
  material: THREE.Material,
  count: number,
): THREE.InstancedMesh {
  const mesh = new THREE.InstancedMesh(geometry, material, count);
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  mesh.frustumCulled = false;
  for (let i = 0; i < count; i++) hideInstance(mesh, i);
  return mesh;
}

const FORWARD = new THREE.Vector3(0, 0, 1);
const UP = new THREE.Vector3(0, 1, 0);
const scratchPosition = new THREE.Vector3();
const scratchDirection = new THREE.Vector3();
const scratchScale = new THREE.Vector3();
const scratchRotation = new THREE.Quaternion();
const scratchEuler = new THREE.Euler();
const scratchMatrix = new THREE.Matrix4();

/** Small repeatable generator: cosmetic only, never shared with the simulation. */
let seed = 0x2f6e2b1;
function random(): number {
  seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
  return (seed >>> 0) / 4294967296;
}
const between = (lo: number, hi: number) => lo + (hi - lo) * random();

/** World position of a point on the trolley, given in model space. */
const localX = (s: Readonly<VehicleState>, x: number, z: number) =>
  s.x + x * Math.cos(s.yaw) + z * Math.sin(s.yaw);
const localZ = (s: Readonly<VehicleState>, x: number, z: number) =>
  s.z - x * Math.sin(s.yaw) + z * Math.cos(s.yaw);

/* ---------------------------------------------------------------------------
 * Caster trails
 * ------------------------------------------------------------------------- */

const REAR_CASTER_X = 0.43;
const REAR_CASTER_Z = -0.51;
const TRAIL_STEP = 0.25;
const SKIDS = 480;
const RIBBONS = 96;
const RIBBON_LIFE = 0.6;

/** A flat, unit-long strip along Z whose columns set its colour and soft edges. */
function groundStrip(
  columns: ReadonlyArray<readonly [x: number, color: string, alpha: number]>,
): THREE.BufferGeometry {
  const color = new THREE.Color();
  const positions: number[] = [],
    colors: number[] = [],
    index: number[] = [];
  columns.forEach(([x, hex, alpha], i) => {
    color.set(hex);
    for (const z of [-0.5, 0.5]) {
      positions.push(x, 0, z);
      colors.push(color.r, color.g, color.b, alpha);
    }
    if (i === 0) return;
    const a = i * 2 - 2;
    index.push(a, a + 1, a + 2, a + 2, a + 1, a + 3);
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  g.setAttribute("color", new THREE.Float32BufferAttribute(colors, 4));
  g.setIndex(index);
  return g;
}

/**
 * Bounded rubber marks behind the rear casters, plus short-lived energy ribbons
 * during a caster kick. Two draw calls at most, and none until something is laid.
 */
export class CasterTrails {
  private readonly skids: THREE.InstancedMesh;
  private readonly ribbons: THREE.InstancedMesh;
  private readonly ribbonLife = new Float32Array(RIBBONS);
  private readonly ribbonX = new Float32Array(RIBBONS);
  private readonly ribbonZ = new Float32Array(RIBBONS);
  private readonly ribbonYaw = new Float32Array(RIBBONS);
  private readonly ribbonLength = new Float32Array(RIBBONS);
  private readonly lastX = new Float32Array(2);
  private readonly lastZ = new Float32Array(2);
  private laying = false;
  private skidCursor = 0;
  private ribbonCursor = 0;
  private activeRibbons = 0;

  constructor(scene: THREE.Scene) {
    // Darker shoulders around a scrubbed centre read as rubber, not as paint.
    this.skids = pooledMesh(
      groundStrip([
        [-0.5, "#1d2728", 0],
        [-0.34, "#1d2728", 0.42],
        [-0.1, "#253132", 0.24],
        [0.1, "#253132", 0.24],
        [0.34, "#1d2728", 0.42],
        [0.5, "#1d2728", 0],
      ]),
      new THREE.MeshBasicMaterial({
        vertexColors: true,
        transparent: true,
        depthWrite: false,
      }),
      SKIDS,
    );
    this.ribbons = pooledMesh(
      groundStrip([
        [-0.5, "#ffae35", 0],
        [-0.27, "#ffc14f", 0.8],
        [0, "#fffbe9", 1],
        [0.27, "#ffc14f", 0.8],
        [0.5, "#ffae35", 0],
      ]),
      new THREE.MeshBasicMaterial({
        vertexColors: true,
        transparent: true,
        depthWrite: false,
        toneMapped: false,
      }),
      RIBBONS,
    );
    this.skids.name = "caster-skids";
    this.ribbons.name = "caster-kick-ribbons";
    this.ribbons.renderOrder = 1;
    this.skids.visible = this.ribbons.visible = false;
    scene.add(this.skids, this.ribbons);
  }

  clear() {
    // Hidden meshes need no upload; the next mark sends the blanked pool.
    if (this.skids.visible)
      for (let i = 0; i < SKIDS; i++) hideInstance(this.skids, i);
    if (this.activeRibbons > 0)
      for (let i = 0; i < RIBBONS; i++) hideInstance(this.ribbons, i);
    this.ribbonLife.fill(0);
    this.skids.visible = this.ribbons.visible = false;
    this.skidCursor = this.ribbonCursor = this.activeRibbons = 0;
    this.laying = false;
  }

  /** Called once per simulation step, so the default `dt` is the fixed step. */
  update(state: VehicleState, dt: number = FIXED_STEP) {
    if (this.activeRibbons > 0 && dt > 0) this.fadeRibbons(dt);
    const kicking = state.driftTurbo > 0;
    if (!state.drifting && !kicking) {
      this.laying = false;
      return;
    }
    const leftX = localX(state, -REAR_CASTER_X, REAR_CASTER_Z),
      leftZ = localZ(state, -REAR_CASTER_X, REAR_CASTER_Z);
    const movedX = leftX - this.lastX[0],
      movedZ = leftZ - this.lastZ[0];
    // Math.hypot returns a boxed number, so the per-step loops avoid it.
    const travelled = Math.sqrt(movedX * movedX + movedZ * movedZ);
    // Lifting off, or a recovery teleport, starts a new mark instead of a streak.
    if (!this.laying || travelled > 2) {
      this.laying = true;
      this.remember(state);
      return;
    }
    if (travelled < TRAIL_STEP) return;
    const slip = Math.abs(
      state.vx * Math.cos(state.yaw) - state.vz * Math.sin(state.yaw),
    );
    for (let side = 0; side < 2; side++) {
      const x = localX(
          state,
          side ? REAR_CASTER_X : -REAR_CASTER_X,
          REAR_CASTER_Z,
        ),
        z = localZ(state, side ? REAR_CASTER_X : -REAR_CASTER_X, REAR_CASTER_Z);
      const dx = x - this.lastX[side],
        dz = z - this.lastZ[side];
      const length = Math.sqrt(dx * dx + dz * dz),
        yaw = Math.atan2(dx, dz);
      const midX = x - dx / 2,
        midZ = z - dz / 2;
      if (state.drifting) {
        this.writeStrip(
          this.skids,
          this.skidCursor,
          midX,
          0.071,
          midZ,
          yaw,
          0.12 + Math.min(0.08, slip * 0.014),
          length + 0.015,
        );
        this.skidCursor = (this.skidCursor + 1) % SKIDS;
        this.skids.visible = true;
        this.skids.instanceMatrix.needsUpdate = true;
      }
      if (kicking) {
        const i = this.ribbonCursor;
        this.ribbonCursor = (i + 1) % RIBBONS;
        if (this.ribbonLife[i] <= 0) this.activeRibbons++;
        this.ribbonLife[i] = RIBBON_LIFE;
        this.ribbonX[i] = midX;
        this.ribbonZ[i] = midZ;
        this.ribbonYaw[i] = yaw;
        this.ribbonLength[i] = length + 0.02;
        this.writeRibbon(i);
        this.ribbons.visible = true;
        this.ribbons.instanceMatrix.needsUpdate = true;
      }
    }
    this.remember(state);
  }

  private remember(state: Readonly<VehicleState>) {
    this.lastX[0] = localX(state, -REAR_CASTER_X, REAR_CASTER_Z);
    this.lastZ[0] = localZ(state, -REAR_CASTER_X, REAR_CASTER_Z);
    this.lastX[1] = localX(state, REAR_CASTER_X, REAR_CASTER_Z);
    this.lastZ[1] = localZ(state, REAR_CASTER_X, REAR_CASTER_Z);
  }

  private fadeRibbons(dt: number) {
    for (let i = 0; i < RIBBONS; i++) {
      if (this.ribbonLife[i] <= 0) continue;
      this.ribbonLife[i] -= dt;
      if (this.ribbonLife[i] > 0) this.writeRibbon(i);
      else {
        this.ribbonLife[i] = 0;
        this.activeRibbons--;
        hideInstance(this.ribbons, i);
      }
    }
    if (this.activeRibbons === 0) this.ribbons.visible = false;
    else this.ribbons.instanceMatrix.needsUpdate = true;
  }

  private writeRibbon(i: number) {
    // The tail narrows to a thread rather than blinking out.
    const life = this.ribbonLife[i] / RIBBON_LIFE;
    this.writeStrip(
      this.ribbons,
      i,
      this.ribbonX[i],
      0.13,
      this.ribbonZ[i],
      this.ribbonYaw[i],
      0.3 * life * (2 - life),
      this.ribbonLength[i],
    );
  }

  private writeStrip(
    mesh: THREE.InstancedMesh,
    index: number,
    x: number,
    y: number,
    z: number,
    yaw: number,
    width: number,
    length: number,
  ) {
    scratchPosition.set(x, y, z);
    scratchRotation.setFromAxisAngle(UP, yaw);
    scratchScale.set(width, 1, length);
    scratchMatrix.compose(scratchPosition, scratchRotation, scratchScale);
    mesh.setMatrixAt(index, scratchMatrix);
  }
}

/* ---------------------------------------------------------------------------
 * Sparks
 * ------------------------------------------------------------------------- */

type Spark = {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  life: number;
  total: number;
  width: number;
  /** Extra length along the flight path; zero keeps a round mote. */
  stretch: number;
  gravity: number;
  drag: number;
};

/** One InstancedMesh of velocity-aligned sparks. Idle pools cost nothing. */
class SparkPool {
  readonly mesh: THREE.InstancedMesh;
  private readonly sparks: Spark[];
  private cursor = 0;
  private active = 0;

  constructor(name: string, capacity: number, tracked?: TrackedResources) {
    const geometry = new THREE.OctahedronGeometry(1, 0);
    const material = new THREE.MeshBasicMaterial({ toneMapped: false });
    tracked?.geo(geometry);
    tracked?.mat(material);
    this.mesh = pooledMesh(geometry, material, capacity);
    this.mesh.instanceColor = new THREE.InstancedBufferAttribute(
      new Float32Array(capacity * 3).fill(1),
      3,
    );
    this.mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    this.mesh.name = name;
    this.mesh.visible = false;
    this.sparks = Array.from({ length: capacity }, () => ({
      x: 0,
      y: 0,
      z: 0,
      vx: 0,
      vy: 0,
      vz: 0,
      life: 0,
      total: 1,
      width: 0,
      stretch: 0,
      gravity: 0,
      drag: 0,
    }));
  }

  get idle() {
    return this.active === 0;
  }

  /** Claims the oldest slot. The caller fills in every field. */
  emit(color: THREE.Color, life: number): Spark {
    const i = this.cursor;
    this.cursor = (i + 1) % this.sparks.length;
    const spark = this.sparks[i];
    if (spark.life <= 0) this.active++;
    spark.life = spark.total = life;
    this.mesh.setColorAt(i, color);
    this.mesh.instanceColor!.needsUpdate = true;
    return spark;
  }

  clear() {
    if (this.active > 0)
      for (let i = 0; i < this.sparks.length; i++) {
        this.sparks[i].life = 0;
        hideInstance(this.mesh, i);
      }
    this.active = this.cursor = 0;
    this.mesh.visible = false;
  }

  update(dt: number) {
    if (this.active === 0 || dt <= 0) return;
    for (let i = 0; i < this.sparks.length; i++) {
      const p = this.sparks[i];
      if (p.life <= 0) continue;
      p.life -= dt;
      if (p.life <= 0) {
        this.active--;
        hideInstance(this.mesh, i);
        continue;
      }
      const drag = Math.exp(-p.drag * dt);
      p.vx *= drag;
      p.vz *= drag;
      p.vy = p.vy * drag - p.gravity * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;
      if (p.y < 0.09) {
        p.y = 0.09;
        p.vy = Math.abs(p.vy) * 0.35;
      }
      const left = p.life / p.total;
      scratchPosition.set(p.x, p.y, p.z);
      scratchDirection.set(p.vx, p.vy, p.vz);
      if (scratchDirection.lengthSq() > 1e-6)
        scratchRotation.setFromUnitVectors(
          FORWARD,
          scratchDirection.normalize(),
        );
      else scratchRotation.identity();
      const width = p.width * Math.sqrt(left);
      scratchScale.set(width, width, width + p.stretch * left);
      scratchMatrix.compose(scratchPosition, scratchRotation, scratchScale);
      this.mesh.setMatrixAt(i, scratchMatrix);
    }
    this.mesh.visible = this.active > 0;
    if (this.active > 0) this.mesh.instanceMatrix.needsUpdate = true;
  }
}

const CYAN = new THREE.Color("#75e8ee");
const GOLD = new THREE.Color("#ffbf55");
const WHITE_GOLD = new THREE.Color("#fff3cf");
const WARM_AIR = new THREE.Color("#ffb765");
const EMISSION_STEP = 1 / 40;

/**
 * Caster sparks that read as a charge meter: cyan needles lengthen while the
 * drift charges, flare gold once it is ready, and burst white-gold on release.
 */
export class DriftSparks {
  private readonly pool: SparkPool;
  private readonly previousCharge = new Float32Array(16);
  private readonly previousTurbo = new Float32Array(16);
  private emission = 0;

  constructor(scene: THREE.Scene) {
    this.pool = new SparkPool("drift-sparks", 192);
    scene.add(this.pool.mesh);
  }

  clear() {
    this.pool.clear();
    this.previousCharge.fill(0);
    this.previousTurbo.fill(0);
    this.emission = 0;
  }

  update(dt: number, states: readonly VehicleState[]) {
    if (states.length === 0) {
      this.pool.clear();
      return;
    }
    if (!(dt > 0)) return;
    this.emission += dt;
    const emit = this.emission > EMISSION_STEP;
    if (emit) this.emission %= EMISSION_STEP;
    for (let i = 0; i < states.length; i++) {
      const s = states[i],
        slot = i & 15;
      const ready = s.driftCharge >= DRIFT_READY_CHARGE,
        kicked = s.driftTurbo > this.previousTurbo[slot] + 0.08,
        flared = ready && this.previousCharge[slot] < DRIFT_READY_CHARGE;
      this.previousCharge[slot] = s.driftCharge;
      this.previousTurbo[slot] = s.driftTurbo;
      if (kicked) this.burst(s, 9, WHITE_GOLD, 3.4, 0.42);
      else if (flared) this.burst(s, 5, GOLD, 2.4, 0.26);
      else if (emit && (s.driftCharge > 0.08 || s.driftTurbo > 0))
        this.trickle(s, ready || s.driftTurbo > 0);
    }
    this.pool.update(dt);
  }

  private trickle(s: VehicleState, hot: boolean) {
    const charge = Math.min(1, s.driftCharge / DRIFT_READY_CHARGE);
    for (let side = -1; side <= 1; side += 2) {
      const p = this.pool.emit(
        hot ? (s.driftTurbo > 0 && random() < 0.5 ? WHITE_GOLD : GOLD) : CYAN,
        hot ? 0.42 : 0.3 + charge * 0.08,
      );
      this.fromCaster(p, s, side, 2, between(0.6, 2));
      p.vy = between(1, 1.9);
      p.width = hot ? 0.04 : 0.028;
      p.stretch = hot ? 0.26 : 0.05 + charge * 0.15;
    }
  }

  private burst(
    s: VehicleState,
    perSide: number,
    color: THREE.Color,
    speed: number,
    stretch: number,
  ) {
    for (let side = -1; side <= 1; side += 2)
      for (let i = 0; i < perSide; i++) {
        const p = this.pool.emit(color, between(0.3, 0.52));
        this.fromCaster(
          p,
          s,
          side,
          speed * between(0.5, 1.2),
          between(0, speed),
        );
        p.vy = between(1, 3.2);
        p.width = 0.042;
        p.stretch = stretch * between(0.6, 1);
      }
  }

  private fromCaster(
    p: Spark,
    s: VehicleState,
    side: number,
    back: number,
    out: number,
  ) {
    const sin = Math.sin(s.yaw),
      cos = Math.cos(s.yaw);
    p.x = localX(s, side * REAR_CASTER_X, REAR_CASTER_Z);
    p.y = 0.14;
    p.z = localZ(s, side * REAR_CASTER_X, REAR_CASTER_Z);
    // Carry some of the trolley's speed, so the plume stays legible at the casters.
    p.vx = s.vx * 0.35 - sin * back + cos * side * out;
    p.vz = s.vz * 0.35 - cos * back - sin * side * out;
    p.gravity = 7;
    p.drag = 1.2;
  }
}

/* ---------------------------------------------------------------------------
 * Race effects
 * ------------------------------------------------------------------------- */

const RINGS = 4;
const CONFETTI = 150;
const WIND = 28;
const CONFETTI_COLORS = {
  worksheet: ["#fff4d8", "#fdeec4", "#f4f1e6"],
  acetate: ["#5fd6d2", "#ff7d72", "#ffc64d", "#8fc96f"],
  cross: ["#ffc233", "#ffd872"],
} as const;

type Ring = { life: number; total: number; from: number; to: number };
type Scrap = {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  life: number;
  size: number;
  spin: number;
  phase: number;
};
type Streak = { x: number; y: number; depth: number; length: number };

/** Player-only presentation effects: four pooled meshes, hidden while idle. */
export class RaceEffects {
  private readonly tracked = new TrackedResources();
  private readonly sparks: SparkPool;
  private readonly ringMesh: THREE.InstancedMesh;
  private readonly ringFade: THREE.InstancedBufferAttribute;
  private readonly rings: Ring[];
  private readonly confettiMesh: THREE.InstancedMesh;
  private readonly confetti: Scrap[];
  private readonly windMesh: THREE.InstancedMesh;
  private readonly windMaterial: THREE.MeshBasicMaterial;
  private readonly wind: Streak[];
  private ringCursor = 0;
  private activeRings = 0;
  private activeConfetti = 0;
  private windLevel = 0;
  private ventEmission = 0;

  constructor(scene: THREE.Scene) {
    this.sparks = new SparkPool("race-sparks", 160, this.tracked);

    // Crisp rim, soft inner band and sixteen compass ticks, flat on the floor.
    const flat: [number, number, number] = [-Math.PI / 2, 0, 0];
    const ringParts: MeshPart[] = [
      {
        geometry: new THREE.RingGeometry(0.76, 0.95, 48),
        color: "#ffffff",
        alpha: 0.24,
        matrix: place(0, 0, 0, flat),
      },
      {
        geometry: new THREE.RingGeometry(0.95, 1, 48),
        color: "#ffffff",
        matrix: place(0, 0, 0, flat),
      },
    ];
    for (let i = 0; i < 16; i++) {
      const angle = (i * Math.PI) / 8;
      ringParts.push({
        geometry: new THREE.PlaneGeometry(1, 1),
        color: "#ffffff",
        matrix: place(Math.sin(angle) * 1.14, 0, Math.cos(angle) * 1.14, [
          0,
          angle,
          0,
        ]).multiply(place(0, 0, 0, flat, [0.028, i % 2 ? 0.1 : 0.2, 1])),
      });
    }
    const ringGeometry = this.tracked.geo(mergeParts(ringParts));
    this.ringFade = addFade(ringGeometry, RINGS);
    this.ringMesh = pooledMesh(
      ringGeometry,
      this.tracked.mat(
        fadeMaterial(
          new THREE.MeshBasicMaterial({
            vertexColors: true,
            transparent: true,
            depthWrite: false,
            toneMapped: false,
          }),
        ),
      ),
      RINGS,
    );
    this.ringMesh.name = "race-burst-rings";
    this.ringMesh.setColorAt(0, WHITE_GOLD);
    this.rings = Array.from({ length: RINGS }, () => ({
      life: 0,
      total: 1,
      from: 1,
      to: 1,
    }));

    this.confettiMesh = this.buildConfetti();
    this.confetti = Array.from({ length: CONFETTI }, () => ({
      x: 0,
      y: 0,
      z: 0,
      vx: 0,
      vy: 0,
      vz: 0,
      life: 0,
      size: 0,
      spin: 0,
      phase: 0,
    }));

    this.windMaterial = this.tracked.mat(
      new THREE.MeshBasicMaterial({
        // Mid-tone air stays visible on dark paving and on cream walls alike.
        color: "#8fc6cc",
        transparent: true,
        opacity: 0,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    this.windMesh = pooledMesh(
      this.tracked.geo(new THREE.BoxGeometry(1, 1, 1)),
      this.windMaterial,
      WIND,
    );
    this.windMesh.name = "race-speed-streaks";
    this.wind = Array.from({ length: WIND }, () => ({
      x: 0,
      y: 0,
      depth: 0,
      length: 1,
    }));

    this.ringMesh.visible = false;
    this.confettiMesh.visible = false;
    this.windMesh.visible = false;
    scene.add(
      this.sparks.mesh,
      this.ringMesh,
      this.confettiMesh,
      this.windMesh,
    );
  }

  /** Three scrap silhouettes share one geometry; `shape` keeps one per instance. */
  private buildConfetti(): THREE.InstancedMesh {
    const box = () => new THREE.BoxGeometry(1, 1, 1);
    const shapes: MeshPart[][] = [
      [
        {
          geometry: new THREE.PlaneGeometry(0.78, 1),
          color: "#ffffff",
        },
        ...[-0.26, 0, 0.26].map((y) => ({
          geometry: box(),
          color: "#7f9fa6",
          matrix: place(0, y, 0, [0, 0, 0], [0.56, 0.035, 0.012]),
        })),
      ],
      [
        {
          geometry: new THREE.PlaneGeometry(0.72, 0.72),
          color: "#ffffff",
          alpha: 0.68,
        },
      ],
      [
        {
          geometry: box(),
          color: "#ffffff",
          matrix: place(0, 0, 0, [0, 0, 0], [0.24, 0.8, 0.05]),
        },
        {
          geometry: box(),
          color: "#ffffff",
          matrix: place(0, 0, 0, [0, 0, 0], [0.8, 0.24, 0.05]),
        },
      ],
    ];
    const geometry = this.tracked.geo(mergeParts(shapes.flat()));
    const partShape = shapes.flatMap((parts, shape) =>
      parts.flatMap((part) => {
        // Every source here is a plane or a box, both quads of two triangles.
        const vertices = part.geometry instanceof THREE.BoxGeometry ? 36 : 6;
        return new Array<number>(vertices).fill(shape);
      }),
    );
    geometry.setAttribute(
      "partShape",
      new THREE.Float32BufferAttribute(partShape, 1),
    );
    const shape = new Float32Array(CONFETTI);
    for (let i = 0; i < CONFETTI; i++)
      shape[i] = i % 6 === 5 ? 2 : i % 2 === 1 ? 1 : 0;
    geometry.setAttribute(
      "shape",
      new THREE.InstancedBufferAttribute(shape, 1),
    );

    const material = this.tracked.mat(
      new THREE.MeshLambertMaterial({
        vertexColors: true,
        transparent: true,
        side: THREE.DoubleSide,
        // Otherwise three draws transparent double-sided batches twice.
        forceSinglePass: true,
      }),
    );
    material.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace(
          "#include <common>",
          `#include <common>
          attribute float partShape;
          attribute float shape;`,
        )
        .replace(
          "#include <begin_vertex>",
          `#include <begin_vertex>
          transformed *= step(abs(partShape - shape), 0.5);`,
        );
      // Its own colour as fill light keeps scraps vivid when they turn away.
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <emissivemap_fragment>",
        `#include <emissivemap_fragment>
        totalEmissiveRadiance += diffuseColor.rgb * 0.5;`,
      );
    };
    material.customProgramCacheKey = () => "overdrive-confetti";

    const mesh = pooledMesh(geometry, material, CONFETTI);
    const color = new THREE.Color();
    for (let i = 0; i < CONFETTI; i++) {
      const palette =
        CONFETTI_COLORS[
          shape[i] === 2 ? "cross" : shape[i] === 1 ? "acetate" : "worksheet"
        ];
      mesh.setColorAt(i, color.set(palette[(i >> 1) % palette.length]));
    }
    mesh.name = "finish-confetti";
    return mesh;
  }

  clear(): void {
    this.sparks.clear();
    for (let i = 0; i < RINGS; i++) {
      this.rings[i].life = 0;
      hideInstance(this.ringMesh, i);
    }
    if (this.activeConfetti > 0)
      for (let i = 0; i < CONFETTI; i++) {
        this.confetti[i].life = 0;
        hideInstance(this.confettiMesh, i);
      }
    this.activeRings = this.activeConfetti = this.ringCursor = 0;
    this.windLevel = this.ventEmission = 0;
    this.ringMesh.visible = false;
    this.confettiMesh.visible = false;
    this.windMesh.visible = false;
  }

  cue(kind: PresentationCue, frame: PresentationFrame): void {
    const s = frame.state,
      amount = frame.reducedMotion ? 0.5 : 1;
    switch (kind) {
      case "drift-ready":
        this.ring(GOLD, 0.7, 1.5, 0.34);
        this.radial(s, Math.round(12 * amount), GOLD, 3.2, 0.2);
        break;
      case "kick":
        this.ring(WHITE_GOLD, 0.75, 2.7, 0.46);
        if (!frame.reducedMotion) this.ring(GOLD, 0.5, 1.9, 0.38);
        this.radial(s, Math.round(26 * amount), WHITE_GOLD, 5.6, 0.42);
        break;
      case "boost-start":
        for (let i = 0; i < 12 * amount; i++) this.mote(s, 1.7);
        break;
      case "impact":
        this.impact(s, amount);
        break;
      case "finish":
        this.celebrate(s, Math.round(CONFETTI * amount));
        break;
      // Laps and recoveries are announced by the HUD and audio alone.
      case "lap":
      case "recover":
        break;
    }
  }

  update(frame: PresentationFrame, camera: THREE.Camera): void {
    if (frame.mode === "menu") {
      this.clear();
      return;
    }
    if (frame.mode === "paused" || !(frame.dt > 0)) return;
    const dt = Math.min(frame.dt, 0.05);
    const driving = frame.mode === "race" || frame.mode === "tour";
    if (driving && (frame.boosting || frame.itemTurbo)) {
      this.ventEmission += dt * (frame.reducedMotion ? 18 : 44);
      for (; this.ventEmission >= 1; this.ventEmission--)
        this.mote(frame.state, 1);
    } else this.ventEmission = 0;
    this.sparks.update(dt);
    if (this.activeRings > 0) this.updateRings(dt, frame.state);
    if (this.activeConfetti > 0) this.updateConfetti(dt);
    this.updateWind(dt, frame, camera, driving);
  }

  dispose(): void {
    for (const mesh of [
      this.sparks.mesh,
      this.ringMesh,
      this.confettiMesh,
      this.windMesh,
    ]) {
      mesh.removeFromParent();
      mesh.dispose();
    }
    this.tracked.dispose();
  }

  private ring(color: THREE.Color, from: number, to: number, life: number) {
    const i = this.ringCursor;
    this.ringCursor = (i + 1) % RINGS;
    const ring = this.rings[i];
    if (ring.life <= 0) this.activeRings++;
    ring.life = ring.total = life;
    ring.from = from;
    ring.to = to;
    this.ringMesh.setColorAt(i, color);
    this.ringMesh.instanceColor!.needsUpdate = true;
  }

  private radial(
    s: Readonly<VehicleState>,
    count: number,
    color: THREE.Color,
    speed: number,
    stretch: number,
  ) {
    for (let i = 0; i < count; i++) {
      const angle = ((i + random() * 0.5) / count) * Math.PI * 2;
      const p = this.sparks.emit(color, between(0.26, 0.42));
      const reach = speed * between(0.75, 1.1);
      p.x = s.x + Math.sin(angle) * 0.6;
      p.y = 0.2;
      p.z = s.z + Math.cos(angle) * 0.6;
      p.vx = s.vx * 0.85 + Math.sin(angle) * reach;
      p.vy = between(0.6, 1.8);
      p.vz = s.vz * 0.85 + Math.cos(angle) * reach;
      p.width = 0.036;
      p.stretch = stretch;
      p.gravity = 5;
      p.drag = 1.5;
    }
  }

  /** Warm air leaving the slotted vents on either side of the projector body. */
  private mote(s: Readonly<VehicleState>, force: number) {
    const side = random() < 0.5 ? -1 : 1;
    const z = between(-0.36, 0.31);
    const out = between(0.7, 1.4) * force;
    const p = this.sparks.emit(
      random() < 0.3 ? WHITE_GOLD : WARM_AIR,
      between(0.4, 0.75),
    );
    p.x = localX(s, side * 0.56, z);
    p.y = 1.05 + between(-0.05, 0.07);
    p.z = localZ(s, side * 0.56, z);
    p.vx = s.vx * 0.82 + Math.cos(s.yaw) * side * out;
    p.vy = between(0.6, 1.4) * force;
    p.vz = s.vz * 0.82 - Math.sin(s.yaw) * side * out;
    p.width = between(0.026, 0.05);
    p.stretch = 0.09;
    p.gravity = -1.6;
    p.drag = 1.1;
  }

  private impact(s: Readonly<VehicleState>, amount: number) {
    // After the bounce the trolley moves away from what it struck.
    const speed = Math.hypot(s.vx, s.vz);
    const awayX = speed > 0.2 ? s.vx / speed : -Math.sin(s.yaw),
      awayZ = speed > 0.2 ? s.vz / speed : -Math.cos(s.yaw);
    const count = Math.round((8 + Math.min(1, s.collision) * 12) * amount);
    for (let i = 0; i < count; i++) {
      const p = this.sparks.emit(i % 3 ? GOLD : WHITE_GOLD, between(0.2, 0.38));
      // Fan sideways and up, clear of the trolley that hides the contact point.
      const spread = between(2, 6.5) * (i % 2 ? 1 : -1),
        kick = between(0.2, 1.6);
      p.x = s.x - awayX * 0.66;
      p.y = between(0.4, 1.1);
      p.z = s.z - awayZ * 0.66;
      p.vx = s.vx * 0.5 + awayX * kick + awayZ * spread;
      p.vy = between(0.6, 4.4);
      p.vz = s.vz * 0.5 + awayZ * kick - awayX * spread;
      p.width = 0.042;
      p.stretch = 0.26;
      p.gravity = 9;
      p.drag = 2.5;
    }
  }

  /** Two cannons beside the trolley fold inwards over it. */
  private celebrate(s: Readonly<VehicleState>, count: number) {
    for (let i = 0; i < CONFETTI; i++) {
      const p = this.confetti[i];
      if (i >= count) {
        p.life = 0;
        hideInstance(this.confettiMesh, i);
        continue;
      }
      const side = i % 4 < 2 ? -1 : 1;
      const across = -side * between(-0.6, 2.6),
        ahead = between(-1.4, 2.6);
      p.x = localX(s, side * 2.3, 1.6);
      p.y = between(0.3, 0.9);
      p.z = localZ(s, side * 2.3, 1.6);
      p.vx = s.vx * 0.55 + Math.cos(s.yaw) * across + Math.sin(s.yaw) * ahead;
      p.vy = between(4.6, 8.8);
      p.vz = s.vz * 0.55 - Math.sin(s.yaw) * across + Math.cos(s.yaw) * ahead;
      p.life = between(3.6, 5.2);
      p.size = between(0.17, 0.27);
      p.spin = between(2.5, 6.5) * (random() < 0.5 ? -1 : 1);
      p.phase = random() * Math.PI * 2;
    }
    this.activeConfetti = count;
  }

  private updateRings(dt: number, s: Readonly<VehicleState>) {
    for (let i = 0; i < RINGS; i++) {
      const ring = this.rings[i];
      if (ring.life <= 0) continue;
      ring.life -= dt;
      if (ring.life <= 0) {
        this.activeRings--;
        hideInstance(this.ringMesh, i);
        continue;
      }
      const t = 1 - ring.life / ring.total,
        eased = 1 - (1 - t) ** 3;
      const size = ring.from + (ring.to - ring.from) * eased;
      scratchPosition.set(s.x, 0.125 + i * 0.004, s.z);
      scratchRotation.setFromAxisAngle(UP, s.yaw);
      scratchScale.set(size, 1, size);
      scratchMatrix.compose(scratchPosition, scratchRotation, scratchScale);
      this.ringMesh.setMatrixAt(i, scratchMatrix);
      this.ringFade.setX(i, Math.min(1, (1 - t) * 1.7));
    }
    this.ringMesh.visible = this.activeRings > 0;
    if (this.activeRings === 0) return;
    this.ringMesh.instanceMatrix.needsUpdate = true;
    this.ringFade.needsUpdate = true;
  }

  private updateConfetti(dt: number) {
    const drag = Math.exp(-1.15 * dt);
    for (let i = 0; i < CONFETTI; i++) {
      const p = this.confetti[i];
      if (p.life <= 0) continue;
      p.life -= dt;
      if (p.life <= 0) {
        this.activeConfetti--;
        hideInstance(this.confettiMesh, i);
        continue;
      }
      if (p.y > 0.13) {
        p.phase += Math.abs(p.spin) * dt;
        p.vx *= drag;
        p.vz *= drag;
        // Paper reaches a gentle terminal speed instead of dropping like a stone.
        p.vy = Math.max(-1.35, p.vy * drag - 6.4 * dt);
        const sway = p.vy < 0 ? Math.sin(p.phase) * 0.9 : 0;
        p.x += (p.vx + sway) * dt;
        p.z += (p.vz + Math.cos(p.phase * 0.7) * sway * 0.6) * dt;
        p.y = Math.max(0.13, p.y + p.vy * dt);
        scratchEuler.set(
          -Math.PI / 2 + Math.sin(p.phase) * 1.2,
          Math.cos(p.phase * 0.8) * 0.7,
          p.phase * 0.55 * Math.sign(p.spin),
        );
      } else
        scratchEuler.set(-Math.PI / 2, 0, p.phase * 0.55 * Math.sign(p.spin));
      scratchPosition.set(p.x, p.y + (i % 8) * 0.002, p.z);
      scratchRotation.setFromEuler(scratchEuler);
      scratchScale.setScalar(p.size * Math.min(1, p.life * 2.5));
      scratchMatrix.compose(scratchPosition, scratchRotation, scratchScale);
      this.confettiMesh.setMatrixAt(i, scratchMatrix);
    }
    this.confettiMesh.visible = this.activeConfetti > 0;
    if (this.activeConfetti > 0)
      this.confettiMesh.instanceMatrix.needsUpdate = true;
  }

  private updateWind(
    dt: number,
    frame: PresentationFrame,
    camera: THREE.Camera,
    driving: boolean,
  ) {
    const speed = Math.abs(frame.state.speed),
      surging = frame.boosting || frame.itemTurbo || frame.state.driftTurbo > 0;
    const allowed = driving && !frame.reducedMotion && frame.cameraMode !== 1;
    if (!allowed) this.windLevel = 0;
    else {
      const target =
        speed > 14 || surging
          ? Math.min(
              1,
              THREE.MathUtils.clamp((speed - 14) / 14, 0, 0.5) +
                (surging ? 0.5 : 0),
            )
          : 0;
      this.windLevel += (target - this.windLevel) * (1 - Math.exp(-dt * 6));
      if (target === 0 && this.windLevel < 0.02) this.windLevel = 0;
    }
    if (this.windLevel === 0) {
      this.windMesh.visible = false;
      return;
    }
    // A fresh gust starts staggered in depth, not as one wall of streaks.
    const starting = !this.windMesh.visible;
    const projection = camera.projectionMatrix.elements;
    const rush = (speed + 10) * dt;
    for (let i = 0; i < WIND; i++) {
      const streak = this.wind[i];
      streak.depth -= rush;
      // Recycle on leaving the view, not on reaching the camera: a streak spends
      // most of its flight off screen otherwise.
      const offAxis = Math.abs(streak.x) * projection[0];
      if (starting || streak.depth < 0.8 || offAxis > streak.depth * 1.25) {
        streak.depth = between(5, 16);
        // Born in the outer third of the view. Perspective only carries a
        // streak further out, so the driving corridor always stays clear.
        const edge = between(0.64, 0.95) * (i % 2 ? 1 : -1);
        streak.x = (edge * streak.depth) / projection[0];
        streak.y = (between(-0.35, 0.9) * streak.depth) / projection[5];
        streak.length = between(0.9, 2);
      }
      const width = 0.022 * Math.min(1, streak.depth / 5);
      scratchPosition.set(streak.x, streak.y, -streak.depth);
      scratchRotation.identity();
      scratchScale.set(width, width, streak.length);
      scratchMatrix.compose(scratchPosition, scratchRotation, scratchScale);
      this.windMesh.setMatrixAt(i, scratchMatrix);
    }
    this.windMesh.position.copy(camera.position);
    this.windMesh.quaternion.copy(camera.quaternion);
    this.windMaterial.opacity = 0.62 * this.windLevel;
    this.windMesh.visible = true;
    this.windMesh.instanceMatrix.needsUpdate = true;
  }
}
