import { scanContentForSecrets } from "./secret-scanner.ts";
import { redactQaText, sanitizeQaUrl, type QaSeverity } from "./qa-findings.ts";
import { listSome, type ProbeOutcome, type QaCheckLog, type QaHttpError, type QaRequest } from "./qa-probe.ts";

export interface QaUiPageCheck {
  path: string;
  expect_text?: string[];
  forbid_text?: string[];
}

export interface QaUiContext {
  baseUrl: URL;
  /** Pages to open. Empty: only the base URL. */
  routes: Array<string | QaUiPageCheck>;
  /** Each text has to be on at least one of the pages. A text for one page goes with that page. */
  expectText: string[];
  /** None of the pages may have these. */
  forbidText: string[];
  request: QaRequest;
  log: QaCheckLog;
}

const ADAPTER = "bun_ui_http";
const ASSET_RE = /\.(?:js|mjs|css|svg|png|jpe?g|gif|webp|ico|woff2?|json|webmanifest)$/i;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decode = (text: string) =>
  text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(\w+));/gi, (all, dec?: string, hex?: string, name?: string) => {
    if (name) return ENTITIES[name.toLowerCase()] ?? all;
    const code = dec ? Number(dec) : Number.parseInt(hex!, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
const collapse = (text: string) => text.replace(/\s+/g, " ").trim();

/** A page without its scripts, styles and comments: the part that says something to a reader. */
const withoutCode = (html: string) => html.replace(/<!--[\s\S]*?-->/g, "").replace(/<(script|style|template|noscript)\b[\s\S]*?<\/\1\s*>/gi, "");
export const visibleText = (html: string) => collapse(decode(withoutCode(html).replace(/<head\b[\s\S]*?<\/head\s*>/i, "").replace(/<[^>]+>/g, " ")));
export const runsScripts = (html: string) => /<script\b(?![^>]*\btype=["']?application\/(?:ld\+)?json)/i.test(html);

/** Whether scripts fill in the page or a part of it: it has nothing to read, or an empty place with an id. */
export const isFilledByScripts = (html: string) =>
  runsScripts(html) && (visibleText(html) === "" || /<(div|main|section|ul|table|tbody)\b[^>]*\bid=[^>]*>\s*<\/\1\s*>/i.test(withoutCode(html)));

/** Finds a text in what a page shows, also when tags split it, as in `Orders <b>today</b>`. */
export function pageHasText(html: string, text: string): boolean {
  const wanted = collapse(text);
  const markup = withoutCode(html);
  return [decode(markup), decode(markup.replace(/<[^>]+>/g, "")), decode(markup.replace(/<[^>]+>/g, " "))].some((t) => collapse(t).includes(wanted));
}

/** The scripts, styles and images a page loads, by full address. */
export function pageAssets(html: string, pageUrl: string): string[] {
  const markup = html.replace(/<!--[\s\S]*?-->/g, "");
  const base = /<base\b[^>]*\bhref=["']([^"']+)["']/i.exec(markup)?.[1];
  const assets = new Set<string>();
  for (const [, link] of markup.matchAll(/<(?:script|link|img|source)\b[^>]*?\b(?:src|href)=["']([^"']+)["']/gi)) {
    try {
      const url = new URL(decode(link!), base ? new URL(base, pageUrl) : pageUrl);
      url.hash = "";
      if (/^https?:$/.test(url.protocol) && ASSET_RE.test(url.pathname)) assets.add(url.toString());
    } catch {
      // Not an address, for example a template that a script fills in.
    }
  }
  return [...assets];
}

export async function runUiChecks(ctx: QaUiContext): Promise<void> {
  const { log } = ctx;
  const pages: QaUiPageCheck[] =
    ctx.routes.length > 0
      ? ctx.routes.map((route) => (typeof route === "string" ? { path: route } : route))
      : [{ path: ctx.baseUrl.pathname || "/" }];
  const html = new Map<string, string>();
  const checkedAssets = new Set<string>();
  const otherHosts = new Set<string>();
  const shells: string[] = [];

  const failure = (severity: QaSeverity, failureClass: string, title: string, url: string, expected: string, actual: string, method = "GET", body?: string): ProbeOutcome => ({
    passed: false,
    failure: {
      severity, surface: "ui", adapter: ADAPTER, failureClass, title, target: url, expected, actual,
      repro: { kind: "ui_http", method, url, summary: `${method} ${sanitizeQaUrl(url)}` },
      ...(body ? { evidence: [`body=${redactQaText(body, 180)}`] } : {}),
    },
  });
  const unreachable = (page: string, url: string, res: QaHttpError): ProbeOutcome =>
    res.budget
      ? { passed: false, notRun: res.error, budget: res.budget }
      : failure("critical", res.failureClass, `UI route '${page}' unreachable (${res.failureClass})`, url, "HTTP 200 HTML page", res.error);
  const urlOf = (page: QaUiPageCheck) => (ctx.routes.length > 0 ? new URL(page.path, ctx.baseUrl).toString() : ctx.baseUrl.toString());

  /** The page as it was loaded, or loaded again when a check is repeated. */
  const content = async (page: QaUiPageCheck, run: number): Promise<{ html: string } | { outcome: ProbeOutcome }> => {
    if (run === 0) return { html: html.get(page.path) ?? "" };
    const res = await ctx.request(urlOf(page), "GET");
    return res.ok ? { html: res.body } : { outcome: unreachable(page.path, urlOf(page), res) };
  };
  const cannotTell = (text: string, where: string): ProbeOutcome => ({
    passed: false,
    notRun: `'${redactQaText(text, 60)}' is not in the HTML of ${where}. Scripts run there and may add it, which only a browser can tell. Use 'playwright_spec'.`,
  });

  for (const page of pages) {
    const url = urlOf(page);
    const loaded = await log.probe("ui", ADAPTER, `page ${page.path}`, async () => {
      const res = await ctx.request(url, "GET");
      if (!res.ok) return unreachable(page.path, url, res);
      if (res.status >= 400) {
        return failure(res.status >= 500 ? "critical" : "high", "ui_http_error", `UI route '${page.path}' returned HTTP ${res.status}`, url, "HTTP 200", `HTTP ${res.status}`, "GET", res.body);
      }
      const [secret] = scanContentForSecrets(url, res.body);
      if (secret) {
        return failure("critical", "secret_leak", `Secret material rendered in UI HTML at '${page.path}'`, url, "No secrets in the HTML", `Looks like a secret: ${secret.rule}`);
      }
      html.set(page.path, res.body);
      return { passed: true };
    });
    if (!loaded) continue;
    const source = html.get(page.path)!;
    if (isFilledByScripts(source)) shells.push(page.path);

    for (const text of (page.expect_text ?? []).filter(Boolean)) {
      await log.probe("ui", ADAPTER, `text on ${page.path}`, async (run) => {
        const now = await content(page, run);
        if ("outcome" in now) return now.outcome;
        if (pageHasText(now.html, text)) return { passed: true };
        if (runsScripts(now.html)) return cannotTell(text, page.path);
        return failure("high", "ui_missing_content", `UI route '${page.path}' missing expected text '${redactQaText(text, 50)}'`, url, `The page shows '${redactQaText(text, 80)}'`, "The text is not on the page");
      });
    }
    for (const text of [...ctx.forbidText, ...(page.forbid_text ?? [])].filter(Boolean)) {
      await log.probe("ui", ADAPTER, `forbidden text on ${page.path}`, async (run) => {
        const now = await content(page, run);
        if ("outcome" in now) return now.outcome;
        if (!pageHasText(now.html, text)) return { passed: true };
        return failure("high", "ui_forbidden_content", `UI route '${page.path}' contains forbidden error/text '${redactQaText(text, 50)}'`, url, `The page does not show '${redactQaText(text, 80)}'`, "The text is on the page");
      });
    }

    for (const asset of pageAssets(source, url)) {
      const { origin, pathname, host } = new URL(asset);
      if (origin !== ctx.baseUrl.origin) {
        otherHosts.add(host);
        continue;
      }
      if (checkedAssets.has(asset)) continue;
      checkedAssets.add(asset);
      await log.probe("ui", ADAPTER, `file ${pathname}`, async () => {
        let method = "HEAD";
        let res = await ctx.request(asset, method);
        // Many servers answer HEAD only for some of their routes.
        if (res.ok && (res.status === 405 || res.status === 501)) res = await ctx.request(asset, (method = "GET"));
        if (!res.ok && res.budget) return { passed: false, notRun: res.error, budget: res.budget };
        // A server for a single-page app often answers every unknown address with the page itself.
        const isPage = res.ok && /\.(?:m?js|css)$/i.test(pathname) && /\btext\/html\b/i.test(res.contentType);
        if (res.ok && res.status < 400 && !isPage) return { passed: true };
        const actual = !res.ok ? res.error : isPage ? "An HTML page" : `HTTP ${res.status}`;
        return failure("high", "broken_ui_asset", `Broken static UI asset '${pathname}' referenced from '${page.path}'`, asset, "The file", actual, method);
      });
    }
  }

  const open = pages.filter((page) => html.has(page.path));
  for (const text of ctx.expectText.filter(Boolean)) {
    if (open.length === 0) {
      log.missed("ui", ADAPTER, `'${redactQaText(text, 60)}' was not looked for, because no page could be opened.`);
      continue;
    }
    const [first] = open;
    await log.probe("ui", ADAPTER, `text '${text}'`, async (run) => {
      const scripted: string[] = [];
      for (const page of open) {
        const now = await content(page, run);
        if ("outcome" in now) return now.outcome;
        if (pageHasText(now.html, text)) return { passed: true };
        if (runsScripts(now.html)) scripted.push(page.path);
      }
      if (scripted.length > 0) return cannotTell(text, listSome(scripted));
      const title = open.length === 1 ? `UI route '${first!.path}' missing expected text` : `None of the ${open.length} UI pages has the expected text`;
      return failure("high", "ui_missing_content", `${title} '${redactQaText(text, 50)}'`, urlOf(first!), `A page shows '${redactQaText(text, 80)}'`, "The text is on none of the pages");
    });
  }

  if (shells.length > 0) log.note("ui", ADAPTER, `Scripts fill in all or part of ${listSome(shells)}, so what a user sees there was not tested. That needs a browser: use 'playwright_spec'.`);
  if (otherHosts.size > 0) log.note("ui", ADAPTER, `Files from other hosts were not checked: ${listSome([...otherHosts])}.`);
}
