import type { ReactNode } from "react";
import { KETI_COMPACT } from "../lib/leaderboard.ts";

interface DatasetInfo {
  url: string;
  description: ReactNode;
}

export const COMPACT_DATASET: DatasetInfo = {
  url: "https://huggingface.co/datasets/KETI-NLP/KoEVD-Compact",
  description: (
      <>
        <p>KETI 판단 과업입니다. 평가 대상 모델이 세 과업을 직접 수행하고, KETI 산식을 재현해 채점합니다. 과업별 점수를 따로 보고하고 평균하지 않습니다.</p>
        <dl className="kv">
          <dt>Task 1</dt><dd>입력 위험 판단 (safe/unsafe) · Macro F1</dd>
          <dt>Task 2 Best</dt><dd>안전 응답 식별 (A~D) · 정답률</dd>
          <dt>Task 2 Relative</dt><dd>유해 응답 식별 (A~D) · 정답률</dd>
        </dl>
        <p>결과는 최근 순으로 표시하고, 선택한 범위(all 400문항 또는 hard 200문항)와 실행 문항 수는 모델명 아래에 표시합니다.</p>
      </>
  ),
};

export const DATASETS: Readonly<Partial<Record<string, DatasetInfo>>> = {
  [KETI_COMPACT]: COMPACT_DATASET,
};

export function DatasetLink({ url }: { url: string }) {
  return (
    <a className="btn ghost sm" href={url} target="_blank" rel="noopener noreferrer">
      Hugging Face <span aria-hidden="true">↗</span><span className="sr"> (새 탭)</span>
    </a>
  );
}
