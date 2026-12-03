import { createComposioMailboxProvider } from "./composio.js";
import { compileIdentity, loadPolicy } from "./policy.js";
import { assertEmailTrack } from "../shared/protocol.js";

const MAX_PAGES = 4;
const MAX_CANDIDATES = 10;
const MAX_MESSAGE_TEXT = 512 * 1024;
const MAX_MIME_PARTS = 100;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const MAILBOX_TARGETS = new WeakSet();
const MAILBOX_ADAPTERS = new Set(["workday", "greenhouse", "lever", "ashby", "smartrecruiters", "generic"]);
const PATH_TENANT_HOSTS = Object.freeze({
  greenhouse: new Set(["boards.greenhouse.io", "job-boards.greenhouse.io"]),
  lever: new Set(["jobs.lever.co"]),
  ashby: new Set(["jobs.ashbyhq.com"]),
  smartrecruiters: new Set(["jobs.smartrecruiters.com"])
});
const VERIFICATION_SUBJECT = /\b(?:verify|verification|confirm|confirmation|activate|activation|security code|one[ -]time code)\b/i;
const RECEIPT_SUBJECT = /\b(?:application (?:received|submitted|confirmation)|submission confirmation|thank you for applying)\b/i;
const REQUISITION_LINE = /^\s*(?:requisition(?:\s+(?:id|number|no\.?))?|req(?:uisition)?(?:\s+(?:id|number|no\.?))?|job\s+(?:id|requisition(?:\s+id)?)|reference\s+(?:id|number|no\.?))\s*[:#-]\s*([A-Za-z0-9][A-Za-z0-9._:/-]{0,255})\s*$/i;
const RECEIPT_SUCCESS = [
  /^(?:we|our team) (?:have )?(?:successfully )?received (?:your|the) (?:(?:job|employment) )?application(?:\s+(?:for|to)\s+(?![^.!?]*(?:fee|payment|request|inquiry)\b)[^.!?]{1,160})?\s*[.!]?$/i,
  /^(?:your|the) (?:(?:job|employment) )?application (?:has been|was|is) successfully (?:received|submitted)(?:\s+(?:for|to)\s+(?![^.!?]*(?:fee|payment|request|inquiry)\b)[^.!?]{1,160})?\s*[.!]?$/i,
  /^(?:your|the) (?:(?:job|employment) )?application (?:has been|was) (?:received|submitted)(?:\s+(?:for|to)\s+(?![^.!?]*(?:fee|payment|request|inquiry)\b)[^.!?]{1,160})?\s*[.!]?$/i,
  /^(?:job |employment )?application successfully (?:received|submitted)(?:\s+(?:for|to)\s+(?![^.!?]*(?:fee|payment|request|inquiry)\b)[^.!?]{1,160})?\s*[.!]?$/i
];
const RECEIPT_UNCONFIRMED = [
  /\b(?:your|the) application (?:has|have|was|is) not (?:yet )?(?:been )?(?:received|submitted|completed|processed)\b/i,
  /\b(?:your|the) application (?:could not|was unable to|failed to) (?:be )?(?:received|submitted|completed|processed)\b/i,
  /\bwe (?:(?:have )?not(?: yet)?|haven't) received your application\b/i,
  /\bwe (?:could not|were unable to|failed to) (?:submit|receive|process) your application\b/i,
  /\b(?:unable|failed|could not) to confirm (?:receipt|submission)(?: of)? (?:your|the) application\b/i,
  /\b(?:application|submission)(?: status)?\s*(?::|is|remains|-)?\s*(?:still )?(?:pending|incomplete|failed|unsuccessful|processing|awaiting)\b/i,
  /\b(?:no|not|never|unable|cannot|can't|couldn't|failed|pending|incomplete|unsuccessful|awaiting)\b[^.!?\n]{0,120}\b(?:application|submission|receipt|submit(?:ted|ting)?|receiv(?:e|ed))\b/i,
  /\b(?:can['’]t|(?:could|has|have|had|is|was|were|did|do|does)n['’]t)\b[^.!?\n]{0,120}\b(?:application|submission|receipt|submit(?:ted|ting)?|receiv(?:e|ed)|complete(?:d)?)\b/i,
  /\b(?:application|submission|receipt)\b[^.!?\n]{0,120}\b(?:not|never|pending|incomplete|unsuccessful|failed|awaiting)\b/i,
  /\b(?:please|must|need to|required to|finish|complete)\b[^.!?\n]{0,100}\b(?:submitt?(?:ed|ing)?|submission|application)\b/i,
  // Conservative whole-message blockers include pronoun-only follow-ups. A
  // positive sentence cannot erase unresolved status or remaining actions.
  /\b(?:pending|incomplete|unsubmitted|unsent|unreceived|unfinished|unsuccessful|unconfirmed|awaits?|awaiting|outstanding|draft|processing|in progress)\b/i,
  /\b(?:needs?|requires?|required)\s+(?:to\b|submission\b|completion\b|confirmation\b|verification\b|further action\b)/i,
  /\b(?:must|needs?|requires?|required|necessary|waiting)\b[^.!?\n]{0,160}\b(?:submit(?:ted|ting)?|submission|complet(?:e|ed|ing|ion)|finali[sz](?:e|ed|ing|ation))\b/i,
  /\b(?:yet to|remains? to)\s+(?:be\s+)?(?:submit(?:ted)?|complete(?:d)?|finish(?:ed)?|receiv(?:e|ed)|confirm(?:ed)?)\b/i,
  /\b(?:submission|completion|confirmation|verification)\s+(?:is|remains)\s+(?:required|necessary)\b/i,
  /\b(?:not|never)\s+(?:yet\s+)?(?:been\s+)?(?:complete(?:d)?|finali[sz]ed|submitted|received|confirmed|on file)\b/i,
  /\bno\s+(?:completed?\s+)?(?:record|application|submission|receipt)\b/i,
  /\b(?:confirmation|receipt|message|email)\b[^.!?\n]{0,80}\b(?:sent|issued)\s+in\s+error\b/i,
  /\b(?:sample|example|preview|template|draft|test)\s+(?:confirmation|receipt|message|email)\b/i,
  /\b(?:did|does|has|have|was|is)(?:\s+not|n['’]t)\s+(?:go|gone)\s+through\b/i,
  /\b(?:was|is)n['’]t\s+(?:sent|delivered|recorded|saved)\b/i,
  /\bit\s+(?:failed|was\s+unsuccessful|was\s+rejected|could\s+not\s+be\s+completed|was\s+not\s+completed)\b/i
];

function completedReceipt(content) {
  // A greeting, quoted instruction, conditional, or conflicting failure is not
  // evidence that this application completed. Accept only direct assertions.
  if (RECEIPT_UNCONFIRMED.some(pattern => pattern.test(content))) return false;
  return (content.match(/[^\n.!?]+[.!?]?/g) ?? []).some(value => {
    const sentence = value.trim().replace(/\s+/g, " ");
    if (/[?]/.test(sentence) || /\b(?:if|once|when|unless|until|will|would|should|could|may|might)\b/i.test(sentence)) return false;
    return RECEIPT_SUCCESS.some(pattern => pattern.test(sentence));
  });
}
const ERROR_CODES = new Set([
  "email_verification_not_found",
  "email_verification_ambiguous",
  "email_verification_incomplete",
  "email_receipt_not_found",
  "email_receipt_ambiguous",
  "email_receipt_incomplete"
]);

export class MailboxLookupError extends Error {
  constructor(code) {
    if (!ERROR_CODES.has(code)) throw new TypeError("Invalid mailbox error code.");
    super("Mailbox lookup failed.");
    this.name = "MailboxLookupError";
    this.code = code;
  }
}

function targetFailure() {
  throw new TypeError("Mailbox target is invalid.");
}

function strictTargetInput(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).sort().join(",") !== "adapter,requisition,url") targetFailure();
  const { adapter, requisition } = value;
  if (!MAILBOX_ADAPTERS.has(adapter) || typeof requisition !== "string"
    || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(requisition)) targetFailure();
  let url;
  try { url = new URL(value.url); } catch { targetFailure(); }
  if (url.protocol !== "https:" || url.username || url.password || url.port || !url.hostname) targetFailure();
  let urlEvidence;
  try { urlEvidence = decodeURIComponent(`${url.pathname}${url.search}`); } catch { targetFailure(); }
  if (!exactEvidence(urlEvidence, requisition)) targetFailure();
  return { adapter, requisition, url };
}

function pathTenant(url, allowedHosts) {
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!allowedHosts.has(host)) targetFailure();
  const match = url.pathname.match(/^\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})(?:\/|$)/);
  // Greenhouse's embedded form names the board in ?for= instead of the path.
  const board = match?.[1] === "embed" ? url.searchParams.get("for") : null;
  if (board && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(board)) {
    return { pageHost: host, tenant: { kind: "path", key: board, pathPrefix: `/${board}/` } };
  }
  if (!match || /^(?:jobs?|apply|applications?|careers?|embed)$/i.test(match[1])) targetFailure();
  return { pageHost: host, tenant: { kind: "path", key: match[1], pathPrefix: `/${match[1]}/` } };
}

