// Background script of one Safari profile's extension instance: the hub between
// the panel UI, the page content scripts and the native Orbit app.
import { chosenModel } from "../shared/models";
import { TOOLS } from "../shared/tools";
import {
  DEFAULT_SETTINGS, type ApprovalRequest, type ChatEvent, type Conversation, type PanelState, type PanelToBackground,
  type Settings, type UIMessage, type Block, type PageContext, type InstanceConfig, type TabPanelState,
} from "../shared/protocol";
import { HelperConnection } from "./helper";
import { ToolExecutor, type CallContext } from "./executor";
import { tabRpc } from "./tabrpc";
import { RoutingEngine } from "./routing";
import { SessionSync } from "./sessions";
import { CookieBudget } from "./cookiebudget";
import { runInPage } from "./runjs";
import { CloseGuard } from "./closeguard";

declare const browser: any;

const VERSION = browser.runtime.getManifest().version;

// ---------------- state ----------------

const state: PanelState = {
  connection: "connecting",
  providers: [],
  conversation: null,
  conversations: [],
  running: false,
  approvals: [],
  settings: { ...DEFAULT_SETTINGS },
  context: null,
  sidePanelMode: "page",
  agent: { computerAccess: "none", folders: [], allowCommands: false, allowJavaScript: false },
};

// Tabs in which the user opened the sidebar (per tab, like Safari's own sidebar is per window).
const panelTabs = new Set<number>();
/** Address of the page in each of those tabs, to reopen one closed by mistake. */
const panelUrls = new Map<number, string>();
// Per conversation: tabs the agent may use in "This tab only" scope (bound tabs + tabs it opened).
const allowedTabs = new Map<string, Set<number>>();
// ---- chats: one per sidebar (tab), so different tabs can work on different things ----
// Key: the tab id of a page-attached sidebar, or -1 for the detached window / native panel.
interface ChatSlot { conversation: Conversation | null; statusText?: string; sending?: boolean }
const slots = new Map<number, ChatSlot>();
/** Conversations with a task running in the Orbit app (any tab, or none any more). */
const runningConvs = new Set<string>();
const convStatus = new Map<string, string>();
/** Saved chat per tab (survives the background going to sleep). */
let savedSlotConvs: Record<string, string> = {};
const slotKeyOf = (port: any): number => (typeof port?.sender?.tab?.id === "number" ? port.sender.tab.id : -1);
function slotFor(key: number): ChatSlot {
  let s = slots.get(key);
  if (!s) slots.set(key, (s = { conversation: null }));
  return s;
}
function slotRunning(s: ChatSlot | undefined): boolean {
  const c = s?.conversation;
  if (!s || !c) return false;
  return c.id === "pending" ? !!s.sending : runningConvs.has(c.id);
}
function saveSlots() {
  // Tabs not restored yet (after the background slept) keep their saved chat.
  const o: Record<string, string> = { ...savedSlotConvs };
  for (const [k, s] of slots) {
    if (s.conversation && !["pending", "local"].includes(s.conversation.id)) o[String(k)] = s.conversation.id;
    else if (!s.conversation) delete o[String(k)];
  }
  savedSlotConvs = o;
  tabStore.set({ slotConvs: o }).catch(() => {});
}
/** A sidebar opened from the toolbar starts a new chat (unless its chat is still working). */
function freshSlot(key: number) {
  const s = slots.get(key);
  if (s) {
    if (!slotRunning(s)) { s.conversation = null; s.statusText = undefined; saveSlots(); }
    return;
  }
  // Not in memory (the background slept): forget the saved chat unless it is still working.
  const id = savedSlotConvs[String(key)];
  if (id && !runningConvs.has(id)) {
    delete savedSlotConvs[String(key)];
    tabStore.set({ slotConvs: savedSlotConvs }).catch(() => {});
  }
}
/** Restore a tab's chat after the background slept. */
async function restoreSlot(key: number) {
  const s = slotFor(key);
  const id = savedSlotConvs[String(key)];
  if (s.conversation || !id) return;
  const conv = await helper.request("conversations.get", { id }).catch(() => null);
  if (conv && !s.conversation) { s.conversation = conv; broadcast(); }
}
const agentTabs = new Map<string, { tabId?: number; windowId?: number }>();
const indicatorTabs = new Set<number>();
const closeGuard = new CloseGuard({
  working: () => {
    const m = new Map<number, string>();
    for (const c of runningConvs) { const t = agentTabs.get(c)?.tabId; if (t !== undefined) m.set(t, c); }
    return m;
  },
  send: (tabId, on) => tabRpc(tabId, { kind: "guard", on }, false),
  open: (tabId) => {
    if (!panelTabs.has(tabId)) return undefined;
    const c = slots.get(tabId)?.conversation?.id;
    return { url: panelUrls.get(tabId), conv: c && !["pending", "local"].includes(c) ? c : savedSlotConvs[String(tabId)] };
  },
  closed: (conversationId, url) => { helper.request("notice.tab_closed", { conversationId, url }).catch(() => {}); },
});
// A chat can think for minutes without any event: keep the page's question alive meanwhile.
setInterval(() => { if (runningConvs.size) closeGuard.update(); }, 60_000);
const approvalResolvers = new Map<string, (ok: boolean) => void>();
const ports = new Set<any>();
let detachedWindowId: number | null = null;
let instanceConfig: InstanceConfig | null = null;
// Per tab: unsent composer text and whether the composer had focus (survive navigations).
const tabPanel = new Map<number, TabPanelState>();
// Most recently focused normal window of this profile, and the last one created.
let lastFocusedWindowId: number | null = null;
let lastCreated: { windowId: number; at: number } | null = null;

const nativeSidePanel = !!(browser.sidePanel && typeof browser.sidePanel.open === "function");
const nativeSidebar = !!(browser.sidebarAction && typeof browser.sidebarAction.open === "function");
state.sidePanelMode = nativeSidePanel || nativeSidebar ? "native" : "page";

// Tab ids only mean something until Safari quits: after a restart they belong to other
// tabs. Whatever is keyed by tab id (where the sidebar is open, which tabs the agent may
// use) is kept in session storage, which survives the background going to sleep but not
// a Safari restart. Without session storage it is cleared when the profile starts.
const tabStore = browser.storage.session ?? browser.storage.local;
const TAB_KEYS = ["panelTabs", "panelUrls", "allowedTabs", "agentTabs", "slotConvs"];
if (browser.storage.session) browser.storage.local.remove(TAB_KEYS).catch(() => {});
else browser.runtime.onStartup?.addListener(() => {
  panelTabs.clear();
  allowedTabs.clear();
  agentTabs.clear();
  browser.storage.local.remove(TAB_KEYS).catch(() => {});
});

