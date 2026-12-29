import type { Surface } from "./presentation";

/** How the casters sound on one floor. Levels are linear gains, distances metres. */
export type SurfaceProfile = {
  /** Rolling level at top speed. */
  readonly level: number;
  /** Rolling low-pass at rest, and how far it opens by top speed (Hz). */
  readonly cutoff: number;
  readonly cutoffSpan: number;
  /** Rolling high-pass (Hz). */
  readonly highpass: number;
  /** Joint transient: noise band, tonal body and its share, level, decay (s). */
  readonly tapBand: number;
  readonly tapBody: number;
  readonly tapBodyMix: number;
  readonly tapLevel: number;
  readonly tapDecay: number;
  /** Travel from the front to the rear caster, then on to the next joint. */
  readonly axleGap: number;
  readonly jointGap: number;
  /** Random share of each gap. Laid tiles are regular, loose stones are not. */
  readonly jitter: number;
};

export const SURFACE_PROFILES: Readonly<Record<Surface, SurfaceProfile>> = {
  // Atrium terrazzo: smooth roll, crisp front/rear caster clicks at each joint.
  tile: {
    level: 0.19,
    cutoff: 260,
    cutoffSpan: 500,
    highpass: 100,
    tapBand: 2300,
    tapBody: 310,
    tapBodyMix: 0.3,
    tapLevel: 0.06,
    tapDecay: 0.007,
    axleGap: 0.9,
    jointGap: 2.7,
    jitter: 0,
  },
  // Courtyard stone: deeper rumble with uneven, heavier knocks.
  paver: {
    level: 0.29,
    cutoff: 170,
    cutoffSpan: 300,
    highpass: 55,
    tapBand: 700,
    tapBody: 125,
    tapBodyMix: 0.55,
    tapLevel: 0.06,
    tapDecay: 0.018,
    axleGap: 0.9,
    jointGap: 1.1,
    jitter: 0.35,
  },
  // Park path: mid-band hiss broken up by dense, irregular grains.
  gravel: {
    level: 0.115,
    cutoff: 900,
    cutoffSpan: 850,
    highpass: 320,
    tapBand: 1500,
    tapBody: 200,
    tapBodyMix: 0,
    tapLevel: 0.06,
    tapDecay: 0.009,
    axleGap: 0.45,
    jointGap: 0.45,
    jitter: 0.7,
  },
  // Verge: muffled rustle, no hard edges to hit.
  grass: {
    level: 0.2,
    cutoff: 190,
    cutoffSpan: 130,
    highpass: 70,
    tapBand: 400,
    tapBody: 100,
    tapBodyMix: 0,
    tapLevel: 0,
    tapDecay: 0.02,
    axleGap: 1,
    jointGap: 1,
    jitter: 0,
  },
};

/** A looping band of noise whose level and colour follow the simulation. */
export type AirLayer = {
  readonly gain: GainNode;
  readonly filter: BiquadFilterNode;
  readonly cut: BiquadFilterNode;
};

export function createAirLayer(
  context: BaseAudioContext,
  noise: AudioBuffer,
  destination: AudioNode,
  frequency: number,
  highpass: number,
  offset: number,
): AirLayer {
  const source = context.createBufferSource();
  source.buffer = noise;
  source.loop = true;
  const filter = context.createBiquadFilter();
  filter.type = "lowpass";
  filter.frequency.value = frequency;
  filter.Q.value = 0.55;
  const cut = context.createBiquadFilter();
  cut.type = "highpass";
  cut.frequency.value = highpass;
  cut.Q.value = 0.55;
  const gain = context.createGain();
  gain.gain.value = 0;
  source.connect(filter);
  filter.connect(cut);
  cut.connect(gain);
  gain.connect(destination);
  source.start(0, offset);
  return { gain, filter, cut };
}

/** Sine partials sharing one level control: `[frequency, amplitude]` pairs. */
export function createToneLayer(
  context: BaseAudioContext,
  destination: AudioNode,
  partials: readonly (readonly [number, number])[],
): GainNode {
  const output = context.createGain();
  output.gain.value = 0;
  output.connect(destination);
  for (const [frequency, amplitude] of partials) {
    const oscillator = context.createOscillator();
    oscillator.type = "sine";
    oscillator.frequency.value = frequency;
    const gain = context.createGain();
    gain.gain.value = amplitude;
    oscillator.connect(gain);
    gain.connect(output);
    oscillator.start();
  }
  return output;
}

/**
 * A permanently running click voice that is only ever re-struck. The per-frame
 * update can trigger it without creating nodes or using up the voice limit.
 */
export class Tapper {
  private readonly band: BiquadFilterNode;
  private readonly body: OscillatorNode;
  private readonly bodyGain: GainNode;
  private readonly output: GainNode;

  constructor(
    context: BaseAudioContext,
    noise: AudioBuffer,
    destination: AudioNode,
    offset: number,
  ) {
    const source = context.createBufferSource();
    source.buffer = noise;
    source.loop = true;
    this.band = context.createBiquadFilter();
    this.band.type = "bandpass";
    this.band.Q.value = 1.4;
    this.body = context.createOscillator();
    this.body.type = "sine";
    this.bodyGain = context.createGain();
    this.bodyGain.gain.value = 0;
    this.output = context.createGain();
    this.output.gain.value = 0;
    source.connect(this.band);
    this.band.connect(this.output);
    this.body.connect(this.bodyGain);
    this.bodyGain.connect(this.output);
    this.output.connect(destination);
    source.start(0, offset);
    this.body.start();
  }

  strike(
    time: number,
    band: number,
    body: number,
    bodyMix: number,
    level: number,
    decay: number,
  ) {
    this.band.frequency.setValueAtTime(band, time);
    this.body.frequency.setValueAtTime(body, time);
    this.bodyGain.gain.setTargetAtTime(bodyMix, time, 0.001);
    this.output.gain.setTargetAtTime(level, time, 0.0012);
    this.output.gain.setTargetAtTime(0, time + 0.004, decay);
  }
}
