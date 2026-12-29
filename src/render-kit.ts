import * as THREE from "three";
import { OVERHEAD_OCCLUDER_LAYER } from "./presentation.ts";

/**
 * Leak-proof GPU resource ownership helper. Register created geometries,
 * materials, textures, and render targets at construction time so unused
 * allocations are always released cleanly and shared singletons (such as
 * THREE.Sprite._geometry) are never accidentally disposed.
 */
export class TrackedResources {
  private readonly geos = new Set<THREE.BufferGeometry>();
  private readonly mats = new Set<THREE.Material>();
  private readonly texs = new Set<THREE.Texture>();
  private readonly rts = new Set<THREE.WebGLRenderTarget>();

  geo<T extends THREE.BufferGeometry>(g: T): T {
    this.geos.add(g);
    return g;
  }

  mat<T extends THREE.Material>(m: T): T {
    this.mats.add(m);
    return m;
  }

  tex<T extends THREE.Texture>(t: T): T {
    this.texs.add(t);
    return t;
  }

  rt<T extends THREE.WebGLRenderTarget>(r: T): T {
    this.rts.add(r);
    return r;
  }

  dispose(): void {
    for (const g of this.geos) g.dispose();
    for (const m of this.mats) m.dispose();
    for (const t of this.texs) t.dispose();
    for (const r of this.rts) r.dispose();
    this.geos.clear();
    this.mats.clear();
    this.texs.clear();
    this.rts.clear();
  }
}

/**
 * Safely disposes meshes under `root` while never disposing THREE.Sprite's
 * internal shared singleton geometry or resources in `protectedSet`.
 */
export function safeDisposeObject(
  root: THREE.Object3D,
  protectedSet?: Set<unknown>,
): void {
  const geos = new Set<THREE.BufferGeometry>();
  const mats = new Set<THREE.Material>();
  const texs = new Set<THREE.Texture>();
  root.traverse((obj) => {
    if (obj instanceof THREE.Sprite) {
      if (obj.material && !protectedSet?.has(obj.material)) {
        mats.add(obj.material);
        if (obj.material.map && !protectedSet?.has(obj.material.map)) {
          texs.add(obj.material.map);
        }
      }
      return;
    }
    if ("geometry" in obj && obj.geometry instanceof THREE.BufferGeometry) {
      if (!protectedSet?.has(obj.geometry)) geos.add(obj.geometry);
    }
    if ("material" in obj && obj.material) {
      const list = Array.isArray(obj.material)
        ? obj.material
        : [obj.material];
      for (const m of list) {
        if (!m || protectedSet?.has(m)) continue;
        mats.add(m);
        for (const v of Object.values(m)) {
          if (v instanceof THREE.Texture && !protectedSet?.has(v)) texs.add(v);
        }
      }
    }
  });
  for (const t of texs) t.dispose();
  for (const m of mats) m.dispose();
  for (const g of geos) g.dispose();
}

export interface BatchEntryOptions {
  castShadow?: boolean;
  receiveShadow?: boolean;
  layer?: number;
  chunkSize?: number;
  color?: THREE.Color;
}

interface BatchBucket {
  geo: THREE.BufferGeometry;
  mat: THREE.Material;
  castShadow: boolean;
  receiveShadow: boolean;
  layer: number;
  matrices: THREE.Matrix4[];
  colors: (THREE.Color | null)[];
  hasColor: boolean;
}

/**
 * Instanced static-geometry batcher that preserves shadow flags, camera layers
 * (for overhead-camera roof culling), optional per-instance colors, and
 * spatial XZ chunking for frustum culling on large outdoor courses.
 */
export class StaticBatchBuilder {
  private readonly buckets = new Map<string, BatchBucket>();

