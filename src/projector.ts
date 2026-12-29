import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { getContactShadowTexture } from "./render-kit.ts";
import { disposeRider } from "./rider.ts";

export type ProjectorOptions = { ghost?: boolean; trackId?: string };

/** Live optical parts. `animateProjector()` drives these without allocating. */
export type ProjectorOptics = {
  /** Fresnel platen. */
  glassMat: THREE.MeshStandardMaterial;
  /** Halogen lens, lamp slot and indicator eyes on the pivoting head. */
  lampMat: THREE.MeshStandardMaterial;
  /** Chassis material; its emissive channel is masked to the vent slits. */
  ventMat: THREE.MeshStandardMaterial;
  upBeamMat: THREE.MeshBasicMaterial;
  fwdBeamMat: THREE.MeshBasicMaterial;
  upBeam: THREE.Mesh;
  fwdBeam: THREE.Mesh;
  accentMat: THREE.MeshStandardMaterial;
  slideMesh: THREE.Mesh;
  contactShadow: THREE.Mesh;
};

type ProjectorInstance = {
  materials: THREE.Material[];
  skeleton: THREE.Skeleton;
  trackId: string;
  raceNumber: number;
  disposed: boolean;
};
const instances = new WeakMap<THREE.Group, ProjectorInstance>();

const DEFAULT_TRACK = "atrium";
const GHOST_OPACITY = 0.28;

// ---------------------------------------------------------------------------
// Rig layout. Every moving part is a named group used as a skeleton joint, so
// one skinned draw can carry the trolley, mast, head, casters and wheels.
// ---------------------------------------------------------------------------
const JOINT = { root: 0, body: 1, mast: 2, head: 3, caster: 4, wheel: 8 };
const MAST_Y = 1.19,
  MAST_Z = -0.47,
  HEAD_Y = 1.2,
  HEAD_Z = 0.35;
const CASTERS = [
  [-0.43, -0.51],
  [-0.43, 0.51],
  [0.43, -0.51],
  [0.43, 0.51],
] as const;
const PLATEN = { y: 1.387, z: 0.05, width: 0.74, depth: 0.77 };

function createJoints(root: THREE.Group) {
  const group = (
    name: string,
    parent: THREE.Object3D,
    x: number,
    y: number,
    z: number,
  ) => {
    const g = new THREE.Group();
    g.name = name;
    g.position.set(x, y, z);
    parent.add(g);
    return g;
  };
  const body = group("body", root, 0, 0, 0);
  const mast = group("mast", body, 0, MAST_Y, MAST_Z);
  const head = group("projector-head", mast, 0, HEAD_Y, HEAD_Z);
  const casters = CASTERS.map(([x, z]) => group("caster", root, x, 0.13, z));
  const wheels = casters.map((caster) => {
    const wheel = group("wheel", caster, 0, 0, 0);
    // Lay the axle sideways after the spin, so rotation.y really is rolling.
    wheel.rotation.set(0, 0, -Math.PI / 2, "ZYX");
    return wheel;
  });
  return {
    body,
    mast,
    head,
    joints: [root, body, mast, head, ...casters, ...wheels],
  };
}

// ---------------------------------------------------------------------------
// Shared geometry. Built once, reused by every racer and ghost.
// ---------------------------------------------------------------------------
/** Texel columns in the 4×1 surface-finish lookup. */
const FINISH = { plastic: 0, rubber: 1, metal: 2, vent: 3 };
const PAINT = {
  cream: new THREE.Color("#e8dfc8"),
  paper: new THREE.Color("#f7f1df"),
  black: new THREE.Color("#283336"),
  tire: new THREE.Color("#1c2426"),
  metal: new THREE.Color("#a9b6b7"),
  mirror: new THREE.Color("#dbe8ea"),
  white: new THREE.Color("#ffffff"),
  green: new THREE.Color("#7dff9c"),
};

/** Chamfered box: flat faces plus edge strips that catch the light. */
function bevelBox(w: number, h: number, d: number, bevel: number) {
  const b = Math.min(bevel, w * 0.45, h * 0.45, d * 0.45);
  const half = [w / 2, h / 2, d / 2];
  const positions: number[] = [],
    normals: number[] = [];
  const a3 = new THREE.Vector3(),
    b3 = new THREE.Vector3(),
    n3 = new THREE.Vector3();
  /** The corner vertex belonging to the face on `axis`. */
  const corner = (signs: number[], axis: number) =>
    new THREE.Vector3().fromArray(
      signs.map((s, i) => s * (i === axis ? half[i] : half[i] - b)),
    );
  const triangle = (p: THREE.Vector3, q: THREE.Vector3, r: THREE.Vector3) => {
    n3.crossVectors(a3.subVectors(q, p), b3.subVectors(r, p)).normalize();
    // The box is convex around the origin, so outward normals face away from it.
    const flip = n3.dot(p) < 0;
    if (flip) n3.negate();
    for (const v of flip ? [p, r, q] : [p, q, r]) {
      positions.push(v.x, v.y, v.z);
      normals.push(n3.x, n3.y, n3.z);
    }
  };
  const signs = [-1, 1];
  for (let axis = 0; axis < 3; axis++) {
    const u = (axis + 1) % 3,
      v = (axis + 2) % 3;
    for (const s of signs) {
      const at = (su: number, sv: number) => {
        const c = [0, 0, 0];
        c[axis] = s;
        c[u] = su;
        c[v] = sv;
        return corner(c, axis);
      };
      triangle(at(-1, -1), at(1, -1), at(1, 1));
      triangle(at(-1, -1), at(1, 1), at(-1, 1));
      // The edge strip shared by the `u` and `v` faces, running along `axis`.
      // `s` and `t` select which of the four parallel edges this is.
      for (const t of signs) {
        const edge = (along: number, face: number) => {
          const c = [0, 0, 0];
          c[axis] = along;
          c[u] = s;
          c[v] = t;
          return corner(c, face);
        };
        triangle(edge(-1, u), edge(1, u), edge(1, v));
        triangle(edge(-1, u), edge(1, v), edge(-1, v));
      }
    }
  }
  for (const x of signs)
    for (const y of signs)
      for (const z of signs)
        triangle(
          corner([x, y, z], 0),
          corner([x, y, z], 1),
          corner([x, y, z], 2),
        );
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    "position",
    new THREE.Float32BufferAttribute(positions, 3),
  );
  geometry.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  return geometry;
}

