/** What each role may do. Checked on the server for every action; the UI only hides what can't be used. */
export const ROLES = ["owner", "admin", "manager", "agent", "viewer"] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  "inbox.read",
  "inbox.reply",
  "inbox.assign",
  "customers.read",
  "customers.edit",
  "customers.export",
  "customers.delete",
  "catalogue.edit",
  "agent.train",
  "payments.read",
  "payments.confirm",
  "bookings.edit",
  "content.edit",
  "content.publish",
  "ads.edit",
  "ads.approve",
  "channels.manage",
  "integrations.manage",
  "team.manage",
  "business.manage",
  "billing.manage",
  "brief.read",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const ALL = new Set<Permission>(PERMISSIONS);
const MATRIX: Record<Role, Set<Permission>> = {
  owner: ALL,
  admin: new Set(PERMISSIONS.filter((p) => p !== "billing.manage")),
  manager: new Set<Permission>([
    "inbox.read", "inbox.reply", "inbox.assign", "customers.read", "customers.edit", "customers.export",
    "catalogue.edit", "agent.train", "payments.read", "payments.confirm", "bookings.edit",
    "content.edit", "content.publish", "ads.edit", "brief.read",
  ]),
  agent: new Set<Permission>(["inbox.read", "inbox.reply", "customers.read", "customers.edit", "payments.read", "bookings.edit", "content.edit"]),
  viewer: new Set<Permission>(["inbox.read", "customers.read", "payments.read", "brief.read"]),
};

export function can(role: string, p: Permission) {
  return (MATRIX[role as Role] ?? MATRIX.viewer).has(p);
}

export const isRole = (r: string): r is Role => (ROLES as readonly string[]).includes(r);