  add(
    geo: THREE.BufferGeometry,
    mat: THREE.Material,
    matrix: THREE.Matrix4,
    opts?: BatchEntryOptions,
  ): void {
    const castShadow = opts?.castShadow ?? true;
    const receiveShadow = opts?.receiveShadow ?? true;
    const layer = opts?.layer ?? 0;
    const chunkSize = opts?.chunkSize ?? 0;
    let cell = "0,0";
    if (chunkSize > 0) {
      const e = matrix.elements;
      cell = `${Math.floor(e[12] / chunkSize)},${Math.floor(e[14] / chunkSize)}`;
    }
    const key = `${geo.uuid}|${mat.uuid}|${castShadow ? 1 : 0}|${receiveShadow ? 1 : 0}|${layer}|${cell}`;
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = {
        geo,
        mat,
        castShadow,
        receiveShadow,
        layer,
        matrices: [],
        colors: [],
        hasColor: false,
      };
      this.buckets.set(key, bucket);
    }
    bucket.matrices.push(matrix.clone());
    if (opts?.color) {
      bucket.colors.push(opts.color.clone());
      bucket.hasColor = true;
    } else {
      bucket.colors.push(null);
    }
  }

  build(parent: THREE.Object3D): THREE.Object3D[] {
    const created: THREE.Object3D[] = [];
    const white = new THREE.Color(0xffffff);
    for (const bucket of this.buckets.values()) {
      const count = bucket.matrices.length;
      if (count === 1 && !bucket.hasColor) {
        const mesh = new THREE.Mesh(bucket.geo, bucket.mat);
        mesh.matrixAutoUpdate = false;
        mesh.matrix.copy(bucket.matrices[0]);
        mesh.matrixWorldNeedsUpdate = true;
        mesh.castShadow = bucket.castShadow;
        mesh.receiveShadow = bucket.receiveShadow;
        if (bucket.layer !== 0) mesh.layers.set(bucket.layer);
        parent.add(mesh);
        created.push(mesh);
        continue;
      }
      const inst = new THREE.InstancedMesh(bucket.geo, bucket.mat, count);
      for (let i = 0; i < count; i++) {
        inst.setMatrixAt(i, bucket.matrices[i]);
        if (bucket.hasColor) inst.setColorAt(i, bucket.colors[i] ?? white);
      }
      inst.instanceMatrix.needsUpdate = true;
      if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
      inst.computeBoundingBox();
      inst.computeBoundingSphere();
      inst.castShadow = bucket.castShadow;
      inst.receiveShadow = bucket.receiveShadow;
      if (bucket.layer !== 0) inst.layers.set(bucket.layer);
      parent.add(inst);
      created.push(inst);
    }
    this.buckets.clear();
    return created;
  }
}

export interface AtlasRect {
  u0: number;
  v0: number;
  u1: number;
  v1: number;
}

/**
 * Packs multiple 2D signage decals into one shared CanvasTexture atlas so
 * dozens of door numbers and corner signs share 1 texture and 1 material.
 * Safe in headless Node.js test environments with mocked canvas elements.
 */
export class TextAtlas {
  readonly width: number;
  readonly height: number;
  readonly canvas: HTMLCanvasElement;
  readonly ctx: CanvasRenderingContext2D | null;
  readonly texture: THREE.CanvasTexture;
  readonly material: THREE.MeshStandardMaterial;
  private cursorX = 4;
  private cursorY = 4;
  private rowH = 0;

  constructor(width = 1024, height = 1024, roughness = 0.55) {
    this.width = width;
    this.height = height;
    this.canvas = document.createElement("canvas");
    this.canvas.width = width;
    this.canvas.height = height;
    this.ctx = this.canvas.getContext("2d");
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.anisotropy = 4;
    this.material = new THREE.MeshStandardMaterial({
      map: this.texture,
      roughness,
      metalness: 0.04,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    });
  }

  allocate(
    w: number,
    h: number,
    draw: (ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number) => void,
  ): AtlasRect {
    const pad = 4;
    if (this.cursorX + w + pad > this.width) {
      this.cursorX = pad;
      this.cursorY += this.rowH + pad;
      this.rowH = 0;
    }
    const x = this.cursorX;
    const y = Math.min(this.cursorY, Math.max(0, this.height - h - pad));
    this.cursorX += w + pad;
    this.rowH = Math.max(this.rowH, h);

    if (this.ctx) {
      this.ctx.save();
      this.ctx.beginPath();
      this.ctx.rect(x, y, w, h);
      this.ctx.clip();
      draw(this.ctx, x, y, w, h);
      this.ctx.restore();
    }
    this.texture.needsUpdate = true;

    // Three.js CanvasTexture uses flipY = true by default
    return {
      u0: x / this.width,
      u1: (x + w) / this.width,
      v1: 1 - y / this.height,
      v0: 1 - (y + h) / this.height,
    };
  }

