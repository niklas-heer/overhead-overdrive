# Overhead Overdrive

**Old-school hardware. After-school horsepower.**

A playable 3D overhead-projector racing game set in a stylized interpretation of Schenk-von-Limpurg-Gymnasium in Gaildorf. Race a vented classroom projector on four casters, drift around the atrium, overdrive the lamp, and try to beat your personal best.

![Overhead Overdrive](docs/screenshots/menu.png)

## Play locally

Requires Node.js 22.18+ and a WebGL2-capable browser.

```sh
npm install
npm run dev
```

Open the local URL printed by Vite (normally http://localhost:5173). Choose a circuit, optionally change your setup in **The Garage**, and press **Let’s Roll**. Sound is opt-in using the header toggle. For a production build:

```sh
npm run build
npm run preview
```

## Play on iPhone and iPad

Open the game in Safari on iPhone or iPad, choose a circuit and tap **Let’s Roll**. Portrait, landscape and narrow iPad Split View layouts work. Hold **GO** to accelerate, use **◀ / ▶** to steer and **↓** to brake/reverse. You can hold multiple buttons together for **DRIFT** and **BOOST**. Tap the supply card to use an item; **RECOVER**, **CAMERA** and pause are also on screen.

For motion steering, tap **TILT OFF** during a race, allow Motion and Orientation access, and hold the phone in a comfortable neutral position. Then tilt left/right while holding **GO**. Toggle tilt off/on to recenter. Touch arrows override tilt when held. Rotation pauses the game; resume in your new grip to recalibrate. Offline tilt is proportional; online races use left/right steering to match their existing verified input format.

Tilt requires HTTPS on iPhone and iPad. Use the deployed HTTPS game or an HTTPS development preview; opening Vite through your computer’s local-network HTTP address supports touch controls but not motion access. Declined permissions or missing sensors leave touch controls available. Motion readings stay in the browser; online play sends ordinary steering commands.

Automated checks cover WebKit and Chromium with iPhone and iPad touch viewports and simulated sensor readings. Physical iPhone/iPad sensor feel, Safari browser chrome and sustained performance still need a device check.

## Deploy to Cloudflare

[Play Overhead Overdrive](https://overhead-overdrive.nheer.io/).

Cloudflare serves the Vite build directly from the `overhead-overdrive` Worker on `https://overhead-overdrive.nheer.io` via a custom domain route in `wrangler.jsonc`. The old `https://overhead-overdrive.niklas-heer.workers.dev` host stays live during the domain transition. The Worker handles `/api/online` and `/_events/*`. One SQLite-backed Durable Object stores rooms, race passes, leaderboard entries and ghosts. Offline racing works without the API.

```sh
npm ci
npm test
npm run test:worker
COUNTER_SERVICE=off npm run deploy  # standalone deployment
```

Sign in with `npx wrangler login` before deploying. For a new Worker, set `ONLINE_ORIGIN` in `wrangler.jsonc` to the exact canonical HTTPS origin without a trailing slash. Use `ONLINE_EXTRA_ORIGINS` only when the same Worker must keep extra exact HTTPS origins active (comma-separated, without trailing slashes), such as a legacy `workers.dev` address. Supply `ONLINE_SESSION_SECRET` as a Worker secret with at least 32 random bytes. For the first upload, use `npm run build` and `npx wrangler deploy --secrets-file /path/outside/repo/secrets.json` with that single key in the JSON file. Remove the temporary file afterward. Later deployments keep the secret. Never put secrets in `VITE_*` variables.

`npm run test:worker` uses temporary local SQLite storage. It checks the built assets, security headers, session validation, primary and compatibility origins, and a multiplayer room across a Worker restart. See [SECURITY.md](SECURITY.md) for additional checks.

### Website activity

The hosted game counts visible page loads, solo races, free drives, time trials, club races and finishes. A timeout does not count as a finish. Each page reports an action at most once, even after a restart. Multiple players can report the same race.

The browser skips automation, Do Not Track and Global Privacy Control. It sends an empty request with an action name. The Worker checks the origin and limits bursts. Only the action name reaches the private counter. No player names, room codes, times, inputs or cookies go with it. Racing works if counting fails.

Deploy the receiver with its `OverdriveMetrics` entrypoint first. Set `COUNTER_SERVICE` to its Worker name and run `npm run deploy`. The command writes an ignored binding configuration in `.wrangler`. Use `off` to deploy without the binding. Only the production origins in `src/site-events.ts` report actions.

### Custom domain transition

Use [overhead-overdrive.nheer.io](https://overhead-overdrive.nheer.io/) for new games. Both addresses use the same Worker and SQLite database. Players can share records, ghosts and rooms across the two addresses.

Return to [the original Cloudflare address](https://overhead-overdrive.niklas-heer.workers.dev/) in the same browser for existing offline bests, crew choices and club sessions. Each address has its own browser storage and session cookies. Keep both addresses enabled so old invitations and saves still work.

To roll back, restore the previous Worker version and point new links back to the original address. Keep the `CLUB` binding and its data.

### Moving from Vercel

The [Vercel configuration](vercel.json) redirects new visits to Cloudflare. [Open the old offline game](https://overhead-overdrive.vercel.app/?legacy=1) in the original browser to see local best times and settings. Browser storage and cookies stay on their original domain. The old online database was unavailable at migration, so the new boards start empty.

To roll back a Worker release, use `npx wrangler rollback` with a version compatible with the current database. A code rollback leaves SQLite data in place. The Vercel build remains available for offline play. Removing its redirect restores the original address, but online competition there would need a working Redis database.

## What is playable

- **The Club → School Records:** three-lap solo time trials, weekly and all-time top-50 boards for each course/setup, server replay verification and shareable translucent ghosts. These records are separate from offline best times. Pure time-trial rules include boost and drift kicks; rivals, items and mischief lanes are reserved for ordinary races.
- **The Club → Private Friend Rooms:** up to four players, invitation links, bots in spare slots, a shared countdown, server-controlled movement and items, and host rematches. A local pause opens the menu while the online race continues. The first release uses bounded HTTP room updates and client prediction; lag and reconnects can cause visible corrections.

### Running the online features locally

Run `npm run dev:online` in a second terminal alongside `npm run dev`. Vite proxies `/api/online` to the local API on port 5174. This development server uses temporary in-memory records and rooms, which disappear when restarted. It never substitutes memory storage in production.

The club allows four simultaneous rooms, ten-minute room lifetimes, three-minute races and 30,000 uncached API requests per UTC calendar month. Cloudflare usage limits also apply.

```sh
npm test
npm run build
GAME_URL=http://localhost:5173 node scripts/online-live-smoke.mjs
```

The live smoke uses two independent browser sessions and the actual API, then drives a full time trial using public keyboard controls. It writes an ordinary visible QA record; run it against local development unless a production QA entry is intended. Baked collision geometry in `src/online-course-data.json` is generated by `node scripts/export-online-courses.ts`; regenerate it and bump `ONLINE_VERSION` when track or physics rules change.

### Offline racing and school model

- Three circuits: **Atrium Circuit** (192 m), **Canopy Run** (255 m), and **Kocher Park** (316 m).
- Three-lap races against three opponents using the same vehicle dynamics as the player: The Prefect takes precise lines, Turbo Tutor boosts and overtakes, and Loose Caster makes brief drifting turns.
- Every racer crosses the same ordered gates in the forward direction for three full laps. The standings show each rival’s lap or verified finish; finished rivals leave the track, and unfinished rivals receive no podium place. After you finish, your time locks while remaining rivals keep driving their own laps; the results update as they cross the finish. A stuck rival is marked DNF when the time limit expires (at least three minutes of racing and sixty seconds after your finish). Local personal bests are tracked per course and setup.
- Four selectable colored 3D stick-figure riders: **The Doodler**, **Lab Partner**, **Lunch Break**, and **Night Shift**. Choose in **The Garage**; the **Classic** toggle restores the rider-free projector. Crew selection is remembered locally.
- Riders stand on rear footboards, grip the trolley handle, lean into corners, crouch under boost, react to laser hits and wave at the finish. Hands and feet remain attached through animation. Round heads, slim capsule limbs and simple faces keep the driving view clear.
- Brief comic asides react to driving, with at most two bubbles and a ten-second per-rider cooldown.
- Three handling setups: balanced Original, grippy Hall Monitor, and powerful Loose Cannon; five paint colors.
- Caster drifting with a charge-and-release speed kick: blue sparks build to gold, then release Space while accelerating to launch. Contact cancels charge, and manual boost shares an acceleration ceiling.
- Expressive lens heads look into corners, recoil under boost and droop when tagged. Casters swivel and chatter; body lean stays separate from the grounded wheels.
- Gold-chevron mischief lanes: flying worksheets and wobbling books in the atrium, rumble strips under the canopy, and leaf bursts in the park. Each gives a bounded speed kick and lamp recharge. A nervous cleaning robot yields to approaching racers.
- Visible skid trails, a flexing mast, acceleration squat, impact wobble, quadratic drag, and rechargeable lamp boost with thermal lockout.
- Chase and overhead cameras, minimap, recovery, pause, restart, and untimed free driving.
- Keyboard, clickable item slot, and iPhone/iPad touch controls in portrait and landscape, with optional tilt steering.
- Collectible laser pointers (three shots), seven-second one-hit transparency shields, and two-second capacitor boosts. Press **E** or **Q** to use the equipped item.
- Lasers tag rivals for a short slowdown. Temporary hit immunity prevents repeated stun-locking, scenery blocks beams, and glowing **POP QUIZ** targets recharge lamp energy when hit.
- Rival name/position panel, item status display, brief hit feedback, and speed-sensitive camera framing.
- Gentle projector fan/hum, caster rolling and drift sounds, plus distinct pickup/laser/shield effects. Sound can be toggled during a race.
- Compact 3D laser pens, acetate shields and capacitor cartridges, with near-camera fading and rigidly mounted laser pointers.
- A textbook finish podium and counts of caster kicks, laser tags and mischief moments.
- Original procedural 3D school scenery, projector models, materials, signage, and synthesized audio.
- **The School → Download this 3D school** exports the selected environment as GLB. Ready-exported models are in [`models/`](models/).

## Controls

| Input | Action |
| --- | --- |
| W / ↑ | Accelerate |
| S / ↓ | Brake, then reverse |
| A / D or ← / → | Steer |
| Space | Hold with steering and throttle to charge a drift; release for a caster kick |
| Shift | Lamp overdrive |
| E / Q / click item slot | Fire laser or use held power-up |
| R | Recover at the last checkpoint (two-second stop and empty boost offline; +2 seconds online) |
| C | Switch chase / overhead camera |
| Esc | Pause / resume |
| Enter | Start from track selection |

Lift or brake before tight turns; short handbrake taps help rotate the trolley. Steering authority decreases with speed. The Hall Monitor is the easiest setup for learning. Boost drains lamp energy and builds heat, then recharges when released. Switching away from the game pauses it automatically.

For a caster kick, enter a corner with speed, keep accelerating and hold Space while steering. The drift bar turns gold when ready; release Space to spend the charge. A wall/rival collision, reverse driving or a broken slide cancels it. Gold road chevrons mark optional school-mischief lanes; take them in the forward direction at speed for a burst and 12% lamp recharge.

Rider selection changes appearance and animation; handling, collision shapes and personal records are shared with Classic mode. The human is not a separately simulated ragdoll.

## The three places

**Atrium Circuit** is the indoor school hall: white brick, graphite tiles, yellow stairs, glass roof and galleries. **Canopy Run** threads an asymmetric route between separate school wings, a red-column covered passage, courtyards and curved bicycle shelters. **Kocher Park** leaves the forecourt for a wooded pond loop and the riverbank. Each has different geometry, scenery, turn rhythm and lap length. The source photographs and maps informed the architecture and setting; the route connections and dimensions remain adapted for racing.

The race-integrity update uses a new offline record key (v4): strict forward gate crossings and equal two-second recovery stops replace the earlier checkpoint-radius and recovery rules. Previous records remain in browser storage and are kept separate. Online time-trial rules and records are unchanged.

## School model and photographs

The school's public photos informed the white brick, pitched glass atrium roof, graphite tiles, mustard-yellow doors and stairs, grey gallery railings, checkerboard lockers, and yellow benches. See [the photograph reference document](docs/school-reference.md) for direct interior/exterior image links and observed details.

This is an architectural interpretation designed for racing. Dimensions, room connections, course layouts and furniture arrangements are invented. It is not a measured, complete digital twin of the real school. Source photos are references only; they are not redistributed or used as textures. The roof is partially cut away to keep cameras usable. Each GLB represents one playable interpretation, with procedural textures embedded and repeated geometry using `EXT_mesh_gpu_instancing`.

## Physics approach

Dynamics run at a fixed **120 Hz**, independently of rendering. The vehicle has a planar velocity, heading and yaw rate. Longitudinal acceleration competes with speed-squared drag; capped lateral friction preserves inertia through corners; the handbrake reduces caster grip. Opposite throttle brakes before reversing. Impulses resolve circular and axis-aligned scenery contacts, with rubber-like restitution, plus racer-to-racer contacts. Damped springs animate chassis roll, pitch and mast flex. Stock cruising speed is around 16 m/s (58 km/h).

This is an arcade vehicle model with physically motivated behavior. Wheels do not independently simulate suspension or free-swiveling caster joints. Vertical motion, jumps, full rigid-body tipping and destructible furniture are outside this version. The deliberately bounded roll keeps the top-heavy projector controllable.

## Checks

```sh
npm test                 # 117 gameplay, race-progress, tilt, online and security tests
npm run test:ai          # 9 full AI races, checking every gate, lap split and driven distance
AI_PACK=1 npm run test:ai # also validate 9 three-rival pack completions
npm run build            # strict TypeScript + production bundle
```

With the dev server running in another terminal:

```sh
npx playwright install chromium webkit
npm run test:mobile      # portrait/landscape touch, interruptions and simulated tilt
npm run test:browser     # menu, garage, controls, pause, recovery, tracks, tour, mobile
node scripts/steering-smoke.mjs # driver-relative A/D and arrow-key regression
node scripts/race-integrity-smoke.mjs # full AI races in WebKit, actual gate/distance audit and recovery
node scripts/race-smoke.mjs    # keyboard-driven race with item use, finish + saved record
node scripts/items-smoke.mjs   # real pickup, laser, item UI, sound, pause/restart
node scripts/drift-smoke.mjs   # real keyboard drift charge/release, pulse and HUD
node scripts/rider-smoke.mjs   # crew selection, classic mode, repaint, persistence and mobile
node scripts/audio-check.mjs   # render and validate the actual audio graph
node scripts/export-models.mjs # regenerate and validate the three GLB exports
```

Browser scripts default to port 5173. `GAME_URL` overrides the URL for all browser scripts. The AI regression supports both independent and pack runs, including scenery, passing and racer contacts. It does not simulate combat; the keyboard race check includes the other racers and item use.

## Project structure

- `src/main.ts`: menu, race lifecycle, cameras, controls, HUD and export.
- `src/items.ts` / `src/item-view.ts`: tested item rules, inventory, beam hits, shields and visual effects.
- `src/rivals.ts`: distinct rival handling, driving lines, passing and boost decisions.
- `src/race-progress.ts`: shared offline player/AI gate validation and per-lap timing.
- `src/audio.ts`: original fan/rolling sound design and short item effects.
- `src/physics.ts`: dependency-free vehicle dynamics and contact response.
- `src/world.ts`: circuits, original school geometry/materials and projector model.
- `src/effects.ts`: bounded, instanced caster skid trails and drift sparks.
- `src/personality.ts`: cosmetic head, body and caster animation.
- `src/rider.ts`: original colored stick figures, attached footboards and articulated pose solving.
- `src/rider-feedback.ts`: bounded comic asides and tested reaction cooldowns.
- `src/mischief.ts`: track-specific reward lanes, pooled paper/leaf effects and yielding caretaker.
- `src/style.css`: responsive visual design.
- `docs/school-reference.md`: inspected photographs, supplied maps and reconstruction scope.
- `docs/audio-notes.md` / `docs/audio-preview.wav`: audio design notes and a render of the actual sound graph.
- `models/`: self-contained school GLB files exported from the playable scenes.

Built with TypeScript, Three.js and Vite. No backend or account required. Personal records use local browser storage. Fonts load from Google Fonts with local fallbacks; all gameplay geometry and materials are generated locally. A production build can run offline once served locally, using fallback fonts.