async function loadPersisted() {
  try {
    const t = await tabStore.get(TAB_KEYS).catch(() => ({}));
    const s = await browser.storage.local.get(["settings", "orbitConfig", "providersCache", "agentAccess"]);
    if (t.slotConvs && typeof t.slotConvs === "object") savedSlotConvs = { ...t.slotConvs, ...savedSlotConvs };
    if (s.settings) state.settings = { ...DEFAULT_SETTINGS, ...s.settings, models: { ...(s.settings.models || {}) }, effort: { ...(s.settings.effort || {}) } };
    for (const id of t.panelTabs || []) panelTabs.add(id);
    for (const [k, v] of Object.entries(t.panelUrls || {})) if (!panelUrls.has(Number(k))) panelUrls.set(Number(k), String(v));
    for (const [k, v] of Object.entries(t.allowedTabs || {})) allowedTabs.set(k, new Set(v as number[]));
    for (const [k, v] of Object.entries(t.agentTabs || {})) if (!agentTabs.has(k)) agentTabs.set(k, v as any);
    if (s.orbitConfig && !instanceConfig) instanceConfig = s.orbitConfig;
    // Show the last known providers right away; the helper refreshes them.
    if (s.providersCache && !state.providers.length) state.providers = s.providersCache;
    if (s.agentAccess) state.agent = s.agentAccess;
  } catch {
    /* defaults */
  }
}
const persistedReady = loadPersisted();

function saveSettings() {
  browser.storage.local.set({ settings: state.settings }).catch(() => {});
}
function savePanelTabs() {
  for (const id of [...panelUrls.keys()]) if (!panelTabs.has(id)) panelUrls.delete(id);
  tabStore.set({ panelTabs: [...panelTabs], panelUrls: Object.fromEntries(panelUrls) }).catch(() => {});
}
function notePanelUrl(tabId: number, url?: string) {
  if (!url || !panelTabs.has(tabId) || panelUrls.get(tabId) === url) return;
  panelUrls.set(tabId, url);
  savePanelTabs();
}
async function allowLeave(tabId: number, ms?: number) {
  if (closeGuard.has(tabId) || panelTabs.has(tabId)) await Promise.race([tabRpc(tabId, { kind: "allow_leave", ms }, false).catch(() => {}), new Promise((r) => setTimeout(r, 1000))]);
}
function allowTab(conversationId: string, tabId: number) {
  let set = allowedTabs.get(conversationId);
  if (!set) allowedTabs.set(conversationId, (set = new Set()));
  set.add(tabId);
  const obj: Record<string, number[]> = {};
  for (const [k, v] of allowedTabs) obj[k] = [...v];
  tabStore.set({ allowedTabs: obj }).catch(() => {});
}

// ---------------- panel broadcast ----------------

let broadcastTimer: any = null;
function broadcast(immediate = false) {
  const send = () => {
    broadcastTimer = null;
    state.connection = helper.state;
    state.connectionDetail = helper.detail || undefined;
    state.profile = instanceConfig?.profiles.find((p) => p.id === instanceConfig?.profileId);
    state.profiles = instanceConfig?.profiles;
    const delivered: TabPanelState[] = [];
    // Approvals show in the sidebar of their chat; one whose chat no sidebar shows, everywhere.
    const shown = new Set<string>();
    for (const p of ports) { const c = slots.get(slotKeyOf(p))?.conversation; if (c) shown.add(c.id); }
    for (const p of ports) {
      const tabId = p.sender?.tab?.id;
      const tab = tabId !== undefined ? tabPanel.get(tabId) : undefined;
      const slot = slotFor(slotKeyOf(p));
      const conv = slot.conversation;
      const view: PanelState = {
        ...state,
        update: state.update && { ...state.update, busy: runningConvs.size > 0 },
        conversation: conv,
        running: slotRunning(slot),
        statusText: (conv && convStatus.get(conv.id)) || slot.statusText || state.statusText,
        approvals: state.approvals.filter((a) => (conv && a.conversationId === conv.id) || !shown.has(a.conversationId)),
      };
      try {
        p.postMessage({ type: "state", state: view, tab });
        if (tab?.restoreFocus) delivered.push(tab);
      } catch {
        ports.delete(p);
      }
    }
    // The focus hand-over is delivered once, to the panel of the new page.
    for (const t of delivered) t.restoreFocus = false;
    closeGuard.update();
  };
  if (immediate) {
    clearTimeout(broadcastTimer);
    send();
  } else if (!broadcastTimer) broadcastTimer = setTimeout(send, 50);
}

// ---------------- helper connection ----------------

const helper = new HelperConnection(
  () => ({ version: VERSION, tools: TOOLS, sidePanel: { nativeSidePanel, nativeSidebar } }),
  onHelperMessage,
  () => broadcast(),
);

const routing = new RoutingEngine({
  config: () => instanceConfig,
  request: (m, p, t) => helper.request(m, p, t),
  notifyTab: (tabId, notice) => tabRpc(tabId, { kind: "route_notice", ...notice }, false).catch(() => {}),
  allowLeave: (tabId) => allowLeave(tabId),
  isAgentTab: (tabId) => indicatorTabs.has(tabId),
  ready: () => persistedReady,
});
routing.start();

const sessions = new SessionSync({
  config: () => instanceConfig,
  sendEvent: (name, data) => sendEvent(name, data),
  isDefaultProfile: () => !helper.profileKeyPresent,
});
sessions.start();

function sendEvent(name: string, data: any = {}) {
  helper.ensure().then(() => helper.send({ type: "event", name, data })).catch(() => {});
}

const executor = new ToolExecutor({
  approvalMode: () => state.settings.approvalMode,
  requestApproval,
  agentTab: (id) => agentTabs.get(id) || {},
  tabScope: () => state.settings.tabScope,
  isTabAllowed: (id, tabId) => allowedTabs.get(id)?.has(tabId) ?? false,
  profileId: () => helper.profileId,
  lastFocusedWindow: () => lastFocusedWindowId,
  panelGeometry: async (tabId) => tabRpc(tabId, { kind: "panel_geometry" }, false).catch(() => null),
  beforeNavigation: () => routing.pauseBriefly(2500),
  allowLeave: async (tabId, ms, closing) => {
    if (closing) closeGuard.expect(tabId);
    await allowLeave(tabId, ms);
  },
  request: (m, p, t) => helper.request(m, p, t),
  setAgentTab: (id, tabId, windowId) => {
    const prev = agentTabs.get(id)?.tabId;
    agentTabs.set(id, { tabId, windowId });
    allowTab(id, tabId);
    // The sidebar follows the agent into tabs it opens or switches to.
    if (prev !== undefined && prev !== tabId && panelTabs.has(prev) && !panelTabs.has(tabId)) {
      panelTabs.add(tabId);
      savePanelTabs();
      // The new tab's sidebar shows the same chat (and keeps keyboard focus if it had it).
      const from = slots.get(prev);
      if (from?.conversation?.id === id) { slots.set(tabId, { conversation: from.conversation }); saveSlots(); }
      const typed = tabPanel.get(prev) as any;
      if (typed?.focused) tabPanel.set(tabId, { draft: typed.draft || "", restoreFocus: true });
      browser.tabs.get(tabId).then((t: any) => showPanelIn(t, !!typed?.focused)).catch(() => {});
    }
    tabStore.set({ agentTabs: Object.fromEntries(agentTabs) }).catch(() => {});
  },
  setIndicator,
});


