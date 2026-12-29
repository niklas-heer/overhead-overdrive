import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import type { VehicleState } from "./physics";

const stickColors = (color: string) => ({
  skin: color,
  hair: color,
  top: color,
  accent: color,
  bottom: color,
  shoes: color,
});
export const RIDERS = [
  {
    name: "The Doodler",
    tag: "DRAWN TO SPEED",
    description:
      "An orange doodle with a big grin, bold lines and a habit of coloring outside the racing line.",
    colors: stickColors("#f28a4b"),
  },
  {
    name: "Lab Partner",
    tag: "A BRIGHT LITTLE EXPERIMENT",
    description:
      "A mint-green stick figure testing the scientific limits of a very wobbly trolley.",
    colors: stickColors("#54cbb8"),
  },
  {
    name: "Lunch Break",
    tag: "ONE MORE LAP",
    description:
      "A sunny yellow scribble who heard the bell and took the scenic route.",
    colors: stickColors("#f1c947"),
  },
  {
    name: "Night Shift",
    tag: "AFTER THE LAST BELL",
    description:
      "A lilac doodle with quiet confidence and a mischievous little victory wave.",
    colors: stickColors("#a18add"),
  },
] as const;
export type RiderProfile = (typeof RIDERS)[number];
export type RiderAnimationOptions = {
  idle: boolean;
  stun: number;
  turbo: boolean;
  celebrating: boolean;
  /** Boost is burning right now; implied by `turbo` when omitted. */
  boosting?: boolean;
  overheated?: boolean;
  /** A caster kick fired this frame; also detected from `driftTurbo`. */
  kick?: boolean;
};
export type RiderRig = {
  group: THREE.Group;
  profile: RiderProfile;
  hands: readonly [THREE.Mesh, THREE.Mesh];
  feet: readonly [THREE.Group, THREE.Group];
  dispose(): void;
};
type Limb = {
  upper: THREE.Mesh;
  lower: THREE.Mesh;
  joint: THREE.Mesh;
  upperLength: number;
  lowerLength: number;
  pole: THREE.Vector3;
};
type DynamicBatch = {
  batch: THREE.InstancedMesh;
  sources: THREE.Mesh[];
  /** The articulated part carrying each source; null when it sits on the group. */
  owners: (THREE.Object3D | null)[];
};
type InternalRig = RiderRig & {
  torso: THREE.Group;
  head: THREE.Group;
  arms: Limb[];
  legs: Limb[];
  shoulders: THREE.Vector3[];
  hips: THREE.Vector3[];
  shoeAnchors: THREE.Vector3[];
  lean: number;
  crouch: number;
  nod: number;
  look: number;
  cheer: number;
  kick: number;
  previousTurbo: number;
  disposed: boolean;
  dynamicBatches: DynamicBatch[];
};
const rigs = new WeakMap<THREE.Group, InternalRig>();
const UP = new THREE.Vector3(0, 1, 0);
const normalInput = (n: number, fallback = 0) =>
  Number.isFinite(n) ? n : fallback;
const clamp = THREE.MathUtils.clamp;

const INK = new THREE.Color("#26383d"),
  STEEL = new THREE.Color("#8e9b98");

/** Paints every vertex one colour, so parts of a merged mesh share a material. */
function tint(geometry: THREE.BufferGeometry, color: THREE.Color) {
  const count = geometry.attributes.position.count,
    colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) color.toArray(colors, i * 3);
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  return geometry;
}
function merge(parts: THREE.BufferGeometry[]) {
  const merged = mergeGeometries(parts);
  for (const part of parts) part.dispose();
  return merged;
}

