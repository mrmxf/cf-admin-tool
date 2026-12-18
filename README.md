# cf-admin-tool

A small admin area for a static site, as a Cloudflare Worker: a sign-in for an
allowlist of people (an emailed code, optionally a second code by push), a
dashboard, and a router that mounts **plugins** - Worker-shaped handlers that
only ever see signed-in requests.

One plugin ships with it: `formsPlugin`, a read-only browser over the
submission log written by [cf-form-mailer](https://github.com/mrmxf/cf-form-mailer),
with views and workflows.

No dependencies. BSD-3-Clause.

## Using it

```js
import { createAdmin, formsPlugin, approvalWorkflow } from "@mrmxf/cf-admin-tool";
import { toRecord } from "@mrmxf/cf-form-mailer";
import { SITE } from "../../site.js";          // the same site.js the forms use

export default createAdmin({
  root: "/admin",                               // ADMIN_ROOT var overrides
  site: SITE,                                   // name, url, lang, fonts, theme (11 tokens)
  timeZone: "Europe/London",                    // how times are shown
  requireSecondFactor: true,                    // the push code after the emailed one
  codeInSubject: false,                         // true: subject "123456 is your <name> code"
  pushCode: false,                              // true: the emailed code also to a user's ntfyTopic
  members: { usersVar: "MEMBER_USERS",          // optional: a second list (see Members)
             landing: (m) => `/u/${m.name}` },
  copy: { dashboardIntro: "...", healthTile: "Health" },  // any key of DEFAULT_COPY
  dashboard: { order: ["admin-health"] },       // optional: tile ids first; the rest alphabetical
  templates: { header: (ctx) => html`...` },    // any template, core or plugin, by name
  plugins: [
    formsPlugin({
      toRecord,                                 // required: the engine's row -> record
      list: [{ id: "contact", label: "Contact", path: "/forms/contact", service: "FORM_CONTACT" }],
      workflows: [{ id: "reply", label: "Reply", description: "...", forms: ["contact"] }],
      views: [{ id: "contact", label: "Contact", form: "contact",
        columns: [{ label: "Email", answer: "email" }, { label: "Reply", workflow: "reply" }] }],
    }),
  ],
});
```

Install it pinned to a tag, as the form engine is: `"@mrmxf/cf-admin-tool": "github:mrmxf/cf-admin-tool#0.4.0"`.
Tags have no leading `v`.

## Routes

| Route | Signed in | What |
|---|---|---|
| `GET <root>/health` | no | JSON flags only: `adminDb`, `usersConfigured`, `mailConfigured`, `turnstileConfigured`, `dryRun`, `secondFactor`, plus each plugin's `flags()` |
| `GET/POST <root>/login` | no | step 0: email address + Turnstile |
| `GET/POST <root>/login/code` | no | step 1: the emailed code; step 2: the push code |
| `POST <root>/login/resend` | no | a new push code (second factor on only) |
| `POST <root>/logout` | yes | |
| `GET <root>` | yes | the dashboard: tiles only (below) |
| `GET <root>/checks` | yes | every health check, as a table; the health tile links here |
| `GET <root>/logins[?before=N]` | yes | the sign-in log: 10 attempts a page, each with all its steps; **More** for the next 10 |
| `* <root><plugin.path>/...` | yes | the plugin's `fetch()` |

There is no public plugin route.

## Plugins

A plugin is an object shaped like a Worker, mounted at ONE path segment:

```js
const notes = {
  id: "notes",                    // [a-z0-9-], unique
  path: "/notes",                 // <root>/notes/...; not /login, /logout, /health, /checks, /logins
  label: "Notes",                 // a link in the header nav (omit for none)

  // Required with `path`. The usual Worker signature plus `admin`. Return a
  // Response, or null for the admin's own 404 page.
  async fetch(request, env, ctx, admin) {
    if (admin.path !== "/") return null;
    return admin.page("Notes", admin.t.notesPage(admin.c, { who: admin.user.email }));
  },

  async dashboard(env, admin) {                                              // optional: tiles
    return [{ id: "notes", title: "📝notes", href: admin.base, lines: ["3 new"], tone: "ok" }];
  },
  async health(env, admin) { return [{ name: "Notes", ok: true, detail: "fine" }]; }, // optional
  async flags(env) { return { notesDb: true }; },                             // optional, PUBLIC
  templates: { notesPage: (ctx, { who }) => html`<h1>Notes for ${who}</h1>` }, // optional defaults
};
```

`admin` is:

| | |
|---|---|
| `user` | `{email}` - always set: a plugin is only called for a signed-in user |
| `root`, `base` | `/admin`, and `/admin/notes` (root + path) |
| `path` | the path inside the mount, `/` at least: `/admin/notes/a/b` gives `/a/b` |
| `url` | the request's `URL` |
| `c`, `t` | the template context (`c.base` is the plugin's) and the merged template set |
| `page(title, body, {status, wide})` | a whole page in the admin's layout, with its headers |
| `redirect(location)`, `notFound()` | |

Templates a plugin ships are defaults: `config.templates` overrides them by
name, like the core's. A throw from `fetch()` is logged and becomes a generic
503; from `health()`, a failed check; from `dashboard()`, no tiles.

### The dashboard: tiles

The dashboard is tiles and nothing else. A tile is a plain object, drawn by the
one `dashboardTile` template:

```js
{ id: "notes",            // [a-z0-9-], unique on the dashboard
  title: "📝notes",       // the heading, and what it sorts by
  href: "/admin/notes",   // optional: the heading links here (a path on this site)
  lines: ["3 new"],       // optional: strings or html``, one <p> each, escaped
  tone: "ok" }            // optional: "ok" | "warn" | "bad" - the edge colour
```

`dashboard()` returns an **array** of them. Anything else (html, as before
0.4.0) is logged and dropped, as is a malformed tile. The core adds two:
`admin-health` (titled `copy.healthTile`): all checks passing, or how many fail,
linked to `<root>/checks`; it is `bad` while any check fails. And `admin-logins`
(titled `copy.loginsTile`, default "Sign-ins"): the latest attempt and the last
24 hours' sign-ins and refusals, linked to `<root>/logins`; `warn` after a refusal.

**Order:** `config.dashboard.order` lists tile ids to show first, in that order;
every other tile follows alphabetically by title, ignoring any leading emoji or
symbols (`sortKey`: "🅿️status" sorts as "status").

### Building blocks for a consumer's own plugins

Exported for plugins that are not formsPlugin - a phone list, a settings page:

| | |
|---|---|
| `allSubmissions(FORM_DB, {formId, origin, outcome, toRecord, max})` | every matching row (pages joined, default cap 2000), read-only like all of FORM_DB |
| `listSubmissions(...)` | one page of 50 |
| `withEvents(ADMIN_DB, {origin, form, records})` | the records made ACTIVE, their logged events added |
| `latestEvents(ADMIN_DB, {origin, form, workflow})` | Map uid -> the latest event of one workflow, for counting across all submissions in one query |
| `sendMail({env, request, from, fromName, to, cc, replyTo, subject, text, html, category, attachments})` | fails closed, `{ok}` or `{ok: false, reason}`. `attachments` are Mailtrap's shape; an inline image is `<img src="cid:...">` (Mailtrap only: Brevo gets it as a plain attachment). With `mailBody`, `mailDocument`, `escapeMd`, `markdownHelp`, `markdownPane` and `markdownMode` (`PREVIEW_SCRIPT` is deprecated), what a consumer needs for its own email workflow |
| `getSubmission(FORM_DB, {formId, origin, uid, toRecord})` | one record on this origin, or null |
| `eventLog(ADMIN_DB, {origin, form, workflow})` | every event of one workflow, oldest first, `[{uid, event, status, at}]`, to replay what happened |
| `appendEvent(ADMIN_DB, {origin, form, uid, actor, event})`, `checkEvent(id, event)` | for a plugin that creates its own record: `checkEvent` first. Anything acting on an existing record is a workflow, and formsPlugin writes its event |
| `workflowEvent(record, id)`, `eventText(e)` | a record's latest event of a workflow, and its display text |
| `readSetting`, `settingHistory`, `appendSetting` | settings, below |
| `cspWithScripts(sources)` | a CSP allowing exactly these inline scripts, for a plugin page that sets its own |

A plugin never writes a workflow event itself: it links or POSTs to the
workflow (`<root>/forms/<form>/<uid>/run/<wf>`) and the workflow's `next` brings
the browser back (Workflows, below).

**Settings** are values an admin changes, e.g. a limit: `settings_events` in
`ADMIN_DB` (migration 0005), append-only like the workflow log - a change is a
new row with who (`actor`), why (`details`) and when; the latest row per
`(origin, key)` is the value. Values are strings; the consumer checks and parses
them. `readSetting` returns `null` for a key never set, so the consumer decides
the default.

**What the core enforces on every plugin** (see Security):

- `fetch()` runs only after the session check, for GET, HEAD and POST, and a
  POST only with the page's own `Origin`.
- The request it is given has the admin's cookies REMOVED, so a plugin that
  forwards it (to a service binding, say) cannot leak the session.
- Its response gets `cache-control: no-store`, `x-frame-options: DENY` and
  `x-content-type-options: nosniff` whatever it set, the admin CSP and referrer
  policy unless it set its own, and any `Set-Cookie` for the admin's cookies is
  dropped.
- Only top-level navigations reach it (Fetch Metadata): there is no script on
  admin pages, so no plugin endpoint can be `fetch()`ed from a browser.

## Signing in

1. The visitor types an email address. **Every** address gets a challenge, a
   cookie and the "check your email" page, and the same database work, so
   neither the page nor its timing says who is on the list. Only an address on
   `ADMIN_USERS` is actually sent a code: at most 3 per 15 minutes and 10 per
   day. The email is sent in `ctx.waitUntil`, after the response.
2. The six-digit email code. 5 wrong tries burn the challenge; it lasts 10
   minutes. 20 wrong codes in a day for one address lock it until the day is up
   (see Security).
3. With `requireSecondFactor` on (the default), a second code is pushed to the
   person's **ntfy** topic; 5 minutes, 5 tries. This push is awaited: if ntfy
   refuses it, the page says so, with ntfy's reason, and offers "Send a new
   phone code" (3 per sign-in). That reveals nothing: the email step has
   already proved the address.

   `requireSecondFactor: false` skips step 3: the emailed code alone signs in,
   no push is sent and `ntfyTopic` is optional. Every line of the second factor
   sits inside an `if (secondFactor) {}` block (auth.js `verifyCode`,
   handler.js), so a different channel replaces only those.

   `pushCode: true` (needs `requireSecondFactor: false`) sends the SAME
   emailed code to the user's ntfy topic as well: a second channel, not a
   second factor. Anyone on `ADMIN_USERS` or the members' list with an
   `ntfyTopic` gets it (0.13.0: members too); someone without a topic and
   unknown addresses get the email alone. The push is titled
   "<name> sign-in code", never "admin".
   The push goes out in `ctx.waitUntil` like the email, and a failure (ntfy.sh
   answering 429, below) is only logged, as "code push not sent": the email is
   still the way in. `/health` shows `pushCode`.

   The email's subject is "<name> admin login code". `codeInSubject: true`
   makes it "123456 is your <name> code", so a phone or desktop notification
   shows the code without opening the mail. The cost: the code is then on the
   lock screen and in notification history. Opt in only.
4. A session: 18 hours at most, 3 hours idle (vars `ADMIN_SESSION_TTL_S`,
   `ADMIN_SESSION_IDLE_S` override). `__Host-` cookies, HttpOnly, Secure,
   SameSite=Strict. Taking someone off `ADMIN_USERS` ends their session at the
   next request.

Codes and session tokens are stored only as SHA-256 hashes; rate limits are
keyed by a hash of the address. No IP address is stored anywhere.

### Members (optional, >= 0.11.0)

`config.members` lets a second list sign in through the same `<root>/login`,
for pages of the consumer's own outside the admin area:

```js
members: { usersVar: "REGULAR_USERS", landing: (member) => `/u/${member.name}` }
```

`env[usersVar]` (default `MEMBER_USERS`; a secret) is
`[{"email": "...", "name": "jay"}]`. `name` is required, unique and matches
`[a-z0-9-]{1,40}`, so it is safe in a path. `ntfyTopic` is optional and checked as
an admin's is (a bad one empties the list): with `pushCode` the member's code also
goes there. The admins are tried first: an
address on both lists is an admin. A member

- signs in on the emailed code alone: the second factor guards the admin area;
- gets the `__Host-member-s` cookie, never `__Host-admin-s`, and is sent to
  `landing(member)`. A landing that is not a path on this origin (`//host`,
  `https://...`, or a throw) becomes `/`;
- never gets into the admin area: every page under the root wants an admin
  session, and a session row carries its role (migration 0007), so a member's
  token in the admin cookie is still not an admin;
- is signed out by `POST <root>/logout`, which ends both kinds of session.

The consumer's own pages ask `app.whoami(request, env)`: `{role: "admin",
email}`, `{role: "member", email, name}` or `null`. It is a method, not a
route: expose it from the admin Worker over RPC (a `WorkerEntrypoint` a site
Worker binds to), never as a public URL. Taking someone off the list ends their
session at the next request, as for admins. The default `copy.loginIntro` says
"admin list"; a consumer with members will want its own.

**The sign-in log** (`auth_events`, migration 0006; `src/modules/logins.js`)
records every step of every attempt, per origin: code requested (and whether a
limit stopped it), code emailed or not, wrong code, refused (why), expired,
phone code sent or not, signed in, signed out, and Turnstile refusals. An
attempt is keyed by a hash of its challenge id, never the id (a live cookie);
a session remembers it, so signing out joins the same group. An address on
`ADMIN_USERS` is logged as itself, any other masked (`j***@g***.com (not on the
list)`). The visitor is never told more than before, and the same writes happen
for every address. A write that fails is logged to the console and never stops a
sign-in. Rows older than 90 days are deleted at the next attempt.

`ADMIN_USERS` (a secret) is JSON:

```json
[{ "email": "someone@example.org", "ntfyTopic": "a-long-random-topic-name" }]
```

On ntfy.sh **the topic name is the password**: anyone who knows it can read that
person's codes. Make it long and random (`openssl rand -hex 16`, or 20 characters of
lowercase Crockford base32, `0-9a-hjkmnp-tv-z`: 100 bits, no characters that
look alike or break a command line), and keep it
only in the secret. For a self-hosted ntfy with access control, set
`NTFY_SERVER` and the `NTFY_TOKEN` secret. A malformed list means nobody can
sign in (fail closed); `/health` shows `usersConfigured: false`.

**ntfy.sh rate-limits by IP address** unless the account has a paid tier
(`GET /v1/account` with the token shows `limits.basis`: `ip` or `tier`). A
Worker's outbound requests come from Cloudflare addresses shared with other
Workers, so free ntfy.sh can answer `429`, and an access token on a free account
does not change that. The options are a paid ntfy.sh tier with `NTFY_TOKEN`, or
a self-hosted ntfy (`NTFY_SERVER` + `NTFY_TOKEN`).

## Security

**Serve the admin on its own hostname if the public site runs anyone else's
JavaScript.** The session cookie is `__Host-` (so `Path=/`) and SameSite=Strict:
it is sent with every request to the admin's hostname, and the browser treats
any page on that hostname as the same origin as the admin. Analytics, a chat
widget or a compromised dependency on the public site can therefore reach the
admin with a signed-in person's cookie. The core stops the quiet version (a
`fetch()` is refused by Fetch Metadata), but same-origin pages can still open an
admin page in a window they control and read it. Only a separate origin, e.g.
`admin.example.org`, closes that. The route (`routes` in `wrangler.jsonc`) and
`root` are the only things that change.

**Guessing.** A code is six digits. With 5 tries per challenge and 20 wrong
codes per address per day, an attacker who can pass Turnstile at will gets 20
guesses a day: about one chance in 50,000 per day. The price is that the same
attacker can spend an address's daily budget, or its 10 daily codes, and lock
its owner out until the next day. With `requireSecondFactor: false` this cap is
the whole defence; with it on, the push code is needed as well.

**Turnstile** is checked on the email step, and the token must have been solved
on the hostname the form was served on (skipped on localhost).

**Templates escape.** Each template is `(ctx, data) => html\`...\``. `html`
escapes every interpolation; `raw()` is the only way out and is for markup you
wrote, never for anything a visitor typed. The admin pages show what the public
typed, so one missed escape is stored XSS on the page with the most access.

**Headers.** Every page is `no-store`, unframeable, `nosniff`, and under a CSP
whose only script is Turnstile's. Every POST must carry the page's own `Origin`.

**Deploying.** Set `workers_dev: false` and `preview_urls: false` in the
Worker's `wrangler.jsonc`, so the admin answers only on its route. Keep
`DRY_RUN` off in deployed Workers; even on, it prints nothing and sends nothing
except on localhost.

## Env

| Name | Kind | |
|---|---|---|
| `ADMIN_DB` | D1 | login state, and formsPlugin's workflow log; this package's `db/migrations` |
| `ADMIN_USERS` | secret | the allowlist, above |
| `ADMIN_SENDER` | var | From: on the code email and, by default, on workflow emails (a verified sender at the provider) |
| `BREVO_API_KEY` | secret | email through Brevo; used when set |
| `MAILTRAP_API_TOKEN` | secret | email through Mailtrap, when `BREVO_API_KEY` is not set |
| `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` | var / secret | missing secret = no sign-in |
| `NTFY_SERVER` | var | default `https://ntfy.sh` |
| `NTFY_TOKEN` | secret | optional |
| `DRY_RUN` | var | `"true"`: codes and workflow emails printed to the console, **localhost only** |
| `ADMIN_ROOT` | var | optional override of `root` |
| `ADMIN_SESSION_TTL_S` | var | optional: a session's absolute limit in seconds, default `64800` (18 h) |
| `ADMIN_SESSION_IDLE_S` | var | optional: its idle limit in seconds, default `10800` (3 h) |
| `FORM_DB` | D1 | formsPlugin: the cf-form-mailer log, **read only** |
| any `list[].service` | service binding | formsPlugin: reaches that form's `/health` |

## formsPlugin

Mounted at `/forms` (option `path`):

| Route | What |
|---|---|
| `GET <root>/forms` | one tile per form (the dashboard's): sent of submitted, the newest |
| `GET <root>/forms/views/<id>` | one of `views`: a compact table over one form, `?cursor=` |
| `GET <root>/forms/<id>` | browse, newest first, `?outcome=` `?cursor=` |
| `GET <root>/forms/<id>/<uid>` | one submission: answers, workflows (`#wf-<id>`), history, session signals |
| `GET/POST <root>/forms/<id>/<uid>/run/<wf>` | the workflow's pages ("WORKFLOW: <label>"); 409 if it has no `run()` |

- **Read only.** All its SQL on `FORM_DB` goes through `select()`, which refuses
  anything but one `SELECT`. The table and its migrations belong to cf-form-mailer.
- **Same origin.** Every query is limited to rows whose `url` is on the origin
  the admin is being viewed on, so a staging admin never shows production data.
- Rows are shaped by the consumer's `toRecord` (from cf-form-mailer), the one
  function that understands every `schema_version`.
- `views` cannot be a form id: it is where the views live.

### Views

A compact table over one form's submissions (`outcome`, default `sent`), newest
first, one row each, the full page width with 2em each side. The Forms page
links each form's card to its view. The linked "Submitted" column is always
first; each further column is ONE of `answer` (a field name), `value`
(`(record) => string`) or `workflow` (a workflow id offered on that form). An
empty cell is blank.

**Narrow screens** (under 50rem) show the date without the time (headed
"Date", not "Submitted"), the columns
marked `narrow`, and an eye button. `narrow: 30` clips to 30 characters and an
ellipsis; `narrow: "fill"` (one per view) takes the remaining width. The eye
opens the whole row, transposed, as the wide table shows it - a `popover`, so no
script: the CSP allows none of ours. Beside it, the row's **badge** (below,
Workflows), when the form's workflows declare any.

A `workflow` cell is the workflow's latest event, its `statusMessage` (or the
column's `statusText` for that status, e.g. `statusText: { 500: "‼️ phone them" }` -
display only, the history keeps what was logged) linked to the workflow on the
submission page; before it has run, a button named after the
workflow, disabled while it has no `run()`. For more than a status can say,
`text: (event, record, { fmtDate }) => string` is asked first, for every row
(`event` null before the workflow has run): a non-empty string is the cell,
linked when there is an event and plain text - no button - when there is not;
`""` or a throw leaves the default. A bad view (unknown form or
workflow, duplicate id, two fills) throws at construction.

