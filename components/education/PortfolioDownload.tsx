"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { Portfolio } from "@/lib/education/portfolio";
import { educationApi, EducationApiError } from "./useEducation";

type Target = { learnerCode: string; recordId?: string; label?: string };

export default function PortfolioDownload({ disabled, ...target }: Target & { disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className={`edu-button${target.recordId ? " secondary" : ""}`}
      aria-haspopup="dialog" disabled={disabled} onClick={() => setOpen(true)}
      aria-label={target.label ? `下载${target.label}` : undefined}>
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4" />
      </svg>
      {target.recordId ? (target.label ? "下载" : "下载本次回答") : "下载全部学习档案"}
    </button>
    {open && <PortfolioDialog {...target} onDismiss={() => setOpen(false)} />}
  </>;
}

function PortfolioDialog({ learnerCode, recordId, label, onDismiss }: Target & { onDismiss: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [mode, setMode] = useState<Portfolio["mode"]>("answers");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [file, setFile] = useState<{ url: string; name: string }>();
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => {
    if (!file) return;
    return () => URL.revokeObjectURL(file.url);
  }, [file]);

  async function download() {
    if (busy) return;
    setBusy(true);
    setError("");
    setFile(undefined);
    try {
      const query = new URLSearchParams({ view: "portfolio", mode });
      if (recordId) query.set("record", recordId);
      const [data, { portfolioDocx, portfolioFilename }] = await Promise.all([
        educationApi<Portfolio>(`?${query}`),
        import("@/lib/education/portfolio-docx"),
      ]);
      if (data.learnerCode !== learnerCode || data.mode !== mode || !data.records?.length) {
        setError("账号或课程版本已变化，请刷新学习记录后再下载。");
        return;
      }
      const blob = await portfolioDocx(data);
      if (!dialog.current?.open) return;
      const name = portfolioFilename(data, Boolean(recordId));
      const url = URL.createObjectURL(blob);
      setFile({ url, name });
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
    } catch (reason) {
      setError(reason instanceof EducationApiError ? reason.message : "未能生成文件，请检查网络或重新登录后再试。");
    } finally {
      setBusy(false);
    }
  }

  return <dialog className="edu-portfolio" ref={dialog} aria-labelledby={titleId}
    onCancel={onDismiss} onClose={event => { if (!event.currentTarget.open) onDismiss(); }}>
    <h2 id={titleId}>{recordId ? "下载本次学习记录" : "下载全部学习档案"}</h2>
    <p>{label || (recordId ? "仅包含本次作答。" : "各次活动合并成一个 Word 文件，旧版和重做记录分开列出。")}</p>
    <fieldset disabled={busy}>
      <legend>选择文件内容</legend>
      {(["answers", "full"] as const).map(value =>
        <label key={value} className={mode === value ? "chosen" : ""}>
          <input type="radio" name="portfolio-mode" checked={mode === value}
            onChange={() => { setMode(value); setError(""); setFile(undefined); }} />
          <span><strong>{value === "answers" ? "个人回答版" : "完整学习档案版"}</strong>
            <small>{value === "answers" ? "原题、已提交的回答、提交时间和用时" : "包含个人回答版，另附已查看的提示、答疑对话和教师反馈"}</small>
          </span>
        </label>)}
    </fieldset>
    <p className="edu-caption">仅下载自己的记录，不含草稿。文件可用 Word 或 WPS 打开，在公共设备上请妥善保管。</p>
    {error && <p role="alert">{error}</p>}
    {file && <p role="status">文件已生成。如未自动保存，请<a href={file.url} download={file.name}>点此下载</a>。</p>}
    <div className="edu-actions">
      <button className="edu-button secondary" type="button" onClick={() => dialog.current?.close()}>{file ? "完成" : "取消"}</button>
      <button className="edu-button" type="button" onClick={download} disabled={busy}>{busy ? "正在生成…" : "下载 Word"}</button>
    </div>
  </dialog>;
}
