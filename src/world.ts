import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import type { ItemKind } from "./items.ts";
import {
  fbm,
  getDecal,
  getWaterMaps,
  mulberry32,
  surfaceMaterial,
} from "./materials.ts";
import { OVERHEAD_OCCLUDER_LAYER } from "./presentation.ts";
import {
  StaticBatchBuilder,
  TextAtlas,
  TrackedResources,
  type AtlasRect,
} from "./render-kit.ts";

export {
  createProjector,
  setProjectorPaint,
  setProjectorSlide,
} from "./projector.ts";

export interface Track {
  id: string;
  name: string;
  subtitle: string;
  description: string;
  difficulty: string;
  length: number;
  accent: string;
  points: THREE.Vector3[];
  width: number;
  theme: "indoor" | "campus" | "park";
}
const points = (coordinates: number[][]) =>
  coordinates.map(([x, z]) => new THREE.Vector3(x, 0, z));
export const tracks: Track[] = [
  {
    id: "atrium",
    name: "Atrium Circuit",
    subtitle: "UNDER THE GLASS ROOF",
    description:
      "Graphite tiles, yellow stairs and sunlit galleries. A compact indoor lap around the heart of the school.",
    difficulty: "Beginner",
    length: 0,
    accent: "#e5b72e",
    width: 8,
    theme: "indoor",
    points: points([
      [0, -21],
      [22, -21],
      [32, -11],
      [32, 11],
      [22, 21],
      [-22, 21],
      [-32, 11],
      [-32, -11],
      [-22, -21],
    ]),
  },
  {
    id: "chemistry",
    name: "Canopy Run",
    subtitle: "THE LONG WAY TO CLASS",
    description:
      "Dive beneath the red-column walkway, thread between school wings and sweep past the curved bicycle shelters.",
    difficulty: "Technical",
    length: 0,
    accent: "#62c7bc",
    width: 8.5,
    theme: "campus",
    points: points([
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
    ]),
  },
  {
    id: "courtyard",
    name: "Kocher Park",
    subtitle: "SCHOOL'S OUT",
    description:
      "Leave the forecourt for a winding park lap. Sweep around the pond, skim the Kocher riverbank and race home through the trees.",
    difficulty: "Fast",
    length: 0,
    accent: "#ef8053",
    width: 9,
    theme: "park",
    points: points([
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
    ]),
  },
];
for (const track of tracks)
  track.length = Math.round(
    new THREE.CatmullRomCurve3(track.points, true, "centripetal").getLength(),
  );
export type Collider =
  | { type: "box"; minX: number; maxX: number; minZ: number; maxZ: number }
  | { type: "circle"; x: number; z: number; radius: number };

/** Positions of decorative props, so optional GLB models can replace them. */
export interface PropAnchors {
  trees: Array<{ x: number; z: number; scale: number; rot: number; shadow?: boolean }>;
  bikes: Array<{ x: number; z: number; rot: number }>;
  plants: Array<{ x: number; z: number; scale: number }>;
}

export interface World {
  root: THREE.Group;
  curve: THREE.CatmullRomCurve3;
  colliders: Collider[];
  pickups: Array<{ x: number; z: number; kind: ItemKind }>;
  targets: Array<{ x: number; z: number }>;
  start: THREE.Vector3;
  startYaw: number;
  propAnchors: PropAnchors;
  /** Procedural stand-ins; hide them when a GLB takes over the anchors. */
  treeMeshes: THREE.Object3D[];
  bikeMeshes: THREE.Object3D[];
  plantMeshes: THREE.Object3D[];
  updateVisuals(dt: number, time: number): void;
  dispose(): void;
}

interface PartOptions {
  cast?: boolean;
  receive?: boolean;
  /** Roof parts leave the overhead camera but keep their shadow. */
  roof?: boolean;
  /** Split into frustum-cullable cells; worthwhile for heavy scenery only. */
  chunk?: boolean;
  yaw?: number;
  /** Parent frame for parts authored in local coordinates. */
  frame?: THREE.Matrix4;
  color?: THREE.Color;
}

const CHUNK_SIZE = 48;
const UP = new THREE.Vector3(0, 1, 0);

/** Irregular rounded blob shared by tree crowns, hedges and bank stones. */
function blobGeometry(): THREE.BufferGeometry {
  const geometry = new THREE.IcosahedronGeometry(1, 2),
    position = geometry.attributes.position,
    uv = geometry.attributes.uv,
    colors = new Float32Array(position.count * 3),
    p = new THREE.Vector3(),
    sums = new Map<string, THREE.Vector3>(),
    keys: string[] = [];
  for (let i = 0; i < position.count; i++) {
    p.fromBufferAttribute(position, i);
    keys.push(`${p.x.toFixed(3)},${p.y.toFixed(3)},${p.z.toFixed(3)}`);
    const lump =
      Math.sin(p.x * 4.1 + 1.3) * Math.sin(p.y * 3.7 + 0.4) * 0.13 +
      Math.sin(p.z * 5.2 + p.x * 2.3) * 0.09;
    // Crowns read as volume when undersides fall into cool shade.
    const shade = 0.62 + 0.38 * THREE.MathUtils.smoothstep(p.y, -0.9, 0.7);
    colors[i * 3] = shade;
    colors[i * 3 + 1] = shade;
    colors[i * 3 + 2] = Math.min(1, shade * 1.06);
    p.multiplyScalar(1 + lump);
    position.setXYZ(i, p.x, p.y, p.z);
    uv.setXY(i, uv.getX(i) * 4, uv.getY(i) * 2);
  }
  // Average face normals across coincident corners for soft, lumpy shading.
  const a = new THREE.Vector3(),
    b = new THREE.Vector3(),
    c = new THREE.Vector3();
  for (let i = 0; i < position.count; i += 3) {
    a.fromBufferAttribute(position, i);
    b.fromBufferAttribute(position, i + 1).sub(a);
    c.fromBufferAttribute(position, i + 2).sub(a);
    b.cross(c);
    for (let j = i; j < i + 3; j++) {
      const sum = sums.get(keys[j]) ?? new THREE.Vector3();
      sums.set(keys[j], sum.add(b));
    }
  }
  for (const sum of sums.values()) sum.normalize();
  const normal = geometry.attributes.normal;
  for (let i = 0; i < position.count; i++) {
    const n = sums.get(keys[i])!;
    normal.setXYZ(i, n.x, n.y, n.z);
  }
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  return geometry;
}

/** One stylised parked bicycle, wheels in the YZ plane, about 1.7 m long. */
function bicycleGeometry(frameColor: THREE.Color): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const add = (geometry: THREE.BufferGeometry, color: THREE.Color) => {
    const n = geometry.attributes.position.count,
      colors = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) color.toArray(colors, i * 3);
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    parts.push(geometry);
  };
  const rubber = new THREE.Color("#2a3234"),
    chrome = new THREE.Color("#a8b1b2");
  const tube = (
    y1: number,
    z1: number,
    y2: number,
    z2: number,
    r: number,
    color: THREE.Color,
  ) => {
    const from = new THREE.Vector3(0, y1, z1),
      to = new THREE.Vector3(0, y2, z2),
      geometry = new THREE.CylinderGeometry(r, r, from.distanceTo(to), 5);
    geometry.applyQuaternion(
      new THREE.Quaternion().setFromUnitVectors(
        UP,
        to.clone().sub(from).normalize(),
      ),
    );
    geometry.translate(0, (y1 + y2) / 2, (z1 + z2) / 2);
    add(geometry, color);
  };
  for (const z of [-0.52, 0.52]) {
    const wheel = new THREE.TorusGeometry(0.33, 0.03, 5, 16);
    wheel.rotateY(Math.PI / 2).translate(0, 0.35, z);
    add(wheel, rubber);
    tube(0.04, z, 0.66, z, 0.008, chrome);
    tube(0.35, z - 0.31, 0.35, z + 0.31, 0.008, chrome);
  }
  tube(0.35, -0.52, 0.42, -0.06, 0.022, frameColor);
  tube(0.42, -0.06, 0.82, -0.2, 0.026, frameColor);
  tube(0.35, -0.52, 0.76, -0.18, 0.02, frameColor);
  tube(0.76, -0.18, 0.8, 0.34, 0.026, frameColor);
  tube(0.42, -0.06, 0.74, 0.35, 0.026, frameColor);
  tube(0.35, 0.52, 0.98, 0.3, 0.024, chrome);
  add(
    new THREE.BoxGeometry(0.13, 0.05, 0.26).translate(0, 0.88, -0.22),
    rubber,
  );
  add(new THREE.BoxGeometry(0.5, 0.035, 0.05).translate(0, 1, 0.28), rubber);
  const merged = mergeGeometries(parts)!;
  for (const part of parts) part.dispose();
  return merged;
}

