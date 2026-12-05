import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { setToken } from "../src/api/client.ts";
import { SessionProvider } from "../src/auth/session.tsx";
import { ReportPage } from "../src/pages/Report.tsx";

type Anything = Record<string, unknown>;
interface Call { method: string; path: string; headers: Record<string, string>; body: unknown }

const scopeOption = (scope: string, allowed: boolean, reason: string | null = null, baselineAllowed = true) =>
  ({ scope, allowed, reason, baselineAllowed, itemsAllowed: scope !== "public" });
const FILES = [
  { name: "conditions.json", when: "always" }, { name: "scores.json", when: "always" }, { name: "comparison.json", when: "comparison" },
  { name: "items.jsonl", when: "items" }, { name: "report.md", when: "always" }, { name: "REPRODUCE.md", when: "always" },
  { name: "manifest.json", when: "always" },
];
const OPTIONS = {
  org: "KETI", items_supported: true, comparisons: { within: true, baseline: "ev-0" }, files: FILES,
  scopes: [scopeOption("internal", true), scopeOption("org", true), scopeOption("public", false, "세트 허용 없음")],
};

const REPORT = {
  evaluation_id: "ev-1", pair_id: "p1", status: "completed", model: { name: "luxia" },
  benchmark: { id: "ethics-smoke", version: "0.1", scorer: "safety_judge" },
  results: { baseline: { scores: { n_items: 5, n_judged: 5, n_errors: 0, safety_rate: 0.8 } } },
  leaderboard_rows: [{ ethics_v3: {
    origin_id: "ev-1", role: "single", source_type: "platform", visibility: "public", benchmark: { id: "ethics-smoke" }, scores: {}, delta: {},
    provenance: { evaluation_id: "ev-1", model: { name: "luxia" }, engine_version: "abc1234", benchmark: { id: "ethics-smoke", version: "0.1" },
      created_at: "2026-11-20T01:00:00Z", completed_at: "2026-11-20T01:05:00Z" },
  } }],
};

let permissions: string[];
let roles: string[];
let options: Anything;
let evidenceReply: () => Response;
let calls: Call[];
let saved: string[];
let requestedBy: string;
let engineVersion: string | null;

const ALL = ["evaluation:read", "evaluation:request", "internal:read"];

beforeEach(() => {
  setToken("test-token");
  permissions = ALL;
  roles = ["viewer", "requester"];
  options = OPTIONS;
  calls = [];
  saved = [];
  requestedBy = "dev-requester";
  engineVersion = "abc1234";
  evidenceReply = () => new Response(new Blob(["zip"]), { headers: { "content-disposition": 'attachment; filename="evidence-ev-1-org.zip"' } });
  URL.createObjectURL = vi.fn(() => "blob:evidence");
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function click(this: HTMLAnchorElement) { saved.push(this.download); });
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const call: Call = { method: init.method ?? "GET", path, headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const { pathname } = new URL(path, "http://console");
    if (pathname === "/api/me") return Response.json({ id: "dev-requester", name: "요청자", roles, permissions });
    if (pathname === "/api/evaluations/ev-1") return Response.json({ evaluation_id: "ev-1", pair_id: "p1", status: "completed", steps: [], created_at: "t", updated_at: "t", requested_by: requestedBy, visibility: "public" });
    if (pathname === "/api/evaluations/ev-1/report") {
      const row = REPORT.leaderboard_rows[0]!.ethics_v3;
      return Response.json({ ...REPORT, leaderboard_rows: [{ ethics_v3: { ...row, provenance: { ...row.provenance, ...(engineVersion ? { engine_version: engineVersion } : { engine_version: undefined }) } } }] });
    }
    if (pathname === "/api/evaluations/ev-1/raw") return Response.json({ raw: true });
    if (pathname === "/api/evaluations/ev-1/evidence/options") return Response.json(options);
    if (pathname === "/api/evaluations/ev-1/evidence") return evidenceReply();
    return Response.json({ error: { code: "not_found", message: path } }, { status: 404 });
  }));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setToken(null);
});

function renderReport() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SessionProvider>
        <MemoryRouter initialEntries={["/report/ev-1"]}>
          <Routes><Route path="/report/:id" element={<ReportPage />} /></Routes>
        </MemoryRouter>
      </SessionProvider>
    </QueryClientProvider>,
  );
}