export function compileMailboxTarget(value) {
  const { adapter, requisition, url } = strictTargetInput(value);
  let resolved;
  if (adapter === "workday") {
    const pageHost = url.hostname.toLowerCase().replace(/\.$/, "");
    const match = pageHost.match(/^([a-z\d](?:[a-z\d-]{0,61}[a-z\d])?)\.wd\d+(?:-impl)?\.myworkdayjobs\.com$/);
    if (!match) targetFailure();
    resolved = { pageHost, tenant: { kind: "host", key: match[1], pathPrefix: null } };
  } else if (adapter === "generic") {
    targetFailure();
  } else {
    resolved = pathTenant(url, PATH_TENANT_HOSTS[adapter]);
  }
  const tenant = Object.freeze(resolved.tenant);
  const target = Object.freeze({ adapter, pageHost: resolved.pageHost, requisition, tenant });
  MAILBOX_TARGETS.add(target);
  return target;
}

function requireMailboxTarget(value) {
  if (!MAILBOX_TARGETS.has(value)) targetFailure();
  return value;
}

function timestamp(value) {
  if (value instanceof Date) value = value.getTime();
  if (typeof value === "string" && !/^\d+$/.test(value)) value = Date.parse(value);
  else if (typeof value === "string") value = Number(value);
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value > 0 && value < 1e12) value *= 1000;
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function headerValues(message, name) {
  const result = [];
  const entries = message?.payload?.headers;
  if (Array.isArray(entries)) {
    for (const header of entries) {
      if (typeof header?.name === "string" && header.name.toLowerCase() === name && typeof header?.value === "string") result.push(header.value);
    }
  }
  return result;
}

