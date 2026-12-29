import * as THREE from "three";
import { DRIFT_READY_CHARGE, type VehicleState } from "./physics.ts";
import type { ProjectorOptics } from "./projector";

export type ProjectorAnimationOptions = {
  idle: boolean;
  stun: number;
  turbo: boolean;
  celebrating: boolean;
  /** Boost is burning right now; implied by `turbo` when omitted. */
  boosting?: boolean;
  /** Thermal lockout; tracked from `state.heat` when omitted. */
  overheated?: boolean;
  /** A caster kick fired this frame; also detected from `driftTurbo`. */
  kick?: boolean;
  /** Overrides the `time` argument. */
  time?: number;
};

type Rig = {
  head?: THREE.Object3D;
  mast?: THREE.Object3D;
  body?: THREE.Object3D;
  casters: THREE.Object3D[];
  wheels: THREE.Object3D[];
  wheelAngle: number;
  hasRider: boolean;
  /** Child count when `hasRider` was cached, so attaching a rider refreshes it. */
  bodyChildren: number;
  optics?: ProjectorOptics;
  /** Smoothed head pose, before the recoil spring is added. */
  headX: number;
  headZ: number;
  recoil: number;
  recoilVelocity: number;
  /** Smoothed optical channels, all 0–1. */
  power: number;
  temperature: number;
  charge: number;
  flash: number;
  overheated: boolean;
  /** Previous-frame values used to detect one-shot events. */
  wasReady: boolean;
  previousTurbo: number;
  previousCollision: number;
};
const rigs = new WeakMap<THREE.Object3D, Rig>();

const CREAM = new THREE.Color("#fff2ca"),
  AMBER = new THREE.Color("#ffd078"),
  OVERDRIVE = new THREE.Color("#ff8448"),
  CHARGE_CYAN = new THREE.Color("#8fe9ff"),
  READY_GOLD = new THREE.Color("#ffc93c"),
  EMBER = new THREE.Color("#d8391c");
const light = new THREE.Color(),
  vent = new THREE.Color();
const { clamp, lerp } = THREE.MathUtils;

function createRig(mesh: THREE.Group): Rig {
  const rig: Rig = {
    head: mesh.getObjectByName("projector-head"),
    mast: mesh.getObjectByName("mast"),
    body: mesh.getObjectByName("body"),
    casters: [],
    wheels: [],
    wheelAngle: 0,
    hasRider: false,
    bodyChildren: -1,
    optics: mesh.userData.optics as ProjectorOptics | undefined,
    headX: 0,
    headZ: 0,
    recoil: 0,
    recoilVelocity: 0,
    power: 0,
    temperature: 0,
    charge: 0,
    flash: 0,
    overheated: false,
    wasReady: false,
    previousTurbo: 0,
    previousCollision: 0,
  };
  mesh.traverse((o) => {
    if (o.name === "caster") rig.casters.push(o);
    if (o.name === "wheel") rig.wheels.push(o);
  });
  return rig;
}

