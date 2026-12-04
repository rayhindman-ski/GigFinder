---
name: Crawler permission checks
description: Why public readability and basic Python robots checks are insufficient evidence of scraper permission.
---

Use a robots parser that supports wildcard paths and precedence; do not approve a source using only Python's `urllib.robotparser`.

**Why:** During job-board access checks, the basic Python parser reported France Travail search as allowed, while its wildcard rules and the standards-aware Node parser excluded the route. An HTTP 200 response also did not establish permission.

**How to apply:** Recheck the actual search and detail URLs, including query strings and redirects, before adding or changing an adapter. Prefer an approved official API when the crawler route is excluded. Do not identify as a privileged crawler to obtain different access.
