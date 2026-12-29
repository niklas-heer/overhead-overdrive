import * as THREE from "three";
import type { VehicleState } from "./physics";

/**
 * Three.js camera layer for overhead roof/canopy occluders (rafters, glass roofs,
 * walkway ceilings). Chase/menu/finish cameras and directional shadow cameras
 * enable this layer; overhead camera disables it so racers stay unobstructed
 * while shadows and GLB exports retain full architecture.
 */
export const OVERHEAD_OCCLUDER_LAYER = 1;

export type Surface = "tile" | "paver" | "gravel" | "grass";

export type PresentationCue =
  | "drift-ready"
  | "kick"
  | "boost-start"
  | "impact"
  | "lap"
  | "finish"
  | "recover";

export type GameMode =
  | "menu"
  | "countdown"
  | "race"
  | "tour"
  | "paused"
  | "finish";

export type MenuTab = "race" | "garage" | "school" | "online";

export interface PresentationFrame {
  readonly state: Readonly<VehicleState>;
  readonly mode: GameMode;
  readonly tab: MenuTab;
  readonly cameraMode: number;
  readonly dt: number;
  readonly time: number;
  readonly countdown: number;
  readonly boosting: boolean;
  readonly itemTurbo: boolean;
  readonly overheated: boolean;
  readonly surface: Surface;
  readonly reducedMotion: boolean;
  readonly touch: boolean;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly checkpoint: THREE.Vector3;
  readonly nextCheckpoint: THREE.Vector3;
  readonly trackId: string;
}

export interface ObservedTransitions {
  driftReady: boolean;
  kick: boolean;
  boostStart: boolean;
  impactStrength: number;
  boosting: boolean;
  overheated: boolean;
}

/**
 * Zero-allocation observer that derives presentation cues from authoritative
 * VehicleState changes without mutating simulation state.
 */
export class PresentationObserver {
  private prevDriftReady = false;
  private prevDriftTurbo = 0;
  private prevBoost = 1;
  private prevHeat = 0;
  private prevCollision = 0;
  private overheated = false;
  private wasBoosting = false;

  readonly out: ObservedTransitions = {
    driftReady: false,
    kick: false,
    boostStart: false,
    impactStrength: 0,
    boosting: false,
    overheated: false,
  };

  reset(state?: Readonly<VehicleState>): void {
    this.prevDriftReady = false;
    this.prevDriftTurbo = state?.driftTurbo ?? 0;
    this.prevBoost = state?.boost ?? 1;
    this.prevHeat = state?.heat ?? 0;
    this.prevCollision = state?.collision ?? 0;
    this.overheated = false;
    this.wasBoosting = false;
    this.out.driftReady = false;
    this.out.kick = false;
    this.out.boostStart = false;
    this.out.impactStrength = 0;
    this.out.boosting = false;
    this.out.overheated = false;
  }

  observe(
    state: Readonly<VehicleState>,
    boostIntent: boolean,
    readyCharge = 0.45,
  ): ObservedTransitions {
    const o = this.out;
    // Heat hysteresis mirrors physics.ts (lockout >= 0.98, clears <= 0.40)
    if (state.heat >= 0.98) this.overheated = true;
    else if (state.heat <= 0.4) this.overheated = false;

    const consuming =
      !this.overheated &&
      state.boost > 0.01 &&
      (boostIntent ||
        (state.boost < this.prevBoost - 0.0005 &&
          state.heat >= this.prevHeat - 0.0001));

    const driftReadyNow = state.drifting && state.driftCharge >= readyCharge;
    o.driftReady = driftReadyNow && !this.prevDriftReady;
    o.kick = state.driftTurbo > this.prevDriftTurbo + 0.08;
    o.boostStart = consuming && !this.wasBoosting;
    o.impactStrength =
      state.collision > this.prevCollision + 0.14 ? state.collision : 0;
    o.boosting = consuming;
    o.overheated = this.overheated;

    this.prevDriftReady = driftReadyNow;
    this.prevDriftTurbo = state.driftTurbo;
    this.prevBoost = state.boost;
    this.prevHeat = state.heat;
    this.prevCollision = state.collision;
    this.wasBoosting = consuming;
    return o;
  }
}
