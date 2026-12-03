// Posting text for runs started from inside an application flow, where the page carries no job
// description. Workday exposes every posting as public JSON at /wday/cxs/<tenant>/<site>/job/<path>.

export function workdayPostingApi(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  const tenant = parsed.hostname.match(/^([a-z0-9-]+)\.wd\d+\.myworkdayjobs\.com$/i)?.[1];
  if (!tenant) return null;
  const parts = parsed.pathname.split('/').filter(Boolean);
  const index = parts.indexOf('job');
  if (index < 1 || index === parts.length - 1) return null;
  return `${parsed.origin}/wday/cxs/${tenant}/${parts[index - 1]}/job/${parts.slice(index + 1).join('/')}`;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function htmlToText(html) {
  return String(html ?? '')
    .replace(/<\s*(?:br|\/p|\/li|\/div|\/h\d|\/tr)\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&([a-z]+);/gi, (match, name) => ENTITIES[name.toLowerCase()] ?? match)
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
}

// Greenhouse boards: job-boards.greenhouse.io/<board>/jobs/<id>, boards.greenhouse.io/...,
// and the embedded form (embed/job_app?for=<board>&token=<id>) all map to the public API.
export function greenhousePostingApi(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (!/(^|\.)greenhouse\.io$/i.test(parsed.hostname)) return null;
  const path = parsed.pathname.match(/^\/([^/]+)\/jobs\/(\d+)/);
  const board = path?.[1] ?? parsed.searchParams.get('for');
  const id = path?.[2] ?? parsed.searchParams.get('token') ?? parsed.searchParams.get('gh_jid');
  if (!board || !/^[\w-]+$/.test(board) || !id || !/^\d+$/.test(id) || board === 'embed') return null;
  return `https://boards-api.greenhouse.io/v1/boards/${board}/jobs/${id}`;
}

async function fetchGreenhouse(api, fetch, signal) {
  const response = await fetch(api, { headers: { Accept: 'application/json' }, signal });
  if (!response?.ok) return '';
  const job = await response.json();
  // The API returns the description HTML entity-escaped: decode once, then strip tags.
  const content = htmlToText(htmlToText(String(job?.content ?? '').replace(/</g, ' <')));
  return `${String(job?.title ?? '')}\n${content}`.trim().slice(0, 500000);
}

// Ashby: jobs.ashbyhq.com/<org>/<uuid>[/application]; Lever: jobs.lever.co/<company>/<uuid>[/apply].
export function ashbyPosting(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.hostname.toLowerCase() !== 'jobs.ashbyhq.com') return null;
  const [org, id] = parsed.pathname.split('/').filter(Boolean);
  if (!org || !/^[\w.-]+$/.test(org) || !id || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  return { api: `https://api.ashbyhq.com/posting-api/job-board/${org}`, id: id.toLowerCase() };
}

export function leverPostingApi(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.hostname.toLowerCase() !== 'jobs.lever.co') return null;
  const [company, id] = parsed.pathname.split('/').filter(Boolean);
  if (!company || !/^[\w.-]+$/.test(company) || !id || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  return `https://api.lever.co/v0/postings/${company}/${id}`;
}

async function fetchJson(api, fetch, signal) {
  const response = await fetch(api, { headers: { Accept: 'application/json' }, signal });
  return response?.ok ? response.json() : null;
}

export async function fetchPostingDescription(url, { fetch = globalThis.fetch, timeoutMs = 8000 } = {}) {
  const ashby = ashbyPosting(url);
  const lever = leverPostingApi(url);
  if ((ashby || lever) && typeof fetch === 'function') {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      if (ashby) {
        const board = await fetchJson(ashby.api, fetch, controller.signal);
        const job = (board?.jobs ?? []).find(item => String(item?.id ?? '').toLowerCase() === ashby.id);
        return job ? `${job.title ?? ''}\n${job.descriptionPlain ?? htmlToText(job.descriptionHtml)}`.trim().slice(0, 500000) : '';
      }
      const job = await fetchJson(lever, fetch, controller.signal);
      const lists = (job?.lists ?? []).map(list => `${list?.text ?? ''}\n${htmlToText(list?.content)}`).join('\n');
      return job ? `${job.text ?? ''}\n${job.descriptionPlain ?? ''}\n${lists}\n${job.additionalPlain ?? ''}`.trim().slice(0, 500000) : '';
    } catch { return ''; } finally { clearTimeout(timer); }
  }
  const greenhouse = greenhousePostingApi(url);
  if (greenhouse && typeof fetch === 'function') {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try { return await fetchGreenhouse(greenhouse, fetch, controller.signal); } catch { return ''; } finally { clearTimeout(timer); }
  }
  const api = workdayPostingApi(url);
  if (!api || typeof fetch !== 'function') return '';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(api, { headers: { Accept: 'application/json' }, signal: controller.signal });
    if (!response?.ok) return '';
    const info = (await response.json())?.jobPostingInfo;
    if (!info || typeof info !== 'object') return '';
    return htmlToText(`${info.title ?? ''}\n${info.jobDescription ?? ''}`).slice(0, 500000);
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

// The employer's plain name for a posting, from the ATS's own data: Greenhouse's board name,
// Workday's hiringOrganization, or the page's JSON-LD JobPosting (Lever, Ashby, company sites).
// Returns '' when nothing names the employer; the caller decides what to do then.
export async function fetchPostingEmployer(url, { fetch = globalThis.fetch, timeoutMs = 8000 } = {}) {
  if (typeof fetch !== 'function') return '';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const greenhouse = greenhousePostingApi(url);
    if (greenhouse) {
      const board = await fetchJson(greenhouse.replace(/\/jobs\/\d+$/, ''), fetch, controller.signal);
      if (typeof board?.name === 'string' && board.name.trim()) return board.name.trim();
    }
    const workday = workdayPostingApi(url);
    if (workday) {
      const posting = await fetchJson(workday, fetch, controller.signal);
      if (typeof posting?.hiringOrganization?.name === 'string' && posting.hiringOrganization.name.trim()) return posting.hiringOrganization.name.trim();
    }
    const response = await fetch(url, { headers: { Accept: 'text/html' }, signal: controller.signal });
    if (!response?.ok) return '';
    const page = String(await response.text()).slice(0, 2000000);
    const match = page.match(/"hiringOrganization"\s*:\s*\{[^{}]*?"name"\s*:\s*"([^"]{1,120})"/);
    return match ? htmlToText(match[1]).trim() : '';
  } catch { return ''; } finally { clearTimeout(timer); }
}
