import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  AudioLines,
  Volume2,
  VolumeX,
  Upload,
  RotateCcw,
  Plus,
  Mic,
  Music2,
  Waves,
} from "lucide-react";
import tide from "../assets/tide.wav";
import shore from "../assets/shore.wav";
import "./audio.css";

const maxDuration = 48;
const importSeconds = 120;
const decodeRate = 24000;
const sizeLimit = 16 * 1024 * 1024;
const defaults = [
  {
    label: "配乐",
    name: "潮汐 · 电钢琴",
    src: tide,
    level: 65,
    color: "#90c4fb",
    Icon: Music2,
  },
  {
    label: "环境",
    name: "海浪 · 合成",
    src: shore,
    level: 36,
    color: "#6cd9bc",
    Icon: Waves,
  },
  { label: "旁白", name: "", level: 90, color: "#efbd8e", Icon: Mic },
];

type Controls = { level: number; muted: boolean; offset: number };
export type SavedMix = (Controls & { name: string; blob?: Blob })[];
type Track = (typeof defaults)[number] &
  SavedMix[number] & {
    custom: boolean;
    buffer: AudioBuffer | null;
    path: string;
    width: number;
    error: string;
    pending: boolean;
  };

function initialTracks(saved?: SavedMix): Track[] {
  return defaults.map((base, i) => {
    const row = saved?.[i];
    const blob = row?.blob instanceof Blob ? row.blob : undefined;
    return {
      ...base,
      blob,
      custom: !!blob,
      buffer: null,
      path: "",
      width: 0,
      error: "",
      pending: !!(blob || base.src),
      name: blob && typeof row?.name === "string" ? row.name : base.name,
      muted: row?.muted === true,
      level:
        row && Number.isFinite(row.level)
          ? Math.max(0, Math.min(100, row.level))
          : base.level,
      offset:
        row && Number.isFinite(row.offset)
          ? Math.max(0, Math.min(maxDuration - 1 / 30, row.offset))
          : 0,
    };
  });
}

class AudioLimitError extends Error {}

function checkDuration(duration: number) {
  if (!Number.isFinite(duration) || duration <= 0 || duration > importSeconds)
    throw new AudioLimitError(
      `请使用时长明确且不超过 ${importSeconds} 秒的音频。`,
    );
}

async function preflight(blob: Blob, signal: AbortSignal) {
  const audio = new Audio();
  const url = URL.createObjectURL(blob);
  try {
    await new Promise<void>((resolve, reject) => {
      audio.preload = "metadata";
      audio.onloadedmetadata = () => resolve();
      audio.onerror = reject;
      signal.onabort = reject;
      audio.src = url;
    });
    checkDuration(audio.duration);
  } finally {
    signal.onabort = null;
    audio.onloadedmetadata = audio.onerror = null;
    audio.removeAttribute("src");
    audio.load();
    URL.revokeObjectURL(url);
  }
}

async function decode(data: ArrayBuffer, signal: AbortSignal) {
  const context = new AudioContext({ sampleRate: decodeRate });
  const cancel = () => void context.close().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (signal.aborted) signal.throwIfAborted();
    const buffer = await context.decodeAudioData(data);
    signal.throwIfAborted();
    checkDuration(buffer.duration);
    if (buffer.numberOfChannels > 2 || buffer.sampleRate > decodeRate)
      throw new AudioLimitError("请使用单声道或双声道音频。");
    const samples = buffer.getChannelData(0);
    const peaks: number[] = [];
    for (
      let i = 0;
      i < Math.min(maxDuration * buffer.sampleRate, samples.length);
      i += 720
    ) {
      let peak = 0;
      for (let k = i; k < Math.min(i + 720, samples.length); k++)
        peak = Math.max(peak, Math.abs(samples[k]));
      peaks.push(peak);
    }
    const max = Math.max(0.02, ...peaks);
    const path = peaks
      .map((v, i) => `M${i} ${16 - (v / max) * 15}v${(v / max) * 30}`)
      .join(" ");
    return { buffer, path, width: peaks.length };
  } finally {
    signal.removeEventListener("abort", cancel);
    void context.close().catch(() => {});
  }
}

