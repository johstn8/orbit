import { act } from "react";
import { expect, it } from "vitest";

it("offers an update, warns first, and keeps it in Settings after the button is hidden", async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  document.body.innerHTML = `<div id="root"></div>`;
  let deliver: (m: any) => void = () => {};
  const sent: any[] = [];
  (globalThis as any).browser = { runtime: { connect: () => ({ onMessage: { addListener: (f: any) => (deliver = f) }, onDisconnect: { addListener() {} }, postMessage: (m: any) => sent.push(m) }) } };
  await act(async () => { await import("../src/panel/panel"); });
  const show = (update: any) => act(async () => deliver({ type: "state", state: {
    connection: "connected", running: false, conversation: null, conversations: [], approvals: [], usage: {}, providers: [],
    settings: { provider: "claude", models: {}, effort: {}, approvalMode: "sensitive", tabScope: "tab" },
    agent: { computerAccess: "none", folders: [], allowCommands: false, allowJavaScript: false }, update,
  } }));
  const press = (text: string) => act(async () => { ([...document.querySelectorAll("button")].find((b) => b.textContent === text || b.title === text) as HTMLButtonElement).click(); });
  const updates = () => sent.filter((m) => m.type === "update").map((m) => m.action);
  await show({ current: "1.0.0", dismissed: false, phase: "idle" });
  expect(document.querySelector(".update-pill")).toBeNull();
  await show({ current: "1.0.0", available: "1.1.0", dismissed: false, phase: "idle", busy: true });
  await press("Update available");
  expect(updates()).toEqual([]);
  expect(document.querySelector(".update-card")?.textContent).toMatch(/reload.*Running chats stop/);
  await press("Cancel");
  await press("Update available");
  await press("Update");
  expect(updates()).toEqual(["install"]);
  await press("Hide update");
  expect(updates()).toEqual(["install", "dismiss"]);
  await show({ current: "1.0.0", available: "1.1.0", dismissed: true, phase: "idle" });
  expect(document.querySelector(".update-pill")).toBeNull();
  await press("Settings");
  expect(document.querySelector(".scroll-view")?.textContent).toContain("Orbit 1.1.0 is available");
});
