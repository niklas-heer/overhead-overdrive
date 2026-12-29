import * as THREE from "three";
import {
  OVERHEAD_OCCLUDER_LAYER,
  type PresentationCue,
  type PresentationFrame,
} from "./presentation";

/*
 * Conventions, shared with physics.ts: forward = (sin yaw, 0, cos yaw) and the
 * driver's right = (-cos yaw, 0, sin yaw), so steering right decreases yaw.
 *
 * Every pose is stored relative to a smoothed anchor on the vehicle, with the
 * camera in cylindrical coordinates. Transitions therefore arc around the
 * projector rather than cutting through it, and a teleport cannot leave the
 * camera travelling across the map.
 */

type Shot = "showcase" | "garage" | "chase" | "overhead" | "finish";

interface Pose {
  /** World azimuth of the camera, seen from the anchor. */
  azimuth: number;
  radius: number;
  height: number;
  lookX: number;
  lookY: number;
  lookZ: number;
  fov: number;
  /** View offset as a fraction of the viewport; negative X moves the subject right. */
  offsetX: number;
  offsetY: number;
  roll: number;
}

const BASE_FOV = 48;
const SPEED_FOV = 10;
const FLARE_FOV = 3.5;
const PUNCH_FOV = 2;
const PUNCH_DISTANCE = 0.28;
/** Matches the stylesheet's `max-width: 760px` breakpoint. */
const NARROW_WIDTH = 760;
/** Atrium galleries hang at 4.1 m, Canopy ceilings at 6.3 m. */
const OCCLUDER_CLEARANCE = 6;
const TELEPORT_DISTANCE = 6;
const MAX_DT = 0.1;
const MAX_SWING = 0.62;
const MAX_ROLL = THREE.MathUtils.degToRad(1.4);
const OVERHEAD_LEAD = 3.5;
const PROJECTION_EPSILON = 1e-4;
const SHAKE_OMEGA = Math.PI * 2 * 9;
/** Critically damped: the punch peaks after 1 / PUNCH_OMEGA seconds. */
const PUNCH_OMEGA = 11;

const clamp = THREE.MathUtils.clamp;
const lerp = THREE.MathUtils.lerp;
const damp = (rate: number, dt: number) => 1 - Math.exp(-rate * dt);
const wrapAngle = (angle: number) =>
  Math.atan2(Math.sin(angle), Math.cos(angle));
const smoothstep = (t: number) => t * t * (3 - 2 * t);

function createPose(): Pose {
  return {
    azimuth: 0,
    radius: 1,
    height: 1,
    lookX: 0,
    lookY: 0,
    lookZ: 0,
    fov: BASE_FOV,
    offsetX: 0,
    offsetY: 0,
    roll: 0,
  };
}

function copyPose(to: Pose, from: Pose): void {
  to.azimuth = from.azimuth;
  to.radius = from.radius;
  to.height = from.height;
  to.lookX = from.lookX;
  to.lookY = from.lookY;
  to.lookZ = from.lookZ;
  to.fov = from.fov;
  to.offsetX = from.offsetX;
  to.offsetY = from.offsetY;
  to.roll = from.roll;
}

/**
 * Owns the race camera's position, orientation, FOV, view offset and occluder
 * layer.
 *
 * Call `update` once per rendered frame with real elapsed time, including in
 * `menu` and `finish`; `paused` or `dt === 0` holds the pose. Mode, tab and
 * camera changes blend automatically. Call `reset` only for a hard cut:
 * resetting as a countdown starts would skip the launch transition.
 */
export class CameraDirector {
  private readonly camera: THREE.PerspectiveCamera;

  private readonly current = createPose();
  private readonly target = createPose();
  private readonly from = createPose();
  private readonly anchor = new THREE.Vector3();
  private readonly lookPoint = new THREE.Vector3();
  private readonly lead = new THREE.Vector3();

  private shot: Shot = "showcase";
  private trackId = "";
  private initialized = false;
  private snapPending = false;

  private blendTime = 0;
  private blendDuration = 0;
  private blendArc = 0;

  private swayPhase = 0;
  private finishPhase = 0;

  private chaseYaw = 0;
  private lookYaw = 0;
  private lookDistance = 4.5;
  private swing = 0;
  private fovBoost = 0;
  private lift = 0;

  private shake = 0;
  private shakeVelocity = 0;
  private shakeDecay = 20;
  private punch = 0;
  private punchVelocity = 0;

  constructor(camera: THREE.PerspectiveCamera) {
    this.camera = camera;
    camera.layers.enable(OVERHEAD_OCCLUDER_LAYER);
  }

