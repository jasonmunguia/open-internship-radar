// Application-form questions read from the ATS's public data before the form is opened, so
// written answers can be drafted during tailoring and reviewed up front instead of the run
// stalling mid-form. Greenhouse, Ashby and Workable publish their forms; Lever's public API
// does not, and Workday shows its questions only after sign-in. Nothing here ever throws into
// a run: every failure comes back as a status and a reason.
// Endpoints follow the MIT-licensed internship-application fetch_posting.py.

import { ashbyPosting, greenhousePostingApi } from './posting.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const QUESTION_TYPES = Object.freeze(['text', 'textarea', 'select', 'multiselect', 'checkbox', 'file']);

// Fields every application has. The extension fills these from the identity and attachments,
// so they are not questions to answer or draft (same list as fetch_posting.py's STANDARD).
const STANDARD = /^((preferred |legal |full )?(first |last )?name|e ?mail( address)?|phone( number)?|mobile( phone)?|resume|cv|resume cv|(linkedin|github|portfolio|personal website|website|websites|other website)( profile| url| link)?|(other |additional )?links?|location( city)?|city|current location)$/;
const norm = value => String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export function detectAts(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return { ats: 'unknown' }; }
  const host = parsed.hostname.toLowerCase();
  if (/(^|\.)greenhouse\.io$/.test(host) || parsed.searchParams.has('gh_jid')) {
    const id = parsed.pathname.match(/\/jobs\/(\d+)/)?.[1] ?? parsed.searchParams.get('token') ?? parsed.searchParams.get('gh_jid');
    const api = greenhousePostingApi(url);
    const board = api?.match(/\/boards\/([^/]+)\/jobs\//)?.[1] ?? null;
    return { ats: 'greenhouse', board, id: /^\d+$/.test(id ?? '') ? id : null };
  }
  if (host === 'jobs.ashbyhq.com') {
    const posting = ashbyPosting(url);
    return { ats: 'ashby', org: posting ? decodeURIComponent(parsed.pathname.split('/').filter(Boolean)[0]) : null, id: posting?.id ?? null };
  }
  if (host === 'apply.workable.com') {
    const match = parsed.pathname.match(/^\/([^/]+)\/j\/([0-9A-Za-z]+)/);
    return { ats: 'workable', account: match?.[1] ?? null, shortcode: match?.[2]?.toUpperCase() ?? null };
  }
  if (host === 'jobs.lever.co' || host === 'jobs.eu.lever.co') {
    const [company, id] = parsed.pathname.split('/').filter(Boolean);
    return { ats: 'lever', company: company ?? null, id: UUID.test(id ?? '') ? id.toLowerCase() : null };
  }
  if (/\.myworkdayjobs\.com$|\.myworkdaysite\.com$/.test(host)) return { ats: 'workday' };
  if (host === 'jobs.smartrecruiters.com') return { ats: 'smartrecruiters' };
  return { ats: 'unknown' };
}