type Placement = {
  joint?: number;
  /** Bind the vertices above a height to the leaning body instead. */
  bodyAbove?: number;
  rotation?: [number, number, number];
  /** Bottom-to-top shading that fakes a little ambient occlusion. */
  shade?: [number, number];
};

/** Bakes parts placed in joint space into one skinned geometry in root space. */
class PartBuilder {
  private readonly parts: THREE.BufferGeometry[] = [];
  private readonly bind: THREE.Matrix4[];
  constructor(bind: THREE.Matrix4[]) {
    this.bind = bind;
  }
  add(
    source: THREE.BufferGeometry,
    finish: number,
    color: THREE.Color,
    x: number,
    y: number,
    z: number,
    placement: Placement = {},
  ) {
    const joint = placement.joint ?? JOINT.body;
    const geometry = source.index ? source.toNonIndexed() : source.clone();
    source.dispose();
    geometry.deleteAttribute("uv");
    geometry.computeBoundingBox();
    const { min, max } = geometry.boundingBox!;
    const [low, high] = placement.shade ?? [1, 1];
    const position = geometry.attributes.position,
      count = position.count;
    const colors = new Float32Array(count * 3),
      uvs = new Float32Array(count * 2);
    for (let i = 0; i < count; i++) {
      const t = (position.getY(i) - min.y) / Math.max(1e-6, max.y - min.y);
      const shade = low + (high - low) * t;
      colors[i * 3] = color.r * shade;
      colors[i * 3 + 1] = color.g * shade;
      colors[i * 3 + 2] = color.b * shade;
      uvs[i * 2] = (finish + 0.5) / 4;
      uvs[i * 2 + 1] = 0.5;
    }
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    geometry.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
    const [rx, ry, rz] = placement.rotation ?? [0, 0, 0];
    geometry.applyMatrix4(
      new THREE.Matrix4()
        .makeRotationFromEuler(new THREE.Euler(rx, ry, rz))
        .setPosition(x, y, z)
        .premultiply(this.bind[joint]),
    );
    const skinIndex = new Uint8Array(count * 4),
      skinWeight = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) {
      const lifted =
        placement.bodyAbove !== undefined &&
        position.getY(i) > placement.bodyAbove;
      skinIndex[i * 4] = lifted ? JOINT.body : joint;
      skinWeight[i * 4] = 1;
    }
    geometry.setAttribute("skinIndex", new THREE.BufferAttribute(skinIndex, 4));
    geometry.setAttribute(
      "skinWeight",
      new THREE.BufferAttribute(skinWeight, 4),
    );
    this.parts.push(geometry);
  }
  build() {
    const merged = mergeGeometries(this.parts);
    for (const part of this.parts) part.dispose();
    this.parts.length = 0;
    return merged;
  }
}

const box = (w: number, h: number, d: number) => new THREE.BoxGeometry(w, h, d);
const tube = (radius: number, length: number, sides: number) =>
  new THREE.CylinderGeometry(radius, radius, length, sides);

