import * as THREE from "three";

/**
 * Procedural PBR surfaces for the school courses.
 *
 * Every texture is computed as plain pixels, so world construction works in
 * Node (course baking, AI checks) without a canvas. Each surface is a pair:
 * - `map`: sRGB colour
 * - `surface`: linear data, R = height (bump), G = roughness, B = metalness
 *
 * Packing height, roughness and metalness together halves texture memory and
 * lets GLTFExporter reuse the image directly as a metallicRoughness texture.
 * Textures are built on first use and shared by every course and restart, so a
 * course must never dispose them; use `disposeSharedTextures` at shutdown.
 */
export interface SurfaceMaps {
  readonly map: THREE.DataTexture;
  readonly surface: THREE.DataTexture;
}

/** Small, fast, well-distributed PRNG (no low-bit patterns, unlike a raw LCG). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (a: number, b: number, x: number) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

function hash2(x: number, y: number, seed: number): number {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ seed;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Value noise that repeats every `px` by `py` lattice cells, so it tiles. */
function noise(
  u: number,
  v: number,
  px: number,
  py: number,
  seed: number,
): number {
  const x = u * px,
    y = v * py,
    ix = Math.floor(x),
    iy = Math.floor(y);
  let fx = x - ix,
    fy = y - iy;
  fx = fx * fx * (3 - 2 * fx);
  fy = fy * fy * (3 - 2 * fy);
  let x0 = ix % px;
  if (x0 < 0) x0 += px;
  let y0 = iy % py;
  if (y0 < 0) y0 += py;
  const x1 = x0 + 1 === px ? 0 : x0 + 1,
    y1 = y0 + 1 === py ? 0 : y0 + 1;
  return mix(
    mix(hash2(x0, y0, seed), hash2(x1, y0, seed), fx),
    mix(hash2(x0, y1, seed), hash2(x1, y1, seed), fx),
    fy,
  );
}

/** Tileable fractal noise in 0..1. */
export function fbm(
  u: number,
  v: number,
  px: number,
  py: number,
  seed: number,
  octaves = 4,
): number {
  let sum = 0,
    amp = 0.5,
    total = 0;
  for (let o = 0; o < octaves; o++) {
    sum += amp * noise(u, v, px << o, py << o, seed + o * 1013);
    total += amp;
    amp *= 0.5;
  }
  return sum / total;
}

type RGB = readonly [number, number, number];
const rgb = (hex: string): RGB => {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
};

interface Texel {
  r: number;
  g: number;
  b: number;
  a: number;
  height: number;
  rough: number;
  metal: number;
}
const tint = (o: Texel, c: RGB, gain = 1) => {
  o.r = c[0] * gain;
  o.g = c[1] * gain;
  o.b = c[2] * gain;
};
const blend = (o: Texel, c: RGB, t: number) => {
  o.r = mix(o.r, c[0], t);
  o.g = mix(o.g, c[1], t);
  o.b = mix(o.b, c[2], t);
};

const ANISOTROPY = 4;
const shared = new Set<THREE.Texture>();

function dataTexture(
  data: Uint8Array,
  width: number,
  height: number,
  colorSpace: THREE.ColorSpace,
  name: string,
  wrap: THREE.Wrapping = THREE.RepeatWrapping,
): THREE.DataTexture {
  const texture = new THREE.DataTexture(data, width, height, THREE.RGBAFormat);
  texture.name = name;
  texture.wrapS = texture.wrapT = wrap;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = ANISOTROPY;
  texture.colorSpace = colorSpace;
  texture.needsUpdate = true;
  shared.add(texture);
  return texture;
}

type Shader = (u: number, v: number, out: Texel) => void;