function question(label, required, type, options = []) {
  const text = String(label ?? '').replace(/\s+/g, ' ').trim().slice(0, 1000);
  if (!text || STANDARD.test(norm(text)) || !QUESTION_TYPES.includes(type)) return null;
  const list = [...new Set(options.map(option => String(option ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean))].slice(0, 200);
  return { label: text, type, required: required === true, options: list };
}

// Greenhouse: boards-api ?questions=true. Hidden-only fields are skipped; a file-or-paste field
// (Resume/CV, Cover Letter) is a file.
export function parseGreenhouse(job) {
  const questions = [];
  for (const item of [...(job?.questions ?? []), ...(job?.location_questions ?? [])]) {
    const fields = Array.isArray(item?.fields) ? item.fields : [];
    const types = fields.map(field => field?.type);
    if (!types.length || types.every(type => type === 'input_hidden')) continue;
    const options = fields.flatMap(field => (field?.values ?? []).map(value => value?.label));
    const type = types.includes('input_file') ? 'file'
      : types.includes('multi_value_multi_select') ? (options.length === 1 ? 'checkbox' : 'multiselect')
        : types.includes('multi_value_single_select') ? 'select'
          : types.includes('textarea') ? 'textarea' : 'text';
    questions.push(question(item?.label, item?.required, type, options));
  }
  return questions.filter(Boolean);
}

const ASHBY_TYPES = { String: 'text', LongText: 'textarea', Email: 'text', Phone: 'text', File: 'file', Boolean: 'select', ValueSelect: 'select', MultiValueSelect: 'multiselect', Date: 'text', Number: 'text', Location: 'text' };
// Ashby's hosted job pages read their form from this GraphQL endpoint (one top-level field per request).
export const ASHBY_FORM_QUERY = 'query Q($org: String!, $id: String!) { jobPosting(organizationHostedJobsPageName: $org, jobPostingId: $id) { applicationForm { sections { fieldEntries { ... on FormFieldEntry { isRequired field } } } } } }';

export function parseAshby(response) {
  const sections = response?.data?.jobPosting?.applicationForm?.sections;
  if (!Array.isArray(sections)) return null;
  const questions = [];
  for (const section of sections) {
    for (const entry of section?.fieldEntries ?? []) {
      const field = entry?.field ?? {};
      const type = ASHBY_TYPES[field.type] ?? 'text';
      const options = field.type === 'Boolean' ? ['Yes', 'No'] : (field.selectableValues ?? []).map(value => value?.label);
      questions.push(question(field.title, entry?.isRequired, type, options));
    }
  }
  return questions.filter(Boolean);
}

const WORKABLE_TYPES = { text: 'text', email: 'text', phone: 'text', paragraph: 'textarea', file: 'file', dropdown: 'select', boolean: 'select', date: 'text', number: 'text' };

export function parseWorkable(sections) {
  if (!Array.isArray(sections)) return null;
  const questions = [];
  for (const section of sections) {
    for (const field of section?.fields ?? []) {
      let type = WORKABLE_TYPES[field?.type] ?? 'text';
      if (field?.type === 'multiple') type = field.singleOption ? 'select' : 'multiselect';
      const options = (field?.options ?? []).map(option => option?.value ?? option?.name).filter(Boolean);
      questions.push(question(field?.label, field?.required, type, options.length ? options : field?.type === 'boolean' ? ['Yes', 'No'] : []));
    }
  }
  return questions.filter(Boolean);
}

// Written questions: free-text prompts a person drafts an answer for. A long-text box is one
// unless it asks for a fact (a zip code, a date) or is a follow-up to another answer; a one-line
// box is one only when it reads as a prompt ("Why do you want to work at Notion?" is a one-line
// field on some Ashby forms). Link and cover-letter boxes are never drafted (cover letters are
// out of scope, and a link is a fact, not prose).
const PROMPT_CUE = /\b(?:why|describe|tell us|explain|walk us through|how would you|what (?:excites|interests|draws|motivates))\b/i;
const NOT_PROSE = /\b(?:cover letter|links?|urls?|github|linkedin|portfolio|website|password|salary|compensation|notice period|zip|postal|address|phone|e-?mail|date|pronouns?|employer|school|university|gpa)\b|^if (?:you|yes|so|other)\b|\bif you (?:answered|selected)\b/i;
export function isWritten(item) {
  if (!item || !['text', 'textarea'].includes(item.type) || NOT_PROSE.test(item.label)) return false;
  return item.type === 'textarea' || PROMPT_CUE.test(item.label);
}
export function writtenQuestions(questions) {
  return (questions ?? []).filter(isWritten);
}

async function getJson(fetch, url, signal, init = {}) {
  const response = await fetch(url, { ...init, headers: { Accept: 'application/json', ...(init.headers ?? {}) }, signal });
  if (!response?.ok) {
    const error = new Error(`HTTP ${response?.status ?? '?'}`);
    error.status = response?.status;
    throw error;
  }
  return response.json();
}

// Embedded and company-site Greenhouse links carry only the job id; Greenhouse's own embed page
// redirects to a link that names the board.
async function greenhouseBoard(fetch, id, signal) {
  const response = await fetch(`https://boards.greenhouse.io/embed/job_app?token=${id}`, { headers: { Accept: 'text/html' }, redirect: 'follow', signal });
  if (!response?.ok) return null;
  try {
    const board = new URL(response.url).searchParams.get('for');
    if (board && /^[\w-]+$/.test(board)) return board;
  } catch { /* fall through to the page */ }
  const page = String(await response.text()).slice(0, 2000000);
  const token = page.match(/urlToken":"([\w-]+)"/)?.[1];
  return token ?? null;
}

const result = (ats, status, extra = {}) => Object.freeze({ ats, status, questions: [], source_url: null, ...extra });

export async function fetchFormQuestions(url, { fetch = globalThis.fetch, timeoutMs = 15000 } = {}) {
  const target = detectAts(url);
  const { ats } = target;
  if (typeof fetch !== 'function') return result(ats, 'error', { reason: 'no fetch available' });
  if (ats === 'lever') return result(ats, 'unsupported', { reason: "Lever's public postings API does not publish application questions; questions: unknown" });
  if (!['greenhouse', 'ashby', 'workable'].includes(ats)) {
    return result(ats, 'unsupported', { reason: ats === 'workday' ? 'Workday shows its questions only after sign-in; questions: unknown' : 'this site does not publish its form; questions: unknown' });
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let source_url = null;
  try {
    let questions;
    if (ats === 'greenhouse') {
      if (!target.id) return result(ats, 'error', { reason: 'no Greenhouse job id in the link' });
      const board = target.board ?? await greenhouseBoard(fetch, target.id, controller.signal);
      if (!board) return result(ats, 'error', { reason: "couldn't tell which Greenhouse board this link belongs to" });
      source_url = `https://boards-api.greenhouse.io/v1/boards/${board}/jobs/${target.id}?questions=true`;
      questions = parseGreenhouse(await getJson(fetch, source_url, controller.signal));
    } else if (ats === 'ashby') {
      if (!target.org || !target.id) return result(ats, 'error', { reason: 'no Ashby organization and posting id in the link' });
      source_url = 'https://jobs.ashbyhq.com/api/non-user-graphql?op=Q';
      const response = await getJson(fetch, source_url, controller.signal, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationName: 'Q', variables: { org: target.org, id: target.id }, query: ASHBY_FORM_QUERY })
      });
      questions = parseAshby(response);
      if (!questions) return result(ats, 'error', { source_url, reason: 'Ashby returned no application form (the posting may have closed)' });
    } else {
      if (!target.shortcode) return result(ats, 'error', { reason: 'no Workable job shortcode in the link' });
      source_url = `https://apply.workable.com/api/v1/jobs/${target.shortcode}/form`;
      questions = parseWorkable(await getJson(fetch, source_url, controller.signal));
      if (!questions) return result(ats, 'error', { source_url, reason: 'Workable returned no form sections' });
    }
    return Object.freeze({ ats, status: 'ok', questions, source_url });
  } catch (error) {
    const reason = error?.name === 'AbortError' ? `timed out after ${timeoutMs} ms` : String(error?.message ?? error).slice(0, 200);
    return result(ats, 'error', { source_url, reason });
  } finally {
    clearTimeout(timer);
  }
}

// Standalone check: node src/controller/form-questions.js <posting url> [...]
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  for (const url of process.argv.slice(2)) {
    const fetched = await fetchFormQuestions(url);
    console.log(JSON.stringify({ url, ats: fetched.ats, status: fetched.status, reason: fetched.reason, questions: fetched.questions.length, written: writtenQuestions(fetched.questions).map(item => item.label.slice(0, 100)) }));
  }
}
