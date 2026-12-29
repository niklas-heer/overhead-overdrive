import * as THREE from "three";
import {
  addFade,
  fadeMaterial,
  hideInstance,
  mergeParts,
  place,
  pooledMesh,
  type MeshPart,
} from "./effects";
import {
  ITEM_INFO,
  type ItemEvent,
  type ItemKind,
  type ItemSystem,
} from "./items";
import { TrackedResources } from "./render-kit";

const BEAMS = 12;
const BURSTS = 10;
const BEAM_LIFE = 0.19;
const BURST_LIFE = 0.45;
const SHIELD_PULSE = 0.5;
const CREAM = "#fff2d7";
const DARK = "#293b43";

type Batch = {
  mesh: THREE.InstancedMesh;
  fade: THREE.InstancedBufferAttribute;
};
/** Where a laser clips on. Resolved once per model, never searched per frame. */
type Mount = { anchor: THREE.Object3D; offset: THREE.Vector3 };
type Burst = { life: number; x: number; y: number; z: number; tick: boolean };

const HEAD_MOUNT = new THREE.Vector3(0.33, 0, 0.05);
const MAST_MOUNT = new THREE.Vector3(0.33, 1.2, 0.4);
const UP = new THREE.Vector3(0, 1, 0);

function findMount(vehicle: THREE.Object3D | undefined): Mount | null {
  const head = vehicle?.getObjectByName("projector-head");
  if (head) return { anchor: head, offset: HEAD_MOUNT };
  const mast = vehicle?.getObjectByName("mast");
  return mast ? { anchor: mast, offset: MAST_MOUNT } : null;
}

function laserParts(): MeshPart[] {
  // A pocket laser pen, with a clip, push button and bright diode.
  const tilt: [number, number, number] = [0, 0, -0.6];
  const color = ITEM_INFO.laser.color;
  const box = () => new THREE.BoxGeometry(1, 1, 1);
  return [
    {
      geometry: new THREE.CylinderGeometry(0.1, 0.1, 0.9, 12),
      color: DARK,
      matrix: place(0, 0, 0, tilt),
    },
    {
      geometry: new THREE.CylinderGeometry(0.105, 0.105, 0.17, 12),
      color,
      glow: 0.25,
      matrix: place(Math.sin(0.6) * 0.41, Math.cos(0.6) * 0.41, 0, tilt),
    },
    {
      geometry: new THREE.SphereGeometry(0.065, 10, 8),
      color,
      glow: 1.4,
      matrix: place(Math.sin(0.6) * 0.52, Math.cos(0.6) * 0.52, 0),
    },
    {
      geometry: box(),
      color: CREAM,
      matrix: place(0.1, 0.2, 0.105, tilt, [0.065, 0.33, 0.035]),
    },
    {
      geometry: box(),
      color,
      glow: 0.25,
      matrix: place(0.06, 0.06, 0.105, [0, 0, 0], [0.09, 0.15, 0.04]),
    },
  ];
}

function shieldParts(): MeshPart[] {
  // An acetate sheet folded into the familiar shield silhouette.
  const shape = new THREE.Shape();
  shape.moveTo(-0.43, 0.43);
  shape.lineTo(0.43, 0.43);
  shape.lineTo(0.37, -0.13);
  shape.quadraticCurveTo(0.23, -0.37, 0, -0.54);
  shape.quadraticCurveTo(-0.23, -0.37, -0.37, -0.13);
  shape.closePath();
  const sheet = new THREE.ExtrudeGeometry(shape, {
    depth: 0.065,
    bevelEnabled: true,
    bevelThickness: 0.025,
    bevelSize: 0.025,
    bevelSegments: 1,
    steps: 1,
  });
  const box = () => new THREE.BoxGeometry(1, 1, 1);
  return [
    { geometry: sheet, color: ITEM_INFO.shield.color, glow: 0.2 },
    {
      geometry: sheet,
      color: "#dcfff4",
      alpha: 0.5,
      matrix: place(0, 0, 0.055, [0, 0, 0], [0.77, 0.77, 0.6]),
    },
    {
      geometry: box(),
      color: DARK,
      matrix: place(0, 0.43, 0.11, [0, 0, 0], [0.34, 0.1, 0.09]),
    },
    {
      geometry: box(),
      color: CREAM,
      matrix: place(-0.1, -0.09, 0.15, [0, 0, 0.75], [0.1, 0.28, 0.04]),
    },
    {
      geometry: box(),
      color: CREAM,
      matrix: place(0.08, -0.015, 0.15, [0, 0, -0.55], [0.1, 0.46, 0.04]),
    },
  ];
}

