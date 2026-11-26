import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { InfoButton } from "../src/components/common.tsx";
import { InfoDetails, InfoIntro, InfoSection } from "../src/components/InfoContent.tsx";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

test("long info builds a section index, navigates to content and resets details when reopened", () => {
  const scroll = vi.fn();
  const previous = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = scroll;
  try {
    render(<InfoButton title="설정 안내"><InfoIntro>먼저 확인할 핵심</InfoIntro>
      {["시작하기", "모델 연결", "평가 범위", "공개 범위"].map((title) => <InfoSection key={title} title={title}>
        <p>{title}의 설명</p>
        <InfoDetails title={`${title} 상세`}><h3>접힌 기술 설명</h3><p>생략하지 않은 세부 조건</p></InfoDetails>
      </InfoSection>)}
    </InfoButton>);
    fireEvent.click(screen.getByRole("button", { name: "설정 안내 설명" }));
    const navigation = screen.getByRole("navigation", { name: "설정 안내 목차" });
    expect(within(navigation).getAllByRole("button")).toHaveLength(4);
    fireEvent.click(within(navigation).getByRole("button", { name: "평가 범위" }));
    expect(scroll.mock.instances[0]).toBe(screen.getByRole("heading", { name: "평가 범위" }));
    expect(within(navigation).getByRole("button", { name: "평가 범위" }).getAttribute("aria-current")).toBe("location");
    const details = screen.getByText("시작하기 상세").closest("details")!;
    expect(details.open).toBe(false);
    fireEvent.click(screen.getByText("시작하기 상세"));
    expect(details.open).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "닫기" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "설정 안내 설명" }));
    expect(screen.getByText("시작하기 상세").closest("details")?.open).toBe(false);
  } finally { HTMLElement.prototype.scrollIntoView = previous; }
});

test("dataset info indexes top-level topics without repeating nested titles", () => {
  render(<InfoButton title="Dataset Info">{["Toxicity", "Safety", "KoEVD", "KMME"].map((name) =>
    <section key={name}><h3>{name}</h3><InfoSection title="평가 데이터"><p>같은 제목</p></InfoSection></section>)}
  </InfoButton>);
  fireEvent.click(screen.getByRole("button", { name: "Dataset Info 설명" }));
  expect(within(screen.getByRole("navigation")).getAllByRole("button").map((button) => button.textContent))
    .toEqual(["Toxicity", "Safety", "KoEVD", "KMME"]);
});