let context: AudioContext | undefined;
let reportPlaybackError: ((message: string) => void) | undefined;
const playbackError = "无法播放音频，请检查浏览器的声音权限后重新播放。";

export function unlock() {
  try {
    if (!context || context.state === "closed") context = new AudioContext();
    const audio = context;
    reportPlaybackError?.("");
    if (audio.state !== "running")
      void audio.resume().catch(() => {
        if (audio === context && audio.state !== "running")
          reportPlaybackError?.(playbackError);
      });
  } catch {
    reportPlaybackError?.(playbackError);
  }
}

export function useMix(saved?: SavedMix) {
  const [tracks, setTracks] = useState(() => initialTracks(saved));
  const [playError, setPlayError] = useState("");
  const requests = useRef<AbortController[]>([]);
  const reading = useRef<(Promise<void> | undefined)[]>([]);

  function patch(i: number, changes: Partial<Track>) {
    setTracks((old) =>
      old.map((track, j) => (i === j ? { ...track, ...changes } : track)),
    );
  }

  async function load(i: number, file?: File, restore?: Track) {
    requests.current[i]?.abort();
    const controller = (requests.current[i] = new AbortController());
    const { signal } = controller;
    const timer = setTimeout(() => {
      controller.abort();
      patch(i, {
        pending: false,
        error: "音频读取超时，可稍后重试或换用更短的音频。",
      });
    }, 30000);
    signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    patch(i, { pending: true, error: "" });
    // Native decoding cannot be interrupted. Wait for it before starting a replacement.
    await reading.current[i];
    if (signal.aborted) return;
    const task = readTrack(i, signal, file, restore).catch((error: unknown) => {
      if (!signal.aborted)
        patch(i, {
          error:
            error instanceof AudioLimitError
              ? error.message
              : "音频读取失败，请换用 MP3 或 WAV。",
        });
    });
    reading.current[i] = task;
    await task;
    clearTimeout(timer);
    if (reading.current[i] === task) reading.current[i] = undefined;
    if (!signal.aborted) {
      patch(i, { pending: false });
    }
  }

  async function readTrack(
    i: number,
    signal: AbortSignal,
    file?: File,
    restore?: Track,
  ) {
    const base = defaults[i];
    const blob = file ?? restore?.blob;
    const source = blob ?? base.src;
    if (!source) {
      patch(i, initialTracks()[i]);
      return;
    }
    if (blob && blob.size > sizeLimit)
      throw new AudioLimitError("音频请控制在 16 MB 以内。");
    if (blob) await preflight(blob, signal);
    signal.throwIfAborted();
    const input =
      typeof source === "string" ? await fetch(source, { signal }) : source;
    if ("ok" in input && !input.ok) throw new Error("Unavailable audio");
    const data = await input.arrayBuffer();
    signal.throwIfAborted();
    const decoded = await decode(data, signal);
    signal.throwIfAborted();
    patch(i, {
      ...decoded,
      error: "",
      blob,
      custom: !!blob,
      name: file?.name ?? restore?.name ?? base.name,
      ...(!restore && { offset: 0 }),
    });
  }

  useEffect(() => {
    reportPlaybackError = setPlayError;
    tracks.forEach((track, i) => {
      if (track.src || track.blob) void load(i, undefined, track);
    });
    return () => {
      requests.current.forEach((request) => request.abort());
      reportPlaybackError = undefined;
      const audio = context;
      context = undefined;
      if (audio && audio.state !== "closed") void audio.close().catch(() => {});
    };
  }, []);

  const snapshot = useMemo<SavedMix>(
    () =>
      tracks.map(({ name, level, offset, muted, blob }) => ({
        name,
        level,
        offset,
        muted,
        blob,
      })),
    [tracks],
  );
  const error = [
    playError,
    ...tracks.map((t) => t.error && `${t.label}：${t.error}`),
  ]
    .filter(Boolean)
    .join(" ");
  const pending = tracks.some((track) => track.pending);
  return { tracks, patch, load, error, pending, saved: snapshot };
}