  createPlane(width: number, height: number, rect: AtlasRect): THREE.PlaneGeometry {
    const geo = new THREE.PlaneGeometry(width, height);
    const uv = geo.attributes.uv;
    // PlaneGeometry vertex order: TL(0,1), TR(1,1), BL(0,0), BR(1,0)
    uv.setXY(0, rect.u0, rect.v1);
    uv.setXY(1, rect.u1, rect.v1);
    uv.setXY(2, rect.u0, rect.v0);
    uv.setXY(3, rect.u1, rect.v0);
    uv.needsUpdate = true;
    return geo;
  }

  dispose(): void {
    this.material.dispose();
    this.texture.dispose();
  }
}

/**
 * Tight, texel-snapped directional shadow camera that follows the player with
 * forward look-ahead to prevent shadow swimming and maximize texel density.
 */
export class ShadowRig {
  readonly light: THREE.DirectionalLight;
  readonly offset = new THREE.Vector3(-18, 35, 22);
  private halfSize: number;
  private mapSize: number;
  private readonly targetPos = new THREE.Vector3();
  private readonly lightPos = new THREE.Vector3();
  private readonly lightDir = new THREE.Vector3();
  private readonly right = new THREE.Vector3();
  private readonly up = new THREE.Vector3();
  private readonly worldUp = new THREE.Vector3(0, 1, 0);

  constructor(
    light: THREE.DirectionalLight,
    options?: { halfSize?: number; mapSize?: number },
  ) {
    this.light = light;
    this.halfSize = options?.halfSize ?? 28;
    this.mapSize = options?.mapSize ?? 2048;
    this.configure(this.halfSize, this.mapSize);
  }

  configure(halfSize: number, mapSize: number): void {
    this.halfSize = halfSize;
    this.mapSize = mapSize;
    const cam = this.light.shadow.camera;
    cam.left = -halfSize;
    cam.right = halfSize;
    cam.top = halfSize;
    cam.bottom = -halfSize;
    cam.near = 4;
    cam.far = 105;
    cam.layers.enable(OVERHEAD_OCCLUDER_LAYER);
    cam.updateProjectionMatrix();
    this.light.shadow.mapSize.set(mapSize, mapSize);
  }

  setOffset(x: number, y: number, z: number): void {
    this.offset.set(x, y, z);
  }

  update(x: number, z: number, fwdX = 0, fwdZ = 0): void {
    const lead = 6;
    const cx = x + fwdX * lead;
    const cz = z + fwdZ * lead;

    // Texel-snap in light space to completely eliminate shadow-edge shimmer
    this.lightDir.copy(this.offset).normalize();
    this.right.crossVectors(this.worldUp, this.lightDir).normalize();
    this.up.crossVectors(this.lightDir, this.right).normalize();

    const texel = (this.halfSize * 2) / this.mapSize;
    this.targetPos.set(cx, 0, cz);
    const rx = Math.round(this.targetPos.dot(this.right) / texel) * texel;
    const ry = Math.round(this.targetPos.dot(this.up) / texel) * texel;
    const rz = this.targetPos.dot(this.lightDir);

    this.targetPos
      .set(0, 0, 0)
      .addScaledVector(this.right, rx)
      .addScaledVector(this.up, ry)
      .addScaledVector(this.lightDir, rz);

    this.light.target.position.copy(this.targetPos);
    this.lightPos.copy(this.targetPos).add(this.offset);
    this.light.position.copy(this.lightPos);
    this.light.target.updateMatrixWorld();
  }
}

/**
 * Shared immutable unit geometries & common textures reused across racers,
 * riders, and props. Never dispose these in per-instance teardown.
 */
let _unitGeos: {
  box: THREE.BoxGeometry;
  plane: THREE.PlaneGeometry;
  cylinder: THREE.CylinderGeometry;
  sphere: THREE.SphereGeometry;
} | null = null;

export function getSharedUnitGeos() {
  if (!_unitGeos) {
    _unitGeos = {
      box: new THREE.BoxGeometry(1, 1, 1),
      plane: new THREE.PlaneGeometry(1, 1),
      cylinder: new THREE.CylinderGeometry(0.5, 0.5, 1, 14),
      sphere: new THREE.SphereGeometry(0.5, 14, 12),
    };
  }
  return _unitGeos;
}

let _contactShadowTex: THREE.CanvasTexture | null = null;

