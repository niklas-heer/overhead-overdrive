import { count, countVisiblePage } from "./metrics";
import * as THREE from "three";
import { buildWorld, tracks, type Track } from "./world";
import {
  createProjector,
  disposeProjector,
  setProjectorPaint,
  setProjectorSlide,
} from "./projector";
import { applyCourseLighting } from "./environment";
import { AdaptiveDprController, ShadowRig } from "./render-kit";
import { attachCourseProps, type AttachedPropsHandle } from "./props-loader";
import { CameraDirector } from "./camera-director";
import {
  PresentationObserver,
  type GameMode as Mode,
  type MenuTab,
  type PresentationCue,
  type PresentationFrame,
  type Surface,
} from "./presentation";
import { HudController, type HudFrame } from "./ui/hud";
import {
  buildAppShellHtml,
  renderFinishResultsHtml,
  renderPaintsHtml,
  renderRiderCardsHtml,
  renderSetupCardsHtml,
  renderTrackCardsHtml,
} from "./ui/shell";
import {
  createVehicle,
  DRIFT_READY_CHARGE,
  FIXED_STEP,
  stepVehicle,
  collideAABB,
  collideCircle,
  type VehicleState,
  type Input,
} from "./physics";
import "./style.css";
import { TiltInput } from "./tilt";
import {
  advanceRaceProgress,
  createRaceProgress,
  raceTime as format,
  type Gate,
  type RaceProgress,
} from "./race-progress";
import { CasterTrails, DriftSparks, RaceEffects } from "./effects";
import { attachRider, disposeRider, animateRider, RIDERS } from "./rider";
import { RiderFeedback } from "./rider-feedback";
import { animateProjector } from "./personality";
import { SchoolMischief } from "./mischief";
import { GameAudio } from "./audio";
import { ItemSystem, ITEM_INFO } from "./items";
import { ItemView } from "./item-view";
import { RIVAL_PROFILES, createRivalBrain, driveRival } from "./rivals";

import type { OnlineClient, Room, Ghost } from "./online-client";
import type { OnlineUI } from "./online-ui";
import type { OnlineRace } from "./online-race";

type OnlineMode = "club-race" | "time-trial";
type Racer = RaceProgress & {
  state: VehicleState;
  mesh: THREE.Group;
  rider: number;
  stun: number;
  name: string;
  color: string;
  finished: boolean;
  finishTime: number;
  stuck: number;
  brain: ReturnType<typeof createRivalBrain>;
  itemTimer: number;
  recoveryGrace: number;
  recoveries: number;
  previous: { x: number; z: number };
};
const app = document.querySelector<HTMLDivElement>("#app")!;
const $ = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const hidden = (id: string, value: boolean) =>
  $(id).classList.toggle("hidden", value);
const setups = [
  {
    name: "The Original",
    tag: "BALANCED",
    description:
      "The trusty classroom classic. Predictable grip, a little wobble, plenty of character.",
    motor: 1,
    grip: 1,
    stability: 1,
    stats: [65, 75, 70],
  },
  {
    name: "Hall Monitor",
    tag: "PRECISION",
    description:
      "Rubber casters and a braced mast. Holds a line when the corridor gets tight.",
    motor: 0.88,
    grip: 1.25,
    stability: 1.3,
    stats: [50, 96, 92],
  },
  {
    name: "Loose Cannon",
    tag: "DRIFT",
    description:
      "Hotter lamp, loose casters. Fast, sideways, and definitely out of warranty.",
    motor: 1.22,
    grip: 0.78,
    stability: 0.8,
    stats: [94, 45, 44],
  },
];
let setupIndex = 0,
  color = "#ff663f",
  selected = tracks[0],
  mode: Mode = "menu",
  previousMode: Mode = "race",
  cameraMode = 0;
let tab: MenuTab = "race";
let riderIndex = 0;
let ridersEnabled = true;
try {
  const saved = JSON.parse(localStorage.getItem("overdrive-crew-v1") || "null");
  if (
    saved &&
    Number.isInteger(saved.index) &&
    saved.index >= 0 &&
    saved.index < RIDERS.length
  )
    riderIndex = saved.index;
  if (typeof saved?.enabled === "boolean") ridersEnabled = saved.enabled;
} catch {
  /* Private browsing still gets a complete default crew. */
}
app.innerHTML = buildAppShellHtml({
  selected,
  setups,
  setupIndex,
  color,
  riderIndex,
  ridersEnabled,
});
const hud = new HudController();
const viewport = $("viewport");
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const touchDevice = matchMedia("(any-pointer: coarse)").matches;
const maxDpr = Math.min(devicePixelRatio || 1, touchDevice ? 1.5 : 1.75);
const dprController = new AdaptiveDprController({
  maxDpr,
  minDpr: touchDevice ? 0.85 : 1.0,
});
let viewportWidth = viewport.clientWidth || innerWidth;
let viewportHeight = viewport.clientHeight || innerHeight;
let renderer: THREE.WebGLRenderer;
try {
  renderer = new THREE.WebGLRenderer({
    antialias: true,
    powerPreference: "high-performance",
  });
} catch {
  $("error").className = "";
  $("error").innerHTML =
    "<h2>This projector needs WebGL.</h2><p>Please open the game in a browser with hardware acceleration enabled.</p>";
  throw new Error("WebGL is unavailable");
}
renderer.setPixelRatio(dprController.currentDpr);
renderer.setSize(viewportWidth, viewportHeight, false);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = touchDevice
  ? THREE.PCFShadowMap
  : THREE.PCFSoftShadowMap;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
viewport.appendChild(renderer.domElement);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(
  49,
  innerWidth / innerHeight,
  0.1,
  240,
);
const cameraDirector = new CameraDirector(camera);
const hemisphere = new THREE.HemisphereLight();
const sun = new THREE.DirectionalLight();
sun.castShadow = true;
const shadowRig = new ShadowRig(sun, {
  halfSize: touchDevice ? 20 : 26,
  mapSize: touchDevice ? 1024 : 2048,
});
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.06;
scene.add(sun, sun.target, hemisphere);
const raceEffects = new RaceEffects(scene);
const observer = new PresentationObserver();
const audio = new GameAudio();
let loadedTrackId: string | undefined;
let propsHandle: AttachedPropsHandle | undefined;
let cleanupLighting: (() => void) | undefined;
let visualTime = 0;
let countdownValue: number | undefined;
let lastLapCue = 0;
let lastRecoveryCue = 0;
const input: Input = { throttle: 0, steer: 0, brake: false, boost: false };
const aiInput: Input = { throttle: 0, steer: 0, brake: false, boost: false };
const peerStates: VehicleState[] = [];
const activeStates: VehicleState[] = [];
const visibleStates: VehicleState[] = [];
const onlineInputs: number[] = [];

const riderFeedback = new RiderFeedback(scene);
const trails = new CasterTrails(scene);
const sparks = new DriftSparks(scene);
let mischief: SchoolMischief;
let driftReleases = 0;
let momentCount = 0;
let world: ReturnType<typeof buildWorld>;
let items: ItemSystem;
let itemView: ItemView;
let hitFlash = 0;
let lastEventText = "";
const racers: Racer[] = [];
let checkpoints: THREE.Vector3[] = [],
  raceTime = 0,
  countdownTime = 3.6,
  accumulator = 0;
const tilt = new TiltInput();
let tiltEnabled = false;
let tiltTimeout: ReturnType<typeof setTimeout> | undefined;
let gates: Gate[] = [];
let raceClosed = false;
let resultsDirty = false;
const keys = new Set<string>();
// Track fingers independently from the keyboard and from other fingers on a button.
const touchPointers = new Map<number, HTMLButtonElement>();
function isDown(key: string) {
  if (keys.has(key)) return true;
  if (touchPointers.size === 0) return false;
  for (const button of touchPointers.values())
    if (button.dataset.key === key) return true;
  return false;
}
function clearControls() {
  tilt.reset();
  keys.clear();
  input.throttle = input.steer = 0;
  input.boost = input.brake = false;
  const held = [...touchPointers];
  touchPointers.clear();
  for (const [id, button] of held) {
    button.classList.remove("held");
    if (button.hasPointerCapture(id)) button.releasePointerCapture(id);
  }
  pendingUse = pendingRecover = false;
}
function recoverPlayer() {
  if (!["race", "tour"].includes(mode)) return;
  if (onlineKind) pendingRecover = true;
  else recover(racers[0]);
}
const bestKey = () => `overdrive-v4-best-${selected.id}-${setupIndex}`;
const getBest = () => {
  try {
    const best = Number(localStorage.getItem(bestKey()) || 0);
    return Number.isFinite(best) && best > 0 ? best : 0;
  } catch {
    return 0;
  }
};
const saveBest = (value: number) => {
  try {
    localStorage.setItem(bestKey(), String(value));
  } catch {
    /* Storage may be disabled. */
  }
};

