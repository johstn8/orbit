import { describe, it, expect } from "vitest";
import { excessCookies, CookieBudget, COOKIE_BUDGETS } from "../src/background/cookiebudget";

type C = { name: string; value: string; domain: string; path: string; secure: boolean; expirationDate?: number; session?: boolean };
const mk = (name: string, exp?: number, domain = "chatgpt.com"): C => ({ name, value: "x", domain, path: "/", secure: true, expirationDate: exp });

function fake(initial: C[]) {
  let jar = [...initial];
  const h = (d: string) => d.replace(/^\./, "");
  (globalThis as any).browser = {
    cookies: {
      getAll: async ({ domain }: any) => jar.filter((c) => h(c.domain) === domain || h(c.domain).endsWith("." + domain)),
      remove: async (d: any) => { jar = jar.filter((c) => !(c.name === d.name && h(c.domain) === new URL(d.url).hostname)); },
      onChanged: { addListener: () => {} },
    },
  };
  return () => jar;
}

describe("cookie budget", () => {
  const rule = { domain: "chatgpt.com", prefixes: ["conv_key_", "history_off_"], keep: 3 };

  it("keeps the newest per prefix and nothing else is touched", () => {
    const list = [
      ...[1, 2, 3, 4, 5].map((i) => mk(`conv_key_${i}`, 1000 + i)),
      ...[1, 2].map((i) => mk(`history_off_${i}`, 1000 + i)),
      mk("__Secure-next-auth.session-token.0", 1), mk("cf_clearance", 1), mk("conv_key_9", 1, "example.com"),
    ];
    expect(excessCookies(list, rule).map((c) => c.name).sort()).toEqual(["conv_key_1", "conv_key_2"]);
  });

  it("treats session cookies as newest", () => {
    const list = [mk("conv_key_a", 5), mk("conv_key_b", 6), mk("conv_key_c", 7), { ...mk("conv_key_s"), session: true }];
    expect(excessCookies(list, rule).map((c) => c.name)).toEqual(["conv_key_a"]);
  });

  it("trims a real pile down to the budget and keeps the login", async () => {
    const jar = fake([
      ...Array.from({ length: 300 }, (_, i) => mk(`conv_key_${i}`, 2000 + i)),
      ...Array.from({ length: 120 }, (_, i) => mk(`history_off_${i}`, 2000 + i)),
      mk("__Secure-next-auth.session-token.0", 9), mk("__Secure-next-auth.session-token.1", 9),
    ]);
    const removed = await new CookieBudget(COOKIE_BUDGETS).trim();
    const names = jar().map((c) => c.name);
    expect(removed).toBe(420 - 100);
    expect(names.filter((n) => n.startsWith("conv_key_")).length).toBe(50);
    expect(names).toContain("conv_key_299");
    expect(names).not.toContain("conv_key_249");
    expect(names).toContain("__Secure-next-auth.session-token.0");
    expect(names).toContain("__Secure-next-auth.session-token.1");
  });
});