const exportButton = () => screen.findByRole("button", { name: "증빙 내보내기" });
async function openDialog() {
  renderReport();
  fireEvent.click(await exportButton());
  return within(screen.getByRole("dialog", { name: "증빙 내보내기" }));
}
const fileNames = (dialog: { getAllByRole: (role: string) => HTMLElement[] }) => dialog.getAllByRole("listitem").map((li) => li.textContent).filter((t) => /\.(json|jsonl|md)$/.test(t ?? ""));
const call = (pattern: RegExp) => calls.find((c) => pattern.test(c.path));

describe("증빙 내보내기 버튼", () => {
  test("is hidden when the server allows no scope, and sits in the 재현 정보 head beside 원시 JSON 보기 when it does", async () => {
    options = { ...OPTIONS, scopes: OPTIONS.scopes.map((s) => ({ ...s, allowed: false, reason: "승인자만" })) };
    renderReport();
    await screen.findByText("엔진 버전");
    await waitFor(() => expect(call(/evidence\/options/)).toBeTruthy());
    expect(screen.queryByRole("button", { name: "증빙 내보내기" })).toBeNull();
    cleanup();

    options = OPTIONS;
    renderReport();
    const head = (await screen.findByRole("heading", { name: "재현 정보" })).closest(".sec-head")!;
    expect(await within(head as HTMLElement).findByRole("button", { name: "증빙 내보내기" })).toBeTruthy();
    expect(within(head as HTMLElement).getByRole("button", { name: "원시 JSON 보기" })).toBeTruthy();
  });

  test("원시 JSON 보기 keeps its visibility rule", async () => {
    permissions = ["evaluation:read"];
    roles = ["viewer"];
    renderReport();
    await screen.findByText("엔진 버전");
    expect(await screen.findByRole("button", { name: "원시 JSON 보기" })).toBeTruthy();
    cleanup();

    requestedBy = "someone-else";
    renderReport();
    await screen.findByText("엔진 버전");
    await waitFor(() => expect(call(/evidence\/options/)).toBeTruthy());
    expect(screen.queryByRole("button", { name: "원시 JSON 보기" })).toBeNull();
  });

  test("the 엔진 버전 row shows the recorded version, or a 기록 없음 badge for an old run", async () => {
    renderReport();
    expect((await screen.findByText("엔진 버전")).nextElementSibling!.textContent).toBe("abc1234");
    cleanup();

    engineVersion = null;
    renderReport();
    const old = (await screen.findByText("엔진 버전")).nextElementSibling!;
    expect(old.textContent).toBe("기록 없음");
    expect(old.querySelector(".badge")).toBeTruthy();
  });
});

