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
  open,
}: {
  disabled: boolean;
  current: string;
  open: (session: Awaited<ReturnType<typeof load>>) => void;
}) {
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
        <p>任务单独保存。切换会丢失未保存的编辑。</p>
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
      </dialog>
    </>
  );
}
