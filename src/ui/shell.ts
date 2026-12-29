import { CatmullRomCurve3, Vector3 } from "three";
import { lapStatus, raceTime, type Point } from "../race-progress";
import { RIDERS } from "../rider";
import { tracks, type Track } from "../world";

export interface SetupCard {
  name: string;
  tag: string;
  description: string;
  stats: readonly number[];
}
export interface ShellProps {
  selected?: Track;
  setups?: readonly SetupCard[];
  setupIndex?: number;
  color?: string;
  riderIndex?: number;
  ridersEnabled?: boolean;
}

const escapeHtml = (s: string) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const paint = (value: string) =>
  /^#[0-9a-f]{6}$/i.test(value) ? value : "#ff663f";

export function projectorLogoSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" aria-hidden="true">
  <rect width="64" height="64" rx="8" fill="#ff663f"/>
  <g fill="#102326">
    <circle cx="18" cy="53" r="5"/><circle cx="45" cy="53" r="5"/>
    <path d="M8 33h48v14H8zm39-19h6v22h-6zM24 8h29v9H32z"/>
    <path d="m22 11 9 10 5-4-10-10z"/>
  </g>
  <path d="M30 21 12 33h33L34 20z" fill="#ffd36b"/>
  <path d="M12 32h33" stroke="#fff9db" stroke-width="4"/>
  <path d="M14 40h13m3 0h4" stroke="#62d9c6" stroke-width="3"/>
  <circle cx="48" cy="40" r="2.5" fill="#ffd36b"/>