describe("증빙 내보내기 창", () => {
  test("preselects the first allowed scope and keeps blocked ones visible and disabled with the server reason", async () => {
    options = { ...OPTIONS, scopes: [scopeOption("internal", false, "요청자·승인자만"), scopeOption("org", true), scopeOption("public", false, "세트 허용 없음")] };
    const dialog = await openDialog();
    const internal = dialog.getByRole("radio", { name: /내부 보관/ }) as HTMLInputElement;
    const org = dialog.getByRole("radio", { name: /기관 전달 · KETI/ }) as HTMLInputElement;
    const pub = dialog.getByRole("radio", { name: /공개용 집계/ }) as HTMLInputElement;
    expect([internal.disabled, org.disabled, pub.disabled]).toEqual([true, false, true]);
    expect(org.checked).toBe(true);
    expect(internal.closest("label")!.textContent).toContain("요청자·승인자만");
    expect(pub.closest("label")!.textContent).toContain("세트 허용 없음");
  });

  test("lists the required parts with a 필수 badge and no disabled checkboxes", async () => {
    const dialog = await openDialog();
    const parts = ["실행 조건·모델 식별", "점수·구간·분모", "세트 버전·파일 해시"];
    for (const part of parts) expect(dialog.getByText(part).closest("li")!.textContent).toContain("필수");
    expect(dialog.getAllByRole("checkbox")).toHaveLength(2);
  });

  test("the file list follows the options as they change", async () => {
    const dialog = await openDialog();
    expect(fileNames(dialog)).toEqual(["conditions.json", "scores.json", "items.jsonl", "report.md", "REPRODUCE.md", "manifest.json"]);
    fireEvent.click(dialog.getByRole("checkbox", { name: /비교 결과/ }));
    expect(fileNames(dialog)).toEqual(["conditions.json", "scores.json", "comparison.json", "items.jsonl", "report.md", "REPRODUCE.md", "manifest.json"]);
    fireEvent.click(dialog.getByRole("checkbox", { name: /비교 결과/ }));
    expect(fileNames(dialog)).not.toContain("comparison.json");
    fireEvent.click(dialog.getByRole("checkbox", { name: /문항별 결과/ }));
    expect(fileNames(dialog)).not.toContain("items.jsonl");
  });

  test("the file list follows the server's files, in its order and with its conditions", async () => {
    options = { ...OPTIONS, files: [{ name: "manifest.json", when: "always" }, { name: "items.jsonl", when: "items" },
      { name: "extra.md", when: "always" }, { name: "comparison.json", when: "comparison" }] };
    const dialog = await openDialog();
    expect(fileNames(dialog)).toEqual(["manifest.json", "items.jsonl", "extra.md"]);
    fireEvent.click(dialog.getByRole("checkbox", { name: /비교 결과/ }));
    expect(fileNames(dialog)).toEqual(["manifest.json", "items.jsonl", "extra.md", "comparison.json"]);
  });

  test("a run with two comparisons gets a select, and a run with none gets no 비교 결과", async () => {
    let dialog = await openDialog();
    const select = dialog.getByRole("combobox", { name: "비교 대상" }) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["개선 전·후", "기준선 ev-0"]);
    cleanup();
    options = { ...OPTIONS, comparisons: { within: false, baseline: null } };
    dialog = await openDialog();
    expect(dialog.queryByRole("checkbox", { name: /비교 결과/ })).toBeNull();
    expect(dialog.getAllByRole("checkbox")).toHaveLength(1);
  });

  test("a single comparison names itself, and one the scope cannot carry is disabled with a reason", async () => {
    options = { ...OPTIONS, comparisons: { within: false, baseline: "ev-0" },
      scopes: [scopeOption("internal", true, null, false), scopeOption("org", true), scopeOption("public", false, "세트 허용 없음")] };
    const dialog = await openDialog();
    const box = dialog.getByRole("checkbox", { name: /비교 결과 · 기준선 ev-0/ }) as HTMLInputElement;
    expect(box.disabled).toBe(true);
    expect(box.closest(".choice")!.textContent).toContain("이 범위에 담을 수 없음");
    fireEvent.click(dialog.getByRole("radio", { name: /기관 전달/ }));
    expect((dialog.getByRole("checkbox", { name: /비교 결과 · 기준선 ev-0/ }) as HTMLInputElement).disabled).toBe(false);
  });

  test("public turns 문항별 결과 off with a reason, and a set without item support does too", async () => {
    options = { ...OPTIONS, scopes: [scopeOption("internal", true), scopeOption("org", true), scopeOption("public", true, null, false)] };
    const dialog = await openDialog();
    const items = () => dialog.getByRole("checkbox", { name: /문항별 결과 \(응답 원문 제외\)/ }) as HTMLInputElement;
    expect(items().checked).toBe(true);
    expect(fileNames(dialog)).toContain("items.jsonl");
    fireEvent.click(dialog.getByRole("radio", { name: /공개용 집계/ }));
    expect(items().disabled).toBe(true);
    expect(items().checked).toBe(false);
    expect(items().closest(".choice")!.textContent).toContain("공개용에는 담지 않음");
    expect(fileNames(dialog)).not.toContain("items.jsonl");
    fireEvent.click(dialog.getByRole("radio", { name: /내부 보관/ }));
    expect(items().disabled).toBe(false);
    expect(items().checked).toBe(true);
    expect(fileNames(dialog)).toContain("items.jsonl");
    cleanup();

    options = { ...OPTIONS, items_supported: false };
    const plain = await openDialog();
    const box = plain.getByRole("checkbox", { name: /문항별 결과/ }) as HTMLInputElement;
    expect(box.disabled).toBe(true);
    expect(box.closest(".choice")!.textContent).toContain("이 평가 세트는 지원하지 않음");
  });

  test("the download goes through fetch with the Bearer header and the chosen query, then saves the file", async () => {
    const dialog = await openDialog();
    fireEvent.click(dialog.getByRole("radio", { name: /기관 전달/ }));
    fireEvent.click(dialog.getByRole("checkbox", { name: /비교 결과/ }));
    fireEvent.change(dialog.getByRole("combobox", { name: "비교 대상" }), { target: { value: "baseline" } });
    fireEvent.click(dialog.getByRole("button", { name: "zip 내려받기" }));
    await waitFor(() => expect(saved).toEqual(["evidence-ev-1-org.zip"]));
    const download = call(/\/evidence\?/)!;
    expect(new URL(download.path, "http://console").searchParams.toString()).toBe("scope=org&compare_base=ev-0&items=true");
    expect(download.headers.authorization).toBe("Bearer test-token");
    expect(URL.createObjectURL).toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "증빙 내보내기" })).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "증빙 내보내기" }));
  });

  test("the within comparison is sent as compare_within", async () => {
    const dialog = await openDialog();
    fireEvent.click(dialog.getByRole("checkbox", { name: /비교 결과/ }));
    fireEvent.click(dialog.getByRole("button", { name: "zip 내려받기" }));
    await waitFor(() => expect(call(/\/evidence\?/)).toBeTruthy());
    expect(new URL(call(/\/evidence\?/)!.path, "http://console").searchParams.toString()).toBe("scope=internal&compare_within=true&items=true");
  });

  test("shows progress while it builds and a short error line when it fails, then lets the user try again", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    evidenceReply = () => new Response(JSON.stringify({ error: { code: "forbidden", message: "이 범위로 내려받을 수 없음: 승인자만" } }), { status: 403 });
    const original = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: never) => {
      if (String(path).includes("/evidence?")) await gate;
      return original(path, init);
    }));
    const dialog = await openDialog();
    fireEvent.click(dialog.getByRole("button", { name: "zip 내려받기" }));
    const busy = await dialog.findByRole("button", { name: "만드는 중…" });
    expect((busy as HTMLButtonElement).disabled).toBe(true);
    release();
    expect((await dialog.findByRole("alert")).textContent).toBe("이 범위로 내려받을 수 없음: 승인자만");
    expect((dialog.getByRole("button", { name: "zip 내려받기" }) as HTMLButtonElement).disabled).toBe(false);
    expect(saved).toEqual([]);
  });

  test("취소 and the dialog's own close event (Escape) close it and return focus to the button", async () => {
    const dialog = await openDialog();
    fireEvent.click(dialog.getByRole("button", { name: "취소" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "증빙 내보내기" })).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "증빙 내보내기" }));

    fireEvent.click(screen.getByRole("button", { name: "증빙 내보내기" }));
    fireEvent(screen.getByRole("dialog", { name: "증빙 내보내기" }), new Event("close"));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "증빙 내보내기" })).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "증빙 내보내기" }));
  });

  test("the i button explains the scopes, what is never included and how to check the hashes", async () => {
    const dialog = await openDialog();
    fireEvent.click(dialog.getByRole("button", { name: "증빙 내보내기 설명" }));
    const info = screen.getAllByRole("dialog").at(-1)!;
    for (const text of ["내부 보관", "기관 전달", "공개용 집계", "모델 응답 원문·정답·등급·종합 점수는 어느 범위에도 넣지 않습니다", "모델 서버 주소는 내부 보관에만", "sha256"]) {
      expect(info.textContent).toContain(text);
    }
  });
});

