// The roles a signed-in person holds (plan Task 15). The BFF signs people in through OIDC (src/bff/), and the API
// checks each call's bearer token (src/api/auth.ts) and the role the user table gives its subject.
export type Role = "viewer" | "operator" | "owner";

const rank: Record<Role, number> = { viewer: 0, operator: 1, owner: 2 };

/** True when `user` holds `role` or a higher one. */
export function requireRole(user: { role: Role }, role: Role): boolean {
  return rank[user.role] >= rank[role];
}
