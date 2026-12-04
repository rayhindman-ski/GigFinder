import { load, type CheerioAPI } from "cheerio";
import type { Job } from "./job-feeds";
import { sources, searchUrl, type Filters } from "./job-sources";
import { publicJobPage } from "./job-page-client";

type SearchPage = { jobs: Job[]; next: string | null };
type SearchData = { jobs: Job[]; fetchedAt: string; scope: string };
type CachedRole = { job: Job; expires: number };
const roles = new Map<string, CachedRole>();
const searches = new Map<string, { expires: number; data?: SearchData; error?: Error }>();
const pending = new Map<string, Promise<SearchData>>();
const detailPending = new Map<string, Promise<{ job: Job; description: string; truncated: boolean; scope: string } | null>>();
const details = new Map<string, { description: string; truncated: boolean; scope: string }>();
const clean = (value: string) => load(value).text().replace(/\s+/g, " ").trim();
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === "string" ? clean(value) : "";

export function pageOfferType(value: string): string {
  if (/\b(permanent|unbefristet|festanstellung|cdi)\b/i.test(value)) return "permanent";
  if (/\b(contract|temporary|fixed.term|befristet|freelance|cdd)\b/i.test(value)) return "contract";
  return "Not specified";
}

export function parseReed($: CheerioAPI, url: string): SearchPage {
  const script = $("#__NEXT_DATA__").text();
  if (!script) throw new Error("Reed did not return the expected search data. The page structure or access requirements changed.");
  const data = record(JSON.parse(script));
  const results = record(record(record(data.props).pageProps).searchResults);
  if (!Array.isArray(results.jobs)) throw new Error("Reed's search response has no verified job array.");
  const jobs: Job[] = [];
  for (const value of results.jobs) {
    const row = record(value), job = record(row.jobDetail);
    if (!job.jobId || !text(job.jobTitle) || !text(row.url)) continue;
    const canonical = new URL(text(row.url), url);
    if (canonical.hostname !== "www.reed.co.uk" || !/^\/jobs\/[^/]+\/\d+/.test(canonical.pathname)) continue;
    canonical.search = "";
    const description = text(job.jobDescriptionSnippet);
    const published = text(job.displayDate);
    jobs.push({
      id: `reed-${job.jobId}`, sourceId: "reed", title: text(job.jobTitle),
      company: text(job.ouName) || text(row.profileName) || "Employer not stated",
      location: [text(job.displayLocationName), text(job.countyLocation)].filter(Boolean).join(", ") || "Not specified",
      // Reed's public jobType enum: 1 permanent, 2 contract, 4 temporary.
      offerType: job.jobType === 1 ? "permanent" : [2, 4].includes(Number(job.jobType)) ? "contract" : pageOfferType(description),
      industry: text(job.taxonomyLevel1) || "Not specified", url: canonical.href,
      publishedAt: published && !Number.isNaN(Date.parse(published)) ? new Date(published).toISOString() : null,
      description: description.slice(0, 650), remote: job.workingOption === "remote",
    });
  }
  if (!jobs.length && (results.jobs.length || Number(results.count) > 0)) {
    throw new Error("Reed reported results but no recognizable job records could be parsed; no zero count was inferred.");
  }
  const current = Number(new URL(url).searchParams.get("pageno") ?? 1);
  const next = new URL(url);
  next.searchParams.set("pageno", String(current + 1));
  return { jobs, next: jobs.length && Number(results.count) > current * jobs.length ? next.href : null };
}