/** Cosmetic animation never changes the steering or collision body. */
export function animateProjector(
  mesh: THREE.Group,
  state: VehicleState,
  dt: number,
  time: number,
  options: ProjectorAnimationOptions,
) {
  let rig = rigs.get(mesh);
  if (!rig) {
    rig = createRig(mesh);
    rigs.set(mesh, rig);
  }
  const clock = options.time ?? time;
  const step = Math.min(dt, 0.06);
  const follow = 1 - Math.exp(-step * 9);
  const idle = options.idle ? Math.sin(clock * 1.1) : 0;
  const charge = clamp(state.driftCharge / DRIFT_READY_CHARGE, 0, 1);
  if (dt > 0) advanceEvents(rig, state, step, options);

  if (rig.body) {
    if (rig.bodyChildren !== rig.body.children.length) {
      rig.bodyChildren = rig.body.children.length;
      rig.hasRider = rig.body.getObjectByName("rider") !== undefined;
    }
    // Limit cosmetic body lean before the longer rider deck could scrape through
    // the floor. Controls and the underlying vehicle dynamics remain unchanged.
    const deckLever =
      Math.abs(state.pitch) * 1.34 + Math.abs(state.roll) * 0.46;
    const tilt = rig.hasRider
      ? Math.min(1, 0.28 / Math.max(0.28, deckLever))
      : 1;
    rig.body.rotation.x = state.pitch * tilt;
    rig.body.rotation.z = -state.roll * tilt;
  }
  if (rig.mast) rig.mast.rotation.z = state.wobble + idle * 0.015;
  if (rig.head) {
    const sleepy = options.stun > 0 ? 0.36 : 0;
    const cheering = options.celebrating ? Math.sin(clock * 7) * 0.14 : 0;
    // Winding up a drift: duck, lean into the corner and tremble when ready.
    const corner = clamp(state.yawRate, -1, 1);
    const tremble = charge >= 1 ? Math.sin(clock * 46) * 0.018 : 0;
    rig.head.rotation.y = lerp(
      rig.head.rotation.y,
      clamp(state.yawRate * 0.32, -0.4, 0.4) +
        corner * charge * 0.12 +
        idle * 0.2,
      follow,
    );
    rig.headX = lerp(
      rig.headX,
      sleepy +
        (options.turbo || options.boosting ? -0.16 : 0) +
        (rig.overheated ? 0.12 : 0) +
        charge * 0.13 +
        cheering +
        state.collision * 0.12,
      follow,
    );
    rig.headZ = lerp(
      rig.headZ,
      -state.wobble * 0.4 -
        corner * charge * 0.16 +
        tremble +
        (options.stun > 0 ? Math.sin(clock * 14) * 0.09 : 0),
      follow,
    );
    rig.head.rotation.x = rig.headX + rig.recoil;
    rig.head.rotation.z = rig.headZ;
    if (rig.optics) {
      if (dt > 0) animateOptics(rig, rig.optics, state, step, clock, options);
    } else {
      const lamp = rig.head.userData.lamp as
        THREE.MeshStandardMaterial | undefined;
      if (lamp)
        lamp.emissiveIntensity =
          options.stun > 0 ? 0.45 : options.turbo ? 2.1 : 1.15;
    }
  }
  rig.wheelAngle += (state.speed * dt) / 0.13;
  for (const wheel of rig.wheels) wheel.rotation.y = rig.wheelAngle;
  for (const caster of rig.casters) {
    const front = caster.position.z > 0;
    caster.rotation.y = lerp(
      caster.rotation.y,
      (front ? state.yawRate * 0.25 : -state.yawRate * 0.1) +
        Math.sin(clock * 28 + caster.position.x * 8) *
          Math.min(0.06, state.speed * 0.003),
      follow,
    );
  }
}

/** Turns state changes into recoil impulses and light flashes. */
function advanceEvents(
  rig: Rig,
  state: VehicleState,
  step: number,
  options: ProjectorAnimationOptions,
) {
  if (options.overheated !== undefined) rig.overheated = options.overheated;
  else if (state.heat >= 0.98) rig.overheated = true;
  else if (state.heat <= 0.4) rig.overheated = false;

  const ready = state.driftCharge >= DRIFT_READY_CHARGE;
  if (ready && !rig.wasReady) rig.flash = Math.max(rig.flash, 0.7);
  if (options.kick || state.driftTurbo > rig.previousTurbo + 0.08) {
    rig.recoilVelocity = -4.6;
    rig.flash = 1;
  }
  // The head dips on impact, then the spring lets it nod back to rest.
  if (state.collision > rig.previousCollision + 0.14)
    rig.recoilVelocity += Math.min(1, state.collision) * 3.2;
  rig.wasReady = ready;
  rig.previousTurbo = state.driftTurbo;
  rig.previousCollision = state.collision;
  rig.flash *= Math.exp(-step * 5.5);

  // Fixed substeps keep the spring stable and similar at any frame rate.
  const substeps = Math.ceil(step / 0.01),
    h = step / substeps;
  for (let i = 0; i < substeps; i++) {
    rig.recoilVelocity += (-rig.recoil * 210 - rig.recoilVelocity * 15) * h;
    rig.recoil = clamp(rig.recoil + rig.recoilVelocity * h, -0.32, 0.32);
  }
}