A view's optional `counter: { label: "#", count: (record) => boolean }` adds a
first column numbering the rows `count` accepts, **oldest first, across every
page**: a number never moves when newer rows arrive, and the newest counted row
carries the total. Uncounted rows are blank. It shows on narrow screens too, with
no side padding. It reads the view's whole list for each page.

A view's optional `notice: async ({ env, origin, admin }) => html` is shown
above its table, e.g. a warning that a limit is exceeded. A throw is logged and
shows nothing.

### Workflows

**A workflow changes nothing.** The only thing it can produce is one event:

```json
{ "event": "wf02-approve", "timestamp": "<when it was started, ISO>",
  "duration": 1234, "status": 201, "statusMessage": "✅ with mail",
  "details": "optional: why it ended as it did" }
```

`event` is the workflow id, optionally `-<decorator>`; `duration` is whole
milliseconds, rounded up; `status` is an HTTP status code; `statusMessage` is
what the tables show. The tool checks it (`checkEvent`) and appends it, with who
ran it, to `workflow_events` in `ADMIN_DB` - append-only, never updated or
deleted (a new field is a new migration). Readers take the latest event per
workflow: a record's own `workflow.events` (cf-form-mailer's "submit") followed
by the logged ones. It is in `ADMIN_DB` because `FORM_DB` is the engine's and
read-only here. A malformed event is refused and nothing is logged.