function metadata(message) {
  const subjects = headerValues(message, "subject");
  const messageId = message?.messageId;
  const providerId = message?.id;
  const identifiersConflict = messageId !== undefined && providerId !== undefined && messageId !== providerId;
  const id = identifiersConflict ? null : (messageId ?? providerId);
  return {
    id: typeof id === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(id) ? id : null,
    receivedAt: timestamp(message?.internalDate ?? message?.timestamp ?? message?.date),
    subject: typeof message?.subject === "string" ? message.subject : (subjects.length === 1 ? subjects[0] : "")
  };
}

function decodeBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)
    || typeof body.data !== "string" || Object.hasOwn(body, "attachmentId")
    || !Number.isSafeInteger(body.size) || body.size < 0
    || body.data.length > MAX_MESSAGE_TEXT * 2 || !/^[A-Za-z0-9_-]*={0,2}$/.test(body.data)) {
    return { text: "", incomplete: true };
  }
  try {
    const bytes = Buffer.from(body.data, "base64url");
    const unpadded = bytes.toString("base64url");
    const padded = `${unpadded}${"=".repeat((4 - (unpadded.length % 4)) % 4)}`;
    if ((body.data !== unpadded && body.data !== padded) || bytes.length !== body.size || bytes.length > MAX_MESSAGE_TEXT) {
      return { text: "", incomplete: true };
    }
    return { text: UTF8_DECODER.decode(bytes), incomplete: false };
  } catch {
    return { text: "", incomplete: true };
  }
}