/** Tessellated once and kept for the whole session; riders never dispose these. */
let templates: {
  sphere: THREE.BufferGeometry;
  capsule: THREE.BufferGeometry;
  face: THREE.BufferGeometry;
  decks: Map<string, THREE.BufferGeometry>;
} | null = null;
function getTemplates() {
  if (templates) return templates;
  const eyes = [-1, 1].map((side) =>
    new THREE.SphereGeometry(1, 6, 5)
      .scale(0.021, 0.026, 0.011)
      .translate(side * 0.067, 0.041, 0.189),
  );
  const smile = new THREE.TorusGeometry(0.051, 0.008, 4, 10, Math.PI)
    .rotateZ(Math.PI)
    .translate(0, -0.042, 0.2);
  templates = {
    sphere: new THREE.SphereGeometry(1, 10, 8),
    capsule: new THREE.CapsuleGeometry(1, 1, 2, 6),
    face: merge([...eyes, smile]),
    decks: new Map(),
  };
  return templates;
}
/** Rear footboard: steel tray, grip mat, two braces and team-coloured rails. */
function getDeck(color: string) {
  const { decks } = getTemplates();
  let deck = decks.get(color);
  if (!deck) {
    const team = new THREE.Color(color);
    const box = (
      x: number,
      y: number,
      z: number,
      w: number,
      h: number,
      d: number,
      paint: THREE.Color,
    ) => tint(new THREE.BoxGeometry(w, h, d).translate(x, y, z), paint);
    const parts = [
      box(0, 0.385, -0.96, 0.92, 0.085, 0.76, STEEL),
      box(0, 0.434, -1.02, 0.8, 0.014, 0.56, INK),
    ];
    for (const side of [-1, 1])
      parts.push(
        box(side * 0.32, 0.355, -0.71, 0.065, 0.11, 0.65, STEEL),
        box(side * 0.38, 0.452, -1.02, 0.035, 0.012, 0.47, team),
      );
    deck = merge(parts);
    decks.set(color, deck);
  }
  return deck;
}
/**
 * A disposable view of a template. It reuses the template's vertex arrays, so
 * nothing is tessellated or copied per rider, but has its own GPU handles, so
 * disposing one rider can never pull buffers out from under another.
 */
function share(template: THREE.BufferGeometry) {
  const view = new THREE.BufferGeometry();
  // Keep the original type name; Three declares it read-only.
  Object.assign(view, { type: template.type });
  for (const [name, attribute] of Object.entries(template.attributes))
    view.setAttribute(
      name,
      new THREE.BufferAttribute(
        attribute.array,
        attribute.itemSize,
        attribute.normalized,
      ),
    );
  if (template.index)
    view.setIndex(new THREE.BufferAttribute(template.index.array, 1));
  if (!template.boundingSphere) template.computeBoundingSphere();
  view.boundingSphere = template.boundingSphere!.clone();
  return view;
}

