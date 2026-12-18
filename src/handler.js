/**
 * createAdmin(config) -> a Worker ({fetch}) serving the admin area under
 * config.root (default /admin; the ADMIN_ROOT var overrides it).
 *
 * The core is sign-in, the page layout, the dashboard and a router. Everything
 * else is a PLUGIN: a Worker-shaped object mounted at one path segment.
 *
 *   GET  <root>/health             public JSON flags, no detail
 *   GET  <root>/login              step 0: email (+ Turnstile)
 *   POST <root>/login              -> challenge cookie -> <root>/login/code
 *   GET  <root>/login/code         code entry for the challenge's stage (email | ntfy)
 *   POST <root>/login/code         email ok -> ntfy stage; ntfy ok -> session -> <root>
 *   POST <root>/login/resend       a new phone code (ntfy stage only, NTFY_RESENDS max)
 *   POST <root>/logout
 *   GET  <root>                    signed in: the dashboard - tiles only (tiles.js)
 *   GET  <root>/checks             signed in: the health checks as a table
 *   GET  <root>/logins[?before=N]  signed in: the sign-in log, 10 attempts a page (modules/logins.js)
 *   *    <root><plugin.path>/...   signed in: plugin.fetch(request, env, ctx, admin)
 *
 * config.dashboard.order (optional): tile ids to show first, in that order; the
 * rest are alphabetical by title (tiles.js sortTiles). The core adds two tiles:
 * "admin-health", titled copy.healthTile, which links to <root>/checks, and
 * "admin-logins", titled copy.loginsTile, which links to <root>/logins.
 *
 * config.requireSecondFactor (default true) gates the ntfy stage - see the
 * SECOND FACTOR GATE in auth.js. Off: the emailed code alone signs you in, and
 * /login/resend does not exist.
 *
 * config.pushCode (default false; needs requireSecondFactor: false) pushes the
 * SAME emailed code to the user's ntfyTopic as well - a second channel, not a
 * second factor. Anyone on ADMIN_USERS or the members' list WITH an ntfyTopic
 * gets it; someone without a topic and an unknown address get nothing. It goes
 * out in ctx.waitUntil like the email (no timing difference), and a failure is
 * only logged: the email is still the way in.
 *
 * ── MEMBERS (optional) ───────────────────────────────────────────────────────────
 * config.members = { usersVar: "MEMBER_USERS", landing: (member) => "/path" }
 * lets a second list sign in through the same <root>/login: env[usersVar] is
 * [{"email", "name"}] (auth.js parseUsers). The admins are tried first, so an
 * address on both lists is an admin. A member:
 *   - signs in on the emailed code alone (never the second factor),
 *   - gets the MEMBER cookie, never the admin one, and lands on landing(member),
 *     a path on this origin - the consumer's own pages, outside the admin root;
 *   - is never let into the admin area: every page under the root wants an
 *     ADMIN session.
 * The consumer's pages learn who is signed in from app.whoami(request, env):
 * {role: "admin", email} | {role: "member", email, name} | null. Call it from
 * the admin Worker (e.g. an RPC entrypoint a site Worker binds to), never via a
 * public route: there is no HTTP endpoint for it.
 *
 *
 * ── A PLUGIN ─────────────────────────────────────────────────────────────────────
 *   { id: "forms",                       [a-z0-9-], unique
 *     path: "/forms", label: "Forms",    mount point (one segment) and nav link
 *     fetch(request, env, ctx, admin),   -> Response, or null for "not found"
 *     dashboard(env, admin),             optional: an ARRAY of tiles for the dashboard (tiles.js)
 *     health(env, admin),                optional: [{name, ok, detail}] for the dashboard
 *     flags(env),                        optional: {flag: boolean} for the public /health
 *     templates: { name: (ctx, data) => html`` } }   defaults; config.templates wins
 *
 * `admin` is {user, root, base (root + path), path (inside the mount, "/" at
 * least), url, c (the template ctx), t (templates), page(title, body, opts),
 * redirect(location), notFound()}. A plugin is only ever called for a signed-in
 * user: there is no public plugin route.
 *
 * ── WHAT THE CORE ENFORCES, PLUGINS INCLUDED ─────────────────────────────────────
 *   - Every POST carries an Origin equal to the request's own (CSRF), on top of
 *     SameSite=Strict cookies. Only GET, HEAD and POST reach anything.
 *   - Fetch Metadata: a browser request that is not a top-level navigation
 *     (Sec-Fetch-Mode other than navigate, or a frame) is refused. A script on
 *     the public site shares this origin; this stops it silently fetch()ing an
 *     admin page with the admin's cookie. Browsers without the headers pass.
 *   - A plugin never sees the admin cookies: they are removed from the request
 *     it is given, and any Set-Cookie for them in its response is dropped.
 *   - Every response is no-store, nosniff and unframeable; an HTML page gets a
 *     CSP that allows script only from Turnstile, unless the plugin set its own.
 *
 * Env:
 *   ADMIN_DB              D1: login state (and formsPlugin's workflow log): db/migrations
 *   ADMIN_USERS           secret JSON allowlist - see auth.js parseUsers
 *   ADMIN_SENDER          From: address of the login-code email
 *   BREVO_API_KEY         secret: send email through Brevo (preferred when set)
 *   MAILTRAP_API_TOKEN    secret: or through Mailtrap, when BREVO_API_KEY is not set
 *   TURNSTILE_SITE_KEY / TURNSTILE_SECRET_KEY
 *   NTFY_SERVER           optional, default https://ntfy.sh
 *   NTFY_TOKEN            optional secret, for a server with access control
 *   DRY_RUN               "true" prints codes (localhost only) instead of sending
 *   ADMIN_ROOT            optional override of config.root
 *   ADMIN_SESSION_TTL_S   optional, seconds: a session's absolute limit (auth.js SESSION_TTL_S)
 *   ADMIN_SESSION_IDLE_S  optional, seconds: its idle limit (auth.js SESSION_IDLE_S)
 */

