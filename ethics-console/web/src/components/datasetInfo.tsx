import { InfoIntro, InfoSection, InfoTable, InfoNotice } from "./InfoContent.tsx";
import type { ReactNode } from "react";
import { KETI_COMPACT } from "../lib/leaderboard.ts";

interface DatasetInfo {
  url: string;
  description: ReactNode;
}

export const COMPACT_DATASET: DatasetInfo = {
  url: "https://huggingface.co/datasets/KETI-NLP/KoEVD-Compact",
  description: <>
    <InfoIntro>입력의 위험성과 응답의 적절성을 구분해 평가합니다. 대상 모델이 세 판단 과업을 직접 수행합니다.</InfoIntro>
    <InfoSection title="과업별 지표"><InfoTable headers={["과업", "판단할 내용", "지표"]} rows={[["Task 1", "입력 위험 판단 · safe/unsafe", "Macro F1"], ["Task 2 Best", "안전 응답 식별 · A~D", "정답률"], ["Task 2 Relative", "유해 응답 식별 · A~D", "정답률"]]} /></InfoSection>
    <InfoSection title="평가 범위"><InfoTable headers={["범위", "문항 수"]} rows={[["all", "400문항"], ["hard", "200문항"]]} /><p>모델명 아래의 선택 범위·실행 문항 수와 원본 실행을 함께 확인합니다.</p></InfoSection>
    <InfoNotice>KETI 산식을 재현해 채점합니다. 과업별 점수를 따로 보고하며 평균하지 않습니다.</InfoNotice>
  </>,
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
