// 콘솔 서버 MongoDB (감사 로그·승인 이력용). MONGODB_URI가 없으면 쓰지 않는다
import { MongoClient, type Db } from "mongodb";
import type { Config } from "./config.ts";

export interface Database {
  readonly db: Db;
  ping(): Promise<void>;
  close(): Promise<void>;
}

export function createDatabase(config: Config): Database | null {
  if (!config.mongo.uri) return null;
  // 첫 명령에서 연결한다. 연결이 안 돼도 서버는 뜨고 헬스체크에 error로 보인다
  const client = new MongoClient(config.mongo.uri, { appName: "ethics-console", serverSelectionTimeoutMS: 3_000 });
  const db = client.db(config.mongo.db);
  return {
    db,
    async ping() {
      await db.command({ ping: 1 });
    },
    close: () => client.close(),
  };
}
