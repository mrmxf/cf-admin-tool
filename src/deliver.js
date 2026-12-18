/**
 * Getting a login code to a person: by email (Brevo or Mailtrap) and by push (ntfy).
 *
 * EMAIL PROVIDER: Brevo when BREVO_API_KEY is set, otherwise Mailtrap
 * (MAILTRAP_API_TOKEN). Both the code email and sendMail go through postMail,
 * which takes one provider-neutral message and maps it to that provider's API.
 *
 * Both are called from ctx.waitUntil, after the response has gone, so a slow
 * or failed send cannot change what the visitor sees or how long it takes.
 * Failures are logged, never shown.
 *
 * Nothing a visitor typed reaches a header here: the recipient is the
 * allowlisted address (matched exactly, so it is ours), and the subject, title
 * and sender name come from config.
 *
 * DRY RUN (local development only): the code is printed to the console instead
 * of sent. isLocalDev() requires DRY_RUN=true AND a localhost URL, the same
 * rule as cf-form-mailer's reader bypass. A deploy forces DRY_RUN=false; a
 * dry run that somehow reached the live site prints nothing and sends nothing.
 */

const MAILTRAP_URL = "https://send.api.mailtrap.io/api/send";
const BREVO_URL = "https://api.brevo.com/v3/smtp/email";

/** Which provider this env sends through: "brevo", "mailtrap", or null (not configured). */
export const mailProvider = (env) => env.BREVO_API_KEY ? "brevo" : env.MAILTRAP_API_TOKEN ? "mailtrap" : null;

/**
 * One message to the configured provider. `msg` is provider-neutral:
 * {from: {email, name}, to: [{email}], cc?: [{email}], replyTo?, subject, text, html?,
 * category, attachments?}. Attachments are Mailtrap's shape; Brevo gets each as
 * {name, content} only, so an inline (cid:) image arrives as a plain attachment.
 * Throws only if fetch throws; otherwise the provider's Response.
 */
