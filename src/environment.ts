import * as THREE from "three";
import { fbm } from "./materials.ts";
import type { ShadowRig } from "./render-kit.ts";
import type { Track } from "./world.ts";

type Theme = Track["theme"];

export interface CourseLook {
  /** Fog, clear colour and sky horizon share one tone so distance dissolves. */
  haze: string;
  fogNear: number;
  fogFar: number;
  exposure: number;
  environmentIntensity: number;
  sun: {
    color: string;
    intensity: number;
    offset: readonly [number, number, number];
  };
  hemisphere: { sky: string; ground: string; intensity: number };
  sky: {
    zenith: string;
    middle: string;
    cloud: string;
    glow: string;
    coverage: number;
  };
}

export const COURSE_LOOKS: Record<Theme, CourseLook> = {
  // Cool morning light through the glass roof.
  indoor: {
    haze: "#dfe9ee",
    fogNear: 58,
    fogFar: 175,
    exposure: 1.04,
    environmentIntensity: 0.55,
    sun: { color: "#fff1d8", intensity: 2.7, offset: [-15, 38, 15] },
    hemisphere: { sky: "#e2eef4", ground: "#8d8a80", intensity: 0.6 },
    sky: {
      zenith: "#86b4cf",
      middle: "#bcd8e4",
      cloud: "#ffffff",
      glow: "#fff3d6",
      coverage: 0.5,
    },
  },
  // Bright late morning with crisp sun and canopy shade.
  campus: {
    haze: "#d4e4ea",
    fogNear: 85,
    fogFar: 225,
    exposure: 1.05,
    environmentIntensity: 0.68,
    sun: { color: "#fff3da", intensity: 3.5, offset: [-22, 34, 20] },
    hemisphere: { sky: "#cfe5f2", ground: "#a08a72", intensity: 0.8 },
    sky: {
      zenith: "#4f94c6",
      middle: "#93c3de",
      cloud: "#ffffff",
      glow: "#fff4d8",
      coverage: 0.52,
    },
  },
  // Low honey sun over the Kocher, with cool light from the open sky.
  park: {
    haze: "#e9dfd0",
    fogNear: 70,
    fogFar: 215,
    exposure: 1.06,
    environmentIntensity: 0.72,
    sun: { color: "#ffe2b2", intensity: 3.7, offset: [-32, 25, 20] },
    hemisphere: { sky: "#8fb5c9", ground: "#8f8258", intensity: 0.85 },
    sky: {
      zenith: "#6d9fbd",
      middle: "#c3cfca",
      cloud: "#fff0d6",
      glow: "#ffd493",
      coverage: 0.5,
    },
  },
};

const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

const skies = new Map<Theme, THREE.DataTexture>();

