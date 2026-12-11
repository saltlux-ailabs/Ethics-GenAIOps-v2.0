// 로컬 확인용 가짜 LUXIA 사용자 정보 API. LUXIA 측 명세를 받기 전 AUTH_MODE=luxia 흐름을 돌려 보는 데만 쓴다.
// 토큰이 "mock:<이메일>"이면 그 사용자로 답하고, 그 밖에는 401. 실행: npm run mock:luxia (기본 http://127.0.0.1:4900/users/myinfo)
// 화면에서는 브라우저 개발자 도구로 document.cookie = "accessToken=mock:<이메일>; path=/" 를 넣고 연다
import { createServer } from "node:http";

const port = Number(process.env.MOCK_LUXIA_PORT ?? 4900);
const header = (process.env.LUXIA_TOKEN_HEADER ?? "authorization").toLowerCase();

createServer((req, res) => {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.method !== "GET" || req.url !== "/users/myinfo") return send(404, { res: "fail", msg: "Not Found" });
  const value = req.headers[header];
  const token = typeof value === "string" ? value.replace(/^Bearer\s+/i, "") : "";
  const email = token.startsWith("mock:") ? token.slice("mock:".length) : "";
  if (!email) return send(401, { res: "fail", msg: "Unauthorized" });
  send(200, { res: "ok", msg: "mock", data: { email, name: email.split("@")[0] } });
}).listen(port, "127.0.0.1", () => {
  console.log(`mock LUXIA user info: http://127.0.0.1:${port}/users/myinfo (header ${header})`);
});
