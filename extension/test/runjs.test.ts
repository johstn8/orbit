import { beforeEach, describe, expect, it } from "vitest";
import { harness, redactSecrets, runByEval, scriptWarnings } from "../src/background/runjs";

const run = (code: string, ms = 1000) => Promise.resolve(runByEval(harness.toString(), code, ms));
beforeEach(() => { document.body.innerHTML = ""; });

describe("runByEval", () => {
  it("returns values, awaits, and sees the page", async () => {
    document.body.innerHTML = "<p>a</p><p>b</p>";
    expect((await run("return document.querySelectorAll('p').length")).value).toBe("2");
    expect(JSON.parse((await run("return await Promise.resolve({a:[1]})")).value)).toEqual({ a: [1] });
    expect((await run("return document.querySelector('p')")).value).toBe("<p>a</p>");
  });
  it("captures the console and puts it back", async () => {
    const before = console.log;
    const r = await run("console.log('hi', {x:1}); console.warn('w')");
    expect(r.value).toBe("undefined");
    expect(r.logs[0]).toMatch(/^\[log\] hi/);
    expect(r.logs[1]).toBe("[warn] w");
    expect(console.log).toBe(before);
  });
  it("reports syntax and runtime errors and time-outs", async () => {
    expect((await run("return (")).error).toMatch(/SyntaxError/);
    expect((await run("throw new TypeError('x')")).error).toBe("TypeError: x");
    expect((await run("await new Promise(() => {})", 1000)).error).toMatch(/Stopped waiting/);
  });
  it("handles circular values and hides typed passwords", async () => {
    expect((await run("const a={};a.a=a;return a")).value).toContain("(repeated)");
    document.body.innerHTML = "<input type=password>";
    (document.querySelector("input") as HTMLInputElement).value = "geheim123";
    expect((await run("console.log(document.querySelector('input').value); return 'x geheim123'"))).toEqual({ value: "x (hidden by Orbit)", logs: ["[log] (hidden by Orbit)"] });
  });
});

describe("redactSecrets", () => {
  it("removes cookie values and tokens, keeps short values", () => {
    const t = redactSecrets("sid=abcdefgh%201 dec=abcdefgh 1 on=true jwt=eyJhbGciOiJI.eyJzdWIiOiIx.sig Authorization: Bearer abcdefghijklmnop", ["abcdefgh%201", "true"]);
    expect(t).toBe("sid=(hidden by Orbit) dec=(hidden by Orbit) on=true jwt=(hidden by Orbit) Authorization: Bearer (hidden by Orbit)");
  });
});

describe("scriptWarnings", () => {
  it("points out storage, network and hidden code", () => {
    expect(scriptWarnings("return document.title")).toEqual([]);
    expect(scriptWarnings("fetch('/x',{body:document.cookie})")).toHaveLength(2);
    expect(scriptWarnings("eval(atob('x'))")).toHaveLength(1);
  });
});
