import { words } from "./locale";
import { useEffect, useRef, useState } from "react";
import { X, FolderOpen } from "lucide-react";
import { load, jobKey } from "./project";

function request<T>(
  signal: AbortSignal,
  key?: string,
  scope?: string,
  output = false,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    const cancel = () => {
      clearTimeout(timer);
      port1.postMessage("cancel");
      port1.close();
      reject(Error(words.cancelled));
    };
    signal.throwIfAborted();
    signal.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      port1.postMessage("cancel");
      port1.close();
      reject(Error(words.readTimeout));
    }, 61000);
    port1.onmessage = ({ data }) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      port1.close();
      if (data.error) reject(Error(data.error));
      else resolve(data.data);
    };
    window.parent.postMessage(
      { type: "pi-video:jobs", key, scope, output },
      location.origin,
      [port2],
    );
  });
}
export type Output = { name: string; scope: string };

export function OutputReview({
  target,
  close,
}: {
  target: Output;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const player = useRef<HTMLVideoElement>(null);
  const [src, setSrc] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const modal = dialog.current!;
    modal.showModal();
    let url = "";
    request<File>(signal, target.name, target.scope, true)
      .then((file) => {
        if (signal.aborted) return;
        url = URL.createObjectURL(file);
        setSrc(url);
      })
      .catch((e) => {
        if (!signal.aborted) setError(e.message);
      });
    const pause = (e: MessageEvent) => {
      if (
        e.origin === location.origin &&
        e.source === window.parent &&
        e.data?.type === "pi-video:pause"
      )
        player.current?.pause();
    };
    window.addEventListener("message", pause);
    return () => {
      controller.abort();
      window.removeEventListener("message", pause);
      if (url) URL.revokeObjectURL(url);
    };
  }, [target]);
  return (
    <dialog
      className="outputReview"
      ref={dialog}
      onClose={close}
      onKeyDown={(e) => e.stopPropagation()}
      aria-label={words.renderedVideo}
    >
      <header>
        <strong>{words.renderedVideo}</strong>
        <span title={target.name}>{target.name}</span>
        <button aria-label={words.closeVideo} onClick={() => dialog.current?.close()}>
          <X size={18} />
        </button>
      </header>
      {error ? (
        <p role="alert">{error}</p>
      ) : src ? (
        <video
          controls
          playsInline
          ref={player}
          src={src}
          onError={() => setError(words.codecError)}
        />
      ) : (
        <p role="status">{words.loadingVideo}</p>
      )}
      <footer>{words.originalRender}</footer>
    </dialog>
  );
}

