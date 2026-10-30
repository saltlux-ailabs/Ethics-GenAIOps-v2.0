// 역할과 화면 기능별 권한 (개발 초안). LUXIA 권한 체계를 받으면 이 표를 맞춘다
export const ROLES = ["viewer", "requester", "approver", "admin"] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_LABELS: Record<Role, string> = {
  viewer: "열람자",
  requester: "요청자",
  approver: "승인자",
  admin: "관리자",
};

/** 기능별 허용 역할. admin은 표와 관계없이 모든 권한을 가진다 */
export const PERMISSIONS = {
  "leaderboard:read": ["viewer", "requester", "approver"],
  "registry:read": ["viewer", "requester", "approver"],
  // 목록에서 숨긴 평가 세트(대체 여부 확인 중)까지 보기
  "registry:hidden": [],
  "evaluation:read": ["viewer", "requester", "approver"],
  "evaluation:request": ["requester"],
  "dataops:read": ["viewer", "requester", "approver"],
  "dataops:submit": ["requester"],
  "result:read": ["viewer", "requester", "approver"],
  "result:submit": ["requester"],
  "result:review": ["approver"],
  // 공개범위 internal 결과를 남의 것까지 보기 (COM-04)
  "internal:read": ["approver"],
  "audit:read": [],
} as const satisfies Record<string, readonly Role[]>;
export type Permission = keyof typeof PERMISSIONS;

export interface AuthUser {
  id: string;
  name: string;
  roles: readonly Role[];
}

export function can(user: AuthUser, permission: Permission): boolean {
  if (user.roles.includes("admin")) return true;
  const allowed: readonly Role[] = PERMISSIONS[permission];
  return allowed.some((role) => user.roles.includes(role));
}

export function permissionsOf(user: AuthUser): Permission[] {
  return (Object.keys(PERMISSIONS) as Permission[]).filter((permission) => can(user, permission));
}

/** 공개범위 필터. public(또는 값 없음)은 모두, internal은 본인과 internal:read 권한자만 */
export function canSee(user: AuthUser, item: { visibility?: string | null; owner?: string | null }): boolean {
  if (!item.visibility || item.visibility === "public") return true;
  return (item.owner != null && item.owner === user.id) || can(user, "internal:read");
}