type Channel = {
  gain: GainNode;
  source?: AudioBufferSourceNode;
  buffer?: AudioBuffer | null;
  offset?: number;
};

function stop(channel: Channel) {
  channel.source?.stop();
  channel.source?.disconnect();
  channel.source = undefined;
}

export function connectLimiter(audio: BaseAudioContext) {
  const limiter = audio.createDynamicsCompressor();
  limiter.threshold.value = -5;
  limiter.knee.value = 2;
  limiter.connect(audio.destination);
  return limiter;
}

export function useSound(
  tracks: Track[],
  time: number,
  playing: boolean,
  seconds = 12,
) {
  const clock = useRef<{
    audio: AudioContext;
    limiter: DynamicsCompressorNode;
    channels: Channel[];
    last: number;
    origin?: number;
    deadline: number;
  } | null>(null);

  useLayoutEffect(() => {
    if (!playing || !context) return;
    const audio = context;
    const limiter = connectLimiter(audio);
    const channels: Channel[] = [];
    clock.current = { audio, limiter, channels, last: time, deadline: 0 };
    return () => {
      for (const channel of channels) {
        stop(channel);
        channel.gain.disconnect();
      }
      limiter.disconnect();
      clock.current = null;
    };
  }, [playing, seconds]);

  useLayoutEffect(() => {
    const c = clock.current;
    if (!c || !Number.isFinite(time)) return;
    const now = c.audio.currentTime;
    const advanced = time !== c.last;
    // Start at the requested cursor, not the first (possibly much later) progress event.
    if (!advanced && c.origin !== undefined && now >= c.deadline) return;
    const resync =
      c.origin === undefined ||
      now >= c.deadline ||
      time < c.last ||
      Math.abs(now - c.origin - time) > 0.12;
    if (resync) c.origin = now - time;
    c.last = time;
    if (advanced || !c.deadline) c.deadline = now + 0.4;
    const origin = c.origin ?? now - time;
    tracks.forEach(({ buffer, offset, muted, level }, i) => {
      let channel = c.channels[i];
      const volume = muted ? 0 : level / 100;
      if (!channel) {
        const gain = c.audio.createGain();
        gain.gain.value = volume;
        gain.connect(c.limiter);
        channel = c.channels[i] = { gain };
      }
      channel.gain.gain.setTargetAtTime(volume, now, 0.008);
      if (resync || channel.buffer !== buffer || channel.offset !== offset) {
        stop(channel);
        channel.buffer = buffer;
        channel.offset = offset;
        if (
          !buffer ||
          time >= offset + buffer.duration ||
          time >= seconds ||
          offset >= seconds
        )
          return;
        const source = c.audio.createBufferSource();
        source.buffer = buffer;
        source.connect(channel.gain);
        source.start(
          Math.max(now, origin + offset),
          Math.max(0, time - offset),
        );
        channel.source = source;
      }
      // Each new frame extends the scheduled stop, even if the main thread later freezes.
      channel.source?.stop(Math.min(c.deadline, origin + seconds));
    });
  }, [time, tracks, playing, seconds]);
}