function turboParts(): MeshPart[] {
  // A school physics capacitor: two terminals and a tiny lightning emblem.
  const bolt = new THREE.Shape();
  bolt.moveTo(0.07, 0.24);
  bolt.lineTo(-0.14, -0.015);
  bolt.lineTo(-0.005, -0.015);
  bolt.lineTo(-0.08, -0.25);
  bolt.lineTo(0.16, 0.035);
  bolt.lineTo(0.025, 0.035);
  bolt.closePath();
  const box = () => new THREE.BoxGeometry(1, 1, 1);
  return [
    {
      geometry: new THREE.CylinderGeometry(0.3, 0.3, 0.67, 16),
      color: ITEM_INFO.turbo.color,
      glow: 0.2,
    },
    {
      geometry: new THREE.CylinderGeometry(0.305, 0.305, 0.1, 16),
      color: DARK,
      matrix: place(0, 0.37, 0),
    },
    {
      geometry: box(),
      color: CREAM,
      matrix: place(-0.12, 0.48, 0, [0, 0, 0], [0.09, 0.16, 0.09]),
    },
    {
      geometry: box(),
      color: CREAM,
      matrix: place(0.12, 0.46, 0, [0, 0, 0], [0.09, 0.12, 0.09]),
    },
    {
      geometry: new THREE.ShapeGeometry(bolt),
      color: DARK,
      matrix: place(0, 0, 0.306),
    },
  ];
}

const PICKUP_PARTS: Record<ItemKind, () => MeshPart[]> = {
  laser: laserParts,
  shield: shieldParts,
  turbo: turboParts,
};

/** The quiz board as a teacher would draw it: rings, tick marks and a title tab. */
function quizDiagram(): THREE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 640;
  const c = canvas.getContext("2d");
  if (c) {
    const x = 256,
      y = 384;
    c.lineCap = c.lineJoin = "round";
    c.fillStyle = "rgba(255, 246, 224, 0.2)";
    c.beginPath();
    c.arc(x, y, 236, 0, Math.PI * 2);
    c.fill();
    c.strokeStyle = "rgba(23, 44, 49, 0.62)";
    c.lineWidth = 4;
    for (const radius of [228, 120]) {
      c.beginPath();
      c.arc(x, y, radius, 0, Math.PI * 2);
      c.stroke();
    }
    for (let i = 0; i < 36; i++) {
      const angle = (i * Math.PI) / 18,
        inner = i % 9 === 0 ? 184 : i % 3 === 0 ? 202 : 214;
      c.lineWidth = i % 9 === 0 ? 7 : 4;
      c.beginPath();
      c.moveTo(x + Math.cos(angle) * inner, y + Math.sin(angle) * inner);
      c.lineTo(x + Math.cos(angle) * 228, y + Math.sin(angle) * 228);
      c.stroke();
    }
    c.lineWidth = 3;
    c.setLineDash([12, 11]);
    c.beginPath();
    c.moveTo(x - 176, y);
    c.lineTo(x + 176, y);
    c.moveTo(x, y - 176);
    c.lineTo(x, y + 176);
    c.stroke();
    c.setLineDash([]);
    c.fillStyle = "#172c31";
    c.fillRect(66, 22, 380, 92);
    c.strokeStyle = "#ff90a2";
    c.lineWidth = 6;
    c.strokeRect(75, 31, 362, 74);
    c.fillStyle = "#ffdbe1";
    c.font = '900 52px "Trebuchet MS", Arial, sans-serif';
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.fillText("POP QUIZ", 256, 71);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

/** Clear acetate: bright only at its rim, with a ripple around a blocked shot. */
function acetateMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { time: { value: 0 } },
    transparent: true,
    depthWrite: false,
    toneMapped: false,
    vertexShader: `
      attribute float fade;
      attribute vec4 ripple;
      varying float vFade;
      varying vec4 vRipple;
      varying vec3 vNormalView;
      varying vec3 vToEye;
      varying vec3 vLocal;
      void main() {
        vec4 view = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
        vFade = fade;
        vRipple = ripple;
        vNormalView = normalMatrix * mat3(instanceMatrix) * normal;
        vToEye = -view.xyz;
        vLocal = position;
        gl_Position = projectionMatrix * view;
      }`,
    fragmentShader: `
      uniform float time;
      varying float vFade;
      varying vec4 vRipple;
      varying vec3 vNormalView;
      varying vec3 vToEye;
      varying vec3 vLocal;
      void main() {
        vec3 local = normalize(vLocal);
        float facing = abs(dot(normalize(vNormalView), normalize(vToEye)));
        float rim = pow(1.0 - facing, 2.6);
        float sheen = smoothstep(0.93, 1.0,
          sin(local.x * 3.0 + local.y * 5.0 - time * 1.7)) * 0.13;
        float ring = 0.0;
        if (vRipple.w > 0.0) {
          float angle = acos(clamp(dot(local, vRipple.xyz), -1.0, 1.0));
          float age = 1.0 - vRipple.w;
          ring = smoothstep(0.2, 0.0, abs(angle - age * 2.1)) * vRipple.w
            + smoothstep(0.4, 0.0, angle) * vRipple.w * vRipple.w * 0.5;
        }
        vec3 color = mix(vec3(0.144, 1.0, 0.77), vec3(1.0), clamp(ring + rim * 0.35, 0.0, 1.0));
        float alpha = (0.045 + rim * 0.72 + sheen + ring * 0.85) * vFade;
        gl_FragColor = vec4(color, min(alpha, 0.92));
        #include <colorspace_fragment>
      }`,
  });
}

