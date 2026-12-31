import { existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import type { SimMedia } from "../sim/harness/types";

const MEDIA_DIR = path.resolve(import.meta.dir, "../sim/.media");
const HOMEBREW_FFMPEG = "/opt/homebrew/bin/ffmpeg";

const ENCODE_ARGS = [
  "-c:v", "libx264",
  "-preset", "veryfast",
  "-crf", "30",
  "-pix_fmt", "yuv420p",
  "-c:a", "aac",
  "-b:a", "96k",
  "-movflags", "+faststart",
  "-fflags", "+bitexact",
  "-flags:v", "+bitexact",
  "-flags:a", "+bitexact",
  "-map_metadata", "-1",
];

const CLICK_120 = "0.8*exp(-40*mod(t\\,0.5))*sin(2*PI*1200*t)";
const CLICK_TEMPO_CHANGE = "0.8*exp(-40*if(lt(t\\,30)\\,mod(t\\,0.5)\\,mod(t-30\\,60/140)))*sin(2*PI*1200*t)";

interface MediaSpec {
  key: string;
  file: string;
  durationSeconds: number;
  kind: SimMedia["kind"];
  inputs: string[];
}

function videoSource(width: number, height: number, seconds: number): string {
  return `testsrc2=size=${width}x${height}:rate=15:duration=${seconds}`;
}

function clickSource(expression: string, seconds: number): string {
  return `aevalsrc=${expression}:s=44100:d=${seconds}`;
}

const MEDIA_SPECS: MediaSpec[] = [
  {
    key: "landscape",
    file: "landscape-120-30s.mp4",
    durationSeconds: 30,
    kind: "landscape",
    inputs: ["-f", "lavfi", "-i", videoSource(640, 360, 30), "-f", "lavfi", "-i", clickSource(CLICK_120, 30), "-t", "30"],
  },
  {
    key: "tempoChange",
    file: "tempo-change-120-140-60s.mp4",
    durationSeconds: 60,
    kind: "tempo-change",
    inputs: ["-f", "lavfi", "-i", videoSource(640, 360, 60), "-f", "lavfi", "-i", clickSource(CLICK_TEMPO_CHANGE, 60), "-t", "60"],
  },
  {
    key: "portrait",
    file: "portrait-120-10s.mp4",
    durationSeconds: 10,
    kind: "portrait",
    inputs: ["-f", "lavfi", "-i", videoSource(360, 640, 10), "-f", "lavfi", "-i", clickSource(CLICK_120, 10), "-t", "10"],
  },
  {
    key: "silent",
    file: "silent-10s.mp4",
    durationSeconds: 10,
    kind: "silent",
    inputs: ["-f", "lavfi", "-i", videoSource(640, 360, 10), "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", "10"],
  },
];

function resolveFfmpeg(): string {
  if (existsSync(HOMEBREW_FFMPEG)) return HOMEBREW_FFMPEG;
  const onPath = Bun.which("ffmpeg");
  if (onPath) return onPath;
  throw new Error("ffmpeg is required to generate sim media. Install it with `brew install ffmpeg` or put ffmpeg on PATH.");
}

function isCached(file: string): boolean {
  return existsSync(file) && statSync(file).isFile() && statSync(file).size > 0;
}

function generate(spec: MediaSpec, ffmpeg: string): void {
  const target = path.join(MEDIA_DIR, spec.file);
  const temp = path.join(MEDIA_DIR, `.tmp-${process.pid}-${crypto.randomUUID()}-${spec.file}`);
  try {
    const result = Bun.spawnSync([ffmpeg, "-y", "-hide_banner", "-loglevel", "error", ...spec.inputs, ...ENCODE_ARGS, temp], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0) {
      throw new Error(`ffmpeg failed generating ${spec.file}: ${result.stderr.toString().trim()}`);
    }
    renameSync(temp, target);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

export async function ensureSimMedia(): Promise<Record<string, SimMedia>> {
  mkdirSync(MEDIA_DIR, { recursive: true });
  const missing = MEDIA_SPECS.filter((spec) => !isCached(path.join(MEDIA_DIR, spec.file)));
  if (missing.length > 0) {
    const ffmpeg = resolveFfmpeg();
    for (const spec of missing) generate(spec, ffmpeg);
  }
  const media: Record<string, SimMedia> = {};
  for (const spec of MEDIA_SPECS) {
    media[spec.key] = {
      name: spec.key,
      path: path.join(MEDIA_DIR, spec.file),
      durationSeconds: spec.durationSeconds,
      kind: spec.kind,
    };
  }
  return media;
}

if (import.meta.main) {
  const media = await ensureSimMedia();
  for (const item of Object.values(media)) {
    console.log(`${item.name}: ${item.path} (${item.durationSeconds}s, ${item.kind})`);
  }
}
