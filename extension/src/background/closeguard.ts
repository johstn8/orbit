// Warns before a tab is closed in which the sidebar is open or a chat is still working.
//
// Safari lets extensions neither stop nor delay closing a tab. The page itself can make
// Safari ask ("leave this page?"), which the content script does while the tab is guarded.
// Safari only asks if the user has clicked or typed in that page; otherwise the tab just
// closes, and Orbit then offers to open it again.

export interface CloseGuardHost {
  /** Tab id → conversation, for every tab a running chat works in. */
  working(): Map<number, string>;
  /** Turn the page's question on or off; resolves with the page's address. */
  send(tabId: number, on: boolean): Promise<{ url?: string } | undefined>;
  /** The sidebar is open in this tab: its page's address and chat, if known. */
  open(tabId: number): { url?: string; conv?: string } | undefined;
  closed(conversationId: string | undefined, url: string | undefined): void;
}

const RENEW_MS = 60_000; // the page forgets after 3 minutes, should this background go away

export class CloseGuard {
  private tabs = new Map<number, { conv: string; url?: string; sentAt: number }>();
  /** Tabs whose closing needs no notice: Safari asked, or the agent closes them itself. */
  private expected = new Map<number, number>();
  constructor(private host: CloseGuardHost, private now: () => number = Date.now) {}

  has(tabId: number) { return this.tabs.has(tabId); }

  /** Call whenever chats start, stop or change tabs, and regularly while one runs. */
  update() {
    const working = this.host.working();
    for (const id of [...this.tabs.keys()]) {
      if (working.has(id)) continue;
      this.tabs.delete(id);
      this.host.send(id, false).catch(() => {});
    }
    for (const [id, conv] of working) {
      const t = this.tabs.get(id);
      if (t && t.conv === conv && this.now() - t.sentAt < RENEW_MS) continue;
      const entry = { conv, url: t?.url, sentAt: this.now() };
      this.tabs.set(id, entry);
      this.host.send(id, true).then((r) => { if (r?.url) entry.url = r.url; }).catch(() => {});
    }
  }

  /** A page loaded in the tab: remember its address, tell it whether to ask. */
  loaded(tabId: number, url?: string): boolean {
    const t = this.tabs.get(tabId);
    if (t && url) t.url = url;
    return !!t;
  }

  expect(tabId: number, ms = 60_000) { this.expected.set(tabId, this.now() + ms); }

  removed(tabId: number) {
    const t = this.tabs.get(tabId);
    const quiet = (this.expected.get(tabId) ?? 0) > this.now();
    this.tabs.delete(tabId);
    this.expected.delete(tabId);
    if (quiet) return;
    const open = this.host.open(tabId);
    if (t) this.host.closed(t.conv, t.url || open?.url);
    else if (open?.url) this.host.closed(open.conv, open.url);
  }
}
