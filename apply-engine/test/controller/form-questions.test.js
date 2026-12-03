import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { detectAts, fetchFormQuestions, isWritten, writtenQuestions } from "../../src/controller/form-questions.js";

// Recorded 2026-11-29 from the ATS public endpoints (read-only GETs / the Ashby page's own query).
const fixture = name => JSON.parse(readFileSync(new URL(`../fixtures/form-questions/${name}`, import.meta.url)));

function fakeFetch(routes) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, init });
    const body = routes[url];
    if (body === undefined) return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
    return { ok: true, status: 200, url, json: async () => body, text: async () => JSON.stringify(body) };
  };
  return { fetch, calls };
}

test("detects each ATS and its ids from posting links", () => {
  assert.deepEqual(detectAts("https://job-boards.greenhouse.io/figma/jobs/6178851004"), { ats: "greenhouse", board: "figma", id: "6178851004" });
  assert.deepEqual(detectAts("https://www.samsara.com/company/careers/roles/8103119?gh_jid=8103119"), { ats: "greenhouse", board: null, id: "8103119" });
  assert.deepEqual(detectAts("https://jobs.ashbyhq.com/notion/3fba1c39-c5cb-47d7-9ad2-1cec4d7e9d0c/application"), { ats: "ashby", org: "notion", id: "3fba1c39-c5cb-47d7-9ad2-1cec4d7e9d0c" });
  assert.deepEqual(detectAts("https://apply.workable.com/huggingface/j/2f83b48969/"), { ats: "workable", account: "huggingface", shortcode: "2F83B48969" });
  assert.equal(detectAts("https://jobs.lever.co/spotify/358dac9a-7d46-432e-a1f3-2660cbe26591").ats, "lever");
  assert.equal(detectAts("https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite/job/US-CA-Santa-Clara/Intern_JR1").ats, "workday");
  assert.equal(detectAts("not a url").ats, "unknown");
});

test("Greenhouse: Figma's form yields its custom questions, drops the standard contact fields, and lists the essay", async () => {
  const api = "https://boards-api.greenhouse.io/v1/boards/figma/jobs/6178851004?questions=true";
  const { fetch, calls } = fakeFetch({ [api]: fixture("greenhouse-figma-6178851004.json") });
  const result = await fetchFormQuestions("https://boards.greenhouse.io/figma/jobs/6178851004?gh_jid=6178851004", { fetch });
  assert.equal(result.status, "ok");
  assert.equal(result.ats, "greenhouse");
  assert.equal(result.source_url, api);
  assert.equal(calls.length, 1);
  const labels = result.questions.map(item => item.label);
  for (const standard of ["First Name", "Email", "Phone", "Resume/CV", "LinkedIn Profile", "Other Website"]) assert.equal(labels.includes(standard), false, standard);
  const pronouns = result.questions.find(item => item.label === "Pronouns");
  assert.equal(pronouns.type, "select");
  assert.equal(pronouns.required, false);
  assert.equal(pronouns.options.length, 4);
  const why = result.questions.find(item => item.label === "Why do you want to join Figma?");
  assert.deepEqual({ type: why.type, required: why.required }, { type: "textarea", required: true });
  assert.deepEqual(writtenQuestions(result.questions).map(item => item.label), ["Why do you want to join Figma?"]);
});

test("Greenhouse: Robinhood's yes/no screening questions come through as selects", async () => {
  const api = "https://boards-api.greenhouse.io/v1/boards/robinhood/jobs/8357464?questions=true";
  const { fetch } = fakeFetch({ [api]: fixture("greenhouse-robinhood-8357464.json") });
  const result = await fetchFormQuestions("https://boards.greenhouse.io/robinhood/jobs/8357464", { fetch });
  assert.equal(result.status, "ok");
  assert.equal(result.questions.length, 8);
  const sponsorship = result.questions.find(item => /visa sponsorship/.test(item.label));
  assert.equal(sponsorship.type, "select");
  assert.deepEqual(sponsorship.options.length, 2);
  assert.equal(writtenQuestions(result.questions).length, 0);
});

test("Ashby: Notion's form includes the questions that stalled the live run (pronouns, internships, role, essays)", async () => {
  const { fetch, calls } = fakeFetch({ "https://jobs.ashbyhq.com/api/non-user-graphql?op=Q": fixture("ashby-notion-3fba1c39.json") });
  const result = await fetchFormQuestions("https://jobs.ashbyhq.com/notion/3fba1c39-c5cb-47d7-9ad2-1cec4d7e9d0c/application", { fetch });
  assert.equal(result.status, "ok");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body).variables, { org: "notion", id: "3fba1c39-c5cb-47d7-9ad2-1cec4d7e9d0c" });
  const find = pattern => result.questions.find(item => pattern.test(item.label));
  assert.equal(find(/pronouns/).type, "select");
  assert.equal(find(/How many prior internships/).options.length, 4);
  assert.equal(find(/type of engineering role/).type, "multiselect");
  assert.deepEqual(find(/authorized to work lawfully/).options, ["Yes", "No"]);
  assert.deepEqual(writtenQuestions(result.questions).map(item => item.label), [
    "What are some AI specific technologies you are comfortable with?",
    "Why do you want to work at Notion?"
  ]);
  assert.equal(result.questions.some(item => ["Full Name", "Email", "Resume", "LinkedIn Profile", "Current Location"].includes(item.label)), false);
});