/** Trolley, cabinet, mast, head and wheels in every fixed colour. */
function buildChassis(bind: THREE.Matrix4[]) {
  const b = new PartBuilder(bind);
  const { plastic, rubber, metal, vent } = FINISH;
  // Steel trolley with two pressed shelves.
  for (const y of [0.39, 0.73])
    b.add(bevelBox(1.08, 0.075, 1.26, 0.018), metal, PAINT.metal, 0, y, 0);
  b.add(box(0.98, 0.006, 1.16), rubber, PAINT.black, 0, 0.43, 0);
  CASTERS.forEach(([x, z], i) => {
    b.add(box(0.055, 0.59, 0.055), metal, PAINT.metal, x, 0.47, z);
    const joint = JOINT.caster + i;
    // The stem bridges the grounded caster and the leaning deck.
    b.add(tube(0.032, 0.11, 8), metal, PAINT.metal, 0, 0.215, 0, {
      joint,
      bodyAbove: 0.36,
    });
    b.add(box(0.17, 0.022, 0.1), metal, PAINT.metal, 0, 0.158, 0, { joint });
    for (const side of [-0.074, 0.074])
      b.add(box(0.014, 0.18, 0.06), metal, PAINT.metal, side, 0.072, 0, {
        joint,
      });
    // Rubber tyre, pale hub and three spokes that make the rolling visible.
    const wheel = JOINT.wheel + i;
    b.add(tube(0.13, 0.09, 12), rubber, PAINT.tire, 0, 0, 0, { joint: wheel });
    b.add(tube(0.114, 0.108, 12), rubber, PAINT.tire, 0, 0, 0, {
      joint: wheel,
    });
    b.add(tube(0.068, 0.114, 8), metal, PAINT.metal, 0, 0, 0, {
      joint: wheel,
    });
    for (let spoke = 0; spoke < 3; spoke++)
      b.add(box(0.19, 0.111, 0.02), plastic, PAINT.cream, 0, 0, 0, {
        joint: wheel,
        rotation: [0, (spoke * Math.PI) / 3, 0],
      });
  });
  // Spare transparencies riding on the lower shelf.
  b.add(box(0.66, 0.026, 0.65), plastic, PAINT.paper, 0.035, 0.52, 0.08);
  b.add(box(0.62, 0.012, 0.6), plastic, PAINT.cream, -0.01, 0.539, 0.05, {
    rotation: [0, 0.07, 0],
  });
  // Stepped cabinet: dark plinth, moulded shell, shadow gap and lid.
  b.add(bevelBox(1.07, 0.09, 1.15, 0.015), rubber, PAINT.black, 0, 0.83, 0);
  b.add(bevelBox(1.04, 0.4, 1.12, 0.035), plastic, PAINT.cream, 0, 1.06, 0, {
    shade: [0.86, 1],
  });
  b.add(box(1.0, 0.03, 1.08), rubber, PAINT.black, 0, 1.255, 0);
  b.add(bevelBox(1.08, 0.08, 1.17, 0.024), plastic, PAINT.cream, 0, 1.305, 0);
  // Optical stage: a black surround and a slim aluminium retaining lip.
  b.add(bevelBox(0.87, 0.036, 0.9, 0.012), rubber, PAINT.black, 0, 1.356, 0.05);
  for (const side of [-1, 1]) {
    b.add(
      box(0.018, 0.022, 0.806),
      metal,
      PAINT.metal,
      side * 0.379,
      1.383,
      0.05,
    );
    b.add(
      box(0.74, 0.022, 0.018),
      metal,
      PAINT.metal,
      0,
      1.383,
      0.05 + side * 0.394,
    );
  }
  for (const x of [-0.485, 0.485])
    for (const z of [-0.53, 0.53])
      b.add(tube(0.021, 0.014, 6), metal, PAINT.metal, x, 1.35, z);
  // Cooling slits on both sides and the rear glow as the lamp heats up.
  for (const side of [-1, 1]) {
    b.add(
      box(0.008, 0.16, 0.8),
      rubber,
      PAINT.black,
      side * 0.521,
      1.085,
      -0.02,
    );
    for (let j = 0; j < 7; j++)
      b.add(
        box(0.014, 0.115, 0.04),
        vent,
        PAINT.black,
        side * 0.524,
        1.085,
        -0.36 + j * 0.112,
      );
  }
  b.add(box(0.74, 0.15, 0.008), rubber, PAINT.black, 0, 0.965, -0.561);
  for (let j = 0; j < 3; j++)
    b.add(
      box(0.66, 0.024, 0.014),
      vent,
      PAINT.black,
      0,
      0.922 + j * 0.043,
      -0.564,
    );
  // Front controls beside the number plate.
  b.add(box(0.38, 0.2, 0.014), rubber, PAINT.black, 0.11, 1.05, 0.578);
  b.add(box(0.42, 0.2, 0.008), rubber, PAINT.black, 0, 1.13, -0.561);
  b.add(tube(0.036, 0.034, 10), rubber, PAINT.black, -0.37, 1.05, 0.59, {
    rotation: [Math.PI / 2, 0, 0],
  });
  b.add(box(0.034, 0.034, 0.014), plastic, PAINT.green, -0.25, 1.05, 0.583);
  // Push-handle uprights. The grip itself is team coloured.
  for (const x of [-0.46, 0.46]) {
    b.add(box(0.045, 0.5, 0.045), metal, PAINT.metal, x, 0.98, -0.66);
    b.add(box(0.045, 0.04, 0.12), metal, PAINT.metal, x, 0.86, -0.61);
    b.add(tube(0.041, 0.05, 12), rubber, PAINT.black, x * 1.04, 1.23, -0.66, {
      rotation: [0, 0, Math.PI / 2],
    });
  }

  // Mast: aluminium column, toothed focus rack, clamp and cantilever arm.
  const mast = { joint: JOINT.mast };
  b.add(
    bevelBox(0.075, 1.27, 0.075, 0.012),
    metal,
    PAINT.metal,
    0,
    0.62,
    0,
    mast,
  );
  b.add(box(0.026, 0.72, 0.01), rubber, PAINT.black, 0, 0.74, 0.04, mast);
  for (let j = 0; j < 12; j++)
    b.add(
      box(0.026, 0.012, 0.014),
      metal,
      PAINT.metal,
      0,
      0.42 + j * 0.058,
      0.045,
      mast,
    );
  b.add(
    bevelBox(0.13, 0.15, 0.13, 0.016),
    rubber,
    PAINT.black,
    0,
    0.32,
    0,
    mast,
  );
  b.add(
    bevelBox(0.095, 0.06, 0.095, 0.014),
    rubber,
    PAINT.black,
    0,
    1.27,
    0,
    mast,
  );
  b.add(
    bevelBox(0.085, 0.07, 0.4, 0.012),
    metal,
    PAINT.metal,
    0,
    1.2,
    0.18,
    mast,
  );

  // Projection head: moulded casing, lens barrel and the tilted front mirror.
  const head = { joint: JOINT.head };
  b.add(bevelBox(0.53, 0.15, 0.47, 0.034), plastic, PAINT.cream, 0, 0, 0, head);
  b.add(tube(0.168, 0.03, 16), metal, PAINT.metal, 0, -0.085, 0.02, head);
  b.add(tube(0.15, 0.09, 16), rubber, PAINT.black, 0, -0.122, 0.02, head);
  const tilt: Placement = { joint: JOINT.head, rotation: [-0.62, 0, 0] };
  b.add(
    bevelBox(0.51, 0.026, 0.46, 0.008),
    rubber,
    PAINT.black,
    0,
    0.217,
    0,
    tilt,
  );
  // Reflective glass on both faces, visible from the chase and menu cameras.
  for (const side of [-1, 1])
    b.add(
      box(0.47, 0.004, 0.42),
      metal,
      PAINT.mirror,
      0,
      0.217 + side * 0.0145 * Math.cos(0.62),
      -side * 0.0145 * Math.sin(0.62),
      tilt,
    );
  for (const side of [-1, 1]) {
    b.add(
      box(0.016, 0.2, 0.05),
      metal,
      PAINT.metal,
      side * 0.252,
      0.145,
      0,
      head,
    );
    b.add(
      box(0.09, 0.044, 0.012),
      rubber,
      PAINT.black,
      side * 0.115,
      0.012,
      0.234,
      head,
    );
  }
  b.add(box(0.34, 0.07, 0.012), rubber, PAINT.black, 0, 0.012, -0.234, head);
  return b.build();
}

