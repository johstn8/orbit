import { afterEach, describe, expect, it, vi } from "vitest";
import { CloseGuard } from "../src/background/closeguard";
import { createLeaveGuard } from "../src/content/leaveguard";

describe("CloseGuard", () => {
  const setup = () => {
    let now = 0;
    const working = new Map<number, string>(), sent: any[] = [], closed: any[] = [];
    const g = new CloseGuard({ working: () => working, send: async (id, on) => { sent.push([id, on]); return { url: `https://t${id}.example/` }; }, closed: (c, u) => closed.push([c, u]) }, () => now);
    return { g, working, sent, closed, pass: (ms: number) => (now += ms) };
  };
  it("guards a tab only while its chat works, and renews", async () => {
    const { g, working, sent, pass } = setup();
    working.set(1, "a"); g.update(); g.update();
    expect(sent).toEqual([[1, true]]);
    pass(61_000); g.update();
    expect(sent).toHaveLength(2);
    working.clear(); g.update();
    expect(sent.at(-1)).toEqual([1, false]);
    expect(g.loaded(1)).toBe(false);
  });
  it("reports a closed tab once, unless Safari asked or the agent closed it", async () => {
    const { g, working, closed } = setup();
    working.set(1, "a"); working.set(2, "b"); g.update(); await Promise.resolve(); await Promise.resolve();
    g.expect(2); g.removed(2); g.removed(3);
    expect(closed).toEqual([]);
    g.loaded(1, "https://new.example/"); g.removed(1); g.removed(1);
    expect(closed).toEqual([["a", "https://new.example/"]]);
  });
});

describe("createLeaveGuard", () => {
  afterEach(() => vi.useRealTimers());
  const leaves = () => { const e = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(e); return !e.defaultPrevented; };
  it("asks while guarded, but not for links, forms, the agent's steps or after it expired", () => {
    vi.useFakeTimers();
    let alive = true, asked = 0;
    const g = createLeaveGuard(() => alive, () => asked++);
    expect(leaves()).toBe(true);
    g.set(true);
    expect(leaves()).toBe(false);
    expect(asked).toBe(1);
    document.body.innerHTML = `<a href="#x"><b>link</b></a><p>text</p><form></form>`;
    document.querySelector("p")!.click();
    expect(leaves()).toBe(false);
    document.querySelector("b")!.click();
    expect(leaves()).toBe(true);
    vi.advanceTimersByTime(2100);
    expect(leaves()).toBe(false);
    document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true }));
    expect(leaves()).toBe(true);
    vi.advanceTimersByTime(4100);
    g.allow(5000);
    expect(leaves()).toBe(true);
    vi.advanceTimersByTime(5100);
    alive = false; expect(leaves()).toBe(true); alive = true;
    vi.advanceTimersByTime(180_000);
    expect(leaves()).toBe(true);
    g.set(true); expect(leaves()).toBe(false);
    g.set(false); expect(leaves()).toBe(true);
  });
});