test("Ashby: a one-line 'Why Notion?' box still counts as a written question", async () => {
  const { fetch } = fakeFetch({ "https://jobs.ashbyhq.com/api/non-user-graphql?op=Q": fixture("ashby-notion-ea6f01b1.json") });
  const result = await fetchFormQuestions("https://jobs.ashbyhq.com/notion/ea6f01b1-dda2-4b0f-b351-d3e7c5e9c9e9", { fetch });
  assert.equal(result.status, "ok");
  assert.deepEqual(writtenQuestions(result.questions).map(item => item.label), ["Why do you want to work at Notion?"]);
  assert.equal(writtenQuestions(result.questions).some(item => /Portfolio/.test(item.label)), false);
});

test("Workable: Hugging Face's form types paragraphs, booleans and dropdowns; link boxes are not drafted", async () => {
  const api = "https://apply.workable.com/api/v1/jobs/2F83B48969/form";
  const { fetch } = fakeFetch({ [api]: fixture("workable-huggingface-2F83B48969-form.json") });
  const result = await fetchFormQuestions("https://apply.workable.com/huggingface/j/2F83B48969/", { fetch });
  assert.equal(result.status, "ok");
  assert.equal(result.source_url, api);
  const find = pattern => result.questions.find(item => pattern.test(item.label));
  assert.equal(find(/Notice period/).type, "select");
  assert.equal(find(/Notice period/).options.length, 7);
  assert.deepEqual(find(/eligible to work/).options, ["Yes", "No"]);
  assert.equal(find(/^Why Hugging Face/).type, "textarea");
  const written = writtenQuestions(result.questions).map(item => item.label);
  assert.ok(written.some(label => /^Why Hugging Face/.test(label)));
  assert.equal(written.some(label => /Cover letter|Github|contributions with links/i.test(label)), false);
});

test("Lever, Workday and unknown sites report questions: unknown without any request", async () => {
  const { fetch, calls } = fakeFetch({});
  for (const url of [
    "https://jobs.lever.co/spotify/358dac9a-7d46-432e-a1f3-2660cbe26591/apply",
    "https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite/job/US-CA-Santa-Clara/Intern_JR1",
    "https://careers.example.com/jobs/1"
  ]) {
    const result = await fetchFormQuestions(url, { fetch });
    assert.equal(result.status, "unsupported", url);
    assert.deepEqual(result.questions, []);
    assert.match(result.reason, /questions: unknown/);
  }
  assert.equal(calls.length, 0);
});

test("network failures, closed postings and timeouts become status error, never a throw", async () => {
  const notFound = await fetchFormQuestions("https://boards.greenhouse.io/figma/jobs/1", { fetch: fakeFetch({}).fetch });
  assert.equal(notFound.status, "error");
  assert.match(notFound.reason, /HTTP 404/);
  const thrown = await fetchFormQuestions("https://apply.workable.com/acme/j/ABC123", { fetch: async () => { throw new Error("ECONNRESET"); } });
  assert.deepEqual([thrown.status, thrown.reason], ["error", "ECONNRESET"]);
  const hang = (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
  const slow = await fetchFormQuestions("https://jobs.ashbyhq.com/notion/3fba1c39-c5cb-47d7-9ad2-1cec4d7e9d0c", { fetch: hang, timeoutMs: 20 });
  assert.deepEqual([slow.status, slow.reason], ["error", "timed out after 20 ms"]);
  const closed = await fetchFormQuestions("https://jobs.ashbyhq.com/notion/3fba1c39-c5cb-47d7-9ad2-1cec4d7e9d0c", { fetch: fakeFetch({ "https://jobs.ashbyhq.com/api/non-user-graphql?op=Q": { data: { jobPosting: null } } }).fetch });
  assert.equal(closed.status, "error");
});

test("a company-site Greenhouse link finds its board through the embed redirect", async () => {
  const api = "https://boards-api.greenhouse.io/v1/boards/samsara/jobs/8103119?questions=true";
  const fetch = async url => url.startsWith("https://boards.greenhouse.io/embed/")
    ? { ok: true, status: 200, url: "https://job-boards.greenhouse.io/embed/job_app?for=samsara&token=8103119", text: async () => "" }
    : url === api ? { ok: true, status: 200, json: async () => ({ questions: [{ label: "Why Samsara?", required: true, fields: [{ type: "textarea" }] }] }) } : { ok: false, status: 404 };
  const result = await fetchFormQuestions("https://www.samsara.com/company/careers/roles/8103119?gh_jid=8103119", { fetch });
  assert.equal(result.status, "ok");
  assert.equal(result.source_url, api);
  assert.deepEqual(result.questions, [{ label: "Why Samsara?", type: "textarea", required: true, options: [] }]);
});

test("fact boxes and follow-ups are not written prompts (Samsara 2026-11-29: zip code, 'If you selected Other')", () => {
  const box = (label, type = "text") => ({ label, type, required: true, options: [] });
  assert.equal(isWritten(box("What is the zip code of your primary residence?")), false);
  assert.equal(isWritten(box("If you selected 'Other' for where you learned about Samsara, please share additional details.")), false);
  assert.equal(isWritten(box("Feel free to share your preferred name and pronouns (she/her, they/them).")), false);
  assert.equal(isWritten(box("Most Recent Employer")), false);
  assert.equal(isWritten(box("Cover Letter", "textarea")), false);
  assert.equal(isWritten(box("Why do you want to work at Notion?")), true);
  assert.equal(isWritten(box("Tell us about a product you love", "textarea")), true);
});