A workflow is `{ id, label, description, forms, run, badge, badgeRank }`; the
contract for `run` is at the top of `src/workflows.js`. Without `run` it is a
disabled button.

**`next`:** a result of `{ event, next }` or `{ back: true, next }` sends the
browser to `next` instead of the form's view - for a workflow started from a
plugin's own page. It must be a path under the admin root (checked after dot
segments are resolved, `%2e` included); anything else falls back to the view.

**Badges** give a view's narrow-screen row one emoji. `badge` maps the status of
the workflow's latest event to it, read from the log like everything else:

```js
{ id: "wf03", label: "Permit", badge: { 201: "🅿️" }, badgeRank: 2 }
```

Of the workflows whose latest event has a badge, the highest `badgeRank`
(default 0) wins. Whatever the ranks, if the row's most recent event of all is a
5xx, it shows `‼️` (`ERROR_BADGE`) until a later event replaces it.
`approvalWorkflow` defaults to `✅` approved (201, 202) and `❌` denied (400,
422), rank 0; pass `badge` / `badgeRank` to change them. The emoji has the
workflow's label and `statusMessage` as its title and accessible name.

A page a workflow returns may carry `scripts`: JavaScript sources inlined after
the body and allowed by their sha256 in **that page's** CSP only. Every other
admin page keeps a CSP that runs no script of ours. (A `<script src>` from the
admin cannot work: Fetch Metadata refuses every subresource request.)

