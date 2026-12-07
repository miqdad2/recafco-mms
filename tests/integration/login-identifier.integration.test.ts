// Email or Employee ID sign-in against a REAL, DISPOSABLE PostgreSQL database:
// account lookup, ambiguity, the Employee ID unique index and the admin
// conflict check. Refuses to run unless DATABASE_URL names a "_test" database.
import assert from "node:assert/strict";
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

const { prisma } = await import("@/lib/db/prisma");
const { findEmployeeIdConflict, isEmployeeIdUniqueViolation, findLoginAccounts } = await import("@/lib/auth/login-lookup");
const { normalizeEmployeeId, parseLoginIdentifier } = await import("@/lib/auth/login-identifier");

const RUN = `${Date.now()}`.slice(-6);
const created: string[] = [];

async function account(name: string, email: string, employeeNumber: string | null, extra: { is_active?: boolean } = {}) {
  const profile = await prisma.profiles.create({ data: { id: crypto.randomUUID(), full_name: name, employee_number: employeeNumber, is_active: extra.is_active ?? true } });
  await prisma.auth_users.create({ data: { profile_id: profile.id, email, password_hash: "not-a-real-hash" } });
  created.push(profile.id);
  return profile.id;
}

const lookup = async (typed: string) => (await findLoginAccounts(parseLoginIdentifier(typed)!)).map((r) => r.profile_id);

describe("Email or Employee ID sign-in (disposable DB)", () => {
  let ali: string;
  let sara: string;

  before(async () => {
    ali = await account(`Ali ${RUN}`, `ali.${RUN}@recafco.com`, `REC${RUN}`);
    sara = await account(`Sara ${RUN}`, `sara.${RUN}@recafco.com`, `ab ${RUN}-x`); // stored before normalization existed
  });

  after(async () => {
    await prisma.auth_users.deleteMany({ where: { profile_id: { in: created } } });
    await prisma.profiles.deleteMany({ where: { id: { in: created } } });
    await prisma.$disconnect();
  });

  it("full email, short name and Employee ID all find the same one account", async () => {
    assert.deepEqual(await lookup(`ALI.${RUN}@recafco.com`), [ali]);
    assert.deepEqual(await lookup(`ali.${RUN}`), [ali]);
    assert.deepEqual(await lookup(`REC${RUN}`), [ali]);
    assert.deepEqual(await lookup(`rec ${RUN}`), [ali], "case and spaces ignored");
  });

  it("an email never matches an Employee ID, and an unknown ID matches nothing", async () => {
    assert.deepEqual(await lookup(`REC${RUN}@recafco.com`), []);
    assert.deepEqual(await lookup(`REC${RUN}9`), []);
    assert.deepEqual(await lookup("AB-12"), []);
  });

  it("a value stored before normalization still signs in", async () => {
    assert.deepEqual(await lookup(`AB${RUN}-X`), [sara]);
    assert.deepEqual(await lookup(`ab${RUN}x`), [], "the hyphen is kept");
  });

  it("an Employee ID equal to another account's short name is ambiguous: two accounts, never one", async () => {
    const id = await account(`Clash ${RUN}`, `clash.${RUN}@recafco.com`, `ALI.${RUN}`.replace(".", ""));
    await account(`Short ${RUN}`, `ali${RUN}@recafco.com`, null);
    const found = await lookup(`ali${RUN}`);
    assert.equal(found.length, 2, "the caller refuses more than one match");
    assert.ok(found.includes(id));
  });

  it("deleted and inactive accounts: deleted never match, inactive match so the password step can refuse them", async () => {
    const gone = await account(`Gone ${RUN}`, `gone.${RUN}@recafco.com`, `GONE${RUN}`);
    await prisma.profiles.update({ where: { id: gone }, data: { deleted_at: new Date() } });
    assert.deepEqual(await lookup(`GONE${RUN}`), []);
    const idle = await account(`Idle ${RUN}`, `idle.${RUN}@recafco.com`, `IDLE${RUN}`, { is_active: false });
    const [row] = await findLoginAccounts(parseLoginIdentifier(`IDLE${RUN}`)!);
    assert.equal(row.profile_id, idle);
    assert.equal(row.is_active, false);
  });

  it("the database refuses a second profile with the same Employee ID in any spelling", async () => {
    // The admin actions map this exact error to "Employee ID already in use".
    await assert.rejects(account(`Copy ${RUN}`, `copy.${RUN}@recafco.com`, ` rec${RUN} `), (e) => isEmployeeIdUniqueViolation(e));
    await assert.rejects(account(`Copy2 ${RUN}`, `copy2.${RUN}@recafco.com`, `AB ${RUN} -X`), (e) => isEmployeeIdUniqueViolation(e));
    assert.equal(isEmployeeIdUniqueViolation(new Error("Unique constraint failed on the fields: (`email`)")), false);
  });

  it("a deleted profile's Employee ID can be used again; empty IDs are never unique-checked", async () => {
    await account(`Reuse ${RUN}`, `reuse.${RUN}@recafco.com`, `GONE${RUN}`);
    await account(`Blank1 ${RUN}`, `blank1.${RUN}@recafco.com`, "   ");
    await account(`Blank2 ${RUN}`, `blank2.${RUN}@recafco.com`, "");
  });

  it("app normal form equals the index expression", async () => {
    for (const raw of [" ab 12 ", "ab-12", "Rec\t001 25", "kw/2026/15"]) {
      const [{ db }] = await prisma.$queryRaw<{ db: string }[]>`select upper(regexp_replace(btrim(${raw}), '\\s+', '', 'g')) as db`;
      assert.equal(normalizeEmployeeId(raw), db, raw);
    }
  });

  it("admin conflict check: other account's ID or short name, never your own", async () => {
    assert.equal(await findEmployeeIdConflict(`REC${RUN}`, null), "employee_id");
    assert.equal(await findEmployeeIdConflict(`REC${RUN}`, ali), null, "saving your own ID again");
    assert.equal(await findEmployeeIdConflict(`SARA.${RUN}`.replace(".", "").toUpperCase(), null), null);
    assert.equal(await findEmployeeIdConflict(`IDLE.${RUN}`.toUpperCase(), null), "short_name");
    assert.equal(await findEmployeeIdConflict(`NEW${RUN}`, null), null);
  });
});
