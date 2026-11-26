import type { ReactNode } from "react";

export function InfoIntro({ children }: { children: ReactNode }) {
  return <div className="info-intro"><span>핵심 안내</span><p>{children}</p></div>;
}

export function InfoSection({ title, children }: { title: string; children: ReactNode }) {
  return <section className="info-section"><h3>{title}</h3>{children}</section>;
}

export function InfoDetails({ title, children }: { title: string; children: ReactNode }) {
  return <details className="info-details"><summary>{title}<span aria-hidden="true">⌄</span></summary>
    <div className="info-details-body">{children}</div></details>;
}

export function InfoSteps({ items }: { items: ReactNode[] }) {
  return <ol className="info-steps">{items.map((item, index) => <li key={index}>{item}</li>)}</ol>;
}

export function InfoTable({ headers, rows }: { headers: string[]; rows: ReactNode[][] }) {
  return <div className="info-table-wrap"><table className="info-table"><thead><tr>
    {headers.map((heading) => <th key={heading} scope="col">{heading}</th>)}
  </tr></thead><tbody>{rows.map((row, index) => <tr key={index}>
    {row.map((value, cell) => cell === 0 ? <th key={cell} scope="row">{value}</th> : <td key={cell}>{value}</td>)}
  </tr>)}</tbody></table></div>;
}

export function InfoNotice({ children }: { children: ReactNode }) {
  return <aside className="info-notice" role="note"><strong>확인할 점</strong><div>{children}</div></aside>;
}