/**
 * Draws every supply, quiz target, mounted laser, beam, strike and shield.
 * One instanced batch per kind of thing, allocated once for the whole race.
 */
export class ItemView {
  readonly group = new THREE.Group();
  private readonly tracked = new TrackedResources();
  private readonly batches: THREE.InstancedMesh[] = [];
  private readonly supplyMaterial: THREE.MeshStandardMaterial;
  private readonly glowMaterial: THREE.MeshBasicMaterial;

  private readonly pickups: Batch[] = [];
  /** Per pickup: its batch, its slot there, and its last drawn opacity. */
  private readonly pickupBatch: Batch[] = [];
  private readonly pickupSlot: number[] = [];
  private readonly pickupFade: Float32Array;
  private readonly pickupGrowth: Float32Array;
  private readonly rings: Batch | null = null;

  private readonly targets: Batch | null = null;
  private readonly diagrams: Batch | null = null;
  private readonly targetFade: Float32Array;

  /** Empty anchors carry the transforms; one batch draws the visible pens. */
  private readonly pointers: THREE.Group[] = [];
  private readonly mounts: (Mount | null)[] = [];
  private readonly pens: Batch;

  private readonly shields: Batch;
  private readonly shieldMaterial: THREE.ShaderMaterial;
  private readonly ripple: THREE.InstancedBufferAttribute;
  private readonly shieldPulse: Float32Array;
  private readonly shieldFade: Float32Array;

  private readonly beams: Batch;
  private readonly beamLife = new Float32Array(BEAMS);
  private readonly beamFrom: THREE.Vector3[];
  private readonly beamTo: THREE.Vector3[];
  private beamCursor = 0;
  private activeBeams = 0;

  private readonly strikes: Batch;
  private readonly ticks: Batch;
  private readonly bursts: Burst[];
  private burstCursor = 0;
  private activeBursts = 0;

  private time = 0;
  private readonly dummy = new THREE.Object3D();
  private readonly color = new THREE.Color();
  private readonly attachmentRotation = new THREE.Quaternion();
  private readonly groupRotation = new THREE.Quaternion();
  private readonly direction = new THREE.Vector3();