function ensureTrackLoaded(track: Track) {
  clearGhost();
  if (track.id === loadedTrackId) return false;
  selected = track;
  propsHandle?.dispose();
  cleanupLighting?.();
  mischief?.dispose();
  world?.dispose();
  world = buildWorld(scene, track);
  cleanupLighting = applyCourseLighting(
    renderer,
    scene,
    sun,
    hemisphere,
    track,
    shadowRig,
  );
  mischief = new SchoolMischief(scene, world, track);
  const { treeMeshes, bikeMeshes, plantMeshes } = world;
  propsHandle = attachCourseProps(scene, world.propAnchors, {
    onTreesLoaded: () => {
      for (const m of treeMeshes) m.visible = false;
    },
    onBikesLoaded: () => {
      for (const m of bikeMeshes) m.visible = false;
    },
    onPlantsLoaded: () => {
      for (const m of plantMeshes) m.visible = false;
    },
  });
  hud.cacheMinimap(
    world.curve,
    world.start,
    world.curve.getTangentAt(0),
    track.accent,
  );
  racers.forEach((r, i) => setProjectorSlide(r.mesh, selected.id, i + 1));
  const count = Math.max(20, Math.round(world.curve.getLength() / 5));
  checkpoints = Array.from({ length: count }, (_, i) =>
    world.curve.getPointAt(i / count),
  );
  gates = checkpoints.map((p, i) => {
    const h = world.curve.getTangentAt(i / checkpoints.length);
    return { x: p.x, z: p.z, dx: h.x, dz: h.z };
  });
  loadedTrackId = track.id;
  renderTrackCards();
  return true;
}

function setRider(racer: Racer, index: number) {
  const rider = ridersEnabled ? index : -1;
  if (racer.rider === rider) return;
  if (ridersEnabled) attachRider(racer.mesh, rider);
  else disposeRider(racer.mesh);
  racer.rider = rider;
}

function resetRaceState(online?: OnlineMode) {
  accumulator = raceTime = hitFlash = 0;
  driftReleases = momentCount = lastLapCue = lastRecoveryCue = 0;
  raceClosed = false;
  resultsDirty = false;
  lastEventText = "";
  countdownTime = 3.6;
  countdownValue = undefined;
  clearControls();
  trails.clear();
  sparks.clear();
  raceEffects.clear();
  mischief.reset();
  riderFeedback.clear();
  hud.reset();
  observer.reset();
  itemView?.dispose();
  for (let i = 0; i <= RIVAL_PROFILES.length; i++) {
    const paint = i === 0 ? color : RIVAL_PROFILES[i - 1].color;
    const previous = racers[i];
    const mesh =
      previous?.mesh ?? createProjector(paint, i + 1, { trackId: selected.id });
    if (!previous) scene.add(mesh);
    else if (previous.color !== paint) setProjectorPaint(mesh, paint);
    const t = i === 0 ? 0 : 1 - i * 0.011;
    const p = world.curve.getPointAt(t);
    const tangent = world.curve.getTangentAt(t);
    const side = i % 2 === 0 ? -1 : 1;
    const x = p.x + tangent.z * side * 0.9,
      z = p.z - tangent.x * side * 0.9;
    racers[i] = {
      state: createVehicle(x, z, Math.atan2(tangent.x, tangent.z)),
      mesh,
      rider: previous?.rider ?? -1,
      stun: 0,
      name: i === 0 ? "YOU" : RIVAL_PROFILES[i - 1].name,
      color: paint,
      ...createRaceProgress(),
      previous: { x, z },
      recoveries: 0,
      finished: false,
      finishTime: Infinity,
      stuck: 0,
      brain: createRivalBrain(Math.max(0, i - 1)),
      itemTimer: 2 + i * 0.7,
      recoveryGrace: 0,
    };
    setRider(racers[i], (riderIndex + i) % RIDERS.length);
  }
  items = new ItemSystem(
    racers.map((r) => r.state),
    online === "time-trial" ? [] : world.pickups,
    online ? [] : world.targets,
    world.colliders,
  );
  itemView = new ItemView(
    scene,
    items,
    racers.map((r) => r.mesh),
  );
}

function loadTrack(track: Track, online?: OnlineMode) {
  const changed = ensureTrackLoaded(track);
  resetRaceState(online);
  syncModels(visualTime);
  if (changed) {
    cameraDirector.reset(presentationFrame(0));
    renderer.compile(scene, camera);
    dprController.resetGrace(2.0);
  }
}

function renderTrackCards() {
  $("track-brief").textContent = selected.description;
  $("tracks").innerHTML = renderTrackCardsHtml(selected);
  document.querySelectorAll<HTMLButtonElement>("[data-track]").forEach(
    (button) =>
      (button.onclick = () => {
        audio.ui("select");
        if (button.dataset.track !== selected.id)
          loadTrack(tracks.find((t) => t.id === button.dataset.track)!);
      }),
  );
}
function saveCrew() {
  try {
    localStorage.setItem(
      "overdrive-crew-v1",
      JSON.stringify({ index: riderIndex, enabled: ridersEnabled }),
    );
  } catch {
    /* Selection still works when storage is unavailable. */
  }
}
function renderRiders() {
  $("rider-cards").innerHTML = renderRiderCardsHtml(riderIndex, ridersEnabled);
  $("ride-mode").setAttribute("aria-pressed", String(ridersEnabled));
  $("classic-mode").setAttribute("aria-pressed", String(!ridersEnabled));
  $("rider-bio").textContent = ridersEnabled
    ? RIDERS[riderIndex].description
    : "Just the projector. Four casters, one lamp, nobody taking responsibility.";
  $("crew-shortcut").textContent = ridersEnabled
    ? `${RIDERS[riderIndex].name.toUpperCase()} · CHANGE RIDER ↗`
    : "CLASSIC · MEET THE RIDERS ↗";
  $("hero-intro").innerHTML = ridersEnabled
    ? "One borrowed projector. One very bad idea.<br>Hang on. School’s out."
    : "The classroom legend. Now a track menace.<br>Take your overhead projector for the ride of its life.";
  document
    .querySelectorAll<HTMLButtonElement>("[data-rider]")
    .forEach((button) => {
      button.onclick = () => {
        riderIndex = Number(button.dataset.rider);
        ridersEnabled = true;
        changeCrew();
      };
    });
}
function changeCrew() {
  saveCrew();
  racers.forEach((r, i) => setRider(r, (riderIndex + i) % RIDERS.length));
  renderRiders();
  audio.ui("select");
}
$("ride-mode").onclick = () => {
  ridersEnabled = true;
  changeCrew();
};
$("classic-mode").onclick = () => {
  ridersEnabled = false;
  changeCrew();
};
$("crew-shortcut").onclick = () => showTab("garage");
function renderSetups() {
  $("setups").innerHTML = renderSetupCardsHtml(setups, setupIndex);
  document.querySelector(".machine-label strong")!.innerHTML =
    `${setups[setupIndex].name.toUpperCase()} <span>0${setupIndex + 1}</span>`;
  document.querySelectorAll<HTMLButtonElement>("[data-setup]").forEach(
    (b) =>
      (b.onclick = () => {
        setupIndex = Number(b.dataset.setup);
        renderSetups();
        audio.ui("select");
      }),
  );
}
function updatePaint() {
  $("paints").innerHTML = renderPaintsHtml(color);
  document.querySelectorAll<HTMLButtonElement>("[data-color]").forEach(
    (b) =>
      (b.onclick = () => {
        color = b.dataset.color!;
        setProjectorPaint(racers[0].mesh, color);
        racers[0].color = color;
        audio.ui("swatch");
        updatePaint();
      }),
  );
}
function showTab(nextTab: MenuTab) {
  const leavingRace = mode !== "menu";
  tab = nextTab;
  audio.ui("click");
  if (onlineKind) stopOnline();
  if (currentRoom && tab !== "online") void leaveRoom();
  hidden("online", tab !== "online");
  if (tab === "online") {
    void ensureOnlineLoaded().then(({ ui }) => {
      if (tab !== "online") return;
      ui.element.scrollTop = 0;
      void refreshRecords();
    });
  }
  mode = "menu";
  if (leavingRace) {
    loadTrack(selected);
    renderSetups();
  }
  hidden("menu", tab !== "race");
  hidden("garage", tab !== "garage");
  hidden("school", tab !== "school");
  hidden("header", false);
  hidden("footer", tab === "online");
  hidden("hud", true);
  hidden("overlay", true);
  document
    .querySelectorAll("[data-tab]")
    .forEach((el) =>
      el.classList.toggle("active", (el as HTMLElement).dataset.tab === tab),
    );
  clearControls();
}
function startRace(tour = false, online?: OnlineMode) {
  if (onlineKind) stopOnline();
  if (currentRoom) void leaveRoom();
  hidden("online", true);
  loadTrack(selected, online);
  audio.start();
  audio.ui("confirm");
  mode = tour ? "tour" : "countdown";
  count(online ?? (tour ? "free-drive" : "race"));
  for (const id of ["menu", "garage", "school", "header", "footer", "overlay"])
    hidden(id, true);
  hidden("hud", false);
  $("race-title").textContent = tour
    ? "FREE DRIVE / " + selected.name
    : selected.name;
  $("best").textContent = getBest()
    ? `PERSONAL BEST ${format(getBest())}`
    : "SET YOUR FIRST RECORD";
  if (!tour && online !== "club-race") updateCountdown();
}

