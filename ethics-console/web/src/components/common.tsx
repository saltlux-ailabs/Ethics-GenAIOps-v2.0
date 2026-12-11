// 공통 표시 요소: 결과 유형 배지, 불러오기·오류·빈 상태, 화면 머리글과 설명 모달
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ApiError } from "../api/client.ts";
import type { EthicsV3 } from "../api/types.ts";
import { mockFlags } from "../lib/leaderboard.ts";

/** 결과 유형 배지. 출처 1개에 내부·mock일 때만 하나씩 더한다 (mock 판정·모델은 합쳐서 표시). flagsOnly면 기본값인 플랫폼 평가는 적지 않는다 */
export function TypeBadges({ row, flagsOnly = false }: { row: EthicsV3; flagsOnly?: boolean }) {
  const { mockJudge, mockModel } = mockFlags(row);
  const verification = row.verification === "rescored" ? " · 재채점" : row.verification === "self_reported" ? " · 자가보고" : "";
  return (
    <span className="badges">
      {row.source_type === "imported"
        ? <span className="badge b-imp">결과등록형{verification}</span>
        : !flagsOnly && <span className="badge b-plat">플랫폼 평가</span>}
      {row.visibility === "internal" && <span className="badge b-int">내부</span>}
      {row.example && <span className="badge b-ex" title="화면 확인용 더미 값입니다. 실제 평가 결과가 아닙니다">예시</span>}
      {!row.example && (mockJudge || mockModel) && (
        <span className="badge b-ex" title={`${[mockModel && "대상 모델", mockJudge && "판정기"].filter(Boolean).join("·")}가 mock입니다. 실제 평가 점수가 아닙니다`}>
          {mockJudge && mockModel ? "mock" : mockJudge ? "mock 판정" : "mock 모델"}
        </span>
      )}
    </span>
  );
}

export function VisibilityBadge({ visibility }: { visibility: string | null | undefined }) {
  return visibility === "internal" ? <span className="badge b-int">내부</span> : <span className="badge b-ok">공개</span>;
}

const STATUS_LABELS: Record<string, [string, string]> = {
  queued: ["대기", "b-mute"],
  running: ["실행 중", "b-plat"],
  paused: ["일시정지", "b-mute"],
  completed: ["완료", "b-ok"],
  failed: ["실패", "b-bad"],
  cancelled: ["중단", "b-mute"],
  pending_review: ["검토 대기", "b-imp"],
  approved: ["승인", "b-ok"],
  rejected: ["반려", "b-bad"],
};

export function StatusBadge({ status }: { status: string }) {
  const [label, cls] = STATUS_LABELS[status] ?? [status, "b-mute"];
  return <span className={`badge ${cls}`}>{label}</span>;
}

export function Loading({ label = "불러오는 중" }: { label?: string }) {
  return <div className="state-line" role="status"><span className="spinner" aria-hidden="true" />{label}</div>;
}

export function ErrorBox({ error, title }: { error: unknown; title?: string }) {
  const apiError = error instanceof ApiError ? error : null;
  const details = apiError && Array.isArray(apiError.details) ? apiError.details as { loc?: unknown[]; msg?: string }[] : null;
  return (
    <div className="alert" role="alert">
      <b>{title ?? "요청을 처리하지 못했습니다"}</b> · {error instanceof Error ? error.message : String(error)}
      {details && (
        <ul className="err-detail">
          {details.slice(0, 8).map((d, i) => <li key={i}>{Array.isArray(d.loc) ? d.loc.slice(1).join(".") : ""} {d.msg}</li>)}
        </ul>
      )}
      {apiError?.requestId && <div className="small">요청 ID <span className="mono">{apiError.requestId}</span></div>}
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="empty box soft"><b>{title}</b>{children}</div>;
}

export function InfoButton({ title, children, label, className = "info-btn" }: {
  title: string;
  children: ReactNode;
  label?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const content = useRef<HTMLDivElement>(null);
  const [sections, setSections] = useState<{ label: string; target: HTMLElement }[]>([]);
  const [activeSection, setActiveSection] = useState(0);
  useEffect(() => {
    if (open) {
      dialog.current?.showModal();
      setSections(Array.from(content.current?.querySelectorAll<HTMLElement>("h3") ?? [])
        .filter((heading) => {
          const outerSection = heading.closest("section")?.parentElement?.closest("section");
          return !heading.closest("details") && (!outerSection || !content.current?.contains(outerSection));
        })
        .map((target) => ({ label: target.textContent ?? "", target })));
      setActiveSection(0);
    }
  }, [open]);
  return (
    <>
      <button type="button" className={className} aria-label={label ? undefined : `${title} 설명`} aria-haspopup="dialog" onClick={() => setOpen(true)}>
        {label ?? (
          <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
            <circle cx="9" cy="9" r="7.25" /><path d="M9 8.25v4.25" /><path d="M9 5.5v.01" />
          </svg>
        )}
      </button>
      {open && (
        <dialog ref={dialog} className={`modal info-modal${sections.length >= 4 ? " info-modal-wide" : ""}`} aria-labelledby={titleId} onClose={() => setOpen(false)}
          onClick={(e) => { if (e.target === dialog.current) dialog.current.close(); }}>
          <div className="modal-body info-modal-body">
            <div className="modal-head">
              <h2 className="h2" id={titleId}>{title}</h2>
              <button type="button" className="btn plain sm" onClick={() => dialog.current?.close()}>닫기</button>
            </div>
            <div className="info-layout">
              {sections.length >= 4 && <nav className="info-toc" aria-label={`${title} 목차`}>
                <span>바로 찾기</span>
                {sections.map((section, index) => <button type="button" key={`${index}-${section.label}`}
                  aria-current={activeSection === index ? "location" : undefined}
                  onClick={() => { setActiveSection(index); section.target.scrollIntoView({ block: "start", behavior: "instant" }); }}>
                  {section.label}
                </button>)}
              </nav>}
              <div ref={content} className="info-content">{children}</div>
            </div>
          </div>
        </dialog>
      )}
    </>
  );
}

export function PageHead({ title, desc, action, info, inlineInfo = false }: {
  title: string;
  desc?: ReactNode;
  action?: ReactNode;
  info?: ReactNode;
  inlineInfo?: boolean;
}) {
  const infoButton = info && <InfoButton title={title}>{info}</InfoButton>;
  return (
    <div className="head">
      <div>
        <div className="row"><h1 className="h1">{title}</h1>{inlineInfo && infoButton}</div>
        {desc && <p>{desc}</p>}
      </div>
      {(action || (!inlineInfo && infoButton)) && <div className="row">{action}{!inlineInfo && infoButton}</div>}
    </div>
  );
}
