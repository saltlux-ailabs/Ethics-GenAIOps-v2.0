// 사용자 목록과 역할. AUTH_MODE=dev는 고를 수 있는 개발용 사용자(dev-users.json), luxia는 기본 역할에 더할 LUXIA 사용자(LUXIA_USERS_FILE)
import { readFile } from "node:fs/promises";
import { ConfigError } from "../config.ts";
import { ROLES, type AuthUser, type Role } from "./roles.ts";

// 엔진의 X-Ethics-Actor 형식과 같다
export const USER_ID = /^[A-Za-z0-9_.@+-]{1,128}$/;

export class UserDirectory {
  readonly #users: Map<string, AuthUser>;
  readonly #defaultRoles: readonly Role[];

  /** defaultRoles(LUXIA): 표에 없는 계정도 이 역할로 받고, 표에 있는 계정은 이 역할에 표의 역할을 더한다 */
  constructor(users: AuthUser[], defaultRoles: readonly Role[] = []) {
    this.#users = new Map(users.map((user) => [user.id, user]));
    this.#defaultRoles = defaultRoles;
  }

  get(id: string): AuthUser | undefined {
    const listed = this.#users.get(id);
    if (this.#defaultRoles.length === 0) return listed;
    const roles = ROLES.filter((role) => this.#defaultRoles.includes(role) || listed?.roles.includes(role));
    return { id, name: listed?.name ?? id, roles };
  }

  list(): AuthUser[] {
    return [...this.#users.values()];
  }
}

/** allowEmpty: 기본 역할이 있으면 표가 비어도 누구나 들어올 수 있다 */
export function parseUsers(data: unknown, source = "users file", allowEmpty = false): AuthUser[] {
  const problems: string[] = [];
  const entries = data !== null && typeof data === "object" && "users" in data ? (data as { users: unknown }).users : undefined;
  if (!Array.isArray(entries)) throw new ConfigError([`${source}: "users" must be an array`]);
  if (entries.length === 0 && !allowEmpty) throw new ConfigError([`${source}: "users" must be a non-empty array`]);

  const users: AuthUser[] = [];
  const seen = new Set<string>();
  entries.forEach((entry: unknown, index) => {
    const where = `${source} users[${index}]`;
    if (entry === null || typeof entry !== "object") {
      problems.push(`${where} must be an object`);
      return;
    }
    const { id, name, roles } = entry as Record<string, unknown>;
    if (typeof id !== "string" || !USER_ID.test(id)) problems.push(`${where}.id must match ${USER_ID}`);
    else if (seen.has(id)) problems.push(`${where}.id "${id}" is duplicated`);
    if (!Array.isArray(roles) || roles.length === 0 || !roles.every((role) => ROLES.includes(role))) {
      problems.push(`${where}.roles must be a non-empty subset of ${ROLES.join(", ")}`);
    }
    if (typeof id === "string" && Array.isArray(roles)) {
      seen.add(id);
      users.push({ id, name: typeof name === "string" && name ? name : id, roles: roles as Role[] });
    }
  });
  if (problems.length > 0) throw new ConfigError(problems);
  return users;
}

export async function loadUserDirectory(file: string, defaultRoles: readonly Role[] = []): Promise<UserDirectory> {
  let data: unknown;
  try {
    data = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    throw new ConfigError([`cannot read users file ${file}: ${(error as Error).message}`]);
  }
  return new UserDirectory(parseUsers(data, file, defaultRoles.length > 0), defaultRoles);
}