function updateCountdown() {
  const value = Math.max(0, Math.min(3, Math.ceil(countdownTime))) as
    0 | 1 | 2 | 3;
  if (value === countdownValue) return;
  countdownValue = value;
  hud.setCountdown(value ? String(value) : "GO!");
  audio.countdown(value);
}

function pause() {
  if (mode === "paused") {
    mode = previousMode;
    tilt.reset();
    dprController.resetGrace(1.0);
    hidden("overlay", true);
    audio.start();
    return;
  }
  if (!["race", "countdown", "tour"].includes(mode)) return;
  previousMode = mode;
  mode = "paused";
  clearControls();
  hidden("overlay", false);
  $("overlay-tag").textContent = "RECESS";
  $("overlay-title").textContent = "Take a breather.";
  $("overlay-copy").textContent =
    onlineKind === "room"
      ? "Your friends keep racing while you take a breather. Resume to catch up."
      : "Your projector is keeping the lamp warm.";
  $("results").innerHTML = "";
  hidden("resume", false);
  $("restart").textContent =
    onlineKind === "room"
      ? "LEAVE RACE"
      : "RESTART " + (previousMode === "tour" ? "FREE DRIVE" : "RACE");
}
function recover(racer: Racer) {
  if (racer.finished || racer.recoveryGrace > 0) return;
  const index =
    (racer.checkpoint - 1 + checkpoints.length) % checkpoints.length;
  const p = checkpoints[index],
    tangent = world.curve.getTangentAt(index / checkpoints.length);
  racer.state = createVehicle(p.x, p.z, Math.atan2(tangent.x, tangent.z));
  // The same two seconds stationary and empty boost tank apply to every racer.
  racer.state.boost = 0;
  racer.recoveryGrace = 2;
  racer.recoveries++;
  racer.stuck = 0;
  racer.previous = { x: racer.state.x, z: racer.state.z };
  if (items) {
    const e = items.equipment[racers.indexOf(racer)];
    e.state = racer.state;
    e.stun = 0;
    e.turbo = 0;
    e.immunity = 2;
  }
}
function showFinish(completed: boolean) {
  mode = "finish";
  clearControls();
  riderFeedback.clear();
  hud.setCountdown("");
  hud.clearMessage();
  audio.finish(completed && getPosition() === 1);
  if (completed) {
    count("finish");
    cue("finish");
  }
}

function finish() {
  showFinish(true);
  const previous = getBest();
  const resultTime = racers[0].finishTime;
  const isBest = !previous || resultTime < previous;
  if (isBest) saveBest(resultTime);
  hidden("overlay", false);
  $("overlay-tag").textContent = isBest
    ? "NEW PERSONAL BEST"
    : "CLASS DISMISSED";
  $("overlay-title").textContent =
    getPosition() === 1 ? "Top of the class." : "Gloriously unqualified.";
  $("overlay-copy").textContent =
    `${selected.name} · ${setups[setupIndex].name} · ${ridersEnabled ? RIDERS[riderIndex].name : "Classic"} · 3 laps · ${items.equipment[0].hits} laser hits`;
  renderFinishResults();
  hidden("resume", true);
  $("restart").textContent = "ONE MORE RACE";
}
function renderFinishResults() {
  resultsDirty = false;
  $("results").innerHTML = renderFinishResultsHtml({
    racers,
    raceClosed,
    progress,
    isBest: $("overlay-tag").textContent === "NEW PERSONAL BEST",
    riderIndex,
    ridersEnabled,
    driftReleases,
    hits: items.equipment[0].hits,
    momentCount,
  });
}
function progress(r: Racer) {
  const previous =
    checkpoints[(r.checkpoint - 1 + checkpoints.length) % checkpoints.length];
  const target = checkpoints[r.checkpoint % checkpoints.length];
  const leg = previous.distanceTo(target);
  return (
    r.laps * checkpoints.length +
    r.checkpoint -
    Math.min(1, Math.hypot(r.state.x - target.x, r.state.z - target.z) / leg)
  );
}
function getPosition() {
  const player = racers[0];
  const distance = progress(player);
  let position = 1;
  for (let i = 1; i < racers.length; i++) {
    const rival = racers[i];
    if (
      rival.finished
        ? rival.finishTime < player.finishTime
        : !player.finished && progress(rival) > distance
    )
      position++;
  }
  return position;
}
function updateProgress(r: Racer, dt: number) {
  if (r.finished || r.recoveryGrace > 0) return;
  const crossingTime = advanceRaceProgress(
    r,
    r.previous,
    r.state,
    gates,
    selected.width * 0.63,
    raceTime,
    dt,
  );
  if (crossingTime === null) return;
  resultsDirty = true;
  if (r.laps >= 3) {
    r.finished = true;
    r.finishTime = crossingTime;
    r.state.vx = r.state.vz = r.state.speed = 0;
  }
}
function collide(r: Racer) {
  for (const c of world.colliders) {
    if (c.type === "box") collideAABB(r.state, c.minX, c.maxX, c.minZ, c.maxZ);
    else collideCircle(r.state, c.x, c.z, c.radius);
  }
}
function step(dt: number) {
  if (onlineKind) {
    stepOnline(dt);
    return;
  }
  if (mode === "countdown") {
    countdownTime -= dt;
    updateCountdown();
    if (countdownTime <= 0) mode = "race";
    return;
  }
  if (mode !== "race" && mode !== "tour" && mode !== "finish") return;
  if (mode === "finish" && raceClosed) return;
  raceTime += dt;
  for (const r of racers) {
    r.previous.x = r.state.x;
    r.previous.z = r.state.z;
    r.recoveryGrace = Math.max(0, r.recoveryGrace - dt);
  }
  input.throttle =
    isDown("KeyW") || isDown("ArrowUp")
      ? 1
      : isDown("KeyS") || isDown("ArrowDown")
        ? -1
        : 0;
  input.steer = steeringInput();
  input.brake = isDown("Space");
  input.boost = isDown("ShiftLeft") || isDown("ShiftRight");
  const player = racers[0];
  if (items.equipment[0].stun > 0) {
    input.throttle *= 0.25;
    input.steer *= 0.6;
    input.boost = false;
    player.state.driftCharge = player.state.driftTurbo = 0;
  }
  if (!player.finished && player.recoveryGrace === 0)
    stepVehicle(player.state, input, dt, setups[setupIndex]);
  collide(player);
  if (mode === "race" || mode === "finish") {
    for (let i = 1; i < racers.length; i++) {
      const r = racers[i];
      if (r.finished || r.recoveryGrace > 0) continue;
      const target = checkpoints[r.checkpoint % checkpoints.length];
      peerStates.length = 0;
      for (const other of racers)
        if (other !== r && !other.finished) peerStates.push(other.state);
      const ai = driveRival(
        r.brain,
        r.state,
        target,
        checkpoints[(r.checkpoint + 1) % checkpoints.length],
        peerStates,
        selected.width,
        raceTime,
        aiInput,
      );
      if (items.equipment[i].stun > 0) {
        ai.throttle *= 0.25;
        ai.steer *= 0.6;
        ai.boost = false;
        r.state.driftCharge = r.state.driftTurbo = 0;
      }
      stepVehicle(r.state, ai, dt, RIVAL_PROFILES[i - 1].tuning);
      r.itemTimer -= dt;
      const equipment = items.equipment[i];
      if (r.itemTimer <= 0 && equipment.item) {
        let shouldUse = false;
        if (equipment.item === "laser") {
          const forwardX = Math.sin(r.state.yaw),
            forwardZ = Math.cos(r.state.yaw);
          for (let k = 0; k < racers.length; k++) {
            const other = racers[k];
            if (other === r || other.finished) continue;
            const dx = other.state.x - r.state.x,
              dz = other.state.z - r.state.z,
              d = Math.hypot(dx, dz);
            if (
              d > 1.4 &&
              d < 29 &&
              (dx * forwardX + dz * forwardZ) / d > 0.993
            ) {
              shouldUse = true;
              break;
            }
          }
        } else if (equipment.item === "shield") {
          for (let k = 0; k < racers.length; k++) {
            const other = racers[k];
            if (other === r) continue;
            const dx = other.state.x - r.state.x,
              dz = other.state.z - r.state.z;
            if (dx * dx + dz * dz < 225) {
              shouldUse = true;
              break;
            }
          }
        } else if (
          equipment.item === "turbo" &&
          Math.abs(ai.steer) < 0.15 &&
          r.state.speed > 6
        ) {
          shouldUse = true;
        }
        if (shouldUse) {
          items.use(i);
          r.itemTimer = 2.5 + i * 0.7;
        }
      }
      collide(r);
      r.stuck = Math.abs(r.state.speed) < 0.7 ? r.stuck + dt : 0;
      if (r.stuck > 3.5) {
        recover(r);
        r.stuck = 0;
      }
    }
    for (let i = 0; i < racers.length; i++)
      for (let j = i + 1; j < racers.length; j++) {
        if (
          racers[i].finished ||
          racers[j].finished ||
          racers[i].recoveryGrace > 0 ||
          racers[j].recoveryGrace > 0
        )
          continue;
        const a = racers[i].state,
          b = racers[j].state;
        const dx = a.x - b.x,
          dz = a.z - b.z,
          dist = Math.hypot(dx, dz);
        if (dist < 1.4 && dist > 0.001) {
          const nx = dx / dist,
            nz = dz / dist,
            overlap = (1.4 - dist) * 0.5;
          a.x += nx * overlap;
          a.z += nz * overlap;
          b.x -= nx * overlap;
          b.z -= nz * overlap;
          const vel = (a.vx - b.vx) * nx + (a.vz - b.vz) * nz;
          if (vel < 0) {
            a.driftCharge = a.driftTurbo = b.driftCharge = b.driftTurbo = 0;
            a.vx -= vel * nx * 0.6;
            a.vz -= vel * nz * 0.6;
            b.vx += vel * nx * 0.6;
            b.vz += vel * nz * 0.6;
          }
        }
      }
    // Judge everyone after movement and contacts, then classify the finish together.
    for (const r of racers) updateProgress(r, dt);
    if (player.finished && mode === "race") finish();
    if (mode === "finish") {
      // Keep simulating real driving after the player's finish; a time limit bounds a stuck rival.
      raceClosed =
        racers.every((r) => r.finished) ||
        raceTime >= Math.max(180, player.finishTime + 60);
      if (raceClosed) resultsDirty = true;
    }
  }
  activeStates.length = 0;
  for (let i = 0; i < racers.length; i++) {
    const r = racers[i];
    const active =
      !r.finished && r.recoveryGrace === 0 && (mode !== "tour" || i === 0);
    items.equipment[i].active = active;
    if (active) activeStates.push(r.state);
  }
  for (const event of mischief.stepPhysics(dt, activeStates)) {
    if (activeStates[event.racerIndex] === player.state) {
      momentCount++;
      audio.mischief();
      announce(event.title, 1.4, -1);
    }
  }
  items.step(dt);
  if (pendingUse || isDown("KeyE") || isDown("KeyQ")) items.use(0);
  pendingUse = false;
  for (const event of items.drainEvents()) {
    itemView.event(event);
    const isPlayer = event.owner === 0;
    if (event.type === "pickup" && isPlayer) {
      audio.pickup();
      announce(
        `${ITEM_INFO[event.kind!].name} · ${touchDevice ? "TAP SUPPLY TO USE" : "E TO USE"}`,
        2.1,
      );
    }
    if (event.type === "laser" && isPlayer) audio.laser();
    if (event.type === "shield" && isPlayer) {
      audio.shield();
      announce("TRANSPARENCY SHIELD · 7 SECONDS", 1.5);
    }
    if (event.type === "turbo" && isPlayer) {
      audio.boost();
      announce("CAPACITOR KICK!", 1.3);
    }
    if (event.type === "hit") {
      if (event.victim === 0) {
        hitFlash = 0.55;
        audio.hit();
        announce(`${racers[event.owner].name.toUpperCase()} TAGGED YOU`, 1.5);
      } else if (isPlayer) {
        audio.hit();
        announce(`TAGGED ${racers[event.victim!].name.toUpperCase()}`, 1.5);
      }
    }
    if (event.type === "blocked" && (isPlayer || event.victim === 0)) {
      audio.shield();
      announce("LASER BLOCKED!", 1.3);
    }
    if (event.type === "target" && isPlayer) {
      audio.pickup();
      announce("POP QUIZ CLEARED · +20% LAMP", 1.6);
    }
  }
  // Grass and paved aprons stay explorable, but cutting far off the racing path costs speed.
  for (const r of racers) {
    if (r.finished || (mode === "tour" && r !== player)) continue;
    if (offTrack(r.state)) {
      const friction = Math.exp(-1.4 * dt);
      r.state.vx *= friction;
      r.state.vz *= friction;
    }
  }
  if (Math.abs(player.state.x) > 90 || Math.abs(player.state.z) > 90)
    recover(player);
}

