// 경로. LUXIA 셸 경로(/playground/model-leaderboard/...)로 옮길 때는 basename만 바꾼다
import type { ReactNode } from "react";
import { createBrowserRouter, Navigate, RouterProvider, useLocation } from "react-router";
import { useSession } from "./auth/session.tsx";
import { Loading } from "./components/common.tsx";
import { Shell } from "./components/Shell.tsx";
import { EvaluationDetailPage, EvaluationHistoryPage, EvaluationRunsPage } from "./pages/EvaluationHistory.tsx";
import { EvaluationRequestPage } from "./pages/EvaluationRequest.tsx";
import { LeaderboardPage } from "./pages/Leaderboard.tsx";
import { LoginPage } from "./pages/Login.tsx";
import { ChecksPage } from "./pages/Checks.tsx";
import { ModelScoreHistoryPage } from "./pages/ModelScoreHistory.tsx";
import { ReportPage } from "./pages/Report.tsx";
import { RunComparisonPage } from "./pages/RunComparison.tsx";

function RequireLogin({ children }: { children: ReactNode }) {
  const { me, loading } = useSession();
  const location = useLocation();
  if (loading) return <div className="login"><Loading label="로그인 확인 중" /></div>;
  if (!me) return <Navigate to="/login" replace state={{ from: location.pathname + location.search + location.hash }} />;
  return children;
}

const router = createBrowserRouter([
  { path: "/login", element: <LoginPage /> },
  {
    element: <RequireLogin><Shell /></RequireLogin>,
    children: [
      { index: true, element: <Navigate to="/leaderboard" replace /> },
      { path: "leaderboard", element: <LeaderboardPage /> },
      { path: "request", element: <EvaluationRequestPage /> },
      { path: "history", element: <EvaluationHistoryPage /> },
      { path: "history/runs", element: <EvaluationRunsPage /> },
      { path: "history/model", element: <ModelScoreHistoryPage /> },
      { path: "history/checks", element: <ChecksPage /> },
      { path: "history/compare", element: <RunComparisonPage /> },
      { path: "history/:id", element: <EvaluationDetailPage /> },
      { path: "report/:id", element: <ReportPage /> },
      { path: "*", element: <Navigate to="/leaderboard" replace /> },
    ],
  },
]);

export function App() {
  return <RouterProvider router={router} />;
}
