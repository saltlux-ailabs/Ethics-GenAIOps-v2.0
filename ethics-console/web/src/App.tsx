// 경로. LUXIA 셸 경로(/playground/model-leaderboard/...)로 옮길 때는 basename만 바꾼다
import type { ReactNode } from "react";
import { createBrowserRouter, Navigate, RouterProvider, useLocation } from "react-router";
import { useSession } from "./auth/session.tsx";
import { Loading } from "./components/common.tsx";
import { Shell } from "./components/Shell.tsx";
import { ComingSoon } from "./pages/ComingSoon.tsx";
import { EvaluationDetailPage, EvaluationHistoryPage } from "./pages/EvaluationHistory.tsx";
import { EvaluationRequestPage } from "./pages/EvaluationRequest.tsx";
import { LeaderboardPage } from "./pages/Leaderboard.tsx";
import { LoginPage } from "./pages/Login.tsx";
import { ReportPage } from "./pages/Report.tsx";
import { ResultSubmissionPage } from "./pages/ResultSubmission.tsx";

function RequireLogin({ children }: { children: ReactNode }) {
  const { me, loading } = useSession();
  const location = useLocation();
  if (loading) return <div className="login"><Loading label="로그인 확인 중" /></div>;
  if (!me) return <Navigate to="/login" replace state={{ from: location.pathname }} />;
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
      { path: "history/:id", element: <EvaluationDetailPage /> },
      { path: "report/:id", element: <ReportPage /> },
      { path: "submission", element: <ResultSubmissionPage /> },
      { path: "playground", element: <ComingSoon page="playground" /> },
      { path: "data-bias", element: <ComingSoon page="data-bias" /> },
      { path: "*", element: <Navigate to="/leaderboard" replace /> },
    ],
  },
]);

export function App() {
  return <RouterProvider router={router} />;
}
