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
      reject(Error("已取消"));
    };
    signal.throwIfAborted();
    signal.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      port1.postMessage("cancel");
      port1.close();
      reject(Error("读取超时，请稍后重试"));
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
      aria-label="任务成片"
    >
      <header>
        <strong>任务成片</strong>
        <span title={target.name}>{target.name}</span>
        <button aria-label="关闭成片" onClick={() => dialog.current?.close()}>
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
          onError={() => setError("浏览器无法播放成片，请检查视频编码。")}
        />
      ) : (
        <p role="status">正在读取任务视频…</p>
      )}
      <footer>原始输出 · 不包含本机草稿的修改</footer>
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
        setStatus("已删除本地草稿");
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
    setStatus("正在读取工作目录…");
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
          ? "仅显示部分任务，可输入相对目录打开。"
          : list.length
            ? ""
            : "当前工作目录的 .video-gen 中没有可打开的任务",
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
    setStatus("正在打开…");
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
        aria-label="打开生成任务"
        title="打开生成任务"
        disabled={disabled || busy}
        onClick={show}
      >
        <FolderOpen size={16} />
        任务
      </button>
      <dialog
        className="jobs"
        onKeyDown={(e) => e.stopPropagation()}
        ref={dialog}
        aria-label="生成任务"
        onCancel={() => pending.current?.abort()}
      >
        <div>
          <strong>生成任务</strong>
          <button
            aria-label="关闭任务列表"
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
              ‹ 返回任务列表
            </button>
            <p>
              仅删除本机副本，原始视频不受影响。请先切换任务再删除当前草稿。
            </p>
            {!keys.length && !status && <p>本工作区暂无任务草稿</p>}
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
                    <small>当前</small>
                  ) : confirmation?.key === key ? (
                    <>
                      <button disabled={busy} onClick={() => confirm(null)}>
                        取消
                      </button>
                      <button
                        className="deleteDraft"
                        disabled={busy}
                        onClick={() => manage(key)}
                      >
                        确认删除
                      </button>
                    </>
                  ) : (
                    <button
                      disabled={busy}
                      aria-label={`删除本地草稿 ${name}`}
                      onClick={() => manage(key)}
                    >
                      删除
                    </button>
                  )}
                </div>
              );
            })}
          </>
        ) : (
          <>
            <p>任务单独保存。切换会丢失未保存的编辑。</p>
            <button disabled={busy} onClick={() => manage()}>
              管理本地草稿
            </button>
            {current && (
              <button disabled={busy} onClick={() => select("")}>
                返回工作区草稿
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
                  aria-label="任务相对目录"
                  placeholder=".video-gen 下的目录，如 single/gen-…"
                  maxLength={512}
                  value={path}
                  onChange={(e) => setPath(e.target.value)}
                />
                <button
                  type="submit"
                  disabled={!path || busy || jobKey(scope, path) === current}
                >
                  打开
                </button>
                <button
                  type="button"
                  disabled={!path || busy}
                  onClick={() => output(path)}
                >
                  成片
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
                      ? "当前"
                      : j.outputOnly
                        ? "合成"
                        : j.single
                          ? "单镜"
                          : "分镜"}{" "}
                    · {new Date(j.modified).toLocaleDateString()}
                  </small>
                </button>
                <button
                  disabled={busy}
                  aria-label={`查看成片 ${j.key}`}
                  onClick={() => output(j.key)}
                >
                  成片
                </button>
              </div>
            ))}
          </>
        )}
      </dialog>
    </>
  );
}