  constructor(
    scene: THREE.Scene,
    private readonly items: ItemSystem,
    vehicles: readonly THREE.Object3D[] = [],
  ) {
    this.group.name = "race-equipment";
    scene.add(this.group);
    this.supplyMaterial = this.tracked.mat(
      fadeMaterial(
        new THREE.MeshStandardMaterial({
          vertexColors: true,
          transparent: true,
          roughness: 0.42,
          metalness: 0.25,
        }),
      ),
    );
    this.glowMaterial = this.tracked.mat(
      fadeMaterial(
        new THREE.MeshBasicMaterial({
          vertexColors: true,
          transparent: true,
          depthWrite: false,
          side: THREE.DoubleSide,
          // Otherwise three draws transparent double-sided batches twice.
          forceSinglePass: true,
          toneMapped: false,
        }),
      ),
    );

    const count = items.pickups.length;
    this.pickupFade = new Float32Array(count);
    this.pickupGrowth = new Float32Array(count).fill(1);
    for (const kind of ["laser", "shield", "turbo"] as const) {
      const members = items.pickups.filter((p) => p.kind === kind).length;
      if (members === 0) continue;
      const batch = this.batch(
        `supply-${kind}`,
        mergeParts(PICKUP_PARTS[kind]()),
        this.supplyMaterial,
        members,
      );
      let slot = 0;
      items.pickups.forEach((p, i) => {
        if (p.kind !== kind) return;
        this.pickupBatch[i] = batch;
        this.pickupSlot[i] = slot++;
      });
      this.pickups.push(batch);
    }
    if (count > 0) {
      const flat = place(0, 0, 0, [-Math.PI / 2, 0, 0]);
      this.rings = this.batch(
        "supply-rings",
        mergeParts([
          {
            geometry: new THREE.TorusGeometry(0.48, 0.025, 5, 28),
            color: "#ffffff",
            alpha: 0.62,
            matrix: flat,
          },
          {
            geometry: new THREE.CircleGeometry(0.46, 28),
            color: "#ffffff",
            alpha: 0.13,
            matrix: flat,
          },
        ]),
        this.glowMaterial,
        count,
      );
      items.pickups.forEach((p, i) => {
        this.rings!.mesh.setMatrixAt(i, place(p.x, 0.125, p.z));
        this.rings!.mesh.setColorAt(i, this.color.set(ITEM_INFO[p.kind].color));
      });
    }

    const targetCount = items.targets.length;
    this.targetFade = new Float32Array(targetCount);
    if (targetCount > 0) {
      const color = "#ff4f6c";
      this.targets = this.batch(
        "quiz-targets",
        mergeParts([
          {
            geometry: new THREE.TorusGeometry(0.49, 0.045, 6, 32),
            color,
            alpha: 0.88,
          },
          {
            geometry: new THREE.TorusGeometry(0.23, 0.025, 5, 24),
            color,
            alpha: 0.88,
          },
          {
            geometry: new THREE.CircleGeometry(0.055, 12),
            color,
            alpha: 0.88,
          },
        ]),
        this.glowMaterial,
        targetCount,
      );
      const map = quizDiagram();
      if (map) {
        this.tracked.tex(map);
        const scale = 1.42 / 456;
        this.diagrams = this.batch(
          "quiz-diagrams",
          // Offset so the drawn rings share the target's centre.
          new THREE.PlaneGeometry(512 * scale, 640 * scale).translate(
            0,
            64 * scale,
            -0.03,
          ),
          this.tracked.mat(
            fadeMaterial(
              new THREE.MeshBasicMaterial({
                map,
                transparent: true,
                depthWrite: false,
                toneMapped: false,
              }),
            ),
          ),
          targetCount,
        );
        this.targets.mesh.renderOrder = 1;
      }
    }

    // The anchors come first: they are what mounts and tests look for.
    const racers = items.equipment.length;
    for (let i = 0; i < racers; i++) {
      const pointer = new THREE.Group();
      pointer.name = "laser-mount";
      pointer.visible = false;
      this.group.add(pointer);
      this.pointers.push(pointer);
      this.mounts.push(findMount(vehicles[i]));
    }
    this.pens = this.batch(
      "mounted-lasers",
      mergeParts([
        {
          geometry: new THREE.CylinderGeometry(0.065, 0.075, 0.55, 12),
          color: "#263a42",
          matrix: place(0, 0, 0, [Math.PI / 2, 0, 0]),
        },
        {
          // A visible clamp connects the pen to the projector head.
          geometry: new THREE.BoxGeometry(0.17, 0.07, 0.09),
          color: "#98a8a8",
          matrix: place(-0.07, 0, -0.12),
        },
        {
          geometry: new THREE.SphereGeometry(0.068, 10, 8),
          color: "#ff4165",
          glow: 1.6,
          matrix: place(0, 0, 0.29),
        },
      ]),
      this.supplyMaterial,
      racers,
      1,
    );

    this.shieldPulse = new Float32Array(racers);
    this.shieldFade = new Float32Array(racers);
    this.shieldMaterial = this.tracked.mat(acetateMaterial());
    const shell = new THREE.SphereGeometry(1.15, 28, 18);
    this.ripple = new THREE.InstancedBufferAttribute(
      new Float32Array(racers * 4),
      4,
    );
    this.ripple.setUsage(THREE.DynamicDrawUsage);
    shell.setAttribute("ripple", this.ripple);
    this.shields = this.batch("shields", shell, this.shieldMaterial, racers);
    this.shields.mesh.renderOrder = 2;

    // Halo first, core last: without depth writes the white core stays crisp.
    const tube = (radius: number) =>
      new THREE.CylinderGeometry(radius, radius, 1, 8, 1, true);
    this.beams = this.batch(
      "laser-beams",
      mergeParts([
        { geometry: tube(0.13), color: "#ff2f5c", alpha: 0.14 },
        { geometry: tube(0.075), color: "#ff4069", alpha: 0.42 },
        { geometry: tube(0.03), color: "#ffffff" },
      ]),
      this.glowMaterial,
      BEAMS,
    );
    this.beams.mesh.renderOrder = 3;
    this.beamFrom = Array.from({ length: BEAMS }, () => new THREE.Vector3());
    this.beamTo = Array.from({ length: BEAMS }, () => new THREE.Vector3());

    const strike: MeshPart[] = [
      {
        geometry: new THREE.RingGeometry(0.5, 0.66, 32),
        color: "#ffffff",
        alpha: 0.3,
      },
      { geometry: new THREE.RingGeometry(0.66, 0.74, 32), color: "#ffffff" },
    ];
    for (let i = 0; i < 8; i++) {
      const angle = (i * Math.PI) / 4;
      strike.push({
        geometry: new THREE.PlaneGeometry(0.05, 0.22),
        color: "#ffffff",
        matrix: place(Math.sin(angle) * 0.93, Math.cos(angle) * 0.93, 0, [
          0,
          0,
          -angle,
        ]),
      });
    }
    this.strikes = this.batch(
      "strike-rings",
      mergeParts(strike),
      this.glowMaterial,
      BURSTS,
    );
    this.ticks = this.batch(
      "quiz-ticks",
      mergeParts([
        {
          geometry: new THREE.PlaneGeometry(0.13, 0.34),
          color: "#2f9e6b",
          matrix: place(-0.19, -0.1, 0.01, [0, 0, 0.75]),
        },
        {
          geometry: new THREE.PlaneGeometry(0.13, 0.68),
          color: "#2f9e6b",
          matrix: place(0.12, 0.04, 0.01, [0, 0, -0.6]),
        },
      ]),
      this.glowMaterial,
      BURSTS,
    );
    this.strikes.mesh.renderOrder = this.ticks.mesh.renderOrder = 4;
    // Allocate instance colours now, so the first strike cannot recompile.
    this.strikes.mesh.setColorAt(0, this.color.set("#ffffff"));
    this.bursts = Array.from({ length: BURSTS }, () => ({
      life: 0,
      x: 0,
      y: 0,
      z: 0,
      tick: false,
    }));
  }

