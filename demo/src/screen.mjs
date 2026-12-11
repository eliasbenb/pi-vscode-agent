import { execFileSync, spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { SCREEN } from "./env.mjs";

const DISPLAY = ":99";
const ffmpeg = (args) => execFileSync("ffmpeg", ["-loglevel", "error", "-y", ...args], { stdio: "inherit" });

function processResult(child) {
  return new Promise((resolve) => {
    child.once("error", (error) => resolve({ error }));
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
}

const processFailure = (program, result) =>
  result.error ?? new Error(`${program} exited (${result.signal ?? `code ${result.code}`}).`);

/** Starts a virtual screen the size of the GIFs; everything started after this draws on it. */
export async function startScreen() {
  const xvfb = spawn("Xvfb", [DISPLAY, "-screen", "0", `${SCREEN.width}x${SCREEN.height}x24`, "-nolisten", "tcp"], {
    stdio: "ignore",
  });
  let exit;
  void processResult(xvfb).then((result) => (exit = result));
  const deadline = Date.now() + 10_000;
  try {
    while (!existsSync(`/tmp/.X11-unix/X${DISPLAY.slice(1)}`)) {
      if (exit) throw processFailure("Xvfb", exit);
      if (Date.now() >= deadline) throw new Error("Xvfb did not open a display within 10 seconds.");
      await delay(50);
    }
    process.env.DISPLAY = DISPLAY;
    execFileSync("xsetroot", ["-solid", "#1f1f1f"]);
    return () => xvfb.kill();
  } catch (error) {
    xvfb.kill();
    throw error;
  }
}

/**
 * Records the screen, real cursor included, while `work` runs. Whatever `work` wraps in `skip` (a window loading,
 * say) is cut from the encodes, keeping a beat on each side so the cut reads as something happening, not a glitch.
 */
export async function record(file, work) {
  const capture = spawn(
    "ffmpeg",
    [
      "-loglevel",
      "error",
      "-y",
      "-f",
      "x11grab",
      "-draw_mouse",
      "1",
      "-framerate",
      "30",
      "-video_size",
      `${SCREEN.width}x${SCREEN.height}`,
      "-i",
      DISPLAY,
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "10",
      "-pix_fmt",
      "yuv444p",
      file,
    ],
    { stdio: ["pipe", "inherit", "inherit"] },
  );
  // Listen before playing the scene: FFmpeg can fail long before we ask it to stop.
  const finished = processResult(capture);
  capture.stdin.on("error", () => {});
  const started = performance.now();
  const elapsed = () => (performance.now() - started) / 1000;
  const cuts = [];
  const captions = [];
  const caption = (text) => {
    if (captions.at(-1)?.text !== text) captions.push({ text, start: elapsed() });
  };
  const skip = async (dull) => {
    const from = elapsed();
    const result = await dull();
    const to = elapsed();
    if (to - from > 1) cuts.push([from + 0.35, to - 0.15]);
    return result;
  };
  let exit;
  try {
    await work({ skip, caption });
  } finally {
    capture.stdin.end("q");
    exit = await finished;
  }
  if (exit.code !== 0) throw processFailure("FFmpeg capture", exit);
  return { file, cuts, captions };
}

function captionFilters(captions, base) {
  if (!captions.length) return [];
  const filters = ["pad=iw:ih+48:0:0:color=0x181818"];
  for (const [index, { text, start }] of captions.entries()) {
    const textfile = `${base}-caption-${index}.txt`;
    writeFileSync(textfile, text);
    const until = captions[index + 1]?.start;
    const enable = `gte(t,${start})${until === undefined ? "" : `*lt(t,${until})`}`;
    filters.push(
      `drawtext=font=Inter:textfile=${textfile}:expansion=none:fontsize=20:fontcolor=white:x=(w-tw)/2:y=h-34:enable='${enable}'`,
    );
  }
  return filters;
}

/** Encodes a recording as `base`.gif and `base`.mp4, returning the clip's length in seconds. */
export function encode({ file, cuts, captions }, base) {
  const [gif, mp4] = [`${base}.gif`, `${base}.mp4`];
  // Draw before cutting so the caption stays with its recorded action.
  const filters = captionFilters(captions, base);
  if (cuts.length) {
    filters.push(
      `select='not(${cuts.map(([from, to]) => `between(t,${from.toFixed(2)},${to.toFixed(2)})`).join("+")})'`,
      "setpts=N/FRAME_RATE/TB",
    );
  }
  // One palette for the whole clip, and only the changed rectangle per frame: small for a mostly still UI.
  const palette =
    "fps=15,split[a][b];[a]palettegen=max_colors=256:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle";
  ffmpeg(["-i", file, "-vf", [...filters, palette].join(","), gif]);
  ffmpeg([
    "-i",
    file,
    ...(filters.length ? ["-vf", filters.join(",")] : []),
    "-c:v",
    "libx264",
    "-preset",
    "slow",
    "-crf",
    "20",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    mp4,
  ]);
  const probe = ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", mp4];
  return Number(execFileSync("ffprobe", probe).toString());
}