function paint(size: number, shader: Shader) {
  const color = new Uint8Array(size * size * 4),
    data = new Uint8Array(size * size * 4);
  const o: Texel = { r: 0, g: 0, b: 0, a: 1, height: 0, rough: 0, metal: 1 };
  for (let y = 0, i = 0; y < size; y++)
    for (let x = 0; x < size; x++, i += 4) {
      o.a = 1;
      o.metal = 1;
      shader((x + 0.5) / size, (y + 0.5) / size, o);
      color[i] = clamp01(o.r) * 255;
      color[i + 1] = clamp01(o.g) * 255;
      color[i + 2] = clamp01(o.b) * 255;
      color[i + 3] = clamp01(o.a) * 255;
      data[i] = clamp01(o.height) * 255;
      data[i + 1] = clamp01(o.rough) * 255;
      data[i + 2] = clamp01(o.metal) * 255;
      data[i + 3] = 255;
    }
  return { color, data };
}

/**
 * Scatters irregular mineral chips on a wrapped grid. Returns a tone per texel
 * in (0, 1], or 0 where there is no chip.
 */
function chips(
  size: number,
  count: number,
  minR: number,
  maxR: number,
  seed: number,
): Float32Array {
  const field = new Float32Array(size * size),
    random = mulberry32(seed);
  for (let i = 0; i < count; i++) {
    const cx = random() * size,
      cy = random() * size,
      r = minR + (maxR - minR) * random() ** 2.4,
      angle = random() * Math.PI,
      squash = 0.5 + random() * 0.5,
      corner = 0.12 + random() * 0.25,
      phase = random() * 6.28,
      tone = 0.05 + random() * 0.95,
      c = Math.cos(angle),
      s = Math.sin(angle),
      reach = Math.ceil(r * 1.4);
    for (let dy = -reach; dy <= reach; dy++)
      for (let dx = -reach; dx <= reach; dx++) {
        const x = (dx * c + dy * s) / r,
          y = (dy * c - dx * s) / (r * squash),
          edge = 1 + corner * Math.sin(Math.atan2(y, x) * 3 + phase);
        if (x * x + y * y > edge * edge) continue;
        const px = (((Math.floor(cx) + dx) % size) + size) % size,
          py = (((Math.floor(cy) + dy) % size) + size) % size;
        field[py * size + px] = tone;
      }
  }
  return field;
}
const at = (field: Float32Array, size: number, u: number, v: number) =>
  field[Math.floor(v * size) * size + Math.floor(u * size)];

/** Distance in cells to the nearest edge of an `nx` by `ny` grid, plus cell ids. */
const cell = { x: 0, y: 0, edgeX: 0, edgeY: 0 };
function grid(u: number, v: number, nx: number, ny: number, offsetRows = 0) {
  const y = v * ny;
  cell.y = Math.floor(y);
  const x = u * nx + (cell.y % 2 ? offsetRows : 0);
  cell.x = ((Math.floor(x) % nx) + nx) % nx;
  const fx = x - Math.floor(x),
    fy = y - cell.y;
  cell.edgeX = Math.min(fx, 1 - fx);
  cell.edgeY = Math.min(fy, 1 - fy);
  return cell;
}