/** Every team-coloured surface; colour comes from the per-racer material. */
function buildAccents(bind: THREE.Matrix4[]) {
  const b = new PartBuilder(bind);
  const { plastic } = FINISH,
    white = PAINT.white;
  b.add(bevelBox(0.72, 0.055, 0.71, 0.01), plastic, white, 0, 0.48, 0.04);
  b.add(bevelBox(0.93, 0.25, 0.022, 0.008), plastic, white, 0, 1.05, 0.565);
  for (const side of [-1, 1])
    b.add(box(0.012, 0.05, 1.02), plastic, white, side * 0.521, 0.93, 0);
  // Grip centre line stays at y 1.23, z -0.66: riders' hands anchor to it.
  b.add(tube(0.035, 0.93, 12), plastic, white, 0, 1.23, -0.66, {
    rotation: [0, 0, Math.PI / 2],
  });
  b.add(tube(0.052, 0.05, 12), plastic, white, 0.088, 0.32, 0, {
    joint: JOINT.mast,
    rotation: [0, 0, Math.PI / 2],
  });
  b.add(bevelBox(0.542, 0.036, 0.482, 0.006), plastic, white, 0, -0.035, 0, {
    joint: JOINT.head,
  });
  return b.build();
}

/** Lens glass, rear lamp slot and the two indicator eyes, in head space. */
function buildLamp() {
  const parts: THREE.BufferGeometry[] = [];
  const add = (g: THREE.BufferGeometry, x: number, y: number, z: number) => {
    parts.push(g.toNonIndexed().translate(x, y, z));
    g.dispose();
  };
  add(tube(0.126, 0.012, 14), 0, -0.166, 0.02);
  add(box(0.3, 0.032, 0.008), 0, 0.012, -0.24);
  for (const x of [-0.115, 0.115])
    add(box(0.064, 0.02, 0.008), x, 0.012, 0.241);
  const merged = mergeGeometries(parts);
  for (const part of parts) part.dispose();
  return merged;
}

/** Slide sheet plus front and rear number plates, sharing one texture. */
function buildSlide() {
  const region = (
    geometry: THREE.PlaneGeometry,
    u0: number,
    v0: number,
    u1: number,
    v1: number,
  ) => {
    const uv = geometry.attributes.uv;
    for (let i = 0; i < uv.count; i++)
      uv.setXY(i, u0 + (u1 - u0) * uv.getX(i), v0 + (v1 - v0) * uv.getY(i));
    return geometry;
  };
  const parts = [
    region(new THREE.PlaneGeometry(0.64, 0.64), 0, 0, 0.5, 1)
      .rotateX(-Math.PI / 2)
      .rotateY(0.08)
      .translate(0, PLATEN.y + 0.003, PLATEN.z),
    region(new THREE.PlaneGeometry(0.34, 0.17), 0.5, 0.5, 1, 1).translate(
      0.11,
      1.05,
      0.588,
    ),
    region(new THREE.PlaneGeometry(0.36, 0.17), 0.5, 0.5, 1, 1)
      .rotateY(Math.PI)
      .translate(0, 1.13, -0.568),
  ];
  const merged = mergeGeometries(parts);
  for (const part of parts) part.dispose();
  return merged;
}

