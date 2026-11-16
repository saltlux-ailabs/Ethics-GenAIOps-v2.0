// Evaluation History 안의 두 보기: 평가 실행 목록과 연동 점검 결과
import { Link } from "react-router";

export function HistoryTabs({ active }: { active: "runs" | "checks" }) {
  return (
    <nav className="lb-seg history-tabs" aria-label="이력 보기">
      <Link to="/history" aria-current={active === "runs" ? "page" : undefined}>실행 목록</Link>
      <Link to="/history/checks" aria-current={active === "checks" ? "page" : undefined}>연동 점검</Link>
    </nav>
  );
}
