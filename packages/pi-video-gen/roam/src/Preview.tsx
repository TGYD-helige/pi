import { tr } from "./locale";
import { fps, shotAt, totalFrames, type Span } from "./timing";
import { createElement, useLayoutEffect, useRef, useState } from "react";
import { HyperframesPlayer } from "@hyperframes/player";
import runtime from "@hyperframes/core/runtime?raw";
import gsap from "gsap/dist/gsap.min.js?raw";
import {
  Player,
  type CallbackListener,
  type PlayerRef,
} from "@remotion/player";
import {
  AbsoluteFill,
  Html5Video,
  Img,
  Sequence,
  useCurrentFrame,
} from "remotion";

type FilmProps = {
  shots: (Span & { url: string; title: string; video?: boolean })[];
  title?: string;
};

type PreviewProps = FilmProps & {
  engine: "HyperFrames" | "Remotion";
  time: number;
  playing: boolean;
  onTime: (time: number) => void;
  onPlaying: (playing: boolean) => void;
  onFallback: (failed: boolean) => void;
  onRunning: (running: boolean) => void;
  onReady: (ready: boolean) => void;
  onSeeking: (seeking: boolean) => void;
};

const fill = {
  display: "block",
  width: "100%",
  height: "100%",
  aspectRatio: "16 / 9",
  pointerEvents: "none",
} as const;
const styles = `
  .roam-media { position:absolute; inset:0; width:100%; height:100%; object-fit:cover; max-width:none }
  .roam-title { position:absolute; inset:0; display:grid; place-content:center; padding:10%;
    text-align:center; overflow-wrap:anywhere; color:white; background:rgba(0,19,30,.16);
    font:700 150px/1.1 Arial,sans-serif; letter-spacing:.08em }
`;

function Film({ shots, title }: FilmProps) {
  const frame = useCurrentFrame();
  return (
    <AbsoluteFill style={{ overflow: "hidden" }}>
      <style>{styles}</style>
      {shots.map((shot, i) => (
        <Sequence
          key={i}
          from={shot.start}
          durationInFrames={shot.frames}
          premountFor={fps}
        >
          {shot.video ? (
            <Html5Video
              id={`shot-${i}`}
              className="roam-media"
              src={shot.url}
              muted
              loop
              playsInline
            />
          ) : (
            <Img
              className="roam-media"
              src={shot.url}
              alt={shot.title}
              style={{ transform: `scale(${1 + 0.09 * (frame - shot.start) / shot.frames})` }}
            />
          )}
          {i === 0 && title && <div className="roam-title">{title}</div>}
        </Sequence>
      ))}
    </AbsoluteFill>
  );
}

function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// Inline both libraries: the isolated preview cannot reach a runtime CDN.
const nonce =
  document.querySelector<HTMLScriptElement>("script[nonce]")?.nonce ?? "";
const libraries = [gsap, runtime]
  .map(
    (source) =>
      `<script nonce="${nonce}">${source.replace(/<\/script/gi, "<\\/script")}</script>`,
  )
  .join("");

function composition({ shots, title }: FilmProps) {
  const duration = totalFrames(shots) / fps;
  const clips = shots
    .map(({ url, video, start, frames }, i) => {
      const attrs = `id="shot-${i}" class="clip roam-media" data-start="${start / fps}" data-duration="${frames / fps}" data-track-index="0" src="${escapeHtml(url)}"`;
      return video
        ? `<video muted playsinline loop ${attrs}></video>`
        : `<img ${attrs}>`;
    })
    .join("");
  const heading = title
    ? `<div id="title" class="clip roam-title" data-start="0" data-duration="${shots[0].frames / fps}" data-track-index="1">${escapeHtml(title)}</div>`
    : "";
  return `<!doctype html><style>body{margin:0;overflow:hidden}main{position:relative;width:1920px;height:1080px;overflow:hidden}${styles}</style>
    <main data-composition-id="roam" data-width="1920" data-height="1080" data-duration="${duration}">${clips}${heading}</main>
    ${libraries}
    <script nonce="${nonce}">
      const tl = gsap.timeline({paused:true});
      tl.to({}, {duration:${duration}}, 0);
      document.querySelectorAll('img.roam-media').forEach(image => {
        tl.to(image, {scale:1.09, ease:'none', duration:Number(image.dataset.duration)}, Number(image.dataset.start));
      });
      window.__timelines = {roam:tl};
    </script>`;
}