  private batch(
    name: string,
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    count: number,
    opacity = 0,
  ): Batch {
    this.tracked.geo(geometry);
    const fade = addFade(geometry, count, opacity);
    const mesh = pooledMesh(geometry, material, count);
    mesh.name = name;
    mesh.visible = false;
    this.group.add(mesh);
    this.batches.push(mesh);
    return { mesh, fade };
  }

  event(event: ItemEvent) {
    const to = event.to;
    if (event.type === "laser" && event.from && to) {
      const i = this.beamCursor;
      this.beamCursor = (i + 1) % BEAMS;
      const pointer = this.pointers[event.owner];
      if (pointer) {
        this.attachPointer(event.owner);
        pointer.localToWorld(this.beamFrom[i].set(0, 0, 0.32));
      } else this.beamFrom[i].set(event.from.x, 2.25, event.from.z);
      this.beamTo[i].set(to.x, 1.5, to.z);
      if (this.beamLife[i] <= 0) this.activeBeams++;
      this.beamLife[i] = BEAM_LIFE;
      this.writeBeam(i);
    }
    if (event.type === "pickup") {
      const state = this.items.equipment[event.owner]?.state;
      if (state && event.kind)
        this.burst(state.x, 1.16, state.z, ITEM_INFO[event.kind].color);
    }
    if (!to) return;
    if (event.type === "hit") this.burst(to.x, 1.5, to.z, "#ffca6b");
    else if (event.type === "target")
      this.burst(to.x, 1.55, to.z, "#ffca6b", true);
    else if (event.type === "blocked") {
      this.burst(to.x, 1.5, to.z, "#6affe4");
      const victim = this.items.equipment[event.victim ?? -1];
      if (!victim) return;
      // The rules drop the shield at once; let the sheet ring before it goes.
      this.shieldPulse[event.victim!] = SHIELD_PULSE;
      this.direction
        .set(to.x - victim.state.x, 0.12, to.z - victim.state.z)
        .normalize();
      this.ripple.setXYZW(
        event.victim!,
        this.direction.x,
        this.direction.y,
        this.direction.z,
        1,
      );
    }
  }