async function refreshAfterConnect() {
  await persistedReady;
  try {
    const [providers, conversations] = await Promise.all([
      helper.request("providers.list", {}, 30000),
      helper.request("conversations.list"),
    ]);
    setProviders(providers);
    state.conversations = conversations;
    broadcast();
    helper.request("update.get").then((u) => { state.update = u; broadcast(); }).catch(() => {});
    const running = await helper.request("chat.running").catch(() => null);
    runningConvs.clear();
    for (const id of running?.conversationIds || (running?.conversationId ? [running.conversationId] : [])) runningConvs.add(String(id));
    // Bring each open sidebar's chat up to date (it may have finished while we slept).
    for (const key of new Set([...[...ports].map(slotKeyOf), ...Object.keys(savedSlotConvs).map(Number)])) {
      const s = slotFor(key);
      if (!s.conversation) { await restoreSlot(key); continue; }
      if (["pending", "local"].includes(s.conversation.id) || runningConvs.has(s.conversation.id)) continue;
      const fresh = await helper.request("conversations.get", { id: s.conversation.id }).catch(() => null);
      if (fresh) s.conversation = fresh;
    }
    const agent = await helper.request("settings.agent").catch(() => null);
    if (agent) setAgentAccess(agent);
    const usage = await helper.request("usage.get").catch(() => null);
    if (usage && typeof usage === "object") state.usage = usage;
  } catch (e: any) {
    console.warn("refresh failed", e?.message);
  }
  broadcast();
}

function setProviders(list: any[]) {
  state.providers = list;
  if (list?.length && !list.some((p: any) => p.state === "checking")) browser.storage.local.set({ providersCache: list }).catch(() => {});
}
function setAgentAccess(a: any) {
  state.agent = { computerAccess: a.computerAccess || "none", folders: a.folders || [], allowCommands: !!a.allowCommands, allowJavaScript: !!a.allowJavaScript };
  browser.storage.local.set({ agentAccess: state.agent }).catch(() => {});
}

function onHelperMessage(msg: any) {
  switch (msg.type) {
    case "welcome":
      setTimeout(refreshAfterConnect, 0);
      break;
    case "config":
      instanceConfig = msg.config;
      browser.storage.local.set({ orbitConfig: instanceConfig }).catch(() => {});
      if (instanceConfig && instanceConfig.computerAccess !== state.agent.computerAccess) {
        helper.request("settings.agent").then(setAgentAccess).catch(() => {});
      }
      broadcast();
      break;
    case "providers":
      setProviders(msg.providers);
      broadcast();
      break;
    case "conversations":
      state.conversations = msg.conversations;
      broadcast();
      break;
    case "usage":
      if (msg.usage && typeof msg.usage === "object") { state.usage = msg.usage; broadcast(); }
      break;
    case "update":
      if (msg.update && typeof msg.update === "object") { state.update = msg.update; broadcast(); }
      break;
    case "event":
      applyEvent(msg.conversationId, msg.event);
      break;
    case "tool_call":
      handleToolCall(msg);
      break;
    case "approval_response":
      resolveApproval(String(msg.id), !!msg.allow);
      break;
    case "call":
      handleCall(msg).then(
        (result) => { try { helper.send({ type: "call_result", id: msg.id, result: result ?? null }); } catch { /* gone */ } },
        (e) => { try { helper.send({ type: "call_result", id: msg.id, error: String(e?.message || e) }); } catch { /* gone */ } },
      );
      break;
    case "bind_tab":
      if (typeof msg.tabId === "number") {
        agentTabs.set(msg.conversationId, { tabId: msg.tabId, windowId: typeof msg.windowId === "number" ? msg.windowId : undefined });
        allowTab(msg.conversationId, msg.tabId);
        tabStore.set({ agentTabs: Object.fromEntries(agentTabs) }).catch(() => {});
      }
      break;
  }
}

/** After an update started from a sidebar: reload that page, as announced there. */
async function afterUpdate() {
  await persistedReady;
  const { updateReload: r } = await browser.storage.local.get("updateReload").catch(() => ({}));
  if (!r || r.from === VERSION) return;
  await browser.storage.local.remove("updateReload").catch(() => {});
  if (Date.now() > r.until) return;
  const tabs = (await browser.tabs.query({}).catch(() => [])).filter((t: any) => t.url === r.url);
  const tab = tabs.find((t: any) => t.active) || tabs[0];
  if (!tab) return;
  panelTabs.add(tab.id);
  notePanelUrl(tab.id, tab.url);
  savePanelTabs();
  await browser.tabs.reload(tab.id).catch(() => {});
}
afterUpdate();

// ---------------- calls from the Orbit app ----------------

async function mruWindow(): Promise<any | null> {
  const wins = await browser.windows.getAll({ windowTypes: ["normal"] }).catch(() => []);
  if (!wins?.length) return null;
  return wins.find((w: any) => w.id === lastFocusedWindowId) || wins.find((w: any) => w.focused) || wins[0];
}

