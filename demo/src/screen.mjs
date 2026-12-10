import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { SCREEN } from "./env.mjs";

const DISPLAY = ":99";
const ffmpeg = (args) => execFileSync("ffmpeg", ["-loglevel", "error", "-y", ...args], { stdio: "inherit" });

/** Starts a virtual screen the size of the GIFs; everything started after this draws on it. */
export async function startScreen() {
  const xvfb = spawn("Xvfb", [DISPLAY, "-screen", "0", `${SCREEN.width}x${SCREEN.height}x24`, "-nolisten", "tcp"], {
    stdio: "ignore",
  });
  while (!existsSync(`/tmp/.X11-unix/X${DISPLAY.slice(1)}`)) await delay(50);
  process.env.DISPLAY = DISPLAY;
  execFileSync("xsetroot", ["-solid", "#1f1f1f"]);
  return () => xvfb.kill();
}

/**
 * Records the screen, real cursor included, while `work` runs. Whatever `work` wraps in `skip` (a window loading,
 * say) is cut from the encodes, keeping a beat on each side so the cut reads as something happening, not a glitch.
 */
export async function record(file, work) {
  const capture = spawn(
    "ffmpeg",
    [
      ...["-loglevel", "error", "-y", "-f", "x11grab", "-draw_mouse", "1", "-framerate", "30"],
      ...["-video_size", `${SCREEN.width}x${SCREEN.height}`, "-i", DISPLAY],
      ...["-c:v", "libx264", "-preset", "veryfast", "-crf", "10", "-pix_fmt", "yuv444p", file],
    ],
    { stdio: ["pipe", "inherit", "inherit"] },
  );
  const started = performance.now();
  const elapsed = () => (performance.now() - started) / 1000;
  const cuts = [];
  const skip = async (dull) => {
    const from = elapsed();
    const result = await dull();
    const to = elapsed();
    if (to - from > 1) cuts.push([from + 0.35, to - 0.15]);
    return result;
  };
  try {
    await work(skip);
  } finally {
    capture.stdin.end("q");
    await once(capture, "exit");
  }
  return { file, cuts };
}

/** Encodes a recording as `base`.gif and `base`.mp4, returning the clip's length in seconds. */
export function encode({ file, cuts }, base) {
  const [gif, mp4] = [`${base}.gif`, `${base}.mp4`];
  const filters = cuts.length
    ? [
        `select='not(${cuts.map(([from, to]) => `between(t,${from.toFixed(2)},${to.toFixed(2)})`).join("+")})'`,
        "setpts=N/FRAME_RATE/TB",
      ]
    : [];
  // One palette for the whole clip, and only the changed rectangle per frame: small for a mostly still UI.
  const palette =
    "fps=15,split[a][b];[a]palettegen=max_colors=256:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle";
  ffmpeg(["-i", file, "-vf", [...filters, palette].join(","), gif]);
  ffmpeg([
    ...["-i", file, ...(filters.length ? ["-vf", filters.join(",")] : [])],
    ...["-c:v", "libx264", "-preset", "slow", "-crf", "20", "-pix_fmt", "yuv420p", "-movflags", "+faststart", mp4],
  ]);
  const probe = ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", mp4];
  return Number(execFileSync("ffprobe", probe).toString());
}