### Submission and active: editing a record

The **submission** is what arrived, and it is immutable: `FORM_DB` is never
written. An event may carry a **`patch`**, an RFC 7396 JSON Merge Patch over the
record, stored in `workflow_events.patch`. Every reader - the views, the
listings, the record page and every workflow's `run` - gets the **active**
record: the submission with every patch applied, in append order.

```json
{ "event": "wf04-edit", "status": 200, "statusMessage": "⚠️ edited",
  "details": "why: the reason the admin typed",
  "patch": { "answers": { "vehicle_reg": "XY34 ZZZ" } }, "...": "..." }
```

- `record.submission` is the original, deep-frozen; `record.edited` lists the
  changed paths (`answers.vehicle_reg`). A view marks an edited cell ✏️ with the
  submitted value in its title; the record page shows each edited answer's
  submitted value, both records as JSON, and in History each patch's
  path: old → new, who and why.
- **Fixed fields** are never patched: `id` (every patch is keyed on it),
  `workflow` (the log), `submission`, `edited`. `checkEvent` refuses a patch that
  names one, is empty, uses `__proto__`/`constructor`/`prototype` as a key, or is
  over 32 KB.
- `null` in a merge patch removes a key, so no value can be *set* to null.
- **Which** records a page lists is decided in SQL on the submission (form,
  outcome, origin). An edited `url` cannot move a record to another origin.