type Mix = ReturnType<typeof useMix>;
function Wave({ track }: { track: Track }) {
  return track.path ? (
    <svg
      viewBox={`0 0 ${track.width} 32`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <path d={track.path} stroke="currentColor" strokeWidth=".65" />
    </svg>
  ) : null;
}

function Mute({ mix, i }: { mix: Mix; i: number }) {
  const t = mix.tracks[i];
  const Icon = t.muted ? VolumeX : Volume2;
  return (
    <button
      className="nodrag"
      title={(t.muted ? "取消静音" : "静音") + t.label}
      aria-pressed={t.muted}
      disabled={!t.buffer && !t.name && !t.blob}
      onClick={() => mix.patch(i, { muted: !t.muted })}
    >
      <Icon />
    </button>
  );
}

export function SoundTile({ mix, open }: { mix: Mix; open: () => void }) {
  return (
    <div className="tile sound">
      <label>
        <AudioLines />
        声音设计
        <small>
          {mix.tracks.filter((t) => t.buffer && !t.muted && t.level).length}{" "}
          轨开启
        </small>
      </label>
      <section>
        {mix.tracks.map((t, i) => (
          <div
            className={"soundrow " + (t.muted ? "quiet" : "")}
            style={{ "--track-color": t.color } as CSSProperties}
            key={i}
          >
            <t.Icon />
            {t.label}
            <button
              title={t.name || "在审片中添加旁白"}
              onClick={open}
              className="mini nodrag"
            >
              {t.pending ? (
                "载入中…"
              ) : t.buffer ? (
                <Wave track={t} />
              ) : t.error ? (
                "读取失败，点此更换"
              ) : t.name ? (
                "载入中…"
              ) : (
                <>
                  添加旁白 <Plus />
                </>
              )}
            </button>
            <Mute mix={mix} i={i} />
          </div>
        ))}
      </section>
    </div>
  );
}

type MixerProps = {
  mix: Mix;
  jump: (seconds: number) => void;
  time: number;
  seconds?: number;
};
function Lane({
  mix,
  jump,
  time,
  seconds = 12,
  i,
}: MixerProps & { i: number }) {
  const input = useRef<HTMLInputElement>(null);
  const bed = useRef<HTMLDivElement>(null);
  const t = mix.tracks[i];
  const visible = Math.min(t.buffer?.duration ?? 0, seconds - t.offset);
  const pick = () => input.current?.click();
  return (
    <div
      className={"lane " + (t.muted ? "quiet" : "")}
      style={{ "--track-color": t.color } as CSSProperties}
    >
      <div className="strip">
        <Mute mix={mix} i={i} />
        {t.label}
        <input
          type="range"
          title={`${t.level}%`}
          aria-label={t.label + "音量"}
          value={t.level}
          disabled={!t.buffer}
          onChange={(e) => mix.patch(i, { level: e.target.valueAsNumber })}
        />
        <small>{t.level}%</small>
        <button title={"导入" + t.label} disabled={t.pending} onClick={pick}>
          <Upload />
        </button>
        <input
          type="file"
          disabled={t.pending}
          hidden
          ref={input}
          accept="audio/*"
          aria-label={"导入" + t.label}
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void mix.load(i, file);
            e.target.value = "";
          }}
        />
      </div>
      <div className="wavebed" ref={bed}>
        {t.pending ? (
          <small role="status">读取中…</small>
        ) : t.buffer && visible > 0 ? (
          <button
            className="audioClip"
            title={`${t.name} · ${t.buffer.duration.toFixed(1)}s，超出全片部分不播放`}
            style={{
              left: `${(t.offset / seconds) * 100}%`,
              width: `${(visible / seconds) * 100}%`,
            }}
            onClick={(e) => {
              const r = bed.current?.getBoundingClientRect();
              jump(
                r?.width && e.detail
                  ? Math.min(
                      seconds - 1 / 30,
                      Math.max(0, (seconds * (e.clientX - r.left)) / r.width),
                    )
                  : t.offset,
              );
            }}
          >
            <div
              style={{
                width: `${(Math.min(maxDuration, t.buffer.duration) / visible) * 100}%`,
              }}
            >
              <Wave track={t} />
            </div>
            <span>{t.name}</span>
          </button>
        ) : t.buffer ? (
          <small>超出全片时长</small>
        ) : (
          <button className="empty" onClick={pick}>
            <Plus />
            导入{t.label}
          </button>
        )}
        {t.custom && !t.pending && (
          <div className="actions">
            <button
              title="从播放头位置开始"
              onClick={() =>
                mix.patch(i, {
                  offset: Math.max(0, Math.min(seconds - 1 / 30, time)),
                })
              }
            >
              对齐播放头
            </button>
            <button title="还原音轨" onClick={() => void mix.load(i)}>
              <RotateCcw />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export function Mixer(props: MixerProps) {
  return (
    <div
      className="mixer"
      data-shots={`画面　 /　 ${String((props.seconds ?? 12) / 4).padStart(2, "0")} 镜头`}
    >
      {props.mix.error && <div role="alert">{props.mix.error}</div>}
      {props.mix.tracks.map((t, i) => (
        <Lane key={t.label} i={i} {...props} />
      ))}
    </div>
  );
}