/** Equirectangular sky, cached per theme: gradient, soft cloud and sun glow. */
function skyTexture(theme: Theme): THREE.DataTexture {
  const cached = skies.get(theme);
  if (cached) return cached;
  const look = COURSE_LOOKS[theme],
    width = 512,
    height = 256,
    data = new Uint8Array(width * height * 4);
  // Blend in display space: the dome bypasses tone mapping, as fog does.
  const channel = (hex: string) => {
    const n = parseInt(hex.slice(1), 16);
    return [n >> 16, (n >> 8) & 255, n & 255];
  };
  const haze = channel(look.haze),
    middle = channel(look.sky.middle),
    zenith = channel(look.sky.zenith),
    cloud = channel(look.sky.cloud),
    glow = channel(look.sky.glow);
  const sun = new THREE.Vector3(...look.sun.offset).normalize();
  for (let y = 0, i = 0; y < height; y++) {
    const v = (y + 0.5) / height,
      theta = (1 - v) * Math.PI,
      up = Math.cos(theta),
      ring = Math.sin(theta);
    for (let x = 0; x < width; x++, i += 4) {
      const u = (x + 0.5) / width,
        phi = u * Math.PI * 2,
        facing =
          -Math.cos(phi) * ring * sun.x +
          up * sun.y +
          Math.sin(phi) * ring * sun.z;
      const toMiddle = smooth(0.015, 0.2, up),
        toZenith = smooth(0.16, 0.85, up),
        puff =
          smooth(
            look.sky.coverage,
            look.sky.coverage + 0.22,
            fbm(u, v, 7, 9, 503, 5),
          ) *
          smooth(0.04, 0.17, up) *
          0.72,
        halo = Math.max(0, facing) ** 14 * 0.45 + Math.max(0, facing) ** 160,
        dither = (((x * 7 + y * 13) % 8) / 8 - 0.5) * 1.2;
      for (let c = 0; c < 3; c++) {
        let value = haze[c] + (middle[c] - haze[c]) * toMiddle;
        value += (zenith[c] - value) * toZenith;
        value += (cloud[c] - value) * puff;
        value +=
          (glow[c] - value) * Math.min(1, halo * smooth(-0.02, 0.12, up));
        data[i + c] = Math.max(0, Math.min(255, value + dither));
      }
      data[i + 3] = 255;
    }
  }
  const texture = new THREE.DataTexture(data, width, height, THREE.RGBAFormat);
  texture.name = `${theme}-sky`;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.magFilter = texture.minFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  skies.set(theme, texture);
  return texture;
}

/** Builds a tiny stylised light box per theme and prefilters it for reflections. */
function renderEnvironment(
  renderer: THREE.WebGLRenderer,
  theme: Theme,
): THREE.WebGLRenderTarget {
  const look = COURSE_LOOKS[theme],
    box = new THREE.Scene(),
    geometries: THREE.BufferGeometry[] = [],
    materials: THREE.Material[] = [];
  const add = (
    geometry: THREE.BufferGeometry,
    color: string,
    gain: number,
    map: THREE.Texture | null = null,
  ) => {
    const material = new THREE.MeshBasicMaterial({
      map,
      side: THREE.DoubleSide,
    });
    material.color.set(color).multiplyScalar(gain);
    const mesh = new THREE.Mesh(geometry, material);
    geometries.push(geometry);
    materials.push(material);
    box.add(mesh);
    return mesh;
  };
  const panel = (
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    color: string,
    gain: number,
  ) => {
    const mesh = add(new THREE.PlaneGeometry(w, h), color, gain);
    mesh.position.set(x, y, z);
    mesh.lookAt(0, 0, 0);
    return mesh;
  };
  add(new THREE.SphereGeometry(50, 32, 20), "#ffeedb", 1.1, skyTexture(theme));
  const ground = add(
    new THREE.CircleGeometry(48, 32),
    theme === "park" ? "#7d8452" : theme === "campus" ? "#a69a86" : "#8f9293",
    theme === "indoor" ? 0.55 : 0.7,
  );
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -1.6;
  const sun = add(
    new THREE.SphereGeometry(2.6, 16, 10),
    look.sun.color,
    theme === "park" ? 42 : 30,
  );
  sun.position.set(...look.sun.offset).setLength(44);
  if (theme === "indoor") {
    // White hall walls with teal glazing, below a bright gridded skylight.
    for (const [x, z] of [
      [0, -30],
      [0, 30],
      [-34, 0],
      [34, 0],
    ]) {
      panel(x, 3, z, 64, 15, "#e6e0d2", 0.62);
      panel(x * 0.97, 2.5, z * 0.97, 40, 4, "#5f9aa2", 0.8);
    }
    for (const x of [-15, -5, 5, 15])
      for (const z of [-14, 0, 14]) panel(x, 21, z, 8.4, 12.4, "#eef8ff", 3.4);
  } else if (theme === "campus") {
    // Sunlit warm facades on two sides bounce light into the passage.
    panel(0, 3, -34, 70, 13, "#efe0c8", 1.15);
    panel(36, 3, 8, 44, 12, "#e2bfa0", 0.85);
    panel(0, 4, -33, 60, 3, "#4f8f98", 0.7);
  } else {
    // A low tree line keeps the horizon from reflecting as an empty band.
    for (let i = 0; i < 14; i++) {
      const a = (i / 14) * Math.PI * 2;
      panel(
        Math.cos(a) * 40,
        1.5,
        Math.sin(a) * 40,
        15,
        8 + (i % 3) * 3,
        i % 2 ? "#5f7440" : "#81854a",
        0.55,
      );
    }
  }
  const generator = new THREE.PMREMGenerator(renderer);
  const target = generator.fromScene(box, 0.025, 0.1, 100);
  target.texture.name = `${theme}-environment`;
  generator.dispose();
  for (const geometry of geometries) geometry.dispose();
  for (const material of materials) material.dispose();
  return target;
}