- The patch helpers are exported for editing workflows: `mergePatch`,
  `diffPatch` (the patch from one record to another), `changes`, `editable` (a
  record without its fixed fields), `checkPatch`.

#### approvalWorkflow

```js
approvalWorkflow({ id: "wf02", label: "Approval", forms: ["requests"],
  emailField: "email", replyToVar: "REQUESTS_RECIPIENT", ccVar: "REQUESTS_RECIPIENT",
  templates: { approve: { subject, body }, deny: { subject, body } } })
```

1. The submission, **Approve** / **Deny**. The start time is set here.
2. "Send response to submitter": the Markdown template, `{{field}}` already
   filled from the answers (plus `{{site_name}}`, `{{site_url}}`,
   `{{submitted_date}}`), shown first as a light-mode preview of the email with
   **Edit** below it. Edit swaps the preview for the Markdown, whose only button
   is **Preview** (back to the preview; nothing logged; no script - each side is
   a POST, `markdownPane` / `markdownMode`, exported for a consumer's own pages).
   With `ccVar` set (an env var holding one address), a **cc: <address>**
   checkbox above the buttons, ticked to start; a send with it ticked has
   `details` "cc: <address>".
   **Send** / **Don't send** / **Back** (to step 1; nothing logged), on the
   preview only. Any other action shows the preview again and logs nothing.
3. The event: `201 "✅ with mail"`, `202 "✅ silent"`, `400 "❌ with mail"`,
   `422 "❌ silent"`. A send that fails logs `500 "☠️ failed"` with the reason in
   `details`, and shows step 2 again to retry or not send. The submission page
   always has the workflow's button, so it can be run again.

The Markdown is a small safe subset (`src/markdown.js`), listed for the admin
under the message box. As in CommonMark, a single newline is a space: a blank
line starts a paragraph, a line ending in `\\` or two spaces is a line break.
The email's plain-text part is the same text with the markers removed
(`markdownText`). Every character is HTML-escaped before markup is added, and filled-in answers are made literal, so
nothing a submitter typed becomes markup. Plain URLs a submitter typed stay in
the text, and mail clients may make them links: read the preview before Send.

## Templates and dates

Call other templates as `ctx.t.<name>` so an override of one is used
everywhere. Styling is the eleven colour tokens of the site's `site.js`: one
theme block is fixed, two follow the OS. `ctx.nav` is the header's plugin links.

`ctx.fmtDate` and `ctx.fmtDateTime` give `2026-09-27` and `2026-09-27 @ 13:15`
in `config.timeZone`, for any template. `dateFormatters(timeZone)` is exported.

## Tests

```bash
npm test      # node >= 22.18; uses node:sqlite as a stand-in for D1
```