/** Adds a cheerful, single-color 3D stick figure to the trolley's rear deck. */
export function attachRider(projector: THREE.Group, style = 0): RiderRig {
  rigs.get(projector)?.dispose();
  const index =
    ((Math.trunc(normalInput(style)) % RIDERS.length) + RIDERS.length) %
    RIDERS.length;
  const profile = RIDERS[index],
    parent = projector.getObjectByName("body") ?? projector;
  const group = new THREE.Group();
  group.name = "rider";
  parent.add(group);
  const shared = getTemplates();
  const sphere = share(shared.sphere),
    capsule = share(shared.capsule),
    faceGeometry = share(shared.face),
    deckGeometry = share(getDeck(profile.colors.accent));
  const color = new THREE.MeshStandardMaterial({
    color: profile.colors.top,
    roughness: 0.8,
  });
  const ink = new THREE.MeshStandardMaterial({ color: INK, roughness: 0.88 });
  const deckMaterial = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.6,
    metalness: 0.2,
  });
  const resources = [
    sphere,
    capsule,
    faceGeometry,
    deckGeometry,
    color,
    ink,
    deckMaterial,
  ];
  const sources: THREE.Mesh[] = [];
  /** An invisible rig endpoint; the instanced batches draw its shape. */
  function part(
    geometry: THREE.BufferGeometry,
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    owner: THREE.Object3D = group,
  ) {
    const m = new THREE.Mesh(geometry, color);
    m.name = "rider-detail";
    m.position.set(x, y, z);
    m.scale.set(sx, sy, sz);
    m.visible = false;
    owner.add(m);
    sources.push(m);
    return m;
  }
  // The familiar deck stays physically connected to the trolley's lower shelf.
  const deck = new THREE.Mesh(deckGeometry, deckMaterial);
  deck.name = "rider-deck";
  deck.castShadow = true;
  deck.receiveShadow = true;
  group.add(deck);
  const torso = new THREE.Group();
  torso.name = "rider-torso";
  group.add(torso);
  // Overlapping ellipsoids make the torso, so it joins the sphere batch.
  part(sphere, 0, 0.25, 0, 0.084, 0.2, 0.08, torso);
  part(sphere, 0, 0.175, 0, 0.083, 0.2, 0.08, torso);
  part(sphere, 0, 0.1, 0, 0.082, 0.19, 0.079, torso);
  const head = new THREE.Group();
  head.name = "rider-head";
  head.position.set(0, 0.635, 0);
  torso.add(head);
  // A pure round head and three black marks: no skin, hair, clothes or floating face textures.
  part(sphere, 0, 0, 0, 0.204, 0.204, 0.204, head);
  // Too small to cast a readable shadow.
  const face = new THREE.Mesh(faceGeometry, ink);
  face.name = "rider-face";
  head.add(face);
  const hands: THREE.Mesh[] = [],
    feet: THREE.Group[] = [],
    arms: Limb[] = [],
    legs: Limb[] = [],
    shoulders: THREE.Vector3[] = [],
    hips: THREE.Vector3[] = [],
    shoeAnchors: THREE.Vector3[] = [];
  function limb(
    radius: number,
    upperLength: number,
    lowerLength: number,
    pole: THREE.Vector3,
  ): Limb {
    return {
      upper: part(capsule, 0, 0, 0, radius, 1, radius),
      lower: part(capsule, 0, 0, 0, radius * 0.92, 1, radius * 0.92),
      joint: part(sphere, 0, 0, 0, radius, radius, radius),
      upperLength,
      lowerLength,
      pole,
    };
  }
  for (const side of [-1, 1]) {
    shoulders.push(new THREE.Vector3(side * 0.06, 0.355, 0));
    hips.push(new THREE.Vector3(side * 0.06, -0.045, 0));
    arms.push(
      limb(0.046, 0.33, 0.32, new THREE.Vector3(side * 0.9, -0.25, -0.4)),
    );
    legs.push(limb(0.051, 0.31, 0.31, new THREE.Vector3(side * 0.13, 0, 1)));
    const sideName = side < 0 ? "left" : "right";
    for (const [kind, chain] of [
      ["arm", arms.at(-1)!],
      ["leg", legs.at(-1)!],
    ] as const) {
      chain.upper.name = `rider-${kind}-${sideName}-upper`;
      chain.lower.name = `rider-${kind}-${sideName}-lower`;
      chain.joint.name = `rider-${kind}-${sideName}-joint`;
    }
    const hand = part(sphere, side * 0.34, 1.23, -0.66, 0.053, 0.053, 0.057);
    hand.name = `rider-hand-${sideName}`;
    hands.push(hand);
    const foot = new THREE.Group();
    foot.name = `rider-foot-${sideName}`;
    foot.position.set(side * 0.205, 0.485, -1.035);
    group.add(foot);
    part(sphere, 0, 0, 0.01, 0.065, 0.055, 0.11, foot);
    feet.push(foot);
    shoeAnchors.push(new THREE.Vector3(side * 0.205, 0.535, -1.07));
  }
  const bones = [...arms, ...legs].flatMap((chain) => [
    chain.upper,
    chain.lower,
  ]);
  const balls = sources.filter((source) => source.geometry === sphere);
  const dynamicBatches = [bones, balls].map((list): DynamicBatch => {
    const batch = new THREE.InstancedMesh(list[0].geometry, color, list.length);
    batch.name = "rider-articulated-lines";
    batch.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    batch.castShadow = true;
    batch.receiveShadow = true;
    // Covers every pose, including the finish wave, so offscreen rivals cull.
    batch.boundingSphere = new THREE.Sphere(
      new THREE.Vector3(0, 1.1, -0.8),
      2.2,
    );
    batch.frustumCulled = true;
    group.add(batch);
    return {
      batch,
      sources: list,
      owners: list.map((m) => (m.parent === group ? null : m.parent)),
    };
  });
  const rig: InternalRig = {
    group,
    profile,
    torso,
    head,
    arms,
    legs,
    shoulders,
    hips,
    shoeAnchors,
    hands: hands as [THREE.Mesh, THREE.Mesh],
    feet: feet as [THREE.Group, THREE.Group],
    lean: 0,
    crouch: 0,
    nod: 0,
    look: 0,
    cheer: 0,
    kick: 0,
    previousTurbo: 0,
    disposed: false,
    dynamicBatches,
    dispose() {
      if (rig.disposed) return;
      rig.disposed = true;
      group.removeFromParent();
      for (const { batch } of dynamicBatches) batch.dispose();
      for (const resource of resources) resource.dispose();
      if (rigs.get(projector) === rig) rigs.delete(projector);
    },
  };
  rigs.set(projector, rig);
  pose(rig, 0, false);
  return rig;
}