function offTrack(state: VehicleState) {
  let minDistSq = Infinity;
  for (let i = 0; i < checkpoints.length; i++) {
    const dx = checkpoints[i].x - state.x,
      dz = checkpoints[i].z - state.z;
    minDistSq = Math.min(minDistSq, dx * dx + dz * dz);
  }
  return minDistSq > (selected.width * 0.65) ** 2;
}

function announce(text: string, seconds: number, priority = 0) {
  lastEventText = text;
  hud.announce(text, seconds, priority);
}

const courseSurfaces: Record<Track["theme"], Surface> = {
  indoor: "tile",
  campus: "paver",
  park: "gravel",
};

const frameView = {} as {
  -readonly [K in keyof PresentationFrame]: PresentationFrame[K];
};
function presentationFrame(dt: number): PresentationFrame {
  const { state, checkpoint } = racers[0];
  frameView.state = state;
  frameView.mode = mode;
  frameView.tab = tab;
  frameView.cameraMode = cameraMode;
  frameView.dt = dt;
  frameView.time = visualTime;
  frameView.countdown = countdownTime;
  frameView.boosting = observer.out.boosting;
  frameView.overheated = observer.out.overheated;
  frameView.itemTurbo = items.equipment[0].turbo > 0;
  frameView.surface = offTrack(state) ? "grass" : courseSurfaces[selected.theme];
  frameView.reducedMotion = reducedMotion.matches;
  frameView.touch = touchDevice;
  frameView.viewportWidth = viewportWidth;
  frameView.viewportHeight = viewportHeight;
  frameView.checkpoint =
    checkpoints[(checkpoint - 1 + checkpoints.length) % checkpoints.length];
  frameView.nextCheckpoint = checkpoints[checkpoint % checkpoints.length];
  frameView.trackId = selected.id;
  return frameView;
}

function cue(kind: PresentationCue, strength = 1) {
  cameraDirector.cue(kind, strength);
  raceEffects.cue(kind, presentationFrame(0));
}

// Observe each fixed step so short transitions survive frames with several steps.
function observePlayer() {
  const { state, laps, recoveries, recoveryGrace } = racers[0];
  if (recoveries > lastRecoveryCue) {
    lastRecoveryCue = recoveries;
    observer.reset(state);
    cue("recover");
    if (mode === "race")
      announce(
        onlineKind ? "RECOVERING · +2 SEC" : "RECOVERING · 2 SECOND STOP",
        2.5,
        2,
      );
  }
  if (laps > lastLapCue && laps < 3) {
    lastLapCue = laps;
    audio.lap(laps === 2);
    cue("lap");
    announce(
      laps === 2 ? "FINAL LAP · MAKE IT COUNT" : "LAP 2 · CLASS IS IN SESSION",
      2.4,
      1,
    );
  }
  const boostIntent =
    input.boost &&
    !input.brake &&
    input.throttle > 0 &&
    recoveryGrace === 0 &&
    items.equipment[0].stun <= 0;
  const transition = observer.observe(state, boostIntent, DRIFT_READY_CHARGE);
  if (transition.driftReady) {
    cue("drift-ready");
    audio.driftReady();
  }
  if (transition.kick) {
    driftReleases++;
    cue("kick");
    audio.driftRelease();
    announce("CASTER KICK!", 1.1);
  }
  if (transition.boostStart) {
    cue("boost-start");
    audio.boost();
  }
  if (transition.impactStrength > 0) {
    cue("impact", transition.impactStrength);
    audio.hit();
  }
  trails.update(state);
}

const modelTarget = new THREE.Vector3();
const animOptions = {
  idle: false,
  stun: 0,
  time: 0,
  boosting: false,
  overheated: undefined as boolean | undefined,
  kick: false,
  turbo: false,
  celebrating: false,
};
function syncModels(time: number, dt = 0) {
  visibleStates.length = 0;
  const solo =
    mode === "menu" ||
    onlineKind === "trial" ||
    mode === "tour" ||
    (mode === "paused" && previousMode === "tour");
  for (let i = 0; i < racers.length; i++) {
    const r = racers[i],
      s = r.state;
    r.mesh.visible = i === 0 || (!solo && !r.finished);
    if (!r.mesh.visible) continue;
    visibleStates.push(s);
    if (onlineKind === "room" && mode !== "menu") {
      if (dt > 0)
        r.mesh.position.lerp(
          modelTarget.set(s.x, 0.055, s.z),
          1 - Math.exp(-22 * dt),
        );
    } else r.mesh.position.set(s.x, 0.055, s.z);
    r.mesh.rotation.set(0, s.yaw, 0);
    r.stun = items.equipment[i].stun;
    const boosting = i === 0 && observer.out.boosting;
    animOptions.idle = mode === "menu";
    animOptions.stun = r.stun;
    animOptions.time = time;
    animOptions.boosting = boosting;
    animOptions.overheated = i === 0 ? observer.out.overheated : undefined;
    animOptions.kick = s.driftTurbo > 0;
    animOptions.turbo =
      s.driftTurbo > 0 || items.equipment[i].turbo > 0 || boosting;
    animOptions.celebrating = mode === "finish" && i === 0;
    animateProjector(r.mesh, s, dt, time, animOptions);
    if (ridersEnabled) animateRider(r.mesh, s, dt, time, animOptions);
  }
}