  /** Cuts straight to the settled pose for this frame, dropping all history. */
  reset(frame: PresentationFrame): void {
    if (!this.hasVehicle(frame)) {
      this.snapPending = true;
      return;
    }
    this.shot = this.selectShot(frame);
    this.snap(frame);
    this.apply(frame);
  }

  cue(kind: PresentationCue, strength = 1): void {
    const power = Number.isFinite(strength) ? clamp(strength, 0, 1) : 1;
    switch (kind) {
      case "impact": {
        if (power <= 0) return;
        // Peak travel 0.05-0.11 m, down to 5% within 120-170 ms.
        const decay = 3 / lerp(0.12, 0.17, power);
        const peakAngle = Math.atan2(SHAKE_OMEGA, decay);
        const peak =
          Math.exp((-decay * peakAngle) / SHAKE_OMEGA) * Math.sin(peakAngle);
        // Push back towards centre, so repeated hits stay continuous and bounded.
        const side = this.shake > 0 ? -1 : 1;
        this.shakeDecay = decay;
        this.shakeVelocity =
          (side * lerp(0.05, 0.11, power) * SHAKE_OMEGA) / peak;
        break;
      }
      case "kick":
        this.addPunch(power);
        break;
      case "boost-start":
        this.addPunch(power * 0.65);
        break;
      case "recover":
        this.snapPending = true;
        break;
    }
  }

  update(frame: PresentationFrame): void {
    // A single bad frame holds the last good pose instead of poisoning filters.
    if (!this.hasVehicle(frame)) return;

    const { state } = frame;
    const teleported =
      Math.hypot(state.x - this.anchor.x, state.z - this.anchor.z) >
      TELEPORT_DISTANCE;
    if (
      !this.initialized ||
      this.snapPending ||
      teleported ||
      frame.trackId !== this.trackId
    ) {
      this.shot = this.selectShot(frame);
      this.snap(frame);
      this.apply(frame);
      return;
    }

    const dt =
      frame.mode === "paused" || !(frame.dt > 0)
        ? 0
        : Math.min(frame.dt, MAX_DT);
    if (dt > 0) {
      const next = this.selectShot(frame);
      if (next !== this.shot) this.changeShot(next, frame);
      this.advance(frame, dt);
    }
    // Re-applied while frozen so a resized viewport keeps its framing.
    this.apply(frame);
  }

  private hasVehicle(frame: PresentationFrame): boolean {
    const s = frame.state;
    return (
      Number.isFinite(s.x) &&
      Number.isFinite(s.z) &&
      Number.isFinite(s.yaw) &&
      Number.isFinite(s.vx) &&
      Number.isFinite(s.vz)
    );
  }

  private selectShot(frame: PresentationFrame): Shot {
    switch (frame.mode) {
      case "menu":
        return frame.tab === "garage" ? "garage" : "showcase";
      case "finish":
        return "finish";
      case "paused":
        if (this.initialized) return this.shot;
    }
    return frame.cameraMode === 1 ? "overhead" : "chase";
  }

  private snap(frame: PresentationFrame): void {
    const { state } = frame;
    this.anchor.set(state.x, 0, state.z);
    this.trackId = frame.trackId;
    this.initialized = true;
    this.snapPending = false;
    this.blendDuration = 0;
    this.shake = this.shakeVelocity = 0;
    this.punch = this.punchVelocity = 0;
    this.swayPhase = 0;
    this.finishPhase = 0;
    this.startShot(frame);
    this.compose(frame);
    copyPose(this.current, this.target);
  }

  private changeShot(next: Shot, frame: PresentationFrame): void {
    const previous = this.shot;
    copyPose(this.from, this.current);
    this.shot = next;
    this.startShot(frame);
    this.compose(frame);
    this.blendTime = 0;
    this.blendArc = wrapAngle(this.target.azimuth - this.from.azimuth);
    if (next === "finish") this.blendDuration = 1.6;
    else if (next === "showcase" || next === "garage") this.blendDuration = 1.1;
    else
      this.blendDuration =
        previous === "chase" || previous === "overhead" ? 0.55 : 0.9;
  }

  /** Starts a shot's filters at rest so nothing carries over from its last use. */
  private startShot(frame: PresentationFrame): void {
    if (this.shot === "chase") {
      this.chaseYaw = frame.state.yaw;
      this.lookYaw = 0;
      this.lookDistance = 4.5;
      this.swing = 0;
      this.fovBoost = 0;
      this.lift = frame.mode === "countdown" ? 1 : 0;
    } else if (this.shot === "overhead") this.lead.set(0, 0, 0);
    else if (this.shot === "finish") this.finishPhase = 0;
  }