async function handleCall(msg: any): Promise<any> {
  const p = msg.params || {};
  switch (msg.method) {
    case "approval": {
      const ok = await requestApproval(String(p.conversationId || ""), String(p.tool || ""), String(p.summary || ""), String(p.reason || ""), undefined, undefined, p.code ? String(p.code) : undefined);
      return { allow: ok };
    }
    case "reopen_tab": {
      // "Reopen Tab" in the notice after a tab was closed with the sidebar open or its chat at work.
      const conv = String(p.conversationId || ""), url = String(p.url || "");
      if (!/^https?:/i.test(url)) throw new Error("Not a web address.");
      routing.pauseBriefly(2500);
      const tab = await browser.tabs.create({ url, active: true });
      await browser.windows.update(tab.windowId, { focused: true }).catch(() => {});
      if (conv) {
        agentTabs.set(conv, { tabId: tab.id, windowId: tab.windowId });
        allowTab(conv, tab.id);
        tabStore.set({ agentTabs: Object.fromEntries(agentTabs) }).catch(() => {});
        savedSlotConvs[String(tab.id)] = conv;
        await restoreSlot(tab.id);
        saveSlots();
      }
      panelTabs.add(tab.id);
      savePanelTabs();
      showPanelIn(tab).catch(() => {});
      broadcast();
      return { ok: true };
    }
    case "open_url": {
      const url = String(p.url || "");
      if (!/^https?:/i.test(url)) throw new Error("Only web links can be opened.");
      const win = p.newWindow ? null : await mruWindow();
      // Its first navigation can fire before tabs.create returns the tab id.
      routing.exemptUrl(url);
      if (win) {
        const tab = await browser.tabs.create({ windowId: win.id, url, active: true });
        routing.exemptNext(tab.id);
        await browser.windows.update(win.id, { focused: true }).catch(() => {});
        return { ok: true, tabId: tab.id };
      }
      const w = await browser.windows.create({ url, focused: true });
      const tab = w?.tabs?.[0];
      if (tab) routing.exemptNext(tab.id);
      return { ok: true, windowId: w?.id };
    }
    case "list_windows": {
      // Bounds are in screen points, like the window list macOS reports.
      const wins = await browser.windows.getAll({ windowTypes: ["normal"] }).catch(() => []);
      return {
        windows: (wins || []).filter((w: any) => !w.incognito).map((w: any) => ({
          id: w.id, left: w.left, top: w.top, width: w.width, height: w.height, state: w.state, focused: !!w.focused,
          recent: w.id === lastFocusedWindowId,
        })),
      };
    }
    case "focus_window": {
      const id = Number(p.windowId);
      const win = await browser.windows.get(id).catch(() => null);
      if (!win) throw new Error("no such window");
      await browser.windows.update(id, win.state === "minimized" ? { state: "normal", focused: true } : { focused: true });
      return { ok: true };
    }
    case "focus_profile": {
      const win = await mruWindow();
      if (win) await browser.windows.update(win.id, { focused: true });
      else await browser.windows.create({ focused: true });
      return { ok: true };
    }
    case "load_in_new_window": {
      if (!lastCreated || Date.now() - lastCreated.at > 15000) throw new Error("no new window");
      const [tab] = await browser.tabs.query({ windowId: lastCreated.windowId, active: true });
      if (!tab) throw new Error("no tab");
      routing.exemptNext(tab.id);
      await browser.tabs.update(tab.id, { url: String(p.url) });
      return { ok: true };
    }
    case "close_new_window": {
      if (lastCreated && Date.now() - lastCreated.at < 15000) await browser.windows.remove(lastCreated.windowId).catch(() => {});
      lastCreated = null;
      return { ok: true };
    }
    case "cookies_diagnose":
      return sessions.diagnose(String(p.domain || "chatgpt.com"));
    case "cookies_state":
      return sessions.state((p.domains || []).map(String));
    case "cookies_digest":
      // Diagnosis without values: names, flags and a 16-bit digest of each value, so two
      // profiles' copies can be compared (the digest can't be turned back into a value).
      return sessions.digest(String(p.domain || "google.com"));
    case "cookies_export":
      return sessions.exportCookies((p.domains || []).map(String));
    case "cookies_import":
      return sessions.importCookies((p.domains || []).map(String), p.cookies || [], (p.excluded || []).map(String), p.mirror !== false);
    case "panel": {
      const tab = await activeTab();
      await setPanelInTab(tab, p.open !== false);
      return { ok: true };
    }
    case "debug_toggle": {
      const t = await activeTab();
      if (p.host) { try { if (!new URL(t.url).hostname.includes(String(p.host))) return { ok: false, reason: "active tab is another site" }; } catch { return { ok: false }; } }
      await togglePanel(t);
      return { ok: true };
    }
    case "debug_send": {
      const tab = await activeTab();
      await handlePanelMessage({ type: "send", text: String(p.text || ""), includeSelection: true }, { sender: { tab } });
      return { ok: true };
    }
    case "debug_settings":
      if (p.newConversation) await handlePanelMessage({ type: "new_conversation" }, {});
      await handlePanelMessage({ type: "settings", settings: p.settings || {} }, {});
      return { ok: true };
    case "debug_js": {
      // Test driver: fixed harmless code on a local test page in a background tab of our own.
      const url = `http://127.0.0.1:${Number(p.port)}/${String(p.page || "").replace(/\W/g, "")}`;
      const win = (await browser.windows.getAll({ windowTypes: ["normal"] }))[0];
      if (!win) return { skipped: "this profile has no window" };
      let tab = await browser.tabs.create({ url, active: false, windowId: win.id });
      try {
        // Safari can give a new tab its final id a moment later: look it up by address.
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 100));
          const t = (await browser.tabs.query({})).find((t: any) => t.url === url);
          if (t) tab = t;
          if (t?.status === "complete") break;
        }
        return await runInPage(tab.id, "const b = window.browser; console.log('probe'); await null; return [window.pageVar, document.title, b ? Object.getOwnPropertyNames(b).concat(Object.getOwnPropertyNames(Object.getPrototypeOf(b))) : null, typeof b?.storage, typeof b?.tabs, typeof b?.runtime?.id, typeof b?.runtime?.sendNativeMessage, typeof window.__safariAgentHandle]", 3000);
      } finally {
        await browser.tabs.remove(tab.id).catch(() => {});
      }
    }
    case "debug_probe":
      return debugProbe(p.tabId);
    case "caps": {
      // Prompt-free capability check (no page data).
      const out: any = {
        profileId: helper.profileId, profileKeyPresent: helper.profileKeyPresent,
        webNavigation: !!browser.webNavigation?.onBeforeNavigate, cookies: !!browser.cookies?.getAll,
        cookieStores: browser.cookies?.getAllCookieStores ? (await browser.cookies.getAllCookieStores().catch(() => [])).length : null,
        alarms: !!browser.alarms, routing: routing.status(), cookieBudget: cookieBudget.lastTrim, panelPorts: ports.size,
        history: !!browser.history, historyAdd: !!browser.history?.addUrl, historySearch: !!browser.history?.search,
        topSites: !!browser.topSites, bookmarks: !!browser.bookmarks, readingList: !!(browser as any).readingList, sessions: !!browser.sessions,
      };
      if (p.cookieDomain && browser.cookies?.getAll) {
        const list = await browser.cookies.getAll({ domain: String(p.cookieDomain) }).catch((e: any) => String(e));
        out.cookieSample = Array.isArray(list) ? list.map((c: any) => ({ name: c.name, httpOnly: c.httpOnly, secure: c.secure, hostOnly: c.hostOnly, session: c.session })) : list;
      }
      return out;
    }
    case "debug_layout": {
      // Test driver: layout geometry of a tab whose host contains `host` (no page text).
      const tabs = await browser.tabs.query({});
      const hits = tabs.filter((t: any) => { try { return new URL(t.url).hostname.includes(String(p.host)); } catch { return false; } });
      const tab = hits.find((t: any) => t.active) || hits[0];
      if (!tab) return { found: false };
      if (p.probe) return { tabs: hits.length, active: !!tab.active, probe: await debugProbe(tab.id) };
      const res = await browser.scripting.executeScript({ target: { tabId: tab.id }, func: () => {
        const vw = window.innerWidth, doc = document.documentElement;
        const reserve = Number(doc.getAttribute("data-orbit-reserve") || 0);
        const rawVw = (Object.getOwnPropertyDescriptor(Window.prototype, "innerWidth") as any)?.get?.call(window) ?? vw;
        const edge = rawVw - reserve;
        const desc = (el: Element) => {
          const cs = getComputedStyle(el), r = el.getBoundingClientRect();
          return { tag: el.tagName.toLowerCase(), id: el.id ? "#" : "", cls: String((el as any).className?.baseVal ?? (el as any).className ?? "").slice(0, 80),
            x: Math.round(r.left), w: Math.round(r.width), right: Math.round(r.right), pos: cs.position, disp: cs.display, width: cs.width, minW: cs.minWidth, maxW: cs.maxWidth,
            flexWrap: cs.flexWrap, overflowX: cs.overflowX, gridCols: cs.gridTemplateColumns?.slice(0, 60), ml: cs.marginLeft, mr: cs.marginRight };
        };
        const over: any[] = [];
        const all = document.body ? document.body.querySelectorAll("*") : [];
        for (const el of Array.from(all)) {
          if (el.closest("safari-agent-panel")) continue;
          const r = el.getBoundingClientRect();
          if (r.width && r.right > edge + 2 && !(el.parentElement && el.parentElement.getBoundingClientRect().right > edge + 2)) over.push(desc(el));
          if (over.length >= 15) break;
        }
        const chain: any[] = [];
        let e: Element | null = over[0] ? null : null;
        void e;
        const path = (el: Element | null) => { const out: any[] = []; while (el && el !== doc) { out.push(desc(el)); el = el.parentElement; } return out; };
        const first = document.body ? Array.from(document.body.querySelectorAll("*")).find((el) => !el.closest("safari-agent-panel") && el.getBoundingClientRect().right > edge + 2 && el.getBoundingClientRect().width > 0) : null;
        chain.push(...path(first || null));
        return { vw, rawVw, edge, reserve, htmlMr: getComputedStyle(doc).marginRight, scrollW: doc.scrollWidth, bodyW: document.body?.getBoundingClientRect().width,
          sheets: document.styleSheets.length, over, chain: chain.slice(0, 14) };
      } });
      return res?.[0]?.result;
    }
    case "prune_cookies": {
      // Maintenance (driver only): remove this profile's cookies of one site whose names
      // start with the given prefixes. Login cookies are never touched; only counts return.
      const domain = String(p.domain || "").toLowerCase();
      const prefixes: string[] = (Array.isArray(p.prefixes) ? p.prefixes : []).map(String).filter((s: string) => s.length >= 4);
      if (!domain || !prefixes.length || !browser.cookies?.getAll) throw new Error("domain and prefixes required");
      const protectedName = (n: string) => /session-token|auth|csrf|sid|login/i.test(n);
      const list = await browser.cookies.getAll({ domain });
      let removed = 0, failed = 0, kept = 0;
      for (const c of list || []) {
        const name = String(c.name);
        if (protectedName(name) || !prefixes.some((pre) => name.startsWith(pre))) { kept++; continue; }
        const host = String(c.domain).replace(/^\./, "");
        const ok = await browser.cookies.remove({ url: `${c.secure ? "https" : "http"}://${host}${c.path || "/"}`, name, ...(c.storeId ? { storeId: c.storeId } : {}) }).then(() => true).catch(() => false);
        if (ok) removed++; else failed++;
      }
      const after = await browser.cookies.getAll({ domain }).catch(() => []);
      return { before: (list || []).length, removed, failed, kept, after: (after || []).length };
    }
    case "raw_capture": {
      // Test: the visible tab including the sidebar (the agent's screenshots crop it out).
      const tab = await browser.tabs.get(Number(p.tabId));
      const url = await browser.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 80 });
      return { data: String(url).split(",")[1] };
    }
    case "windows": {
      const wins = await browser.windows.getAll({ populate: true });
      return wins.map((w: any) => ({ id: w.id, focused: w.focused, type: w.type, tabs: w.tabs?.length, mru: w.id === lastFocusedWindowId }));
    }
    default:
      throw new Error(`Unknown method ${msg.method}`);
  }
}

