import {
  SURFACE_PROFILES,
  Tapper,
  createAirLayer,
  createToneLayer,
  type AirLayer,
} from "./audio-layers";
import type { Input, VehicleState } from "./physics";
import type { Surface } from "./presentation";

const clamp = (value: number, min = 0, max = 1) =>
  Math.max(min, Math.min(max, value));

/** Lateral slide speed (m/s) at which drift friction reaches full brightness. */
const FULL_SLIP = 6;
/** The lamp must rest this long (s) before its relay can click again. */
const RELAY_REARM = 0.25;
/** Struck-bell partials: frequency ratio, level, share of the ring time. */
const BELL_PARTIALS = [
  [1, 1, 1],
  [2, 0.42, 0.7],
  [2.76, 0.2, 0.42],
] as const;

/** Original projector foley. Nothing is created or played until the user enables sound. */
export class GameAudio {
  enabled = false;
  private context: BaseAudioContext | null = null;
  private master: GainNode | null = null;
  private dynamics: GainNode | null = null;
  private effects: GainNode | null = null;
  private fan: AirLayer | null = null;
  private wheels: AirLayer | null = null;
  private friction: AirLayer | null = null;
  private overdrive: AirLayer | null = null;
  private hum: GainNode | null = null;
  private shimmer: GainNode | null = null;
  private blades: GainNode | null = null;
  private bladeBand: BiquadFilterNode | null = null;
  private rotor: OscillatorNode | null = null;
  private joints: Tapper | null = null;
  private relay: Tapper | null = null;
  private noise: AudioBuffer | null = null;
  private volume = 0.65;
  private surface = SURFACE_PROFILES.tile;
  private travelled = 0;
  private nextTap = SURFACE_PROFILES.tile.jointGap;
  private rearCaster = false;
  private jitterSeed = 161803;
  private fanLoad = 0;
  private overheated = false;
  private lampRested = RELAY_REARM;
  private isQuiet = true;
  private voices = 0;
  private lastHit = -Infinity;
  private lastLaser = -Infinity;
  private lastUi = -Infinity;

  // Injecting an offline context permits rendering and measuring the actual game mix.
  constructor(
    private readonly createContext: () => BaseAudioContext = () =>
      new AudioContext(),
  ) {}

  start() {
    if (!this.enabled) return;
    if (!this.context) this.initialize();
    const context = this.context!;
    if (
      context instanceof AudioContext &&
      context.state !== "running" &&
      context.state !== "closed"
    ) {
      void context.resume().catch(() => {
        /* A later user gesture can resume it. */
      });
    }
    this.master!.gain.setTargetAtTime(this.volume, context.currentTime, 0.045);
  }

  toggle() {
    this.enabled = !this.enabled;
    if (this.enabled) this.start();
    else if (this.context && this.master) {
      this.master.gain.setTargetAtTime(0, this.context.currentTime, 0.035);
    }
  }

  setVolume(value: number) {
    if (!Number.isFinite(value)) return;
    this.volume = clamp(value);
    if (this.context && this.master) {
      this.master.gain.setTargetAtTime(
        this.enabled ? this.volume : 0,
        this.context.currentTime,
        0.045,
      );
    }
  }

  /** Choose the floor under the casters. The rolling sound glides to it. */
  setSurface(surface: Surface) {
    this.surface = SURFACE_PROFILES[surface];
  }

