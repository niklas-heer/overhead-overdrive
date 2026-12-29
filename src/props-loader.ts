import * as THREE from "three";
import { StaticBatchBuilder } from "./render-kit.ts";

export interface PropAnchor {
  x: number;
  z: number;
  scale?: number;
  rot?: number;
  y?: number;
  shadow?: boolean;
}

export interface CoursePropAnchors {
  trees: PropAnchor[];
  bikes: PropAnchor[];
  plants: PropAnchor[];
}

interface NormalizedProp {
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
}

const propCache = new Map<string, Promise<NormalizedProp | null>>();

function loadProp(url: string): Promise<NormalizedProp | null> {
  if (typeof window === "undefined") return Promise.resolve(null);
  let pending = propCache.get(url);
  if (!pending) {
    pending = (async () => {
      try {
        const { GLTFLoader } = await import(
          "three/examples/jsm/loaders/GLTFLoader.js"
        );
        const loader = new GLTFLoader();
        const gltf = await loader.loadAsync(url);
        let mesh: THREE.Mesh | null = null;
        gltf.scene.traverse((obj) => {
          if (!mesh && obj instanceof THREE.Mesh && obj.geometry) {
            mesh = obj;
          }
        });
        if (!mesh) return null;
        const m = mesh as THREE.Mesh;
        m.updateWorldMatrix(true, false);
        const geo = m.geometry;
        geo.applyMatrix4(m.matrixWorld);
        geo.computeBoundingBox();
        const box = geo.boundingBox;
        if (box) {
          const cx = (box.min.x + box.max.x) * 0.5;
          const cz = (box.min.z + box.max.z) * 0.5;
          const h = Math.max(0.001, box.max.y - box.min.y);
          geo.translate(-cx, -box.min.y, -cz);
          const s = 1 / h;
          geo.scale(s, s, s);
        }
        geo.computeBoundingBox();
        geo.computeBoundingSphere();

        const rawMat = Array.isArray(m.material) ? m.material[0] : m.material;
        const mat =
          rawMat ??
          new THREE.MeshStandardMaterial({ roughness: 0.78, metalness: 0.05 });
        if (mat instanceof THREE.MeshStandardMaterial) {
          mat.roughness = Math.max(mat.roughness, 0.58);
          mat.envMapIntensity = 0.75;
        }
        // Dispose any secondary meshes inside the GLB that we did not pick.
        gltf.scene.traverse((obj) => {
          if (obj instanceof THREE.Mesh && obj !== m) {
            if (obj.geometry && obj.geometry !== geo) obj.geometry.dispose();
            const mats = Array.isArray(obj.material)
              ? obj.material
              : [obj.material];
            for (const other of mats) {
              if (other && other !== mat) other.dispose();
            }
          }
        });
        return { geometry: geo, material: mat };
      } catch {
        return null;
      }
    })();
    propCache.set(url, pending);
  }
  return pending;
}

export interface AttachedPropsHandle {
  group: THREE.Group;
  dispose: () => void;
}

/**
 * Asynchronously upgrades course prop anchors with stylized low-poly PBR GLB
 * models generated via Higgsfield, instanced via StaticBatchBuilder for tiny
 * draw-call overhead. Calls `onTreesLoaded` once the oak trees attach so any
 * procedural fallback trees can be hidden cleanly.
 */
export function attachCourseProps(
  scene: THREE.Scene,
  anchors: CoursePropAnchors | undefined,
  options?: {
    onTreesLoaded?: () => void;
    onBikesLoaded?: () => void;
    onPlantsLoaded?: () => void;
  },
): AttachedPropsHandle {
  const group = new THREE.Group();
  group.name = "course-hero-props";
  scene.add(group);
  let disposed = false;

  if (!anchors || typeof window === "undefined") {
    return {
      group,
      dispose: () => {
        disposed = true;
        scene.remove(group);
      },
    };
  }

  const dummy = new THREE.Object3D();
  const tint = new THREE.Color();

  const mount = async (
    url: string,
    list: PropAnchor[],
    targetHeight: number,
    opts: {
      chunkSize?: number;
      tintSpread?: boolean;
      castShadow?: boolean;
      onLoaded?: () => void;
    },
  ) => {
    if (!list.length) return;
    const prop = await loadProp(url);
    if (!prop || disposed) return;

    const defaultCast = opts.castShadow ?? true;
    const batch = new StaticBatchBuilder();
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      const s = targetHeight * (a.scale ?? 1);
      dummy.position.set(a.x, a.y ?? 0, a.z);
      dummy.rotation.set(0, a.rot ?? (i * 2.39996) % (Math.PI * 2), 0);
      dummy.scale.set(s, s, s);
      dummy.updateMatrix();
      const castShadow = a.shadow !== undefined ? a.shadow : defaultCast;
      if (opts.tintSpread) {
        const shade = 0.88 + ((i * 37) % 100) * 0.0024;
        const warm = 0.96 + ((i * 17) % 100) * 0.0008;
        tint.setRGB(shade * warm, shade, shade * 0.94);
        batch.add(prop.geometry, prop.material, dummy.matrix, {
          castShadow,
          receiveShadow: true,
          chunkSize: opts.chunkSize ?? 0,
          color: tint,
        });
      } else {
        batch.add(prop.geometry, prop.material, dummy.matrix, {
          castShadow,
          receiveShadow: true,
          chunkSize: opts.chunkSize ?? 0,
        });
      }
    }
    batch.build(group);
    opts.onLoaded?.();
  };

  void mount("/models/park-tree.glb", anchors.trees, 6.4, {
    chunkSize: 22,
    tintSpread: true,
    castShadow: true,
    onLoaded: options?.onTreesLoaded,
  });
  void mount("/models/school-bike.glb", anchors.bikes, 1.08, {
    chunkSize: 20,
    castShadow: false,
    onLoaded: options?.onBikesLoaded,
  });
  void mount("/models/atrium-plant.glb", anchors.plants, 1.85, {
    chunkSize: 24,
    castShadow: false,
    onLoaded: options?.onPlantsLoaded,
  });

  return {
    group,
    dispose: () => {
      disposed = true;
      scene.remove(group);
      for (const child of group.children) {
        if (child instanceof THREE.InstancedMesh) child.dispose();
      }
      group.clear();
    },
  };
}