  update(dt: number, camera: THREE.Camera, visible: boolean) {
    this.group.visible = visible;
    if (!visible) return;
    this.time += dt;
    this.updatePickups(dt, camera);
    this.updateTargets(camera);
    this.updatePens();
    this.updateShields(dt);
    if (this.activeBeams > 0) this.updateBeams(dt);
    if (this.activeBursts > 0) this.updateBursts(dt, camera);
  }

  private updatePickups(dt: number, camera: THREE.Camera) {
    if (!this.rings) return;
    for (const batch of this.pickups) batch.mesh.visible = false;
    let shown = false,
      ringsDirty = false;
    for (let i = 0; i < this.pickupBatch.length; i++) {
      const p = this.items.pickups[i],
        { mesh, fade } = this.pickupBatch[i],
        slot = this.pickupSlot[i];
      const dx = camera.position.x - p.x,
        dz = camera.position.z - p.z;
      const proximity = THREE.MathUtils.smoothstep(
        // Math.hypot returns a boxed number, so the per-frame loops avoid it.
        Math.sqrt(dx * dx + camera.position.y ** 2 + dz * dz),
        3.5,
        7,
      );
      const opacity = p.cooldown === 0 && proximity > 0.02 ? proximity : 0;
      if (p.cooldown > 0) this.pickupGrowth[i] = 0;
      else if (this.pickupGrowth[i] < 1)
        this.pickupGrowth[i] = Math.min(1, this.pickupGrowth[i] + dt * 3);
      if (opacity !== this.pickupFade[i]) {
        this.pickupFade[i] = opacity;
        fade.setX(slot, opacity);
        fade.needsUpdate = true;
        this.rings.fade.setX(i, opacity);
        ringsDirty = true;
        if (opacity === 0) {
          hideInstance(mesh, slot);
          mesh.instanceMatrix.needsUpdate = true;
        }
      }
      if (opacity === 0) continue;
      shown = mesh.visible = true;
      // Face approaching players, with a gentle display-case sway.
      this.dummy.position.set(
        p.x,
        1.16 + Math.sin(this.time * 2 + i) * 0.09,
        p.z,
      );
      this.dummy.rotation.set(
        0,
        Math.atan2(dx, dz) + Math.sin(this.time * 1.1 + i) * 0.22,
        Math.sin(this.time * 1.3 + i) * 0.06,
      );
      // Restocked supplies pop in with a small overshoot.
      const g = this.pickupGrowth[i];
      this.dummy.scale.setScalar(
        Math.max(0.01, g + Math.sin(g * Math.PI) * 0.25),
      );
      this.dummy.updateMatrix();
      mesh.setMatrixAt(slot, this.dummy.matrix);
      mesh.instanceMatrix.needsUpdate = true;
    }
    this.rings.mesh.visible = shown;
    if (ringsDirty) this.rings.fade.needsUpdate = true;
  }

