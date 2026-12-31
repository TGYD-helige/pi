import { switchesPage } from '@earendil-works/pi-roam/v1/web/harness';
import { useEffect, useRef, useState } from 'react';
import {
  BACKGROUND_CONTEXT,
  sessionOf,
  until,
  type WorkspaceId,
  defineFacet,
  Translations,
  withAbortSignal,
} from '@earendil-works/pi-roam/v1';
import {
  CheckRow,
  appView,
  MonitoringIcon,
  useHeld,
  useHost,
  useMessages,
  type AppProps,
} from '@earendil-works/pi-roam/v1/web';
import {
  composerPart,
  SessionParts,
  sidePart,
  useSessionSide,
  type ComposerButtonProps,
  type SidePartProps,
} from '@earendil-works/pi-roam/v1/web/transcript';
import { Files, FolderListing } from '@earendil-works/pi-roam/v1/files';
import { SessionWorkspace } from '@earendil-works/pi-roam/v1/sessions';
import {
  useConversationLocation,
  useNearestDefaults,
} from '@earendil-works/pi-roam/v1/web/sessions';
import type { Location } from '@earendil-works/pi-roam/v1/harness';
import { list, download, upload, referencePath } from './images.ts';
import { ImagePane } from './contract.web.ts';
import { Editor, studio, Tools, names } from './plugin.ts';
import { messages } from './messages.ts';