export function getContactShadowTexture(): THREE.CanvasTexture {
  if (_contactShadowTex) return _contactShadowTex;
  const c = document.createElement("canvas");
  c.width = 128;
  c.height = 128;
  const ctx = c.getContext("2d");
  if (ctx && typeof ctx.createRadialGradient === "function") {
    ctx.clearRect(0, 0, 128, 128);
    // Soft rectangular chassis shadow + darker caster footpads
    const g = ctx.createRadialGradient(64, 64, 12, 64, 64, 60);
    g.addColorStop(0, "rgba(12, 22, 24, 0.52)");
    g.addColorStop(0.55, "rgba(12, 22, 24, 0.28)");
    g.addColorStop(1, "rgba(12, 22, 24, 0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 128);
    for (const [cx, cy] of [
      [34, 34],
      [94, 34],
      [34, 94],
      [94, 94],
    ]) {
      const cg = ctx.createRadialGradient(cx, cy, 2, cx, cy, 18);
      cg.addColorStop(0, "rgba(8, 16, 18, 0.45)");
      cg.addColorStop(1, "rgba(8, 16, 18, 0)");
      ctx.fillStyle = cg;
      ctx.fillRect(cx - 20, cy - 20, 40, 40);
    }
  }
  _contactShadowTex = new THREE.CanvasTexture(c);
  _contactShadowTex.colorSpace = THREE.SRGBColorSpace;
  return _contactShadowTex;
}

/**
 * Flicker-free rolling-FPS adaptive pixel ratio controller.
 * Keeps crisp native DPR on capable GPUs, stepping down smoothly only when
 * sustained frame time exceeds ~22.2 ms (< 45 FPS), with generous hysteresis
 * and cooldown so resolution never oscillates.
 */
export class AdaptiveDprController {
  readonly maxDpr: number;
  readonly minDpr: number;
  currentDpr: number;
  private emaMs = 16.67;
  private slowAccum = 0;
  private fastAccum = 0;
  private grace = 1.5;
  private cooldown = 0;

  constructor(options: { maxDpr: number; minDpr: number }) {
    this.maxDpr = options.maxDpr;
    this.minDpr = Math.min(options.minDpr, options.maxDpr);
    this.currentDpr = options.maxDpr;
  }

  /** Resets grace period after course switches, tab returns, or resizes. */
  resetGrace(seconds = 1.5): void {
    this.grace = Math.max(this.grace, seconds);
    this.slowAccum = 0;
    this.fastAccum = 0;
  }

  /**
   * Samples one frame interval in seconds. Returns the new DPR when a step
   * occurs, or `null` when unchanged.
   */
  sample(dtSeconds: number): number | null {
    if (!Number.isFinite(dtSeconds) || dtSeconds <= 0 || dtSeconds > 0.1)
      return null;
    if (this.grace > 0) {
      this.grace -= dtSeconds;
      return null;
    }
    if (this.cooldown > 0) {
      this.cooldown -= dtSeconds;
      return null;
    }
    const ms = dtSeconds * 1000;
    this.emaMs += (ms - this.emaMs) * 0.08;

    // Sustained < 45 FPS -> step down smoothly
    if (this.emaMs > 22.2 && this.currentDpr > this.minDpr + 0.01) {
      this.slowAccum += dtSeconds;
      this.fastAccum = 0;
      if (this.slowAccum >= 1.5) {
        this.currentDpr = Math.max(
          this.minDpr,
          Math.round((this.currentDpr - 0.2) * 100) / 100,
        );
        this.slowAccum = 0;
        this.cooldown = 3.0;
        this.emaMs = 16.67;
        return this.currentDpr;
      }
      return null;
    }

    // Sustained > 66 FPS after a step-down -> gently recover clarity
    if (this.emaMs < 15.0 && this.currentDpr < this.maxDpr - 0.01) {
      this.fastAccum += dtSeconds;
      this.slowAccum = 0;
      if (this.fastAccum >= 4.0) {
        this.currentDpr = Math.min(
          this.maxDpr,
          Math.round((this.currentDpr + 0.15) * 100) / 100,
        );
        this.fastAccum = 0;
        this.cooldown = 4.0;
        return this.currentDpr;
      }
      return null;
    }

    this.slowAccum = Math.max(0, this.slowAccum - dtSeconds * 0.5);
    this.fastAccum = Math.max(0, this.fastAccum - dtSeconds * 0.5);
    return null;
  }
}