/** Photo-informed architecture and campus geography, adapted to generous racing proportions. */
export function buildWorld(scene: THREE.Scene, track: Track): World {
  const root = new THREE.Group();
  root.name = `school-${track.id}`;
  scene.add(root);
  // three.js tests shadow casters against the viewing camera's layers. These
  // colourless stand-ins keep roof shadows in the overhead view. They sit
  // outside `root` so the GLB export contains each roof only once.
  const roofShadows = new THREE.Group();
  roofShadows.name = `roof-shadows-${track.id}`;
  scene.add(roofShadows);

  const resources = new TrackedResources();
  const props = new StaticBatchBuilder(),
    treeBatch = new StaticBatchBuilder(),
    plantBatch = new StaticBatchBuilder(),
    shadowBatch = new StaticBatchBuilder();
  const colliders: Collider[] = [];
  const propAnchors: PropAnchors = { trees: [], bikes: [], plants: [] };
  const curve = new THREE.CatmullRomCurve3(track.points, true, "centripetal");
  curve.arcLengthDivisions = 1200;
  const samples = curve.getSpacedPoints(1200);
  const indoor = track.theme === "indoor",
    park = track.theme === "park";

  // Plain paints are course-local; textured surfaces are created on demand so
  // a course only computes the textures it shows.
  const plain = new Set<THREE.Material>();
  const material = (color: string, roughness = 0.8, metalness = 0) => {
    const made = resources.mat(
      new THREE.MeshStandardMaterial({ color, roughness, metalness }),
    );
    plain.add(made);
    return made;
  };
  // Small plain parts share one vertex-coloured material and are merged, so
  // dozens of trims in any colour cost a single draw call.
  const trims = resources.mat(
    new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.5,
      metalness: 0.1,
    }),
  );
  trims.name = "trims";
  const onDemand = (make: () => THREE.MeshStandardMaterial) => {
    let made: THREE.MeshStandardMaterial | undefined;
    return () => (made ??= resources.mat(make()));
  };
  const steel = material("#46545b", 0.42, 0.55),
    yellow = material("#eab417", 0.42),
    teal = material("#285c60", 0.5),
    wood = material("#a87c4c", 0.66),
    white = material("#f6edd3", 0.72),
    dark = material("#26383d", 0.62),
    stone = material("#bfc1b8", 0.85),
    red = material("#b93b2b", 0.5),
    accent = material(track.accent, 0.6);
  const brick = onDemand(() =>
      surfaceMaterial("brick", { bump: 1.4, vertexColors: true }),
    ),
    plaster = onDemand(() =>
      surfaceMaterial("concrete", { color: "#f3efe4", bump: 0.4 }),
    ),
    concrete = onDemand(() =>
      surfaceMaterial("concrete", { color: "#bdbfb6", bump: 0.8 }),
    ),
    glazing = onDemand(() =>
      surfaceMaterial("glazing", { metalness: 1, bump: 0.6 }),
    ),
    timber = onDemand(() => surfaceMaterial("timber", { bump: 1.2 })),
    redSteel = onDemand(() =>
      surfaceMaterial("enamel", { color: "#c03f2e", bump: 0.8 }),
    ),
    grass = onDemand(() =>
      surfaceMaterial("grass", { bump: 1.5, vertexColors: true }),
    ),
    bark = onDemand(() => surfaceMaterial("bark", { bump: 2 })),
    foliage = onDemand(() =>
      surfaceMaterial("foliage", {
        color: park ? "#a9b862" : "#98b56c",
        bump: 0.7,
        vertexColors: true,
      }),
    );
  const glow = resources.mat(
    new THREE.MeshStandardMaterial({
      color: "#ffe9bd",
      emissive: "#ffcf87",
      emissiveIntensity: indoor ? 1.5 : 0.85,
      roughness: 0.35,
    }),
  );
  // Painted markings sit a few millimetres above the road.
  const paint = resources.mat(
    new THREE.MeshStandardMaterial({
      color: "#f7ebc4",
      roughness: 0.7,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    }),
  );
  const shadowMaterial = resources.mat(
    new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false }),
  );

  const boxGeo = resources.geo(new THREE.BoxGeometry(1, 1, 1)),
    cylinderGeo = resources.geo(new THREE.CylinderGeometry(1, 1, 1, 10)),
    sphereGeo = resources.geo(new THREE.SphereGeometry(1, 12, 8)),
    flatGeo = resources.geo(
      new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2),
    ),
    blobGeo = resources.geo(blobGeometry());

  const v = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
  const matrix = new THREE.Matrix4(),
    quaternion = new THREE.Quaternion(),
    euler = new THREE.Euler(),
    scratchScale = new THREE.Vector3(),
    scratchPosition = new THREE.Vector3();

  function put(
    geometry: THREE.BufferGeometry,
    mat: THREE.Material,
    m: THREE.Matrix4,
    options: PartOptions = {},
    batch = props,
  ) {
    if (options.frame) m.premultiply(options.frame);
    const cast = options.cast ?? true;
    if (options.roof && cast)
      shadowBatch.add(geometry, shadowMaterial, m, { receiveShadow: false });
    if (
      batch === props &&
      (mat === paint ||
        (plain.has(mat) && (!cast || options.roof || geometry === cylinderGeo)))
    ) {
      merge(geometry.clone().applyMatrix4(m), mat, options);
      return;
    }
    batch.add(geometry, mat, m, {
      castShadow: cast && !options.roof,
      receiveShadow: options.receive ?? true,
      layer: options.roof ? OVERHEAD_OCCLUDER_LAYER : 0,
      chunkSize: options.chunk && !indoor ? CHUNK_SIZE : 0,
      color: options.color,
    });
  }
  function shape(
    geometry: THREE.BufferGeometry,
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    mat: THREE.Material,
    options: PartOptions = {},
    batch = props,
  ) {
    quaternion.setFromAxisAngle(UP, options.yaw ?? 0);
    matrix.compose(
      scratchPosition.set(x, y, z),
      quaternion,
      scratchScale.set(sx, sy, sz),
    );
    put(geometry, mat, matrix, options, batch);
  }
  const box = (
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    mat: THREE.Material,
    options?: PartOptions,
  ) => shape(boxGeo, x, y, z, w, h, d, mat, options);
  const cylinder = (
    x: number,
    y: number,
    z: number,
    r: number,
    h: number,
    mat: THREE.Material,
    options?: PartOptions,
  ) => shape(cylinderGeo, x, y, z, r, h, r, mat, options);
  /** Flat painted marking; never casts a shadow. */
  const mark = (
    x: number,
    z: number,
    w: number,
    d: number,
    yaw = 0,
    y = 0.067,
    mat: THREE.Material = paint,
  ) => shape(flatGeo, x, y, z, w, 1, d, mat, { yaw, cast: false });
  function beam(
    a: THREE.Vector3,
    b: THREE.Vector3,
    width: number,
    mat: THREE.Material = steel,
    options?: PartOptions,
  ) {
    const length = a.distanceTo(b);
    quaternion.setFromUnitVectors(UP, b.clone().sub(a).normalize());
    matrix.compose(
      scratchPosition.copy(a).add(b).multiplyScalar(0.5),
      quaternion,
      scratchScale.set(width, length, width),
    );
    put(boxGeo, mat, matrix, options);
  }

  // Large textured pieces are baked in metres and merged per material, which
  // keeps brick and paving at one scale and one draw call.
  interface MergeBucket {
    geometries: THREE.BufferGeometry[];
    mat: THREE.Material;
    cast: boolean;
    receive: boolean;
    roof: boolean;
    name: string;
  }
  const mergeBuckets = new Map<string, MergeBucket>();
  function merge(
    geometry: THREE.BufferGeometry,
    mat: THREE.Material,
    options: PartOptions = {},
    name = "",
  ) {
    const cast = (options.cast ?? true) && !options.roof,
      receive = options.receive ?? true,
      roof = options.roof ?? false;
    if (plain.has(mat)) {
      const { color } = mat as THREE.MeshStandardMaterial,
        colors = new Float32Array(geometry.attributes.position.count * 3);
      for (let i = 0; i < colors.length; i += 3) color.toArray(colors, i);
      geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
      mat = trims;
    }
    const key = `${mat.uuid}|${cast}|${receive}|${roof}|${name}`;
    const bucket = mergeBuckets.get(key) ?? {
      geometries: [],
      mat,
      cast,
      receive,
      roof,
      name,
    };
    bucket.geometries.push(geometry);
    mergeBuckets.set(key, bucket);
  }
  function slab(
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    mat: THREE.MeshStandardMaterial,
    metresPerTile: number,
    options: PartOptions = {},
  ) {
    const geometry = new THREE.BoxGeometry(w, h, d),
      position = geometry.attributes.position,
      normal = geometry.attributes.normal,
      uv = geometry.attributes.uv,
      colors = new Float32Array(position.count * 3),
      yaw = options.yaw ?? 0;
    for (let i = 0; i < position.count; i++) {
      const px = position.getX(i) + (yaw ? 0 : x),
        py = position.getY(i) + y,
        pz = position.getZ(i) + (yaw ? 0 : z),
        side = Math.abs(normal.getX(i)) > 0.5,
        flat = Math.abs(normal.getY(i)) > 0.5;
      uv.setXY(
        i,
        (side ? pz : px) / metresPerTile,
        (flat ? pz : py) / metresPerTile,
      );
      // Walls darken gently towards the floor, like soft contact shade.
      colors.fill(flat || position.getY(i) > 0 ? 1 : 0.8, i * 3, i * 3 + 3);
    }
    if (mat.vertexColors)
      geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    if (yaw) geometry.rotateY(yaw);
    geometry.translate(x, y, z);
    merge(geometry, mat, options);
    if (options.roof && (options.cast ?? true)) {
      quaternion.setFromAxisAngle(UP, yaw);
      matrix.compose(
        scratchPosition.set(x, y, z),
        quaternion,
        scratchScale.set(w, h, d),
      );
      shadowBatch.add(boxGeo, shadowMaterial, matrix, { receiveShadow: false });
    }
  }

  const clearCircle = (x: number, z: number, r: number) =>
    samples.every(
      (p) => Math.hypot(p.x - x, p.z - z) > track.width / 2 + 0.9 + r,
    );
  function clearBox(x: number, z: number, w: number, d: number) {
    return samples.every(
      (p) =>
        Math.hypot(
          Math.max(Math.abs(p.x - x) - w / 2, 0),
          Math.max(Math.abs(p.z - z) - d / 2, 0),
        ) >
        track.width / 2 + 0.9,
    );
  }
  function colliderBox(x: number, z: number, w: number, d: number) {
    if (!clearBox(x, z, w, d)) return false;
    colliders.push({
      type: "box",
      minX: x - w / 2,
      maxX: x + w / 2,
      minZ: z - d / 2,
      maxZ: z + d / 2,
    });
    return true;
  }

  // Every door number, banner and arrow board shares one texture and material.
  const atlas = new TextAtlas(1024, 1024, 0.6);
  const atlasRects = new Map<string, AtlasRect>();
  function sign(
    text: string,
    w: number,
    h: number,
    at: THREE.Vector3,
    yaw: number,
    style: { bg: string; fg: string; pixels: number; size: number },
    options: PartOptions = {},
  ) {
    const { bg, fg, pixels, size } = style,
      key = `${text}|${bg}|${fg}|${pixels}`;
    let rect = atlasRects.get(key);
    if (!rect) {
      rect = atlas.allocate(
        pixels,
        Math.round((pixels * h) / w),
        (ctx, x, y, width, height) => {
          ctx.fillStyle = bg;
          ctx.fillRect(x, y, width, height);
          ctx.fillStyle = fg;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.font = `700 ${size}px Arial, sans-serif`;
          const lines = text.split("\n");
          lines.forEach((line, i) =>
            ctx.fillText(
              line,
              x + width / 2,
              y + height / 2 + (i - (lines.length - 1) / 2) * size * 1.2,
              width * 0.95,
            ),
          );
        },
      );
      atlasRects.set(key, rect);
    }
    const plane = atlas.createPlane(w, h, rect);
    plane.rotateY(yaw).translate(at.x, at.y, at.z);
    if (options.frame) plane.applyMatrix4(options.frame);
    merge(plane, atlas.material, { ...options, cast: false }, "signage");
  }

  /** Strip following the lap. Columns run from left to right across the road. */
  function ribbon(
    columns: Array<{ at: number; u: number; shade?: number }>,
    height: number,
    mat: THREE.MeshStandardMaterial,
    metresPerTile: number,
    options: PartOptions = {},
  ) {
    const steps = 300,
      vertices: number[] = [],
      normals: number[] = [],
      uvs: number[] = [],
      colors: number[] = [],
      indices: number[] = [];
    // Whole tiles per lap keep the seam at the start line invisible.
    const tiles = Math.max(1, Math.round(curve.getLength() / metresPerTile)),
      stride = columns.length;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps,
        p = curve.getPointAt(t),
        tangent = curve.getTangentAt(t);
      columns.forEach(({ at, u, shade = 1 }, c) => {
        vertices.push(p.x + tangent.z * at, height, p.z - tangent.x * at);
        normals.push(0, 1, 0);
        uvs.push(u, t * tiles);
        colors.push(shade, shade, shade);
        if (i === steps || c === stride - 1) return;
        const j = i * stride + c;
        indices.push(j, j + stride, j + 1, j + 1, j + stride, j + stride + 1);
      });
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute(
      "position",
      new THREE.Float32BufferAttribute(vertices, 3),
    );
    geometry.setAttribute(
      "normal",
      new THREE.Float32BufferAttribute(normals, 3),
    );
    geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
    if (mat.vertexColors)
      geometry.setAttribute(
        "color",
        new THREE.Float32BufferAttribute(colors, 3),
      );
    geometry.setIndex(indices);
    merge(geometry, mat, { ...options, cast: false });
  }

  // Ground. Outdoor lawns carry broad colour drift that hides texture repeats.
  if (indoor) {
    slab(
      0,
      -0.16,
      0,
      88,
      0.3,
      67,
      resources.mat(
        surfaceMaterial("hallFloor", { color: "#d8d0c0", bump: 0.5 }),
      ),
      2.4,
      { cast: false },
    );
  } else {
    const lawn = new THREE.PlaneGeometry(184, 184, 28, 28).rotateX(
        -Math.PI / 2,
      ),
      position = lawn.attributes.position,
      uv = lawn.attributes.uv,
      colors = new Float32Array(position.count * 3);
    for (let i = 0; i < position.count; i++) {
      const x = position.getX(i),
        z = position.getZ(i),
        broad = fbm((x + 92) / 184, (z + 92) / 184, 7, 7, 601),
        dry = THREE.MathUtils.smoothstep(
          fbm((x + 92) / 184, (z + 92) / 184, 12, 12, 607),
          0.45,
          0.75,
        ),
        value = 0.78 + broad * 0.42;
      colors[i * 3] = value * (1 + dry * (park ? 0.26 : 0.1));
      colors[i * 3 + 1] = value * (1 + dry * 0.05);
      colors[i * 3 + 2] = value * (1 - dry * 0.12);
      uv.setXY(i, x / 5.5, z / 5.5);
    }
    lawn.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    lawn.translate(0, -0.01, 0);
    merge(lawn, grass(), { cast: false });
    const paving = resources.mat(
      surfaceMaterial("paver", {
        color: park ? "#eeddc2" : "#efe6d8",
        bump: 1.1,
      }),
    );
    if (park)
      slab(0, -0.009, -47, 110, 0.018, 24, paving, 2.8, { cast: false });
    else {
      slab(0, -0.005, -29, 101, 0.01, 46, paving, 2.8, { cast: false });
      slab(1, -0.005, 17, 99, 0.01, 60, paving, 2.8, { cast: false });
    }
  }

  // Racing surface. Shaded edges and a lightly polished line guide the eye.
  const half = track.width / 2;
  const roadMetres = indoor ? 3.6 : park ? 4 : 2.8;
  const road = resources.mat(
    indoor
      ? surfaceMaterial("terrazzo", {
          color: "#c6c4c4",
          bump: 0.7,
          metalness: 0.06,
          vertexColors: true,
        })
      : park
        ? surfaceMaterial("gravel", {
            color: "#fbeed6",
            bump: 1.4,
            vertexColors: true,
          })
        : surfaceMaterial("paver", {
            color: "#a3a9aa",
            bump: 1.1,
            vertexColors: true,
          }),
  );
  ribbon(
    [
      [-half, 0.66],
      [-half + 0.45, 0.93],
      [-half + 1.5, 1],
      [0, indoor ? 0.94 : 0.97],
      [half - 1.5, 1],
      [half - 0.45, 0.93],
      [half, 0.66],
    ].map(([at, shade]) => ({ at, shade, u: at / roadMetres })),
    0.055,
    road,
    roadMetres,
  );
  if (park) {
    // Loose gravel spills raggedly into the lawn instead of a hard kerb.
    const verge = resources.mat(
      new THREE.MeshStandardMaterial({
        map: getDecal("verge"),
        transparent: true,
        depthWrite: false,
        roughness: 0.95,
        polygonOffset: true,
        polygonOffsetFactor: -1,
      }),
    );
    // Decal V runs outwards, so swap the axes authored by `ribbon`.
    for (const side of [-1, 1]) {
      const inner = { at: side * (half - 0.05), u: 0.02 },
        outer = { at: side * (half + 2.1), u: 0.98 };
      ribbon(side < 0 ? [outer, inner] : [inner, outer], 0.034, verge, 7);
    }
    for (const bucket of mergeBuckets.values())
      if (bucket.mat === verge)
        for (const geometry of bucket.geometries) {
          const uv = geometry.attributes.uv;
          for (let i = 0; i < uv.count; i++)
            uv.setXY(i, uv.getY(i), uv.getX(i));
        }
  } else
    ribbon(
      [
        { at: -half - 0.3, u: 0 },
        { at: half + 0.3, u: (track.width + 0.6) / 2 },
      ],
      0.004,
      concrete(),
      2,
    );
  for (const side of [-1, 1])
    ribbon(
      [
        { at: side * half - 0.06, u: 0 },
        { at: side * half + 0.06, u: 1 },
      ],
      0.065,
      indoor ? yellow : white,
      1,
    );

  // Paint arrows in the actual travel direction, with low kerb markers instead of a wall of cones.
  const arrowGeo = resources.geo(new THREE.BufferGeometry());
  arrowGeo.setAttribute(
    "position",
    new THREE.Float32BufferAttribute(
      [
        -0.28, 0, -0.6, 0.28, 0, -0.6, 0.28, 0, 0.05, 0.65, 0, 0.05, 0, 0, 0.85,
        -0.65, 0, 0.05, -0.28, 0, 0.05,
      ],
      3,
    ),
  );
  arrowGeo.setAttribute("uv", new THREE.Float32BufferAttribute(14, 2));
  arrowGeo.setIndex([0, 2, 1, 0, 6, 2, 6, 3, 2, 6, 4, 3, 6, 5, 4]);
  arrowGeo.computeVertexNormals();
  const markerCount = Math.round(curve.getLength() / 6);
  for (let i = 0; i < markerCount; i++) {
    const t = i / markerCount,
      p = curve.getPointAt(t),
      tan = curve.getTangentAt(t),
      yaw = Math.atan2(tan.x, tan.z);
    if (i % 4 === 2)
      shape(arrowGeo, p.x, 0.075, p.z, 1, 1, 1, paint, { yaw, cast: false });
    for (const side of [-1, 1]) {
      const reach = side * (half + 0.36);
      box(
        p.x + tan.z * reach,
        0.075,
        p.z - tan.x * reach,
        0.25,
        0.14,
        1.4,
        i % 3 === 0 ? accent : stone,
        { yaw, cast: false },
      );
    }
  }
  /** A marking placed relative to the lap: `across` right, `along` forward. */
  function roadMark(
    t: number,
    across: number,
    along: number,
    w: number,
    d: number,
    y?: number,
  ) {
    const p = curve.getPointAt(t),
      tan = curve.getTangentAt(t);
    mark(
      p.x + tan.z * across + tan.x * along,
      p.z - tan.x * across + tan.z * along,
      w,
      d,
      Math.atan2(tan.x, tan.z),
      y,
    );
  }
  // Starting bays match the four staggered grid positions.
  for (let i = 0; i < 4; i++) {
    const t = i === 0 ? 0 : 1 - i * 0.011,
      lane = (i % 2 === 0 ? -1 : 1) * 0.9;
    roadMark(t, lane, 1.02, 1.5, 0.09);
    for (const side of [-1, 1]) roadMark(t, lane + side * 0.75, 0.6, 0.08, 0.8);
  }

  function rail(
    x1: number,
    z1: number,
    x2: number,
    z2: number,
    height = 1.15,
    y = 0,
    top: THREE.Material = steel,
    options: PartOptions = {},
  ) {
    beam(v(x1, y + height, z1), v(x2, y + height, z2), 0.08, top, options);
    beam(v(x1, y + 0.33, z1), v(x2, y + 0.33, z2), 0.05, steel, {
      ...options,
      cast: false,
    });
    const count = Math.ceil(Math.hypot(x2 - x1, z2 - z1) / 0.7);
    for (let i = 0; i <= count; i++) {
      const t = i / count;
      box(
        x1 + (x2 - x1) * t,
        y + height / 2,
        z1 + (z2 - z1) * t,
        0.045,
        height,
        0.045,
        steel,
        { ...options, cast: false },
      );
    }
  }

  const trunkGeo = resources.geo(
    new THREE.CylinderGeometry(0.62, 1.25, 1, 9, 3, true),
  );
  {
    // Slight root flare, and bark at a natural scale.
    const position = trunkGeo.attributes.position,
      uv = trunkGeo.attributes.uv;
    for (let i = 0; i < position.count; i++) {
      const low = position.getY(i) < -0.4 ? 1.35 : 1;
      position.setX(i, position.getX(i) * low);
      position.setZ(i, position.getZ(i) * low);
      uv.setXY(i, uv.getX(i) * 2, uv.getY(i) * 3);
    }
    trunkGeo.computeVertexNormals();
  }
  const dapple = onDemand(
    () =>
      new THREE.MeshStandardMaterial({
        map: getDecal("dapple"),
        transparent: true,
        opacity: 0.42,
        depthWrite: false,
        roughness: 1,
        polygonOffset: true,
        polygonOffsetFactor: -2,
      }),
  );
  // Tints multiply the leaf colour; values above one lift it towards sunlight.
  const leafTints = (
    park
      ? [
          [1, 1, 1],
          [1.18, 1.08, 0.72],
          [0.76, 0.92, 0.86],
          [1.34, 1.06, 0.55],
          [0.88, 1, 0.74],
          [1.5, 0.92, 0.46],
        ]
      : [
          [1, 1, 1],
          [0.82, 0.96, 0.9],
          [1.14, 1.08, 0.82],
        ]
  ).map(([r, g, b]) => new THREE.Color(r, g, b));
  const wings: Array<{ x: number; z: number; w: number; d: number }> = [];
  const blossom = new THREE.Color(2.5, 0.72, 3.1);
  function tree(x: number, z: number, size = 1, flowering = false) {
    if (!clearCircle(x, z, 1.2 * size)) return;
    colliders.push({ type: "circle", x, z, radius: 0.3 * size });
    // A few authored spots lie inside a school wing. Their colliders are part
    // of the baked course, but a crown would poke through the wall.
    if (
      wings.some(
        (wing) =>
          Math.abs(x - wing.x) < wing.w / 2 + 0.6 &&
          Math.abs(z - wing.z) < wing.d / 2 + 0.6,
      )
    )
      return;
    const random = mulberry32(
        Math.imul(Math.round(x * 100), 73856093) ^
          Math.imul(Math.round(z * 100), 19349663),
      ),
      rot = random() * Math.PI * 2,
      base = flowering
        ? blossom
        : leafTints[Math.floor(random() ** 1.5 * leafTints.length)];
    shape(
      trunkGeo,
      x,
      1.8 * size,
      z,
      0.24 * size,
      3.6 * size,
      0.24 * size,
      bark(),
      { yaw: rot },
      treeBatch,
    );
    // Broad lower skirt, two offset middle crowns and a lit top.
    const crowns = [
      [0.1, 3.15, 2.15, 1.35],
      [0.85, 3.95, 1.6, 1.35],
      [-0.8, 4.2, 1.5, 1.3],
      [0.1, 5.15, 1.3, 1.25],
    ];
    crowns.forEach(([reach, height, wide, tall], i) => {
      const angle = rot + i * 1.9,
        lift = 0.84 + i * 0.09 + random() * 0.08;
      shape(
        blobGeo,
        x + Math.cos(angle) * reach * size,
        (height + (random() - 0.5) * 0.3) * size,
        z + Math.sin(angle) * reach * size,
        wide * size,
        tall * size,
        wide * size * (0.88 + random() * 0.16),
        foliage(),
        {
          chunk: park,
          yaw: random() * 6.28,
          color: base.clone().multiplyScalar(lift),
        },
        treeBatch,
      );
    });
    shape(flatGeo, x, 0.03, z, 5.2 * size, 1, 5.2 * size, dapple(), {
      yaw: rot,
      cast: false,
    });
    // Trees far outside the racing path rely on their baked dapple ground decal;
    // roadside trees cast crisp dynamic sun shadows onto the road and racers.
    const shadowReachSq = (track.width * 0.5 + 6.5) ** 2;
    let shadow = !park;
    if (park) {
      for (let s = 0; s < samples.length; s += 4) {
        const dx = samples[s].x - x;
        const dz = samples[s].z - z;
        if (dx * dx + dz * dz <= shadowReachSq) {
          shadow = true;
          break;
        }
      }
    }
    propAnchors.trees.push({ x, z, scale: size, rot, shadow });
  }
  function bench(x: number, z: number, yellowSeat = false) {
    if (!colliderBox(x, z, 3.4, 1.1)) return;
    if (yellowSeat) box(x, 0.65, z, 3.4, 0.2, 1.1, yellow);
    else
      for (const slat of [-1, 0, 1])
        box(x, 0.65, z + slat * 0.37, 3.4, 0.12, 0.32, wood);
    for (const side of [-1, 1])
      box(x + side * 1.45, 0.3, z, 0.18, 0.6, 0.9, steel);
  }
  function hedge(
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    seed: number,
    batch = props,
  ) {
    shape(
      blobGeo,
      x,
      y,
      z,
      sx,
      sy,
      sz,
      foliage(),
      { yaw: seed * 2.4, color: leafTints[seed % leafTints.length] },
      batch,
    );
  }
  function planter(x: number, z: number, w: number, d: number) {
    if (!colliderBox(x, z, w, d)) return;
    slab(x, 0.45, z, w, 0.9, d, concrete(), 3);
    box(x, 0.92, z, w + 0.12, 0.08, d + 0.12, stone, { cast: false });
    const long = Math.max(w, d),
      count = Math.max(2, Math.round(long / 1.15));
    for (let i = 0; i < count; i++) {
      const offset = ((i + 0.5) / count - 0.5) * (long - 0.5);
      hedge(
        x + (w >= d ? offset : 0),
        1.12 + (i % 3) * 0.08,
        z + (w >= d ? 0 : offset),
        w >= d ? 0.78 : w * 0.42,
        0.5 + (i % 2) * 0.14,
        w >= d ? d * 0.42 : 0.78,
        i,
      );
    }
  }
  /** Framed pane; `normal` is the outward axis and sign of the wall it sits on. */
  function pane(
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    normal: "x" | "z",
    side: number,
  ) {
    const flat = { cast: false };
    if (normal === "z") {
      box(x, y, z + side * 0.02, w, h, 0.12, teal, flat);
      box(x, y, z + side * 0.1, w - 0.16, h - 0.16, 0.1, glazing(), flat);
      box(
        x,
        y - h / 2 - 0.04,
        z + side * 0.14,
        w + 0.1,
        0.09,
        0.3,
        steel,
        flat,
      );
    } else {
      box(x + side * 0.02, y, z, 0.12, h, w, teal, flat);
      box(x + side * 0.1, y, z, 0.1, h - 0.16, w - 0.16, glazing(), flat);
      box(
        x + side * 0.14,
        y - h / 2 - 0.04,
        z,
        0.3,
        0.09,
        w + 0.1,
        steel,
        flat,
      );
    }
  }
  function schoolWing(x: number, z: number, w: number, d: number, h = 10) {
    if (!colliderBox(x, z, w, d)) return;
    wings.push({ x, z, w, d });
    slab(x, h / 2, z, w, h, d, brick(), 2.4);
    slab(x, h + 0.12, z, w + 0.4, 0.28, d + 0.4, concrete(), 3);
    slab(x, 0.18, z, w + 0.12, 0.36, d + 0.12, concrete(), 3, { cast: false });
    // Teal window grids and visible blue drainage pipes.
    for (const side of [-1, 1])
      for (let floor = 0; floor < 3; floor++) {
        const y = 1.6 + floor * 3.2;
        for (let xx = x - w / 2 + 2.7; xx < x + w / 2 - 1.5; xx += 4.7)
          pane(xx, y, z + side * (d / 2), 4.15, 2.1, "z", side);
        for (let zz = z - d / 2 + 2.6; zz < z + d / 2 - 1; zz += 4.6)
          pane(x + side * (w / 2), y, zz, 3.7, 2.1, "x", side);
      }
    for (let xx = x - w / 2 + 0.3; xx < x + w / 2; xx += 14.1)
      box(xx, h / 2, z + d / 2 + 0.2, 0.13, h, 0.13, teal, { cast: false });
  }
  function pottedPlant(x: number, z: number, size: number) {
    const pot = 0.4 * size,
      leaf = 0.62 * size;
    shape(
      cylinderGeo,
      x,
      0.32 * size,
      z,
      pot,
      0.64 * size,
      pot,
      white,
      {},
      plantBatch,
    );
    hedge(x, 1.05 * size, z, leaf, 0.7 * size, leaf, 1, plantBatch);
    hedge(
      x + 0.2 * size,
      1.55 * size,
      z - 0.1 * size,
      0.42 * size,
      0.52 * size,
      0.42 * size,
      2,
      plantBatch,
    );
    propAnchors.plants.push({ x, z, scale: size });
  }

  const water = park ? getWaterMaps() : null;
  if (indoor) {
    // The school hall is enclosed; the other two courses deliberately have no arena perimeter.
    for (const side of [-1, 1]) {
      slab(0, 4.1, side * 31.5, 85, 8.2, 0.5, brick(), 2.4);
      colliderBox(0, side * 31.5, 85, 0.5);
      slab(side * 42.5, 4.1, 0, 0.5, 8.2, 63, brick(), 2.4);
      colliderBox(side * 42.5, 0, 0.5, 63);
      const flat = { cast: false };
      for (let x = -35; x <= 35; x += 10) {
        box(x, 1.55, side * 31.17, 2.5, 3.1, 0.22, steel, flat);
        box(x, 1.48, side * 31, 2.2, 2.9, 0.2, yellow, flat);
        box(x, 1.48, side * 30.89, 0.05, 2.9, 0.02, steel, flat);
        for (const leaf of [-1, 1]) {
          box(
            x + leaf * 0.22,
            1.35,
            side * 30.84,
            0.07,
            0.4,
            0.07,
            steel,
            flat,
          );
          box(x + leaf * 0.55, 2.15, side * 30.89, 0.5, 0.75, 0.03, dark, flat);
        }
        pane(x + 4.5, 2.05, side * 31.2, 4.2, 2.6, "z", -side);
        sign(
          `${side < 0 ? "1" : "0"}.${Math.round((x + 35) / 10) + 11}`,
          1,
          0.32,
          v(x, 3.38, side * 30.85),
          side > 0 ? Math.PI : 0,
          { bg: "#293e60", fg: "#f9de6a", pixels: 160, size: 40 },
        );
        // Dark fin radiators reference the gallery photograph.
        for (let j = 0; j < 15; j++)
          box(
            x + 2.7 + j * 0.18,
            0.75,
            side * 30.55,
            0.11,
            1.2,
            0.3,
            steel,
            flat,
          );
      }
      for (let z = -25; z <= 25; z += 10)
        pane(side * 42.23, 2.4, z, 6.5, 3.2, "x", -side);
      // A teal skirting band grounds the pale walls.
      box(0, 0.16, side * 31.2, 84, 0.32, 0.14, teal, flat);
      box(side * 42.2, 0.16, 0, 0.14, 0.32, 62, teal, flat);
      // Elevated circulation, kept to the edge so the chase camera sees the racing floor.
      slab(side * 39, 4.25, 0, 6, 0.25, 63, plaster(), 3);
      box(side * 35.97, 4.25, 0, 0.1, 0.34, 52, yellow, flat);
      rail(side * 36, -31, side * 36, 31, 1.1, 4.4, yellow);
      for (let z = -28; z <= 28; z += 7)
        box(side * 36, 4, z, 0.22, 8, 0.22, steel);
      slab(0, 4.25, side * 28.6, 72, 0.25, 5.2, plaster(), 3);
      box(0, 4.25, side * 25.97, 72, 0.34, 0.1, yellow, flat);
      rail(-36, side * 26, 36, side * 26, 1.1, 4.4, yellow);
      // Upper gallery windows and ceiling close the hall below the glass roof.
      for (let x = -35; x <= 35; x += 10)
        // The school name takes the place of the two middle windows.
        if (side > 0 || Math.abs(x) > 8)
          pane(x, 6.4, side * 31.24, 5.4, 1.9, "z", -side);
      slab(side * 39.3, 8.3, 0, 6.8, 0.2, 63.5, plaster(), 3, {
        roof: true,
        cast: false,
      });
    }
    // A large, recognisable stair hall at the centre, with yellow stringers and matching furniture.
    slab(0, 0.035, 0, 26, 0.06, 22, concrete(), 3, { cast: false });
    for (const x of [-6, 6]) {
      for (let i = 0; i < 22; i++) {
        const top = 0.2 + i * 0.195;
        box(x, 0.1 + i * 0.0975, -6 + i * 0.51, 3.2, top, 0.54, steel);
        box(
          x,
          top / 2 + 0.1 + i * 0.0975 + 0.012,
          -6.22 + i * 0.51,
          3.1,
          0.025,
          0.1,
          yellow,
          { cast: false },
        );
      }
      for (const side of [-1, 1]) {
        const edge = x + side * 1.69;
        beam(v(edge, 0.2, -6.3), v(edge, 4.5, 5.3), 0.34, yellow);
        beam(v(edge, 1.25, -6.3), v(edge, 5.55, 5.3), 0.09, yellow);
        for (let i = 0; i < 22; i++)
          box(
            edge,
            0.72 + i * 0.195,
            -6 + i * 0.51,
            0.055,
            1.12,
            0.055,
            steel,
            { cast: false },
          );
      }
      colliderBox(x, -0.5, 3.7, 12);
    }
    slab(0, 4.38, 7.4, 18, 0.25, 4, plaster(), 3);
    box(0, 4.38, 9.42, 18, 0.34, 0.08, yellow, { cast: false });
    rail(-9, 9.4, 9, 9.4, 1.1, 4.5, yellow);
    colliderBox(0, 7.4, 18, 4);
    for (const x of [-10, 10]) {
      box(x, 4.5, 0, 0.25, 9, 0.25, steel);
      colliderBox(x, 0, 0.3, 0.3);
      bench(x, -9, true);
      bench(x, 12, true);
    }
    for (const z of [-9, -4, 1]) {
      box(0, 0.82, z, 3, 0.13, 1.3, steel);
      box(-1.35, 0.4, z, 0.14, 0.8, 1.3, steel);
      box(1.35, 0.4, z, 0.14, 0.8, 1.3, steel);
      colliderBox(0, z, 3, 1.3);
    }
    // Atrium skylight over the stairwell, with real panes, rafters and spherical pendants.
    const roof = { roof: true };
    for (const z of [-24, -12, 0, 12, 24])
      for (const side of [-1, 1])
        beam(v(side * 36, 8.2, z), v(0, 12.2, z), 0.17, steel, roof);
    for (const z of [-31, -18, -6, 6, 18, 31])
      for (const side of [-1, 1])
        beam(v(side * 36, 8.2, z), v(0, 12.2, z), 0.07, steel, {
          roof: true,
          cast: false,
        });
    for (const x of [-36, -24, -12, 0, 12, 24, 36])
      box(x, 12.2 - Math.abs(x) / 9, 0, 0.12, 0.12, 62, steel, roof);
    const roofGlass = resources.mat(
      new THREE.MeshStandardMaterial({
        color: "#c8e6ea",
        transparent: true,
        opacity: 0.16,
        depthWrite: false,
        roughness: 0.12,
        side: THREE.DoubleSide,
      }),
    );
    for (const side of [-1, 1])
      merge(
        new THREE.PlaneGeometry(Math.hypot(36, 4), 62)
          .rotateX(-Math.PI / 2)
          .rotateZ(-side * Math.atan2(4, 36))
          .translate(side * 18, 10.24, 0),
        roofGlass,
        { roof: true, cast: false, receive: false },
      );
    // Warm pendant orbs above the hall, each with a faint pool on the floor.
    const pool = (name: "skylight" | "glow", opacity: number) =>
      resources.mat(
        new THREE.MeshBasicMaterial({
          map: getDecal(name),
          transparent: true,
          opacity,
          depthWrite: false,
          blending: THREE.AdditiveBlending,
          fog: false,
          polygonOffset: true,
          polygonOffsetFactor: -2,
        }),
      );
    const sunPool = pool("skylight", 0.13),
      lampPool = pool("glow", 0.1);
    for (const x of [-14, 14])
      for (const z of [-13, 0, 13]) {
        const hang = { roof: true, cast: false };
        box(x, 9.2, z, 0.03, 2.8, 0.03, steel, hang);
        cylinder(x, 7.86, z, 0.17, 0.14, yellow, hang);
        shape(sphereGeo, x, 7.45, z, 0.46, 0.46, 0.46, glow, hang);
        shape(flatGeo, x, 0.081, z, 7.5, 1, 7.5, lampPool, {
          cast: false,
          receive: false,
        });
      }
    // Sunlight lands on the floor in tilted roof-pane patterns.
    for (const [x, z] of [
      [-25, -20],
      [-10.5, -21],
      [10.5, -21],
      [25, -20],
      [32, 2],
      [23, 20],
      [7, 21],
      [-9, 21],
      [-24, 20],
      [-32, -1],
      [-19, 3],
      [19, -4],
    ])
      shape(flatGeo, x, 0.079, z, 8.6, 1, 5.6, sunPool, {
        yaw: 0.32,
        cast: false,
        receive: false,
      });
    for (const side of [-1, 1]) {
      const x = side * 40;
      colliderBox(x, 0, 1.2, 8);
      for (let row = 0; row < 3; row++)
        for (let col = 0; col < 9; col++) {
          const y = row * 0.83 + 0.47,
            z = (col - 4) * 0.87,
            face = x - side * 0.57;
          box(
            x,
            y,
            z,
            1.1,
            0.79,
            0.81,
            [yellow, teal, concrete()][(row + col * 2) % 3],
          );
          box(face, y, z - 0.24, 0.05, 0.13, 0.065, steel, { cast: false });
          for (const slot of [0.17, 0.23, 0.29])
            box(face, y + slot, z, 0.02, 0.02, 0.3, dark, { cast: false });
        }
    }
    // Pots stay beneath the solid landing and hard against the outer walls.
    for (const x of [-7.6, -3, 3, 7.6]) pottedPlant(x, 7.4, 1.05);
    for (const side of [-1, 1])
      for (const z of [-6.5, 6.5, -29.8, 29.8]) pottedPlant(side * 41.4, z, 1);
    // Hopscotch between the stairs and the racing line.
    for (const [row, columns] of [
      [0, [0]],
      [1, [0]],
      [2, [-0.5, 0.5]],
      [3, [0]],
      [4, [-0.5, 0.5]],
      [5, [0]],
    ] as Array<[number, number[]]>)
      for (const column of columns) {
        const x = 20 + column * 1.1,
          z = -3 + row * 1.1;
        for (const side of [-1, 1]) {
          mark(x + side * 0.55, z, 0.07, 1.17, 0, 0.012);
          mark(x, z + side * 0.55, 1.17, 0.07, 0, 0.012);
        }
      }
    sign("SCHENK-VON-LIMPURG\nGYMNASIUM", 14, 1.9, v(0, 6.5, -31.1), 0, {
      bg: "#efeee5",
      fg: "#344c50",
      pixels: 900,
      size: 48,
    });
  } else if (!park) {
    schoolWing(0, -53, 83, 15);
    schoolWing(4, 1, 25, 15);
    schoolWing(-55, -8, 13, 45);
    schoolWing(45, 35, 17, 20);
    // The distinctive projecting classroom bays are raised over a sheltered ground floor.
    for (const x of [-26, -9, 8, 25]) {
      slab(x, 8.9, -42.9, 8.3, 4.2, 5.1, brick(), 2.4);
      box(x, 9, -40.28, 7.7, 3.35, 0.18, teal, { cast: false });
      for (const half of [-1, 1])
        box(x + half * 1.88, 9, -40.16, 3.68, 3.1, 0.13, glazing(), {
          cast: false,
        });
    }
    // A red-column covered passage follows the east-hand bend, as in the courtyard reference.
    const columnGeo = resources.geo(
      new THREE.CylinderGeometry(0.14, 0.14, 6.3, 14),
    );
    {
      const uv = columnGeo.attributes.uv;
      for (let i = 0; i < uv.count; i++)
        uv.setXY(i, uv.getX(i) * 0.5, uv.getY(i) * 3.5);
    }
    for (let i = 0; i < 9; i++) {
      const t = 0.19 + i * 0.014,
        p = curve.getPointAt(t),
        tan = curve.getTangentAt(t),
        n = v(tan.z, 0, -tan.x),
        yaw = Math.atan2(tan.x, tan.z),
        // Overlapping slabs step by a centimetre so their faces never fight.
        step = (i % 2) * 0.012,
        frame = new THREE.Matrix4().makeRotationY(yaw).setPosition(p.x, 0, p.z),
        trim = { roof: true, cast: false, frame },
        w = track.width + 4;
      box(p.x, 6.52 + step, p.z, w, 0.25, 5.1, steel, { roof: true, yaw });
      slab(p.x, 6.36 + step, p.z, w - 0.2, 0.06, 5, timber(), 2.6, {
        roof: true,
        cast: false,
        yaw,
      });
      for (const z of [-1.2, 0, 1.2])
        box(0, 6.26, z, w - 0.4, 0.16, 0.12, wood, trim);
      for (const side of [-1, 1])
        box((side * w) / 2, 6.52 + step, 0, 0.12, 0.34, 5.1, red, trim);
      if (i % 2 === 0)
        for (const side of [-1, 1]) {
          const q = p.clone().addScaledVector(n, side * (half + 1.6));
          if (clearCircle(q.x, q.z, 0.2)) {
            shape(columnGeo, q.x, 3.15, q.z, 1, 1, 1, redSteel());
            cylinder(q.x, 0.1, q.z, 0.3, 0.2, red);
            colliders.push({ type: "circle", x: q.x, z: q.z, radius: 0.22 });
          }
        }
    }
    // Dashed walkway lines continue beside the covered passage.
    for (let i = 0; i <= 20; i++)
      for (const side of [-1, 1])
        roadMark(0.18 + i * 0.0066, side * (half + 0.95), 0, 0.12, 0.95, 0.014);
    // Zebra crossings where pupils cut between the wings.
    for (const t of [0.14, 0.53, 0.9])
      for (let i = 0; i < 8; i++)
        roadMark(t, (i - 3.5) * (track.width / 8), 0, 0.52, 2.4);
    // Curved timber-and-polycarbonate bicycle shelters beside the western passage.
    const shelterGlass = resources.mat(
      new THREE.MeshStandardMaterial({
        color: "#c1dce0",
        transparent: true,
        opacity: 0.36,
        depthWrite: false,
        roughness: 0.14,
        side: THREE.DoubleSide,
      }),
    );
    const archGeo = resources.geo(
      new THREE.CylinderGeometry(2.65, 2.65, 5.3, 18, 1, true, 0, Math.PI),
    );
    const bikePaint = resources.mat(
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.42,
        metalness: 0.2,
      }),
    );
    const bikeColors = ["#c8452f", "#2f7f86", "#e3b32a", "#e9e2cf", "#3d5a80"];
    for (const z of [-11, -4, 3, 10]) {
      const x = -45;
      if (!clearBox(x, z, 5.5, 5.5)) continue;
      for (const xx of [x - 2.6, x + 2.6])
        for (const zz of [z - 2.5, z + 2.5])
          box(xx, 1.5, zz, 0.14, 3, 0.14, wood);
      matrix.compose(
        scratchPosition.set(x, 3, z),
        quaternion.setFromEuler(euler.set(0, Math.PI / 2, Math.PI / 2)),
        scratchScale.set(1, 1, 1),
      );
      put(archGeo, shelterGlass, matrix, { cast: false, receive: false });
      for (const zz of [z - 2.5, z + 2.5])
        for (let i = 0; i < 16; i++) {
          const a = (Math.PI * i) / 16,
            b = (Math.PI * (i + 1)) / 16;
          beam(
            v(x + Math.cos(a) * 2.65, 3 + Math.sin(a) * 2.65, zz),
            v(x + Math.cos(b) * 2.65, 3 + Math.sin(b) * 2.65, zz),
            0.09,
            wood,
          );
        }
      for (let i = 0; i < 7; i++) {
        const xx = x - 2 + i * 0.66;
        rail(xx, z - 1.5, xx, z + 1.5, 0.55);
      }
      // Bicycles lean between the racks, inside the shelter's solid footprint.
      for (let i = 0; i < 6; i++) {
        const slot = i + Math.round(z);
        if ((((slot * 7) % 5) + 5) % 5 === 1) continue;
        const bx = x - 1.67 + i * 0.66,
          bz = z + Math.sin(slot * 2.1) * 0.22,
          rot = (slot % 2 ? Math.PI : 0) + Math.sin(slot * 3.7) * 0.07;
        merge(
          bicycleGeometry(
            new THREE.Color(bikeColors[(((slot * 3) % 5) + 5) % 5]),
          )
            .rotateZ(0.09)
            .rotateY(rot)
            .translate(bx, 0, bz),
          bikePaint,
          { cast: false },
          "bicycles",
        );
        propAnchors.bikes.push({ x: bx, z: bz, rot });
      }
      colliderBox(x, z, 5.5, 5.5);
    }
    // Green quadrangles and low retaining walls break up the separate building volumes.
    slab(4, 0.015, 1, 30, 0.025, 20, grass(), 5.5, { cast: false });
    planter(-7, 17, 13, 2);
    planter(6, 26, 10, 3);
    planter(32, -14, 3, 10);
    planter(-23, -25, 3, 8);
    // The flowering tree appears in the courtyard reference photograph.
    [
      [-9, 15],
      [4, 25],
      [-26, 11],
      [31, -13],
      [-52, 43],
      [52, -44],
      [5, 60],
      [-36, -47],
    ].forEach(([x, z], i) => tree(x, z, 1.1, i === 2));
    for (const [x, z] of [
      [-4, 20],
      [12, 22],
      [-24, 4],
    ])
      bench(x, z);
    // Round stair-tower window and cantilevered classroom, both characteristic photographed details.
    if (clearBox(16, -4, 7, 7)) {
      slab(16, 5.7, -4, 7, 11.4, 7, brick(), 2.4);
      colliderBox(16, -4, 7, 7);
      merge(
        new THREE.CircleGeometry(1.45, 28).translate(16, 8.9, -0.48),
        material("#6fa3ab", 0.2),
        { cast: false },
      );
      merge(
        new THREE.TorusGeometry(1.5, 0.09, 6, 32).translate(16, 8.9, -0.48),
        teal,
        { cast: false },
      );
    }
    sign("SCHENK-VON-LIMPURG-GYMNASIUM", 28, 1.5, v(0, 4.4, -45.3), 0, {
      bg: "#efeee5",
      fg: "#34514e",
      pixels: 1000,
      size: 40,
    });
    sign("PAUSENHOF  /  MENSA →", 8, 1, v(4, 4.3, 8.72), 0, {
      bg: "#345b59",
      fg: "#fff1cb",
      pixels: 560,
      size: 42,
    });
  } else {
    // Kocher-side campus: the school sits to the north, with a park and pond between the loop's arms.
    schoolWing(-7, -65, 94, 15);
    schoolWing(52, -53, 13, 24);
    slab(-7, -0.001, -49, 98, 0.025, 14, concrete(), 3, { cast: false });
    const waterMaterial = resources.mat(
      new THREE.MeshStandardMaterial({
        color: "#ffffff",
        map: water!.shimmer,
        normalMap: water!.normal,
        normalScale: new THREE.Vector2(0.42, 0.42),
        roughness: 0.1,
        metalness: 0.12,
        vertexColors: true,
      }),
    );
    waterMaterial.name = "water";
    const deep = new THREE.Color("#2f6f7c"),
      shallow = new THREE.Color("#8fb59a"),
      tone = new THREE.Color();
    /** Water strip or disc: vertices in metres, with depth-tinted colours. */
    function waterSurface(
      vertices: number[],
      depths: number[],
      indices: number[],
    ) {
      const geometry = new THREE.BufferGeometry(),
        count = vertices.length / 3,
        uv = new Float32Array(count * 2),
        colors = new Float32Array(count * 3),
        normals = new Float32Array(count * 3);
      for (let i = 0; i < count; i++) {
        uv[i * 2] = vertices[i * 3] / 7;
        uv[i * 2 + 1] = -vertices[i * 3 + 2] / 7;
        tone
          .copy(shallow)
          .lerp(deep, depths[i])
          .toArray(colors, i * 3);
        normals[i * 3 + 1] = 1;
      }
      geometry.setAttribute(
        "position",
        new THREE.Float32BufferAttribute(vertices, 3),
      );
      geometry.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
      geometry.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
      geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
      geometry.setIndex(indices);
      merge(geometry, waterMaterial, { cast: false }, "water");
    }
    // A gently irregular pond, with an actual bank and a shallow inner water surface.
    const shore = (a: number, scale = 1) => {
      const r = (1 + 0.1 * Math.sin(a * 3) + 0.04 * Math.cos(a * 5)) * scale;
      return { x: -14 + 17 * Math.cos(a) * r, z: 9 + 21 * Math.sin(a) * r };
    };
    {
      const vertices = [-14, 0.026, 9],
        depths = [1],
        indices: number[] = [],
        segments = 48,
        rings = [0.35, 0.68, 0.86, 0.95, 1];
      rings.forEach((scale, ring) => {
        for (let i = 0; i < segments; i++) {
          const q = shore((i / segments) * Math.PI * 2, scale),
            j = 1 + ring * segments + i,
            next = 1 + ring * segments + ((i + 1) % segments);
          vertices.push(q.x, 0.026, q.z);
          depths.push([1, 0.92, 0.6, 0.28, 0][ring]);
          if (ring === 0) indices.push(0, next, j);
          else
            indices.push(
              j - segments,
              next,
              j,
              j - segments,
              next - segments,
              next,
            );
        }
      });
      waterSurface(vertices, depths, indices);
    }
    for (let i = 0; i < 42; i++) {
      const a = (i / 42) * Math.PI * 2,
        { x, z } = shore(a);
      shape(blobGeo, x, 0.19, z, 1.15, 0.45, 0.85, concrete(), {
        yaw: i * 1.7,
        cast: false,
        chunk: true,
      });
      if (clearCircle(x, z, 1))
        colliders.push({ type: "circle", x, z, radius: 1 });
    }
    // Water-lily pads drift near the bank; blossoms catch the low sun.
    const lilyGeo = resources.geo(
        new THREE.CircleGeometry(1, 11, 0.3, 5.7).rotateX(-Math.PI / 2),
      ),
      lily = material("#5f8a45", 0.5);
    for (let i = 0; i < 26; i++) {
      const q = shore(
          0.7 + i * 0.83 + Math.sin(i * 5) * 0.3,
          0.7 + (i % 5) * 0.045,
        ),
        r = 0.34 + ((i * 7) % 5) * 0.08;
      shape(lilyGeo, q.x, 0.045, q.z, r, 1, r, lily, {
        yaw: i * 2.1,
        cast: false,
      });
      if (i % 4 === 0)
        shape(sphereGeo, q.x, 0.13, q.z, 0.13, 0.1, 0.13, white, {
          cast: false,
        });
    }
    // River runs across the south edge; continuous visible bank fence keeps racers clear of the water.
    {
      const vertices: number[] = [],
        depths: number[] = [],
        indices: number[] = [],
        across = [0, 1.6, 5, 13, 16.4, 18];
      for (let i = 0; i <= 32; i++) {
        const x = -93 + (i * 186) / 32,
          z = 69 + Math.sin(x / 31) * 4;
        across.forEach((offset, c) => {
          vertices.push(x, 0.016, z + offset);
          depths.push([0, 0.45, 1, 1, 0.45, 0][c]);
          if (i === 32 || c === across.length - 1) return;
          const j = i * across.length + c,
            n = j + across.length;
          indices.push(j, j + 1, n, n, j + 1, n + 1);
        });
      }
      waterSurface(vertices, depths, indices);
    }
    for (let x = -86; x < 86; x += 6) {
      const z = 66 + Math.sin(x / 31) * 4,
        nextZ = 66 + Math.sin((x + 6) / 31) * 4;
      rail(x, z, x + 6, nextZ, 1.2);
      if (clearCircle(x, z, 0.18)) {
        cylinder(x, 0.65, z, 0.12, 1.3, wood);
        colliders.push({ type: "circle", x, z, radius: 0.18 });
      }
    }
    for (let z = -49; z <= 61; z += 11)
      for (let x = -77; x <= 77; x += 13) {
        if (Math.pow((x + 14) / 21, 2) + Math.pow((z - 9) / 25, 2) < 1.2)
          continue;
        const offset = Math.sin(x * 1.7 + z) * 2.5;
        tree(
          x + offset,
          z + Math.cos(x + z) * 2,
          0.85 + Math.abs(Math.sin(x * 0.37 + z)) * 0.55,
        );
      }
    // Waterside reeds, benches and lampposts reward the slower, scenic line.
    const reed = material("#6f8f42", 0.85);
    for (let i = 0; i < 40; i++) {
      const a = (i / 40) * Math.PI * 2,
        x = -14 + 18 * Math.cos(a),
        z = 9 + 22 * Math.sin(a);
      if (!clearCircle(x, z, 0.4)) continue;
      for (let j = 0; j < 5; j++) {
        const lean = Math.sin(i * 3 + j * 2.2) * 0.22,
          foot = v(x + (j - 2) * 0.13, 0, z + Math.cos(j * 4 + i) * 0.16),
          tip = foot.clone().add(v(lean, 1.1 + ((i + j) % 4) * 0.26, lean / 2));
        beam(foot, tip, 0.045, reed, { cast: false });
        if ((i + j) % 4 === 3)
          box(tip.x, tip.y, tip.z, 0.09, 0.3, 0.09, wood, { cast: false });
      }
    }
    bench(-10, 35);
    bench(17, 16);
    bench(-42, 2);
    bench(17, -48);
    for (const t of [0.08, 0.29, 0.48, 0.7, 0.89]) {
      const p = curve.getPointAt(t),
        tan = curve.getTangentAt(t);
      p.add(v(tan.z, 0, -tan.x).multiplyScalar(half + 2.6));
      if (!clearCircle(p.x, p.z, 0.25)) continue;
      cylinder(p.x, 2.1, p.z, 0.09, 4.2, steel);
      cylinder(p.x, 4.55, p.z, 0.3, 0.08, steel);
      shape(sphereGeo, p.x, 4.2, p.z, 0.34, 0.34, 0.34, glow, { cast: false });
      colliders.push({ type: "circle", x: p.x, z: p.z, radius: 0.2 });
    }
    sign("SCHLOSSPARK  ·  KOCHER", 14, 1.5, v(0, 3.7, -57.2), 0, {
      bg: "#345b49",
      fg: "#eee8cc",
      pixels: 840,
      size: 52,
    });
    sign("KOCHER →", 4, 0.8, v(18, 1.5, 57), Math.PI, {
      bg: "#3d6363",
      fg: "#f4efdd",
      pixels: 360,
      size: 48,
    });
    box(18, 1.5, 57.05, 4.1, 0.9, 0.06, steel);
    for (const side of [-1, 1])
      box(18 + side * 1.7, 0.75, 57.1, 0.09, 1.5, 0.09, wood);
  }

  const start = curve.getPointAt(0),
    tangent = curve.getTangentAt(0),
    startYaw = Math.atan2(tangent.x, tangent.z);
  // Start gantry, authored in a local frame facing the direction of travel.
  const frame = new THREE.Matrix4()
    .makeRotationY(startYaw)
    .setPosition(start.x, start.y, start.z);
  for (let row = 0; row < 2; row++)
    for (let col = 0; col < 16; col++)
      shape(
        flatGeo,
        ((col - 7.5) * track.width) / 16,
        0.0775,
        (row - 0.5) * 0.4,
        track.width / 16,
        1,
        0.4,
        (row + col) % 2 ? paint : dark,
        { frame, cast: false },
      );
  for (const side of [-1, 1]) {
    const x = side * (half + 1.15);
    box(x, 3.5, 0, 0.2, 7, 0.2, steel, { frame });
    box(x, 0.15, 0, 0.55, 0.3, 0.55, accent, { frame });
  }
  box(0, 6.85, 0, track.width + 2.5, 0.7, 0.3, steel, { frame, roof: true });
  for (const facing of [-1, 1])
    sign(
      "OVERHEAD / OVERDRIVE",
      track.width + 2,
      0.57,
      v(0, 6.85, facing * 0.17),
      facing < 0 ? Math.PI : 0,
      { bg: "#26383d", fg: "#e7be4a", pixels: 900, size: 42 },
      { frame, roof: true },
    );
  for (let i = 0; i < 4; i++)
    shape(sphereGeo, (i - 1.5) * 0.45, 6.36, 0, 0.13, 0.13, 0.13, glow, {
      frame,
      roof: true,
      cast: false,
    });
  for (const t of [0.15, 0.38, 0.6, 0.82]) {
    const p = curve.getPointAt(t),
      tan = curve.getTangentAt(t),
      n = v(tan.z, 0, -tan.x);
    p.addScaledVector(n, half + 1.8);
    if (!clearCircle(p.x, p.z, 0.4)) continue;
    // Board faces approaching drivers; arrow points in the road's direction on the floor too.
    const yaw = Math.atan2(-tan.x, -tan.z);
    sign("›  ›  ›", 2.5, 0.9, v(p.x, 1.45, p.z), yaw, {
      bg: "#273d40",
      fg: track.accent,
      pixels: 250,
      size: 84,
    });
    box(p.x + tan.x * 0.05, 1.45, p.z + tan.z * 0.05, 2.6, 1, 0.06, steel, {
      yaw,
    });
    box(p.x + tan.x * 0.1, 0.6, p.z + tan.z * 0.1, 0.08, 1.2, 0.08, steel);
  }

  // Bake the static scene: instanced small parts, merged large surfaces.
  const instances = props.build(root),
    treeMeshes = treeBatch.build(root),
    plantMeshes = plantBatch.build(root),
    bikeMeshes: THREE.Object3D[] = [];
  instances.push(
    ...treeMeshes,
    ...plantMeshes,
    ...shadowBatch.build(roofShadows),
  );
  for (const bucket of mergeBuckets.values()) {
    const geometry = resources.geo(
      bucket.geometries.length === 1
        ? bucket.geometries[0]
        : mergeGeometries(bucket.geometries)!,
    );
    const mesh = new THREE.Mesh(geometry, bucket.mat);
    mesh.name = bucket.name || bucket.mat.name;
    mesh.castShadow = bucket.cast;
    mesh.receiveShadow = bucket.receive;
    mesh.matrixAutoUpdate = false;
    if (bucket.roof) mesh.layers.set(OVERHEAD_OCCLUDER_LAYER);
    if (bucket.name === "bicycles") bikeMeshes.push(mesh);
    root.add(mesh);
  }

  const pickups = Array.from({ length: 9 }, (_, i) => {
    const t = 0.028 + i * 0.104,
      p = curve.getPointAt(t),
      tan = curve.getTangentAt(t),
      offset = i === 0 ? -0.9 : i % 2 === 0 ? 0.7 : -0.7;
    return {
      x: p.x + tan.z * offset,
      z: p.z - tan.x * offset,
      kind: (["laser", "shield", "turbo"] as const)[i % 3],
    };
  });
  const targets = [0.085, 0.37, 0.68].map((t) => {
    const p = curve.getPointAt(t);
    return { x: p.x, z: p.z };
  });

  return {
    root,
    curve,
    colliders,
    pickups,
    targets,
    start,
    startYaw,
    propAnchors,
    treeMeshes,
    bikeMeshes,
    plantMeshes,
    updateVisuals(dt) {
      if (!water) return;
      // Two layers drifting apart read as ripples rather than a sliding image.
      const { normal, shimmer } = water;
      normal.offset.set(
        (normal.offset.x + dt * 0.021) % 1,
        (normal.offset.y + dt * 0.012) % 1,
      );
      shimmer.offset.set(
        (shimmer.offset.x - dt * 0.009 + 1) % 1,
        (shimmer.offset.y + dt * 0.017) % 1,
      );
    },
    dispose() {
      root.removeFromParent();
      roofShadows.removeFromParent();
      for (const object of instances)
        if (object instanceof THREE.InstancedMesh) object.dispose();
      resources.dispose();
      atlas.dispose();
      // Module-cached textures stay on the GPU for the next course.
    },
  };
}
