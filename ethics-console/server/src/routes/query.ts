// 화면 질의 문자열에서 엔진이 받는 키만 골라 넘긴다. 값 검증은 엔진이 한다(422를 그대로 전달)
export function pickQuery<K extends string>(query: unknown, keys: readonly K[]): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {};
  if (query === null || typeof query !== "object") return out;
  for (const key of keys) {
    const value = (query as Record<string, unknown>)[key];
    if (typeof value === "string" && value !== "") out[key] = value;
  }
  return out;
}

export function flag(value: unknown): boolean {
  return value === true || value === "true" || value === "1";
}