</svg>`;
}

/** Complete inline SVG. Match the closed centripetal spline in buildWorld. */
export function smoothTrackSvgPath(points: Point[]) {
  if (points.length < 3) return "";
  const curve = new CatmullRomCurve3(
    points.map(({ x, z }) => new Vector3(x, 0, z)),
    true,
    "centripetal",
  );
  const samples = curve.getSpacedPoints(128);
  const x = samples.map((p) => p.x),
    z = samples.map((p) => p.z);
  const left = Math.min(...x),
    top = Math.min(...z);
  const width = Math.max(...x) - left,
    height = Math.max(...z) - top;
  if (!width || !height) return "";
  const scale = Math.min(87 / width, 49 / height);
  const projected = samples.map((p) =>
    [
      (60 + (p.x - left - width / 2) * scale).toFixed(2),
      (35 + (p.z - top - height / 2) * scale).toFixed(2),
    ].join(","),
  );
  const at = (i: number) => {
    const tangent = curve.getTangentAt(i / 128);
    return `translate(${projected[i]}) rotate(${(Math.atan2(tangent.z, tangent.x) * 180) / Math.PI})`;
  };
  return `<svg viewBox="0 0 120 70" aria-hidden="true">
    <path d="M${projected.join(" ")}Z"/>
    <path class="start-line" transform="${at(0)}" d="M-1 -5V5M2 -5V5"/>
    <path class="direction" transform="${at(22)}" d="M-4 -4 1 0-4 4"/>
  </svg>`;
}

export function renderTrackCardsHtml(selected: Track) {
  return tracks
    .map((track, i) => {
      const active = track.id === selected.id;
      return `<button class="track-card${active ? " selected" : ""}" data-track="${track.id}" aria-pressed="${active}">
      <span class="track-art art-${i}">${smoothTrackSvgPath(track.points)}
        <span class="track-number">0${i + 1}</span>${active ? '<span class="selected-check" aria-hidden="true">✓</span>' : ""}
      </span>
      <span class="track-content"><span class="tiny">${track.subtitle}</span>
        <strong>${track.name}</strong>
        <span class="track-details">${track.difficulty} <i></i> ${Math.round(track.length)} M <i></i> 3 LAPS</span>
      </span>
    </button>`;
    })
    .join("");
}

const poses = [
  "M32 30 29 47 15 57 9 55M29 47 43 57 51 56M31 33 18 40 11 33M31 33 44 31 51 21",
  "M32 29V46L22 61H16M32 46 41 61H47M32 34 19 44 12 33M32 34 45 45 51 34",
  "M32 29 27 46 16 48 11 41M27 46 41 44 47 59H53M31 32 19 30 12 36M31 32 45 37 53 31",
  "M32 30 35 46 26 60H20M35 46 45 59H51M32 33 20 29 14 15M32 33 47 39 40 46",
];
const faces = [
  '<path d="M26 21q6 8 12-1"/>',
  '<circle cx="27" cy="17" r="4"/><circle cx="37" cy="17" r="4"/><path d="M31 17h2m-4 7h6"/>',
  '<path d="M25 21q5 6 11 0Z" fill="#102326"/>',
  '<path d="M22 15h20l-3 5h-5l-2-3-2 3h-5z" fill="#102326"/><path d="M28 23q4 2 7-1"/>',
];

export function riderPortrait(index: number) {
  const c = RIDERS[index].colors;
  return `<svg viewBox="0 0 64 68" aria-hidden="true">
    <defs><linearGradient id="stick-${index}" x2="1" y2="1"><stop stop-color="${c.top}"/><stop offset="1" stop-color="${c.accent}"/></linearGradient></defs>
    <ellipse cx="32" cy="64" rx="19" ry="2.5" fill="#102326" opacity=".55"/>
    <path d="${poses[index]}" stroke="url(#stick-${index})" stroke-width="6" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
    <g transform="rotate(${[-10, 0, 10, -6][index]} 32 18)">
      <circle cx="32" cy="18" r="13" fill="url(#stick-${index})"/>
      <circle cx="27" cy="17" r="1.5" fill="#102326"/><circle cx="37" cy="17" r="1.5" fill="#102326"/>
      <g fill="none" stroke="#102326" stroke-width="1.65" stroke-linecap="round">${faces[index]}</g>
    </g>
  </svg>`;
}

export function renderRiderCardsHtml(
  riderIndex: number,
  ridersEnabled: boolean,
) {
  return RIDERS.map((r, i) => {
    const chosen = ridersEnabled && riderIndex === i;
    return `<button class="rider-card${chosen ? " selected" : ""}" data-rider="${i}" aria-pressed="${chosen}" aria-label="Ride as ${r.name}" style="--crew:${r.colors.accent}">
      ${riderPortrait(i)}<span><small>SVLG / 0${i + 1}</small><strong>${r.name}</strong><small>${r.tag}</small></span><b aria-hidden="true">${chosen ? "✓" : ""}</b>
    </button>`;
  }).join("");
}

export function renderSetupCardsHtml(
  setups: readonly SetupCard[],
  setupIndex: number,
) {
  return setups
    .map(
      (
        s,
        i,
      ) => `<button class="setup${i === setupIndex ? " chosen" : ""}" aria-pressed="${i === setupIndex}" data-setup="${i}">
    <span class="tiny">0${i + 1} / ${escapeHtml(s.tag)}</span><strong>${escapeHtml(s.name)}</strong>
    <span class="setup-description">${escapeHtml(s.description)}</span>
    ${s.stats.map((v, j) => `<span class="stat"><span>${["POWER", "GRIP", "BALANCE"][j]}</span><i><b style="width:${Math.round(v / 10) * 10}%"></b></i></span>`).join("")}
  </button>`,
    )
    .join("");
}

export function renderPaintsHtml(color: string) {
  return ["#ff663f", "#5b9c94", "#edc658", "#7994c6", "#ece4ce"]
    .map(
      (c) =>
        `<button aria-label="Paint ${c}" aria-pressed="${c === color}" data-color="${c}" class="paint${c === color ? " chosen" : ""}" style="--paint:${c}"></button>`,
    )
    .join("");
}

function hudHtml() {
  return `<section id="hud" class="hidden" aria-label="Race instruments">
    <div class="hud-top">
      <div><span class="tiny" id="race-title"></span><div class="position"><strong id="position">1</strong><span>/ 4</span></div></div>
      <div class="timing"><span class="tiny" id="lap">LAP 1 / 3</span><strong id="timer">00:00.00</strong><span id="best" class="tiny"></span></div>
      <button id="pause" class="hud-button" aria-label="Pause game">Ⅱ</button>
    </div>
    <div id="standings" class="standings"></div>
    <button id="race-sound" class="race-sound" aria-label="Toggle race sound">SOUND OFF</button>
    <button id="item-slot" class="item-slot" aria-label="Use equipped item">
      <span id="item-icon">＋</span><span class="supply-copy"><span class="tiny">SCHOOL SUPPLIES</span><strong id="item-name">FIND A PICKUP</strong><span id="item-hint">Drive through a glowing supply box</span></span><kbd id="item-key">E</kbd>
    </button>
    <div id="status-badges"></div><div id="hit-flash"></div>
    <div class="start-frame"><div class="bulbs" aria-hidden="true"><i></i><i></i><i></i></div><div id="countdown" role="status"></div></div>
    <div id="race-message" role="status"></div><div id="lap-split" role="status"></div>
    <div class="hud-bottom">
      <div class="map-block"><canvas id="minimap" width="220" height="160" aria-label="Course map"></canvas><span id="next-turn" class="tiny">FOLLOW THE PAINTED ARROWS</span></div>
      <div class="race-controls"><span>WASD / ARROWS · DRIVE</span><span>SPACE · DRIFT &nbsp; SHIFT · BOOST &nbsp; E · USE ITEM</span><span>R · RECOVER &nbsp; C · CAMERA &nbsp; ESC · PAUSE</span></div>
      <div class="speedometer">
        <div class="dial">
          <svg viewBox="0 0 180 72" aria-hidden="true">
            <path d="M12 66Q90 -46 168 66" pathLength="100"/>
            <path id="speed-arc" d="M12 66Q90 -46 168 66" pathLength="100" stroke-dasharray="100" stroke-dashoffset="100"/>
            <path class="ticks" d="M20 70Q90 -30 160 70" pathLength="100" stroke-dasharray="1 4"/>
          </svg>
          <strong id="speed">0</strong><span>KM/H</span>
        </div>
        <span id="drift-label">READY TO ROLL</span>
        <div class="drift-meter" aria-label="Drift charge"><div id="drift-charge"></div></div>
        <span class="tiny">LAMP OVERDRIVE <span id="boost-value">100%</span></span>
        <div class="boost-track"><div id="boost-bar"></div></div>
        <span class="tiny" id="heat-label">LAMP HEAT</span>
        <div class="heat-track"><div id="heat-bar"></div></div>
      </div>
    </div>
    <div id="touch-actions">
      <button id="touch-tilt" class="hud-button" aria-pressed="false">TILT OFF</button>
      <button id="touch-recover" class="hud-button" aria-label="Recover at last checkpoint">RECOVER</button>
      <button id="touch-camera" class="hud-button" aria-label="Switch camera">CAMERA</button>
    </div>
    <p id="tilt-status" role="status"></p>
    <div id="touch-controls" aria-label="Touch driving controls">
      <button data-key="ArrowLeft" aria-label="Steer left">◀</button>
      <button data-key="ArrowRight" aria-label="Steer right">▶</button>
      <button data-key="ArrowDown" aria-label="Brake and reverse">↓</button>
      <button data-key="Space" aria-label="Hold to drift">DRIFT</button>
      <button data-key="ShiftLeft" aria-label="Hold to boost">BOOST</button>
      <button data-key="ArrowUp" aria-label="Accelerate">GO</button>
    </div>
  </section>`;
}
export function buildAppShellHtml(initialProps: ShellProps = {}) {
  const {
    selected = tracks[0],
    setups = [],
    setupIndex = 0,
    color = "#ff663f",
    riderIndex = 0,
    ridersEnabled = true,
  } = initialProps;
  const rider = RIDERS[riderIndex] ?? RIDERS[0];
  return `
  <div id="viewport" aria-label="3D overhead projector racing game"></div>
  <div class="vignette"></div>
  <header id="header">
    <a class="wordmark" href="#" aria-label="Overhead Overdrive home"><span class="brand-icon">${projectorLogoSvg()}</span>OVERHEAD<span>OVERDRIVE</span><sup>®</sup></a>
    <nav aria-label="Main"><button class="nav-link active" data-tab="race">THE RACE</button><button class="nav-link" data-tab="online">THE CLUB</button><button class="nav-link" data-tab="garage">THE GARAGE</button><button class="nav-link" data-tab="school">THE SCHOOL</button></nav>
    <button id="sound" class="sound" title="Toggle sound" aria-label="Enable sound">SOUND <span>OFF</span> ◌</button>
  </header>
  <main id="menu">
    <section class="hero">
      <div class="eyebrow"><span class="live-dot"></span> SCHOOL’S OUT. PROJECTORS AREN’T.</div>
      <h1>ZERO AERO.<br>ALL <em>OVERDRIVE.</em></h1>
      <p class="intro" id="hero-intro">${ridersEnabled ? "One borrowed projector. One very bad idea.<br>Hang on. School’s out." : "The classroom legend. Now a track menace.<br>Take your overhead projector for the ride of its life."}</p>
      <div class="hero-meta"><span>GAILDORF / GERMANY</span><span>AFTER SCHOOL</span></div>
    </section>
    <aside class="machine-label">
      <span class="tiny">SVLG &nbsp; / &nbsp; OVERHEAD PROJECTOR</span>
      <strong>${escapeHtml((setups[setupIndex]?.name ?? "The Original").toUpperCase())} <span>0${setupIndex + 1}</span></strong>
      <span class="machine-spec">850 W &nbsp; · &nbsp; FOUR CASTERS</span>
      <button id="crew-shortcut" class="crew-shortcut">${ridersEnabled ? rider.name.toUpperCase() + " · CHANGE RIDER ↗" : "CLASSIC · MEET THE RIDERS ↗"}</button>
    </aside>
    <section class="race-picker">
      <div class="section-label"><span>01 / PICK YOUR PLAYGROUND</span><span class="track-count">3 COURSES &nbsp; / &nbsp; 3 LAPS</span></div>
      <div id="tracks" class="track-grid">${renderTrackCardsHtml(selected)}</div>
      <p id="track-brief" class="track-brief">${escapeHtml(selected.description)}</p>
      <div class="launch-row">
        <div class="keys-caption"><span class="key">W</span><span class="key">A</span><span class="key">S</span><span class="key">D</span><span>DRIVE</span><span class="key wide">SPACE</span><span>DRIFT</span><span class="key wide">SHIFT</span><span>BOOST</span><span class="key">E</span><span>ITEM</span></div>
        <p class="touch-caption">Hold GO to drive. Steer with ◀ ▶ or TILT. Release DRIFT for a kick. Tap a supply to use it.</p>
        <button id="start" class="primary">LET’S ROLL <span aria-hidden="true">↗</span></button>
      </div>
    </section>
  </main>
  <section id="garage" class="panel hidden">
    <div class="garage-scroll">
      <span class="eyebrow">THE GARAGE / EQUIPMENT LOAN</span>
      <h2>Borrow a <em>projector.</em></h2>
      <section class="crew-picker" aria-label="Choose your rider">
        <div class="crew-heading"><span class="tiny">01 / WHO’S BORROWING IT?</span>
          <div class="crew-modes" role="group" aria-label="Rider mode"><button id="ride-mode" aria-pressed="${ridersEnabled}">RIDE ALONG</button><button id="classic-mode" aria-pressed="${!ridersEnabled}">CLASSIC</button></div>
        </div>
        <div id="rider-cards" class="rider-cards">${renderRiderCardsHtml(riderIndex, ridersEnabled)}</div>
        <p id="rider-bio" class="rider-bio">${ridersEnabled ? rider.description : "Just the projector. Four casters, one lamp, nobody taking responsibility."}</p>
      </section>
      <div class="section-label tuning-label">02 / TUNE YOUR TROLLEY</div>
      <div id="setups" class="setups">${renderSetupCardsHtml(setups, setupIndex)}</div>
      <div class="paint-row"><span>RACING LIVERY</span><div id="paints">${renderPaintsHtml(color)}</div></div>
    </div>
    <div class="garage-actions"><button id="garage-done" class="primary">BACK TO THE GRID <span aria-hidden="true">↗</span></button></div>
  </section>
  <section id="school" class="panel school-panel hidden">
    <div class="archive">
      <span class="eyebrow">THE SCHOOL / SITE ARCHIVE</span>
      <h2>Back to <em>Gaildorf.</em></h2>
      <p>The glass roof, white brick walls, yellow doors and steel railings all come from photos of the Schenk-von-Limpurg-Gymnasium.</p>
      <div class="school-note"><strong>Model notes</strong><p>We imagined the room connections, dimensions and racing lines. The real school has fewer speeding projectors.</p></div>
      <div class="source-links"><a href="https://www.svlg-gaildorf.de/de/unsere-schule/profil" target="_blank" rel="noopener">EXPLORE THE SCHOOL WEBSITE ↗</a><a href="/school-reference.md" target="_blank" rel="noopener">PHOTO REFERENCES &amp; MODEL NOTES ↗</a></div>
    </div>
    <button id="tour" class="primary">TAKE A FREE DRIVE <span aria-hidden="true">↗</span></button>
    <button id="export-model" class="secondary">DOWNLOAD THIS 3D SCHOOL · GLB ↓</button><p id="export-status" role="status"></p>
  </section>
  <section id="online" class="panel online-panel hidden"></section>
  <footer id="footer"><span>SCHENK-VON-LIMPURG-GYMNASIUM &nbsp; / &nbsp; GAILDORF</span><span>NO HOMEWORK. JUST HORSEPOWER. <b>↗</b></span></footer>
  ${hudHtml()}
  <div id="overlay" class="overlay hidden">
    <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="overlay-title">
      <span class="eyebrow" id="overlay-tag">RECESS</span><h2 id="overlay-title">Take a breather.</h2>
      <p id="overlay-copy">Your projector is keeping the lamp warm.</p>
      <div id="results"></div>
      <button id="resume" class="primary">KEEP ROLLING <span aria-hidden="true">↗</span></button>
      <button id="restart" class="secondary">RESTART RACE</button><button id="quit" class="text-button">BACK TO SCHOOL SELECTION</button>
    </div>
  </div>
  <div id="error" role="alert" class="hidden"></div>`;
}

interface Finisher {
  name: string;
  color: string;
  laps: number;
  lapTimes: readonly number[];
  finished: boolean;
  finishTime: number;
}
export interface FinishProps<T extends Finisher = Finisher> {
  racers: readonly T[];
  raceClosed: boolean;
  progress: (r: T) => number;
  isBest: boolean;
  riderIndex: number;
  ridersEnabled: boolean;
  driftReleases: number;
  hits: number;
  momentCount: number;
}

export function renderFinishResultsHtml<T extends Finisher>({
  racers,
  raceClosed,
  progress,
  isBest,
  riderIndex,
  ridersEnabled,
  driftReleases,
  hits,
  momentCount,
}: FinishProps<T>) {
  const player = racers[0];
  const ordered = [...racers].sort((a, b) =>
    a.finished && b.finished
      ? a.finishTime - b.finishTime
      : a.finished
        ? -1
        : b.finished
          ? 1
          : progress(b) - progress(a),
  );
  const podium = ordered.filter((r) => r.finished).slice(0, 3);
  const position = ordered.indexOf(player);
  const best = Math.min(...player.lapTimes);
  const badges = [
    ["M4 16q2-6 7-6t8-6M6 20q2-6 7-6t8-6", driftReleases, "CASTER KICKS"],
    ["M3 19 14 8l2 2L5 21zM18 2v3m1 2 3-1m-4 5 3 2", hits, "LASER TAGS"],
    ["M14 2 5 14h6l-1 8 9-13h-6z", momentCount, "MISCHIEF MOMENTS"],
  ];
  return `<p class="finish-waiting" role="status">${raceClosed ? "CLASSIFICATION COMPLETE" : "YOUR TIME IS LOCKED · RIVALS ARE FINISHING THEIR LAPS"}</p>
    <div class="book-podium" aria-label="Race podium">${[1, 0, 2]
      .map((index) => {
        const r = podium[index];
        if (!r) return "";
        const rider = RIDERS[(riderIndex + racers.indexOf(r)) % RIDERS.length];
        return `<div class="podium-place place-${index + 1}" style="--racer:${paint(r.color)}">
        <div class="podium-machine" aria-hidden="true">${projectorLogoSvg()}${ridersEnabled ? `<em class="podium-rider" style="--shirt:${rider.colors.top}"><span></span></em>` : ""}</div>
        <span>${r === player ? "YOU" : escapeHtml(r.name)}</span>
        <div class="book-stack"><strong>${index + 1}</strong><small>${["ADVANCED CHAOS", "APPLIED WOBBLE", "LOOSE SCREWS"][index]}</small></div>
      </div>`;
      })
      .join("")}</div>
    <div class="result-time">${raceTime(player.finishTime)}</div>
    <p>FINISHED ${["1ST", "2ND", "3RD", "4TH"][position]} / ${racers.length}${isBest ? " · YOUR FASTEST RUN YET" : ""}</p>
    <table class="lap-sheet" aria-label="Lap times"><tbody>${[0, 1, 2]
      .map((i) => {
        const time = player.lapTimes[i],
          fastest = time === best;
        return `<tr class="${fastest ? "fastest" : ""}"><th scope="row">LAP 0${i + 1}</th><td>${fastest ? "FASTEST" : ""}</td><td>${time === undefined ? "--:--.--" : raceTime(time)}</td></tr>`;
      })
      .join("")}</tbody></table>
    <div class="result-awards">${badges.map(([path, value, label]) => `<span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg><b>${value}</b>${label}</span>`).join("")}</div>
    <div class="race-classification" aria-label="Verified race results">${ordered.map((r) => `<p>${escapeHtml(r.name)} · ${r.finished ? `${raceTime(r.finishTime)} · 3/3 LAPS` : raceClosed ? `DID NOT FINISH · ${r.laps}/3 LAPS COMPLETED` : `STILL RACING · ${lapStatus(r.laps, false)}`}</p>`).join("")}</div>`;
}