export function postMail(env, msg) {
  if (mailProvider(env) === "brevo") {
    const body = {
      sender: msg.from,
      to: msg.to,
      subject: msg.subject,
      textContent: msg.text,
      tags: [msg.category],
    };
    if (msg.html) body.htmlContent = msg.html;
    if (msg.cc) body.cc = msg.cc;
    if (msg.replyTo) body.replyTo = { email: msg.replyTo };
    if (msg.attachments?.length) body.attachment = msg.attachments.map((a) => ({ name: a.filename, content: a.content }));
    return fetch(BREVO_URL, {
      method: "POST",
      headers: { "api-key": env.BREVO_API_KEY, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });
  }
  const body = { from: msg.from, to: msg.to, subject: msg.subject, text: msg.text, category: msg.category };
  if (msg.html) body.html = msg.html;
  if (msg.cc) body.cc = msg.cc;
  if (msg.replyTo) body.headers = { "Reply-To": msg.replyTo };
  if (msg.attachments?.length) body.attachments = msg.attachments;
  return fetch(MAILTRAP_URL, {
    method: "POST",
    headers: { "Api-Token": env.MAILTRAP_API_TOKEN, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
export const DEFAULT_NTFY_SERVER = "https://ntfy.sh";
const NTFY_TIMEOUT_MS = 8000;

export function isLocalDev(request, env) {
  const host = new URL(request.url).hostname;
  return env.DRY_RUN === "true" && (host === "localhost" || host === "127.0.0.1" || host === "[::1]");
}

/** Strip anything that would end a header line. Config values, but still. */
const headerSafe = (s) => String(s ?? "").replace(/[\r\n]+/g, " ").trim();

/**
 * The subject. With config.codeInSubject the code leads it ("123456 is your Site
 * code"), so a phone or desktop notification shows it without opening the mail.
 * That puts the code on a lock screen and in notification history: opt in only.
 */
export const codeSubject = (site, code, codeInSubject = false) =>
  headerSafe(codeInSubject ? `${code} is your ${site.name} code` : `${site.name} admin login code`);

export async function sendEmailCode({ env, site, request, to, code, minutes, secondFactor = true, codeInSubject = false }) {
  if (env.DRY_RUN === "true") {
    if (isLocalDev(request, env)) {
      console.log(`[admin] DRY RUN email code for ${to}: ${code}`);
      return { ok: true, dryRun: true };
    }
    console.log("[admin] DRY RUN on a non-local host: email code NOT delivered");
    return { ok: false, reason: "DRY_RUN on a non-local host" };
  }
  const provider = mailProvider(env);
  if (!provider || !env.ADMIN_SENDER) {
    console.log("[admin] email code NOT sent: BREVO_API_KEY (or MAILTRAP_API_TOKEN) or ADMIN_SENDER missing");
    return { ok: false, reason: "BREVO_API_KEY (or MAILTRAP_API_TOKEN) or ADMIN_SENDER missing" };
  }
  const origin = new URL(request.url).origin;
  let res;
  try {
    res = await postMail(env, {
      from: { email: env.ADMIN_SENDER, name: headerSafe(`${site.name} admin`) },
      to: [{ email: to }],
      subject: codeSubject(site, code, codeInSubject),
      category: "admin-login",
      text:
        `Your ${site.name} admin login code is:\n\n    ${code}\n\n` +
        `It expires in ${minutes} minutes.` +
        (secondFactor ? ` After this you will be asked for a second\ncode, sent to the ntfy app on your phone.` : "") + `\n\n` +
        `If you did not just try to log in at ${origin}, ignore this email.\n`,
    });
  } catch (err) {
    console.log(`[admin] email code NOT sent: ${provider} ${err.message}`);
    return { ok: false, reason: `${provider} could not be reached` };
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    console.log(`[admin] email code NOT sent: ${provider} ${res.status} ${detail.slice(0, 200)}`);
    return { ok: false, reason: `${provider} ${res.status}` };
  }
  return { ok: true };
}

/**
 * Unlike the email code, this one is AWAITED, and its result is shown. By the
 * ntfy stage the person has proved they own an allowlisted address, so saying
 * "your phone code could not be sent" gives nothing away - and a silent failure
 * leaves them staring at "check your phone" for a code that is never coming.
 *
 * NOTE ntfy.sh rate-limits by IP unless the account has a paid tier (its
 * /v1/account says limits.basis "ip" or "tier"). Workers share egress IPs, so a
 * free ntfy.sh account can answer 429. A token alone does not change that.
 *
 * @returns {Promise<{ok: true} | {ok: false, reason: string}>}
 */
export async function sendNtfyCode({ env, site, request, topic, code, minutes }) {
  if (env.DRY_RUN === "true") {
    if (isLocalDev(request, env)) {
      console.log(`[admin] DRY RUN ntfy code for topic ${topic}: ${code}`);
      return { ok: true };
    }
    console.log("[admin] DRY RUN on a non-local host: ntfy code NOT delivered");
    return { ok: false, reason: "dry run on a non-local host" };
  }
  const server = (env.NTFY_SERVER || DEFAULT_NTFY_SERVER).replace(/\/+$/, "");
  const headers = {
    // Not "admin": members get this push too.
    Title: headerSafe(`${site.name} sign-in code`),
    Priority: "high",
    Tags: "key",
  };
  // Optional: an ntfy account's access token. Needed for a self-hosted server
  // with access control; on ntfy.sh it only lifts the IP rate limit on a paid tier.
  if (env.NTFY_TOKEN) headers.Authorization = `Bearer ${env.NTFY_TOKEN}`;
  let res;
  try {
    res = await fetch(`${server}/${topic}`, {
      method: "POST",
      headers,
      body: `Login code: ${code}\nExpires in ${minutes} minutes.`,
      signal: AbortSignal.timeout(NTFY_TIMEOUT_MS),
    });
  } catch (err) {
    console.log(`[admin] ntfy code NOT sent: ${err.message}`);
    return { ok: false, reason: `no answer from ${new URL(server).host}` };
  }
  if (!res.ok) {
    // ntfy's JSON error names the exact limit (e.g. 42901 vs 42908); log it.
    const detail = (await res.text().catch(() => "")).slice(0, 300).replace(/\s+/g, " ");
    console.log(`[admin] ntfy code NOT sent: ${res.status} token=${env.NTFY_TOKEN ? "yes" : "no"} ${detail}`);
    let said = "";
    try { said = JSON.parse(detail).error || ""; } catch { /* not ntfy's JSON */ }
    return { ok: false, reason: `${new URL(server).host} answered ${res.status}${said ? `: ${said}` : ""}` };
  }
  console.log(`[admin] ntfy code sent token=${env.NTFY_TOKEN ? "yes" : "no"}`);
  return { ok: true };
}

const EMAIL = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;

/**
 * One email for a workflow (a response to a submitter), AWAITED and FAIL
 * CLOSED: the caller logs "with mail" only on {ok: true}. `to` came from a
 * form, so it is checked for shape and stripped of line breaks like everything
 * else that reaches a header. `cc` (optional) is one address, from a var.
 *
 * ATTACHMENTS (optional) are Mailtrap's own shape, [{filename, type, content: base64,
 * disposition?: "attachment" | "inline", content_id?}]. An inline image is <img
 * src="cid:<content_id>"> in the html: most mail clients block a data: URI.
 * With Brevo, only filename and content are sent: an inline image becomes an
 * ordinary attachment and the cid: reference does not resolve.
 *
 * DRY RUN: printed in full on localhost and reported as sent; on any other host
 * nothing is printed and it reports NOT sent.
 *
 * @returns {Promise<{ok: true, dryRun?: true} | {ok: false, reason: string}>}
 */
export async function sendMail({ env, request, from, fromName, to, cc = "", replyTo, subject, text, html, category, attachments = [] }) {
  to = headerSafe(to);
  if (!EMAIL.test(to)) return { ok: false, reason: "the submitter's email address does not look right" };
  const payload = {
    from: { email: headerSafe(from), name: headerSafe(fromName) },
    to: [{ email: to }],
    subject: headerSafe(subject),
    text,
    html,
    category: headerSafe(category || "admin-workflow"),
  };
  // cc is ours (a var), not the public's; one that does not look right is dropped, not sent.
  if (cc && EMAIL.test(headerSafe(cc))) payload.cc = [{ email: headerSafe(cc) }];
  if (replyTo && EMAIL.test(headerSafe(replyTo))) payload.replyTo = headerSafe(replyTo);
  if (attachments.length) payload.attachments = attachments;
  if (env.DRY_RUN === "true") {
    if (!isLocalDev(request, env)) {
      console.log("[admin] DRY RUN on a non-local host: workflow email NOT sent");
      return { ok: false, reason: "dry run on a non-local host" };
    }
    console.log(`[admin] DRY RUN workflow email\nTo: ${to}\nFrom: ${payload.from.name} <${payload.from.email}>\n` +
      `Cc: ${payload.cc?.[0].email ?? ""}\nReply-To: ${payload.replyTo ?? ""}\nSubject: ${payload.subject}\n` +
      `Attachments: ${attachments.map((a) => a.filename).join(", ")}\n\n${text}\n`);
    return { ok: true, dryRun: true };
  }
  const provider = mailProvider(env);
  if (!provider || !payload.from.email) return { ok: false, reason: "mail is not configured" };
  try {
    const res = await postMail(env, payload);
    if (res.ok) return { ok: true };
    const detail = await res.text().catch(() => "");
    console.log(`[admin] workflow email NOT sent: ${provider} ${res.status} ${detail.slice(0, 200)}`);
    return { ok: false, reason: `the mail service answered ${res.status}` };
  } catch (err) {
    console.log(`[admin] workflow email NOT sent: ${err.message}`);
    return { ok: false, reason: "the mail service could not be reached" };
  }
}