async function debugProbe(tabId: number) {
  const out: any = { tabId };
  try {
    const tab = await browser.tabs.get(tabId);
    out.status = tab.status;
    out.hasUrl = !!tab.url;
  } catch (e: any) { out.getError = String(e?.message || e); }
  out.rpcPing = await tabRpc(tabId, { kind: "ping" }, false).then((r) => !!r?.ok).catch(() => false);
  out.geometry = await tabRpc(tabId, { kind: "panel_geometry" }, false).catch(() => null);
  try {
    const res = await browser.scripting.executeScript({ target: { tabId }, func: () => ({ ready: document.readyState, hasScript: typeof (window as any).__safariAgentDispose === "function", panel: !!document.querySelector("safari-agent-panel"), frameLoaded: (window as any).__safariAgentFrameLoaded === true, stats: (window as any).__orbitStats || null }) });
    out.exec = res?.map((r: any) => r.result);
  } catch (e: any) { out.execError = String(e?.message || e); }
  out.panelPorts = ports.size;
  out.panelOpen = panelTabs.has(tabId);
  return out;
}

// ---------------- tool calls ----------------

async function handleToolCall(msg: { callId: string; conversationId: string; name: string; args: any; ownerProfile?: string; scope?: string; approvalMode?: string; guard?: any }) {
  const { callId, conversationId, name, args } = msg;
  const ctx: CallContext = {
    ownerProfile: msg.ownerProfile || helper.profileId,
    scope: (msg.scope as any) || state.settings.tabScope,
    approvalMode: (msg.approvalMode as any) || state.settings.approvalMode,
    exfilGuard: !!msg.guard?.exfil,
  };
  const own = ctx.ownerProfile === helper.profileId;
  const bound = agentTabs.get(conversationId);
  if (own && bound?.tabId !== undefined && name !== "tabs_list" && !conversationId.startsWith("debug-")) setIndicator(bound.tabId, true);
  const { result, summary } = await executor.run(conversationId, name, args, ctx);
  try {
    helper.send({ type: "tool_result", callId, result, summary });
  } catch (e) {
    console.warn("could not deliver tool result", e);
  }
}

function findMessage(conv: Conversation, id: string): UIMessage {
  let m = conv.messages.find((x) => x.id === id);
  if (!m) {
    m = { id, role: "assistant", blocks: [], createdAt: Date.now() };
    conv.messages.push(m);
  }
  return m;
}

function applyEvent(conversationId: string, ev: ChatEvent) {
  if (ev.kind === "done") {
    runningConvs.delete(conversationId);
    convStatus.delete(conversationId);
    // Only this chat's tab loses its "agent working" indicator.
    const bound = agentTabs.get(conversationId)?.tabId;
    if (bound !== undefined) setIndicator(bound, false);
    // Any approval still pending for this conversation is moot.
    for (const a of state.approvals.filter((x) => x.conversationId === conversationId)) resolveApproval(a.id, false);
  } else {
    runningConvs.add(conversationId);
  }
  if (ev.kind === "status") convStatus.set(conversationId, ev.text);
  // Every sidebar showing this chat (the same object when the sidebar followed the agent).
  const convs = new Set<Conversation>();
  for (const s of slots.values()) if (s.conversation?.id === conversationId) convs.add(s.conversation);
  for (const conv of convs) applyTo(conv, ev);
  broadcast();
}

function applyTo(conv: Conversation, ev: ChatEvent) {
  switch (ev.kind) {
    case "message_start":
      findMessage(conv, ev.messageId);
      break;
    case "text_delta": {
      const m = findMessage(conv, ev.messageId);
      const last = m.blocks[m.blocks.length - 1];
      if (last && last.type === "text") last.text += ev.text;
      else m.blocks.push({ type: "text", text: ev.text });
      break;
    }
    case "tool_start": {
      const m = findMessage(conv, ev.messageId);
      m.blocks.push({ type: "tool", id: ev.toolId, name: ev.name, summary: ev.summary, status: "running" });
      break;
    }
    case "tool_end": {
      const m = findMessage(conv, ev.messageId);
      const b = m.blocks.find((x) => x.type === "tool" && x.id === ev.toolId) as Extract<Block, { type: "tool" }> | undefined;
      if (b) {
        b.status = ev.status;
        if (ev.detail) b.detail = ev.detail;
      }
      break;
    }
    case "status":
      break;
    case "error": {
      const m = ev.messageId ? findMessage(conv, ev.messageId) : conv.messages[conv.messages.length - 1];
      if (m && m.role === "assistant") m.blocks.push({ type: "error", text: ev.text });
      else conv.messages.push({ id: `err${Date.now()}`, role: "assistant", blocks: [{ type: "error", text: ev.text }], createdAt: Date.now() });
      break;
    }
    case "done":
      conv.updatedAt = Date.now();
      if (ev.cancelled && ev.messageId) {
        const m = findMessage(conv, ev.messageId);
        m.blocks.push({ type: "notice", text: "Stopped." });
      }
      break;
  }
  broadcast();
}

// ---------------- approvals ----------------

