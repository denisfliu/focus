/**
 * Site rules: what the lockdown browser may show. A rule is a host, optionally followed by a path
 * prefix ("youtube.com/watch?v=abc" allows that one video without allowing all of YouTube).
 * A host rule covers its subdomains.
 */
export interface SiteRule {
  host: string;
  /** Path and query prefix, starting with "/"; empty allows the whole host. */
  path: string;
}

export function parseRule(input: string): SiteRule | null {
  let s = input.trim();
  if (!s) return null;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/^\*\./, "");
  const slash = s.search(/[/?#]/);
  let host = (slash < 0 ? s : s.slice(0, slash)).toLowerCase().replace(/^www\./, "").replace(/:\d+$/, "").replace(/\.$/, "");
  let path = slash < 0 ? "" : s.slice(slash).replace(/#.*$/, "");
  if (path && !path.startsWith("/")) path = "/" + path;
  if (path === "/") path = "";
  // A bare word is not a site; "localhost" is the one exception worth keeping.
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) && host !== "localhost") return null;
  return { host, path };
}

export function ruleText(r: SiteRule): string {
  return r.host + r.path;
}

export function sameRule(a: SiteRule, b: SiteRule): boolean {
  return a.host === b.host && a.path === b.path;
}

/** Pages that are part of the app itself, or carry no site, are never blocked. */
export function isInternal(url: string): boolean {
  return /^(file|about|data|blob|devtools|chrome-error|chrome-devtools):/i.test(url);
}

export function allows(rules: readonly SiteRule[], url: string): boolean {
  if (isInternal(url)) return true;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const host = u.hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
  const path = u.pathname + u.search;
  return rules.some((r) => (host === r.host || host.endsWith("." + r.host)) && (!r.path || path.startsWith(r.path)));
}

/** Turn what someone typed into an address: a full URL as is, otherwise https. */
export function toUrl(input: string): string | null {
  const s = input.trim();
  if (!s || /\s/.test(s)) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : "https://" + s;
  try {
    const u = new URL(withScheme);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}