export function parseSwiss($: CheerioAPI, url: string, sourceId: "jobsch" | "jobup"): SearchPage {
  const jobs: Job[] = [];
  const selector = '[data-cy="serp-item"]';
  $(selector).each((_index, element) => {
    const card = $(element), link = card.find('a[data-cy="job-link"]').first();
    const href = link.attr("href"), title = link.attr("title");
    if (!href || !title) return;
    const canonical = new URL(href, url);
    const id = canonical.pathname.match(/\/detail\/([a-f\d-]{36})\//i)?.[1];
    if (!id || canonical.origin !== new URL(url).origin) return;
    canonical.search = "";
    const field = (label: string) => card.find("span").filter((_i, e) => $(e).text().replace(/\s|:/g, "").toLowerCase() === label).first().siblings("p").first().text().trim();
    const company = card.find('p[class*="fw_bold"]').last().text().trim();
    const location = field("placeofwork") || "Not specified";
    const contract = field("contracttype");
    jobs.push({
      id: `${sourceId}-${id}`, sourceId, title: clean(title),
      company: clean(company) || "Employer not stated", location: clean(location),
      offerType: pageOfferType(contract), industry: "Not specified", url: canonical.href,
      publishedAt: null, description: `${title}. ${company}. Place of work: ${location}. Contract type: ${contract || "not specified"}. Full requirements available on the original listing.`,
      remote: /\bremote\b/i.test(location),
    });
  });
  // A missing selector is not a trustworthy zero unless the page explicitly
  // renders an empty-results message.
  const explicitEmpty = $('[data-cy="empty-result"] [data-cy="empty-title"], [data-cy="empty-title"]').text();
  const emptyConfirmed = /\bno\b.*\b(?:jobs|vacancies)\b/i.test(explicitEmpty) ||
    /\b(?:no (?:matching )?(?:jobs|vacancies|results)|0 (?:jobs|vacancies))\b/i.test($("main").text());
  if (!jobs.length && !emptyConfirmed) {
    throw new Error("The source returned no recognizable vacancy cards. Its page structure or access requirements may have changed; this is not counted as zero jobs.");
  }
  const nextHref = $('a[rel="next"]').attr("href") ?? $('a[aria-label="Next page"]').attr("href");
  const next = nextHref ? new URL(nextHref, url) : null;
  return { jobs, next: next?.origin === new URL(url).origin ? next.href : null };
}

export const pageSourceIds = new Set(["reed", "jobsch", "jobup"]);

async function scrape(sourceId: string, filters: Filters): Promise<SearchData> {
  const source = sources.find(s => s.id === sourceId);
  if (!source || !pageSourceIds.has(sourceId)) throw new Error("No verified public-page scraper for this source.");
  // Industry is applied by our common matcher. UI categories such as
  // 'Technology & IT' are not literal job-title keywords.
  let url: string | null = searchUrl(source, { ...filters, industry: "" });
  const jobs = new Map<string, Job>();
  const visited = new Set<string>();
  for (let page = 0; page < 2 && url && !visited.has(url); page++) {
    visited.add(url);
    const $ = load(await publicJobPage(url));
    const parsed: SearchPage = sourceId === "reed" ? parseReed($, url) : parseSwiss($, url, sourceId as "jobsch" | "jobup");
    for (const job of parsed.jobs) jobs.set(job.id, job);
    url = parsed.next;
  }
  for (const job of jobs.values()) roles.set(job.id, { job, expires: Date.now() + 2 * 3_600_000 });
  for (const [id, entry] of roles) if (entry.expires < Date.now()) { roles.delete(id); details.delete(id); }
  while (roles.size > 5000) {
    const id = roles.keys().next().value!;
    roles.delete(id); details.delete(id);
  }
  return {
    jobs: [...jobs.values()], fetchedAt: new Date().toISOString(),
    scope: `${jobs.size} observed records from ${visited.size} public search page(s); locally filtered; not board-wide inventory. Search cache: 15 minutes.`,
  };
}

export async function loadPageSearch(sourceId: string, filters: Filters): Promise<SearchData> {
  const key = JSON.stringify([sourceId, filters.title ?? "", filters.city ?? "", filters.industry ?? "", filters.offerType ?? "all"]);
  const cached = searches.get(key);
  if (cached && cached.expires > Date.now()) {
    if (cached.error) throw cached.error;
    return cached.data!;
  }
  const inFlight = pending.get(key);
  if (inFlight) return inFlight;
  if (pending.size >= 6) throw new Error("Public-page searches are busy. Please retry shortly; no zero count has been inferred.");
  const task = scrape(sourceId, filters).then(data => {
    searches.delete(key);
    searches.set(key, { data, expires: Date.now() + 15 * 60_000 });
    while (searches.size > 150) searches.delete(searches.keys().next().value!);
    return data;
  }).catch((error: unknown) => {
    const failure = error instanceof Error ? error : new Error("Public search unavailable.");
    searches.set(key, { error: failure, expires: Date.now() + 5 * 60_000 });
    while (searches.size > 150) searches.delete(searches.keys().next().value!);
    throw failure;
  }).finally(() => pending.delete(key));
  pending.set(key, task);
  return task;
}

async function readRole(jobId: string) {
  const entry = roles.get(jobId);
  if (!entry || entry.expires < Date.now()) return null;
  const prior = details.get(jobId);
  if (prior) return { job: entry.job, ...prior };
  const $ = load(await publicJobPage(entry.job.url));
  let description = "";
  $("script[type='application/ld+json']").each((_i, element) => {
    try {
      const visit = (value: unknown) => {
        if (Array.isArray(value)) { value.forEach(visit); return; }
        const item = record(value);
        if (item["@type"] === "JobPosting") description = text(item.description) || description;
        if (Array.isArray(item["@graph"])) item["@graph"].forEach(visit);
      };
      visit(JSON.parse($(element).text()));
    } catch { /* Unrelated invalid publisher metadata is not a job description. */ }
  });
  if (!description && entry.job.sourceId === "reed") {
    description = clean($('[data-qa="job-description"], [itemprop="description"]').first().html() ?? "");
  }
  if (!description && entry.job.sourceId !== "reed") {
    description = clean($('[data-cy="vacancy-description"], [data-cy="job-description"]').first().html() ?? "");
  }
  if (description.length < 100) {
    throw new Error("The source did not expose a full role description for assessment. Open the original listing; no assessment was generated from search-card metadata alone.");
  }
  const detail = { description: description.slice(0, 40_000), truncated: description.length > 40_000, scope: "the source's public role-detail page" };
  details.set(jobId, detail);
  return { job: entry.job, ...detail };
}

export function getScrapedJobDetail(jobId: string) {
  const inFlight = detailPending.get(jobId);
  if (inFlight) return inFlight;
  const task = readRole(jobId).finally(() => detailPending.delete(jobId));
  detailPending.set(jobId, task);
  return task;
}