  private advance(frame: PresentationFrame, dt: number): void {
    const { state } = frame;
    // Velocity feed-forward removes follow lag; the pull filters out the
    // uneven number of physics steps between rendered frames.
    if (frame.mode === "race" || frame.mode === "tour") {
      this.anchor.x += state.vx * dt;
      this.anchor.z += state.vz * dt;
    }
    const follow = damp(12, dt);
    this.anchor.x += (state.x - this.anchor.x) * follow;
    this.anchor.z += (state.z - this.anchor.z) * follow;

    if (!frame.reducedMotion) {
      this.swayPhase += dt;
      this.finishPhase += dt;
    }
    if (this.shot === "chase") this.advanceChase(frame, dt);
    else if (this.shot === "overhead") this.advanceOverhead(frame, dt);
    this.advanceImpulses(frame, dt);

    this.compose(frame);
    this.blend(dt);
  }

  private advanceChase(frame: PresentationFrame, dt: number): void {
    const { state, nextCheckpoint, reducedMotion } = frame;
    const speed = Math.hypot(state.vx, state.vz);
    const sin = Math.sin(state.yaw),
      cos = Math.cos(state.yaw);
    const forward = state.vx * sin + state.vz * cos;
    const slip = -state.vx * cos + state.vz * sin;
    const moving = clamp((forward - 2) / 7, 0, 1);
    const pace = clamp((speed - 3) / 19, 0, 1);

    // Reversing and spinning keep the heading; only forward travel steers it.
    const travel =
      moving > 0
        ? clamp(
            wrapAngle(Math.atan2(state.vx, state.vz) - state.yaw),
            -0.7,
            0.7,
          )
        : 0;
    const heading = state.yaw + travel * moving * 0.35;
    this.chaseYaw = wrapAngle(
      this.chaseYaw + wrapAngle(heading - this.chaseYaw) * damp(6.5, dt),
    );

    let anticipation = 0;
    const toX = nextCheckpoint.x - state.x,
      toZ = nextCheckpoint.z - state.z;
    const gateDistance = Math.hypot(toX, toZ);
    if (Number.isFinite(gateDistance) && gateDistance > 1.5) {
      const bend = wrapAngle(Math.atan2(toX, toZ) - state.yaw);
      // Fades out when driving the wrong way, where the gate is behind.
      anticipation =
        clamp(bend, -0.6, 0.6) * Math.max(0, Math.cos(bend)) * moving * 0.4;
    }
    const lookTarget = travel * moving * 0.3 + anticipation;
    this.lookYaw += (lookTarget - this.lookYaw) * damp(4.5, dt);
    this.lookDistance += (4.5 + 2 * pace - this.lookDistance) * damp(3, dt);

    // An outward slide carries the camera out with it and leans into the bend.
    const swingTarget = reducedMotion ? 0 : clamp(slip / 5, -1, 1);
    this.swing += (swingTarget - this.swing) * damp(5, dt);

    const flare =
      !reducedMotion &&
      (frame.boosting || frame.itemTurbo || state.driftTurbo > 0)
        ? FLARE_FOV
        : 0;
    const fovTarget = SPEED_FOV * smoothstep(pace) + flare;
    this.fovBoost +=
      (fovTarget - this.fovBoost) *
      damp(fovTarget > this.fovBoost ? 4 : 2.5, dt);

    // Grid height clears the rivals parked behind, then settles once rolling.
    const liftTarget = frame.mode === "countdown" ? 1 : 0;
    this.lift += (liftTarget - this.lift) * damp(1.8, dt);
  }

  private advanceOverhead(frame: PresentationFrame, dt: number): void {
    const { vx, vz } = frame.state;
    const speed = Math.hypot(vx, vz);
    const scale = speed > 0 ? Math.min(0.2, OVERHEAD_LEAD / speed) : 0;
    const ease = damp(2.5, dt);
    this.lead.x += (vx * scale - this.lead.x) * ease;
    this.lead.z += (vz * scale - this.lead.z) * ease;
  }

