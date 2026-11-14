export type EvaluationTab = "text" | "vlm" | "ku";
export const PERSONALIZED_JUDGMENT_LABEL = "Personalized Judgment";

const TABS = [
  ["text", "Text LLM"],
  ["vlm", "Multimodal VLM"],
  ["ku", PERSONALIZED_JUDGMENT_LABEL],
] as const;

const svg = { width: 16, height: 16, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.5, "aria-hidden": true } as const;
const ICONS = {
  text: <svg {...svg} strokeLinecap="round"><path d="M3 4h10M3 8h10M3 12h6" /></svg>,
  vlm: <svg {...svg} strokeLinejoin="round"><rect x="2" y="3.5" width="12" height="10" rx="2" /><path d="M2.5 11l3.5-3.5 3 3 2-2 2.5 2.5" /><circle cx="10.5" cy="6" r="1" /></svg>,
  ku: <svg {...svg} strokeLinecap="round"><path d="M3 13.5c.8-2.4 2.7-3.5 5-3.5s4.2 1.1 5 3.5" /><circle cx="8" cy="5.5" r="2.5" /></svg>,
};

export function EvaluationTypeTabs({ tab, onChange }: { tab: EvaluationTab; onChange: (tab: EvaluationTab) => void }) {
  return <div className="tabs lb-tabs" role="tablist" aria-label="평가 종류">
    {TABS.map(([key, label]) => (
      <button key={key} type="button" role="tab" className="tab" aria-selected={tab === key} onClick={() => onChange(key)}>{ICONS[key]}{label}</button>
    ))}
  </div>;
}
