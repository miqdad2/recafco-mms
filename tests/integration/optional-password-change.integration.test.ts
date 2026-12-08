// Password change is optional (IT Manager decision 2026-12-08: "Keep 123 for
// all for now"). An account still marked must_reset_password must pass the
// real requireUser() gate instead of being redirected to /change-password.
// Runs against a REAL, DISPOSABLE database (DATABASE_URL must end in "_test"):
//
//   DATABASE_URL=postgresql://.../recafco_time_test npm run test:integration
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { register } from "node:module";
import { after, before, describe, it } from "node:test";

const dbName = (() => {
  try {
    return new URL(process.env.DATABASE_URL ?? "").pathname.replace(/^\//, "");
  } catch {
    return "";
  }
})();
if (!dbName.endsWith("_test")) {
  throw new Error(`Refusing to run: DATABASE_URL must point at a disposable *_test database (got "${dbName || "unset"}").`);
}

register("./session-stub-hooks.mjs", import.meta.url);

const { prisma } = await import("@/lib/db/prisma");
const { requireUser } = await import("@/lib/auth/context");

const g = globalThis as { __TEST_SESSION_TOKEN?: string };

function redirectTarget(error: unknown): string | null {
  const digest = (error as { digest?: unknown })?.digest;
  return typeof digest === "string" && digest.startsWith("NEXT_REDIRECT") ? digest.split(";")[2] ?? null : null;
}

describe("optional password change", () => {
  let user: { id: string; profile_id: string; must_reset_password: boolean };
  const sessionIds: string[] = [];

  before(async () => {
    const found = await prisma.auth_users.findFirst({
      where: { deleted_at: null, profiles: { is_active: true, deleted_at: null } },
      select: { id: true, profile_id: true, must_reset_password: true },
      orderBy: { created_at: "asc" }
    });
    assert.ok(found, "the test database needs one active account");
    user = found;
  });

  after(async () => {
    g.__TEST_SESSION_TOKEN = undefined;
    if (sessionIds.length) await prisma.auth_sessions.deleteMany({ where: { id: { in: sessionIds } } });
    if (user) await prisma.auth_users.update({ where: { id: user.id }, data: { must_reset_password: user.must_reset_password } });
    await prisma.$disconnect();
  });

  async function signIn() {
    const token = randomBytes(32).toString("hex");
    const s = await prisma.auth_sessions.create({
      data: {
        user_id: user.id,
        profile_id: user.profile_id,
        session_token_hash: createHash("sha256").update(token).digest("hex"),
        expires_at: new Date(Date.now() + 3600_000)
      },
      select: { id: true }
    });
    sessionIds.push(s.id);
    g.__TEST_SESSION_TOKEN = token;
  }

  it("lets an account marked must_reset_password through requireUser (no /change-password redirect)", async () => {
    await prisma.auth_users.update({ where: { id: user.id }, data: { must_reset_password: true } });
    await signIn();
    let target: string | null = null;
    const context = await requireUser().catch((e) => {
      target = redirectTarget(e);
      return null;
    });
    assert.equal(target, null, `requireUser redirected to ${target}`);
    assert.ok(context);
    assert.equal(context.userId, user.profile_id);
    assert.equal(context.mustResetPassword, true, "the stored flag is still reported, only not enforced");
  });

  it("does not change the stored flag or password by passing the gate", async () => {
    const before = await prisma.auth_users.findUnique({ where: { id: user.id }, select: { password_hash: true, must_reset_password: true } });
    await requireUser();
    const afterRow = await prisma.auth_users.findUnique({ where: { id: user.id }, select: { password_hash: true, must_reset_password: true } });
    assert.deepEqual(afterRow, before);
  });

  it("still sends a visitor without a session to /login", async () => {
    g.__TEST_SESSION_TOKEN = undefined;
    let target: string | null = null;
    await requireUser().catch((e) => {
      target = redirectTarget(e);
    });
    assert.equal(target, "/login");
  });

  it("still refuses a revoked session", async () => {
    await signIn();
    await prisma.auth_sessions.update({ where: { id: sessionIds[sessionIds.length - 1] }, data: { revoked_at: new Date() } });
    let target: string | null = null;
    await requireUser().catch((e) => {
      target = redirectTarget(e);
    });
    assert.equal(target, "/api/auth/session-ended");
  });
});
