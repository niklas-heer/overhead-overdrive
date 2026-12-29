import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CameraDirector } from "./camera-director";
import { createVehicle, stepVehicle, type VehicleState } from "./physics";
import {
  OVERHEAD_OCCLUDER_LAYER,
  type GameMode,
  type MenuTab,
  type PresentationFrame,
} from "./presentation";
import { buildWorld, tracks } from "./world";

type Frame = {
  -readonly [K in keyof PresentationFrame]: PresentationFrame[K];
} & { state: VehicleState };

const DT = 1 / 60;

function makeFrame(overrides: Partial<Frame> = {}): Frame {
  return {
    state: createVehicle(0, 0, 0),
    mode: "race",
    tab: "race",
    cameraMode: 0,
    dt: DT,
    time: 0,
    countdown: 0,
    boosting: false,
    itemTurbo: false,
    overheated: false,
    surface: "tile",
    reducedMotion: false,
    touch: false,
    viewportWidth: 1440,
    viewportHeight: 900,
    checkpoint: new THREE.Vector3(),
    nextCheckpoint: new THREE.Vector3(0, 0, 10),
    trackId: "atrium",
    ...overrides,
  };
}

function setup(overrides: Partial<Frame> = {}) {
  const frame = makeFrame(overrides);
  const camera = new THREE.PerspectiveCamera(
    49,
    frame.viewportWidth / frame.viewportHeight,
    0.1,
    240,
  );
  const director = new CameraDirector(camera);
  director.reset(frame);
  return { camera, director, frame };
}

function run(
  { director, frame }: { director: CameraDirector; frame: Frame },
  seconds: number,
  each?: () => void,
) {
  for (let i = 0; i < Math.round(seconds / frame.dt); i++) {
    frame.time += frame.dt;
    // Constant-velocity travel, as the physics would integrate it.
    if (frame.mode === "race" || frame.mode === "tour") {
      frame.state.x += frame.state.vx * frame.dt;
      frame.state.z += frame.state.vz * frame.dt;
    }
    director.update(frame);
    each?.();
  }
}

/** Camera position in the vehicle's own forward / right / up axes. */
function local(camera: THREE.Camera, s: VehicleState) {
  const dx = camera.position.x - s.x,
    dz = camera.position.z - s.z;
  return {
    forward: dx * Math.sin(s.yaw) + dz * Math.cos(s.yaw),
    right: -dx * Math.cos(s.yaw) + dz * Math.sin(s.yaw),
    up: camera.position.y,
    radius: Math.hypot(dx, dz),
  };
}

/** Viewport fractions of a world point: (0, 0) is the top left. */
function screen(
  camera: THREE.PerspectiveCamera,
  x: number,
  y: number,
  z: number,
) {
  const p = new THREE.Vector3(x, y, z).project(camera);
  return { x: (p.x + 1) / 2, y: (1 - p.y) / 2 };
}

/** Positive when the camera leans towards its own right. */
function rollDegrees(camera: THREE.Camera) {
  const right = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion);
  return THREE.MathUtils.radToDeg(Math.asin(-right.y));
}

const seesRoofs = (camera: THREE.Camera) =>
  camera.layers.isEnabled(OVERHEAD_OCCLUDER_LAYER);

