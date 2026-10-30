// 리더보드 (ETH-01). ethics_v3 행은 엔진에서, 2차년도 지표 행은 Leaderboard API 조회 규격을 받은 뒤 병합한다
//
// 공개범위(COM-04): internal 행은 internal:read 권한자만 본다. 권한이 없으면 엔진에 visibility=public으로 묻고,
// 요청자 이메일·내부 모델 주소를 행에서 지운다
import type { FastifyInstance } from "fastify";
import { currentUser, requirePermission } from "../auth/plugin.ts";
import { can } from "../auth/roles.ts";
import type { EngineClient, EngineGetQuery, EngineGetResult } from "../engine/client.ts";
import { pickQuery } from "./query.ts";

type Row = EngineGetResult<"/ethics/leaderboard-rows">[number];

export const LEGACY_SOURCE = {
  status: "not_connected",
  note: "2차년도 지표 행은 Leaderboard API 목록 조회 규격을 플랫폼팀에서 받은 뒤 병합",
} as const;

interface RedactableRow {
  email?: unknown;
  metadata?: Record<string, unknown>;
  ethics_v3?: { provenance?: { model?: Record<string, unknown> } };
}

export function redactRow(row: Row): Omit<Row, "email"> {
  const copy = structuredClone(row) as unknown as RedactableRow;
  delete copy.email;
  if (copy.metadata) delete copy.metadata.model_url;
  if (copy.ethics_v3?.provenance?.model) delete copy.ethics_v3.provenance.model.url;
  return copy as unknown as Omit<Row, "email">;
}

export function registerLeaderboardRoutes(app: FastifyInstance, deps: { engine: EngineClient }): void {
  app.get("/api/leaderboard", { preHandler: requirePermission("leaderboard:read") }, async (request) => {
    const internal = can(currentUser(request), "internal:read");
    const query: EngineGetQuery<"/ethics/leaderboard-rows"> = {
      ...pickQuery(request.query, internal ? ["modality", "source_type", "visibility"] as const : ["modality", "source_type"] as const),
    };
    if (!internal) query.visibility = "public";
    const rows = await deps.engine.get("/ethics/leaderboard-rows", { query });
    return {
      rows: internal ? rows : rows.map(redactRow),
      sources: {
        ethics_v3: { status: "ok", rows: rows.length },
        legacy: LEGACY_SOURCE,
      },
    };
  });
}
