import { describe, it, expect, beforeEach } from "vitest";
import { fileInputFor, attachFile } from "../src/content/dom-tools";

beforeEach(() => { document.body.innerHTML = ""; });

describe("fileInputFor", () => {
  it("finds the hidden input next to an upload button", () => {
    document.body.innerHTML = `<div class="row"><button id="b">Upload Receipt</button><input id="f" type="file" hidden accept=".pdf"></div><input type="file" id="other-far">`;
    // the far input is outside the button's own row
    expect(fileInputFor(document.getElementById("b"))?.id).toBe("f");
  });
  it("uses the input itself, a label's control, or one inside a drop area", () => {
    document.body.innerHTML = `<input id="a" type="file"><label id="l" for="c">Choose</label><input id="c" type="file"><div id="zone"><span>Drop here</span><input id="z" type="file"></div>`;
    expect(fileInputFor(document.getElementById("a"))?.id).toBe("a");
    expect(fileInputFor(document.getElementById("l"))?.id).toBe("c");
    expect(fileInputFor(document.getElementById("zone"))?.id).toBe("z");
  });
  it("is unambiguous: two inputs around the element give none; no element uses the page's only input", () => {
    document.body.innerHTML = `<div><button id="b">Upload</button><input type="file"><input type="file"></div>`;
    expect(fileInputFor(document.getElementById("b"))).toBeNull();
    document.body.innerHTML = `<p>x</p><input id="only" type="file">`;
    expect(fileInputFor(null)?.id).toBe("only");
  });
  it("ignores disabled inputs", () => {
    document.body.innerHTML = `<div><button id="b">Upload</button><input type="file" disabled></div>`;
    expect(fileInputFor(document.getElementById("b"))).toBeNull();
  });
});

describe("attachFile", () => {
  it("sets the file and fires input and change like a user's choice", () => {
    // jsdom has no DataTransfer: a minimal stand-in with the API Safari offers.
    (globalThis as any).DataTransfer = class { list: File[] = []; items = { add: (f: File) => this.list.push(f) }; get files() { return this.list; } };
    document.body.innerHTML = `<div><button id="b">Upload Receipt</button><input id="f" type="file" accept=".pdf"></div>`;
    const input = document.getElementById("f") as HTMLInputElement;
    let set: any = null;
    Object.defineProperty(input, "files", { get: () => set, set: (v) => { set = v; }, configurable: true });
    const events: string[] = [];
    input.addEventListener("input", () => events.push("input"));
    input.addEventListener("change", () => events.push("change"));
    const msg = attachFile(document.getElementById("b"), new File(["%PDF"], "Beleg.pdf", { type: "application/pdf" }));
    expect(set?.[0]?.name).toBe("Beleg.pdf");
    expect(events).toEqual(["input", "change"]);
    expect(msg).toContain("Beleg.pdf");
  });
});