type Job = {
  key: string;
  single: boolean;
  outputOnly: boolean;
  modified: number;
};
export function Jobs({
  disabled,
  current,
  drafts,
  open,
  review,
}: {
  review: (target: Output) => void;
  disabled: boolean;
  current: string;
  drafts: Awaited<ReturnType<typeof load>>["drafts"];
  open: (session: Awaited<ReturnType<typeof load>>) => void;
}) {
  const [keys, setKeys] = useState<string[] | null>(null);
  const [confirmation, confirm] = useState<{
    key: string;
    remove: () => Promise<void>;
  } | null>(null);
  async function manage(target?: string) {
    setBusy(true);
    setStatus("");
    try {
      if (!target) setKeys(await drafts.draftKeys());
      else if (confirmation?.key === target) {
        await confirmation.remove();
        setKeys((old) => old?.filter((k) => k !== target) ?? null);
        confirm(null);
        setStatus(words.draftDeleted);
      } else
        confirm({ key: target, remove: await drafts.prepareDelete(target) });
    } catch (e) {
      confirm(null);
      setStatus((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const pending = useRef<AbortController | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [path, setPath] = useState("");
  const [scope, setScope] = useState("");
  const [jobs, setJobs] = useState<Job[]>([]);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  async function show() {
    const controller = (pending.current = new AbortController());
    dialog.current?.showModal();
    setBusy(true);
    setStatus(words.readingFolder);
    setKeys(null);
    confirm(null);
    setJobs([]);
    setScope("");
    setPath("");
    try {
      const {
        scope,
        jobs: list,
        partial,
      } = await request<{
        scope: string;
        jobs: Job[];
        partial: boolean;
      }>(controller.signal);
      setScope(scope);
      setJobs(list);
      setStatus(
        partial
          ? words.partialJobs
          : list.length
            ? ""
            : words.noJobs,
      );
    } catch (e) {
      setStatus((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function output(key: string) {
    dialog.current?.close();
    review({ name: key, scope });
  }
  async function select(key: string) {
    setBusy(true);
    const controller = (pending.current = new AbortController());
    setStatus(words.opening);
    try {
      const session = await load(
        key,
        scope,
        () => request<File[]>(controller.signal, key, scope),
        controller.signal,
      );
      dialog.current?.close();
      open(session);
    } catch (e) {
      setBusy(false);
      setStatus((e as Error).message);
    }
  }
  return (
    <>
      <button
        aria-label={words.openJobs}
        title={words.openJobs}
        disabled={disabled || busy}
        onClick={show}
      >
        <FolderOpen size={16} />
        {words.jobs}
      </button>
      <dialog
        className="jobs"
        onKeyDown={(e) => e.stopPropagation()}
        ref={dialog}
        aria-label={words.generationJobs}
        onCancel={() => pending.current?.abort()}
      >
        <div>
          <strong>{words.generationJobs}</strong>
          <button
            aria-label={words.closeJobs}
            onClick={() => {
              pending.current?.abort();
              dialog.current?.close();
            }}
          >
            <X size={16} />
          </button>
        </div>
        {keys ? (
          <>
            <button
              disabled={busy}
              onClick={() => {
                setKeys(null);
                confirm(null);
                setStatus("");
              }}
            >
              {words.backToJobs}
            </button>
            <p>
              {words.deleteHint}
            </p>
            {!keys.length && !status && <p>{words.noDrafts}</p>}
            {status && <p role="status">{status}</p>}
            {keys.map((key) => {
              const [source, name] = JSON.parse(key);
              const [machine, folder] = JSON.parse(source);
              return (
                <div className="draftRow" key={key}>
                  <span>
                    {name}
                    <small>
                      {folder} · {machine.slice(0, 8)}
                    </small>
                  </span>
                  {key === current ? (
                    <small>{words.current}</small>
                  ) : confirmation?.key === key ? (
                    <>
                      <button disabled={busy} onClick={() => confirm(null)}>
                        {words.cancel}
                      </button>
                      <button
                        className="deleteDraft"
                        disabled={busy}
                        onClick={() => manage(key)}
                      >
                        {words.confirmDelete}
                      </button>
                    </>
                  ) : (
                    <button
                      disabled={busy}
                      aria-label={words.deleteDraft(name)}
                      onClick={() => manage(key)}
                    >
                      {words.delete}
                    </button>
                  )}
                </div>
              );
            })}
          </>
        ) : (
          <>
            <p>{words.switchWarning}</p>
            <button disabled={busy} onClick={() => manage()}>
              {words.manageDrafts}
            </button>
            {current && (
              <button disabled={busy} onClick={() => select("")}>
                {words.workspaceDraft}
              </button>
            )}
            {scope && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!busy && path && jobKey(scope, path) !== current)
                    void select(path);
                }}
              >
                <input
                  aria-label={words.jobPath}
                  placeholder={words.jobPathHint}
                  maxLength={512}
                  value={path}
                  onChange={(e) => setPath(e.target.value)}
                />
                <button
                  type="submit"
                  disabled={!path || busy || jobKey(scope, path) === current}
                >
                  {words.open}
                </button>
                <button
                  type="button"
                  disabled={!path || busy}
                  onClick={() => output(path)}
                >
                  {words.render}
                </button>
              </form>
            )}
            {status && <p role="status">{status}</p>}
            {jobs.map((j) => (
              <div className="jobRow" key={j.key}>
                <button
                  disabled={busy || current === jobKey(scope, j.key)}
                  onClick={() => (j.outputOnly ? output(j.key) : select(j.key))}
                >
                  <span title={j.key}>{j.key.split("/").at(-1)}</span>
                  <small>
                    {current === jobKey(scope, j.key)
                      ? words.current
                      : j.outputOnly
                        ? words.composition
                        : j.single
                          ? words.clip
                          : words.storyboard}{" "}
                    · {new Date(j.modified).toLocaleDateString()}
                  </small>
                </button>
                <button
                  disabled={busy}
                  aria-label={words.viewJobRender(j.key)}
                  onClick={() => output(j.key)}
                >
                  {words.render}
                </button>
              </div>
            ))}
          </>
        )}
      </dialog>
    </>
  );
}