import {
  parseUsers, mergeUsers, sessionLimits, startLogin, challengeStage, verifyCode, resendNtfyCode, getSession, endSession,
  CODE_TTL_S, NTFY_TTL_S,
} from "./auth.js";
import { sendEmailCode, sendNtfyCode } from "./deliver.js";
import { verifyTurnstile } from "./turnstile.js";
import { DEFAULT_TEMPLATES, DEFAULT_COPY, TOKENS } from "./templates.js";
import { coreChecks, coreFlags } from "./modules/health.js";
import { dateFormatters } from "./dates.js";
import { CSP } from "./csp.js";
import { checkTile, sortTiles, healthTile, loginsTile } from "./tiles.js";
import { attemptOf, listAttempts, loginSummary, logStep, pruneLog, whoFor } from "./modules/logins.js";

const CHALLENGE_COOKIE = "__Host-admin-ch";
const SESSION_COOKIE = "__Host-admin-s";
const MEMBER_COOKIE = "__Host-member-s";
const ADMIN_COOKIES = new Set([CHALLENGE_COOKIE, SESSION_COOKIE, MEMBER_COOKIE]);
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

/** A member's landing path: on this origin, never `//host` or `/\host`, or "/" instead. */
export function safeLanding(path) {
  const p = String(path ?? "");
  return /^\/(?![\/\\])[^\s\\]*$/.test(p) ? p : "/";
}


// Always set, whatever a plugin says: admin data is never cached, sniffed or framed.
const FORCED_HEADERS = {
  "cache-control": "no-store",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
};
const DEFAULT_HEADERS = {
  "content-security-policy": CSP,
  // NOT no-referrer: under it browsers send `Origin: null` on every form POST,
  // even same-origin, and the Origin check below refuses them all.
  // same-origin still sends nothing to any other site.
  "referrer-policy": "same-origin",
};

const ROOT = /^(\/[a-z0-9_-]+)+$/;
const PLUGIN_ID = /^[a-z0-9-]{1,40}$/;
const MOUNT = /^\/[a-z0-9-]{1,40}$/;
const RESERVED = new Set(["/login", "/logout", "/health", "/checks", "/logins"]);
const HOOKS = ["fetch", "dashboard", "health", "flags"];

export function normaliseRoot(r) {
  const root = String(r ?? "").replace(/\/+$/, "");
  if (!ROOT.test(root)) throw new Error(`admin root "${r}" must look like /admin or /staff/admin`);
  return root;
}

