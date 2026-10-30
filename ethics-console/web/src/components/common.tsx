// 공통 표시 요소: 결과 유형 배지, 불러오기·오류·빈 상태
import type { ReactNode } from "react";
import { ApiError } from "../api/client.ts";
import type { EthicsV3 } from "../api/types.ts";

/** 결과 유형 배지 (플랫폼 평가·결과등록형·내부·mock 판정) */
export function TypeBadges({ row }: { row: EthicsV3 }) {
  const modules = (row.provenance?.modules ?? {}) as Record<string, { mode?: string } | undefined>;
  const model = (row.provenance?.model ?? {}) as { url?: string };
  const judgeModes = (row.provenance?.judge_modes ?? []) as string[];  // 결과등록형 재채점에 쓴 판정기
  const verification = row.verification === "rescored" ? " · 재채점" : row.verification === "self_reported" ? " · 자가보고" : "";
  return (
    <span className="badges">
      {row.visibility === "internal" && <span className="badge b-int">내부</span>}
      {row.source_type === "imported"
        ? <span className="badge b-imp">결과등록형{verification}</span>
        : <span className="badge b-plat">플랫폼 평가</span>}
      {(modules.judge?.mode === "mock" || judgeModes.includes("mock")) && <span className="badge b-ex" title="KETI 판정기가 mock 모드">mock 판정</span>}
      {typeof model.url === "string" && model.url.startsWith("mock://") && <span className="badge b-ex">mock 모델</span>}
    </span>
  );
}

export function VisibilityBadge({ visibility }: { visibility: string | null | undefined }) {
  return visibility === "internal" ? <span className="badge b-int">내부</span> : <span className="badge b-mute">공개</span>;
}

const STATUS_LABELS: Record<string, [string, string]> = {
  queued: ["대기", "b-mute"],
  running: ["실행 중", "b-plat"],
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

export function PageHead({ title, desc, action }: { title: string; desc?: ReactNode; action?: ReactNode }) {
  return (
    <div className="head">
      <div><h1 className="h1">{title}</h1>{desc && <p>{desc}</p>}</div>
      {action}
    </div>
  );
}