function expectFinite(camera: THREE.PerspectiveCamera) {
  const values = [
    ...camera.position.toArray(),
    ...camera.quaternion.toArray(),
    ...camera.projectionMatrix.elements,
    camera.fov,
  ];
  expect(values.every(Number.isFinite)).toBe(true);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("menu showcase", () => {
  it("frames the projector right of centre on desktop, below the gallery", () => {
    const { camera, frame } = setup({ mode: "menu" });
    const p = local(camera, frame.state);
    expect(p.radius).toBeCloseTo(5.7, 3);
    expect(p.up).toBeCloseTo(2.75, 3);
    expect(p.forward).toBeGreaterThan(0);
    const hero = screen(camera, 0, 1.2, 0);
    expect(hero.x).toBeGreaterThanOrEqual(0.68);
    expect(hero.x).toBeLessThanOrEqual(0.7);
    expect(seesRoofs(camera)).toBe(true);
  });

  it("centres the projector in the upper preview on phones", () => {
    const { camera, frame } = setup({
      mode: "menu",
      viewportWidth: 390,
      viewportHeight: 844,
    });
    expect(local(camera, frame.state).radius).toBeCloseTo(7.1, 3);
    const hero = screen(camera, 0, 1.2, 0);
    expect(hero.x).toBeCloseTo(0.5, 3);
    expect(hero.y).toBeCloseTo(0.36, 2);
  });

  it("sways within 0.18 rad and never reaches the gallery deck", () => {
    const rig = setup({ mode: "menu", dt: 0.05 });
    let low = Infinity,
      high = -Infinity,
      top = 0;
    run(rig, 90, () => {
      const p = local(rig.camera, rig.frame.state);
      const azimuth = Math.atan2(-p.right, p.forward);
      low = Math.min(low, azimuth);
      high = Math.max(high, azimuth);
      top = Math.max(top, p.up);
    });
    expect(high - low).toBeGreaterThan(0.3);
    expect(high - low).toBeLessThanOrEqual(0.36 + 1e-6);
    expect(top).toBeLessThan(2.9);
  });

  it.each(["race", "garage"] as MenuTab[])(
    "holds perfectly still on the %s tab with reduced motion",
    (tab) => {
      const rig = setup({ mode: "menu", tab, reducedMotion: true });
      const position = rig.camera.position.clone(),
        rotation = rig.camera.quaternion.clone();
      run(rig, 10);
      expect(rig.camera.position.distanceTo(position)).toBeLessThan(1e-9);
      expect(rig.camera.quaternion.angleTo(rotation)).toBeLessThan(1e-6);
    },
  );
});

describe("garage", () => {
  it("glides to a closer rear-side view without a jump", () => {
    const rig = setup({ mode: "menu" });
    rig.frame.tab = "garage";
    const last = rig.camera.position.clone();
    let step = 0;
    run(rig, 1.5, () => {
      step = Math.max(step, rig.camera.position.distanceTo(last));
      last.copy(rig.camera.position);
    });
    const p = local(rig.camera, rig.frame.state);
    expect(step).toBeLessThan(0.25);
    expect(p.radius).toBeCloseTo(4.4, 2);
    expect(p.up).toBeCloseTo(2.15, 2);
    expect(p.forward).toBeLessThan(0);
    expect(Math.abs(p.right)).toBeGreaterThan(3);
    expect(screen(rig.camera, 0, 1.15, 0).x).toBeCloseTo(0.7, 2);
  });

  it("uses the upper preview on phones", () => {
    const { camera } = setup({
      mode: "menu",
      tab: "garage",
      viewportWidth: 390,
      viewportHeight: 844,
    });
    const hero = screen(camera, 0, 1.15, 0);
    expect(hero.x).toBeCloseTo(0.5, 3);
    expect(hero.y).toBeLessThan(0.4);
  });
});

describe("countdown", () => {
  it("arcs from the showcase to behind the projector in about 0.9 s", () => {
    const rig = setup({ mode: "menu" });
    run(rig, 2);
    rig.frame.mode = "countdown";
    const last = rig.camera.position.clone();
    let step = 0,
      closest = Infinity,
      aim = 0;
    const rotation = rig.camera.quaternion.clone();
    const track = () => {
      step = Math.max(step, rig.camera.position.distanceTo(last));
      aim = Math.max(aim, rig.camera.quaternion.angleTo(rotation));
      last.copy(rig.camera.position);
      rotation.copy(rig.camera.quaternion);
      closest = Math.min(closest, local(rig.camera, rig.frame.state).radius);
    };
    run(rig, 0.45, track);
    expect(rig.camera.view?.enabled).toBe(true);
    run(rig, 0.5, track);

    expect(rig.camera.view?.enabled).toBe(false);
    expect(step).toBeLessThan(0.45);
    expect(aim).toBeLessThan(0.12);
    expect(closest).toBeGreaterThan(4);
    const p = local(rig.camera, rig.frame.state);
    expect(p.forward).toBeLessThan(-7);
    expect(p.right).toBeCloseTo(0, 3);
  });

  it("carries on seamlessly when the race starts mid-blend", () => {
    const rig = setup({ mode: "menu" });
    rig.frame.mode = "countdown";
    run(rig, 0.4);
    const before = rig.camera.position.clone();
    rig.frame.mode = "race";
    run(rig, DT);
    expect(rig.camera.position.distanceTo(before)).toBeLessThan(0.45);
    run(rig, 1);
    expect(local(rig.camera, rig.frame.state).forward).toBeLessThan(-7);
  });

  it("honours a player who already prefers the overhead camera", () => {
    const rig = setup({ mode: "menu", cameraMode: 1 });
    rig.frame.mode = "countdown";
    run(rig, 1);
    expect(rig.camera.position.y).toBeCloseTo(26, 3);
  });
});

describe("chase", () => {
  it.each([0, 0.9, 2.4, -1.7, Math.PI])(
    "sits behind and looks ahead at yaw %f",
    (yaw) => {
      const state = createVehicle(12, -7, yaw);
      const { camera } = setup({
        state,
        nextCheckpoint: new THREE.Vector3(
          12 + Math.sin(yaw) * 8,
          0,
          -7 + Math.cos(yaw) * 8,
        ),
      });
      const p = local(camera, state);
      expect(p.forward).toBeCloseTo(-7.4, 3);
      expect(p.right).toBeCloseTo(0, 3);
      const aim = camera.getWorldDirection(new THREE.Vector3());
      expect(Math.atan2(aim.x, aim.z)).toBeCloseTo(
        Math.atan2(Math.sin(yaw), Math.cos(yaw)),
        3,
      );
    },
  );

  it("widens with speed and flares for every kind of boost", () => {
    const rig = setup();
    expect(rig.camera.fov).toBeCloseTo(48, 3);
    rig.frame.state.vz = 22;
    run(rig, 4);
    expect(rig.camera.fov).toBeCloseTo(58, 1);
    for (const boost of ["boosting", "itemTurbo"] as const) {
      rig.frame[boost] = true;
      run(rig, 4);
      expect(rig.camera.fov).toBeCloseTo(61.5, 1);
      rig.frame[boost] = false;
      run(rig, 4);
      expect(rig.camera.fov).toBeCloseTo(58, 1);
    }
    rig.frame.state.driftTurbo = 0.6;
    run(rig, 4);
    expect(rig.camera.fov).toBeCloseTo(61.5, 1);
  });

  it("does not trail behind at top speed, and stays under the galleries", () => {
    const rig = setup();
    rig.frame.state.vz = 22;
    run(rig, 5);
    const p = local(rig.camera, rig.frame.state);
    expect(p.forward).toBeCloseTo(-8.3, 1);
    expect(p.up).toBeLessThan(4.1);
  });

  it("looks towards the next gate, but not when driving the wrong way", () => {
    const aimAt = (x: number, z: number) => {
      const rig = setup();
      rig.frame.state.vz = 14;
      run(rig, 2, () =>
        rig.frame.nextCheckpoint.set(
          rig.frame.state.x + x,
          0,
          rig.frame.state.z + z,
        ),
      );
      return rig.camera.getWorldDirection(new THREE.Vector3()).x;
    };
    // The driver's right is -X at yaw 0.
    expect(aimAt(-5, 7)).toBeLessThan(-0.02);
    expect(aimAt(5, 7)).toBeGreaterThan(0.02);
    expect(Math.abs(aimAt(1, -8))).toBeLessThan(1e-3);
  });

  it.each([
    ["left", 1],
    ["right", -1],
  ])("swings and leans with a slide to the %s", (_, direction) => {
    const drift = (reducedMotion: boolean) => {
      const rig = setup({ reducedMotion });
      rig.frame.state.vz = 12;
      run(rig, 2);
      const before = local(rig.camera, rig.frame.state).right;
      // +X is the driver's left at yaw 0.
      rig.frame.state.vx = 9 * direction;
      run(rig, 2);
      return {
        swing: local(rig.camera, rig.frame.state).right - before,
        roll: rollDegrees(rig.camera),
      };
    };
    const full = drift(false),
      calm = drift(true);
    // Sliding left happens in a right-hand bend, so the camera leans right.
    expect(full.roll * direction).toBeGreaterThan(1.3);
    expect(full.roll * direction).toBeLessThanOrEqual(1.4 + 1e-3);
    expect((calm.swing - full.swing) * direction).toBeCloseTo(0.62, 1);
    expect(calm.roll).toBeCloseTo(0, 6);
  });

  it("keeps its heading while reversing", () => {
    const rig = setup();
    rig.frame.state.vz = -6;
    run(rig, 3);
    expect(local(rig.camera, rig.frame.state).forward).toBeLessThan(-7);
  });
});

describe("impulses", () => {
  function deviation(kind: "impact" | "kick" | "boost-start", strength = 1) {
    const rig = setup({ dt: 1 / 240 });
    const rest = rig.camera.position.clone();
    rig.director.cue(kind, strength);
    const samples: number[] = [];
    let fov = 48;
    run(rig, 2, () => {
      samples.push(rig.camera.position.distanceTo(rest));
      fov = Math.max(fov, rig.camera.fov);
    });
    return { samples, peak: Math.max(...samples), fov };
  }

  it.each([
    [0.01, 0.05, 0.12],
    [1, 0.11, 0.17],
  ])("shakes briefly on an impact of %f", (strength, amplitude, decay) => {
    const { samples, peak } = deviation("impact", strength);
    expect(peak).toBeGreaterThan(amplitude * 0.9);
    expect(peak).toBeLessThan(amplitude * 1.1);
    const late = samples.slice(Math.ceil(decay * 240));
    expect(Math.max(...late)).toBeLessThan(peak * 0.12);
    expect(samples.at(-1)).toBeLessThan(1e-9);
  });

  it("punches forward on a kick, more gently on a boost, then recovers", () => {
    const kick = deviation("kick"),
      boost = deviation("boost-start");
    expect(kick.peak).toBeCloseTo(0.28, 2);
    expect(kick.fov).toBeCloseTo(50, 1);
    expect(boost.peak).toBeLessThan(kick.peak);
    expect(boost.peak).toBeGreaterThan(0.1);
    expect(kick.samples.at(-1)).toBeLessThan(1e-9);
  });

  it("stays bounded and settles exactly after a pile-up", () => {
    const rig = setup();
    const rest = rig.camera.position.clone();
    let peak = 0;
    run(rig, 4, () => {
      rig.director.cue("impact", 1);
      rig.director.cue("kick");
      peak = Math.max(peak, rig.camera.position.distanceTo(rest));
    });
    expect(peak).toBeLessThan(0.45);
    run(rig, 2);
    expect(rig.camera.position.distanceTo(rest)).toBeLessThan(1e-9);
    expect(rig.camera.fov).toBeCloseTo(48, 3);
  });

  it("does nothing with reduced motion or a zero impact", () => {
    const rig = setup({ reducedMotion: true });
    const rest = rig.camera.position.clone();
    rig.director.cue("impact", 1);
    rig.director.cue("kick");
    run(rig, 0.1);
    expect(rig.camera.position.distanceTo(rest)).toBeLessThan(1e-9);
    expect(deviation("impact", 0).peak).toBeLessThan(1e-9);
  });
});

describe("overhead", () => {
  it("is high, north-up like the minimap, and hides the roofs", () => {
    const state = createVehicle(5, 3, 1.2);
    const { camera } = setup({ cameraMode: 1, state });
    expect(camera.position.toArray()).toEqual([5, 26, 12]);
    expect(seesRoofs(camera)).toBe(false);
    expect(camera.layers.isEnabled(0)).toBe(true);
    const here = screen(camera, 5, 0, 3);
    expect(screen(camera, 9, 0, 3).x).toBeGreaterThan(here.x);
    expect(screen(camera, 5, 0, -1).y).toBeLessThan(here.y);
  });

  it("leads the vehicle by at most 3.5 m", () => {
    const rig = setup({ cameraMode: 1 });
    rig.frame.state.vx = 40;
    run(rig, 5);
    expect(rig.camera.position.x - rig.frame.state.x).toBeCloseTo(3.5, 1);
  });

  it("hides roofs at once, and restores them only when back below", () => {
    const rig = setup();
    expect(seesRoofs(rig.camera)).toBe(true);
    rig.frame.cameraMode = 1;
    run(rig, DT);
    expect(seesRoofs(rig.camera)).toBe(false);
    run(rig, 1);
    rig.frame.cameraMode = 0;
    run(rig, 1, () => {
      if (seesRoofs(rig.camera))
        expect(rig.camera.position.y).toBeLessThanOrEqual(6);
    });
    expect(seesRoofs(rig.camera)).toBe(true);
  });
});

describe("finish", () => {
  it.each([0, 1])("settles into a low orbit from camera %i", (cameraMode) => {
    const rig = setup({ cameraMode });
    run(rig, 1);
    rig.frame.mode = "finish";
    const last = rig.camera.position.clone();
    let step = 0;
    run(rig, 2, () => {
      step = Math.max(step, rig.camera.position.distanceTo(last));
      last.copy(rig.camera.position);
    });
    const p = local(rig.camera, rig.frame.state);
    expect(step).toBeLessThan(0.6);
    expect(p.radius).toBeCloseTo(5.4, 1);
    expect(p.up).toBeCloseTo(1.95, 2);
    expect(p.forward).toBeLessThan(0);
    expect(Math.abs(p.right)).toBeGreaterThan(1.5);
    expect(seesRoofs(rig.camera)).toBe(true);
  });
});

describe("pause", () => {
  it.each(["paused", "zero dt"])("holds the pose when %s", (kind) => {
    const rig = setup({ mode: "menu" });
    rig.frame.mode = "countdown";
    run(rig, 0.4);
    const position = rig.camera.position.clone(),
      rotation = rig.camera.quaternion.clone(),
      fov = rig.camera.fov;
    if (kind === "paused") rig.frame.mode = "paused";
    else rig.frame.dt = 0;
    rig.frame.cameraMode = 1;
    for (let i = 0; i < 60; i++) rig.director.update(rig.frame);
    expect(rig.camera.position.equals(position)).toBe(true);
    expect(rig.camera.quaternion.equals(rotation)).toBe(true);
    expect(rig.camera.fov).toBe(fov);

    rig.frame.mode = "countdown";
    rig.frame.cameraMode = 0;
    rig.frame.dt = DT;
    rig.director.update(rig.frame);
    expect(rig.camera.position.distanceTo(position)).toBeLessThan(0.45);
  });
});

describe("reset and recovery", () => {
  function drifting() {
    const rig = setup();
    Object.assign(rig.frame.state, { vx: 8, vz: 14, driftTurbo: 0.8 });
    run(rig, 1);
    rig.director.cue("impact", 1);
    rig.director.cue("kick");
    run(rig, DT);
    return rig;
  }
  const settled = (state: VehicleState, trackId = "atrium") =>
    setup({ state, trackId }).camera;

  it.each(["reset", "recover cue", "teleport", "track change"])(
    "cuts cleanly on a %s",
    (kind) => {
      const rig = drifting();
      const near = kind === "recover cue" || kind === "track change";
      const old = rig.frame.state;
      rig.frame.state = createVehicle(
        near ? old.x + 1 : -30,
        near ? old.z + 1 : 11,
        2.2,
      );
      if (kind === "track change") rig.frame.trackId = "courtyard";
      if (kind === "recover cue") rig.director.cue("recover");
      if (kind === "reset") rig.director.reset(rig.frame);
      else rig.director.update(rig.frame);

      const expected = settled(rig.frame.state, rig.frame.trackId);
      const check = () => {
        expect(rig.camera.position.distanceTo(expected.position)).toBeLessThan(
          1e-6,
        );
        expect(rig.camera.quaternion.angleTo(expected.quaternion)).toBeLessThan(
          1e-5,
        );
        expect(rig.camera.fov).toBeCloseTo(expected.fov, 4);
      };
      check();
      run(rig, 0.5, check);
    },
  );
});

describe("numerical safety", () => {
  it("ignores broken frames and keeps the last good pose", () => {
    const rig = setup();
    const position = rig.camera.position.clone();
    for (const dt of [NaN, Infinity, -1]) {
      rig.frame.dt = dt;
      rig.director.update(rig.frame);
      expectFinite(rig.camera);
    }
    rig.frame.dt = DT;
    rig.frame.nextCheckpoint.set(NaN, 0, NaN);
    rig.director.cue("impact", NaN);
    run(rig, 1);
    expectFinite(rig.camera);
    rig.frame.state.x = NaN;
    rig.director.update(rig.frame);
    expectFinite(rig.camera);
    rig.frame.state.x = 0;
    rig.frame.viewportWidth = rig.frame.viewportHeight = 0;
    run(rig, 1);
    expectFinite(rig.camera);
    expect(rig.camera.position.distanceTo(position)).toBeLessThan(1e-6);
  });

  it("survives a long real-physics drive through every mode", () => {
    const rig = setup({ mode: "menu" });
    const { frame } = rig;
    const modes: GameMode[] = ["race", "tour", "paused", "finish", "countdown"];
    for (let i = 0; i < 60 * 120; i++) {
      frame.mode = modes[Math.floor(i / 300) % modes.length];
      frame.cameraMode = Math.floor(i / 170) % 2;
      frame.dt = [1 / 144, 1 / 60, 1 / 25][i % 3];
      frame.reducedMotion = i % 1100 > 900;
      if (frame.mode === "race" || frame.mode === "tour")
        stepVehicle(
          frame.state,
          {
            throttle: i % 400 < 330 ? 1 : -1,
            steer: Math.sin(i / 90),
            brake: i % 200 > 150,
            boost: i % 300 > 200,
          },
          frame.dt,
          { motor: 1, grip: 1, stability: 1 },
        );
      if (i % 97 === 0) rig.director.cue("impact", (i % 11) / 10);
      if (i % 131 === 0) rig.director.cue("kick");
      rig.director.update(frame);
      expectFinite(rig.camera);
      expect(local(rig.camera, frame.state).radius).toBeLessThan(15);
      expect(rig.camera.position.y).toBeGreaterThan(1);
      expect(rig.camera.fov).toBeGreaterThanOrEqual(47.9);
      expect(rig.camera.fov).toBeLessThanOrEqual(63.6);
    }
  });

  it("follows the same path at 30 and 144 fps", () => {
    const end = (dt: number) => {
      const rig = setup({ dt });
      Object.assign(rig.frame.state, { vx: 3, vz: 15 });
      run(rig, 3);
      return local(rig.camera, rig.frame.state);
    };
    const slow = end(1 / 30),
      fast = end(1 / 144);
    expect(slow.forward).toBeCloseTo(fast.forward, 1);
    expect(slow.right).toBeCloseTo(fast.right, 1);
  });
});

describe("projection updates", () => {
  it("skips the matrix rebuild while nothing changes", () => {
    for (const mode of ["menu", "race"] as const) {
      const rig = setup({ mode });
      const rebuild = vi.spyOn(rig.camera, "updateProjectionMatrix");
      run(rig, 2);
      expect(rebuild).not.toHaveBeenCalled();
    }
  });

  it("rebuilds at most once per frame while blending", () => {
    const rig = setup({ mode: "menu" });
    const rebuild = vi.spyOn(rig.camera, "updateProjectionMatrix");
    rig.frame.mode = "countdown";
    let frames = 0;
    run(rig, 1.5, () => frames++);
    expect(rebuild.mock.calls.length).toBeGreaterThan(10);
    expect(rebuild.mock.calls.length).toBeLessThanOrEqual(frames);
  });

  it("reframes when the viewport is resized, even while paused", () => {
    const rig = setup({ mode: "menu" });
    rig.frame.dt = 0;
    rig.frame.viewportWidth = 1000;
    rig.frame.viewportHeight = 800;
    rig.director.update(rig.frame);
    expect(rig.camera.view?.fullWidth).toBe(1000);
    expect(rig.camera.aspect).toBeCloseTo(1.25);
    expect(screen(rig.camera, 0, 1.2, 0).x).toBeCloseTo(0.69, 2);
  });
});

describe("unobstructed views of the real tracks", () => {
  /** Sign textures need a canvas; their pixels do not matter here. */
  function stubCanvas() {
    const context: unknown = new Proxy(function () {}, {
      get: (_, key) => (key === Symbol.toPrimitive ? () => 1 : context),
      set: () => true,
      apply: () => context,
    });
    vi.stubGlobal("document", {
      createElement: () => ({ width: 1, height: 1, getContext: () => context }),
    });
  }

  it.each(tracks.map((t) => [t.name, t] as const))(
    "%s",
    (_, track) => {
      stubCanvas();
      const scene = new THREE.Scene();
      const world = buildWorld(scene, track);
      scene.updateMatrixWorld(true);
      const tangent = world.curve.getTangentAt(0);
      // Player one's grid slot, as placed by main.ts.
      const x = world.start.x - tangent.z * 0.9,
        z = world.start.z + tangent.x * 0.9;
      const ray = new THREE.Raycaster();
      ray.layers.enable(OVERHEAD_OCCLUDER_LAYER);
      const target = new THREE.Vector3(),
        direction = new THREE.Vector3();
      // Control: the start gantry's post must register, or a clear view means nothing.
      ray.set(
        new THREE.Vector3(world.start.x, 1.5, world.start.z),
        new THREE.Vector3(tangent.z, 0, -tangent.x).normalize(),
      );
      ray.far = 8;
      expect(ray.intersectObject(scene, true).length).toBeGreaterThan(0);

      const expectClear = (camera: THREE.Camera, label: string) => {
        for (const y of [0.4, 1.2, 2.1]) {
          target.set(x, y, z);
          direction.copy(target).sub(camera.position);
          ray.far = direction.length();
          ray.set(camera.position, direction.normalize());
          expect(ray.intersectObject(scene, true), `${label} y=${y}`).toEqual(
            [],
          );
        }
      };

      for (const viewportWidth of [390, 1440]) {
        for (const tab of ["race", "garage"] as const) {
          const rig = setup({
            mode: "menu",
            tab,
            viewportWidth,
            trackId: track.id,
            state: createVehicle(x, z, world.startYaw),
            dt: 0.1,
          });
          let i = 0;
          run(rig, 40, () => {
            if (i++ % 20 === 0)
              expectClear(rig.camera, `${tab} ${viewportWidth}`);
          });
          rig.frame.dt = 1 / 30;
          rig.frame.mode = "countdown";
          run(rig, 1.2, () => expectClear(rig.camera, `launch from ${tab}`));
        }
      }
      world.dispose();
    },
    30_000,
  );
});
