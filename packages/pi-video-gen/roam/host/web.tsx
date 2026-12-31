import { switchesPage } from "@earendil-works/pi-roam/v1/web/harness";
import { useEffect, useRef, useState } from "react";
import {
  BACKGROUND_CONTEXT,
  sessionOf,
  until,
  type WorkspaceId,
  defineFacet,
  Translations,
  withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import {
  CheckRow,
  appView,
  MonitoringIcon,
  useHeld,
  useHost,
  useMessages,
  type AppProps,
} from "@earendil-works/pi-roam/v1/web";
import {
  composerPart,
  SessionParts,
  sidePart,
  useSessionSide,
  type ComposerButtonProps,
  type SidePartProps,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { Files, FolderListing } from "@earendil-works/pi-roam/v1/files";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
  useConversationLocation,
  useNearestDefaults,
} from "@earendil-works/pi-roam/v1/web/sessions";
import type { Location } from "@earendil-works/pi-roam/v1/harness";
import { clips, listJobs, renderedVideo, ShotIntegrityError } from "./jobs.ts";
import { VideoPane } from "./contract.web.ts";
import { Editor, studio, Tools, names } from "./plugin.ts";
const messages = studio.messages({
  en: {
    language: "en",
    note: "Use the generation provider on the session machine. Charges may apply.",
    hidden: "Generation is disabled here.",
    settings: "Models, settings and diagnostics",
    generate: "Generate videos",
    capabilities: "Model capabilities",
    render: "Render shots",
    compose: "Compose videos",
    title: "Video Studio",
    preview: "Video preview",
  },
  "zh-Hans": {
    language: "zh",
    note: "使用会话机器配置的生成服务，可能产生费用。",
    hidden: "此处已禁用生成。",
    settings: "模型、设置和诊断",
    generate: "生成视频",
    capabilities: "模型能力",
    render: "渲染分镜",
    compose: "合成视频",
    title: "视频工作台",
    preview: "视频预览",
  },
});
const read = [] as const;
// Multiple conversations can stay mounted. Never insert into a different draft.
const drafts = new Map<string, Pick<ComposerButtonProps, "insert" | "focus">>();
function PreviewButton({ where, insert, focus }: ComposerButtonProps) {
  const side = useSessionSide();
  const { t } = useMessages(messages);
  const key =
    side && where.session && where.conversation
      ? JSON.stringify([side.area, where.session, where.conversation])
      : null;
  useEffect(() => {
    if (!key) return;
    const draft = { insert, focus };
    drafts.set(key, draft);
    return () => {
      if (drafts.get(key) === draft) drafts.delete(key);
    };
  }, [key, insert, focus]);
  if (!side || !key) return null;
  return (
    <button
      type="button"
      aria-label={t("preview")}
      title={t("preview")}
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: 28,
        height: 28,
        border: 0,
        background: "transparent",
        color: "inherit",
        cursor: "pointer",
      }}
      onClick={() => side.open(VideoPane)}
    >
      <svg
        aria-hidden="true"
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
      >
        <rect x="2" y="4" width="20" height="16" rx="3" />
        <path d="M10 9v6l5-3z" fill="currentColor" strokeLinejoin="round" />
      </svg>
    </button>
  );
}
function Studio({ path }: AppProps) {
  const last = path.at(-1);
  if (!last) return <EditorFrame workspace={undefined} />;
  return last.kind === SessionWorkspace.name ? (
    <SessionFrame key={last.workspace} workspace={last.workspace} />
  ) : (
    <ProjectFrame key={last.workspace} workspace={last.workspace} />
  );
}
function ProjectFrame({ workspace }: { workspace: WorkspaceId }) {
  const defaults = useNearestDefaults(workspace);
  const loc = defaults.kind === "ready" ? defaults.defaults?.location : null;
  return <EditorFrame workspace={workspace} place={loc?.kind === "folder" ? loc.location : null} />;
}
function SessionFrame({ workspace }: { workspace: WorkspaceId }) {
  const loc = useConversationLocation(sessionOf(workspace), undefined);
  return <EditorFrame workspace={workspace} place={loc.kind === "ready" ? loc.chosen : null} />;
}
function VideoPreview({ session, conversation }: SidePartProps<undefined>) {
  const side = useSessionSide();
  const key = JSON.stringify([side?.area, session, conversation]);
  const loc = useConversationLocation(session, conversation);
  return (
    <EditorFrame
      key={key}
      workspace={session}
      draftKey={key}
      place={loc.kind === "ready" ? loc.chosen : null}
    />
  );
}
async function readFolders(
  host: ReturnType<typeof useHost>,
  workspace: WorkspaceId,
  machine: Location["machine"],
  path: string,
  ctx: typeof BACKGROUND_CONTEXT,
) {
  const listing = await host.get(
    FolderListing,
    {
      workspace,
      machine,
      path,
      folders: true,
      hidden: false,
      screen: crypto.randomUUID(),
    },
    ctx,
  );
  try {
    const watch = await listing.entries.watch(ctx);
    try {
      const state = await until(listing.status, (s) => s.kind !== "reading", ctx);
      if (state.kind !== "read") throw Error("Folder unavailable");
      return watch.value;
    } finally {
      await watch.stop();
    }
  } finally {
    listing.release();
  }
}
function EditorFrame({
  workspace,
  draftKey,
  place,
}: {
  workspace: WorkspaceId | undefined;
  draftKey?: string;
  place?: Location | null;
}) {
  const host = useHost();
  const { t } = useMessages(messages);
  // Keep an open editor and its unsaved changes intact until the user reopens it.
  const [english] = useState(() => t("language") === "en");
  const source = useHeld(
    Files,
    workspace && place ? { workspace, machine: place.machine } : undefined,
    read,
  );
  const files = source.kind === "ready" ? source.held.plain : null;
  const held = useHeld(Editor, {}, read);
  const [url, setUrl] = useState("");
  const ref = useRef<HTMLIFrameElement>(null);
  const api = held.kind === "ready" ? held.held.plain : null;
  useEffect(() => {
    setUrl("");
    if (!api) return;
    const controller = new AbortController();
    api.open({}, withAbortSignal(controller.signal, BACKGROUND_CONTEXT)).then(
      (value) => {
        if (!controller.signal.aborted)
          setUrl(value + "#" + encodeURIComponent(workspace ?? "home") + (english ? "&en" : "") + (draftKey ? "&pane" : ""));
      },
      () => {
        if (!controller.signal.aborted) setUrl("error");
      },
    );
    return () => controller.abort();
  }, [api, workspace, draftKey, english]);
  useEffect(() => {
    const controller = new AbortController();
    let busy = false;
    const receive = async (event: MessageEvent) => {
      if (
        event.origin !== location.origin ||
        !ref.current ||
        event.source !== ref.current.contentWindow ||
        event.data?.type !== "pi-video:jobs"
      )
        return;
      const port = event.ports[0];
      if (!port) return;
      if (!files || !place || !workspace || busy) {
        port.postMessage({
          error: busy ? (english ? "Loading jobs…" : "正在读取任务") : (english ? "Open a project or session with a working folder." : "请在有工作目录的项目或会话中打开"),
        });
        port.close();
        return;
      }
      busy = true;
      const cancel = new AbortController();
      port.onmessage = () => cancel.abort();
      try {
        const signal = AbortSignal.any([
          controller.signal,
          cancel.signal,
          AbortSignal.timeout(60000),
        ]);
        const ctx = withAbortSignal(signal, BACKGROUND_CONTEXT);
        const key = event.data.key;
        const scope = JSON.stringify([place.machine, place.folder]);
        if (typeof key === "string" && event.data.scope !== scope) throw Error("Workspace changed");
        const data =
          typeof key === "string"
            ? await (event.data.output === true ? renderedVideo : clips)(files, place.folder, key, ctx)
            : {
                scope,
                ...(await listJobs(files, place.folder, ctx, (path) =>
                  readFolders(host, workspace, place.machine, path, ctx),
                )),
              };
        signal.throwIfAborted();
        port.postMessage({ data });
      } catch (error) {
        port.postMessage({
          error:
            error instanceof ShotIntegrityError
              ? english ? error.english : error.message
              : (english ? "Cannot read the job. Check file permissions, shot count and media sizes." : "无法读取任务，请检查文件权限、镜头数量和素材大小"),
        });
      } finally {
        busy = false;
        port.close();
      }
    };
    window.addEventListener("message", receive);
    return () => {
      controller.abort();
      window.removeEventListener("message", receive);
    };
  }, [host, workspace, files, place?.folder, place?.machine, url, english]);
  useEffect(() => {
    const frame = ref.current;
    if (!frame) return;
    const pause = () =>
      frame.contentWindow?.postMessage({ type: "pi-video:pause" }, location.origin);
    const observer = new IntersectionObserver((entries) => {
      if (!entries.at(-1)?.isIntersecting) pause();
    });
    observer.observe(frame);
    const visibility = () => {
      if (document.hidden) pause();
    };
    const quote = (event: MessageEvent) => {
      if (
        !draftKey ||
        event.origin !== location.origin ||
        !frame?.contentWindow ||
        event.source !== frame.contentWindow ||
        !["pi-video:quote", "pi-video:node"].includes(event.data?.type)
      )
        return;
      const draft = drafts.get(draftKey);
      if (!draft) return;
      if (event.data.type === "pi-video:node") {
        const { text } = event.data;
        if (typeof text !== "string" || !text.trim() || text.length > 480) return;
        draft.insert(`【${english ? "Canvas" : "画布"} · ${text.replace(/[\r\n【】]/g, " ")}】`);
        draft.focus();
        return;
      }
      const { shot, take, frame: number, jobName = "" } = event.data;
      if (
        typeof jobName !== "string" ||
        jobName.length > 512 ||
        ![shot, take, number].every((n) => Number.isSafeInteger(n) && n >= 1) ||
        shot > 12 ||
        take > 12 ||
        number > 12 * 3600 * 30
      )
        return;
      const name = jobName.replace(/[^\p{L}\p{N}._/-]/gu, "_");
      const label = name.length > 64 ? name.slice(0, 18) + "…" + name.slice(-45) : name;
      const task = label ? `${english ? "Job" : "任务"} ${label} · ` : "";
      const time = ((number - 1) / 30).toFixed(3);
      draft.insert(
        english ? `【Video · ${task}Shot ${shot} · V${take} · Frame ${number} · ${label ? "Preview " : ""}${time}s】` : `【视频 · ${task}镜头 ${shot} · V${take} · 第 ${number} 帧 · ${label ? "预览时间 " : ""}${time}s】`,
      );
      draft.focus();
    };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("message", quote);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("message", quote);
    };
  }, [url, draftKey, english]);
  if (held.kind === "loading") return <p>{english ? "Loading Video Studio…" : "正在加载视频工作台…"}</p>;
  if (!api) return <p>{english ? "Open Video Studio as the Roam owner." : "请使用 Roam 所有者账号打开视频工作台。"}</p>;
  if (url === "error") return <p>{english ? "Could not load Video Studio. Reopen it to retry." : "无法加载视频工作台，请重新打开。"}</p>;
  return url ? (
    <iframe
      ref={ref}
      title={t(draftKey ? "preview" : "title")}
      src={url}
      allowFullScreen
      style={{
        display: "block",
        width: "100%",
        height: "100%",
        border: 0,
        ...(draftKey && { flex: "1 1 0", minHeight: 0, minWidth: 0 }),
      }}
    />
  ) : null;
}
export default defineFacet((_host, self) => {
  self.contribute(Translations, messages.translations);
  switchesPage(self, Tools, {
    title: messages.message("title"),
    icon: MonitoringIcon,
    makeRow: CheckRow,
    note: messages.message("note"),
    hiddenLine: messages.message("hidden"),
    switches: names,
    labels: {
      video_gen: { label: messages.message("settings") },
      video_generate: { label: messages.message("generate") },
      video_capabilities: { label: messages.message("capabilities") },
      video_compose: { label: messages.message("compose") },
      video_render: { label: messages.message("render") },
    },
  });
  self.contribute(SessionParts, [
    sidePart({
      token: VideoPane,
      title: messages.message("preview"),
      icon: MonitoringIcon,
      component: VideoPreview,
      placement: "beside",
      tabs: "one",
      keepMounted: true,
    }),
  ]);
  composerPart(self, {
    slot: "controls",
    part: studio.id("preview-button"),
    component: PreviewButton,
  });
  appView(self, {
    id: studio.app("studio"),
    title: messages.message("title"),
    icon: MonitoringIcon,
    component: Studio,
  });
});