  private updateTargets(camera: THREE.Camera) {
    if (!this.targets) return;
    let shown = false;
    for (let i = 0; i < this.targetFade.length; i++) {
      const t = this.items.targets[i];
      this.dummy.position.set(t.x, 1.55, t.z);
      const proximity = THREE.MathUtils.smoothstep(
        camera.position.distanceTo(this.dummy.position),
        3,
        6.5,
      );
      const opacity = t.cooldown === 0 && proximity > 0.02 ? proximity : 0;
      if (opacity !== this.targetFade[i]) {
        this.targetFade[i] = opacity;
        this.targets.fade.setX(i, opacity);
        this.targets.fade.needsUpdate = true;
        if (this.diagrams) {
          this.diagrams.fade.setX(i, opacity);
          this.diagrams.fade.needsUpdate = true;
        }
      }
      if (opacity === 0) continue;
      shown = true;
      this.dummy.scale.setScalar(1);
      this.dummy.lookAt(camera.position);
      this.dummy.updateMatrix();
      this.targets.mesh.setMatrixAt(i, this.dummy.matrix);
      this.diagrams?.mesh.setMatrixAt(i, this.dummy.matrix);
    }
    this.targets.mesh.visible = shown;
    if (shown) this.targets.mesh.instanceMatrix.needsUpdate = true;
    if (!this.diagrams) return;
    this.diagrams.mesh.visible = shown;
    if (shown) this.diagrams.mesh.instanceMatrix.needsUpdate = true;
  }

  private updatePens() {
    const { mesh } = this.pens;
    let shown = false,
      dirty = false;
    for (let i = 0; i < this.pointers.length; i++) {
      const e = this.items.equipment[i],
        pointer = this.pointers[i];
      const wasVisible = pointer.visible;
      pointer.visible = e.active && e.item === "laser";
      if (pointer.visible) {
        this.attachPointer(i);
        mesh.setMatrixAt(i, pointer.matrix);
        shown = dirty = true;
      } else if (wasVisible) {
        hideInstance(mesh, i);
        dirty = true;
      }
    }
    mesh.visible = shown;
    if (dirty) mesh.instanceMatrix.needsUpdate = true;
  }

  private updateShields(dt: number) {
    const { mesh, fade } = this.shields;
    let shown = false;
    for (let i = 0; i < this.shieldPulse.length; i++) {
      const e = this.items.equipment[i];
      const pulse = Math.max(0, this.shieldPulse[i] - dt);
      const pulsing = this.shieldPulse[i] > 0;
      this.shieldPulse[i] = pulse;
      if (pulsing) {
        this.ripple.setW(i, pulse / SHIELD_PULSE);
        this.ripple.needsUpdate = true;
      }
      let opacity = 0;
      if (e.active && e.shield > 0)
        // The last second flickers, so its owner can see it running out.
        opacity = e.shield < 1 ? 0.65 + Math.sin(this.time * 22) * 0.35 : 1;
      else if (e.active) opacity = pulse / SHIELD_PULSE;
      if (opacity !== this.shieldFade[i]) {
        if (opacity === 0) {
          hideInstance(mesh, i);
          mesh.instanceMatrix.needsUpdate = true;
        }
        this.shieldFade[i] = opacity;
        fade.setX(i, opacity);
        fade.needsUpdate = true;
      }
      if (opacity === 0) continue;
      shown = true;
      this.dummy.position.set(e.state.x, 1.3, e.state.z);
      this.dummy.rotation.set(0, 0, 0);
      const swell = 1 + (pulse / SHIELD_PULSE) * 0.07;
      this.dummy.scale.set(swell, 1.35 * swell, swell);
      this.dummy.updateMatrix();
      mesh.setMatrixAt(i, this.dummy.matrix);
      mesh.instanceMatrix.needsUpdate = true;
    }
    mesh.visible = shown;
    if (shown) this.shieldMaterial.uniforms.time.value = this.time;
  }

  private updateBeams(dt: number) {
    for (let i = 0; i < BEAMS; i++) {
      if (this.beamLife[i] <= 0) continue;
      this.beamLife[i] -= dt;
      if (this.beamLife[i] <= 0) {
        this.activeBeams--;
        hideInstance(this.beams.mesh, i);
      } else this.writeBeam(i);
    }
    this.beams.mesh.visible = this.activeBeams > 0;
    this.beams.mesh.instanceMatrix.needsUpdate = true;
    this.beams.fade.needsUpdate = true;
  }