function checkConfig(config) {
  const { site } = config;
  if (!site?.name || !site?.url) throw new Error("createAdmin: config.site needs name and url");
  const theme = site.theme?.dark || site.theme?.light;
  const missing = TOKENS.filter((k) => !theme?.[k]);
  if (missing.length) throw new Error(`createAdmin: site.theme is missing ${missing.join(", ")}`);
  const order = config.dashboard?.order;
  if (order !== undefined && (!Array.isArray(order) || order.some((id) => typeof id !== "string"))) {
    throw new Error("createAdmin: dashboard.order must be an array of tile ids");
  }
  const m = config.members;
  if (m !== undefined) {
    if (!m || typeof m.landing !== "function") throw new Error("createAdmin: members.landing must be a function (member) => path");
    if (m.usersVar !== undefined && !ENV_NAME.test(m.usersVar)) throw new Error(`createAdmin: members.usersVar must match ${ENV_NAME}`);
  }
  if (config.pushCode !== undefined && typeof config.pushCode !== "boolean") {
    throw new Error("createAdmin: pushCode must be true or false");
  }
  if (config.pushCode === true && config.requireSecondFactor !== false) {
    // Both codes would reach the phone: the phone alone would sign in.
    throw new Error("createAdmin: pushCode needs requireSecondFactor: false");
  }
  if (config.forms || config.workflows || config.views) {
    throw new Error("createAdmin: forms, workflows and views moved into a plugin - " +
      "plugins: [formsPlugin({ toRecord, list, workflows, views })]");
  }
}

export function normalisePlugins(list = []) {
  const ids = new Set();
  const paths = new Set();
  return list.map((p) => {
    const where = `createAdmin: plugin "${p?.id}"`;
    if (!PLUGIN_ID.test(p?.id ?? "")) throw new Error(`${where}: id must match ${PLUGIN_ID}`);
    if (ids.has(p.id)) throw new Error(`${where}: id is used twice`);
    ids.add(p.id);
    for (const k of HOOKS) {
      if (p[k] !== undefined && typeof p[k] !== "function") throw new Error(`${where}: ${k} must be a function`);
    }
    if ((p.path === undefined) !== (p.fetch === undefined)) throw new Error(`${where}: path and fetch go together`);
    if (p.path !== undefined) {
      if (!MOUNT.test(p.path) || RESERVED.has(p.path)) throw new Error(`${where}: path "${p.path}" must be one segment like /forms, not ${[...RESERVED].join(" ")}`);
      if (paths.has(p.path)) throw new Error(`${where}: path "${p.path}" is used twice`);
      paths.add(p.path);
    }
    return p;
  });
}