const recipes = {
  /** Polished graphite terrazzo: 4 by 4 tiles, laid at 0.9 m per tile. */
  terrazzo: () => {
    const size = 512,
      coarse = chips(size, 1500, 1, 4.6, 71),
      fine = chips(size, 5200, 0.5, 1.5, 72);
    const base = rgb("#475159"),
      mortar = rgb("#2d353b"),
      pale = rgb("#a3adb0"),
      warm = rgb("#8d8372"),
      ink = rgb("#2b343a");
    return paint(size, (u, v, o) => {
      const c = grid(u, v, 4, 4),
        tone = hash2(c.x, c.y, 5),
        cloud = fbm(u, v, 5, 5, 11);
      tint(o, base, 0.9 + tone * 0.13 + cloud * 0.12);
      const big = at(coarse, size, u, v),
        small = at(fine, size, u, v);
      if (small > 0) blend(o, small > 0.5 ? pale : ink, 0.28);
      if (big > 0) blend(o, big > 0.62 ? pale : big > 0.42 ? warm : ink, 0.5);
      // Faint caster scuffs, stretched along the driving direction.
      const scuff = smooth(0.7, 0.86, fbm(u, v, 46, 3, 31, 2));
      blend(o, ink, scuff * 0.22);
      o.rough = 0.38 + cloud * 0.1 + tone * 0.04 + scuff * 0.08;
      o.height = 0.78 + (big > 0 ? 0.02 : 0);
      const seam = Math.min(c.edgeX, c.edgeY),
        joint = 1 - smooth(0.006, 0.014, seam);
      blend(o, mortar, joint * 0.85);
      o.rough = mix(o.rough, 0.58, joint);
      o.height = mix(o.height, 0.25, joint);
    });
  },
  /** Pale speckled hall floor around the racing line. */
  hallFloor: () => {
    const size = 256,
      speck = chips(size, 1500, 0.6, 2.2, 91);
    const base = rgb("#cfcec4"),
      joint = rgb("#a7a89f"),
      dark = rgb("#8c9190"),
      warm = rgb("#c0a583");
    return paint(size, (u, v, o) => {
      const c = grid(u, v, 2, 2),
        tone = hash2(c.x, c.y, 17),
        cloud = fbm(u, v, 4, 4, 23);
      tint(o, base, 0.93 + tone * 0.05 + cloud * 0.07);
      const chip = at(speck, size, u, v);
      if (chip > 0) blend(o, chip > 0.68 ? warm : dark, 0.36);
      o.rough = 0.46 + cloud * 0.14;
      o.height = 0.8;
      const seam = 1 - smooth(0.005, 0.014, Math.min(c.edgeX, c.edgeY));
      blend(o, joint, seam * 0.8);
      o.rough = mix(o.rough, 0.7, seam);
      o.height = mix(o.height, 0.35, seam);
    });
  },
  /** Warm off-white painted school brick: 8 stretchers by 16 courses. */
  brick: () => {
    const size = 512;
    const face = rgb("#efeadd"),
      shade = rgb("#ddd3c0"),
      mortar = rgb("#c6bfb0");
    return paint(size, (u, v, o) => {
      const c = grid(u, v, 8, 16, 0.5),
        tone = hash2(c.x, c.y, 41),
        grain = fbm(u, v, 40, 40, 43, 3),
        stain = fbm(u, v, 3, 3, 47);
      tint(o, face, 0.965 + grain * 0.05);
      blend(o, shade, tone * tone * 0.5 + smooth(0.55, 0.85, stain) * 0.16);
      const seam = Math.min(c.edgeX * 2, c.edgeY) + (grain - 0.5) * 0.025,
        joint = 1 - smooth(0.045, 0.1, seam);
      blend(o, mortar, joint * 0.8);
      o.rough = 0.74 + grain * 0.14 + joint * 0.08;
      o.height = mix(0.72 + tone * 0.08 + grain * 0.14, 0.2, joint);
    });
  },
  /** Courtyard concrete pavers in a staggered bond. */
  paver: () => {
    const size = 512,
      grit = chips(size, 5200, 0.5, 1.8, 131);
    const base = rgb("#a3a79f"),
      warm = rgb("#b2a994"),
      cool = rgb("#8a9391"),
      joint = rgb("#6d7269"),
      paleChip = rgb("#d3d2c6");
    return paint(size, (u, v, o) => {
      const c = grid(u, v, 4, 8, 0.5),
        tone = hash2(c.x, c.y, 61),
        cloud = fbm(u, v, 6, 6, 67),
        grain = fbm(u, v, 64, 64, 68, 2);
      tint(o, base, 0.88 + cloud * 0.14 + grain * 0.08);
      blend(o, tone > 0.5 ? warm : cool, Math.abs(tone - 0.5) * 0.85);
      const chip = at(grit, size, u, v);
      if (chip > 0) blend(o, chip > 0.5 ? paleChip : joint, 0.24);
      const seam = Math.min(c.edgeX * 2, c.edgeY) + (grain - 0.5) * 0.03,
        gap = 1 - smooth(0.028, 0.075, seam);
      blend(o, joint, gap * 0.75);
      o.rough = 0.78 + cloud * 0.14 + gap * 0.06;
      o.height = mix(0.68 + grain * 0.2 + tone * 0.06, 0.18, gap);
    });
  },
  /** Compacted warm park gravel. */
  gravel: () => {
    const size = 512,
      stones = chips(size, 5200, 0.7, 3.4, 151);
    const base = rgb("#b3a586"),
      pale = rgb("#d8ccae"),
      dark = rgb("#8a7c64"),
      cool = rgb("#9c9c93");
    return paint(size, (u, v, o) => {
      const cloud = fbm(u, v, 4, 4, 157),
        grain = fbm(u, v, 80, 80, 158, 2);
      tint(o, base, 0.86 + cloud * 0.2 + grain * 0.1);
      const stone = at(stones, size, u, v);
      if (stone > 0)
        blend(o, stone > 0.66 ? pale : stone > 0.4 ? cool : dark, 0.46);
      const track = smooth(0.56, 0.8, fbm(u, v, 14, 2, 163, 3));
      blend(o, dark, track * 0.14);
      o.rough = 0.84 + grain * 0.12;
      o.height = 0.35 + grain * 0.2 + (stone > 0 ? 0.18 + stone * 0.25 : 0);
    });
  },
  /** Mown park grass; large-scale variation comes from vertex colours. */
  grass: () => {
    const size = 512;
    const deep = rgb("#4f7040"),
      mid = rgb("#6d8c4c"),
      sun = rgb("#93a65a"),
      straw = rgb("#b0a768");
    return paint(size, (u, v, o) => {
      const clump = fbm(u, v, 7, 7, 171),
        blade =
          noise(u, v, 90, 62, 172) * 0.6 + noise(u, v, 57, 101, 173) * 0.4,
        fleck = hash2(Math.floor(u * 256), Math.floor(v * 256), 177);
      tint(o, mid);
      blend(o, deep, smooth(0.62, 0.28, clump) * 0.55 + (1 - blade) * 0.28);
      blend(o, sun, smooth(0.42, 0.78, blade) * 0.4);
      if (fleck > 0.985) blend(o, straw, 0.45);
      o.rough = 0.92 + blade * 0.06;
      o.height = blade * 0.75 + clump * 0.2;
      o.metal = 0;
    });
  },
  bark: () => {
    const size = 256;
    const base = rgb("#80684d"),
      groove = rgb("#46382b"),
      lichen = rgb("#99946f");
    return paint(size, (u, v, o) => {
      const warp = fbm(u, v, 4, 6, 181) * 0.16,
        ridge = Math.abs(noise(u + warp, v, 14, 4, 183) - 0.5) * 2,
        grain = fbm(u, v, 40, 14, 184, 3);
      tint(o, base, 0.82 + grain * 0.34);
      const crack = 1 - smooth(0.1, 0.42, ridge);
      blend(o, groove, crack * 0.72);
      blend(o, lichen, smooth(0.6, 0.82, fbm(u, v, 5, 5, 187)) * 0.35);
      o.rough = 0.93;
      o.height = mix(0.6 + grain * 0.35, 0.1, crack);
      o.metal = 0;
    });
  },
  /** Warm planed boards; grain follows U, eight boards across V. */
  timber: () => {
    const size = 512,
      boards = 8;
    const pale = rgb("#c99a62"),
      deep = rgb("#94643a"),
      seam = rgb("#4f3522");
    return paint(size, (u, v, o) => {
      const row = Math.floor(v * boards),
        f = v * boards - row,
        tone = hash2(row, 3, 191),
        warp = fbm(u, v, 3, 24, 193, 3),
        rings = 0.5 + 0.5 * Math.sin((f * 5 + warp * 7 + tone * 9) * 6.2832),
        fibre = noise(u, v, 10, 256, 197);
      tint(o, pale, 0.86 + tone * 0.2);
      blend(o, deep, rings * 0.34 + (1 - fibre) * 0.2);
      const gap = 1 - smooth(0.02, 0.055, Math.min(f, 1 - f));
      blend(o, seam, gap * 0.8);
      o.rough = 0.58 + fibre * 0.16 + gap * 0.15;
      o.height = mix(0.62 + fibre * 0.22 - rings * 0.08, 0.12, gap);
      o.metal = 0;
    });
  },
  /** Neutral cast concrete, tinted by the material colour. */
  concrete: () => {
    const size = 256,
      pits = chips(size, 240, 0.5, 1.7, 211);
    return paint(size, (u, v, o) => {
      const cloud = fbm(u, v, 4, 4, 213),
        grain = fbm(u, v, 48, 48, 214, 2),
        pit = at(pits, size, u, v) > 0 ? 1 : 0,
        value = 0.84 + cloud * 0.12 + grain * 0.08 - pit * 0.12;
      o.r = value;
      o.g = value * 0.995;
      o.b = value * 0.975;
      o.rough = 0.78 + cloud * 0.16;
      o.height = 0.65 + grain * 0.22 - pit * 0.45;
    });
  },
  /** Neutral weathered enamel for red columns and painted steel. */
  enamel: () => {
    const size = 256;
    const rust = rgb("#8a6a5a");
    return paint(size, (u, v, o) => {
      const cloud = fbm(u, v, 3, 5, 221),
        chip = smooth(0.7, 0.76, fbm(u, v, 12, 12, 223)),
        streak = smooth(0.6, 0.9, noise(u, v, 24, 2, 227)),
        value = 0.9 + cloud * 0.1 - streak * 0.07;
      o.r = o.g = o.b = value;
      blend(o, rust, chip * 0.3);
      o.rough = 0.42 + cloud * 0.2 + chip * 0.3;
      o.height = 0.7 - chip * 0.1;
    });
  },
  /**
   * One tinted classroom window per 0..1 UV: teal frame, mullion and transom,
   * a sky-to-room gradient and a half-drawn blind.
   */
  glazing: () => {
    const size = 256;
    const sky = rgb("#b8dbe2"),
      mid = rgb("#6fa3ab"),
      room = rgb("#2f5a61"),
      frame = rgb("#285c60"),
      blind = rgb("#dcd8c6");
    return paint(size, (u, v, o) => {
      // Diagonal sheen bands read as a reflected bright sky.
      const lean = v + (u - 0.5) * 0.18,
        sheen =
          smooth(0.06, 0, Math.abs(u - v * 0.45 - 0.22)) * 0.22 +
          smooth(0.03, 0, Math.abs(u - v * 0.45 - 0.36)) * 0.16;
      tint(o, room);
      blend(o, mid, smooth(0.05, 0.6, lean));
      blend(o, sky, smooth(0.5, 1.08, lean) * 0.85 + sheen);
      o.rough = 0.12;
      o.metal = 0.45;
      if (v > 0.8 && u > 0.5) {
        blend(o, blind, 0.62 + 0.12 * Math.sin(v * 220));
        o.rough = 0.35;
        o.metal = 0;
      }
      o.height = 0.3;
      const bar = Math.min(
        Math.min(u, 1 - u) - 0.022,
        Math.min(v, 1 - v) - 0.045,
        Math.abs(u - 0.5) - 0.011,
        Math.abs(v - 0.74) - 0.016,
      );
      if (bar < 0) {
        tint(o, frame);
        o.rough = 0.5;
        o.metal = 0;
        o.height = 0.8;
      }
    });
  },
  /** Leaf clumps, near neutral so per-tree tints stay visible. */
  foliage: () => {
    const size = 256,
      leaves = chips(size, 3400, 1.6, 4.6, 241);
    return paint(size, (u, v, o) => {
      const leaf = at(leaves, size, u, v),
        clump = fbm(u, v, 6, 6, 243),
        value = 0.55 + clump * 0.3 + (leaf > 0 ? leaf * 0.32 : 0);
      o.r = value * (0.96 + leaf * 0.12);
      o.g = value;
      o.b = value * 0.86;
      o.rough = 0.86;
      o.height = leaf > 0 ? 0.35 + leaf * 0.6 : 0.1;
      o.metal = 0;
    });
  },
} satisfies Record<string, () => { color: Uint8Array; data: Uint8Array }>;

