// 서버 API는 있지만 화면은 다음 순서에서 만드는 메뉴
import { PageHead } from "../components/common.tsx";

const PLANNED: Record<string, { title: string; desc: string; api: string }> = {
  submission: { title: "Result Submission", desc: "결과 JSON·데이터 카드 제출, 서버 검증 결과 표시, 승인·반려 (ETH-07, P0)", api: "/api/results" },
  playground: { title: "Ethics Playground", desc: "안전한 응답 생성 비교 / 개인 판단 예측 체험 (ETH-05, P1)", api: "엔진 /ethics/playground/compare (콘솔 서버 경로 미작성)" },
  "data-bias": { title: "Data Bias Check", desc: "데이터셋 업로드 사전 검증, 편향 진단 실행·결과 (ETH-06, P1)", api: "/api/dataops" },
};

export function ComingSoon({ page }: { page: keyof typeof PLANNED }) {
  const info = PLANNED[page]!;
  return (
    <div className="coming">
      <PageHead title={info.title} desc={info.desc} />
      <div className="empty box soft">
        <b>화면 준비 중</b>
        <span>단계 3에서 ETH-01~04 다음 순서로 만듭니다.</span>
        <span className="small">서버 경로: <span className="mono">{info.api}</span></span>
      </div>
    </div>
  );
}
