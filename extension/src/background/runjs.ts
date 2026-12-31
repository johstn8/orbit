// run_javascript: runs code the user approved in the page's own JavaScript world.
//
// Never in the extension's isolated world: there it could reach Orbit's own APIs and
// messages. In the page it can do what the page's scripts can, and nothing more.
// Sites can forbid eval (Content Security Policy); then an inline script is tried.

declare const browser: any;

export interface JsOutcome {
  value?: string;
  error?: string;
  logs: string[];
}

/** Runs in the page. Must stay self-contained: it is sent there as source text. */
export function harness(fn: () => Promise<any>, timeoutMs: number): Promise<JsOutcome> {
  const logs: string[] = [];
  const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "… (cut)" : s);
  const show = (v: any): string => {
    if (typeof v === "string") return v;
    if (v instanceof Error) return `${v.name}: ${v.message}`;
    if (v instanceof Element) return v.outerHTML;
    if (typeof v === "function" || typeof v === "symbol" || typeof v === "bigint" || v === undefined) return String(v);
    if (v instanceof NodeList || v instanceof HTMLCollection) return JSON.stringify(Array.from(v as any, (e: any) => cut(e.outerHTML || String(e), 500)), null, 1);
    const seen = new WeakSet();
    try {
      return JSON.stringify(v, (_k, x) => {
        if (typeof x === "bigint" || typeof x === "function") return String(x);
        if (x instanceof Element) return cut(x.outerHTML, 500);
        if (x instanceof Map) return Array.from(x);
        if (x instanceof Set) return Array.from(x);
        if (x && typeof x === "object") {
          if (seen.has(x)) return "(repeated)";
          seen.add(x);
        }
        return x;
      }, 1) ?? String(v);
    } catch {
      return String(v);
    }
  };
  const add = (kind: string, args: any[]) => { if (logs.length < 100) logs.push(cut(`[${kind}] ${args.map(show).join(" ")}`, 2000)); };
  const c: any = console;
  const original: any = {};
  for (const k of ["log", "info", "warn", "error", "debug"]) {
    original[k] = c[k];
    c[k] = (...a: any[]) => { add(k, a); original[k].apply(c, a); };
  }
  const onError = (e: any) => add("uncaught", [e.error || e.message || "error"]);
  const onReject = (e: any) => add("unhandled rejection", [e.reason]);
  addEventListener("error", onError);
  addEventListener("unhandledrejection", onReject);
  let timer: any;
  const limit = new Promise((_, no) => { timer = setTimeout(() => no(new Error(`Stopped waiting after ${timeoutMs / 1000} s.`)), timeoutMs); });
  return Promise.race([new Promise((ok) => ok(fn())), limit])
    .then((v) => ({ value: cut(show(v), 20000), logs }), (e) => ({ error: cut(show(e), 2000), logs }))
    .then((r: any) => {
      clearTimeout(timer);
      // Passwords typed into the page never leave it.
      const typed = Array.from(document.querySelectorAll<HTMLInputElement>("input[type=password]"), (i) => i.value).filter((v) => v.length > 3);
      const hide = (t: string) => typed.reduce((x, v) => x.split(v).join("(hidden by Orbit)"), t);
      if (r.value) r.value = hide(r.value);
      if (r.error) r.error = hide(r.error);
      r.logs = logs.map(hide);
      for (const k in original) c[k] = original[k];
      removeEventListener("error", onError);
      removeEventListener("unhandledrejection", onReject);
      return r;
    });
}

/** World MAIN: by eval. `{ blocked: true }` when the site forbids it (nothing has run then). */
export function runByEval(harnessSource: string, code: string, timeoutMs: number): any {
  let run: any, make: any;
  try {
    run = new Function(`return (${harnessSource})`)();
    make = new Function("return (async function(){}).constructor")();
  } catch {
    return { blocked: true };
  }
  let fn: any;
  try {
    fn = make(code);
  } catch (e: any) {
    return { error: `${e?.name || "Error"}: ${e?.message || e}`, logs: [] };
  }
  return run(fn, timeoutMs);
}

/** Isolated world: adds an inline script, which itself runs in the page's world. */
export function runByScript(harnessSource: string, code: string, timeoutMs: number): any {
  return new Promise((resolve) => {
    const s = document.createElement("script");
    const nonce = (document.querySelector("script[nonce]") as any)?.nonce;
    if (nonce) s.nonce = nonce;
    const wait = (ms: number, r: any) => setTimeout(() => { s.remove(); resolve(r); }, ms);
    let timer = 0 as any;
    s.addEventListener("orbit-started", () => { clearTimeout(timer); timer = wait(timeoutMs + 1000, { error: "No answer from the page.", logs: [] }); });
    s.addEventListener("orbit-done", () => {
      clearTimeout(timer);
      const r = s.getAttribute("data-result");
      s.remove();
      try { resolve(JSON.parse(r || "")); } catch { resolve({ error: "The page returned no readable result.", logs: [] }); }
    });
    s.textContent = `{const s=document.currentScript;s.dispatchEvent(new Event("orbit-started"));(${harnessSource})(async function(){\n${code}\n},${Number(timeoutMs)}).then(r=>{s.setAttribute("data-result",JSON.stringify(r));s.dispatchEvent(new Event("orbit-done"))})}`;
    timer = wait(400, { blocked: true });
    (document.head || document.documentElement).appendChild(s);
  });
}

export async function runInPage(tabId: number, code: string, timeoutMs: number): Promise<(JsOutcome & { blocked?: boolean; via: string }) | null> {
  const args = [harness.toString(), code, timeoutMs];
  const target = { tabId };
  const first = (await browser.scripting.executeScript({ target, world: "MAIN", func: runByEval, args }))?.[0]?.result;
  if (first && !first.blocked) return { ...first, via: "eval" };
  if (!first) return null; // ran, but no answer: never run it a second time
  const second = (await browser.scripting.executeScript({ target, func: runByScript, args }))?.[0]?.result;
  return second ? { ...second, via: "script" } : null;
}

/** What a script returns goes to the AI provider: take out the site's cookie values and
 *  anything that looks like a sign-in token. */
export function redactSecrets(text: string, cookieValues: string[]): string {
  const values = new Set<string>();
  for (const v of cookieValues) {
    values.add(v);
    try { values.add(decodeURIComponent(v)); } catch { /* not encoded */ }
  }
  for (const v of [...values].filter((v) => v.length >= 8).sort((a, b) => b.length - a.length)) text = text.split(v).join("(hidden by Orbit)");
  return text
    .replace(/\beyJ[\w-]{8,}\.[\w-]{8,}(\.[\w-]*)?/g, "(hidden by Orbit)")
    .replace(/\b(Bearer\s+)[\w.~+/=-]{12,}/gi, "$1(hidden by Orbit)");
}

/** What the approval should point out about a script. */
export function scriptWarnings(code: string): string[] {
  const w: string[] = [];
  if (/cookie|localStorage|sessionStorage|indexedDB/i.test(code)) w.push("reads or changes data this site has stored");
  if (/\bfetch\b|XMLHttpRequest|sendBeacon|WebSocket|\.submit\s*\(|EventSource/.test(code)) w.push("can send data over the network");
  if (/password/i.test(code)) w.push("mentions passwords");
  if (/\beval\b|\bFunction\s*\(|atob|fromCharCode|\\x[0-9a-f]{2}|\bimport\s*\(/i.test(code)) w.push("contains hidden or loaded code");
  return w;
}
