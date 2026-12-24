import { useEffect, useState } from "react";
import { BACKGROUND_CONTEXT, defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { appView, MonitoringIcon, useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import { messages } from "./messages.ts";
import { StudioBridge, videoStudioPlugin } from "./plugin.ts";
import { html, mount } from "./studio-bundle.js";

const read = [] as const;

function VideoStudioApp() {
  const hold = useHeld(StudioBridge, {}, read);
  const { t } = useMessages(messages);
  const [boot, setBoot] = useState<Record<string, unknown> | null>(null);
  const [err, setErr] = useState("");

  useEffect(() => {
    if (hold.kind !== "ready") return;
    let cancelled = false;
    hold.held.plain
      .getBoot({}, BACKGROUND_CONTEXT)
      .then((raw) => {
        if (!cancelled) setBoot(JSON.parse(raw) as Record<string, unknown>);
      })
      .catch((e: unknown) => {
        if (!cancelled) setErr(e instanceof Error ? e.message : String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [hold.kind]);

  if (hold.kind === "failed") return <p style={{ padding: 24 }}>{hold.error}</p>;
  if (hold.kind !== "ready") {
    return (
      <p style={{ padding: 24 }}>
        {hold.kind === "loading" ? t("loading") : t("ownerOnly")}
      </p>
    );
  }
  if (err) return <p style={{ padding: 24 }}>{err}</p>;
  if (!boot) return <p style={{ padding: 24 }}>{t("loading")}</p>;

  return (
    <iframe
      title={t("title")}
      srcDoc={html}
      style={{ width: "100%", height: "100%", border: 0, display: "block", background: "#f3f3ef" }}
      onLoad={(event) => {
        const win = event.currentTarget.contentWindow;
        if (!win) return;
        mount(
          win,
          boot,
          async (path: string, init?: RequestInit) => {
            const curGen = String(
              (win as unknown as { __PI_STUDIO_BOOT__?: { gen?: number } }).__PI_STUDIO_BOOT__
                ?.gen ??
                boot.gen ??
                '',
            );
            const raw = await hold.held.plain.request(
              {
                path: String(path),
                method: String(init?.method ?? 'GET'),
                body: typeof init?.body === 'string' ? init.body : '',
                expectedGen: curGen,
              },
              BACKGROUND_CONTEXT,
            );
            const parsed = JSON.parse(raw) as { status: number; body: string };
            return {
              ok: parsed.status >= 200 && parsed.status < 300,
              status: parsed.status,
              json: async () => JSON.parse(parsed.body || '{}'),
              text: async () => parsed.body || '',
            };
          },
          async (cwd: string) => {
            const raw = await hold.held.plain.setWorkspace({ cwd }, BACKGROUND_CONTEXT);
            const parsed = JSON.parse(raw) as {
              ok?: boolean;
              cwd?: string;
              cwdName?: string;
              projectTrusted?: boolean;
              gen?: number;
              error?: string;
            };
            if (parsed.ok) {
              const liveBoot = (
                win as unknown as { __PI_STUDIO_BOOT__?: Record<string, unknown> }
              ).__PI_STUDIO_BOOT__;
              if (liveBoot) {
                if (typeof parsed.projectTrusted === 'boolean') {
                  liveBoot.projectTrusted = parsed.projectTrusted;
                }
                if (typeof parsed.gen === 'number') liveBoot.gen = parsed.gen;
                if (parsed.cwd) liveBoot.cwd = parsed.cwd;
                if (parsed.cwdName) liveBoot.cwdName = parsed.cwdName;
              }
            }
            return parsed;
          },
        );
      }}
    />
  );
}

export default defineFacet((_host, self) => {
  self.contribute(Translations, messages.translations);
  appView(self, {
    id: videoStudioPlugin.app("studio"),
    title: messages.message("title"),
    icon: MonitoringIcon,
    component: VideoStudioApp,
  });
});
