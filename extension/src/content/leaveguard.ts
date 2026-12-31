// The page's side of the close warning (see background/closeguard.ts): while the
// sidebar is open or a chat works in this tab, closing it makes Safari ask first. Following a
// link, sending a form, ⌘R and the agent's own steps also leave the page, but the sidebar
// comes back afterwards, so they don't ask.

export function createLeaveGuard(alive: () => boolean, onAsk: () => void) {
  let until = 0, free = 0, on = false, open = false;
  const allow = (ms: number) => { free = Math.max(free, Date.now() + ms); };
  const onBeforeUnload = (e: BeforeUnloadEvent) => {
    if (!alive() || (!open && Date.now() > until) || Date.now() < free) return;
    // Safari only asks when the user has used this page.
    if ((navigator as any).userActivation?.hasBeenActive !== false) onAsk();
    e.preventDefault();
    e.returnValue = "";
  };
  const onClick = (e: Event) => {
    const t = e.composedPath?.()[0] as any;
    if (t?.closest?.("a[href],area[href],button,input,summary,[role=button],[role=link],[role=menuitem],[role=tab]")) allow(2000);
  };
  const onSubmit = () => allow(4000);
  const onKey = (e: Event) => {
    const k = e as KeyboardEvent;
    if ((k.metaKey && k.key.toLowerCase() === "r") || (k.key === "Enter" && !k.metaKey)) allow(2000);
  };
  const listen = () => {
    const active = open || until > 0;
    if (active === on) return;
    on = active;
    const f = active ? "addEventListener" : "removeEventListener";
    (window as any)[f]("beforeunload", onBeforeUnload);
    (window as any)[f]("click", onClick, true);
    (window as any)[f]("submit", onSubmit, true);
    (window as any)[f]("keydown", onKey, true);
  };
  return {
    /** The agent is about to act or navigate here. */
    allow,
    /** A chat works in this tab (renewed while it does). */
    set(active: boolean) { until = active ? Date.now() + 180_000 : 0; listen(); },
    /** The sidebar is open in this tab. */
    setOpen(value: boolean) { open = value; listen(); },
  };
}