const environments = new WeakMap<
  THREE.WebGLRenderer,
  Map<Theme, THREE.WebGLRenderTarget>
>();

/** Prefiltered environment map, generated once per renderer and theme. */
export function getCourseEnvironment(
  renderer: THREE.WebGLRenderer,
  theme: Theme,
): THREE.Texture {
  let cache = environments.get(renderer);
  if (!cache) environments.set(renderer, (cache = new Map()));
  let target = cache.get(theme);
  if (!target) cache.set(theme, (target = renderEnvironment(renderer, theme)));
  return target.texture;
}

/** Frees the cached environments and skies. Only for full application teardown. */
export function disposeCourseEnvironments(renderer: THREE.WebGLRenderer): void {
  for (const target of environments.get(renderer)?.values() ?? [])
    target.dispose();
  environments.delete(renderer);
  for (const sky of skies.values()) sky.dispose();
  skies.clear();
}

/**
 * Applies one course's sky, reflections, fog, exposure and light rig. Call the
 * returned function before loading another course; cached maps stay warm.
 */
export function applyCourseLighting(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  sun: THREE.DirectionalLight,
  hemisphere: THREE.HemisphereLight,
  track: Track,
  shadowRig?: ShadowRig,
): () => void {
  const look = COURSE_LOOKS[track.theme];
  const environment = getCourseEnvironment(renderer, track.theme);
  scene.environment = environment;
  scene.environmentIntensity = look.environmentIntensity;
  scene.background = new THREE.Color(look.haze);
  scene.fog = new THREE.Fog(look.haze, look.fogNear, look.fogFar);
  renderer.toneMappingExposure = look.exposure;

  sun.color.set(look.sun.color);
  sun.intensity = look.sun.intensity;
  sun.position.set(...look.sun.offset).add(sun.target.position);
  shadowRig?.setOffset(...look.sun.offset);
  hemisphere.color.set(look.hemisphere.sky);
  hemisphere.groundColor.set(look.hemisphere.ground);
  hemisphere.intensity = look.hemisphere.intensity;

  const geometry = new THREE.SphereGeometry(200, 32, 20);
  const material = new THREE.MeshBasicMaterial({
    map: skyTexture(track.theme),
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    toneMapped: false,
  });
  const dome = new THREE.Mesh(geometry, material);
  dome.name = "course-sky";
  dome.frustumCulled = false;
  dome.matrixAutoUpdate = false;
  // Drawn after other opaque objects, so hidden sky pixels cost nothing.
  dome.renderOrder = 1000;
  dome.onBeforeRender = (_renderer, _scene, camera) => {
    dome.matrixWorld.makeTranslation(
      camera.matrixWorld.elements[12],
      camera.matrixWorld.elements[13],
      camera.matrixWorld.elements[14],
    );
  };
  scene.add(dome);

  return () => {
    dome.removeFromParent();
    geometry.dispose();
    material.dispose();
    if (scene.environment === environment) scene.environment = null;
  };
}