const BEAM_SHELLS = [1, 0.85, 0.69, 0.52, 0.36];
type Ring = { y: number; z: number; x: number; hw: number; hd: number };
/** Nested rounded-square shells; stacking them softens the beam's silhouette. */
function beamShells(from: Ring, to: Ring, shells: number[], skinned: boolean) {
  const SIDES = 14,
    ROWS = 2;
  const position: number[] = [],
    uv: number[] = [],
    skinIndex: number[] = [],
    skinWeight: number[] = [],
    index: number[] = [];
  for (const shell of shells) {
    const base = position.length / 3;
    for (let row = 0; row <= ROWS; row++) {
      const t = row / ROWS,
        mix = THREE.MathUtils.lerp;
      for (let i = 0; i <= SIDES; i++) {
        const angle = (i / SIDES) * Math.PI * 2,
          c = Math.cos(angle),
          s = Math.sin(angle);
        // Superellipse: square at the platen, easing to round at the lens.
        const power = mix(0.5, 1, t);
        position.push(
          mix(from.x, to.x, t) +
            Math.sign(c) *
              Math.abs(c) ** power *
              mix(from.hw, to.hw, t) *
              shell,
          mix(from.y, to.y, t),
          mix(from.z, to.z, t) +
            Math.sign(s) *
              Math.abs(s) ** power *
              mix(from.hd, to.hd, t) *
              shell,
        );
        uv.push(i / SIDES, t);
        skinIndex.push(JOINT.body, JOINT.head, 0, 0);
        skinWeight.push(1 - t, t, 0, 0);
        if (row < ROWS && i < SIDES) {
          const a = base + row * (SIDES + 1) + i,
            d = a + SIDES + 1;
          index.push(a, d, a + 1, a + 1, d, d + 1);
        }
      }
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    "position",
    new THREE.Float32BufferAttribute(position, 3),
  );
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
  if (skinned) {
    geometry.setAttribute(
      "skinIndex",
      new THREE.Uint16BufferAttribute(skinIndex, 4),
    );
    geometry.setAttribute(
      "skinWeight",
      new THREE.Float32BufferAttribute(skinWeight, 4),
    );
  }
  geometry.setIndex(index);
  return geometry;
}

type SharedGeometry = {
  chassis: THREE.BufferGeometry;
  accents: THREE.BufferGeometry;
  lamp: THREE.BufferGeometry;
  platen: THREE.BufferGeometry;
  slide: THREE.BufferGeometry;
  upBeam: THREE.BufferGeometry;
  fwdBeam: THREE.BufferGeometry;
  shadow: THREE.BufferGeometry;
  inverses: THREE.Matrix4[];
};
let sharedGeometry: SharedGeometry | null = null;
function getGeometry(): SharedGeometry {
  if (sharedGeometry) return sharedGeometry;
  const root = new THREE.Group();
  const { joints } = createJoints(root);
  root.updateMatrixWorld(true);
  const bind = joints.map((joint) => joint.matrixWorld.clone());
  sharedGeometry = {
    chassis: buildChassis(bind),
    accents: buildAccents(bind),
    lamp: buildLamp(),
    platen: new THREE.PlaneGeometry(PLATEN.width, PLATEN.depth)
      .rotateX(-Math.PI / 2)
      .translate(0, PLATEN.y, PLATEN.z),
    slide: buildSlide(),
    // Rises from the platen (body space) to the lens (carried by the head).
    upBeam: beamShells(
      { x: 0, y: PLATEN.y + 0.006, z: PLATEN.z, hw: 0.35, hd: 0.365 },
      {
        x: 0,
        y: MAST_Y + HEAD_Y - 0.17,
        z: MAST_Z + HEAD_Z + 0.02,
        hw: 0.115,
        hd: 0.115,
      },
      BEAM_SHELLS,
      true,
    ),
    // Built along +Y, then aimed forwards and slightly down from the mirror.
    fwdBeam: beamShells(
      { x: 0, y: 0, z: 0, hw: 0.17, hd: 0.09 },
      { x: 0, y: 2.5, z: 0, hw: 0.72, hd: 0.44 },
      BEAM_SHELLS,
      false,
    )
      .rotateX(Math.PI / 2 + 0.13)
      .translate(0, 0.2, 0.12),
    shadow: new THREE.PlaneGeometry(1.84, 2.18)
      .rotateX(-Math.PI / 2)
      .translate(0, 0.025, 0),
    inverses: bind.map((matrix) => matrix.clone().invert()),
  };
  return sharedGeometry;
}

// ---------------------------------------------------------------------------
// Shared textures.
// ---------------------------------------------------------------------------
/** Null in Node, or when a test supplies only part of the 2D canvas API. */
function canvas2D(width: number, height: number) {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext?.("2d");
  if (
    !ctx ||
    typeof ctx.createRadialGradient !== "function" ||
    typeof ctx.arc !== "function" ||
    typeof ctx.setTransform !== "function"
  )
    return null;
  return { canvas, ctx };
}
function dataTexture(
  width: number,
  height: number,
  texel: (x: number, y: number) => readonly number[],
) {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      data.set(
        texel(x, y).map((n) =>
          Math.round(THREE.MathUtils.clamp(n, 0, 1) * 255),
        ),
        (y * width + x) * 4,
      );
  const texture = new THREE.DataTexture(data, width, height);
  texture.needsUpdate = true;
  return texture;
}
function canvasTexture(canvas: HTMLCanvasElement) {
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  return texture;
}

/** Concentric Fresnel grooves, corner registration marks and a warm hotspot. */
function drawFresnel() {
  const SIZE = 256;
  const target = canvas2D(SIZE, SIZE);
  if (!target) {
    const plain = dataTexture(1, 1, () => [1, 0.94, 0.78, 1]);
    plain.colorSpace = THREE.SRGBColorSpace;
    return plain;
  }
  const { canvas, ctx } = target,
    mid = SIZE / 2;
  const glow = ctx.createRadialGradient(mid, mid, 4, mid, mid, 178);
  glow.addColorStop(0, "#fffbea");
  glow.addColorStop(0.24, "#fdf1cf");
  glow.addColorStop(0.62, "#e6dcc0");
  glow.addColorStop(1, "#aeb0a4");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, SIZE, SIZE);
  // A dark groove with a bright shoulder reads as ground glass at any distance.
  for (let r = 9, i = 0; r < 180; r += 11, i++) {
    ctx.lineWidth = i % 3 === 0 ? 2.2 : 1.1;
    ctx.strokeStyle = `rgba(66, 84, 88, ${i % 3 === 0 ? 0.62 : 0.42})`;
    ctx.beginPath();
    ctx.arc(mid, mid, r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.lineWidth = 1;
    ctx.strokeStyle = "rgba(255, 255, 246, 0.6)";
    ctx.beginPath();
    ctx.arc(mid, mid, r + 1.7, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.strokeStyle = "rgba(54, 50, 38, 0.85)";
  ctx.lineWidth = 2;
  for (const x of [16, SIZE - 16])
    for (const y of [16, SIZE - 16]) {
      ctx.beginPath();
      ctx.moveTo(x - 7, y);
      ctx.lineTo(x + 7, y);
      ctx.moveTo(x, y - 7);
      ctx.lineTo(x, y + 7);
      ctx.stroke();
    }
  // Bevelled glass edge: one lit side, one shaded side.
  ctx.lineWidth = 5;
  ctx.strokeStyle = "rgba(66, 84, 88, 0.6)";
  ctx.strokeRect(2.5, 2.5, SIZE - 5, SIZE - 5);
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = "rgba(255, 255, 250, 0.9)";
  ctx.strokeRect(6, 6, SIZE - 12, SIZE - 12);
  return canvasTexture(canvas);
}

type SharedTextures = {
  /** Green: roughness. Blue: metalness. One texel per FINISH entry. */
  finish: THREE.Texture;
  ventMask: THREE.Texture;
  fresnel: THREE.Texture;
  upBeam: THREE.Texture;
  fwdBeam: THREE.Texture;
  contactShadow: THREE.Texture | null;
};
let sharedTextures: SharedTextures | null = null;
function getTextures(): SharedTextures {
  if (sharedTextures) return sharedTextures;
  const finishes = [
    [1, 0.5, 0.03, 1],
    [1, 0.74, 0, 1],
    [1, 0.27, 0.82, 1],
    [1, 0.6, 0, 1],
  ];
  const beam = (alpha: (across: number, along: number) => number) => {
    const texture = dataTexture(64, 64, (x, y) => [
      1,
      1,
      1,
      alpha(x / 63, y / 63),
    ]);
    texture.magFilter = texture.minFilter = THREE.LinearFilter;
    return texture;
  };
  // Faint streaks around the cone keep it from looking like solid plastic.
  const streak = (u: number) =>
    0.86 + 0.14 * Math.sin(u * Math.PI * 8) * Math.sin(u * Math.PI * 22);
  sharedTextures = {
    finish: dataTexture(4, 1, (x) => finishes[x]),
    ventMask: dataTexture(4, 1, (x) =>
      x === FINISH.vent ? [1, 1, 1, 1] : [0, 0, 0, 1],
    ),
    fresnel: drawFresnel(),
    upBeam: beam((u, v) => streak(u) * (0.3 * (1 - v) + 0.3 + 0.4 * v ** 3)),
    fwdBeam: beam((u, v) => streak(u) * (1 - v) ** 2 * Math.min(1, v * 14)),
    contactShadow:
      typeof document === "undefined" ? null : getContactShadowTexture(),
  };
  return sharedTextures;
}

/** Simplified course outlines, matching each course's layout in world X/Z. */
const OUTLINES: Record<string, readonly (readonly [number, number])[]> = {
  atrium: [
    [0, -21],
    [22, -21],
    [32, -11],
    [32, 11],
    [22, 21],
    [-22, 21],
    [-32, 11],
    [-32, -11],
    [-22, -21],
  ],
  chemistry: [
    [0, -34],
    [28, -34],
    [43, -22],
    [44, 0],
    [27, 12],
    [22, 32],
    [2, 42],
    [-23, 32],
    [-38, 12],
    [-32, -8],
    [-16, -13],
    [-11, -27],
  ],
  courtyard: [
    [0, -40],
    [28, -38],
    [49, -20],
    [54, 9],
    [39, 30],
    [14, 34],
    [-2, 49],
    [-30, 43],
    [-51, 24],
    [-55, -4],
    [-39, -24],
    [-22, -29],
  ],
};
const SCRIBBLES: Record<string, string> = {
  atrium: "no running!",
  chemistry: "H2O + go!",
  courtyard: "school's out",
};
const slideTextures = new Map<string, THREE.Texture>();

/** Marker-pen acetate on the left half, number plate on the upper right. */
function getSlideTexture(trackId: string, raceNumber: number): THREE.Texture {
  const id = trackId in OUTLINES ? trackId : DEFAULT_TRACK;
  const key = `${id}/${raceNumber}`;
  const cached = slideTextures.get(key);
  if (cached) return cached;
  const label = String(raceNumber).padStart(2, "0");
  const target = canvas2D(512, 256);
  let texture: THREE.Texture;
  if (!target) {
    texture = dataTexture(1, 1, () => [0.9, 0.97, 1, 0.3]);
    texture.colorSpace = THREE.SRGBColorSpace;
  } else {
    const { canvas, ctx } = target;
    ctx.clearRect(0, 0, 512, 256);
    ctx.fillStyle = "rgba(214, 240, 246, 0.3)";
    ctx.fillRect(4, 4, 248, 248);
    ctx.strokeStyle = "rgba(255, 255, 255, 0.85)";
    ctx.lineWidth = 3;
    ctx.strokeRect(5.5, 5.5, 245, 245);
    ctx.lineCap = ctx.lineJoin = "round";

    // Circuit in blue marker: midpoint curves through the course outline.
    const outline = OUTLINES[id];
    const reach = Math.max(
      ...outline.map(([x, z]) => Math.max(Math.abs(x), Math.abs(z))),
    );
    const at = (i: number) => {
      const [x, z] = outline[(i + outline.length) % outline.length];
      return [128 + (x / reach) * 82, 126 + (z / reach) * 82] as const;
    };
    const trace = () => {
      ctx.beginPath();
      for (let i = 0; i <= outline.length; i++) {
        const [x, y] = at(i),
          [nx, ny] = at(i + 1);
        if (i === 0) ctx.moveTo((x + nx) / 2, (y + ny) / 2);
        else ctx.quadraticCurveTo(x, y, (x + nx) / 2, (y + ny) / 2);
      }
      ctx.stroke();
    };
    ctx.strokeStyle = "rgba(255, 255, 255, 0.55)";
    ctx.lineWidth = 17;
    trace();
    ctx.strokeStyle = "#1c55b8";
    ctx.lineWidth = 9;
    trace();
    // Start line and direction arrow in red.
    const [sx, sy] = at(0);
    ctx.strokeStyle = "#d8342c";
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.moveTo(sx, sy - 13);
    ctx.lineTo(sx, sy + 13);
    ctx.moveTo(sx + 12, sy + 20);
    ctx.lineTo(sx + 36, sy + 20);
    ctx.lineTo(sx + 27, sy + 13);
    ctx.moveTo(sx + 36, sy + 20);
    ctx.lineTo(sx + 27, sy + 27);
    ctx.stroke();

    // One number only: a second, inverted "01" would read as "10".
    ctx.fillStyle = "#14252b";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = "900 74px Arial, sans-serif";
    ctx.fillText(label, 128, 132);
    ctx.strokeStyle = "#14252b";
    ctx.lineWidth = 3;
    for (const [x, y] of [
      [24, 24],
      [232, 232],
    ]) {
      ctx.beginPath();
      ctx.moveTo(x - 9, y);
      ctx.lineTo(x + 9, y);
      ctx.moveTo(x, y - 9);
      ctx.lineTo(x, y + 9);
      ctx.stroke();
    }
    ctx.save();
    ctx.translate(76, 236);
    ctx.rotate(-0.04);
    ctx.fillStyle = "#1f8a4c";
    ctx.font = "italic 700 20px 'Comic Sans MS', 'Segoe Print', cursive";
    ctx.fillText(SCRIBBLES[id], 0, 0);
    ctx.restore();

    ctx.fillStyle = "#f6ecd2";
    ctx.fillRect(256, 0, 256, 128);
    ctx.strokeStyle = "#24353b";
    ctx.lineWidth = 6;
    ctx.strokeRect(265, 9, 238, 110);
    ctx.fillStyle = "#1d2d33";
    ctx.font = "900 98px Arial, sans-serif";
    ctx.fillText(label, 384, 69);
    texture = canvasTexture(canvas);
  }
  slideTextures.set(key, texture);
  return texture;
}

// ---------------------------------------------------------------------------
// Public API.
// ---------------------------------------------------------------------------
/**
 * Overhead projector on a trolley: 8 draw calls, or 5 for a ghost. Geometry and
 * textures are shared; materials belong to the instance, so callers may tint or
 * fade one projector without touching the others.
 */
export function createProjector(
  color: string,
  raceNumber = 1,
  options: ProjectorOptions = {},
): THREE.Group {
  const ghost = options.ghost === true,
    trackId = options.trackId ?? DEFAULT_TRACK;
  const geometry = getGeometry(),
    textures = getTextures();
  const root = new THREE.Group();
  root.name = "overhead-projector";
  const { body, head, joints } = createJoints(root);

  const surface = {
    roughness: 1,
    metalness: 1,
    roughnessMap: textures.finish,
    metalnessMap: textures.finish,
    vertexColors: true,
  };
  const ventMat = new THREE.MeshStandardMaterial({
    ...surface,
    emissive: "#ff8448",
    emissiveMap: textures.ventMask,
    emissiveIntensity: 0.25,
  });
  const accentMat = new THREE.MeshStandardMaterial({
    color,
    roughness: 0.38,
    metalness: 0.1,
    vertexColors: true,
  });
  const glassMat = new THREE.MeshStandardMaterial({
    // Darkened so that sunlight does not bleach the grooves and the slide.
    color: "#8f8a80",
    map: textures.fresnel,
    emissive: "#fff2ca",
    emissiveMap: textures.fresnel,
    emissiveIntensity: 0.7,
    roughness: 0.16,
    metalness: 0,
  });
  const lampMat = new THREE.MeshStandardMaterial({
    color: "#fff6db",
    emissive: "#fff2ca",
    emissiveIntensity: 1.15,
    roughness: 0.2,
    toneMapped: false,
  });
  const slideTexture = getSlideTexture(trackId, raceNumber);
  const slideMat = new THREE.MeshStandardMaterial({
    map: slideTexture,
    emissive: "#ffffff",
    emissiveMap: slideTexture,
    emissiveIntensity: 0.2,
    roughness: 0.3,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  const beamMaterial = (map: THREE.Texture, opacity: number) =>
    new THREE.MeshBasicMaterial({
      color: "#fff2ca",
      map,
      opacity,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthTest: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      // Additive layers need no back-to-front order, so one draw is enough.
      forceSinglePass: true,
      fog: false,
    });
  const upBeamMat = beamMaterial(textures.upBeam, 0.1);
  const fwdBeamMat = beamMaterial(textures.fwdBeam, 0.08);
  const shadowMat = new THREE.MeshBasicMaterial({
    map: textures.contactShadow,
    // Without a texture the decal would be an opaque slab, so hide it instead.
    opacity: textures.contactShadow ? 1 : 0,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const materials: THREE.Material[] = [
    ventMat,
    accentMat,
    glassMat,
    lampMat,
    slideMat,
    upBeamMat,
    fwdBeamMat,
    shadowMat,
  ];

  // Skinning only reads each joint's matrixWorld, so plain groups work and keep
  // the named hierarchy that riders, items and animation look up.
  const skeleton = new THREE.Skeleton(
    joints as unknown as THREE.Bone[],
    geometry.inverses,
  );
  const identity = new THREE.Matrix4();
  const skinned = (
    name: string,
    source: THREE.BufferGeometry,
    material: THREE.Material,
  ) => {
    const mesh = new THREE.SkinnedMesh(source, material);
    mesh.name = name;
    // Fixed bounds cover every pose and avoid a CPU skinning pass for culling.
    mesh.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 1.35, 0), 1.75);
    mesh.bind(skeleton, identity);
    root.add(mesh);
    return mesh;
  };
  const rigid = (
    name: string,
    source: THREE.BufferGeometry,
    material: THREE.Material,
    parent: THREE.Object3D,
  ) => {
    const mesh = new THREE.Mesh(source, material);
    mesh.name = name;
    parent.add(mesh);
    return mesh;
  };
  const chassis = skinned("projector-chassis", geometry.chassis, ventMat);
  chassis.castShadow = !ghost;
  chassis.receiveShadow = !ghost;
  const accents = skinned("projector-accents", geometry.accents, accentMat);
  accents.receiveShadow = !ghost;
  rigid("projector-platen", geometry.platen, glassMat, body);
  const slideMesh = rigid("projector-slide", geometry.slide, slideMat, body);
  slideMesh.renderOrder = 1;
  rigid("projector-lamp", geometry.lamp, lampMat, head);
  const upBeam = skinned("projector-up-beam", geometry.upBeam, upBeamMat);
  const fwdBeam = rigid(
    "projector-forward-beam",
    geometry.fwdBeam,
    fwdBeamMat,
    head,
  );
  upBeam.renderOrder = fwdBeam.renderOrder = 2;
  const contactShadow = rigid(
    "projector-contact-shadow",
    geometry.shadow,
    shadowMat,
    root,
  );

  if (ghost) {
    upBeam.visible = fwdBeam.visible = contactShadow.visible = false;
    for (const material of materials) {
      material.transparent = true;
      material.opacity = GHOST_OPACITY;
      material.depthWrite = false;
    }
  }
  head.userData.lamp = lampMat;
  const optics: ProjectorOptics = {
    glassMat,
    lampMat,
    ventMat,
    upBeamMat,
    fwdBeamMat,
    upBeam,
    fwdBeam,
    accentMat,
    slideMesh,
    contactShadow,
  };
  root.userData.optics = optics;
  instances.set(root, {
    materials,
    skeleton,
    trackId,
    raceNumber,
    disposed: false,
  });
  return root;
}

/** Repaints the team-coloured parts in place. */
export function setProjectorPaint(root: THREE.Group, color: string): void {
  const optics = root.userData.optics as ProjectorOptics | undefined;
  optics?.accentMat.color.set(color);
}

/** Swaps the acetate drawing, keeping the current number unless one is given. */
export function setProjectorSlide(
  root: THREE.Group,
  trackId: string,
  raceNumber?: number,
): void {
  const instance = instances.get(root);
  if (!instance || instance.disposed) return;
  instance.trackId = trackId;
  instance.raceNumber = raceNumber ?? instance.raceNumber;
  const { slideMesh } = root.userData.optics as ProjectorOptics;
  const material = slideMesh.material as THREE.MeshStandardMaterial;
  material.map = material.emissiveMap = getSlideTexture(
    trackId,
    instance.raceNumber,
  );
}

/**
 * Removes the projector and any attached rider, and frees what this instance
 * owns. Shared geometry and textures stay cached for the next racer.
 */
export function disposeProjector(root: THREE.Group): void {
  const instance = instances.get(root);
  if (!instance || instance.disposed) return;
  instance.disposed = true;
  disposeRider(root);
  root.removeFromParent();
  for (const material of instance.materials) material.dispose();
  instance.skeleton.dispose();
}