function Playback({
  engine,
  shots,
  title,
  time,
  playing,
  onTime,
  onPlaying,
  onFailure,
  onRunning,
  onReady,
  onSeeking,
}: PreviewProps & { onFailure: (reason: string) => void }) {
  const hyper = useRef<HyperframesPlayer>(null);
  const remotion = useRef<PlayerRef>(null);
  const remotionStage = useRef<HTMLDivElement>(null);
  const reported = useRef<number | null>(null);
  const playingRef = useRef(playing);
  useLayoutEffect(() => {
    playingRef.current = playing;
  }, [playing]);
  const [ready, setReady] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const duration = totalFrames(shots) / fps;
  // Preview keys this instance by media and title; progress renders can pass fresh shot arrays.
  const [html] = useState(() =>
    engine === "HyperFrames" ? composition({ shots, title }) : "",
  );

  useLayoutEffect(() => {
    setReady(false);
    onReady(false);
    const player = hyper.current ?? remotion.current;
    const fail = () => {
      setReady(false);
      onReady(false);
      onFailure(tr("加载失败", "failed to load"));
    };
    if (!player) return fail();
    const timer = window.setTimeout(() => {
      setReady(false);
      onReady(false);
      onFailure(tr("初始化超时", "timed out during startup"));
    }, 10000);
    const ready = () => {
      window.clearTimeout(timer);
      setReady(true);
      onReady(true);
    };
    const stage = remotionStage.current;
    let doc: Document | null = null;
    const watchMedia = () => {
      doc = hyper.current?.iframeElement.contentDocument ?? null;
      doc?.addEventListener("error", fail, true);
      const media = doc?.querySelectorAll<HTMLImageElement | HTMLVideoElement>(
        ".roam-media",
      );
      if (
        media &&
        Array.from(media).some((el) =>
          "naturalWidth" in el ? el.complete && !el.naturalWidth : el.error,
        )
      )
        return fail();
      ready();
    };
    player.addEventListener("error", fail);
    if (player instanceof HyperframesPlayer) {
      if (player.ready) watchMedia();
      else player.addEventListener("ready", watchMedia, { once: true });
    } else {
      // A Remotion ref exists before the composition has loaded its first frame.
      stage?.addEventListener("load", ready, true);
      stage?.addEventListener("loadeddata", ready, true);
      stage?.addEventListener("error", fail, true);
      if (
        Array.from(
          stage?.querySelectorAll<HTMLImageElement | HTMLVideoElement>(
            "img, video",
          ) ?? [],
        ).some((media) =>
          media instanceof HTMLImageElement
            ? media.complete && media.naturalWidth > 0
            : media.readyState >= 2,
        )
      )
        ready();
    }
    return () => {
      window.clearTimeout(timer);
      player.removeEventListener("error", fail);
      if (player instanceof HyperframesPlayer)
        player.removeEventListener("ready", watchMedia);
      doc?.removeEventListener("error", fail, true);
      stage?.removeEventListener("load", ready, true);
      stage?.removeEventListener("loadeddata", ready, true);
      stage?.removeEventListener("error", fail, true);
      player.pause();
      if (player instanceof HyperframesPlayer) player.stopMedia();
    };
  }, [onFailure, onReady]);

  useLayoutEffect(() => {
    const player = hyper.current ?? remotion.current;
    if (!player || !playing) return;
    function report(t: number) {
      reported.current = t;
      onTime(t);
    }
    function end() {
      report(duration);
      onPlaying(false);
    }
    if (player instanceof HyperframesPlayer) {
      const update = () => {
        if (player.ready) report(player.currentTime);
      };
      player.addEventListener("timeupdate", update);
      player.addEventListener("ended", end);
      return () => {
        player.removeEventListener("timeupdate", update);
        player.removeEventListener("ended", end);
      };
    }
    const update: CallbackListener<"frameupdate"> = ({ detail }) =>
      report(detail.frame / fps);
    player.addEventListener("frameupdate", update);
    player.addEventListener("ended", end);
    return () => {
      player.removeEventListener("frameupdate", update);
      player.removeEventListener("ended", end);
    };
  }, [duration, playing, onTime, onPlaying]);

  useLayoutEffect(() => {
    const player = remotion.current;
    if (!player) return;
    const wait = () => setWaiting(true);
    const resume = () => setWaiting(false);
    player.addEventListener("waiting", wait);
    player.addEventListener("resume", resume);
    return () => {
      player.removeEventListener("waiting", wait);
      player.removeEventListener("resume", resume);
    };
  }, []);

  useLayoutEffect(() => {
    const player = hyper.current ?? remotion.current;
    if (!player || time === reported.current) return;
    reported.current = null;
    const frame = Math.max(
      0,
      Math.min(totalFrames(shots) - 1, Math.round(time * fps)),
    );
    const index = shotAt(shots, frame);
    const video = shots[index].video;
    // A replacement player can report its timeline position before the clip decodes.
    onSeeking(true);
    let finished = false;
    let raf = 0;
    const deadline = performance.now() + 10000;
    function waitForClip() {
      if (video) {
        const root = player instanceof HyperframesPlayer
          ? player.iframeElement.contentDocument
          : remotionStage.current;
        const clip = root?.querySelector<HTMLVideoElement>(`video#shot-${index}`);
        // The player's timeline owns frame position. A clip's first timestamp
        // can be nonzero, and short clips loop within their shot.
        if (!clip || clip.seeking || clip.readyState < 2) {
          if (performance.now() < deadline) raf = requestAnimationFrame(waitForClip);
          else onFailure(tr("视频定位超时", "timed out seeking video"));
          return;
        }
        // Let the decoded frame paint before the quote action becomes available.
        raf = requestAnimationFrame(() => onSeeking(false));
        return;
      }
      onSeeking(false);
    }
    const complete = () => {
      if (finished) return;
      finished = true;
      raf = requestAnimationFrame(waitForClip);
    };
    if (!(player instanceof HyperframesPlayer)) {
      const update: CallbackListener<'frameupdate'> = ({ detail }) => {
        if (Math.round(detail.frame) === frame) complete();
      };
      player.addEventListener('frameupdate', update);
      player.seekTo(frame);
      if (frame === 0 && player.getCurrentFrame() === 0) complete();
      return () => {
        finished = true;
        cancelAnimationFrame(raf);
        player.removeEventListener('frameupdate', update);
      };
    }
    const update = () => {
      if (Math.abs(player.currentTime - frame / fps) <= 1 / (2 * fps)) complete();
    };
    player.addEventListener('timeupdate', update);
    const seek = () => player.seek(frame / fps, { keepPlaying: playingRef.current });
    if (player.ready) seek();
    else player.addEventListener("ready", seek, { once: true });
    return () => {
      finished = true;
      cancelAnimationFrame(raf);
      player.removeEventListener("timeupdate", update);
      player.removeEventListener("ready", seek);
    };
  }, [duration, time, onSeeking, onFailure]);

  useLayoutEffect(() => {
    const player = hyper.current ?? remotion.current;
    if (!player) return;
    if (!ready) {
      onRunning(false);
      return;
    }
    const control = () => {
      if (playing) player.play();
      else player.pause();
    };
    if (!(player instanceof HyperframesPlayer) || player.ready) control();
    else player.addEventListener("ready", control, { once: true });
    return () => {
      if (player instanceof HyperframesPlayer)
        player.removeEventListener("ready", control);
      onRunning(false);
    };
  }, [playing, onRunning, ready]);
  useLayoutEffect(() => {
    onRunning(playing && ready && !waiting);
    return () => onRunning(false);
  }, [playing, ready, waiting, onRunning]);

  if (engine === "HyperFrames") {
    return createElement("hyperframes-player", {
      ref: hyper,
      srcdoc: html,
      style: fill,
      "audio-locked": "",
      "disable-click-to-play": "",
      "assets-loading-ui": "none",
      "shader-loading": "none",
    });
  }
  return (
    <div ref={remotionStage} style={fill}>
      <Player
        ref={remotion}
        component={Film}
        inputProps={{ shots, title }}
        style={fill}
        compositionWidth={1920}
        compositionHeight={1080}
        fps={fps}
        durationInFrames={totalFrames(shots)}
        controls={false}
        clickToPlay={false}
        doubleClickToFullscreen={false}
        spaceKeyToPlayOrPause={false}
        moveToBeginningWhenEnded={false}
      />
    </div>
  );
}