/** Halogen response: cream at rest, amber under load, orange in overdrive. */
function animateOptics(
  rig: Rig,
  optics: ProjectorOptics,
  state: VehicleState,
  step: number,
  clock: number,
  options: ProjectorAnimationOptions,
) {
  const stunned = options.stun > 0;
  const boosting = !stunned && (options.boosting || options.turbo);
  const heat = clamp(state.heat, 0, 1);
  // Throttle is not part of vehicle state, so road speed stands in for load.
  const load = clamp(state.speed / 22, 0, 1);
  const power = stunned
    ? 0.12
    : rig.overheated
      ? 0.22
      : 0.45 + load * 0.2 + (boosting ? 0.35 : 0);
  const temperature = clamp(
    heat * 0.65 + load * 0.15 + (boosting ? 0.4 : 0),
    0,
    1,
  );
  // A filament flares quickly and cools slowly.
  rig.power = lerp(
    rig.power,
    power,
    1 - Math.exp(-step * (power > rig.power ? 14 : 5)),
  );
  rig.temperature = lerp(
    rig.temperature,
    temperature,
    1 - Math.exp(-step * (temperature > rig.temperature ? 7 : 2.2)),
  );
  rig.charge = lerp(
    rig.charge,
    clamp(state.driftCharge / DRIFT_READY_CHARGE, 0, 1),
    1 - Math.exp(-step * 12),
  );

  if (rig.temperature < 0.5)
    light.lerpColors(CREAM, AMBER, rig.temperature * 2);
  else light.lerpColors(AMBER, OVERDRIVE, rig.temperature * 2 - 1);
  // Cyan builds while charging, then hands over to gold once the kick is ready.
  const ready = state.driftCharge >= DRIFT_READY_CHARGE;
  if (ready) light.lerp(READY_GOLD, 0.55);
  else light.lerp(CHARGE_CYAN, rig.charge * 0.5);
  light.lerp(READY_GOLD, rig.flash * 0.45);

  const flicker =
    stunned || rig.overheated
      ? 0.72 + 0.28 * Math.sin(clock * 31) * Math.sin(clock * 12.7)
      : 1;
  const glow = (rig.power + rig.flash * 0.35) * flicker;
  optics.glassMat.emissive.copy(light);
  optics.glassMat.emissiveIntensity = 0.24 + glow * 0.6;
  optics.lampMat.emissive.copy(light);
  optics.lampMat.emissiveIntensity = 0.35 + glow * 1.7;
  // Additive light over a blue sky reads cold, so bias cooler beams towards amber.
  light.lerp(AMBER, 0.35 * (1 - rig.temperature));
  optics.upBeamMat.color.copy(light);
  optics.upBeamMat.opacity = glow * 0.13;
  optics.fwdBeamMat.color.copy(light);
  optics.fwdBeamMat.opacity = glow * 0.11;

  // Vents show stored heat, so they keep glowing through a thermal lockout.
  const pulse = 0.82 + 0.18 * Math.sin(clock * (rig.overheated ? 9 : 5));
  vent.lerpColors(EMBER, OVERDRIVE, rig.temperature * 0.7);
  optics.ventMat.emissive.copy(vent);
  optics.ventMat.emissiveIntensity =
    0.15 +
    (heat * 1.15 + (boosting ? 0.35 : 0) + (rig.overheated ? 0.3 : 0)) * pulse +
    rig.flash * 0.5;
}