function requestApproval(conversationId: string, tool: string, summary: string, reason: string, host?: string, ctx?: CallContext, code?: string): Promise<boolean> {
  // An action in this profile for a chat that lives in another profile: ask there.
  if (ctx && ctx.ownerProfile !== helper.profileId) {
    return helper.request("approval.relay", { ownerProfile: ctx.ownerProfile, conversationId, tool, summary, reason, code }, 5 * 60 * 1000 + 10000)
      .then((r: any) => !!r?.allow).catch(() => false);
  }
  if (ports.size === 0) {
    // No UI is open to ask the user: deny rather than act silently.
    return Promise.resolve(false);
  }
  const id = `a${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
  const req: ApprovalRequest = { id, conversationId, tool, summary, reason, host, code };
  state.approvals.push(req);
  try { helper.send({ type: "approval_pending", approval: req }); } catch { /* not connected */ }
  convStatus.set(conversationId, "Waiting for your approval…");
  broadcast(true);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolveApproval(id, false), 5 * 60 * 1000);
    approvalResolvers.set(id, (ok) => {
      clearTimeout(timer);
      resolve(ok);
    });
  });
}

function resolveApproval(id: string, ok: boolean) {
  const r = approvalResolvers.get(id);
  approvalResolvers.delete(id);
  const a = state.approvals.find((x) => x.id === id);
  state.approvals = state.approvals.filter((x) => x.id !== id);
  if (a && runningConvs.has(a.conversationId)) {
    if (ok) convStatus.set(a.conversationId, "Working…");
    else convStatus.delete(a.conversationId);
  }
  broadcast(true);
  r?.(ok);
}

// ---------------- page indicator ----------------

function setIndicator(tabId: number | undefined, active: boolean) {
  if (tabId === undefined) return;
  if (active) indicatorTabs.add(tabId);
  else indicatorTabs.delete(tabId);
  tabRpc(tabId, { kind: "indicator", active }, false).catch(() => {});
}

// ---------------- context ----------------

async function activeTab(): Promise<any> {
  const [tab] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab && tab.id !== undefined && !String(tab.url || "").startsWith(browser.runtime.getURL(""))) return tab;
  const tabs = await browser.tabs.query({ active: true });
  return tabs.find((t: any) => !String(t.url || "").startsWith(browser.runtime.getURL(""))) || tab;
}

async function currentContext(includeSelection: boolean, preferTabId?: number): Promise<PageContext | null> {
  let tab: any = null;
  if (preferTabId !== undefined) tab = await browser.tabs.get(preferTabId).catch(() => null);
  if (!tab) tab = await activeTab().catch(() => null);
  if (!tab) return null;
  const ctx: PageContext = { tabId: tab.id, windowId: tab.windowId, url: tab.url, title: tab.title };
  if (includeSelection && tab.url && /^(https?|file):/.test(tab.url)) {
    try {
      const r = await tabRpc(tab.id, { kind: "context" });
      if (r?.selection) ctx.selection = r.selection;
    } catch { /* no content script */ }
  }
  return ctx;
}

// ---------------- windows (most recently used, per profile) ----------------

browser.windows?.onFocusChanged?.addListener((id: number) => {
  if (id === undefined || id < 0 || id === detachedWindowId) return;
  lastFocusedWindowId = id;
  // The window's size lets Orbit check that the Safari window in front really is this one
  // before it learns which profile this instance belongs to.
  browser.windows.get(id).then(
    (w: any) => sendEvent("window_focused", { left: w?.left, width: w?.width, height: w?.height }),
    () => sendEvent("window_focused"),
  );
});
browser.windows?.onCreated?.addListener((w: any) => {
  if (w?.type && w.type !== "normal") return;
  lastCreated = { windowId: w.id, at: Date.now() };
  sendEvent("window_created");
});
browser.windows?.onRemoved?.addListener((id: number) => {
  if (id === detachedWindowId) detachedWindowId = null;
  if (id === lastFocusedWindowId) lastFocusedWindowId = null;
});
browser.windows?.getLastFocused?.({ windowTypes: ["normal"] }).then((w: any) => {
  if (w?.id !== undefined && lastFocusedWindowId === null) lastFocusedWindowId = w.id;
}).catch(() => {});

// Wake up now and then so the Orbit app can reach this profile (shared logins, routing).
// Each wakeup starts the background page and a new connection in every profile, so not too
// often: using a window, tab or page of the profile wakes it right away anyway.
browser.alarms?.create?.("orbit-keepalive", { periodInMinutes: 5 });
browser.alarms?.onAlarm?.addListener(() => helper.ensure().catch(() => {}));
browser.tabs.onActivated.addListener(() => helper.ensure().catch(() => {}));

// ---------------- panel open/close ----------------

/** Show the panel in a tab, re-injecting the content script if it is missing or stale. */
async function showPanelIn(tab: any, focus = false) {
  if (!tab?.url || !/^(https?|file):/.test(tab.url)) return;
  await tabRpc(tab.id, { kind: "panel", action: "show", width: state.settings.panelWidth, focus }).catch(() => {});
}

/** Open or close the sidebar in one tab only. */
async function setPanelInTab(tab: any, open: boolean) {
  if (!tab) return;
  if (open && !panelTabs.has(tab.id)) freshSlot(tab.id);
  if (open) panelTabs.add(tab.id);
  else panelTabs.delete(tab.id);
  if (open) notePanelUrl(tab.id, tab.url);
  savePanelTabs();
  await tabRpc(tab.id, { kind: "panel", action: open ? "show" : "hide", width: state.settings.panelWidth, focus: open }, open).catch(() => {});
}

browser.tabs.onRemoved.addListener(async (tabId: number) => {
  await persistedReady; // the background may just have woken up for this
  closeGuard.removed(tabId);
  if (panelTabs.delete(tabId)) savePanelTabs();
  tabPanel.delete(tabId);
  slots.delete(tabId);
  if (savedSlotConvs[String(tabId)]) { delete savedSlotConvs[String(tabId)]; saveSlots(); }
});

async function openDetachedWindow() {
  if (detachedWindowId !== null) {
    try {
      await browser.windows.update(detachedWindowId, { focused: true });
      return;
    } catch {
      detachedWindowId = null;
    }
  }
  freshSlot(-1);
  const w = await browser.windows.create({ url: browser.runtime.getURL("panel.html?mode=window"), type: "popup", width: 440, height: 820 });
  detachedWindowId = w?.id ?? null;
}

async function togglePanel(fromTab?: any) {
  const tab = fromTab || (await activeTab().catch(() => null));
  if (nativeSidePanel) {
    try {
      await browser.sidePanel.open({ windowId: tab?.windowId });
      return;
    } catch (e) {
      console.warn("sidePanel.open failed, falling back", e);
    }
  }
  const scriptable = tab?.url && /^(https?|file):/.test(tab.url);
  if (!scriptable) {
    // Safari's start page, settings, other extensions etc. cannot host the panel.
    await openDetachedWindow();
    return;
  }
  // Toggle based on whether the panel is visible in *this* tab.
  let st: any;
  try {
    st = await tabRpc(tab.id, { kind: "panel_state" });
  } catch { /* no access */ }
  if (!st?.ok) {
    await openDetachedWindow();
    return;
  }
  await setPanelInTab(tab, !st.open);
}

browser.action.onClicked.addListener((tab: any) => {
  helper.ensure().catch(() => {});
  togglePanel(tab).catch((e) => console.warn("toggle failed", e));
});

browser.commands?.onCommand?.addListener((cmd: string) => {
  if (cmd === "toggle-panel") togglePanel();
});

// ---------------- runtime messages from content scripts ----------------

browser.runtime.onMessage.addListener((msg: any, sender: any, sendResponse: (r: any) => void) => {
  if (!msg || typeof msg.kind !== "string") return;
  if (sender?.id && sender.id !== browser.runtime.id) return;
  const tabId = sender?.tab?.id;
  switch (msg.kind) {
    case "hello":
      helper.ensure().catch(() => {});
      persistedReady.then(() => {
        if (tabId !== undefined) notePanelUrl(tabId, sender?.tab?.url);
        sendResponse({
          ok: true,
          panelOpen: tabId !== undefined && panelTabs.has(tabId) && state.sidePanelMode === "page",
          focus: tabId !== undefined && !!tabPanel.get(tabId)?.restoreFocus,
          mode: state.sidePanelMode,
          width: state.settings.panelWidth,
          agentActive: tabId !== undefined && indicatorTabs.has(tabId),
          guard: tabId !== undefined && closeGuard.loaded(tabId, sender?.tab?.url),
        });
      });
      return true;
    case "leave_asked":
      // Safari asks the user about closing: no notice on top if they go ahead.
      if (tabId !== undefined) closeGuard.expect(tabId);
      return;
    case "fetch_css": {
      // A cross-origin stylesheet of the page whose rules the content script can't read
      // (no CORS): fetched without cookies so its width queries can follow the sidebar.
      let u: URL | null = null;
      try { u = new URL(String(msg.url)); } catch { u = null; }
      if (!u || !/^https?:$/.test(u.protocol) || tabId === undefined) { sendResponse({ ok: false }); return; }
      fetch(u.href, { credentials: "omit", cache: "force-cache", redirect: "follow" })
        .then(async (r) => {
          const type = r.headers.get("content-type") || "";
          if (!r.ok || (type && !/css|text\/plain|octet-stream/i.test(type))) return sendResponse({ ok: false });
          const css = await r.text();
          sendResponse(css.length > 8_000_000 ? { ok: false } : { ok: true, css });
        })
        .catch(() => sendResponse({ ok: false }));
      return true;
    }
    case "panel_width":
      state.settings.panelWidth = Math.max(320, Math.min(900, Number(msg.width) || 420));
      saveSettings();
      sendResponse({ ok: true });
      return;
    case "toggle_panel":
      togglePanel(sender?.tab);
      sendResponse({ ok: true });
      return;
    case "toggle_panel_closed":
      // The user dismissed the reload card: the sidebar is closed in this tab.
      if (tabId !== undefined && panelTabs.delete(tabId)) savePanelTabs();
      sendResponse({ ok: true });
      return;
    case "stop_agent": {
      // The page's "Stop" button: the chat whose agent works in this tab.
      let id: string | undefined;
      for (const [c, t] of agentTabs) if (t.tabId === tabId && runningConvs.has(c)) id = c;
      cancelConversation(id ?? (tabId !== undefined ? slots.get(tabId)?.conversation?.id : undefined));
      sendResponse({ ok: true });
      return;
    }
    case "page_shown":
      // The page is visible in its tab (not a hidden address-bar preload).
      if (sender?.frameId === 0 || sender?.frameId === undefined) routing.onPageShown(tabId, String(msg.url || ""));
      sendResponse({ ok: true });
      return;
    case "route_link": {
      // A link click the content script held back because a rule sends it to another profile.
      const target = routing.target(String(msg.url || ""));
      if (!target || tabId === undefined) {
        sendResponse({ ok: false, reason: "no rule" });
        return;
      }
      routing.routeLink(tabId, String(msg.url), target, !!msg.newTab).then(sendResponse, (e) => sendResponse({ ok: false, reason: String(e?.message || e) }));
      return true;
    }
    case "route_here":
      if (tabId !== undefined) routing.openHere(tabId, String(msg.url || ""), !!msg.newTab).catch(() => {});
      sendResponse({ ok: true });
      return;
  }
});

// ---------------- panel port ----------------

browser.runtime.onConnect.addListener((port: any) => {
  if (port.name !== "panel") return;
  ports.add(port);
  restoreSlot(slotKeyOf(port)).catch(() => {});
  // The page-attached host shows the panel once it is confirmed alive.
  if (port.sender?.tab?.id !== undefined) tabRpc(port.sender.tab.id, { kind: "panel_ready" }, false).catch(() => {});
  helper.ensure().catch(() => {});
  port.onDisconnect.addListener(() => ports.delete(port));
  port.onMessage.addListener((msg: PanelToBackground) => handlePanelMessage(msg, port).catch((e) => {
    console.warn("panel message failed", e);
    pushError(e?.message || String(e), slotKeyOf(port));
  }));
  broadcast(true);
});

function pushError(text: string, key = -1) {
  const s = slotFor(key);
  if (!s.conversation) {
    s.conversation = { id: "local", title: "New conversation", provider: state.settings.provider || "claude", updatedAt: Date.now(), messages: [] };
  }
  s.conversation.messages.push({ id: `err${Date.now()}`, role: "assistant", blocks: [{ type: "error", text }], createdAt: Date.now() });
  broadcast(true);
}

/** Stop the task of one chat (other tabs' chats keep working). */
async function cancelConversation(conversationId: string | undefined) {
  if (!conversationId || !runningConvs.has(conversationId)) return;
  for (const a of state.approvals.filter((x) => x.conversationId === conversationId)) resolveApproval(a.id, false);
  try {
    await helper.request("chat.cancel", { conversationId }, 10000);
  } catch (e) {
    console.warn("cancel failed", e);
  }
}

function pickProvider(): { provider: string; model?: string; effort?: string } | null {
  const avail = state.providers.filter((p) => p.available);
  const chosen = avail.find((p) => p.id === state.settings.provider) || avail[0];
  if (!chosen) return null;
  const saved = state.settings.models[chosen.id];
  const model = chosenModel(chosen, saved)?.id;
  const savedEffort = state.settings.effort[chosen.id];
  const effort = savedEffort && chosen.efforts?.some((e) => e.id === savedEffort) ? savedEffort : chosen.defaultEffort;
  return { provider: chosen.id, model, effort };
}

async function handlePanelMessage(msg: PanelToBackground, port: any) {
  const portTab = port?.sender?.tab?.id as number | undefined;
  const key = slotKeyOf(port);
  const slot = slotFor(key);
  switch (msg.type) {
    case "init":
      broadcast(true);
      return;
    case "draft":
      if (portTab !== undefined) tabPanel.set(portTab, { ...(tabPanel.get(portTab) || { restoreFocus: false }), draft: String(msg.text || "").slice(0, 100000) });
      return;
    case "focus_state":
      if (portTab !== undefined) {
        const t = tabPanel.get(portTab) || { draft: "", restoreFocus: false };
        (t as any).focused = !!msg.focused;
        tabPanel.set(portTab, t);
      }
      return;
    case "send": {
      if (slotRunning(slot)) return;
      const files = Array.isArray(msg.attachments) ? msg.attachments.slice(0, 5) : [];
      const text = msg.text.trim() || (files.length ? "Please look at the attached file" + (files.length > 1 ? "s." : ".") : "");
      if (!text) return;
      if (portTab !== undefined) tabPanel.set(portTab, { draft: "", restoreFocus: false });
      const choice = pickProvider();
      if (!choice) {
        pushError("No AI provider is connected. Sign in to Claude or ChatGPT from Settings.", key);
        return;
      }
      // Bind the task to the tab the user is looking at right now.
      const ctx = await currentContext(msg.includeSelection, portTab);
      let conv = slot.conversation;
      if (conv && (conv.id === "local" || conv.provider !== choice.provider)) conv = null;
      const userMsg: UIMessage = {
        id: `u${Date.now()}`, role: "user", createdAt: Date.now(),
        blocks: [{ type: "text", text }, ...files.map((f) => ({ type: "attachment" as const, name: String(f.name), detail: String(f.type) }))],
      };
      if (!conv) {
        conv = { id: "pending", title: text.slice(0, 60), provider: choice.provider as any, model: choice.model, updatedAt: Date.now(), messages: [] };
        slot.conversation = conv;
      }
      conv.messages.push(userMsg);
      slot.sending = true;
      slot.statusText = "Thinking…";
      if (conv.id !== "pending") { runningConvs.add(conv.id); convStatus.set(conv.id, "Thinking…"); }
      broadcast(true);
      try {
        const res = await helper.request("chat.send", {
          conversationId: conv.id === "pending" ? null : conv.id,
          provider: choice.provider,
          model: choice.model,
          effort: choice.effort,
          text,
          context: ctx,
          userMessageId: userMsg.id,
          tabScope: state.settings.tabScope,
          approvalMode: state.settings.approvalMode,
          attachments: files.map((f) => ({ name: f.name, type: f.type, data: f.data })),
        }, 120000);
        conv.id = res.conversationId;
        conv.title = res.title || conv.title;
        runningConvs.add(res.conversationId);
        if (!convStatus.has(res.conversationId)) convStatus.set(res.conversationId, "Thinking…");
        slot.sending = false;
        slot.statusText = undefined;
        saveSlots();
        if (ctx?.tabId !== undefined) {
          agentTabs.set(res.conversationId, { tabId: ctx.tabId, windowId: ctx.windowId });
          allowTab(res.conversationId, ctx.tabId);
          tabStore.set({ agentTabs: Object.fromEntries(agentTabs) }).catch(() => {});
        }
      } catch (e: any) {
        slot.sending = false;
        slot.statusText = undefined;
        if (conv.id !== "pending") { runningConvs.delete(conv.id); convStatus.delete(conv.id); }
        pushError(e?.message || String(e), key);
      }
      broadcast(true);
      return;
    }
    case "cancel":
      await cancelConversation(slot.conversation?.id);
      return;
    case "new_conversation":
      // A running task keeps working (it finishes into the history); only this sidebar
      // starts over. Other tabs' chats are never touched.
      slot.conversation = null;
      slot.statusText = undefined;
      saveSlots();
      broadcast(true);
      return;
    case "load_conversation": {
      const conv = await helper.request("conversations.get", { id: msg.id });
      // The same chat open in another tab: share it, so both show its progress.
      let shared: Conversation | null = null;
      for (const s of slots.values()) if (s !== slot && s.conversation?.id === conv.id) shared = s.conversation;
      slot.conversation = shared || conv;
      saveSlots();
      if (conv.provider !== state.settings.provider) {
        state.settings.provider = conv.provider;
        if (conv.model) state.settings.models[conv.provider as "claude" | "chatgpt"] = conv.model;
        saveSettings();
      }
      broadcast(true);
      return;
    }
    case "delete_conversation":
      await helper.request("conversations.delete", { id: msg.id });
      for (const s of slots.values()) if (s.conversation?.id === msg.id) s.conversation = null;
      saveSlots();
      state.conversations = state.conversations.filter((c) => c.id !== msg.id);
      broadcast(true);
      return;
    case "approval":
      resolveApproval(msg.id, msg.allow);
      return;
    case "settings": {
      const prevProvider = state.settings.provider;
      state.settings = {
        ...state.settings,
        ...msg.settings,
        models: { ...state.settings.models, ...(msg.settings.models || {}) },
        effort: { ...state.settings.effort, ...(msg.settings.effort || {}) },
        tabScope: msg.settings.tabScope || state.settings.tabScope || "tab",
      };
      saveSettings();
      // Switching provider starts a new conversation (histories are provider specific).
      if (msg.settings.provider && msg.settings.provider !== prevProvider && slot.conversation && !slotRunning(slot)) slot.conversation = null;
      broadcast(true);
      return;
    }
    case "set_computer_access": {
      const r = await helper.request("settings.update_agent", { computerAccess: msg.access, allowCommands: msg.allowCommands, allowJavaScript: msg.allowJavaScript, removeFolder: msg.removeFolder });
      setAgentAccess(r);
      broadcast(true);
      return;
    }
    case "choose_folders": {
      const r = await helper.request("folders.choose", {}, 10 * 60 * 1000);
      const a = await helper.request("settings.agent");
      setAgentAccess({ ...a, folders: r?.folders || a.folders });
      broadcast(true);
      return;
    }
    case "update":
      if (msg.action === "install") {
        // The new version reloads this page and opens the sidebar in it again (see afterUpdate).
        const tab = portTab !== undefined ? await browser.tabs.get(portTab).catch(() => null) : null;
        if (tab?.url) await browser.storage.local.set({ updateReload: { url: tab.url, from: VERSION, until: Date.now() + 300_000 } }).catch(() => {});
      }
      try {
        const u = await helper.request(`update.${msg.action}`, {}, msg.action === "install" ? 300_000 : 60_000);
        if (msg.action !== "install") { state.update = u; broadcast(); }
      } catch {
        // Orbit reports a failed update itself (state.update.error).
        if (msg.action === "install") browser.storage.local.remove("updateReload").catch(() => {});
      }
      return;
    case "open_app_settings":
      await helper.request("app.open_settings", { section: msg.section });
      return;
    case "chatgpt_signin":
      state.statusText = "Complete the ChatGPT sign-in in your browser…";
      broadcast(true);
      try {
        await helper.request("chatgpt.signin", {}, 10 * 60 * 1000);
      } catch (e: any) {
        pushError(`ChatGPT sign-in failed: ${e?.message || e}`, key);
      }
      state.statusText = undefined;
      setProviders(await helper.request("providers.list", { refresh: true }).catch(() => state.providers));
      broadcast(true);
      return;
    case "chatgpt_signout":
      await helper.request("chatgpt.signout");
      setProviders(await helper.request("providers.list", { refresh: true }));
      broadcast(true);
      return;
    case "claude_login":
      await helper.request("claude.login");
      return;
    case "refresh_providers":
      setProviders(await helper.request("providers.list", { refresh: true }, 30000));
      state.conversations = await helper.request("conversations.list");
      broadcast(true);
      return;
    case "reconnect":
      await helper.reconnectNow().catch(() => {});
      broadcast(true);
      return;
    case "close_panel":
      if (state.sidePanelMode === "page") {
        const t = port.sender?.tab || (await activeTab().catch(() => null));
        await setPanelInTab(t, false);
      }
      return;
  }
}

// When a tab navigates while its panel had keyboard focus, hand focus and the
// unsent draft to the panel that the new page shows.
browser.webNavigation?.onCommitted?.addListener((d: any) => {
  if (d.frameId !== 0) return;
  const t = tabPanel.get(d.tabId) as any;
  if (t && panelTabs.has(d.tabId)) t.restoreFocus = !!t.focused;
});

// Keep per-chat cookie piles (chatgpt.com) from growing until requests fail.
const cookieBudget = new CookieBudget();
cookieBudget.start();

// Connect eagerly on startup.
helper.ensure().catch(() => {});