/** Removes the projector's rider, if it has one. Safe to call repeatedly. */
export function disposeRider(projector: THREE.Group): void {
  rigs.get(projector)?.dispose();
}

const boneDirection = new THREE.Vector3(),
  poleNormal = new THREE.Vector3(),
  jointPoint = new THREE.Vector3(),
  startPoint = new THREE.Vector3(),
  endPoint = new THREE.Vector3(),
  cheerTarget = new THREE.Vector3(),
  ownerMatrix = new THREE.Matrix4(),
  instanceMatrix = new THREE.Matrix4();
function segment(mesh: THREE.Mesh, start: THREE.Vector3, end: THREE.Vector3) {
  boneDirection.subVectors(end, start);
  const length = boneDirection.length();
  mesh.position.copy(start).add(end).multiplyScalar(0.5);
  mesh.scale.y = length / 3;
  if (length > 1e-7)
    mesh.quaternion.setFromUnitVectors(UP, boneDirection.divideScalar(length));
}
/** Law-of-cosines two-bone solve in trolley-local coordinates; endpoints never drift with torso lean. */
function solve(limb: Limb, start: THREE.Vector3, end: THREE.Vector3) {
  boneDirection.subVectors(end, start);
  const actualDistance = boneDirection.length();
  if (actualDistance < 1e-7) boneDirection.copy(UP);
  else boneDirection.divideScalar(actualDistance);
  const distance = clamp(
    actualDistance,
    1e-5,
    limb.upperLength + limb.lowerLength - 1e-5,
  );
  const along =
    (limb.upperLength ** 2 - limb.lowerLength ** 2 + distance ** 2) /
    (2 * distance);
  const height = Math.sqrt(Math.max(0, limb.upperLength ** 2 - along ** 2));
  poleNormal
    .copy(limb.pole)
    .addScaledVector(boneDirection, -limb.pole.dot(boneDirection));
  if (poleNormal.lengthSq() < 1e-7) poleNormal.set(1, 0, 0);
  poleNormal.normalize();
  jointPoint
    .copy(start)
    .addScaledVector(boneDirection, along)
    .addScaledVector(poleNormal, height);
  limb.joint.position.copy(jointPoint);
  segment(limb.upper, start, jointPoint);
  segment(limb.lower, jointPoint, end);
}
function pose(rig: InternalRig, time: number, idle: boolean) {
  const breathe = idle
    ? Math.sin(time * 1.8) * 0.013
    : Math.sin(time * 2.3) * 0.005;
  // Finish celebration: a small bounce, a shoulder sway and a wide wave.
  const beat = rig.cheer * Math.sin(time * 9),
    bounce = rig.cheer * Math.abs(Math.sin(time * 4.5)) * 0.045;
  const tuck = rig.crouch;
  rig.torso.position.set(
    -rig.lean * 0.17,
    1.12 - tuck * 0.17 - rig.kick * 0.03 + bounce + breathe,
    -1.055 + tuck * 0.1 - rig.kick * 0.05,
  );
  // Positive X pitches the chest over the handle; the kick throws it back.
  rig.torso.rotation.set(
    tuck * 0.3 - rig.kick * 0.2,
    rig.look * 0.22,
    rig.lean * 0.42 + beat * 0.07,
  );
  rig.torso.updateMatrix();
  // Cancel most of the forward pitch so the rider keeps looking down the road.
  rig.head.rotation.set(
    rig.nod - tuck * 0.22,
    rig.look,
    -rig.lean * 0.3 - beat * 0.1,
  );
  rig.head.updateMatrix();
  for (let i = 0; i < 2; i++) {
    startPoint.copy(rig.shoulders[i]).applyMatrix4(rig.torso.matrix);
    endPoint.set(i === 0 ? -0.34 : 0.34, 1.23, -0.66);
    if (i === 1 && rig.cheer > 0) {
      const wave = Math.sin(time * 9);
      cheerTarget.set(
        0.44 + wave * 0.15,
        2 - Math.abs(wave) * 0.045 + bounce,
        -0.99,
      );
      endPoint.lerp(cheerTarget, rig.cheer);
    }
    rig.hands[i].position.copy(endPoint);
    rig.hands[i].rotation.set(
      0,
      0,
      i === 1 ? -rig.cheer * 0.4 - beat * 0.35 : 0,
    );
    solve(rig.arms[i], startPoint, endPoint);
    startPoint.copy(rig.hips[i]).applyMatrix4(rig.torso.matrix);
    solve(rig.legs[i], startPoint, rig.shoeAnchors[i]);
  }
  for (const { batch, sources, owners } of rig.dynamicBatches) {
    for (let i = 0; i < sources.length; i++) {
      const source = sources[i],
        owner = owners[i];
      source.updateMatrix();
      if (!owner) {
        batch.setMatrixAt(i, source.matrix);
        continue;
      }
      if (owner === rig.head)
        ownerMatrix.multiplyMatrices(rig.torso.matrix, rig.head.matrix);
      else {
        owner.updateMatrix();
        ownerMatrix.copy(owner.matrix);
      }
      batch.setMatrixAt(
        i,
        instanceMatrix.multiplyMatrices(ownerMatrix, source.matrix),
      );
    }
    batch.instanceMatrix.needsUpdate = true;
  }
}

