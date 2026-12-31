import { act } from "react";
import { expect, it } from "vitest";

const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const area = () => document.querySelector("textarea") as HTMLTextAreaElement;
const click = async (title: string) => { (document.querySelector(`button[title="${title}"]`) as HTMLButtonElement).click(); await tick(); };

it("keeps the draft and attached files while Settings or History is open", async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  document.body.innerHTML = `<div id="root"></div>`;
  let deliver: (m: any) => void = () => {};
  (globalThis as any).browser = { runtime: { connect: () => ({ onMessage: { addListener: (f: any) => (deliver = f) }, onDisconnect: { addListener() {} }, postMessage() {} }) } };
  await act(async () => { await import("../src/panel/panel"); });
  await act(async () => deliver({ type: "state", state: {
    connection: "connected", running: false, conversation: null, conversations: [], approvals: [], usage: {}, runningIds: [],
    providers: [{ id: "claude", name: "Claude", available: true, state: "ready", models: [{ id: "opus", name: "Opus" }], defaultModel: "opus" }],
    settings: { provider: "claude", models: {}, effort: {}, approvalMode: "sensitive", tabScope: "tab" },
    agent: { computerAccess: "none", folders: [], allowCommands: false, allowJavaScript: false },
  } }));
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area(), "mein Entwurf");
    area().dispatchEvent(new Event("input", { bubbles: true }));
    const picker = document.querySelector("input[type=file]") as HTMLInputElement;
    Object.defineProperty(picker, "files", { value: [new File(["x"], "notiz.txt", { type: "text/plain" })] });
    picker.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await tick();
  expect(document.querySelector(".att-list")?.textContent).toContain("notiz");
  const composer = document.querySelector(".composer") as HTMLElement;
  for (const view of ["Settings", "History"]) {
    await click(view);
    expect(composer.style.display).toBe("none");
    await click("Back");
    expect(composer.style.display).toBe("");
    expect(area().value).toBe("mein Entwurf");
    expect(document.querySelector(".att-list")?.textContent).toContain("notiz");
  }
});
