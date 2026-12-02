import robotsParser from "robots-parser";

const allowedHosts = new Set(["www.reed.co.uk", "www.jobs.ch", "www.jobup.ch"]);
const robots = new Map<string, { expires: number; rules: ReturnType<typeof robotsParser> }>();
const queues = new Map<string, Promise<unknown>>();
const lastRequest = new Map<string, number>();
const sourceBlocks = new Map<string, { until: number; message: string }>();
const agent = "GigFinder/1.0 (public job discovery; original-source attribution)";

export class PageAccessError extends Error {}

/** Fixed-host, size-bounded requests. Never follows a redirect to a login,
 * consent provider, private network or challenge-solving service. */
async function request(input: string): Promise<{ text: string; url: string; status: number }> {
  let url = new URL(input);
  const host = url.hostname;
  if (url.protocol !== "https:" || !allowedHosts.has(host) || url.port || url.username || url.password) {
    throw new PageAccessError("This destination is not an approved public job source.");
  }
  for (let redirects = 0; redirects < 4; redirects++) {
    const response = await fetch(url, {
      redirect: "manual", signal: AbortSignal.timeout(12_000),
      headers: { "User-Agent": agent, Accept: "text/html,text/plain" },
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const next = new URL(response.headers.get("location") ?? "", url);
      if (next.origin !== url.origin || /\/(?:login|sign-?in|register|consent|captcha)(?:\/|\?|$)/i.test(next.pathname)) {
        throw new PageAccessError("The source redirected to a sign-in, consent, or external access gate. Manual authorization is required.");
      }
      // A same-origin redirect must not escape the site's crawler rules either.
      const rules = robots.get(host)?.rules;
      if (rules && rules.isAllowed(next.href, "GigFinder") !== true) {
        throw new PageAccessError("The redirected page is excluded by this site's crawler rules.");
      }
      url = next;
      continue;
    }
    if ([401, 403, 429].includes(response.status)) {
      await response.body?.cancel();
      throw new PageAccessError(`The source returned HTTP ${response.status}. Sign-in, access approval, or a rate-limit wait is required; the scraper stopped.`);
    }
    if (!response.ok) {
      await response.body?.cancel();
      return { text: "", url: url.href, status: response.status };
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("The source returned an empty response.");
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > 3_000_000) throw new Error("The source page exceeded the 3 MB safety limit.");
        chunks.push(part.value);
      }
    } finally {
      await reader.cancel();
    }
    return { text: Buffer.concat(chunks).toString("utf8"), url: url.href, status: response.status };
  }
  throw new PageAccessError("The source exceeded the safe redirect limit.");
}

export function publicJobPage(url: string): Promise<string> {
  const host = new URL(url).hostname;
  // Serialize per host (including simultaneous users and detail lookups), and
  // wait at least two seconds or the site's crawl-delay between requests.
  const previous = queues.get(host) ?? Promise.resolve();
  const task = previous.catch(() => {}).then(async () => {
    const blocked = sourceBlocks.get(host);
    if (blocked && blocked.until > Date.now()) throw new PageAccessError(blocked.message);
    let policy = robots.get(host);
    if (!policy || policy.expires <= Date.now()) {
      const result = await request(new URL("/robots.txt", url).href);
      if (result.status !== 200 && result.status !== 404) {
        throw new PageAccessError("Crawler permission could not be checked; no search page was requested.");
      }
      policy = { expires: Date.now() + 3_600_000, rules: robotsParser(new URL("/robots.txt", url).href, result.text) };
      robots.set(host, policy);
      lastRequest.set(host, Date.now());
    }
    if (policy.rules.isAllowed(url, "GigFinder") !== true) {
      throw new PageAccessError("This search URL is excluded by the site's crawler rules. Use an approved API or search manually.");
    }
    const delay = Math.max(2000, (policy.rules.getCrawlDelay("GigFinder") ?? 0) * 1000);
    // Do not occupy a request indefinitely for an unusually long site delay.
    if (delay > 30_000) throw new PageAccessError("This source requires a longer crawl delay than interactive searches support.");
    await new Promise(resolve => setTimeout(resolve, Math.max(0, delay - (Date.now() - (lastRequest.get(host) ?? 0)))));
    try {
      const result = await request(url);
      if (result.status !== 200) throw new Error(`The source returned HTTP ${result.status}.`);
      if (/security check|verify (?:that )?you are human|attention required.*cloudflare/i.test(result.text.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "")) {
        throw new PageAccessError("The source returned a security challenge rather than jobs. Human verification or approved access is required.");
      }
      return result.text;
    } finally {
      lastRequest.set(host, Date.now());
    }
  });
  void task.catch(error => {
    if (error instanceof PageAccessError && (sourceBlocks.get(host)?.until ?? 0) <= Date.now()) {
      sourceBlocks.set(host, { until: Date.now() + 5 * 60_000, message: error.message });
    }
  });
  queues.set(host, task);
  void task.finally(() => { if (queues.get(host) === task) queues.delete(host); }).catch(() => {});
  return task;
}