  /** Closed-form springs: identical motion at any frame rate, always settling at 0. */
  private advanceImpulses(frame: PresentationFrame, dt: number): void {
    if (
      frame.reducedMotion ||
      (this.shot !== "chase" && this.shot !== "overhead")
    ) {
      this.shake = this.shakeVelocity = 0;
      this.punch = this.punchVelocity = 0;
      return;
    }
    if (this.shake !== 0 || this.shakeVelocity !== 0) {
      const decay = this.shakeDecay,
        envelope = Math.exp(-decay * dt),
        c = Math.cos(SHAKE_OMEGA * dt),
        s = Math.sin(SHAKE_OMEGA * dt),
        x = this.shake,
        b = (this.shakeVelocity + decay * x) / SHAKE_OMEGA;
      this.shake = envelope * (x * c + b * s);
      this.shakeVelocity =
        envelope * SHAKE_OMEGA * (b * c - x * s) - decay * this.shake;
      if (Math.hypot(this.shake, this.shakeVelocity / SHAKE_OMEGA) < 1e-4)
        this.shake = this.shakeVelocity = 0;
    }
    if (this.punch !== 0 || this.punchVelocity !== 0) {
      const envelope = Math.exp(-PUNCH_OMEGA * dt),
        slope = this.punchVelocity + PUNCH_OMEGA * this.punch;
      this.punch = (this.punch + slope * dt) * envelope;
      this.punchVelocity = slope * envelope - PUNCH_OMEGA * this.punch;
      if (Math.hypot(this.punch, this.punchVelocity / PUNCH_OMEGA) < 1e-4)
        this.punch = this.punchVelocity = 0;
    }
  }

  private addPunch(power: number): void {
    // Only the remaining headroom is added, so overlapping kicks share one peak.
    this.punchVelocity = Math.max(
      this.punchVelocity,
      (power - this.punch) * PUNCH_OMEGA * Math.E,
    );
  }

  /** Writes the active shot's ideal pose into `target`. */
  private compose(frame: PresentationFrame): void {
    const p = this.target;
    const { yaw } = frame.state;
    const narrow = frame.viewportWidth <= NARROW_WIDTH;
    p.lookX = p.lookZ = 0;
    p.offsetX = p.offsetY = 0;
    p.roll = 0;
    p.fov = BASE_FOV;
    switch (this.shot) {
      case "showcase":
        p.azimuth = yaw + 0.8 + Math.sin(this.swayPhase * 0.16) * 0.18;
        p.radius = narrow ? 7.1 : 5.7;
        p.height = 2.75 + Math.sin(this.swayPhase * 0.31) * 0.04;
        p.lookY = 1.2;
        p.offsetX = narrow ? 0 : -0.19;
        p.offsetY = narrow ? 0.14 : 0.025;
        break;
      case "garage":
        // Same side as the showcase, just behind the beam: the rider stays in
        // profile and the glass platen stays visible in front of them.
        p.azimuth = yaw + 2 + Math.sin(this.swayPhase * 0.16) * 0.08;
        p.radius = narrow ? 5.6 : 4.4;
        p.height = 2.15;
        p.lookY = 1.15;
        p.offsetX = narrow ? 0 : -0.2;
        p.offsetY = narrow ? 0.16 : 0.01;
        break;
      case "finish":
        p.azimuth =
          yaw + Math.PI - 0.7 + Math.sin(this.finishPhase * 0.22) * 0.3;
        p.radius = narrow ? 6.6 : 5.4;
        p.height = 1.95;
        p.lookY = 1.25;
        break;
      case "chase":
        this.composeChase();
        break;
      case "overhead":
        this.placeCamera(this.lead.x, this.lead.z + 9);
        p.height = 26;
        p.lookX = this.lead.x;
        p.lookY = 0;
        p.lookZ = this.lead.z;
        break;
    }
  }

  private composeChase(): void {
    const p = this.target;
    const sin = Math.sin(this.chaseYaw),
      cos = Math.cos(this.chaseYaw);
    // Smoothed 0-1 pace, read back from the already filtered look distance.
    const pace = (this.lookDistance - 4.5) / 2;
    const back = 7.4 + pace * 0.9;
    const side = this.swing * MAX_SWING;
    this.placeCamera(-sin * back - cos * side, -cos * back + sin * side);
    // Under 4.1 m at speed, so running wide never clips the Atrium galleries.
    p.height = 3.5 + pace * 0.35 + this.lift;
    const look = this.chaseYaw + this.lookYaw;
    p.lookX = Math.sin(look) * this.lookDistance;
    p.lookY = 1.05;
    p.lookZ = Math.cos(look) * this.lookDistance;
    p.fov = BASE_FOV + this.fovBoost;
    p.roll = this.swing * MAX_ROLL;
  }

  private placeCamera(x: number, z: number): void {
    this.target.azimuth = Math.atan2(x, z);
    this.target.radius = Math.hypot(x, z);
  }