  // Runs every simulation step: reschedules persistent nodes, never creates any.
  update(state: VehicleState, input: Input, dt = 1 / 60) {
    if (!this.enabled || !this.context) return;
    const time = this.context.currentTime;
    const elapsed = clamp(dt, 0, 0.1);
    const travel = Math.abs(state.speed);
    const speed = clamp(travel / 23);
    const heat = clamp(state.heat);
    // The lamp locks out when it overheats and returns once cooled, as in physics.ts.
    if (heat >= 0.98) this.overheated = true;
    else if (heat <= 0.4) this.overheated = false;
    const lampBoost =
      input.boost &&
      !input.brake &&
      state.boost > 0.02 &&
      !this.overheated &&
      input.throttle > 0;
    const boosting = lampBoost || state.driftTurbo > 0;
    if (this.isQuiet) {
      this.isQuiet = false;
      this.dynamics!.gain.setTargetAtTime(1, time, 0.15);
    }

    // The cooling fan follows lamp load, not vehicle RPM. No ever-rising engine
    // whine. Its rotor spins up briskly and takes longer to coast down.
    this.fanLoad +=
      (heat - this.fanLoad) *
      (1 - Math.exp(-elapsed / (heat > this.fanLoad ? 0.9 : 2.4)));
    const load = this.fanLoad;
    this.fan!.gain.gain.setTargetAtTime(0.085 + load * 0.035, time, 0.2);
    this.fan!.filter.frequency.setTargetAtTime(570 + load * 160, time, 0.2);
    this.blades!.gain.setTargetAtTime(0.08 + load * 0.13, time, 0.2);
    this.bladeBand!.frequency.setTargetAtTime(235 + load * 190, time, 0.2);
    this.rotor!.frequency.setTargetAtTime(6.5 + load * 7, time, 0.2);

    // Mains hum keeps its pitch. Boost current only adds upper harmonics.
    this.hum!.gain.setTargetAtTime(
      0.014 + Math.abs(input.throttle) * 0.003,
      time,
      0.3,
    );
    this.shimmer!.gain.setTargetAtTime(
      boosting ? 0.0055 : 0,
      time,
      boosting ? 0.14 : 0.35,
    );
    // An almost empty capacitor flickers on and off; the relay must not chatter.
    if (lampBoost) {
      if (this.lampRested >= RELAY_REARM)
        this.relay!.strike(time, 2500, 430, 0.35, 0.08, 0.008);
      this.lampRested = 0;
    } else this.lampRested += elapsed;

    const surface = this.surface;
    this.wheels!.gain.gain.setTargetAtTime(
      Math.pow(speed, 1.25) * surface.level,
      time,
      0.18,
    );
    this.wheels!.filter.frequency.setTargetAtTime(
      surface.cutoff + speed * surface.cutoffSpan,
      time,
      0.2,
    );
    this.wheels!.cut.frequency.setTargetAtTime(surface.highpass, time, 0.2);

    // Sideways slide speed and banked charge both open up the rubber scrub.
    const slip = clamp(
      Math.abs(
        state.vx * Math.cos(state.yaw) - state.vz * Math.sin(state.yaw),
      ) / FULL_SLIP,
    );
    const charge = clamp(state.driftCharge);
    this.friction!.gain.gain.setTargetAtTime(
      state.drifting ? speed * (0.062 + slip * 0.008 + charge * 0.006) : 0,
      time,
      0.1,
    );
    this.friction!.filter.frequency.setTargetAtTime(
      900 + slip * 550 + charge * 850,
      time,
      0.12,
    );
    this.overdrive!.gain.gain.setTargetAtTime(
      boosting ? 0.12 : 0,
      time,
      boosting ? 0.2 : 0.3,
    );

    // Joints pass by distance, so their rhythm is the travel speed.
    this.travelled += travel * elapsed;
    if (this.travelled >= this.nextTap) {
      this.travelled -= this.nextTap;
      this.rearCaster = !this.rearCaster;
      const gap = this.rearCaster ? surface.axleGap : surface.jointGap;
      this.nextTap = gap * (1 + surface.jitter * this.jitter());
      if (this.travelled >= this.nextTap) this.travelled = 0;
      if (surface.tapLevel > 0 && travel > 0.6)
        this.joints!.strike(
          time,
          surface.tapBand * (this.rearCaster ? 1 : 0.86),
          surface.tapBody * (this.rearCaster ? 1 : 0.86),
          surface.tapBodyMix,
          surface.tapLevel * (0.3 + speed * 0.7),
          surface.tapDecay,
        );
    }
  }

  /** Fade the driving bus. Safe to call every frame: only the first call schedules. */
  quiet() {
    if (this.isQuiet || !this.context || !this.dynamics) return;
    this.isQuiet = true;
    this.dynamics.gain.setTargetAtTime(0, this.context.currentTime, 0.09);
    this.travelled = 0;
  }

