//  Copyright ©2017-2026  Mr MXF   info@mrmxf.com
//  BSD-3-Clause License           https://opensource.org/license/bsd-3-clause/
/**
 * cf-admin-tool — the public entry point.
 *
 * A Worker needs `createAdmin` and its plugins:
 *
 *   import { createAdmin, formsPlugin } from "@mrmxf/cf-admin-tool";
 *
 * `html` and `raw` are for templates and plugins; the patch helpers are for
 * workflows that edit a record (src/patch.js); the readers, settings and CSP
 * helpers are for a consumer's own plugins; the rest is exported for tests.
 */
export { createAdmin, normaliseRoot, normalisePlugins } from "./src/handler.js";
export { formsPlugin } from "./src/plugins/forms.js";
export { html, raw, esc } from "./src/html.js";
export { DEFAULT_TEMPLATES, DEFAULT_COPY } from "./src/templates.js";
export { FORMS_TEMPLATES, markdownHelp, markdownPane, markdownMode } from "./src/plugins/forms-templates.js";
export { parseUsers, mergeUsers } from "./src/auth.js";
export { approvalWorkflow, mailBody, mailDocument, PREVIEW_SCRIPT } from "./src/approval.js";
export { sendMail, mailProvider } from "./src/deliver.js";
export { renderMarkdown, markdownText, fill, escapeMd } from "./src/markdown.js";
export { dateFormatters } from "./src/dates.js";
export { FIXED, mergePatch, diffPatch, changes, editable, checkPatch, isObject } from "./src/patch.js";
export { scriptHash, cspWithScripts } from "./src/csp.js";
// For a consumer's own plugins. Reads, settings (append-only), and appendEvent
// for a plugin that creates its own record: checkEvent it first. Anything that
// acts on an existing record is a workflow, and formsPlugin writes its event.
export { listSubmissions, allSubmissions, getSubmission } from "./src/modules/forms.js";
export { withEvents, latestEvents, eventLog, appendEvent, checkEvent, isEventOf } from "./src/modules/events.js";
export { readSetting, settingHistory, appendSetting } from "./src/modules/settings.js";
export { workflowEvent, eventText, columnText } from "./src/views.js";
export { sortTiles, sortKey } from "./src/tiles.js";
export { listAttempts, loginSummary, maskEmail } from "./src/modules/logins.js";
