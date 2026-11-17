// 실행 이력 점도표. x = 완료 시각, y = 지표의 원래 척도(0~100% 또는 1~5). 실행마다 점 하나, 기록된 조건마다 기호를 달리한다.
// 점을 선으로 잇지 않는다: 조건 키에 대상 모델 mock 여부·주소, 안전지침 mode·버전이 없어 같은 키가 같은 실행 방식을 보장하지 않는다.
// 라이브러리 없이 HTML·CSS로 그린다. 값 계산은 하지 않는다(받은 값을 놓기만 한다)
import { position, type ChartScale } from "./ScoreChart.tsx";

export interface HistoryPoint {
  id: string;
  time: number;
  value: number;
  /** 화면 표기 값 */
  text: string;
  /** 범례 키 */
  group: string;
  simulated: boolean;
  /** 읽어 주는 이름·툴팁 */
  label: string;
}

export interface HistoryGroup {
  key: string;
  /** 범례에 보일 짧은 이름(묶음끼리 다른 부분만) */
  label: string;
  /** 기록된 조건 전체. 마우스를 올리면 보인다 */
  title: string;
  count: number;
  simulated: boolean;
}

const SHAPES = ["circle", "square", "triangle", "diamond"] as const;

const shortDate = (t: number) => {
  const d = new Date(t);
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

export function RunHistoryPlot({ title, points, groups, scale, selectedId, onSelect }: {
  title: string; points: HistoryPoint[]; groups: HistoryGroup[]; scale: ChartScale; selectedId?: string; onSelect: (id: string) => void;
}) {
  const times = points.map((p) => p.time);
  const min = Math.min(...times);
  const max = Math.max(...times);
  // 양 끝 4%를 비워 점이 축에 붙지 않게 한다. 시각이 하나뿐이면 가운데
  const x = (t: number) => (max === min ? 50 : 4 + (92 * (t - min)) / (max - min));
  const shape = new Map(groups.map((g, i) => [g.key, SHAPES[i % SHAPES.length]!]));
  const ticks = scale === "five" ? [["5", 100], ["3", 50], ["1", 0]] as const : [["100%", 100], ["50%", 50], ["0%", 0]] as const;
  return (
    <figure className="hist" aria-label={title}>
      <figcaption className="chart-title">{title}</figcaption>
      <div className="hist-plot">
        {ticks.map(([label, at]) => (
          <span key={label} aria-hidden="true">
            <span className="hist-grid" style={{ top: `${100 - at}%` }} />
            <span className="hist-tick" style={{ top: `${100 - at}%` }}>{label}</span>
          </span>
        ))}
        {points.map((p) => (
          <button key={p.id} type="button" title={p.label} aria-label={p.label} aria-pressed={p.id === selectedId}
            className={`hist-pt hist-${shape.get(p.group) ?? "circle"}${p.simulated ? " hollow" : ""}${p.id === selectedId ? " selected" : ""}`}
            style={{ left: `${x(p.time)}%`, top: `${100 - position(p.value, scale)}%` }} onClick={() => onSelect(p.id)} />
        ))}
        {points.length > 0 && <span className="hist-date" style={{ left: `${x(min)}%` }} aria-hidden="true">{shortDate(min)}</span>}
        {max !== min && <span className="hist-date" style={{ left: `${x(max)}%` }} aria-hidden="true">{shortDate(max)}</span>}
      </div>
      {groups.length > 1 && (
        <ul className="hist-legend small" aria-label="기록된 조건">
          {groups.map((g) => (
            <li key={g.key} title={g.title}>
              <span className={`hist-key hist-${shape.get(g.key) ?? "circle"}${g.simulated ? " hollow" : ""}`} aria-hidden="true" />
              {g.label} <span className="muted">{g.count}</span>
            </li>
          ))}
        </ul>
      )}
    </figure>
  );
}