function Session(props: PreviewProps) {
  const [failure, setFailure] = useState("");
  const { onPlaying, onFallback, shots, time, engine } = props;
  useLayoutEffect(() => onFallback(Boolean(failure)), [failure, onFallback]);
  useLayoutEffect(() => () => onFallback(false), [onFallback]);
  useLayoutEffect(() => {
    if (!failure) return;
    props.onReady(false);
    // A pending seek masks the parent's play request.
    onPlaying(false);
  }, [failure, props.onReady, onPlaying]);
  if (!failure) return <Playback {...props} onFailure={setFailure} />;
  const shot = shots[shotAt(shots, Math.round(time * fps))];
  const style = { ...fill, objectFit: "contain" } as const;
  return (
    <div style={{ position: "relative", height: "100%" }}>
      {shot.video ? (
        <video src={shot.url} muted playsInline style={style} />
      ) : (
        <img src={shot.url} alt={shot.title} style={style} />
      )}
      <div
        role="alert"
        style={{
          position: "absolute",
          inset: "auto 0 0",
          padding: 8,
          background: "#000d",
          color: "white",
          fontSize: 13,
        }}
      >
        {engine} {failure} {tr("· 已暂停，仅显示原始素材，非渲染结果。可切换引擎或", "· Paused. Showing source media only. Switch engines or")}{" "}
        <button onClick={() => setFailure("")}>{tr("重试", "Retry")}</button>
      </div>
    </div>
  );
}

export default function Preview(props: PreviewProps) {
  const { shots, engine } = props;
  const title = props.title?.trim();
  // Compare URLs directly: a serialized React key duplicates all inline media.
  const [media, setMedia] = useState({ shots, revision: 0 });
  if (
    shots !== media.shots &&
    (shots.length !== media.shots.length ||
      shots.some(
        ({ url, video }, i) =>
          url !== media.shots[i].url || video !== media.shots[i].video,
      ))
  ) {
    setMedia({ shots, revision: media.revision + 1 });
  }
  if (!shots.length) return null;
  return (
    <Session
      key={`${engine}:${media.revision}:${title ?? ""}`}
      {...props}
      title={title}
    />
  );
}