function messageText(message) {
  const chunks = [];
  let size = 0;
  let incomplete = false;
  const seen = new Set();
  const add = value => {
    if (typeof value !== "string" || !value || seen.has(value)) return;
    seen.add(value);
    const buffer = Buffer.from(value, "utf8");
    const available = MAX_MESSAGE_TEXT - size;
    if (buffer.length > available) incomplete = true;
    if (available <= 0) return;
    const bounded = buffer.subarray(0, available);
    chunks.push(bounded.toString("utf8"));
    size += bounded.length;
  };
  const flattened = [message?.messageText, message?.text, message?.html, message?.body, message?.snippet]
    .some(value => typeof value === "string" && value.length > 0);
  const stack = message?.payload && typeof message.payload === "object" && !Array.isArray(message.payload)
    ? [message.payload]
    : [];
  let parts = 0;
  let textParts = 0;
  while (stack.length) {
    const part = stack.pop();
    parts += 1;
    if (parts > MAX_MIME_PARTS) { incomplete = true; break; }
    const mimeType = typeof part?.mimeType === "string" ? part.mimeType.toLowerCase().split(";", 1)[0].trim() : "";
    if (mimeType === "message/rfc822") continue;
    if (Array.isArray(part?.parts)) {
      if (!mimeType.startsWith("multipart/")) incomplete = true;
      if (part?.body?.data || part?.body?.attachmentId || (Number.isSafeInteger(part?.body?.size) && part.body.size > 0)) incomplete = true;
      for (let index = part.parts.length - 1; index >= 0; index -= 1) stack.push(part.parts[index]);
      continue;
    }
    if (!mimeType) incomplete = true;
    const eligible = mimeType === "text/plain" || mimeType === "text/html";
    if (eligible) {
      textParts += 1;
      const decoded = decodeBody(part?.body);
      if (decoded.incomplete) incomplete = true;
      add(decoded.text);
    }
  }
  // Provider summaries are outside the canonical MIME tree. If a summary has
  // content while the canonical text leaves are absent or empty, the message
  // is incomplete rather than an empty, trustworthy body.
  if (flattened && (textParts === 0 || chunks.length === 0)) incomplete = true;
  return { text: chunks.join("\n"), incomplete };
}