const hudFrame = {} as HudFrame<Racer>;
function updateHUD(frame: PresentationFrame) {
  hudFrame.racers = racers;
  hudFrame.equipment = items.equipment;
  hudFrame.progress = progress;
  hudFrame.position = getPosition();
  hudFrame.raceTime = raceTime;
  hudFrame.tour =
    mode === "tour" || (mode === "paused" && previousMode === "tour");
  hudFrame.trial = onlineKind === "trial";
  hudFrame.ghost = activeGhost;
  hudFrame.touch = touchDevice;
  hudFrame.boosting = frame.boosting;
  hudFrame.overheated = frame.overheated;
  hudFrame.hitFlash = hitFlash;
  hudFrame.nextCheckpoint = frame.nextCheckpoint;
  hudFrame.cameraYaw = frame.state.yaw;
  hud.update(hudFrame);
  if (!onlineKind && mode === "finish" && resultsDirty) renderFinishResults();
}

function toggleSound() {
  audio.toggle();
  $("sound").innerHTML = `SOUND <span>${audio.enabled ? "ON" : "OFF"}</span> ◌`;
  $("race-sound").textContent = `SOUND ${audio.enabled ? "ON" : "OFF"}`;
  $("sound").setAttribute(
    "aria-label",
    audio.enabled ? "Mute sound" : "Enable sound",
  );
}
$("sound").onclick = toggleSound;
$("race-sound").onclick = toggleSound;
$("item-slot").onclick = () => {
  if (mode === "race" || mode === "tour") pendingUse = true;
};
countVisiblePage();
$("start").onclick = () => startRace();
$("tour").onclick = () => startRace(true);
$("export-model").onclick = async () => {
  const button = $<HTMLButtonElement>("export-model");
  button.disabled = true;
  $("export-status").textContent = "Preparing your school model…";
  try {
    const { GLTFExporter } =
      await import("three/examples/jsm/exporters/GLTFExporter.js");
    const model = scene.getObjectByName(`school-${selected.id}`)!;
    model.userData = {
      description:
        "Stylized SVLG Gaildorf school interpretation. Dimensions and floor plan are invented for gameplay.",
      references: "See docs/school-reference.md",
      track: selected.name,
    };
    const data = await new GLTFExporter().parseAsync(model, { binary: true });
    const url = URL.createObjectURL(
      new Blob([data as ArrayBuffer], { type: "model/gltf-binary" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = `svlg-${selected.id}.glb`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    $("export-status").textContent =
      "Model downloaded. Open the GLB in a compatible 3D viewer or editor.";
  } catch (error) {
    $("export-status").textContent = "Model export failed. Please try again.";
    console.error(error);
  } finally {
    button.disabled = false;
  }
};
$("garage-done").onclick = () => showTab("race");
$("pause").onclick = pause;
function setTiltEnabled(enabled: boolean, message: string) {
  clearTimeout(tiltTimeout);
  tiltEnabled = enabled;
  tilt.reset();
  $("touch-tilt").textContent = enabled ? "TILT ON" : "TILT OFF";
  $("touch-tilt").setAttribute("aria-pressed", String(enabled));
  $("tilt-status").textContent = message;
}
$("touch-tilt").onclick = async () => {
  if (tiltEnabled) {
    setTiltEnabled(false, "Touch steering ready.");
    return;
  }
  if (!window.isSecureContext) {
    setTiltEnabled(false, "Tilt needs HTTPS. Touch controls still work.");
    return;
  }
  if (typeof DeviceOrientationEvent === "undefined") {
    setTiltEnabled(false, "Motion sensing unavailable. Use the touch arrows.");
    return;
  }
  const button = $<HTMLButtonElement>("touch-tilt");
  button.disabled = true;
  try {
    const sensor = DeviceOrientationEvent as typeof DeviceOrientationEvent & {
      requestPermission?: () => Promise<string>;
    };
    if (
      sensor.requestPermission &&
      (await sensor.requestPermission()) !== "granted"
    ) {
      setTiltEnabled(
        false,
        "Motion access declined. Touch controls still work.",
      );
      return;
    }
    setTiltEnabled(
      true,
      "Hold your phone comfortably. Tilt left or right to steer.",
    );
    tiltTimeout = setTimeout(() => {
      setTiltEnabled(
        false,
        "No motion data. Use touch steering or try TILT again.",
      );
    }, 5000);
  } catch {
    setTiltEnabled(
      false,
      "Motion access unavailable. Touch controls still work.",
    );
  } finally {
    button.disabled = false;
  }
};
window.addEventListener("deviceorientation", (event) => {
  if (!tiltEnabled || document.hidden) return;
  // iOS exposes the viewport rotation through window.orientation, including in Safari's mobile viewport.
  const angle =
    (window as Window & { orientation?: number }).orientation ??
    screen.orientation?.angle ??
    0;
  if (
    event.beta !== null &&
    event.gamma !== null &&
    Number.isFinite(event.beta) &&
    Number.isFinite(event.gamma)
  )
    clearTimeout(tiltTimeout);
  // A permission prompt can pause the game; wait for resume to calibrate the grip.
  if (!["race", "tour", "countdown"].includes(mode)) return;
  if (tilt.sample(event.beta, event.gamma, angle, performance.now())) {
    clearTimeout(tiltTimeout);
    $("tilt-status").textContent = "Tilt to steer · toggle off/on to recenter";
  }
});
$("touch-recover").onclick = recoverPlayer;
$("touch-camera").onclick = () => {
  cameraMode = (cameraMode + 1) % 2;
};
$("resume").onclick = pause;
$("restart").onclick = () => {
  if (onlineKind === "trial") {
    void launchTrial(activeGhost || undefined);
    return;
  }
  if (onlineKind === "room") {
    void returnToClub();
    return;
  }
  startRace(previousMode === "tour" && mode === "paused");
};
$("quit").onclick = () => {
  showTab("race");
};
document
  .querySelectorAll<HTMLButtonElement>("[data-tab]")
  .forEach((b) => (b.onclick = () => showTab(b.dataset.tab as MenuTab)));
document.querySelector<HTMLAnchorElement>(".wordmark")!.onclick = (e) => {
  e.preventDefault();
  showTab("race");
};
window.addEventListener("keydown", (e) => {
  if (
    ["Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(
      e.code,
    ) &&
    mode !== "menu"
  )
    e.preventDefault();
  if (
    e.target instanceof HTMLInputElement ||
    e.target instanceof HTMLSelectElement ||
    e.target instanceof HTMLTextAreaElement
  )
    return;
  if (e.repeat) return;
  // A tap can begin and end between two animation frames.
  if (
    (mode === "race" || mode === "tour") &&
    (e.code === "KeyE" || e.code === "KeyQ")
  )
    pendingUse = true;
  if (e.code === "KeyR") recoverPlayer();
  if (e.code === "Escape") pause();
  if (e.code === "KeyC") cameraMode = (cameraMode + 1) % 2;
  if (
    e.code === "Enter" &&
    mode === "menu" &&
    !$("menu").classList.contains("hidden")
  )
    startRace();
  keys.add(e.code);
});
window.addEventListener("keyup", (e) => keys.delete(e.code));
window.addEventListener("blur", () => {
  clearControls();
  if (["race", "tour", "countdown"].includes(mode)) pause();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    clearControls();
    if (["race", "tour", "countdown"].includes(mode)) pause();
  }
});
document.querySelectorAll<HTMLButtonElement>("[data-key]").forEach((b) => {
  b.oncontextmenu = (e) => e.preventDefault();
  b.onpointerdown = (e) => {
    if (!["race", "tour", "countdown"].includes(mode)) return;
    e.preventDefault();
    b.setPointerCapture(e.pointerId);
    touchPointers.set(e.pointerId, b);
    b.classList.add("held");
    audio.start();
  };
  const release = (e: PointerEvent) => {
    touchPointers.delete(e.pointerId);
    b.classList.toggle("held", [...touchPointers.values()].includes(b));
  };
  b.onpointerup = b.onpointercancel = b.onlostpointercapture = release;
});
function resizeViewport() {
  const { width, height } = viewport.getBoundingClientRect();
  if (!(width > 0 && height > 0)) return;
  viewportWidth = width;
  viewportHeight = height;
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  renderer.setSize(width, height, false);
  dprController.resetGrace(1.0);
}
new ResizeObserver(() => requestAnimationFrame(resizeViewport)).observe(
  viewport,
);
window.addEventListener("resize", resizeViewport);
window.addEventListener("orientationchange", () => {
  clearControls();
  if (["race", "tour", "countdown"].includes(mode)) pause();
});
// Online racing shares the deterministic simulation used to check submitted runs.
// Loaded on demand when opening THE CLUB or visiting a #room= / #ghost= invitation.
type OnlineBundle = typeof import("./online-bundle");
let onlineBundle: OnlineBundle | null = null;
let onlineBundlePromise: Promise<OnlineBundle> | null = null;
let onlineUI: OnlineUI | null = null;
let onlineClient: OnlineClient | null = null;
let onlineInitialized = false;
let onlineKind: "trial" | "room" | null = null;
let onlineRace: OnlineRace | null = null;
let currentRoom: Room | null = null;
let trialChallenge = "";
let trialInputs: [number, number][] = [];
let activeGhost: Ghost | null = null;
let ghostMesh: THREE.Group | null = null;
let networkTimer: ReturnType<typeof setTimeout> | undefined;
let networkGeneration = 0;
let syncSequence = 0;
let networkFailures = 0;
let serverOffset = 0;
let lastServerTick = 0;
let lastOnlineEvent = -1;
let onlineFinishing = false;
let pendingUse = false;
let pendingRecover = false;
let recordsGeneration = 0;

async function ensureOnlineLoaded() {
  if (!onlineBundlePromise) {
    onlineBundlePromise = import("./online-bundle").then((mod) => {
      onlineBundle = mod;
      onlineUI = new mod.OnlineUI();
      onlineClient = new mod.OnlineClient();
      if (!onlineInitialized) {
        onlineInitialized = true;
        initOnline(onlineUI, onlineClient);
      }
      return mod;
    });
  }
  const bundle = await onlineBundlePromise;
  return { bundle, ui: onlineUI!, client: onlineClient! };
}

function steeringInput() {
  const left = isDown("KeyA") || isDown("ArrowLeft");
  const right = isDown("KeyD") || isDown("ArrowRight");
  return left || right
    ? Number(right) - Number(left)
    : tiltEnabled
      ? tilt.steer(performance.now())
      : 0;
}
function onlineMask() {
  if (document.hidden || mode === "paused" || mode === "finish") return 0;
  const steer = steeringInput();
  return (
    (isDown("KeyW") || isDown("ArrowUp") ? 1 : 0) |
    (isDown("KeyS") || isDown("ArrowDown") ? 2 : 0) |
    (steer < -0.15 ? 4 : 0) |
    (steer > 0.15 ? 8 : 0) |
    (isDown("Space") ? 16 : 0) |
    (isDown("ShiftLeft") || isDown("ShiftRight") ? 32 : 0) |
    (isDown("KeyE") || isDown("KeyQ") || pendingUse ? 64 : 0) |
    (isDown("KeyR") || pendingRecover ? 128 : 0)
  );
}
async function ensureOnlineSession() {
  const { ui, client } = await ensureOnlineLoaded();
  const name =
    ui.input("online-name").value.trim().slice(0, 20) || "The Doodler";
  if (!client.player || client.player.name !== name)
    await client.session(name);
  try {
    localStorage.setItem("overdrive-club-name", name);
  } catch {}
  return client.player!;
}
async function onlineAction(action: () => Promise<void>) {
  const { ui } = await ensureOnlineLoaded();
  ui.setBusy(true);
  audio.ui("click");
  ui.status("Checking in at the school office…");
  try {
    await action();
  } catch (error) {
    audio.ui("error");
    ui.status(
      error instanceof Error
        ? error.message
        : "The school office is unavailable.",
      true,
    );
  } finally {
    ui.setBusy(false);
  }
}
async function refreshRecords() {
  const generation = ++recordsGeneration;
  const { ui, client } = await ensureOnlineLoaded();
  if (generation !== recordsGeneration) return;
  const track = ui.input("online-track").value || selected.id;
  const setup = Number(ui.input("online-setup").value || 0);
  ui.status("Fetching the noticeboard…");
  try {
    const result = await client.records(
      track,
      setup,
      ui.input("online-period").value,
    );
    if (generation !== recordsGeneration) return;
    ui.records(
      result.records,
      (id) =>
        void onlineAction(async () => {
          const { ghost } = await client.ghost(id);
          await launchTrial(ghost);
        }),
    );
    ui.status("School records · verified runs · three laps");
  } catch (error) {
    if (generation === recordsGeneration)
      ui.status(
        error instanceof Error ? error.message : "Records unavailable.",
        true,
      );
  }
}
function clubOptions() {
  const ui = onlineUI!;
  return {
    track: ui.input("online-track").value,
    setup: Number(ui.input("online-setup").value),
    rider: riderIndex,
    color,
  };
}
function initOnline(ui: OnlineUI, client: OnlineClient) {
  for (const track of tracks) {
    const option = document.createElement("option");
    option.value = track.id;
    option.textContent = track.name;
    ui.el("online-track").append(option);
  }
  setups.forEach((setup, index) => {
    const option = document.createElement("option");
    option.value = String(index);
    option.textContent = setup.name;
    ui.el("online-setup").append(option);
  });
  for (const id of ["online-track", "online-setup", "online-period"])
    ui.el(id).onchange = () => {
      audio.ui("select");
      if (id !== "online-period") {
        activeGhost = null;
        ui.el("online-ghost-note").textContent = "";
        ui.el("online-trial").textContent = "SET A SCHOOL RECORD ↗";
        ui.el("online-trial").onclick = () =>
          void onlineAction(() => launchTrial());
      }
      void refreshRecords();
    };
  ui.el("online-refresh").onclick = () => void refreshRecords();
  ui.el("online-trial").onclick = () =>
    void onlineAction(() => launchTrial());
  ui.el("online-back").onclick = () => {
    void leaveRoom();
    showTab("race");
  };
  ui.el("online-create").onclick = () =>
    void onlineAction(async () => {
      await ensureOnlineSession();
      const { room } = await client.room("create", clubOptions());
      if (room) enterRoom(room);
    });
  ui.el("online-join").onclick = () =>
    void onlineAction(async () => {
      await ensureOnlineSession();
      let code = ui.input("online-code").value.trim();
      if (code.includes("#"))
        code = new URLSearchParams(code.split("#")[1]).get("room") || "";
      const { room } = await client.room("join", {
        code,
        rider: riderIndex,
        color,
      });
      if (room) enterRoom(room);
    });
  ui.el("online-room-start").onclick = () =>
    void onlineAction(async () => {
      if (!currentRoom) return;
      const { room } = await client.room("start", {
        code: currentRoom.code,
      });
      if (room) receiveRoom(room);
    });
  ui.el("online-copy").onclick = () =>
    void onlineAction(async () => {
      if (!currentRoom) return;
      await copyInvite("room", currentRoom.code);
      ui.status("Invitation copied. Send it to your accomplices.");
    });
  ui.el("online-leave").onclick = () =>
    void onlineAction(async () => {
      await leaveRoom();
      ui.status("You left the club.");
    });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && currentRoom && !networkTimer) scheduleRoomSync(0);
  });
}
function checkInvitation() {
  const invite = new URLSearchParams(location.hash.slice(1));
  if (!invite.has("room") && !invite.has("ghost")) return;
  showTab("online");
  void ensureOnlineLoaded().then(({ ui, client }) => {
    if (invite.has("room")) {
      ui.input("online-code").value = invite.get("room")!.slice(0, 64);
      ui.status("You’ve been invited. Choose a name and join the club.");
    } else if (invite.has("ghost")) {
      void onlineAction(async () => {
        const { ghost } = await client.ghost(
          invite.get("ghost")!.slice(0, 80),
        );
        ui.input("online-track").value = ghost.track;
        ui.input("online-setup").value = String(ghost.setup);
        activeGhost = ghost;
        ui.el("online-ghost-note").textContent =
          `Challenge from ${ghost.name} · ${format(ghost.time)}. Race their ghost when you’re ready.`;
        ui.el("online-trial").textContent = "RACE THIS GHOST ↗";
        ui.el("online-trial").onclick = () =>
          void onlineAction(() => launchTrial(ghost));
        ui.status("Ghost challenge loaded.");
      });
    }
  });
}
async function copyInvite(kind: "room" | "ghost", id: string) {
  const url = new URL(location.href);
  url.hash = `${kind}=${encodeURIComponent(id)}`;
  await navigator.clipboard.writeText(url.href);
}
function clearGhost() {
  if (ghostMesh) {
    disposeProjector(ghostMesh);
    ghostMesh = null;
  }
}
function stopOnline() {
  onlineKind = null;
  onlineRace = null;
  onlineFinishing = false;
  trialInputs = [];
  trialChallenge = "";
  lastOnlineEvent = -1;
  pendingUse = false;
  pendingRecover = false;
  clearGhost();
  $("online-share")?.remove();
  if (currentRoom) void leaveRoom();
}
async function launchTrial(ghost?: Ghost) {
  const { bundle, ui, client } = await ensureOnlineLoaded();
  const player = await ensureOnlineSession();
  const track = ghost?.track || ui.input("online-track").value;
  const setup = ghost?.setup ?? Number(ui.input("online-setup").value);
  if (ghost && ghost.version !== bundle.ONLINE_VERSION)
    throw new Error(
      "This ghost used older racing rules. Set a fresh school record instead.",
    );
  const challenge = await client.trial(track, setup);
  if (challenge.version !== bundle.ONLINE_VERSION)
    throw new Error(
      "The school has new racing rules. Reload the game to compete.",
    );
  selected = tracks.find((t) => t.id === track)!;
  setupIndex = setup;
  startRace(false, "time-trial");
  onlineKind = "trial";
  onlineFinishing = false;
  trialChallenge = challenge.challenge;
  trialInputs = [];
  activeGhost = ghost || null;
  onlineRace = bundle.createOnlineRace(
    track,
    setup,
    [{ ...player, rider: riderIndex, color }],
    true,
  );
  applyOnlineRace();
  if (ghost) {
    ghostMesh = createProjector("#85cfc7", 5, {
      ghost: true,
      trackId: selected.id,
    });
    scene.add(ghostMesh);
  }
  $("race-title").textContent = `SCHOOL RECORDS / ${selected.name}`;
  $("best").textContent = ghost
    ? `${ghost.name.toUpperCase()} · ${format(ghost.time)}`
    : "VERIFIED TIME TRIAL · NO ITEMS";
}
// Keep server order for rivals, with the local player always in slot zero.
const onlinePlayers: OnlineRace["players"] = [];
function orderedOnlinePlayers() {
  onlinePlayers.length = 0;
  if (!onlineRace) return onlinePlayers;
  const id = onlineClient?.player?.id;
  for (const p of onlineRace.players) {
    if (p.id === id) onlinePlayers.unshift(p);
    else onlinePlayers.push(p);
  }
  return onlinePlayers;
}
function applyOnlineRace() {
  if (!onlineRace) return;
  const players = orderedOnlinePlayers();
  for (let i = 0; i < players.length; i++) {
    const p = players[i],
      r = racers[i];
    Object.assign(r.state, p.state);
    r.checkpoint = p.checkpoint;
    r.laps = p.laps;
    r.finished = p.finished;
    r.finishTime = (p.finishTicks ?? Infinity) / 120;
    r.recoveries = p.recoveries;
    r.recoveryGrace = p.recoveryTicks / 120;
    r.name = p.name;
    if (r.color !== p.color) {
      r.color = p.color;
      setProjectorPaint(r.mesh, p.color);
    }
    setRider(r, p.rider);
    Object.assign(items.equipment[i], p.equipment);
  }
  for (let i = 0; i < items.pickups.length; i++)
    items.pickups[i].cooldown = onlineRace.pickupCooldowns[i] || 0;
  let newestEvent = lastOnlineEvent;
  for (const event of onlineRace.events) {
    if (event.tick <= lastOnlineEvent) continue;
    newestEvent = Math.max(newestEvent, event.tick);
    const ownerId = onlineRace.players[event.owner]?.id;
    const victimId =
      event.victim === undefined
        ? undefined
        : onlineRace.players[event.victim]?.id;
    const owner = players.findIndex((p) => p.id === ownerId);
    const victim =
      victimId === undefined
        ? undefined
        : players.findIndex((p) => p.id === victimId);
    itemView.event({ ...event, owner, victim });
    if (owner === 0 && event.type === "laser") audio.laser();
    if (owner === 0 && event.type === "pickup") audio.pickup();
    if (owner === 0 && event.type === "shield") audio.shield();
    if (owner === 0 && event.type === "turbo") audio.boost();
    if (victim === 0 && event.type === "hit") {
      hitFlash = 0.55;
      audio.hit();
    }
  }
  lastOnlineEvent = newestEvent;
  raceTime = (onlineRace.tick + (players[0]?.penaltyTicks || 0)) / 120;
}
function stepOnline(dt: number) {
  if (!onlineRace) return;
  if (
    onlineKind === "room" &&
    mode === "paused" &&
    currentRoom?.status === "countdown" &&
    Date.now() + serverOffset < currentRoom.startAt
  )
    return;
  if (mode === "countdown") {
    if (onlineKind === "room") {
      countdownTime =
        (currentRoom!.startAt - (Date.now() + serverOffset)) / 1000;
    } else countdownTime -= dt;
    updateCountdown();
    if (countdownTime <= 0) mode = "race";
    return;
  }
  if (onlineKind === "trial" && mode !== "race") return;
  if (onlineKind === "room" && mode === "finish") return;
  if (onlineKind === "room" && onlineRace.tick - lastServerTick > 90) return;
  const mask = onlineMask();
  if (onlineKind === "trial") {
    const previous = trialInputs.at(-1);
    if (previous && previous[0] === mask) previous[1]++;
    else trialInputs.push([mask, 1]);
  }
  onlineInputs.length = onlineRace.players.length;
  for (let i = 0; i < onlineRace.players.length; i++) {
    const p = onlineRace.players[i];
    onlineInputs[i] =
      p.id === onlineClient?.player?.id ? mask : p.previousInput;
  }
  const bundle = onlineBundle!;
  bundle.advanceOnlineRace(onlineRace, onlineInputs, 1);
  if (onlineKind === "trial") pendingUse = pendingRecover = false;
  applyOnlineRace();
  const controls = bundle.decodeOnlineInput(mask);
  input.throttle = controls.throttle;
  input.steer = controls.steer;
  input.boost = controls.boost;
  input.brake = controls.brake;
  const player = racers[0];
  if (
    onlineKind === "trial" &&
    (player.finished || onlineRace.done) &&
    !onlineFinishing
  )
    void finishOnline(player.finished);
}
function updateGhost() {
  if (!ghostMesh || !activeGhost || onlineKind !== "trial") return;
  const frames = activeGhost.frames;
  const time = (onlineRace?.tick || 0) / 120;
  let hi = frames.findIndex((f) => f[0] >= time);
  if (hi < 0) hi = frames.length - 1;
  const a = frames[Math.max(0, hi - 1)],
    b = frames[hi];
  if (!a || !b) return;
  const t = Math.max(
    0,
    Math.min(1, (time - a[0]) / Math.max(0.001, b[0] - a[0])),
  );
  ghostMesh.position.set(
    THREE.MathUtils.lerp(a[1], b[1], t),
    0.055,
    THREE.MathUtils.lerp(a[2], b[2], t),
  );
  ghostMesh.rotation.y =
    a[3] + Math.atan2(Math.sin(b[3] - a[3]), Math.cos(b[3] - a[3])) * t;
  ghostMesh.visible = mode !== "menu" && time <= activeGhost.time + 2;
}
async function finishOnline(completed = true) {
  if (onlineFinishing) return;
  onlineFinishing = true;
  showFinish(completed);
  hidden("overlay", false);
  hidden("resume", true);
  $("overlay-tag").textContent =
    onlineKind === "trial" ? "SCHOOL RECORDS" : "AFTER-SCHOOL CLUB";
  $("overlay-title").textContent = completed
    ? "Class dismissed."
    : "The bell has rung.";
  $("overlay-copy").textContent =
    onlineKind === "trial" && completed
      ? "Checking your run at the school office…"
      : completed
        ? "A little chaos between friends. Shall we do it again?"
        : "Three-minute session ended. Try a fresh run.";
  $("results").replaceChildren();
  const time = document.createElement("div");
  time.className = "result-time";
  time.textContent = completed
    ? format(racers[0].finishTime)
    : format(raceTime);
  $("results").append(time);
  $("restart").textContent =
    onlineKind === "trial" ? "ANOTHER TIME TRIAL" : "BACK TO THE CLUB";
  if (onlineKind === "trial" && completed) {
    const challenge = trialChallenge,
      inputs = trialInputs.map((r) => [...r] as [number, number]);
    async function saveRun() {
      if (onlineKind !== "trial" || trialChallenge !== challenge) return;
      $("online-retry")?.remove();
      $("overlay-copy").textContent = "Checking your run at the school office…";
      try {
        const result = await onlineClient!.submit(challenge, inputs);
        if (onlineKind !== "trial" || trialChallenge !== challenge) return;
        $("overlay-title").textContent = result.rank
          ? `Your record: No. ${result.rank}.`
          : "A verified finish.";
        const newBest = result.ghostId === result.record.id;
        $("overlay-copy").textContent = newBest
          ? "Verified and saved. Send your ghost to a friend and dare them to beat it."
          : result.ghostId
            ? "Run verified. Your faster personal best remains on the noticeboard. Share that ghost to challenge a friend."
            : "Run verified. Keep practicing for a place in the top 50.";
        time.textContent = format(result.record.time);
        if (result.ghostId) {
          const ghostId = result.ghostId;
          const share = document.createElement("button");
          share.id = "online-share";
          share.className = "secondary";
          share.textContent = "SHARE GHOST CHALLENGE ↗";
          share.onclick = () => {
            void copyInvite("ghost", ghostId)
              .then(() => (share.textContent = "CHALLENGE LINK COPIED ✓"))
              .catch(
                () => (share.textContent = "Clipboard unavailable — try again"),
              );
          };
          $("results").append(share);
        }
      } catch (error) {
        if (onlineKind !== "trial" || trialChallenge !== challenge) return;
        $("overlay-copy").textContent =
          `Save not confirmed: ${error instanceof Error ? error.message : "Please try again."}`;
        const retry = document.createElement("button");
        retry.id = "online-retry";
        retry.className = "secondary";
        retry.textContent = "RETRY SAVE ↻";
        retry.onclick = () => {
          audio.ui("confirm");
          retry.disabled = true;
          retry.textContent = "CHECKING…";
          void saveRun();
        };
        $("results").append(retry);
      }
    }
    await saveRun();
  } else if (onlineKind === "room") {
    [...racers]
      .sort((a, b) => a.finishTime - b.finishTime)
      .forEach((r, i) => {
        const line = document.createElement("p");
        line.textContent = `${r.finished ? `${i + 1}.` : "DNF"} ${r.name} · ${r.finished ? `${format(r.finishTime)} · 3/3 LAPS` : `${r.laps}/3 LAPS COMPLETED`}`;
        $("results").append(line);
      });
  }
}
function enterRoom(room: Room) {
  currentRoom = room;
  syncSequence = 0;
  receiveRoom(room);
  scheduleRoomSync(1000);
  onlineUI?.status("Your club is open. Copy the invitation to bring friends.");
}
function receiveRoom(room: Room) {
  if (currentRoom && room.code !== currentRoom.code) return;
  currentRoom = room;
  serverOffset = room.serverNow - Date.now();
  onlineUI?.room(room, onlineClient?.player?.id);
  if (room.status === "lobby") return;
  if (!room.race) return;
  if (room.race.version !== onlineBundle?.ONLINE_VERSION) {
    onlineUI?.status("New racing rules are available. Reload to join.", true);
    return;
  }
  if (onlineKind !== "room") {
    const savedRoom = room;
    currentRoom = null;
    selected = tracks.find((t) => t.id === room.track)!;
    setupIndex = room.setup;
    startRace(false, "club-race");
    currentRoom = savedRoom;
    onlineKind = "room";
    onlineFinishing = false;
    $("race-title").textContent = `AFTER-SCHOOL CLUB / ${selected.name}`;
    $("best").textContent = "PRIVATE RACE · FRIENDS & SCHOOL BOTS";
  }
  onlineRace = structuredClone(room.race);
  lastServerTick = onlineRace.tick;
  applyOnlineRace();
  if (room.status === "countdown") {
    countdownTime = Math.max(0, (room.startAt - room.serverNow) / 1000);
    if (mode !== "paused") {
      mode = "countdown";
      updateCountdown();
    }
  } else if (mode === "countdown") {
    countdownTime = 0;
    updateCountdown();
    mode = "race";
  }
  if (room.status === "finished" && !onlineFinishing)
    void finishOnline(orderedOnlinePlayers()[0].finished);
}
function scheduleRoomSync(delay: number) {
  if (networkTimer) clearTimeout(networkTimer);
  networkTimer = undefined;
  if (!currentRoom || currentRoom.status === "finished" || document.hidden)
    return;
  const generation = networkGeneration;
  networkTimer = setTimeout(async () => {
    networkTimer = undefined;
    if (!currentRoom || generation !== networkGeneration || document.hidden)
      return;
    const code = currentRoom.code;
    const began = performance.now();
    const sentMask = onlineMask();
    try {
      const { room } = await onlineClient!.room("sync", {
        code,
        sequence: ++syncSequence,
        input: sentMask,
      });
      if (sentMask & 64) pendingUse = false;
      if (sentMask & 128) pendingRecover = false;
      if (generation !== networkGeneration) return;
      if (networkFailures && onlineKind === "room") hud.clearMessage();
      networkFailures = 0;
      if (room) receiveRoom(room);
      else throw new Error("This club has closed.");
    } catch (error) {
      if (generation !== networkGeneration) return;
      networkFailures = Math.min(4, networkFailures + 1);
      const text =
        error instanceof Error
          ? error.message
          : "Connection lost. Reconnecting…";
      onlineUI?.status(text, true);
      if (onlineKind === "room")
        hud.announce("CONNECTION PAUSED · RECONNECTING", Infinity, 3);
    }
    if (generation === networkGeneration && currentRoom)
      scheduleRoomSync(
        Math.max(
          0,
          (networkFailures
            ? 1000 * 2 ** networkFailures
            : currentRoom.status === "lobby"
              ? 1000
              : 180) -
            (performance.now() - began),
        ),
      );
  }, delay);
}
async function leaveRoom() {
  const room = currentRoom;
  currentRoom = null;
  networkGeneration++;
  if (networkTimer) clearTimeout(networkTimer);
  networkTimer = undefined;
  onlineUI?.room(null);
  if (room && onlineClient)
    await onlineClient.room("leave", { code: room.code }).catch(() => {});
}
async function returnToClub() {
  if (!currentRoom) {
    stopOnline();
    showTab("online");
    return;
  }
  const room = currentRoom;
  if (room.status !== "finished") {
    await leaveRoom();
    onlineKind = null;
    onlineRace = null;
    showTab("online");
    return;
  }
  networkGeneration++;
  if (networkTimer) clearTimeout(networkTimer);
  networkTimer = undefined;
  try {
    const { ui, client } = await ensureOnlineLoaded();
    if (room.hostId === client.player?.id) {
      const result = await client.room("rematch", { code: room.code });
      currentRoom = null;
      onlineKind = null;
      onlineRace = null;
      showTab("online");
      if (result.room) enterRoom(result.room);
    } else {
      await leaveRoom();
      onlineKind = null;
      showTab("online");
      ui.input("online-code").value = room.code;
      ui.status("Rejoin when the host opens the next race.");
    }
  } catch (error) {
    audio.ui("error");
    onlineUI?.status(
      error instanceof Error ? error.message : "Could not reopen the club.",
      true,
    );
  }
}

