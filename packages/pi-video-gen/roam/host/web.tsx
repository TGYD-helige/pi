import { useEffect, useRef, useState } from "react";
import {
  BACKGROUND_CONTEXT,
  defineFacet,
  Translations,
  withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import {
  appView,
  MonitoringIcon,
  useHeld,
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
import { VideoPane } from "./contract.web.ts";
import { Editor, studio } from "./plugin.ts";
const messages = studio.messages({
  en: { title: "Video Studio", preview: "Video preview" },
  "zh-Hans": { title: "视频工作台", preview: "视频预览" },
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
  const workspace = path.at(-1)?.workspace ?? "home";
  return <EditorFrame key={workspace} workspace={workspace} />;
}
function VideoPreview({ session, conversation }: SidePartProps<undefined>) {
  const side = useSessionSide();
  const key = JSON.stringify([side?.area, session, conversation]);
  return <EditorFrame key={key} workspace={session} draftKey={key} />;
}
function EditorFrame({
  workspace,
  draftKey,
}: {
  workspace: string;
  draftKey?: string;
}) {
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
          setUrl(
            value +
              "#" +
              encodeURIComponent(workspace) +
              (draftKey ? "&pane" : ""),
          );
      },
      () => {
        if (!controller.signal.aborted) setUrl("error");
      },
    );
    return () => controller.abort();
  }, [api, workspace, draftKey]);
  useEffect(() => {
    const frame = ref.current;
    if (!frame) return;
    const pause = () =>
      frame.contentWindow?.postMessage(
        { type: "pi-video:pause" },
        location.origin,
      );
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
        draft.insert(`【画布 · ${text.replace(/[\r\n【】]/g, " ")}】`);
        draft.focus();
        return;
      }
      const { shot, take, frame: number } = event.data;
      if (
        ![shot, take, number].every((n) => Number.isSafeInteger(n) && n >= 1) ||
        shot > 12 ||
        take > 12 ||
        number > 1440
      )
        return;
      draft.insert(
        `【视频 · 镜头 ${shot} · V${take} · 第 ${number} 帧 · ${((number - 1) / 30).toFixed(3)}s】`,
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
  }, [url, draftKey]);
  if (held.kind === "loading") return <p>正在加载视频工作台…</p>;
  if (!api) return <p>请使用 Roam 所有者账号打开视频工作台。</p>;
  if (url === "error") return <p>无法加载视频工作台，请重新打开。</p>;
  return url ? (
    <iframe
      ref={ref}
      title={draftKey ? "视频预览" : "视频工作台"}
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
