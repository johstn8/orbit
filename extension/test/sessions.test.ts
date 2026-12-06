import { describe, it, expect, beforeEach } from "vitest";
import { isLocalOnlyCookie } from "../src/background/localcookies";
import { SessionSync } from "../src/background/sessions";

type C = { name: string; value: string; domain: string; path?: string; secure?: boolean; httpOnly?: boolean; hostOnly?: boolean; session?: boolean; storeId?: string };

// A minimal in-memory cookie store as Safari's extension API exposes it (one store, one tab).
function fakeBrowser(initial: C[]) {
  let jar: C[] = initial.map((c) => ({ secure: true, ...c, path: c.path ?? "/" }));
  const host = (d: string) => d.replace(/^\./, "");
  const api = {
    cookies: {
      getAllCookieStores: async () => [{ id: "s1", tabIds: [1] }],
      getAll: async ({ domain }: { domain: string }) => jar.filter((c) => host(c.domain) === domain || host(c.domain).endsWith("." + domain)),
      set: async (d: any) => {
        const domain = d.domain ?? new URL(d.url).hostname;
        jar = jar.filter((c) => !(c.name === d.name && host(c.domain) === host(domain) && c.path === d.path));
        jar.push({ name: d.name, value: d.value, domain, path: d.path, secure: d.secure });
      },
      remove: async (d: any) => { jar = jar.filter((c) => !(c.name === d.name && host(c.domain) === new URL(d.url).hostname)); },
      onChanged: { addListener: () => {} },
    },
    tabs: { query: async () => [{ id: 1 }] },
  };
  (globalThis as any).browser = api;
  return { jar: () => jar };
}

const deps = { config: () => null, sendEvent: () => {}, isDefaultProfile: () => true };

describe("isLocalOnlyCookie", () => {
  it("keeps bot protection and analytics cookies in their profile", () => {
    for (const n of ["__cf_bm", "cf_clearance", "_cfuvid", "__cflb", "cf_chl_rc_m", "_abck", "bm_sz", "datadome",
                     "incap_ses_123_456", "visid_incap_1", "_pxhd", "_ga", "_ga_ABC123", "_gid", "_gcl_au", "_fbp", "_dd_s",
                     "mp_abc_mixpanel", "AMP_abc", "ajs_anonymous_id"]) {
      expect(isLocalOnlyCookie(n), n).toBe(true);
    }
  });
  it("never catches login cookies", () => {
    for (const n of ["__Secure-next-auth.session-token", "__Secure-next-auth.session-token.0", "__Secure-next-auth.session-token.1",
                     "__Host-next-auth.csrf-token", "sessionKey", "user_session", "SID", "__Secure-1PSID", "SAPISID", "li_at",
                     "sessionid", "ds_user_id", "oai-did", "mp_session", "gh_sess"]) {
      expect(isLocalOnlyCookie(n), n).toBe(false);
    }
  });
});

describe("SessionSync with local-only cookies", () => {
  let fb: ReturnType<typeof fakeBrowser>;
  beforeEach(() => {
    fb = fakeBrowser([
      { name: "__Secure-next-auth.session-token.0", value: "A0", domain: "chatgpt.com" },
      { name: "__Secure-next-auth.session-token.1", value: "A1", domain: "chatgpt.com" },
      { name: "__cf_bm", value: "cf-source", domain: ".chatgpt.com" },
      { name: "_ga", value: "ga-source", domain: ".chatgpt.com" },
    ]);
  });

  it("exports the login but not the bound cookies", async () => {
    const out = await new SessionSync(deps).exportCookies(["chatgpt.com"]);
    expect(out.cookies.map((c: any) => c.name).sort()).toEqual(["__Secure-next-auth.session-token.0", "__Secure-next-auth.session-token.1"]);
  });

  it("imports the login, leaves the target's own bound cookies alone and doesn't mirror them away", async () => {
    fb = fakeBrowser([
      { name: "__cf_bm", value: "cf-target", domain: ".chatgpt.com" },
      { name: "cf_clearance", value: "clear-target", domain: ".chatgpt.com" },
      { name: "stale_login_part", value: "x", domain: "chatgpt.com" },
    ]);
    const incoming = [
      { name: "__Secure-next-auth.session-token.0", value: "A0", domain: "chatgpt.com", path: "/", secure: true, hostOnly: true },
      { name: "__cf_bm", value: "cf-source", domain: ".chatgpt.com", path: "/", secure: true }, // from an older Orbit
    ];
    const r = await new SessionSync(deps).importCookies(["chatgpt.com"], incoming, [], true);
    const jar = Object.fromEntries(fb.jar().map((c) => [c.name, c.value]));
    expect(jar["__Secure-next-auth.session-token.0"]).toBe("A0");
    expect(jar["__cf_bm"]).toBe("cf-target");          // not overwritten
    expect(jar["cf_clearance"]).toBe("clear-target");  // not mirrored away
    expect(jar["stale_login_part"]).toBeUndefined();  // mirroring still works for the rest
    expect(r.expected).toBe(1);
    expect(r.verified).toBe(1);
  });

  it("compares logins without the bound cookies", async () => {
    const st = await new SessionSync(deps).state(["chatgpt.com"]);
    expect(st.cookies.map((c: any) => c.k.split("|")[0]).sort()).toEqual(["__Secure-next-auth.session-token.0", "__Secure-next-auth.session-token.1"]);
  });
});