  private blend(dt: number): void {
    if (this.blendDuration <= 0) {
      copyPose(this.current, this.target);
      return;
    }
    const a = this.from,
      b = this.target,
      out = this.current;
    this.blendTime += dt;
    // Accumulated, so a turning target can never flip the arc's direction.
    this.blendArc += wrapAngle(b.azimuth - a.azimuth - this.blendArc);
    if (this.blendTime >= this.blendDuration) {
      this.blendDuration = 0;
      copyPose(out, b);
      return;
    }
    const linear = this.blendTime / this.blendDuration;
    const t = smoothstep(linear);
    // Long arcs tuck in, which keeps the launch swing inside the start gantry.
    const tuck =
      1.08 * t * (1 - t) * Math.min(1, Math.abs(this.blendArc) / 2.3);
    out.azimuth = a.azimuth + this.blendArc * t;
    out.radius = lerp(a.radius, b.radius, t) * (1 - tuck);
    out.height = lerp(a.height, b.height, t);
    out.lookX = lerp(a.lookX, b.lookX, t);
    out.lookY = lerp(a.lookY, b.lookY, t);
    out.lookZ = lerp(a.lookZ, b.lookZ, t);
    out.fov = lerp(a.fov, b.fov, t);
    out.offsetX = lerp(a.offsetX, b.offsetX, t);
    out.offsetY = lerp(a.offsetY, b.offsetY, t);
    out.roll = lerp(a.roll, b.roll, t);
  }

  private apply(frame: PresentationFrame): void {
    const { camera, current: p, lookPoint } = this;
    camera.position.set(
      this.anchor.x + Math.sin(p.azimuth) * p.radius,
      p.height,
      this.anchor.z + Math.cos(p.azimuth) * p.radius,
    );
    lookPoint.set(this.anchor.x + p.lookX, p.lookY, this.anchor.z + p.lookZ);

    // Impulses translate camera and aim together: a jolt, never a rotation.
    const overhead = this.shot === "overhead";
    const punch = overhead ? 0 : this.punch * PUNCH_DISTANCE;
    const shake = this.shake * (overhead ? 0.3 : 1);
    if (punch !== 0 || shake !== 0) {
      const inX = -Math.sin(p.azimuth),
        inZ = -Math.cos(p.azimuth);
      const lateral = shake * 0.8;
      const x = inX * punch - inZ * lateral,
        y = shake * 0.6,
        z = inZ * punch + inX * lateral;
      camera.position.x += x;
      camera.position.y += y;
      camera.position.z += z;
      lookPoint.x += x;
      lookPoint.y += y;
      lookPoint.z += z;
    }
    camera.lookAt(lookPoint);
    const roll = frame.reducedMotion ? 0 : p.roll;
    if (roll !== 0) camera.rotateZ(roll);

    // Leaving overhead, roofs return only once the camera is back beneath them.
    if (overhead || p.height > OCCLUDER_CLEARANCE)
      camera.layers.disable(OVERHEAD_OCCLUDER_LAYER);
    else camera.layers.enable(OVERHEAD_OCCLUDER_LAYER);

    this.applyProjection(
      p.fov + (overhead ? 0 : this.punch * PUNCH_FOV),
      p.offsetX,
      p.offsetY,
      frame.viewportWidth,
      frame.viewportHeight,
    );
    // Labels and item sprites project through the camera before it is rendered.
    camera.updateMatrixWorld();
  }

  /** Rebuilds the projection matrix at most once, and only for a real change. */
  private applyProjection(
    fov: number,
    offsetX: number,
    offsetY: number,
    width: number,
    height: number,
  ): void {
    const { camera } = this;
    const fovChanged = Math.abs(camera.fov - fov) > PROJECTION_EPSILON;
    if (fovChanged) camera.fov = fov;

    const view = camera.view;
    const enabled = view !== null && view.enabled;
    const offset =
      width > 0 &&
      height > 0 &&
      (Math.abs(offsetX) > PROJECTION_EPSILON ||
        Math.abs(offsetY) > PROJECTION_EPSILON);
    if (!offset) {
      if (enabled) camera.clearViewOffset();
      else if (fovChanged) camera.updateProjectionMatrix();
    } else if (
      !enabled ||
      view.fullWidth !== width ||
      view.fullHeight !== height ||
      Math.abs(view.offsetX / width - offsetX) > PROJECTION_EPSILON ||
      Math.abs(view.offsetY / height - offsetY) > PROJECTION_EPSILON
    )
      camera.setViewOffset(
        width,
        height,
        offsetX * width,
        offsetY * height,
        width,
        height,
      );
    else if (fovChanged) camera.updateProjectionMatrix();
  }
}
