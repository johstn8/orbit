// Some sites set one cookie per conversation and never clean them up. chatgpt.com does
// this with conv_key_<id> and history_off_<id>: after a few hundred chats the Cookie
// header gets too large and every request fails with HTTP 431. Orbit keeps only the
// newest few of these per profile. Login cookies are never part of a rule, and values
// are never read for anything but the API's own remove call.
declare const browser: any;

export type BudgetRule = { domain: string; prefixes: string[]; keep: number };

export const COOKIE_BUDGETS: BudgetRule[] = [
  { domain: "chatgpt.com", prefixes: ["conv_key_", "history_off_"], keep: 50 },
];

const host = (d: string) => String(d || "").replace(/^\./, "").toLowerCase();
export const onDomain = (cookieDomain: string, domain: string) => {
  const h = host(cookieDomain);
  return h === domain || h.endsWith("." + domain);
};

// Cookies past the budget: per prefix, all but the `keep` newest. A cookie's expiry is
// the best age signal the API gives (these sites set a fixed lifetime); session cookies
// count as newest.
export function excessCookies<T extends { name: string; domain: string; expirationDate?: number; session?: boolean }>(cookies: T[], rule: BudgetRule): T[] {
  const out: T[] = [];
  for (const prefix of rule.prefixes) {
    const group = cookies.filter((c) => onDomain(c.domain, rule.domain) && String(c.name).startsWith(prefix));
    if (group.length <= rule.keep) continue;
    const age = (c: T) => (c.session || typeof c.expirationDate !== "number" ? Infinity : c.expirationDate);
    group.sort((a, b) => age(b) - age(a));
    out.push(...group.slice(rule.keep));
  }
  return out;
}

export class CookieBudget {
  private timer: any = null;
  private running = false;
  lastTrim: { removed: number; at: number } = { removed: 0, at: 0 };

  constructor(private rules: BudgetRule[] = COOKIE_BUDGETS, private delayMs = 10_000) {}

  start() {
    if (!browser.cookies?.getAll || !browser.cookies?.remove) return;
    browser.cookies.onChanged?.addListener?.((info: any) => {
      const c = info?.cookie;
      if (!c || info.removed) return;
      if (this.rules.some((r) => onDomain(c.domain, r.domain) && r.prefixes.some((p) => String(c.name).startsWith(p)))) this.schedule();
    });
    this.schedule(2000);
  }

  private schedule(ms = this.delayMs) {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.trim().catch(() => {}); }, ms);
  }

  async trim(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let removed = 0;
    try {
      for (const rule of this.rules) {
        const list: any[] = await browser.cookies.getAll({ domain: rule.domain }).catch(() => []);
        for (const c of excessCookies(list || [], rule)) {
          const url = `${c.secure ? "https" : "http"}://${host(c.domain)}${c.path || "/"}`;
          const ok = await browser.cookies.remove({ url, name: c.name, ...(c.storeId ? { storeId: c.storeId } : {}) }).then(() => true).catch(() => false);
          if (ok) removed++;
        }
      }
    } finally {
      this.running = false;
    }
    this.lastTrim = { removed, at: Date.now() };
    return removed;
  }
}
