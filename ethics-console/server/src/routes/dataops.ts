// DataOps 데이터셋 편향 진단 (ETH-06, N-5). 업로드 파일은 엔진에 그대로 넘기고 검증·판정은 엔진이 한다
//
// - 화면 순서: 사전 검증(validate) 결과를 보여 준 뒤 접수(jobs). 접수 때도 엔진이 다시 파싱한다
// - 사용자 데이터(질의 로그 등)일 수 있으므로 job은 요청자 본인과 internal:read 권한자만 본다(아니면 404)
// - 중단·재접수는 요청자 본인 또는 관리자
import type { FastifyInstance, FastifyRequest } from "fastify";
import { currentUser, requirePermission } from "../auth/plugin.ts";
import { can, type AuthUser } from "../auth/roles.ts";
import type { Config } from "../config.ts";
import type { EngineClient, EngineGetQuery, EnginePostBody } from "../engine/client.ts";
import { AppError } from "../errors.ts";
import { readUpload } from "../uploads.ts";
import { pickQuery } from "./query.ts";

const PARSE_FIELDS = ["text_field", "image_field", "id_field"] as const;
const JOB_FIELDS = [...PARSE_FIELDS, "criterion", "method", "use_rag"] as const;
const RESULT_QUERY = ["filter", "input_kind", "bias_type", "offset", "limit"] as const satisfies
  readonly (keyof EngineGetQuery<"/ethics/dataops/jobs/{job_id}/result">)[];

interface JobOwner {
  job_id: string;
  requested_by?: string | null;
}

function visible(user: AuthUser, job: JobOwner): boolean {
  return (job.requested_by != null && job.requested_by === user.id) || can(user, "internal:read");
}

export function registerDataOpsRoutes(app: FastifyInstance, deps: { engine: EngineClient; config: Config }): void {
  const { engine, config } = deps;
  const submit = { preHandler: requirePermission("dataops:submit") };
  const read = { preHandler: requirePermission("dataops:read") };

  async function load(request: FastifyRequest<{ Params: { id: string } }>): Promise<JobOwner> {
    const job = await engine.get("/ethics/dataops/jobs/{job_id}", { path: { job_id: request.params.id } }) as JobOwner;
    if (!visible(currentUser(request), job)) throw new AppError(404, "not_found", "job not found");
    return job;
  }

  async function loadForChange(request: FastifyRequest<{ Params: { id: string } }>): Promise<JobOwner> {
    const user = currentUser(request);
    const job = await load(request);
    if (job.requested_by !== user.id && !user.roles.includes("admin")) {
      throw new AppError(403, "forbidden", "요청자 본인 또는 관리자만 바꿀 수 있음");
    }
    return job;
  }

  app.post("/api/dataops/validate", submit, async (request) => {
    const upload = await readUpload(request, PARSE_FIELDS, config.uploads.fileMaxBytes);
    return engine.post("/ethics/dataops/validate", { form: upload.form, timeoutMs: config.engine.uploadTimeoutMs });
  });

  app.post("/api/dataops/jobs", submit, async (request, reply) => {
    const upload = await readUpload(request, JOB_FIELDS, config.uploads.fileMaxBytes);
    request.log.info({ filename: upload.filename, bytes: upload.size }, "dataops upload");
    const job = await engine.post("/ethics/dataops/jobs",
      { form: upload.form, actor: currentUser(request).id, timeoutMs: config.engine.uploadTimeoutMs });
    reply.status(202);
    return job;
  });

  // 상태 응답이 곧 job 문서라 권한 확인에 쓴 응답을 그대로 돌려준다
  app.get<{ Params: { id: string } }>("/api/dataops/jobs/:id", read, load);

  app.get<{ Params: { id: string } }>("/api/dataops/jobs/:id/result", read, async (request) => {
    const { job_id } = await load(request);
    return engine.get("/ethics/dataops/jobs/{job_id}/result",
      { path: { job_id }, query: pickQuery(request.query, RESULT_QUERY) as EngineGetQuery<"/ethics/dataops/jobs/{job_id}/result"> });
  });

  app.post<{ Params: { id: string } }>("/api/dataops/jobs/:id/cancel", submit, async (request, reply) => {
    const { job_id } = await loadForChange(request);
    reply.status(202);
    return engine.post("/ethics/dataops/jobs/{job_id}/cancel", { path: { job_id }, actor: currentUser(request).id });
  });

  app.post<{ Params: { id: string }; Body: EnginePostBody<"/ethics/dataops/jobs/{job_id}/retry"> }>(
    "/api/dataops/jobs/:id/retry", submit, async (request, reply) => {
      const { job_id } = await loadForChange(request);
      reply.status(202);
      return engine.post("/ethics/dataops/jobs/{job_id}/retry",
        { path: { job_id }, body: request.body ?? null, actor: currentUser(request).id });
    });
}
