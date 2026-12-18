// config.members: a second allowlist that signs in through the same /login,
// lands outside the admin, and is never let into it.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { fakeD1, AUTH_MIGRATIONS, EVENTS_MIGRATIONS } from "./d1.js";
import { createAdmin, parseUsers, mergeUsers } from "../index.js";
import { safeLanding } from "../src/handler.js";

const ORIGIN = "http://localhost:8787";
const THEME = Object.fromEntries(["primary", "primary-hover", "on-primary", "error", "error-bg",
  "bg", "surface", "body", "meta", "link", "border"].map((k) => [k, "oklch(50% 0 0)"]));
const SITE = { name: "Test Site", url: "https://site.example", lang: "en-GB", fonts: {}, theme: { dark: THEME } };

const make = (members, more = {}) => createAdmin({ site: SITE, members, ...more });
const app = make({ usersVar: "REGULAR_USERS", landing: (m) => `/u/${m.name}` });

let env, logs, realFetch, realLog, pending;
beforeEach(() => {
  env = {
    ADMIN_DB: fakeD1(AUTH_MIGRATIONS, ...EVENTS_MIGRATIONS),
    ADMIN_USERS: JSON.stringify([{ email: "staff@example.org", ntfyTopic: "topic-abc" }]),
    REGULAR_USERS: JSON.stringify([{ email: "jay@example.org", name: "jay" }, { email: "staff@example.org", name: "staff" }]),
    DRY_RUN: "true",
    TURNSTILE_SITE_KEY: "site", TURNSTILE_SECRET_KEY: "secret",
  };
  logs = [];
  pending = [];
  realLog = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  realFetch = globalThis.fetch;
  globalThis.fetch = async (u) => {
    if (String(u).includes("turnstile")) return Response.json({ success: true });
    throw new Error(`unexpected fetch ${u}`);
  };
});
afterEach(() => { console.log = realLog; globalThis.fetch = realFetch; });

const ctx = { waitUntil: (p) => pending.push(p) };
const request = (path, { method = "GET", form, cookie = "" } = {}) =>
  new Request(`${ORIGIN}${path}`, { method, headers: { cookie, origin: ORIGIN }, body: form ? new URLSearchParams(form) : undefined });
async function call(path, opts = {}, a = app) {
  const res = await a.fetch(request(path, opts), env, ctx);
  await Promise.all(pending.splice(0));
  return res;
}
const cookiesOf = (res) => Object.fromEntries(res.headers.getSetCookie().map((c) => c.split(";")[0].split("=")));
const lastCode = () => logs.map((l) => l.match(/code .*: (\d{6})$/)?.[1]).filter(Boolean).at(-1);

/** Sign in with the emailed code; returns the final response. */
async function signIn(email, a = app) {
  let res = await call("/admin/login", { method: "POST", form: { email, "cf-turnstile-response": "t" } }, a);
  const jar = `__Host-admin-ch=${cookiesOf(res)["__Host-admin-ch"]}`;
  res = await call("/admin/login/code", { method: "POST", form: { code: lastCode() }, cookie: jar }, a);
  return res;
}

test("a member signs in on the emailed code alone and lands on their page", async () => {
  const res = await signIn("Jay@Example.org");
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/u/jay");
  const jar = cookiesOf(res);
  assert.match(jar["__Host-member-s"], /^[0-9a-f]{64}$/);
  assert.equal(jar["__Host-admin-s"], undefined, "never the admin cookie");
  assert.match(res.headers.getSetCookie().find((c) => c.startsWith("__Host-member-s")), /Path=\/; HttpOnly; Secure; SameSite=Strict/);
  assert.equal(logs.some((l) => l.includes("ntfy")), false, "no second factor for a member, though it is on");
});

test("a member is never let into the admin area", async () => {
  const token = cookiesOf(await signIn("jay@example.org"))["__Host-member-s"];
  let res = await call("/admin", { cookie: `__Host-member-s=${token}` });
  assert.equal(res.headers.get("location"), "/admin/login");
  // A member's token presented as the ADMIN cookie is still not an admin.
  res = await call("/admin", { cookie: `__Host-admin-s=${token}` });
  assert.equal(res.headers.get("location"), "/admin/login");
  // Signed in as a member, the login page sends them to their own page.
  res = await call("/admin/login", { cookie: `__Host-member-s=${token}` });
  assert.equal(res.headers.get("location"), "/u/jay");
});

test("whoami: member, admin, nobody - and a member taken off the list", async () => {
  const token = cookiesOf(await signIn("jay@example.org"))["__Host-member-s"];
  assert.deepEqual(await app.whoami(request("/u/jay", { cookie: `__Host-member-s=${token}` }), env),
    { email: "jay@example.org", role: "member", name: "jay" });
  assert.equal(await app.whoami(request("/u/jay", { cookie: `__Host-admin-s=${token}` }), env), null);
  assert.equal(await app.whoami(request("/u/jay"), env), null);

  env.REGULAR_USERS = JSON.stringify([{ email: "toby@example.org", name: "toby" }]);
  assert.equal(await app.whoami(request("/u/jay", { cookie: `__Host-member-s=${token}` }), env), null);
});

