import assert from 'node:assert/strict';
import test from 'node:test';
import { ashbyPosting, fetchPostingDescription, greenhousePostingApi, htmlToText, leverPostingApi, workdayPostingApi } from '../../src/controller/posting.js';

test('maps a Workday posting URL to its public JSON endpoint', () => {
  assert.equal(
    workdayPostingApi('https://hp.wd5.myworkdayjobs.com/en-US/exteu-ac-careersite/job/Spring-Texas-United-States-of-America/Quality-Engineering-Intern_UNI4756?source=x'),
    'https://hp.wd5.myworkdayjobs.com/wday/cxs/hp/exteu-ac-careersite/job/Spring-Texas-United-States-of-America/Quality-Engineering-Intern_UNI4756'
  );
  assert.equal(workdayPostingApi('https://boards.greenhouse.io/acme/jobs/1'), null);
  assert.equal(workdayPostingApi('https://hp.wd5.myworkdayjobs.com/en-US/site/job'), null);
  assert.equal(workdayPostingApi('not a url'), null);
});

test('posting HTML becomes readable text', () => {
  assert.equal(htmlToText('<p>Insight &amp; Strategy</p><ul><li>Build&nbsp;decks</li><li>Ship</li></ul>'), 'Insight & Strategy\nBuild decks\nShip');
});

test('fetches the description for a Workday URL and returns empty text on any failure', async () => {
  const calls = [];
  const fetch = async (url, options) => { calls.push([url, options.headers.Accept]); return { ok: true, json: async () => ({ jobPostingInfo: { title: 'PM Intern', jobDescription: '<p>Own the roadmap</p>' } }) }; };
  assert.equal(await fetchPostingDescription('https://acme.wd1.myworkdayjobs.com/en-US/careers/job/Austin/PM-Intern_R1', { fetch }), 'PM Intern\nOwn the roadmap');
  assert.deepEqual(calls[0], ['https://acme.wd1.myworkdayjobs.com/wday/cxs/acme/careers/job/Austin/PM-Intern_R1', 'application/json']);
  assert.equal(await fetchPostingDescription('https://acme.wd1.myworkdayjobs.com/en-US/careers/job/Austin/PM-Intern_R1', { fetch: async () => ({ ok: false }) }), '');
  assert.equal(await fetchPostingDescription('https://acme.wd1.myworkdayjobs.com/en-US/careers/job/Austin/PM-Intern_R1', { fetch: async () => { throw new Error('offline'); } }), '');
  assert.equal(await fetchPostingDescription('https://boards.greenhouse.io/acme/jobs/1', { fetch }), '');
});

test('maps Greenhouse board, legacy and embed URLs to the public board API and decodes escaped content', async () => {
  for (const url of [
    'https://job-boards.greenhouse.io/coinbase/jobs/8168322',
    'https://boards.greenhouse.io/coinbase/jobs/8168322?gh_src=x',
    'https://job-boards.greenhouse.io/embed/job_app?token=8168322&for=coinbase&gh_jid=8168322'
  ]) assert.equal(greenhousePostingApi(url), 'https://boards-api.greenhouse.io/v1/boards/coinbase/jobs/8168322');
  assert.equal(greenhousePostingApi('https://example.com/coinbase/jobs/1'), null);
  const fetch = async () => ({ ok: true, json: async () => ({ title: 'APM Intern', content: '&lt;p&gt;Ship &amp;amp; learn&lt;/p&gt;' }) });
  assert.equal(await fetchPostingDescription('https://job-boards.greenhouse.io/coinbase/jobs/8168322', { fetch }), 'APM Intern\nShip & learn');
});

test('Ashby and Lever posting URLs map to their public APIs and an Ashby job is found by id', async () => {
  assert.deepEqual(ashbyPosting('https://jobs.ashbyhq.com/ramp/B39CEB08-a0a7-4f8b-a760-2fb88e209956/application'), { api: 'https://api.ashbyhq.com/posting-api/job-board/ramp', id: 'b39ceb08-a0a7-4f8b-a760-2fb88e209956' });
  assert.equal(leverPostingApi('https://jobs.lever.co/shieldai/c41c41a2-83d8-41a0-8a3b-ff8b84dc1c8a/apply'), 'https://api.lever.co/v0/postings/shieldai/c41c41a2-83d8-41a0-8a3b-ff8b84dc1c8a');
  assert.equal(ashbyPosting('https://jobs.ashbyhq.com/ramp'), null);
  const fetch = async () => ({ ok: true, json: async () => ({ jobs: [{ id: 'b39ceb08-a0a7-4f8b-a760-2fb88e209956', title: 'Intern', descriptionPlain: 'Build things' }] }) });
  assert.equal(await fetchPostingDescription('https://jobs.ashbyhq.com/ramp/b39ceb08-a0a7-4f8b-a760-2fb88e209956', { fetch }), 'Intern\nBuild things');
});
