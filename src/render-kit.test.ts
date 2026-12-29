import { describe, expect, it } from "vitest";
import { AdaptiveDprController } from "./render-kit";

describe("AdaptiveDprController", () => {
  it("stays at maxDpr on steady 60+ FPS frames without flicker", () => {
    const ctrl = new AdaptiveDprController({ maxDpr: 1.75, minDpr: 1.0 });
    for (let i = 0; i < 600; i++) {
      expect(ctrl.sample(1 / 60)).toBeNull();
    }
    expect(ctrl.currentDpr).toBe(1.75);
  });

  it("ignores grace-period spikes and steps down only on sustained <45 FPS", () => {
    const ctrl = new AdaptiveDprController({ maxDpr: 1.5, minDpr: 0.85 });
    // Spikes during the 1.5s grace period never trigger step-down
    for (let i = 0; i < 40; i++) {
      expect(ctrl.sample(0.035)).toBeNull();
    }
    expect(ctrl.currentDpr).toBe(1.5);

    // Sustained ~33 FPS (30ms/frame) after grace triggers one clean step-down
    let stepped: number | null = null;
    for (let i = 0; i < 120; i++) {
      const next = ctrl.sample(0.03);
      if (next !== null) {
        stepped = next;
        break;
      }
    }
    expect(stepped).toBe(1.3);
    expect(ctrl.currentDpr).toBe(1.3);

    // Cooldown prevents rapid consecutive drops
    for (let i = 0; i < 60; i++) {
      expect(ctrl.sample(0.03)).toBeNull();
    }
  });

  it("recovers DPR gently when sustained >66 FPS after a step-down", () => {
    const ctrl = new AdaptiveDprController({ maxDpr: 1.5, minDpr: 0.85 });
    // Clear grace + trigger one step-down
    for (let i = 0; i < 200; i++) {
      const next = ctrl.sample(0.03);
      if (next !== null) break;
    }
    expect(ctrl.currentDpr).toBe(1.3);

    // Clear 3s cooldown + sustained 120 FPS (8.33ms) -> recovers by +0.15
    let recovered: number | null = null;
    for (let i = 0; i < 1200; i++) {
      const next = ctrl.sample(1 / 120);
      if (next !== null) {
        recovered = next;
        break;
      }
    }
    expect(recovered).toBe(1.45);
  });
});
