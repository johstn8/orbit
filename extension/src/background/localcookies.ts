// Cookies that belong to one browser, device or connection and must never be copied
// between Safari profiles, whatever the user shares. Bot protection (Cloudflare, Akamai,
// DataDome, Imperva, PerimeterX) binds them to the client that solved its checks; copied
// into another profile they make the site distrust that profile's requests, and the
// mirroring removed the target's own copies. Analytics and telemetry ids only identify the
// browser and carry no login. They also change every few minutes, which made shared logins
// sync again and again.
const EXACT = new Set([
  // Cloudflare
  "__cf_bm", "cf_clearance", "_cfuvid", "__cflb", "__cfruid", "__cfwaitingroom", "__cfseq",
  // Akamai Bot Manager
  "_abck", "bm_sz", "bm_sv", "bm_mi", "bm_so", "bm_ss", "bm_lso", "ak_bmsc",
  // DataDome
  "datadome",
  // PerimeterX / HUMAN
  "_pxhd", "_pxvid", "_px2", "_px3", "pxcts",
  // Analytics and telemetry
  "_ga", "_gid", "_fbp", "_fbc", "_uetsid", "_uetvid", "_dd_s", "_clck", "_clsk",
  "ajs_anonymous_id", "ajs_user_id", "__stripe_mid", "__stripe_sid", "_hjsessionuser", "_hjsession",
]);
const PREFIXES = ["cf_chl_", "__cf_", "incap_ses_", "visid_incap_", "nlbi_", "_px", "_ga_", "_gat", "_gcl_", "_hjsession_", "_hjsessionuser_", "amp_"];

export function isLocalOnlyCookie(name: string): boolean {
  const n = String(name).toLowerCase();
  return EXACT.has(n) || PREFIXES.some((p) => n.startsWith(p)) || (n.startsWith("mp_") && n.endsWith("_mixpanel"));
}