export type SurfaceName = keyof typeof recipes;

const surfaces = new Map<SurfaceName, SurfaceMaps>();

/** Shared colour and packed height/roughness/metalness textures. */
export function getSurface(name: SurfaceName): SurfaceMaps {
  let maps = surfaces.get(name);
  if (!maps) {
    const { color, data } = recipes[name](),
      size = Math.sqrt(color.length / 4);
    maps = {
      map: dataTexture(
        color,
        size,
        size,
        THREE.SRGBColorSpace,
        `${name}-color`,
      ),
      surface: dataTexture(
        data,
        size,
        size,
        THREE.NoColorSpace,
        `${name}-surface`,
      ),
    };
    surfaces.set(name, maps);
  }
  return maps;
}

export interface SurfaceOptions {
  color?: THREE.ColorRepresentation;
  /** Multiplies the authored roughness texture. */
  roughness?: number;
  metalness?: number;
  bump?: number;
  vertexColors?: boolean;
}

/** New course-local material over shared textures. The caller disposes it. */
export function surfaceMaterial(
  name: SurfaceName,
  options: SurfaceOptions = {},
): THREE.MeshStandardMaterial {
  const { map, surface } = getSurface(name);
  const material = new THREE.MeshStandardMaterial({
    color: options.color ?? "#ffffff",
    map,
    roughnessMap: surface,
    metalnessMap: surface,
    bumpMap: surface,
    bumpScale: options.bump ?? 1,
    roughness: options.roughness ?? 1,
    metalness: options.metalness ?? 0,
    vertexColors: options.vertexColors ?? false,
  });
  material.name = name;
  return material;
}

