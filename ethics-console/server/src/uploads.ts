// multipart 업로드를 받아 엔진에 넘길 FormData로 바꾼다. 파일은 1개, 크기 상한은 UPLOAD_MAX_MB
// 파일 내용 검사(형식·행 수·ZIP 크기)는 엔진이 한다
import type {} from "@fastify/multipart"; // request.parts()·isMultipart() 타입
import type { FastifyRequest } from "fastify";
import { AppError } from "./errors.ts";

export interface Upload {
  filename: string;
  mimetype: string;
  size: number;
  form: FormData;
}

/** fields에 없는 필드는 버린다. 파일 필드 이름은 file */
export async function readUpload(request: FastifyRequest, fields: readonly string[], maxBytes: number): Promise<Upload> {
  if (!request.isMultipart()) throw new AppError(415, "unsupported_media_type", "multipart/form-data로 파일을 보내야 함");
  const form = new FormData();
  let file: { filename: string; mimetype: string; size: number } | undefined;
  for await (const part of request.parts({ limits: { fileSize: maxBytes, files: 1, fields: fields.length + 5, fieldSize: 10_000 } })) {
    if (part.type === "file") {
      if (part.fieldname !== "file" || file) {
        part.file.resume();
        throw new AppError(400, "bad_request", "파일은 file 필드 하나만 보낼 수 있음");
      }
      const buffer = await part.toBuffer(); // 상한을 넘으면 413
      file = { filename: part.filename, mimetype: part.mimetype, size: buffer.length };
      form.append("file", new Blob([buffer], { type: part.mimetype }), part.filename);
    } else if (fields.includes(part.fieldname) && typeof part.value === "string" && part.value !== "") {
      form.append(part.fieldname, part.value);
    }
  }
  if (!file) throw new AppError(400, "bad_request", "file 필드가 없음");
  return { ...file, form };
}