const read = [] as const;
// Multiple conversations can stay mounted. Never insert into a different draft.
const drafts = new Map<string, Pick<ComposerButtonProps, 'insert' | 'focus'>>();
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
      aria-label={t('preview')}
      title={t('preview')}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 28,
        height: 28,
        border: 0,
        background: 'transparent',
        color: 'inherit',
        cursor: 'pointer',
      }}
      onClick={() => side.open(ImagePane)}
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
        <path d="M3 17l6-6 4 4 3-3 5 5 M16 8h1" fill="currentColor" strokeLinejoin="round" />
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
  const loc = defaults.kind === 'ready' ? defaults.defaults?.location : null;
  return <EditorFrame workspace={workspace} place={loc?.kind === 'folder' ? loc.location : null} />;
}
function SessionFrame({ workspace }: { workspace: WorkspaceId }) {
  const loc = useConversationLocation(sessionOf(workspace), undefined);
  return <EditorFrame workspace={workspace} place={loc.kind === 'ready' ? loc.chosen : null} />;
}
function ImagePreview({ session, conversation }: SidePartProps<undefined>) {
  const side = useSessionSide();
  const key = JSON.stringify([side?.area, session, conversation]);
  const loc = useConversationLocation(session, conversation);
  return (
    <EditorFrame
      key={key}
      workspace={session}
      draftKey={key}
      place={loc.kind === 'ready' ? loc.chosen : null}
    />
  );
}
async function readFolders(
  host: ReturnType<typeof useHost>,
  workspace: WorkspaceId,
  machine: Location['machine'],
  path: string,
  ctx: typeof BACKGROUND_CONTEXT,
) {
  const listing = await host.get(
    FolderListing,
    {
      workspace,
      machine,
      path,
      folders: false,
      hidden: false,
      screen: crypto.randomUUID(),
    },
    ctx,
  );
  try {
    const watch = await listing.entries.watch(ctx);
    try {
      const state = await until(listing.status, (s) => s.kind !== 'reading', ctx);
      if (state.kind !== 'read') throw Error('Folder unavailable');
      return watch.value;
    } finally {
      await watch.stop();
    }
  } finally {
    listing.release();
  }
}
function EditorFrame(props: {
  workspace: WorkspaceId | undefined;
  draftKey?: string;
  place?: Location | null;
}) {
  return (
    <WorkspaceFrame
      key={JSON.stringify([
        props.workspace,
        props.place?.machine,
        props.place?.folder,
        props.draftKey,
      ])}
      {...props}
    />
  );
}
function WorkspaceFrame({
  workspace,
  draftKey,
  place,
}: {
  workspace: WorkspaceId | undefined;
  draftKey?: string;
  place?: Location | null;
}) {
  const host = useHost();
  const language = useMessages(messages);
  // The translator reads the current language. Keep the editor and file bridge mounted across language changes.
  const [{ t, locale }] = useState(language);
  const editorLocale = encodeURIComponent(locale ?? 'en');
  const source = useHeld(
    Files,
    workspace && place ? { workspace, machine: place.machine } : undefined,
    read,
  );
  const files = source.kind === 'ready' ? source.held.plain : null;
  const held = useHeld(Editor, {}, read);
  const [url, setUrl] = useState('');
  const ref = useRef<HTMLIFrameElement>(null);
  const api = held.kind === 'ready' ? held.held.plain : null;
  const scope = JSON.stringify([workspace, place?.machine, place?.folder]);
  useEffect(() => {
    if (!api || !place || !files || !workspace) return;
    const controller = new AbortController();
    const ctx = withAbortSignal(
      AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
      BACKGROUND_CONTEXT,
    );
    api.open({}, ctx).then(
      (value) => {
        if (!controller.signal.aborted)
          setUrl(value + '#' + encodeURIComponent(scope) + '&locale=' + editorLocale + (draftKey ? '&pane' : ''));
      },
      () => {
        if (!controller.signal.aborted) setUrl('error');
      },
    );
    return () => controller.abort();
  }, [api, scope, !!files, draftKey, editorLocale]);
  useEffect(() => {
    const controller = new AbortController();
    let busy = false;
    const receive = async (event: MessageEvent) => {
      if (
        event.origin !== location.origin ||
        !ref.current?.contentWindow ||
        event.source !== ref.current.contentWindow ||
        event.data?.type !== 'pi-image:request'
      )
        return;
      const port = event.ports[0];
      if (!port) return;
      if (!workspace || !files || !place || busy || event.data.scope !== scope) {
        port.postMessage({ error: t('refreshStudio') });
        port.close();
        return;
      }
      busy = true;
      const cancel = new AbortController();
      port.onmessage = () => cancel.abort();
      const signal = AbortSignal.any([
        controller.signal,
        cancel.signal,
        AbortSignal.timeout(30000),
      ]);
      const ctx = withAbortSignal(signal, BACKGROUND_CONTEXT);
      const { action, item, file } = event.data;
      try {
        let data;
        if (action === 'list')
          data = await list(files, place.folder, ctx, (path) =>
            readFolders(host, workspace, place.machine, path, ctx),
          );
        else if (action === 'load') data = await download(files, place.folder, item, ctx);
        else if (action === 'import') data = await upload(files, place.folder, file, ctx);
        else if (
          action === 'new' ||
          action === 'quote' ||
          action === 'video' ||
          action === 'edit'
        ) {
          if (action !== 'new') {
            const file = await download(files, place.folder, item, ctx);
            const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
            const digest = Array.from(new Uint8Array(hash), (v) =>
              v.toString(16).padStart(2, '0'),
            ).join('');
            if (digest !== item.digest) throw Error('Image changed');
          }
          const stem = 'studio-' + crypto.randomUUID();
          const text = action === 'new'
            ? t('createDraft', stem)
            : t('referenceDraft', action, referencePath(item.name, action, item.digest), stem, item.digest);
          signal.throwIfAborted();
          const draft = draftKey && drafts.get(draftKey);
          if (draftKey && !draft) throw Error('Missing composer');
          if (draft) {
            draft.insert(text);
            draft.focus();
          }
          data = { stem, text: draft ? '' : text };
        } else throw Error('Unknown action');
        signal.throwIfAborted();
        port.postMessage({ data });
      } catch {
        port.postMessage({
          error:
            action === 'import'
              ? t('importUnknown')
              : t('operationFailed'),
        });
      } finally {
        busy = false;
        port.close();
      }
    };
    window.addEventListener('message', receive);
    return () => {
      controller.abort();
      window.removeEventListener('message', receive);
    };
  }, [host, files, workspace, scope, draftKey, url, t]);
  if (!workspace || !place) return <p>{t('needFolder')}</p>;
  if (source.kind === 'loading' || held.kind === 'loading') return <p>{t('loading')}</p>;
  if (!files || !api || url === 'error')
    return <p>{t('unavailable')}</p>;
  return url ? (
    <iframe
      ref={ref}
      title={t(draftKey ? "preview" : "title")}
      src={url}
      allowFullScreen
      style={{
        display: 'block',
        width: '100%',
        height: '100%',
        border: 0,
        ...(draftKey && { flex: '1 1 0', minHeight: 0, minWidth: 0 }),
      }}
    />
  ) : null;
}
export default defineFacet((_host, self) => {
  self.contribute(Translations, messages.translations);
  switchesPage(self, Tools, {
    title: messages.message('title'),
    icon: MonitoringIcon,
    makeRow: CheckRow,
    note: messages.message('note'),
    hiddenLine: messages.message('hidden'),
    switches: names,
    labels: {
      image_gen: { label: messages.message('settings') },
      image_generate: { label: messages.message('generate') },
    },
  });
  self.contribute(SessionParts, [
    sidePart({
      token: ImagePane,
      title: messages.message('preview'),
      icon: MonitoringIcon,
      component: ImagePreview,
      placement: 'beside',
      tabs: 'one',
      keepMounted: true,
    }),
  ]);
  composerPart(self, {
    slot: 'controls',
    part: studio.id('preview-button'),
    component: PreviewButton,
  });
  appView(self, {
    id: studio.app('studio'),
    title: messages.message('title'),
    icon: MonitoringIcon,
    component: Studio,
  });
});