let water: { normal: THREE.DataTexture; shimmer: THREE.DataTexture } | null =
  null;

/** Tileable ripple normals and a pale surface pattern. Scroll their offsets. */
export function getWaterMaps() {
  if (water) return water;
  const size = 256,
    height = new Float32Array(size * size),
    tau = Math.PI * 2;
  // Integer wave numbers keep every ripple train seamless.
  const waves = [
    [3, 1, 0.3],
    [-2, 4, 0.26],
    [5, 3, 0.16],
    [-6, 5, 0.12],
    [9, -4, 0.08],
  ];
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const u = x / size,
        v = y / size,
        warp = fbm(u, v, 4, 4, 307, 3) * 1.6;
      let h = fbm(u, v, 10, 10, 311, 3) * 0.7;
      for (const [kx, ky, amp] of waves)
        h += amp * Math.sin((kx * u + ky * v) * tau + warp * 2.2);
      height[y * size + x] = h;
    }
  const normal = new Uint8Array(size * size * 4),
    shimmer = new Uint8Array(size * size * 4),
    wrap = (n: number) => (n + size) % size;
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4,
        dx = height[y * size + wrap(x + 1)] - height[y * size + wrap(x - 1)],
        dy = height[wrap(y + 1) * size + x] - height[wrap(y - 1) * size + x],
        nx = -dx * 5,
        ny = -dy * 5,
        inv = 1 / Math.hypot(nx, ny, 1);
      normal[i] = (nx * inv * 0.5 + 0.5) * 255;
      normal[i + 1] = (ny * inv * 0.5 + 0.5) * 255;
      normal[i + 2] = (inv * 0.5 + 0.5) * 255;
      normal[i + 3] = 255;
      const crest = smooth(0.62, 1.15, height[y * size + x]);
      shimmer[i] = (0.76 + crest * 0.24) * 255;
      shimmer[i + 1] = (0.8 + crest * 0.2) * 255;
      shimmer[i + 2] = (0.82 + crest * 0.18) * 255;
      shimmer[i + 3] = 255;
    }
  water = {
    normal: dataTexture(normal, size, size, THREE.NoColorSpace, "water-normal"),
    shimmer: dataTexture(
      shimmer,
      size,
      size,
      THREE.SRGBColorSpace,
      "water-shimmer",
    ),
  };
  return water;
}