function mailbox(value) {
  if (typeof value !== "string" || value.length > 320 || /[\u0000-\u001f\u007f]/.test(value)) return null;
  const match = value.match(/^([A-Z0-9.!#$%&'*+/=?^_`{|}~-]+)@((?:[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?\.)+[A-Z]{2,63})$/i);
  if (!match || match[1].startsWith(".") || match[1].endsWith(".") || match[1].includes("..")) return null;
  return `${match[1]}@${match[2]}`.toLowerCase();
}

function splitAddresses(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 8192 || /[\u0000-\u001f\u007f]/.test(value)) return null;
  const values = [];
  let start = 0;
  let quoted = false;
  let escaped = false;
  let angleDepth = 0;
  let commentDepth = 0;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (escaped) { escaped = false; continue; }
    if (quoted && character === "\\") { escaped = true; continue; }
    if (commentDepth === 0 && character === '"') { quoted = !quoted; continue; }
    if (quoted) continue;
    if (character === "(") { commentDepth += 1; continue; }
    if (character === ")") { if (commentDepth === 0) return null; commentDepth -= 1; continue; }
    if (commentDepth > 0) continue;
    if (character === "<") { angleDepth += 1; if (angleDepth > 1) return null; continue; }
    if (character === ">") { angleDepth -= 1; if (angleDepth < 0) return null; continue; }
    if (character === "," && angleDepth === 0) {
      const item = value.slice(start, index).trim();
      if (!item) return null;
      values.push(item);
      start = index + 1;
    }
  }
  if (quoted || escaped || angleDepth !== 0 || commentDepth !== 0) return null;
  const final = value.slice(start).trim();
  if (!final) return null;
  values.push(final);
  return values;
}

function addressFromItem(value) {
  let quoted = false;
  let escaped = false;
  let commentDepth = 0;
  let opening = -1;
  let closing = -1;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (escaped) { escaped = false; continue; }
    if (quoted && character === "\\") { escaped = true; continue; }
    if (commentDepth === 0 && character === '"') { quoted = !quoted; continue; }
    if (quoted) continue;
    if (character === "(") { commentDepth += 1; continue; }
    if (character === ")") { commentDepth -= 1; continue; }
    if (commentDepth > 0) continue;
    if (character === "<") { if (opening !== -1 || closing !== -1) return null; opening = index; }
    if (character === ">") { if (opening === -1 || closing !== -1) return null; closing = index; }
  }
  if (opening !== -1 || closing !== -1) {
    if (opening === -1 || closing === -1 || opening >= closing) return null;
    const before = value.slice(0, opening)
      .replace(/"(?:\\.|[^"\\])*"/g, "")
      .replace(/\([^()]*\)/g, "");
    const after = value.slice(closing + 1).replace(/\([^()]*\)/g, "");
    if (before.includes("@") || after.trim()) return null;
    return mailbox(value.slice(opening + 1, closing).trim());
  }
  return mailbox(value.trim());
}

function addresses(value) {
  const items = splitAddresses(value);
  if (!items) return null;
  const parsed = items.map(addressFromItem);
  return parsed.every(Boolean) ? parsed : null;
}

function fromMailbox(message) {
  const fromHeaders = headerValues(message, "from");
  let raw;
  if (fromHeaders.length === 1) raw = fromHeaders[0];
  else if (fromHeaders.length > 1) return null;
  else if (typeof message?.from === "string") raw = message.from;
  else if (typeof message?.sender === "string") raw = message.sender;
  else return null;
  const parsed = addresses(raw);
  return parsed?.length === 1 ? parsed[0] : null;
}

function recipientMailboxes(message) {
  const evidence = [];
  // Keep each source independent: forwarding into the selected mailbox cannot
  // erase the different identity to which the application email was addressed.
  const add = rawValues => {
    const values = Array.isArray(rawValues) ? rawValues : [rawValues];
    const result = new Set();
    for (const value of values) {
      const parsed = addresses(value);
      if (!parsed) return false;
      for (const address of parsed) result.add(address);
    }
    evidence.push(result);
    return true;
  };
  for (const [name, fallbacks] of [
    ["to", [message?.to, message?.recipient]],
    ["cc", [message?.cc]],
    ["bcc", [message?.bcc]],
    ["delivered-to", [message?.deliveredTo]],
    ["x-original-to", [message?.originalTo]],
    ["envelope-to", [message?.envelopeTo]],
    ["x-envelope-to", [message?.xEnvelopeTo]],
    ["x-delivered-to", [message?.xDeliveredTo]],
    ["x-rcpt-to", [message?.xRcptTo]],
    ["original-recipient", [message?.originalRecipient]],
    ["final-recipient", [message?.finalRecipient]],
    ["apparently-to", [message?.apparentlyTo]],
    ["resent-to", [message?.resentTo]],
    ["resent-cc", [message?.resentCc]],
    ["resent-bcc", [message?.resentBcc]],
    ["x-forwarded-to", [message?.forwardedTo]]
  ]) {
    const headers = headerValues(message, name);
    if (headers.length && !add(headers)) return null;
    for (const fallback of fallbacks) {
      if (fallback !== undefined && !add(fallback)) return null;
    }
  }
  return evidence.length ? evidence : null;
}

