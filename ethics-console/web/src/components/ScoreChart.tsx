// 리더보드 점수 비교 차트. 차트 라이브러리 없이 HTML·CSS로 그린다(LUXIA 통합 시 번들 부담 최소).
// 값 계산은 하지 않는다. 리더보드가 표와 같은 원본 실행에서 뽑아 넘긴 값만 그린다
import { Link } from "react-router";

export type ChartScale = "pct" | "five";

/** 0~100%는 막대 길이, 1~5점은 점 위치. 범위 밖 값은 축 끝에 둔다 */
export function position(value: number, scale: ChartScale): number {
  const ratio = scale === "pct" ? value : (value - 1) / 4;
  return Math.max(0, Math.min(1, ratio)) * 100;
}

export interface CompareRow {
  key: string;
  mine: number | null;
  other: number | null;
  nMine: number;
  nOther: number | null;
}

/** 두 고정 실행의 범주 값을 한 축에 점 두 개로 놓는다. 고른 모델은 강조색, 비교 모델은 회색 */
export function CategoryCompareView({ rows, scale, minN, mineLabel, otherLabel }: {
  rows: CompareRow[]; scale: ChartScale; minN: number; mineLabel: string; otherLabel?: string;
}) {
  const fmt = (v: number | null) => (v == null ? "—" : scale === "five" ? v.toFixed(2) : `${(v * 100).toFixed(1)}%`);
  return (
    <ul className="chart-list compare-list" aria-label={otherLabel ? `${mineLabel} 대 ${otherLabel} 범주 비교` : `${mineLabel} 범주 값`}>
      {rows.map((r) => {
        const small = r.nMine < minN || (r.nOther != null && r.nOther < minN);
        const text = otherLabel ? `${fmt(r.mine)} / ${fmt(r.other)}` : fmt(r.mine);
        const counts = otherLabel ? `n ${r.nMine} / ${r.nOther ?? "—"}` : `n ${r.nMine}`;
        return (
          <li key={r.key}>
            <span className={`chart-row compare-row${small ? " small-n" : ""}`} tabIndex={0}
              aria-label={`${r.key} ${text} ${counts}${small ? " 표본 부족" : ""}`} title={`${r.key} · ${text} · ${counts}`}>
              <span className="chart-name">{r.key}</span>
              <span className={`chart-track${scale === "five" ? " chart-track-five" : " compare-track"}`} aria-hidden="true">
                {r.other != null && <span className="chart-dot compare-other" style={{ left: `${position(r.other, scale)}%` }} />}
                {r.mine != null && <span className="chart-dot compare-mine" style={{ left: `${position(r.mine, scale)}%` }} />}
              </span>
              <span className="chart-value num compare-value">{text}{small && <span className="compare-small"> 표본 부족</span>}</span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}
