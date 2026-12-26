import { useRef, useState } from "react";
import { X, FolderOpen } from "lucide-react";
import { load, jobKey } from "./project";

function request<T>(
  signal: AbortSignal,
  key?: string,
  scope?: string,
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
      { type: "pi-video:jobs", key, scope },
      location.origin,
      [port2],
    );
  });
}
type Job = { key: string; single: boolean; modified: number };
export function Jobs({
  disabled,
  current,
  drafts,
  open,
}: {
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
              </form>
            )}
            {status && <p role="status">{status}</p>}
            {jobs.map((j) => (
              <button
                key={j.key}
                disabled={busy || current === jobKey(scope, j.key)}
                onClick={() => select(j.key)}
              >
                <span title={j.key}>{j.key.split("/").at(-1)}</span>
                <small>
                  {current === jobKey(scope, j.key)
                    ? "当前"
                    : j.single
                      ? "单镜"
                      : "分镜"}{" "}
                  · {new Date(j.modified).toLocaleDateString()}
                </small>
              </button>
            ))}
          </>
        )}
      </dialog>
    </>
  );
}