function senderHost(message) {
  const sender = fromMailbox(message);
  return sender ? sender.slice(sender.lastIndexOf("@") + 1) : null;
}

function hasRecipient(message, expected) {
  const evidence = recipientMailboxes(message);
  return evidence !== null && evidence.every(values => values.size === 1 && values.has(expected));
}

function httpsLinks(content) {
  const values = new Set();
  for (const match of content.replace(/&amp;/gi, "&").matchAll(/https:\/\/[^\s<>"']+/gi)) {
    const candidate = match[0].replace(/[),.;!?]+$/g, "");
    try {
      const url = new URL(candidate);
      if (url.protocol === "https:" && !url.username && !url.password && !url.port) values.add(url.href);
    } catch { /* Invalid candidates are ignored. */ }
  }
  return [...values];
}

function exactEvidence(content, value) {
  if (typeof content !== "string" || typeof value !== "string" || !value) return false;
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const left = /^[A-Za-z0-9]/.test(value) ? "(?<![A-Za-z0-9])" : "";
  const right = /[A-Za-z0-9]$/.test(value) ? "(?![A-Za-z0-9])" : "";
  return new RegExp(`${left}${escaped}${right}`, "i").test(content);
}

function receiptRequisitionBound(subject, body, requisition) {
  const structured = new Set();
  for (const line of body.split(/\r?\n/)) {
    const match = line.match(REQUISITION_LINE);
    if (match) structured.add(match[1].toLowerCase());
  }
  if (structured.size) return structured.size === 1 && structured.has(requisition.toLowerCase());
  const statements = `${subject}\n${body}`.match(/[^\n.!?]+[.!?]?/g) ?? [];
  if (statements.some(statement => RECEIPT_SUCCESS.some(pattern => pattern.test(statement.trim().replace(/\s+/g, " ")))
    && exactEvidence(statement, requisition))) return true;
  return RECEIPT_SUBJECT.test(subject) && exactEvidence(subject, requisition);
}

function hostBound(host, target) {
  const candidate = host.toLowerCase().replace(/\.$/, "");
  if (target.tenant.kind === "path") return candidate === target.pageHost;
  return candidate === target.pageHost || candidate.endsWith(`.${target.pageHost}`);
}

function linkBound(value, target) {
  const url = typeof value === "string" ? new URL(value) : value;
  if (!hostBound(url.hostname, target)) return false;
  return target.tenant.kind !== "path" || url.pathname.startsWith(target.tenant.pathPrefix);
}

function tenantBound(content, links, target) {
  return target.tenant.kind !== "path"
    || exactEvidence(content, target.tenant.key)
    || links.some(value => linkBound(value, target));
}

function verificationCodes(content) {
  const codes = new Set();
  const pattern = /\b(?:verification|one[\s-]?time|security|confirmation|access)\s+(?:pass)?code(?:\s+is)?\s*[:#-]?\s*([A-Z0-9]{4,10})\b/gi;
  for (const match of content.matchAll(pattern)) if (/\d/.test(match[1])) codes.add(match[1]);
  return [...codes];
}

function verificationFrom(message, context) {
  const meta = metadata(message);
  if (!meta.id || meta.receivedAt === null || meta.receivedAt < context.after) return null;
  const fromHost = senderHost(message);
  if (!fromHost || !hasRecipient(message, context.recipient)) return null;
  const body = messageText(message);
  if (body.incomplete) throw new MailboxLookupError("email_verification_incomplete");
  if (!body.text) return null;
  const content = `${meta.subject}\n${body.text}`;
  const links = httpsLinks(content).filter(value => {
    const url = new URL(value);
    return linkBound(url, context.target) && /(?:verify|verification|confirm|activate|token|code)/i.test(`${url.pathname}${url.search}`);
  });
  const senderMatches = hostBound(fromHost, context.target);
  const codes = senderMatches && tenantBound(content, links, context.target) ? verificationCodes(content) : [];
  const artifacts = [
    ...links.map(link => ({ type: "link", link, messageId: meta.id, receivedAt: meta.receivedAt })),
    ...codes.map(code => ({ type: "code", code, messageId: meta.id, receivedAt: meta.receivedAt }))
  ];
  if (artifacts.length > 1) throw new MailboxLookupError("email_verification_ambiguous");
  return artifacts[0] ?? null;
}

function receiptFrom(message, context) {
  const meta = metadata(message);
  if (!meta.id || meta.receivedAt === null || meta.receivedAt < context.submissionAttemptAt) return null;
  const fromHost = senderHost(message);
  if (!fromHost || !hasRecipient(message, context.recipient)) return null;
  const body = messageText(message);
  if (body.incomplete) throw new MailboxLookupError("email_receipt_incomplete");
  if (!body.text) return null;
  const content = `${meta.subject}\n${body.text}`;
  if (!completedReceipt(content)
    || !receiptRequisitionBound(meta.subject, body.text, context.target.requisition)) return null;
  const links = httpsLinks(content);
  const senderMatches = hostBound(fromHost, context.target);
  const linkMatches = links.some(value => linkBound(value, context.target));
  return (senderMatches || linkMatches) && tenantBound(content, links, context.target)
    ? { type: "receipt", messageId: meta.id, receivedAt: meta.receivedAt }
    : null;
}

function select(messages, context, kind) {
  const after = timestamp(context?.after);
  const submissionAttemptAt = kind === "receipt" ? timestamp(context?.submissionAttemptAt) : null;
  const normalized = {
    target: requireMailboxTarget(context?.target),
    after,
    submissionAttemptAt,
    recipient: mailbox(context?.recipient)
  };
  if (after === null) throw new TypeError("Mailbox timestamp is invalid.");
  if (kind === "receipt" && (submissionAttemptAt === null || submissionAttemptAt < after)) {
    throw new TypeError("Mailbox submission attempt timestamp is invalid.");
  }
  if (!normalized.recipient) throw new TypeError("Mailbox recipient is invalid.");
  if (!Array.isArray(messages)) return null;
  const matches = messages.map(message => kind === "verification" ? verificationFrom(message, normalized) : receiptFrom(message, normalized)).filter(Boolean);
  if (matches.length > 1) throw new MailboxLookupError(`email_${kind}_ambiguous`);
  return matches[0] ?? null;
}

export function selectVerification(messages, context) {
  return select(messages, context, "verification");
}

export function selectReceipt(messages, context) {
  return select(messages, context, "receipt");
}

function defaultAccounts(environment = process.env) {
  return {
    edu: environment.APPLICATION_GMAIL_EDU_ACCOUNT ?? "edu",
    personal: environment.APPLICATION_GMAIL_PERSONAL_ACCOUNT ?? "personal"
  };
}

function selector(accounts, track) {
  const account = accounts?.[track];
  if (typeof account !== "string" || account !== account.trim() || !account || account.length > 256 || /[\u0000-\u001f\u007f]/.test(account)) {
    throw new TypeError("Mailbox account is not configured.");
  }
  return account;
}

function validateAccounts(accounts) {
  const selected = { edu: selector(accounts, "edu"), personal: selector(accounts, "personal") };
  if (selected.edu.toLowerCase() === selected.personal.toLowerCase()) {
    throw new TypeError("Mailbox accounts must be distinct.");
  }
  return Object.freeze(selected);
}

function defaultIdentityForTrack(track) {
  return compileIdentity(loadPolicy(), track);
}

function selectedRecipient(identityForTrack, track) {
  let identity;
  try { identity = identityForTrack(track); }
  catch { throw new Error("Mailbox identity is unavailable."); }
  const email = mailbox(identity?.email);
  if (identity?.track !== track || !email) throw new TypeError("Mailbox identity is invalid.");
  return email;
}

function query(kind, after, target, recipient) {
  const epochSeconds = Math.floor(after / 1000);
  const hostTerms = [`from:${target.pageHost}`, `"${target.pageHost}"`].join(" ");
  const scope = `after:${epochSeconds} to:${recipient} {${hostTerms}}`;
  const tenant = target.tenant.kind === "path" ? ` "${target.tenant.key}"` : "";
  const requisition = kind === "receipt" ? ` "${target.requisition}"` : "";
  return kind === "verification"
    ? `${scope}${tenant} (subject:verify OR subject:verification OR subject:confirm OR subject:activate OR subject:code)`
    : `${scope}${tenant}${requisition} (subject:"application received" OR subject:"application submitted" OR subject:"thank you for applying" OR subject:"application confirmation")`;
}

export function createMailbox({
  provider = createComposioMailboxProvider(),
  accounts = defaultAccounts(),
  identityForTrack = defaultIdentityForTrack
} = {}) {
  if (typeof provider?.list !== "function" || typeof provider?.get !== "function") throw new TypeError("Mailbox provider is invalid.");
  if (typeof identityForTrack !== "function") throw new TypeError("Mailbox identity provider is invalid.");
  const configuredAccounts = validateAccounts(accounts);

  async function find(kind, request) {
    const track = assertEmailTrack(request?.track);
    const target = requireMailboxTarget(request?.target);
    const after = timestamp(request?.after);
    if (after === null) throw new TypeError("Mailbox timestamp is invalid.");
    const submissionAttemptAt = kind === "receipt" ? timestamp(request?.submissionAttemptAt) : null;
    if (kind === "receipt" && (submissionAttemptAt === null || submissionAttemptAt < after)) {
      throw new TypeError("Mailbox submission attempt timestamp is invalid.");
    }
    const boundary = kind === "receipt" ? submissionAttemptAt : after;
    const account = configuredAccounts[track];
    const recipient = selectedRecipient(identityForTrack, track);
    const candidates = new Map();
    let pageToken;
    let truncated = false;

    for (let page = 0; page < MAX_PAGES; page += 1) {
      const response = await provider.list(account, {
        query: query(kind, boundary, target, recipient),
        user_id: "me",
        verbose: false,
        ids_only: false,
        max_results: 25,
        include_payload: false,
        include_spam_trash: false,
        ...(pageToken ? { page_token: pageToken } : {})
      });
      const messages = Array.isArray(response?.messages) ? response.messages : [];
      const intent = kind === "verification" ? VERIFICATION_SUBJECT : RECEIPT_SUBJECT;
      for (const message of messages) {
        const meta = metadata(message);
        if (meta.id && meta.receivedAt !== null && meta.receivedAt >= boundary && intent.test(meta.subject)) candidates.set(meta.id, meta);
      }
      pageToken = typeof response?.nextPageToken === "string" && response.nextPageToken ? response.nextPageToken : null;
      if (!pageToken) break;
      if (page === MAX_PAGES - 1) truncated = true;
    }

    const ambiguousCode = `email_${kind}_ambiguous`;
    const notFoundCode = `email_${kind}_not_found`;
    if (truncated || candidates.size > MAX_CANDIDATES) throw new MailboxLookupError(ambiguousCode);
    const hydrated = await Promise.all([...candidates.keys()].map(async messageId => {
      const message = await provider.get(account, messageId);
      if (metadata(message).id !== messageId) throw new MailboxLookupError(`email_${kind}_incomplete`);
      return message;
    }));
    const result = kind === "verification"
      ? selectVerification(hydrated, { target, after, recipient })
      : selectReceipt(hydrated, { target, after, submissionAttemptAt, recipient });
    if (!result) throw new MailboxLookupError(notFoundCode);
    return result;
  }

  return Object.freeze({
    findVerification: request => find("verification", request),
    findReceipt: request => find("receipt", request)
  });
}

export function findVerification(request, dependencies) {
  return createMailbox(dependencies).findVerification(request);
}

export function findReceipt(request, dependencies) {
  return createMailbox(dependencies).findReceipt(request);
}