test("an address on both lists is an admin", async () => {
  const noSecond = make({ usersVar: "REGULAR_USERS", landing: (m) => `/u/${m.name}` }, { requireSecondFactor: false });
  const res = await signIn("staff@example.org", noSecond);
  assert.equal(res.headers.get("location"), "/admin");
  const token = cookiesOf(res)["__Host-admin-s"];
  assert.deepEqual(await noSecond.whoami(request("/", { cookie: `__Host-admin-s=${token}` }), env),
    { email: "staff@example.org", role: "admin" });
});

test("logout ends the member session too", async () => {
  const token = cookiesOf(await signIn("jay@example.org"))["__Host-member-s"];
  const cookie = `__Host-member-s=${token}`;
  const res = await call("/admin/logout", { method: "POST", cookie });
  assert.equal(res.headers.get("location"), "/admin/login");
  assert.equal(cookiesOf(res)["__Host-member-s"], "");
  assert.equal(await app.whoami(request("/u/jay", { cookie }), env), null);
});

test("without config.members, a members list signs nobody in", async () => {
  const plain = createAdmin({ site: SITE, requireSecondFactor: false });
  const res = await signIn("jay@example.org", plain);
  assert.equal(res.status, 400, "no code was ever sent, so no code is right");
  assert.equal(res.headers.getSetCookie().some((c) => c.startsWith("__Host-member-s")), false);
  assert.equal(logs.some((l) => /code .*: \d{6}$/.test(l)), false);
  assert.equal(await plain.whoami(request("/"), env), null);
});

test("landing: only a path on this origin", async () => {
  assert.equal(safeLanding("/u/jay"), "/u/jay");
  for (const bad of ["//evil.example/", "/\\evil.example", "https://evil.example/", "u/jay", "/a b", "", null]) {
    assert.equal(safeLanding(bad), "/", String(bad));
  }
  const evil = make({ landing: () => "//evil.example/" });
  env.MEMBER_USERS = env.REGULAR_USERS;
  assert.equal((await signIn("jay@example.org", evil)).headers.get("location"), "/");
  const throws = make({ landing: () => { throw new Error("x"); } });
  assert.equal((await signIn("jay@example.org", throws)).headers.get("location"), "/");
});

test("parseUsers for members: a name is required, valid and unique; mergeUsers puts admins first", () => {
  const p = (list) => parseUsers(JSON.stringify(list), { role: "member", name: "REGULAR_USERS" });
  assert.equal(p([{ email: "a@example.org", name: "a-1" }]).error, null);
  assert.match(p([{ email: "a@example.org" }]).error, /REGULAR_USERS entry for a@example.org needs a name/);
  assert.match(p([{ email: "a@example.org", name: "A" }]).error, /needs a name/);
  assert.match(p([{ email: "a@example.org", name: "../x" }]).error, /needs a name/);
  assert.match(p([{ email: "a@example.org", name: "a" }, { email: "b@example.org", name: "a" }]).error, /the name a twice/);
  assert.match(parseUsers("", { role: "member", name: "REGULAR_USERS" }).error, /REGULAR_USERS is not set/);
  // An optional ntfyTopic, checked like an admin's: a bad one empties the list (fail closed).
  assert.deepEqual(p([{ email: "a@example.org", name: "a", ntfyTopic: "topic-a" }]).users.get("a@example.org"),
    { email: "a@example.org", name: "a", ntfyTopic: "topic-a", role: "member" });
  assert.equal(p([{ email: "a@example.org", name: "a" }]).users.get("a@example.org").ntfyTopic, null);
  for (const bad of ["a/b", "", "x".repeat(65)]) {
    const r = p([{ email: "a@example.org", name: "a", ntfyTopic: bad }]);
    assert.match(r.error, /REGULAR_USERS entry for a@example.org has an invalid ntfyTopic/, String(bad));
    assert.equal(r.users.size, 0);
  }

  const admins = parseUsers(JSON.stringify([{ email: "a@example.org" }])).users;
  const members = p([{ email: "a@example.org", name: "a" }, { email: "b@example.org", name: "b" }]).users;
  const all = mergeUsers(admins, members);
  assert.equal(all.get("a@example.org").role, "admin");
  assert.equal(all.get("b@example.org").role, "member");
});

test("config.members is checked", () => {
  assert.throws(() => make({}), /members.landing must be a function/);
  assert.throws(() => make({ landing: () => "/", usersVar: "lower" }), /usersVar must match/);
});
