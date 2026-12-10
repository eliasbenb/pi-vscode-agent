import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const xdotool = (...args) => execFileSync("xdotool", args.map(String));
const between = (min, max) => min + Math.random() * (max - min);
const easeInOut = (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2);

/**
 * Drives the real pointer and keyboard the way a person would: eased, slightly curved moves that overshoot on long
 * trips, a beat before each click, and uneven typing. The recording shows the real cursor, so hovers look right.
 */
export class Human {
  constructor(page, [x, y] = [470, 380]) {
    this.page = page;
    this.#place(x, y);
  }

  /** Switches to another window, which is on screen at the same place. */
  use(page) {
    this.page = page;
  }

  pause(min, max = min * 1.6) {
    return delay(between(min, max));
  }

  #place(x, y) {
    this.x = x;
    this.y = y;
    xdotool("mousemove", Math.round(x), Math.round(y));
  }

  async moveTo(x, y) {
    const [x0, y0] = [this.x, this.y];
    const distance = Math.hypot(x - x0, y - y0);
    if (distance < 2) return;
    const duration = Math.min(650, 160 + distance * 0.65);
    // Bend the path sideways, along the normal to the straight line.
    const bend = between(-0.18, 0.18) * distance;
    const [nx, ny] = [(y0 - y) / distance, (x - x0) / distance];
    const c1 = [x0 + (x - x0) * 0.3 + nx * bend, y0 + (y - y0) * 0.3 + ny * bend];
    const c2 = [x0 + (x - x0) * 0.75 + nx * bend * 0.4, y0 + (y - y0) * 0.75 + ny * bend * 0.4];
    const overshoot = distance > 220 ? between(4, 9) / distance : 0;
    const [ex, ey] = [x + (x - x0) * overshoot, y + (y - y0) * overshoot];
    const steps = Math.max(8, Math.round(duration / 16));
    const started = performance.now();
    for (let i = 1; i <= steps; i++) {
      const t = easeInOut(i / steps);
      const u = 1 - t;
      this.#place(
        u ** 3 * x0 + 3 * u * u * t * c1[0] + 3 * u * t * t * c2[0] + t ** 3 * ex,
        u ** 3 * y0 + 3 * u * u * t * c1[1] + 3 * u * t * t * c2[1] + t ** 3 * ey,
      );
      await delay(started + (duration * i) / steps - performance.now());
    }
    if (overshoot) {
      await delay(between(40, 90));
      for (let i = 1; i <= 6; i++) {
        this.#place(ex + ((x - ex) * i) / 6, ey + ((y - ey) * i) / 6);
        await delay(14);
      }
    }
  }

  /** Moves onto `locator`, near its middle, or at `at`: fractions of its width and height. */
  async hover(locator, at = {}) {
    await locator.waitFor({ timeout: 30_000 });
    const box = await locator.boundingBox();
    if (!box) throw new Error(`${locator} isn't on screen`);
    await this.moveTo(
      box.x + box.width * (at.x ?? between(0.4, 0.6)),
      box.y + box.height * (at.y ?? between(0.4, 0.6)),
    );
  }

  async click(locator, at) {
    await this.hover(locator, at);
    await this.pause(90, 190);
    xdotool("mousedown", 1);
    await delay(between(60, 110));
    xdotool("mouseup", 1);
    await this.pause(130, 240);
  }

  /** Quicker inside words, slower after spaces and punctuation, with the odd pause to think. */
  async type(text) {
    for (const char of text) {
      await this.page.keyboard.type(char);
      let wait = between(25, 70);
      if (char === " ") wait += between(10, 50);
      if (/[,.?!]/.test(char)) wait += between(80, 180);
      if (Math.random() < 0.02) wait += between(150, 350);
      await delay(wait);
    }
  }

  async press(key) {
    await this.pause(90, 170);
    await this.page.keyboard.press(key);
  }
}