function cookie(name, value, maxAge) {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

function readCookies(request) {
  const out = {};
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function respond(body, { status = 200, cookies = [], type = "text/html; charset=utf-8", headers = {} } = {}) {
  const h = new Headers({ "content-type": type, ...DEFAULT_HEADERS, ...headers, ...FORCED_HEADERS });
  for (const c of cookies) h.append("set-cookie", c);
  return new Response(body, { status, headers: h });
}

const text = (body, status, headers = {}) => respond(body, { status, type: "text/plain; charset=utf-8", headers });

const redirect = (location, cookies = []) =>
  respond(null, { status: 303, cookies, headers: { location } });

/** The request a plugin sees: the same, minus the admin's own cookies. */
function withoutAdminCookies(request) {
  const kept = (request.headers.get("cookie") || "").split(";").map((s) => s.trim())
    .filter((s) => s && !ADMIN_COOKIES.has(s.split("=")[0].trim()));
  const headers = new Headers(request.headers);
  if (kept.length) headers.set("cookie", kept.join("; "));
  else headers.delete("cookie");
  return new Request(request, { headers });
}

/** A plugin's response with the core's headers forced on and admin cookies kept out. */
function harden(res) {
  const h = new Headers();
  for (const [k, v] of res.headers) {
    if (k === "set-cookie") continue;
    h.append(k, v);
  }
  for (const c of res.headers.getSetCookie?.() ?? []) {
    if (!ADMIN_COOKIES.has(c.split("=")[0].trim())) h.append("set-cookie", c);
  }
  for (const [k, v] of Object.entries(DEFAULT_HEADERS)) if (!h.has(k)) h.set(k, v);
  for (const [k, v] of Object.entries(FORCED_HEADERS)) h.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

/**
 * Fetch Metadata: true for a browser request that is not a top-level
 * navigation - a fetch()/XHR, a subresource, or a frame. Absent headers (an old
 * browser, curl) pass: the cookies and the Origin check still apply.
 */
function notANavigation(request) {
  const mode = request.headers.get("sec-fetch-mode");
  const dest = request.headers.get("sec-fetch-dest");
  return (mode !== null && mode !== "navigate") || (dest !== null && dest !== "document");
}

const ntfyFailed = (sent) =>
  `Your phone code could not be sent (${sent.reason}). Wait a minute, then use "Send a new phone code".`;

function timeFormatter(lang, timeZone) {
  const f = new Intl.DateTimeFormat(lang || "en", { timeZone, dateStyle: "medium", timeStyle: "short" });
  return (iso) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? String(iso ?? "") : f.format(d);
  };
}

/** A plugin hook's result, or `fallback` (logged) if it throws. */
async function guarded(p, hook, fallback, run) {
  try {
    return await run();
  } catch (err) {
    console.log(`[admin] plugin ${p.id} ${hook} failed: ${err.stack || err.message}`);
    return fallback;
  }
}

export function createAdmin(config) {
  checkConfig(config);
  const plugins = normalisePlugins(config.plugins);
  const templates = Object.assign({}, DEFAULT_TEMPLATES, ...plugins.map((p) => p.templates ?? {}), config.templates);
  const copy = { ...DEFAULT_COPY, ...config.copy };
  const fmtTime = timeFormatter(config.site.lang, config.timeZone || "UTC");
  const { fmtDate, fmtDateTime } = dateFormatters(config.timeZone || "UTC");
  const configRoot = normaliseRoot(config.root ?? "/admin");
  const secondFactor = config.requireSecondFactor !== false;
  const codeInSubject = config.codeInSubject === true;
  const pushCode = config.pushCode === true;
  const liveHost = new URL(config.site.url).host;
  const tileOrder = config.dashboard?.order ?? [];
  const members = config.members ? { usersVar: config.members.usersVar ?? "MEMBER_USERS", landing: config.members.landing } : null;

  /** The admins, the members, and everyone who may sign in (admins first). Malformed = empty, logged. */
  const lists = (env) => {
    const { users: admins, error } = parseUsers(env.ADMIN_USERS);
    if (error) console.log(`[admin] ${error} - no admin can sign in`);
    let memberUsers = new Map();
    if (members) {
      const parsed = parseUsers(env[members.usersVar], { role: "member", name: members.usersVar });
      if (parsed.error) console.log(`[admin] ${parsed.error} - no member can sign in`);
      memberUsers = parsed.users;
    }
    return { admins, members: memberUsers, everyone: mergeUsers(admins, memberUsers) };
  };
  const landingFor = (member) => {
    try { return safeLanding(members.landing({ email: member.email, name: member.name })); } catch { return "/"; }
  };

  return {
    /**
     * Who this request is signed in as: {role: "admin", email}, {role: "member",
     * email, name} or null. For the consumer's own Worker code - see MEMBERS.
     */
    async whoami(request, env) {
      const db = env.ADMIN_DB;
      if (!db) return null;
      const jar = readCookies(request);
      const limits = sessionLimits(env);
      const l = lists(env);
      const admin = await getSession({ db, users: l.admins, limits, token: jar[SESSION_COOKIE] });
      if (admin) return admin;
      if (!members) return null;
      return getSession({ db, users: l.members, role: "member", limits, token: jar[MEMBER_COOKIE] });
    },

    async fetch(request, env, ctx) {
      const url = new URL(request.url);
      const root = env.ADMIN_ROOT ? normaliseRoot(env.ADMIN_ROOT) : configRoot;
      if (url.pathname !== root && !url.pathname.startsWith(`${root}/`)) return text("Not found", 404);
      const path = url.pathname.slice(root.length).replace(/\/+$/, "") || "/";
      const method = request.method;
      const GET = method === "GET" || method === "HEAD";

      if (!GET && method !== "POST") return text("Method not allowed", 405, { allow: "GET, HEAD, POST" });
      if (method === "POST" && request.headers.get("origin") !== url.origin) return text("Forbidden", 403);

      if (path === "/health" && GET) {
        const flags = await coreFlags(env, { secondFactor, pushCode });
        for (const p of plugins.filter((x) => x.flags)) {
          Object.assign(flags, await guarded(p, "flags", {}, () => p.flags(env)));
        }
        return respond(JSON.stringify({ ok: true, ...flags }), { type: "application/json; charset=utf-8" });
      }

      if (notANavigation(request)) return text("Forbidden", 403);

      const nav = plugins.filter((p) => p.path && p.label).map((p) => ({ href: `${root}${p.path}`, label: p.label }));
      const c = {
        site: config.site, copy, root, base: root, nav, user: null, t: templates, fmtTime, fmtDate, fmtDateTime, secondFactor,
        host: url.host, liveHost, isLive: url.host === liveHost,
      };
      const pageFor = (ctxt) => (title, body, opts = {}) =>
        respond(String(templates.layout(ctxt, { title, body, turnstile: opts.turnstile, wide: opts.wide })), opts);
      const page = pageFor(c);

      const db = env.ADMIN_DB;
      if (!db) {
        return page("Not configured", templates.message(c, { heading: "Not configured", text: "The admin database is not bound." }), { status: 503 });
      }
      // `users` = the admins: every page below the sign-in wants one. `everyone`
      // (admins first, then members) is who the sign-in itself accepts.
      const { admins: users, members: memberUsers, everyone } = lists(env);
      const limits = sessionLimits(env);
      const memberSession = () => members
        ? getSession({ db, users: memberUsers, role: "member", limits, token: jar[MEMBER_COOKIE] }) : null;
      const jar = readCookies(request);
      const clearChallenge = cookie(CHALLENGE_COOKIE, "", 0);
      // The sign-in log (modules/logins.js): never throws, never changes a response.
      const log = (attempt, who, step, detail = "") => logStep(db, { origin: url.origin, attempt, who, step, detail });

      // ── sign in ────────────────────────────────────────────────────────────
      if (path === "/login") {
        const siteKey = env.TURNSTILE_SITE_KEY || "";
        if (GET) {
          if (await getSession({ db, users, limits, token: jar[SESSION_COOKIE] })) return redirect(root);
          const member = await memberSession();
          if (member) return redirect(landingFor(member));
          const error = url.searchParams.has("restart")
            ? "That sign-in expired or had too many wrong codes. Please start again." : "";
          return page("Sign in", templates.loginEmail(c, { error, siteKey }), { turnstile: true });
        }
        const form = await request.formData();
        const email = String(form.get("email") ?? "").slice(0, 254);
        const ts = await verifyTurnstile(form.get("cf-turnstile-response"), env.TURNSTILE_SECRET_KEY, url.hostname);
        if (!ts.ok) {
          console.log(`[admin] login refused: turnstile ${ts.reason}`);
          await log("", whoFor(everyone, email), "turnstile-refused", ts.reason);
          return page("Sign in", templates.loginEmail(c, {
            error: "The anti-spam check did not pass. Please try again.", email, siteKey,
          }), { status: 400, turnstile: true });
        }
        const { challengeId, deliver, limited } = await startLogin({ db, users: everyone, email });
        // The same two writes for every address: the log adds no timing difference.
        const attempt = await attemptOf(challengeId);
        await pruneLog(db);
        await log(attempt, whoFor(everyone, email), "code-requested",
          deliver ? "" : limited && everyone.has(String(email).trim().toLowerCase()) ? "a send limit was hit: no code sent" : "no code sent");
        if (deliver) {
          ctx.waitUntil(sendEmailCode({
            env, site: config.site, request, to: deliver.email, code: deliver.code, minutes: CODE_TTL_S / 60, secondFactor, codeInSubject,
          }).then((r) => log(attempt, deliver.email, r?.ok ? "code-emailed" : "code-not-sent", r?.ok ? (r.dryRun ? "dry run" : "") : r?.reason))
            .catch((err) => {
              console.log(`[admin] email code failed: ${err.message}`);
              return log(attempt, deliver.email, "code-not-sent", err.message);
            }));
          if (pushCode && deliver.ntfyTopic) {
            // The same code, also to the phone. waitUntil like the email; a failure is only logged.
            ctx.waitUntil(sendNtfyCode({
              env, site: config.site, request, topic: deliver.ntfyTopic, code: deliver.code, minutes: CODE_TTL_S / 60,
            }).then((r) => log(attempt, deliver.email, r?.ok ? "code-pushed" : "code-not-pushed", r?.ok ? "" : r?.reason))
              .catch((err) => {
                console.log(`[admin] push code failed: ${err.message}`);
                return log(attempt, deliver.email, "code-not-pushed", err.message);
              }));
          }
        }
        return redirect(`${root}/login/code`, [cookie(CHALLENGE_COOKIE, challengeId, CODE_TTL_S)]);
      }

      if (path === "/login/code") {
        const challengeId = jar[CHALLENGE_COOKIE];
        if (GET) {
          const stage = await challengeStage({ db, challengeId });
          if (!stage) return redirect(`${root}/login`, [clearChallenge]);
          return page("Sign in", templates.loginCode(c, { stage }));
        }
        const form = await request.formData();
        const r = await verifyCode({ db, users: everyone, challengeId, code: form.get("code"), secondFactor, limits });
        const attempt = await attemptOf(challengeId);
        const who = r.email ? whoFor(everyone, r.email) : "";
        if (!r.ok) {
          if (r.reason === "no-challenge") await log(attempt, who, "expired", "a code was entered after the sign-in had ended");
          else await log(attempt, who, r.reason === "wrong-code" ? "wrong-code" : "refused", r.why);
          if (r.reason !== "wrong-code") return redirect(`${root}/login?restart=1`, [clearChallenge]);
          const stage = await challengeStage({ db, challengeId });
          return page("Sign in", templates.loginCode(c, {
            stage,
            error: `That code is not right. ${r.attemptsLeft} attempt${r.attemptsLeft === 1 ? "" : "s"} left.`,
          }), { status: 400 });
        }
        if (secondFactor) {
          if (r.ntfy) {
            // Awaited, not waitUntil: see sendNtfyCode for why this one is shown.
            const sent = await sendNtfyCode({
              env, site: config.site, request, topic: r.ntfy.topic, code: r.ntfy.code, minutes: NTFY_TTL_S / 60,
            });
            await log(attempt, who, sent.ok ? "phone-code-sent" : "phone-code-not-sent", sent.ok ? "email code right" : sent.reason);
            if (!sent.ok) return page("Sign in", templates.loginCode(c, { stage: "ntfy", error: ntfyFailed(sent) }), { status: 502 });
            return redirect(`${root}/login/code`);
          }
        }
        if (r.session.role === "member") {
          console.log(`[admin] member signed in: ${r.session.email}`);
          await log(attempt, who, "signed-in", "member");
          return redirect(landingFor(r.session), [clearChallenge, cookie(MEMBER_COOKIE, r.session.token, r.session.maxAge)]);
        }
        console.log(`[admin] signed in: ${r.session.email}`);
        await log(attempt, who, "signed-in");
        return redirect(root, [clearChallenge, cookie(SESSION_COOKIE, r.session.token, r.session.maxAge)]);
      }

      if (secondFactor) {
        if (path === "/login/resend" && method === "POST") {
          const r = await resendNtfyCode({ db, users: everyone, challengeId: jar[CHALLENGE_COOKIE] });
          const attempt = await attemptOf(jar[CHALLENGE_COOKIE]);
          if (!r.ok && r.reason === "no-challenge") return redirect(`${root}/login?restart=1`, [clearChallenge]);
          if (!r.ok) {
            await log(attempt, r.email ?? "", "refused", "phone code resends used up");
            return page("Sign in", templates.loginCode(c, {
              stage: "ntfy", error: "No more phone codes can be sent for this sign-in. Please start again later.",
            }), { status: 429 });
          }
          const sent = await sendNtfyCode({
            env, site: config.site, request, topic: r.ntfy.topic, code: r.ntfy.code, minutes: NTFY_TTL_S / 60,
          });
          await log(attempt, r.email ?? "", sent.ok ? "phone-code-sent" : "phone-code-not-sent", sent.ok ? "resent" : sent.reason);
          if (!sent.ok) return page("Sign in", templates.loginCode(c, { stage: "ntfy", error: ntfyFailed(sent) }), { status: 502 });
          return page("Sign in", templates.loginCode(c, {
            stage: "ntfy", notice: "A new code has been sent to your phone. Earlier codes no longer work.",
          }));
        }
      }

      // Ends whichever sessions this browser holds, admin and member.
      if (path === "/logout" && method === "POST") {
        const cleared = [cookie(SESSION_COOKIE, "", 0)];
        for (const token of [jar[SESSION_COOKIE], members ? jar[MEMBER_COOKIE] : undefined]) {
          const ended = await endSession({ db, token });
          if (ended) await log(ended.attempt, ended.email, "signed-out");
        }
        if (members) cleared.push(cookie(MEMBER_COOKIE, "", 0));
        return redirect(`${root}/login`, cleared);
      }

      // ── everything below needs a session ──────────────────────────────────
      const user = await getSession({ db, users, limits, token: jar[SESSION_COOKIE] });
      if (!user) {
        return GET ? redirect(`${root}/login`, [cookie(SESSION_COOKIE, "", 0)]) : text("Forbidden", 403);
      }
      c.user = user;
      const notFound = () => page("Not found", templates.message(c, { heading: "Not found", text: "There is nothing at this address." }), { status: 404 });

      const adminFor = (p, subPath = "/") => {
        const pc = { ...c, base: `${root}${p.path ?? ""}` };
        return {
          user, root, base: pc.base, path: subPath, url, c: pc, t: templates,
          page: pageFor(pc), redirect: (location) => redirect(location), notFound,
        };
      };
      const call = async (p, hook, subPath) => {
        try {
          const res = await p[hook](withoutAdminCookies(request), env, ctx, adminFor(p, subPath));
          return res == null ? null : harden(res);
        } catch (err) {
          console.log(`[admin] plugin ${p.id} ${hook} ${url.pathname} failed: ${err.stack || err.message}`);
          return page("Unavailable", templates.message(c, { heading: "Unavailable", text: "Something went wrong. The Worker log has the detail." }), { status: 503 });
        }
      };

      const checks = () => Promise.all([
        coreChecks(env, { secondFactor, pushCode, membersVar: members?.usersVar }),
        ...plugins.filter((p) => p.health).map((p) => guarded(p, "health",
          [{ name: `Plugin: ${p.label || p.id}`, ok: false, detail: "its health check failed - see the Worker log" }],
          () => p.health(env, adminFor(p)))),
      ]).then((all) => all.flat());

      if (path === "/" || path === "/checks" || path === "/logins") {
        if (!GET) return text("Method not allowed", 405, { allow: "GET, HEAD" });
        if (path === "/checks") return page(copy.healthTile, templates.healthPage(c, { checks: await checks() }));
        if (path === "/logins") {
          const before = Number(url.searchParams.get("before"));
          const list = await listAttempts(db, { origin: url.origin, before: Number.isInteger(before) && before > 0 ? before : null })
            .catch((err) => { console.log(`[admin] sign-in log unreadable: ${err.message}`); return null; });
          return page(copy.loginsTile, templates.loginsPage(c, { ...(list ?? { attempts: [], next: null }), unreadable: !list, older: url.searchParams.has("before") }), { wide: true });
        }
        const [all, extra, logins] = await Promise.all([
          checks(),
          Promise.all(plugins.filter((p) => p.dashboard).map(async (p) => {
            const tiles = await guarded(p, "dashboard", [], () => p.dashboard(env, adminFor(p)));
            if (!Array.isArray(tiles)) {
              console.log(`[admin] plugin ${p.id} dashboard: must return an array of tiles - ignored`);
              return [];
            }
            return tiles.map((t) => checkTile(t, `plugin ${p.id}`)).filter(Boolean);
          })),
          loginSummary(db, { origin: url.origin }).catch((err) => { console.log(`[admin] sign-in log unreadable: ${err.message}`); return null; }),
        ]);
        const tiles = sortTiles([
          healthTile(all, { title: copy.healthTile, href: `${root}/checks` }),
          loginsTile(logins, { title: copy.loginsTile, href: `${root}/logins`, fmtDateTime }),
          ...extra.flat(),
        ], tileOrder);
        return page("Dashboard", templates.dashboard(c, { tiles }));
      }

      const p = plugins.find((x) => x.path && (path === x.path || path.startsWith(`${x.path}/`)));
      if (!p) return notFound();
      return (await call(p, "fetch", path.slice(p.path.length) || "/")) ?? notFound();
    },
  };
}