const DECAL_SKYLIGHT = rgb("#ffe7b8");
const DECAL_GLOW = rgb("#ffcf8a");
const DECAL_DAPPLE = rgb("#22351f");
const DECAL_VERGE = rgb("#a99b7a");

const decalRecipes = {
  /** Soft roof-grid sunlight for additive floor pools. */
  skylight: (u: number, v: number, o: Texel) => {
    tint(o, DECAL_SKYLIGHT);
    const c = grid(u, v, 3, 2),
      pane = smooth(0.02, 0.07, Math.min(c.edgeX, c.edgeY * 0.8)),
      fade =
        smooth(0, 0.16, Math.min(u, 1 - u)) *
        smooth(0, 0.16, Math.min(v, 1 - v));
    o.a = pane * fade * (0.85 + fbm(u, v, 4, 4, 401) * 0.15);
  },
  /** Round warm pool beneath a pendant lamp. */
  glow: (u: number, v: number, o: Texel) => {
    tint(o, DECAL_GLOW);
    o.a = smooth(1, 0, Math.hypot(u - 0.5, v - 0.5) * 2) ** 1.6;
  },
  /** Broken leaf shade below a crown. */
  dapple: (u: number, v: number, o: Texel) => {
    tint(o, DECAL_DAPPLE);
    const r = Math.hypot(u - 0.5, v - 0.5) * 2,
      holes = smooth(0.5, 0.68, fbm(u, v, 9, 9, 409, 3)),
      rim = fbm(u, v, 6, 6, 419, 2) * 0.4;
    o.a = smooth(1, 0.45, r + rim) * (1 - holes * 0.85);
  },
  /** Gravel crumbling into grass; V runs from the path edge outwards. */
  verge: (u: number, v: number, o: Texel) => {
    const grain = noise(u, v, 128, 38, 431),
      ragged =
        fbm(u, 0.37, 9, 1, 433, 4) * 0.75 + fbm(u, v, 36, 12, 434, 2) * 0.45;
    tint(o, DECAL_VERGE, 0.82 + grain * 0.32);
    o.a =
      smooth(0.08, -0.05, v - ragged * 0.78) *
      smooth(0, 0.02, 1 - v) *
      (0.72 + grain * 0.28);
  },
} satisfies Record<string, Shader>;

export type DecalName = keyof typeof decalRecipes;
const decals = new Map<DecalName, THREE.DataTexture>();

/** Shared colour + alpha decal texture. */
export function getDecal(name: DecalName): THREE.DataTexture {
  let texture = decals.get(name);
  if (!texture) {
    const size = name === "verge" ? 512 : 128;
    texture = dataTexture(
      paint(size, decalRecipes[name]).color,
      size,
      size,
      THREE.SRGBColorSpace,
      `${name}-decal`,
      name === "verge" ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping,
    );
    // Only the along-track axis of the verge may repeat.
    texture.wrapT = THREE.ClampToEdgeWrapping;
    decals.set(name, texture);
  }
  return texture;
}

/** True for module-cached textures that outlive a course. */
export const isSharedTexture = (texture: THREE.Texture) => shared.has(texture);

/** Frees every cached texture. Only for full application teardown. */
export function disposeSharedTextures(): void {
  for (const texture of shared) texture.dispose();
  shared.clear();
  surfaces.clear();
  decals.clear();
  water = null;
}