describe("증빙 내보내기 창 수정", () => {
  test("names the exported run under the title", async () => {
    const dialog = await openDialog();
    expect(dialog.getByLabelText("내보내는 실행").textContent).toBe("ev-1");
  });

  test("문항별 결과 starts checked, unchecks and disables for a scope that forbids it, and comes back checked", async () => {
    options = { ...OPTIONS, scopes: [scopeOption("internal", true), scopeOption("org", true), scopeOption("public", true, null, false)] };
    const dialog = await openDialog();
    const items = () => dialog.getByRole("checkbox", { name: /문항별 결과/ }) as HTMLInputElement;
    expect(items().checked).toBe(true);
    fireEvent.click(dialog.getByRole("radio", { name: /공개용 집계/ }));
    expect(items().checked).toBe(false);
    expect(items().disabled).toBe(true);
    fireEvent.click(dialog.getByRole("radio", { name: /기관 전달/ }));
    expect(items().checked).toBe(true);
    expect(items().disabled).toBe(false);
  });

  test("a set without item support starts unchecked", async () => {
    options = { ...OPTIONS, items_supported: false };
    const dialog = await openDialog();
    expect((dialog.getByRole("checkbox", { name: /문항별 결과/ }) as HTMLInputElement).checked).toBe(false);
  });
});