  /** 3, 2, 1: projector relay ticks. 0: the halogen lamp ignites. */
  countdown(value: 3 | 2 | 1 | 0) {
    if (value > 0) {
      const pitch = 440 * Math.pow(2, ((3 - value) * 2) / 12);
      this.tick(2200 + (3 - value) * 250, 0.035, 0.125);
      this.note(pitch / 2, pitch / 2.4, 0.06, 0.05);
      this.note(pitch, pitch, 0.13, 0.034, 0.004);
      return;
    }
    this.tick(2600, 0.035, 0.12);
    this.note(150, 90, 0.12, 0.05);
    this.puff(420, 0.55, 0.09, 3200);
    this.swell(293.66, 0.75, 0.024);
    this.swell(440, 0.75, 0.018);
    this.note(880, 880, 0.55, 0.038, 0.03);
    this.note(1174.66, 1174.66, 0.65, 0.028, 0.09);
  }
  lap(finalLap: boolean) {
    if (!finalLap) {
      this.strikeBell(987.77, 0.75, 0.055);
      return;
    }
    this.strikeBell(1174.66, 0.3, 0.056);
    this.strikeBell(1318.51, 0.6, 0.052, 0.15);
  }
  finish(won: boolean) {
    if (!won) {
      this.strikeBell(783.99, 0.6, 0.036);
      this.strikeBell(523.25, 1.1, 0.036, 0.28);
      return;
    }
    this.strikeBell(1046.5, 0.5, 0.056);
    this.strikeBell(1046.5, 1.1, 0.056, 0.22);
    this.swell(261.63, 1.6, 0.03, 0.3);
    this.swell(329.63, 1.6, 0.024, 0.34);
    this.swell(392, 1.6, 0.022, 0.38);
    this.swell(523.25, 1.6, 0.018, 0.42);
  }
  /** Small switches and detents. Rapid repeats, such as dragging, are thinned. */
  ui(kind: "click" | "select" | "swatch" | "confirm" | "error") {
    if (!this.context || this.context.currentTime - this.lastUi < 0.03) return;
    this.lastUi = this.context.currentTime;
    switch (kind) {
      case "click":
        this.tick(1900, 0.022, 0.09);
        this.note(420, 330, 0.035, 0.016);
        break;
      case "select":
        this.tick(1700, 0.022, 0.08);
        this.tick(2300, 0.02, 0.07, 0.038);
        this.note(520, 560, 0.05, 0.015, 0.038);
        break;
      case "swatch":
        this.tick(2700, 0.016, 0.06);
        this.note(760, 720, 0.04, 0.011);
        break;
      case "confirm":
        this.tick(1500, 0.028, 0.1);
        this.note(523.25, 523.25, 0.09, 0.02, 0.012);
        this.note(783.99, 783.99, 0.14, 0.018, 0.075);
        break;
      case "error":
        this.tick(700, 0.035, 0.09);
        this.note(196, 175, 0.075, 0.032);
        this.note(165, 147, 0.1, 0.032, 0.1);
        break;
    }
  }

  /** A latch drops into place, with a small brass ring. */
  driftReady() {
    this.tick(2500, 0.022, 0.1);
    this.note(250, 170, 0.045, 0.032);
    this.tick(1700, 0.028, 0.075, 0.032);
    this.note(1480, 1480, 0.17, 0.028, 0.032);
    this.note(2330, 2330, 0.11, 0.011, 0.032);
  }
  /** Spring lets go, the trolley body thumps, air rushes past. */
  driftRelease() {
    this.tick(1900, 0.025, 0.085);
    this.note(330, 760, 0.075, 0.03);
    this.note(135, 58, 0.17, 0.085, 0.012);
    this.puff(700, 0.3, 0.13, 2500, 0.015);
  }
  mischief() {
    this.puff(1500, 0.16, 0.055);
    this.note(280, 180, 0.055, 0.025);
  }
  click() {
    this.note(540, 480, 0.085, 0.032);
  }
  bell() {
    this.note(659.25, 659.25, 0.38, 0.048);
    this.note(987.77, 987.77, 0.48, 0.037, 0.12);
    this.note(1318.51, 1318.51, 0.5, 0.022, 0.24);
  }
  pickup() {
    this.note(523.25, 523.25, 0.13, 0.042);
    this.note(659.25, 659.25, 0.15, 0.036, 0.065);
    this.note(1046.5, 1046.5, 0.24, 0.029, 0.13);
  }
  laser() {
    if (!this.context || this.context.currentTime - this.lastLaser < 0.07)
      return;
    this.lastLaser = this.context.currentTime;
    this.note(1120, 330, 0.19, 0.057);
    this.puff(1800, 0.095, 0.047);
  }
  hit() {
    if (!this.context || this.context.currentTime - this.lastHit < 0.13) return;
    this.lastHit = this.context.currentTime;
    this.note(135, 62, 0.15, 0.067);
    this.puff(680, 0.16, 0.11);
  }
  shield() {
    this.note(392, 392, 0.4, 0.036);
    this.note(587.33, 587.33, 0.42, 0.024, 0.045);
    this.note(783.99, 783.99, 0.5, 0.02, 0.09);
  }
  boost() {
    this.puff(1100, 0.38, 0.14);
  }

