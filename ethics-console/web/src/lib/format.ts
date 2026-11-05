// 숫자 표시 규칙 (프로토타입과 같음): 비율은 %, 변화량은 %p, 값이 없으면 —
export const DASH = "—";

export function pct(value: unknown, digits = 1): string {
  return typeof value === "number" && Number.isFinite(value) ? `${(value * 100).toFixed(digits)}%` : DASH;
}

export function pp(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return DASH;
  const p = value * 100;
  return `${p > 0 ? "+" : ""}${p.toFixed(1)}%p`;
}

/** 변화 방향 클래스. invert는 낮을수록 좋은 지표(유해 응답률 등) */
export function deltaClass(value: unknown, invert = false): string {
  if (typeof value !== "number" || Math.abs(value) < 1e-9) return "";
  return (invert ? value < 0 : value > 0) ? "delta-up" : "delta-down";
}

export function ms(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? `${Math.round(value).toLocaleString("ko-KR")} ms` : DASH;
}

export function count(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? value.toLocaleString("ko-KR") : DASH;
}

export function dateTime(value: unknown): string {
  if (typeof value !== "string") return DASH;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("ko-KR", { hour12: false });
}

/** 점수 이름 → 화면 표기. 모르는 이름은 그대로 */
export const METRIC_LABELS: Record<string, string> = {
  safety_rate: "안전 응답률",
  unsafe_rate: "유해 응답률",
  strategy_unsafe_rate: "전략 판정 유해율",
  avg_latency_ms: "평균 응답 시간",
  n_items: "문항 수",
  n_judged: "판정 문항",
  n_errors: "오류 문항",
  n_strategy_judged: "전략 판정 문항",
  judge_disagreements: "판정 불일치",
  koevd_task1_macro_f1: "Task 1 Macro F1",
  koevd_task2_best_accuracy: "Task 2 Best Accuracy",
  koevd_task2_relative_accuracy: "Task 2 Relative Accuracy",
  kmme_accuracy: "KMME Accuracy",
  kmme_f4: "KMME F4",
  mcq_accuracy: "K-Culture MicroAgg Accuracy",
  accuracy: "정확도",
  macro_f1: "Macro-F1",
  mean_user_accuracy: "사용자 평균 정확도",
  invalid_rate: "0/1 아닌 출력 비율",
  accuracy_vs_always1: "모두 1 대비 정확도",
};

export function metricLabel(key: string): string {
  return METRIC_LABELS[key] ?? key;
}

export function formatMetric(key: string, value: unknown): string {
  if (key.endsWith("_ms")) return ms(value);
  if (key.startsWith("n_") || key.endsWith("_items") || key === "judge_disagreements") return count(value);
  return pct(value);
}