  private writeBeam(i: number) {
    const from = this.beamFrom[i],
      to = this.beamTo[i],
      life = Math.max(0, this.beamLife[i] / BEAM_LIFE);
    this.direction.subVectors(to, from);
    const length = this.direction.length();
    this.dummy.position.copy(from).lerp(to, 0.5);
    this.dummy.quaternion.setFromUnitVectors(
      UP,
      this.direction.divideScalar(Math.max(1e-6, length)),
    );
    // It snaps on thick, then thins to a thread.
    const width = 0.3 + life * life * 1.1;
    this.dummy.scale.set(width, length, width);
    this.dummy.updateMatrix();
    this.beams.mesh.setMatrixAt(i, this.dummy.matrix);
    this.beams.fade.setX(i, Math.min(1, life * 1.5));
  }

  private burst(x: number, y: number, z: number, color: string, tick = false) {
    const i = this.burstCursor;
    this.burstCursor = (i + 1) % BURSTS;
    const b = this.bursts[i];
    if (b.life <= 0) this.activeBursts++;
    b.life = BURST_LIFE;
    b.x = x;
    b.y = y;
    b.z = z;
    b.tick = tick;
    if (!tick) hideInstance(this.ticks.mesh, i);
    this.strikes.mesh.setColorAt(i, this.color.set(color));
    this.strikes.mesh.instanceColor!.needsUpdate = true;
  }

  private updateBursts(dt: number, camera: THREE.Camera) {
    let ticking = false;
    for (let i = 0; i < BURSTS; i++) {
      const b = this.bursts[i];
      if (b.life <= 0) continue;
      b.life -= dt;
      if (b.life <= 0) {
        this.activeBursts--;
        hideInstance(this.strikes.mesh, i);
        hideInstance(this.ticks.mesh, i);
        continue;
      }
      const left = b.life / BURST_LIFE,
        eased = 1 - left ** 3;
      this.dummy.position.set(b.x, b.y, b.z);
      this.dummy.quaternion.copy(camera.quaternion);
      this.dummy.scale.setScalar(0.45 + eased * 1.35);
      this.dummy.updateMatrix();
      this.strikes.mesh.setMatrixAt(i, this.dummy.matrix);
      this.strikes.fade.setX(i, Math.min(1, left * 1.6));
      if (!b.tick) continue;
      ticking = true;
      this.dummy.scale.setScalar(1 + Math.sin(left * Math.PI) * 0.35);
      this.dummy.updateMatrix();
      this.ticks.mesh.setMatrixAt(i, this.dummy.matrix);
      this.ticks.fade.setX(i, Math.min(1, left * 2.5));
    }
    this.strikes.mesh.visible = this.activeBursts > 0;
    this.strikes.mesh.instanceMatrix.needsUpdate = true;
    this.strikes.fade.needsUpdate = true;
    this.ticks.mesh.visible = ticking;
    if (!ticking) return;
    this.ticks.mesh.instanceMatrix.needsUpdate = true;
    this.ticks.fade.needsUpdate = true;
  }

  private attachPointer(index: number) {
    const pointer = this.pointers[index],
      mount = this.mounts[index];
    if (mount) {
      mount.anchor.updateWorldMatrix(true, false);
      pointer.position.copy(mount.offset);
      mount.anchor.localToWorld(pointer.position);
      this.group.worldToLocal(pointer.position);
      mount.anchor.getWorldQuaternion(this.attachmentRotation);
      this.group.getWorldQuaternion(this.groupRotation).invert();
      pointer.quaternion
        .copy(this.groupRotation)
        .multiply(this.attachmentRotation);
    } else {
      const s = this.items.equipment[index].state;
      pointer.position.set(
        s.x + Math.cos(s.yaw) * 0.33 - Math.sin(s.yaw) * 0.07,
        2.42,
        s.z - Math.sin(s.yaw) * 0.33 - Math.cos(s.yaw) * 0.07,
      );
      pointer.rotation.set(0, s.yaw, 0);
    }
    pointer.updateWorldMatrix(true, true);
  }

  setVehicle(index: number, vehicle: THREE.Object3D) {
    this.mounts[index] = findMount(vehicle);
  }

  dispose() {
    this.group.removeFromParent();
    // Frees instance buffers; the tracker owns geometry, materials and texture.
    for (const mesh of this.batches) mesh.dispose();
    this.tracked.dispose();
    this.activeBeams = this.activeBursts = 0;
  }
}