  private initialize() {
    const context = this.createContext();
    this.context = context;
    const compressor = context.createDynamicsCompressor();
    compressor.threshold.value = -17;
    compressor.knee.value = 14;
    compressor.ratio.value = 6;
    compressor.attack.value = 0.004;
    compressor.release.value = 0.18;
    const lowpass = context.createBiquadFilter();
    lowpass.type = "lowpass";
    lowpass.frequency.value = 3900;
    lowpass.Q.value = 0.55;
    this.master = context.createGain();
    this.master.gain.value = 0;
    this.dynamics = context.createGain();
    this.dynamics.gain.value = 0;
    this.effects = context.createGain();
    this.effects.gain.value = 1;
    this.dynamics.connect(lowpass);
    this.effects.connect(lowpass);
    lowpass.connect(compressor);
    // Soft ceiling also protects against several simultaneous item stingers.
    const limiter = context.createWaveShaper();
    const curve = new Float32Array(2049);
    for (let i = 0; i < curve.length; i++) {
      const sample = (i / (curve.length - 1)) * 2 - 1;
      curve[i] = 0.27 * Math.tanh(sample / 0.27);
    }
    limiter.curve = curve;
    limiter.oversample = "2x";
    compressor.connect(limiter);
    limiter.connect(this.master);
    this.master.connect(context.destination);
    this.noise = context.createBuffer(
      2,
      context.sampleRate * 6,
      context.sampleRate,
    );
    // Deterministic original noise, lightly correlated for a small, centered appliance.
    let seed = 271828;
    const left = this.noise.getChannelData(0),
      right = this.noise.getChannelData(1);
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
      return (seed >>> 0) / 2147483648 - 1;
    };
    for (let i = 0; i < left.length; i++) {
      const center = random();
      left[i] = center * 0.8 + random() * 0.2;
      right[i] = center * 0.8 + random() * 0.2;
    }
    const noise = this.noise,
      bus = this.dynamics;
    this.fan = createAirLayer(context, noise, bus, 570, 80, 0);
    this.wheels = createAirLayer(context, noise, bus, 380, 100, 1.4);
    this.friction = createAirLayer(context, noise, bus, 1300, 390, 2.9);
    this.overdrive = createAirLayer(context, noise, bus, 1050, 180, 4.1);
    this.initializeFan(context, noise, bus);
    // German 50 Hz mains: the filament hums at twice the line frequency.
    this.hum = createToneLayer(context, bus, [
      [100, 1],
      [50, 0.4],
    ]);
    // Close pairs beat slowly, so the harmonics shimmer rather than whine.
    this.shimmer = createToneLayer(context, bus, [
      [400, 0.6],
      [402.7, 0.6],
      [600, 0.35],
      [603.9, 0.35],
      [800, 0.18],
    ]);
    this.joints = new Tapper(context, noise, bus, 5.2);
    this.relay = new Tapper(context, noise, bus, 3.6);
  }

  /** Blade resonance: a narrow band of fan air, pulsed once per rotor turn. */
  private initializeFan(
    context: BaseAudioContext,
    noise: AudioBuffer,
    bus: AudioNode,
  ) {
    const source = context.createBufferSource();
    source.buffer = noise;
    source.loop = true;
    this.bladeBand = context.createBiquadFilter();
    this.bladeBand.type = "bandpass";
    this.bladeBand.frequency.value = 235;
    this.bladeBand.Q.value = 7;
    const pulse = context.createGain();
    pulse.gain.value = 0.75;
    this.rotor = context.createOscillator();
    this.rotor.type = "sine";
    this.rotor.frequency.value = 6.5;
    const depth = context.createGain();
    depth.gain.value = 0.25;
    this.rotor.connect(depth);
    depth.connect(pulse.gain);
    this.blades = context.createGain();
    this.blades.gain.value = 0;
    source.connect(this.bladeBand);
    this.bladeBand.connect(pulse);
    pulse.connect(this.blades);
    this.blades.connect(bus);
    source.start(0, 2.2);
    this.rotor.start();
  }

  /** Repeatable value from -0.5 to 0.5. */
  private jitter() {
    this.jitterSeed = (Math.imul(this.jitterSeed, 1664525) + 1013904223) | 0;
    return (this.jitterSeed >>> 0) / 4294967296 - 0.5;
  }

  private envelope(
    gain: AudioParam,
    start: number,
    duration: number,
    volume: number,
    attack = Math.min(0.012, duration * 0.2),
  ) {
    gain.setValueAtTime(0, start);
    gain.linearRampToValueAtTime(volume, start + attack);
    gain.exponentialRampToValueAtTime(0.00001, start + duration);
    gain.linearRampToValueAtTime(0, start + duration + 0.015);
  }

  private note(
    from: number,
    to: number,
    duration: number,
    volume: number,
    delay = 0,
    attack?: number,
  ) {
    if (!this.enabled || !this.context || this.voices >= 24) return;
    const context = this.context,
      start = context.currentTime + delay;
    const oscillator = context.createOscillator(),
      gain = context.createGain();
    oscillator.type = "sine";
    oscillator.frequency.setValueAtTime(from, start);
    oscillator.frequency.exponentialRampToValueAtTime(to, start + duration);
    this.envelope(gain.gain, start, duration, volume, attack);
    oscillator.connect(gain);
    gain.connect(this.effects!);
    this.voices++;
    oscillator.onended = () => {
      oscillator.disconnect();
      gain.disconnect();
      this.voices--;
    };
    oscillator.start(start);
    oscillator.stop(start + duration + 0.02);
  }

  /** A chord tone that blooms like a warming filament. */
  private swell(
    frequency: number,
    duration: number,
    volume: number,
    delay = 0,
  ) {
    this.note(frequency, frequency, duration, volume, delay, 0.09);
  }

  private strikeBell(
    frequency: number,
    duration: number,
    volume: number,
    delay = 0,
  ) {
    this.tick(2600, 0.02, volume * 0.8, delay);
    for (const [ratio, level, ring] of BELL_PARTIALS)
      this.note(
        frequency * ratio,
        frequency * ratio,
        duration * ring,
        volume * level,
        delay,
        0.004,
      );
  }

  /** Soft air burst, optionally sweeping its brightness. */
  private puff(
    frequency: number,
    duration: number,
    volume: number,
    to = frequency,
    delay = 0,
  ) {
    this.burst("lowpass", 0.55, frequency, to, duration, volume, delay);
  }

  /** Dry mechanical contact. */
  private tick(frequency: number, duration: number, volume: number, delay = 0) {
    this.burst(
      "bandpass",
      1.4,
      frequency,
      frequency,
      duration,
      volume,
      delay,
      0.002,
    );
  }

  private burst(
    type: BiquadFilterType,
    q: number,
    from: number,
    to: number,
    duration: number,
    volume: number,
    delay: number,
    attack?: number,
  ) {
    if (!this.enabled || !this.context || this.voices >= 24) return;
    const context = this.context,
      start = context.currentTime + delay;
    const source = context.createBufferSource(),
      filter = context.createBiquadFilter(),
      gain = context.createGain();
    source.buffer = this.noise;
    filter.type = type;
    filter.frequency.setValueAtTime(from, start);
    if (to !== from)
      filter.frequency.exponentialRampToValueAtTime(to, start + duration);
    filter.Q.value = q;
    this.envelope(gain.gain, start, duration, volume, attack);
    source.connect(filter);
    filter.connect(gain);
    gain.connect(this.effects!);
    this.voices++;
    source.onended = () => {
      source.disconnect();
      filter.disconnect();
      gain.disconnect();
      this.voices--;
    };
    source.start(start, 0.7);
    source.stop(start + duration + 0.02);
  }
}