/** Purely visual animation. A zero/invalid dt leaves every joint untouched (including paused races). */
export function animateRider(
  projector: THREE.Group,
  state: Readonly<VehicleState>,
  dt: number,
  time: number,
  options: RiderAnimationOptions,
) {
  const rig = rigs.get(projector);
  if (!rig || rig.disposed || !Number.isFinite(dt) || dt <= 0) return;
  const step = Math.min(dt, 0.06),
    follow = 1 - Math.exp(-step * 10),
    // Cornering reads as a reaction, so it leads the slower crouch.
    snap = 1 - Math.exp(-step * 15),
    clock = normalInput(time),
    speed = Math.abs(normalInput(state.speed)),
    yawRate = normalInput(state.yawRate);
  const lean = clamp(
    yawRate * 0.26 + normalInput(state.roll) * 0.7,
    -0.68,
    0.68,
  );
  const brace =
    options.stun > 0 ? 1 : clamp(normalInput(state.collision) * 0.8, 0, 1);
  // The kick arrives as a jump in drift turbo and fades over about 0.3 s.
  const turbo = normalInput(state.driftTurbo);
  if (options.kick || turbo > rig.previousTurbo + 0.08) rig.kick = 1;
  else rig.kick *= Math.exp(-step * 9);
  if (rig.kick < 1e-3) rig.kick = 0;
  rig.previousTurbo = turbo;
  const boosting = options.boosting || options.turbo;
  const charge = clamp(normalInput(state.driftCharge), 0, 1);
  // Overheating slumps the rider out of the racing tuck.
  const crouch =
    speed / 40 +
    (boosting ? 0.45 : 0) +
    charge * 0.2 +
    brace * 0.25 -
    (options.overheated ? 0.15 : 0);
  rig.lean = THREE.MathUtils.lerp(rig.lean, lean, snap);
  rig.crouch = THREE.MathUtils.lerp(rig.crouch, clamp(crouch, 0, 1), follow);
  rig.nod = THREE.MathUtils.lerp(
    rig.nod,
    brace * 0.2 +
      (boosting ? 0.06 : 0) +
      (options.overheated ? 0.14 : 0) +
      (options.celebrating ? Math.sin(clock * 9) * 0.09 : 0),
    follow,
  );
  // Look through the corner, and peek further while a drift is charging.
  rig.look = THREE.MathUtils.lerp(
    rig.look,
    clamp(yawRate * (0.44 + charge * 0.16), -0.62, 0.62) +
      (options.idle
        ? Math.sin(clock * 0.7) * 0.2 + Math.sin(clock * 1.9) * 0.05
        : 0),
    snap,
  );
  // Only a finished-race celebration releases the right hand; normal driving stays firmly attached.
  rig.cheer = options.celebrating
    ? THREE.MathUtils.lerp(rig.cheer, 1, follow)
    : 0;
  pose(rig, clock, options.idle);
}