setTimeout(checkInvitation, 0);
window.addEventListener("hashchange", checkInvitation);
loadTrack(selected);
renderSetups();
renderRiders();
updatePaint();
let lastTime = performance.now();
function frame(now: number) {
  const rawDt = Math.max(0, (now - lastTime) / 1000);
  const dt = Math.min(rawDt, 0.05);
  lastTime = now;
  if (mode !== "paused") {
    const nextDpr = dprController.sample(rawDt);
    if (nextDpr !== null) {
      renderer.setPixelRatio(nextDpr);
      renderer.setSize(viewportWidth, viewportHeight, false);
    }
  }
  accumulator += dt;
  while (accumulator >= FIXED_STEP) {
    step(FIXED_STEP);
    if (mode === "race" || mode === "tour") observePlayer();
    accumulator -= FIXED_STEP;
  }
  const visualDt = mode === "paused" ? 0 : dt;
  const driving = mode === "race" || mode === "tour";
  visualTime += visualDt;
  hitFlash = Math.max(0, hitFlash - visualDt);
  if (mode === "race" && countdownValue === 0 && raceTime >= 0.65) {
    hud.setCountdown("");
    countdownValue = undefined;
  }
  const view = presentationFrame(visualDt);
  const p = view.state;
  syncModels(visualTime, visualDt);
  updateGhost();
  world.updateVisuals(visualDt, visualTime);
  shadowRig.update(p.x, p.z, Math.sin(p.yaw), Math.cos(p.yaw));
  cameraDirector.update(view);
  raceEffects.update(view, camera);
  mischief.updateVisuals(visualDt);
  sparks.update(driving ? visualDt : 0, visibleStates);
  itemView.update(visualDt, camera, mode !== "menu");
  riderFeedback.update(visualDt, camera, racers, ridersEnabled && driving);
  if (mode !== "menu") updateHUD(view);
  audio.setSurface(view.surface);
  if (driving) audio.update(p, input, visualDt);
  else audio.quiet();
  renderer.render(scene, camera);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
// Read-only telemetry makes automated gameplay checks possible without altering game state.
Object.defineProperty(window, "__OVERDRIVE__", {
  get: () => ({
    mode,
    cameraMode,
    tiltEnabled,
    steering: steeringInput(),
    input: {
      throttle: isDown("ArrowUp") || isDown("KeyW"),
      steerLeft: isDown("ArrowLeft") || isDown("KeyA"),
      steerRight: isDown("ArrowRight") || isDown("KeyD"),
      drift: isDown("Space"),
      boost: isDown("ShiftLeft") || isDown("ShiftRight"),
    },
    online: onlineKind,
    onlineTick: onlineRace?.tick,
    onlinePenaltyTicks: orderedOnlinePlayers()[0]?.penaltyTicks,
    roomCode: currentRoom?.code,
    track: selected.id,
    time: raceTime,
    target: checkpoints[racers[0].checkpoint % checkpoints.length].toArray(),
    position: getPosition(),
    player: { ...racers[0].state },
    item: items.equipment[0].item,
    charges: items.equipment[0].charges,
    shield: items.equipment[0].shield,
    hits: items.equipment[0].hits,
    ridersEnabled,
    riderIndex,
    riderName: RIDERS[riderIndex].name,
    driftReleases,
    momentCount,
    message: lastEventText,
    pickups: items.pickups.map((p) => ({ ...p })),
    quizTargets: items.targets.map((p) => ({ ...p })),
    rivals: racers.slice(1).map((r, i) => ({
      name: r.name,
      finished: r.finished,
      finishTime: r.finishTime,
      visible: r.mesh.visible,
      gatesPassed: r.gatesPassed,
      lapTimes: [...r.lapTimes],
      recoveries: r.recoveries,
      recoverySeconds: r.recoveryGrace,
      style: RIVAL_PROFILES[i].style,
      state: { ...r.state },
      laps: r.laps,
      checkpoint: r.checkpoint,
      item: items.equipment[i + 1].item,
    })),
    raceClosed,
    trackLength: world.curve.getLength(),
    gateCount: gates.length,
    gatesPassed: racers[0].gatesPassed,
    lapTimes: [...racers[0].lapTimes],
    recoveries: racers[0].recoveries,
    recoverySeconds: racers[0].recoveryGrace,
    checkpoint: racers[0].checkpoint,
    laps: racers[0].laps,
    renderCalls: renderer.info.render.calls,
    triangles: renderer.info.render.triangles,
    geometries: renderer.info.memory.geometries,
    textures: renderer.info.memory.textures,
    programs: renderer.info.programs?.length ?? 0,
  }),
});
