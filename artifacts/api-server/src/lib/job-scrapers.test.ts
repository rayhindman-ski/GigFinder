import { test } from "node:test";
import assert from "node:assert/strict";
import { load } from "cheerio";
import { parseReed, parseSwiss, pageOfferType } from "./job-scrapers";
import { sources, searchUrl } from "./job-sources";

const reedFixture = (jobs: unknown[], count = jobs.length) => load(`<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
  props: { pageProps: { searchResults: { jobs, count } } },
})}</script>`);

test("Reed uses source-provided titles, duration, employer and canonical links", () => {
  const result = parseReed(reedFixture([{
    jobDetail: { jobId: 123, jobTitle: "Software Engineer", jobType: 1, ouName: "Example employer",
      displayLocationName: "London", countyLocation: "London", taxonomyLevel1: "Engineer",
      jobDescriptionSnippet: "Build <b>software</b>.", displayDate: "2026-12-01T12:00:00Z" },
    url: "/jobs/software-engineer/123?tracking=discard",
  }], 75), "https://www.reed.co.uk/jobs?keywords=software+engineer");
  assert.equal(result.jobs.length, 1);
  assert.equal(result.jobs[0].offerType, "permanent");
  assert.equal(result.jobs[0].description, "Build software.");
  assert.equal(result.jobs[0].url, "https://www.reed.co.uk/jobs/software-engineer/123");
  assert.equal(new URL(result.next!).searchParams.get("pageno"), "2");
});

test("Reed recognizes real empty results but rejects missing or changed schemas", () => {
  assert.deepEqual(parseReed(reedFixture([]), "https://www.reed.co.uk/jobs").jobs, []);
  assert.throws(() => parseReed(load("<h1>Sign in</h1>"), "https://www.reed.co.uk/jobs"));
  assert.throws(() => parseReed(load('<script id="__NEXT_DATA__">{}</script>'), "https://www.reed.co.uk/jobs"));
});

test("Reed never accepts an off-site role URL", () => {
  assert.throws(() => parseReed(reedFixture([{ jobDetail: { jobId: 1, jobTitle: "Engineer" }, url: "https://untrusted.example/jobs/x/1" }]), "https://www.reed.co.uk/jobs"));
});

const swissFixture = `<main><div data-cy="serp-item"><a data-cy="job-link" title="Software Engineer"
  href="/en/vacancies/detail/f16b876a-4fff-45fb-ad65-dd9cb1861f91/">
  <div><span>Place of work:</span><p>Zürich</p></div>
  <div><span>Contract type:</span><p>Permanent position</p></div>
  <p class="fw_bold">Example AG</p></a></div></main>`;

test("Swiss source cards preserve location, company and duration", () => {
  const result = parseSwiss(load(swissFixture), "https://www.jobs.ch/en/vacancies/?term=engineer", "jobsch");
  assert.equal(result.jobs.length, 1);
  assert.equal(result.jobs[0].company, "Example AG");
  assert.equal(result.jobs[0].location, "Zürich");
  assert.equal(result.jobs[0].offerType, "permanent");
  assert.equal(result.jobs[0].publishedAt, null);
  assert.match(result.jobs[0].id, /^jobsch-/);
});

test("Swiss parser uses a separate source identity for jobup", () => {
  const result = parseSwiss(load(swissFixture.replace("/vacancies/", "/jobs/")), "https://www.jobup.ch/en/jobs/", "jobup");
  assert.equal(result.jobs[0].sourceId, "jobup");
  assert.match(result.jobs[0].id, /^jobup-/);
});

test("Swiss missing job cards are not counted as zero unless the page declares no results", () => {
  assert.throws(() => parseSwiss(load("<main>Enable JavaScript</main>"), "https://www.jobs.ch/en/vacancies/", "jobsch"));
  assert.deepEqual(parseSwiss(load("<main>No matching jobs</main>"), "https://www.jobs.ch/en/vacancies/", "jobsch").jobs, []);
  assert.deepEqual(parseSwiss(load('<div data-cy="empty-result"><h2 data-cy="empty-title">No Software engineer jobs in London</h2></div>'), "https://www.jobs.ch/en/vacancies/", "jobsch").jobs, []);
});

test("full-time is not treated as permanent; explicit durations are preserved", () => {
  assert.equal(pageOfferType("Full-time"), "Not specified");
  assert.equal(pageOfferType("Unbefristet"), "permanent");
  assert.equal(pageOfferType("Fixed-term"), "contract");
});

test("all 25 sources have honest access profiles; only six have functioning adapters", () => {
  assert.equal(sources.length, 25);
  assert.equal(sources.filter(s => s.liveSupported).length, 6);
  for (const source of sources) {
    assert.ok(source.adapter);
    assert.ok(source.accessNote);
    assert.equal(source.liveSupported, source.accessState === "ready");
  }
});

test("Reed passes duration through native search filters, not title keywords", () => {
  const reed = sources.find(source => source.id === "reed")!;
  const url = new URL(searchUrl(reed, { title: "software engineer", city: "London", offerType: "contract" }));
  assert.equal(url.searchParams.get("keywords"), "software engineer");
  assert.equal(url.searchParams.get("contract"), "true");
  assert.equal(url.searchParams.get("location"), "London");
});
