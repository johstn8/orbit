# Technical report

Development log from Orbit 1.0.0 to 1.1.2 (November 2026). Environment: macOS 27.3, Safari 27.3, Xcode 27.2, Swift 6.4 (Swift 5 mode), Node 24.21, Claude Code 2.1.x.

Earlier history: 0.1.0 ("Safari Agent") was the AI sidebar alone. Its real-Safari acceptance results were Claude 17/17 and ChatGPT 15/15, recorded on 2026-11-14 and listed at the end.

## What changed in 1.0.0

- **New:**
  - Profile picker: five Liquid Glass designs, global shortcut, menu bar.
  - Orbit as the default browser for links from other apps.
  - Website routing inside Safari and for external links.
  - Opt-in shared logins.
  - Browser access with three levels (including all windows and profiles).
  - Computer access with three levels (file tools and optional shell commands).
  - Per-profile extension instances with per-profile chat history.
  - New settings window, rename to **Orbit**, new icons (app: white sparkles on blue; extension: blue sparkles, no background).
  - Profiles follow Safari (names, icons, order, default; colors with Full Disk Access), with per-profile Customize.
  - The picker focuses windows through Safari's UI, on the display and Space where it was used.
  - Safari's Dock icon with no window open opens a profile window or shows the profiles in a row.
  - Shared logins suggest ChatGPT and Google, allow several entries per site, and warn about overlapping targets.
- **Fixed** (root causes below): slow initial load, the sidebar disappearing, lost composer focus, laggy resizing, and the composer's website badge (removed).

## Test results (all executed on the development Mac; no prompt-sending tests were run)

| Suite | Result |
|---|---|
| TypeScript unit tests (`cd extension && npm test`) | **50/50 pass**: 26 earlier ones, plus 24 routing-pattern tests from the shared fixture `tests/fixtures/routing-cases.json` |
| Swift unit tests (`scripts/test-native.sh`) | **105/105 pass**: 47 earlier ones, plus the routing fixture, path policy, tool catalog, settings decoding, profile-name parsing, Safari AX identifiers, placeholder→extension id migration, shared-login conflicts and prompt context. Details below the table |
| Real cross-profile routing (real Safari, real profiles) | With a temporary rule (test page → University), a URL set in a Personal tab via Safari's UI was stopped (`stopped: 1`) and opened in University (`routed: 1`). The Personal tab kept its URL. The rule was removed afterwards |
| Picker focus through Safari's UI | `focus(Work)` raised the Work profile's window while its extension was asleep, and `focus(Personal)` brought Personal back (front window checked via AX) |
| Profiles from Safari | Names, default flag and icons were read from Safari (e.g. `person.fill`, `graduationcap.fill`, `bag.fill`); a profile deleted in Safari disappeared |
| Sidebar in a fresh tab | Ready after 24–41 ms (panel confirmed); clean rounded corners (screenshot including the sidebar) |
| Sidebar in a tab left over from an update | The frame never confirmed; the sidebar was removed and the single reload card shown (screenshot) |
| Typecheck, Release build, team signing | Pass. `codesign --verify --deep --strict` on the installed `~/Applications/Orbit.app` passes |
| Prompt-free real-Safari checks (test driver, local test site) | **16/16 pass.** Details below the table |
| Navigation-stop experiment (real Safari) | `window.stop()` from `onBeforeNavigate` kept the page and its JS state with server delays of 0/150/600 ms. `declarativeNetRequest` replaced the page with Safari's "blocked by a content blocker" page, and Back did not restore it. A plain navigation + Back restored the state (bfcache) |
| Routing failure path (real Safari, fake target profile) | The navigation was stopped (`stopped: 1`). Routing failed as expected (profile unreachable, no Accessibility), `failed: 1`, and the fallback ran |
| Picker designs | Rendered offscreen with `--render-designs` to check layout and placement of all five designs (glass replaced by flat surfaces offscreen). Overlaps found and fixed: the Control Center grid was too wide, the Orbit caption collided with a name, the Arc was too tight, the Pearls highlight was too strong |
| Claude / ChatGPT agent e2e | **Not re-run**: they consume subscription quota, so they were skipped on purpose. The provider code paths are unchanged apart from the tool catalog and context lines |

The new Swift tests cover:
- **Path policy:** symlink escape, `..`, sibling-prefix folders, credential stores, the full-access write limit and the none tier.

The prompt-free real-Safari checks verify:
- Screenshots are cropped to the page and downscaled (927×1622 instead of the full 2758 px window with the sidebar).
- The sidebar is not rebuilt during six tool calls including two screenshots (`panelCreates 1`, `panelHides 0`).
- `fs_write`, `fs_edit`, `fs_read`, `fs_search` and `fs_list` work inside the allowed folder.
- Access outside the folder, `~/.ssh`, and commands without full access are all refused.
- `fs_trash` asked in the panel and was denied, and the file was kept.
- With no computer access, the tools are refused.
- A HttpOnly login cookie was exported and re-imported with a changed value.

**Not verified in 1.0.0** (the cross-profile paths were verified in the later rounds below):
- **Cross-profile success paths:** opening links in another profile, routing into another profile, shared logins between two real profiles, and the agent with "All windows and profiles". During development only one profile's instance was connected, because the extension had to be turned on in the other profiles first.
- **Picker Space and display handling, and the Dock-icon action:** these need manual use with multiple Spaces/displays.
- **Picker as a live window and the default-browser flow:** these need manual use and the macOS confirmation dialog.
- **The real Liquid Glass look of the picker:** offscreen snapshots can't render glass.

## Root causes fixed (sidebar)

1. **Slow initial load:**
   - **Multiple profiles.** 0.1.0's helper allowed only one extension connection: `if let old = extensionClient { old.close() }`. With Orbit enabled in several Safari profiles, their instances closed each other's connections and reconnected with exponential backoff (0.5 s → 15 s). Panels sat in "Connecting…", and tool calls could go to the wrong profile's instance. Fix: one connection **per profile**, with routing by profile.
   - **Lost first state.** The panel connected its Port at module load, but React subscribed only after mounting. A state message arriving in between was dropped, and the panel showed its spinner until the next 20 s keep-alive ping. Observed: a spinner several seconds after opening, then the full panel. Fix: cache the last state and render from it.
   - **Cold provider status.** After 60 s the Claude status cache expired, and `providers.list` waited for `claude --version` and `claude auth status`. Fix: answer from the last status and refresh in the background. The extension also caches the providers.
2. **Sidebar disappears briefly:**
   - Screenshots hid the panel and removed the page margin (two reflows and a visible flash). Fix: capture with the panel visible and crop it out.
   - Any rejected `hello` (background restarting) called `hidePanel()`, which destroyed the iframe. Fix: only an explicit "closed" hides it.
   - The host lived in `<body>`, which app frameworks re-render. Fix: attach to `<html>` and guard it.
3. **Lost composer focus:** synthesized clicks and typing call `focus()` on page elements, which moves keyboard focus out of the panel iframe. Fix: restore focus right after the tool when the composer had it; hand drafts and focus over across navigations.
4. **Laggy resizing:**
   - Each `pointermove` rewrote `html{margin-right}` with a 250 ms transition: a full page relayout per event, all the time.
   - The fixed-layer adjuster walked up to 6000 elements with `getComputedStyle` + `getBoundingClientRect`, interleaving reads and writes, every 2 s and after every mutation burst. That blocked the shared main thread, especially while pages loaded.
   - Fix: rAF-driven card resizing, a throttled margin without transition, one CSS variable for all adjusted layers, and an incremental, time-sliced scanner. The measured max slice was 1 ms on the test app shell.
5. **Other bugs found along the way:**
   - Screenshots were never downscaled: `createImageBitmap` failed silently in Safari's background page, so full-resolution images went to the model. Fixed with an `<img>` decode.
   - `install.sh` could start the new app while the old process was still quitting, so `open` re-activated the old one and old code kept running. Fixed by waiting for the exit.

## Bugs found in the second round

1. **Blank sidebar after the first fix** (found in testing, never shipped). Safari masks extension iframe URLs for content scripts: `iframe.src` reads `…url://hidden/`. So `src += "&n=…"` produced an invalid URL and the frame never loaded. The URL is now built once and never read back.
2. **Rectangular shadow at the sidebar corners:** `contain: strict` (paint containment) cut the card's shadow at the host box. Fixed with a separate shadow layer, no paint containment, and `clip-path` for the frame.
3. **Routing missed some navigations or left duplicate tabs:**
   - When a navigation woke the background, the rules weren't loaded yet. Routing now waits for them.
   - A tab the background had never seen counted as empty, which could close a real tab after routing. Now only tabs created in the last 15 s with no page count as new. Unknown tabs are stopped where possible, otherwise sent back, and closed only if they turn out to have no history.
4. **Picker did nothing for sleeping profiles:** it relied on the profile's extension. It now uses Safari's UI, and activates Safari via AX `frontmost` (plain activation from a background app is ignored by macOS 14+).
5. **Agent glow on test pages:** test-driver tool runs no longer show "Agent is working".

## Bugs found in the third round

1. **Shared logins didn't arrive** (ChatGPT not signed in in a second profile, although the sync reported success). The cookie API without `storeId` used a store the profile's websites don't read. Orbit now writes into the store listed with the profile's tabs and verifies by reading back.
   - Measured after the fix: the target profile's real store went from 16 to 194 chatgpt.com cookies.
   - All five shared sites reported "Shared with <profile>".
   - The stray copies in the unused store went from 189 to 3.
2. **Logins only synced while both profiles were awake.** Each extension sleeps ~30 s after use. Orbit now keeps the source's last login in memory (12 h) and syncs a target when you use its window.
3. **One cookie per site refused:** Safari rejects SameSite=None on non-Secure cookies. Orbit retries without SameSite, and a target counts as shared unless a session or auth cookie is missing.
4. **The default profile didn't reconnect after updates:** a hung native message blocked all reconnects. Fixed with timeouts. After the fix, Personal connected within 2 s of the update.
5. **No feedback in Settings:**
   - "Sync Now" now shows progress and the result.
   - The profile list shows "Updated HH:MM" with a refresh button that confirms "Up to date".
   - Profile rows have labeled controls ("In Picker", "Customize…" with an editor popover) instead of two unlabeled switches.
6. **Safari's profile colors** weren't recognized. They now come from `ProfileColor` (with Full Disk Access).

## Bugs found in the fourth round (1.1.1)

1. **"Couldn't switch profile" blamed Accessibility although it was allowed.** Orbit's status check showed Accessibility allowed and Automation "Safari not running". Safari wasn't open, so its menus and windows couldn't be read.
   - Orbit now starts Safari, waits until its menus are ready (at most 6 s), and then switches.
   - Verified: with Safari running, Accessibility and Automation are both allowed, and focusing Personal returned `ok`.
   - Not verified: the automatic start with Safari closed, because Safari wasn't quit while it was in use.
2. **Vague problem messages:** each one now names what's missing and where to turn it on, in one or two short lines, with a button that opens the right place:
   - Privacy & Security › Accessibility or › Automation in System Settings.
   - Safari's extension settings.
   - Orbit › Profiles.

   Settings › General also shows the Automation status for Safari.

## 1.1.2: public release

- The README is now an install and usage guide for any Mac. The technical overview moved to [ARCHITECTURE.md](ARCHITECTURE.md).
- Personal details were removed from the docs.
- `build.sh` now explains missing prerequisites (Node.js, Xcode), and `install.sh` names the next step in Safari.

## 1.1.4: settings polish

- **⌘W did nothing** in the settings window: Orbit, as a menu bar app, had no main menu, so ⌘W, ⌘C/⌘V/⌘A in text fields, ⌘Z and ⌘M had no menu item to trigger. Orbit now has standard Orbit, Edit and Window menus. Verified: ⌘W closed the window.
- **Website Routing:** each rule showed its placeholder ("moodle.example.edu") as a label, because a grouped form shows a text field's title. Rules are now one clean row (switch, pattern, profile, remove). The example and pattern help moved into an ⓘ popover.
- **Shared Logins:** each website is one card with its status, Sync Now and an on/off switch. "Signed in with" and "Share with" (a menu) follow, and the related websites and cookie exceptions are under Options. The explanations moved into an ⓘ popover.
- **Profiles:** a switch replaces the "In Picker" checkbox.
- Routing and Shared Logins now list profiles that are hidden from the picker too.

## 1.1.5: fixes after review

- **A Safari window lost its address field** after the 1.1.4 install. Safari's log shows that installing Orbit made Safari reload the extension in every profile and rebuild its toolbars (20:48:51). In the window that was open in one profile, the toolbar came back without the address field, with Orbit's button in its place. Orbit's code never changes Safari's toolbar, and the extension was unchanged since 1.1.0. The trigger is updating Orbit while Safari is open. `install.sh` now says so when Safari is running, and the README explains how to get the field back (View › Customize Toolbar…) without reloading any tab.
- **Safari start check needed profiles:** 1.1.1 waited for Safari's per-profile menu items to decide that Safari was ready. Safari without profiles has none, so Orbit waited 6 seconds, activated Safari and reported "Safari didn't open". It now checks that Safari has finished launching and its menu bar is readable, and only starts Safari if it isn't running.
- **Lower-case reasons in Safari:** a failed route showed e.g. "Couldn't open in Work (allow accessibility for orbit)". Each notice now has a short phrase for running text ("Orbit needs Accessibility permission"). Permission problems also show Orbit's notice with the button to the right settings pane.
- **Version:** the app and extension still reported 1.0.0. They now report 1.1.5.
- **Site badge:** the color hash could, in theory, hit `abs(Int.min)` and crash. It now uses unsigned arithmetic.
- **Test leftover:** a stub extension from a 14 November packaging test was still registered with macOS, and Safari logged errors about it. It is unregistered and deleted.

## 1.1.6: crash fix

- **Orbit crashed** (SIGABRT on the hub queue in `refreshProvidersLate`). The hub replaced `lastProviderStatus` on its own queue while the settings window's model read it on the main thread, without synchronization. The racing read and release corrupted the array's reference count, and Swift aborted when it freed the array. `lastProviderStatus` and `connectionLog` are now behind a lock.
- **A build copy took over after the crash:** the Orbit that started at the moment of the crash ran from `build/DerivedData`. The extension now restarts the copy macOS has registered (the installed one) and only falls back to its own container.

## 1.1.7: pages under the sidebar after switching tabs

- **Cause:** Orbit makes room for fixed layers (app shells, headers) when it scans the page and when the page changes its elements. While a tab is hidden, Safari runs no animation frames, so apps such as chatgpt.com finish their layout only after the tab is shown again, often without changing any attribute. Layers measured while hidden (often 0 wide) were never measured again and stayed under the sidebar.
- **Fix:** when a tab becomes visible again (and on `pageshow`, and on window focus at most every 3 s), Orbit re-applies the page margin and rescans now, after 0.4 s and after 1.5 s. It also watches `<head>`, so a site that rebuilds it can't drop the margin style.

## 1.1.44: Updates from GitHub

- The sidebar shows a blue "Update available" button (with an x) under the settings button when GitHub has a newer release. The sidebar's settings and Orbit Settings > General always offer the update. It warns first: Orbit restarts, the page reloads, running chats stop.
- `scripts/release.sh` publishes the built version. The download carries no developer certificate (it contains the Apple ID's email address) and no build paths; the script stops if it still finds personal data.
- `Core/Updater.swift` checks the download's Ed25519 signature, bundle id and version, signs it with the certificate the running copy has, checks it against that copy's designated requirement, then swaps the apps after Orbit quits. The old app comes back if the swap fails. The private key is in the login keychain ("Orbit update signing key").
- Not notarized: that needs the paid Apple Developer Program. macOS warns when the download is first opened by hand.

## 1.1.43: The close warning shows whenever the sidebar is open

- Closing a tab now asks whenever the sidebar is open in it, not only while a chat works. Links, forms, ⌘R and the agent's own steps still don't ask. Typing another address, going back, or a page forwarding by itself does.
- If Safari closes the tab without asking (no click or key press in the page yet), the "Reopen Tab" notice appears for these tabs too. It is held back when Safari was quit.
- Not tried in Safari itself.

## 1.1.42: Warning before closing a tab a chat works in

- While a chat works in a tab, closing the tab makes Safari ask whether to leave the page. Links, forms and the agent's own steps are let through for a few seconds; reloading or typing another address asks too.
- Extensions can't stop a tab from closing, and WebKit only asks if the user has clicked or typed in the page (measured with a WKWebView test program). If the tab closes without the question, Orbit shows a notice with "Reopen Tab", which opens the page and its chat again. Only http(s) addresses are offered.
- Not tried in Safari itself with a running chat (that would send a prompt).

## 1.1.41: The draft stays when Settings or History opens

- Opening Settings or History removed the text field, and it came back empty. It now stays in place, hidden, so the draft, attached files and "Selected text" are kept.
- Tests: TypeScript 86/86 (1 new, which mounts the real panel and switches views), Swift 160/160.

## 1.1.40: JavaScript on pages (opt-in)

- New tool `run_javascript`: runs code in the page's own world and returns the value, errors and what is logged to the console meanwhile. Earlier console output isn't available.
- Off by default ("Allow JavaScript on pages" in the panel's settings, also in Orbit's settings). Enforced by the app: while off, the tool is neither offered nor executed. Every run asks, in every approval mode, and shows the complete code with notes on network use, stored data, passwords and hidden code. Nothing runs if the page changed while waiting.
- The code never runs in the extension's isolated world, where it could reach Orbit's own APIs. Sites that forbid eval get an inline script instead; sites that forbid both are refused without running anything.
- Before a result goes to the AI provider, the site's cookie values, typed passwords, JWTs and Bearer tokens are replaced. A script that encodes such data could get around this; that is why the code is always shown.
- The assistant now says where shell commands and JavaScript can be turned on when it lacks them.
- Tests: TypeScript 85/85 (6 new), Swift 160/160 (3 new). Script injection was checked in WebKit and in Safari itself on local test pages (Safari: page scripts get no Orbit APIs, only the empty `browser.runtime` every site has). The approval card with code was not tried in a real chat, and no chat was sent.

## 1.1.39: Newest Claude models by themselves, old duplicates of Orbit

- Models: Orbit asks Claude Code for its current models (the `initialize` request; no prompt, about 0.9 s) instead of using a fixed list. It asks at start, after a Claude Code update, on an explicit refresh and otherwise every 6 hours. The newest model of each family is offered. The choice is stored as the family (`opus`), so it moves on to new versions; earlier choices such as `claude-opus-5-5` are mapped to their family.
- "Safari could not reach the Orbit app extension": iCloud Drive had left `build/Orbit 2.app` (1.0.0) and `build/Orbit 3.app` (1.1.32); macOS registered their extensions as well, and Safari failed with "Other version in use", about 100 times a minute. Both copies were unregistered and moved to the Trash. `install.sh` now unregisters such duplicates.
- Tests: TypeScript 79/79 (4 new), Swift 157/157 (4 new). No chat was sent with the new model ids.

## 1.1.38: No extra window in full screen

- With a Safari window in full screen (seen with a YouTube video), Accessibility reported Safari's only window here as `AXDialog` (with AXFullScreen true), so Orbit's Dock watcher believed Safari had no window. Whenever Safari became active (⌘Tab, clicking back), it opened a new profile window, which went into full screen as a single tab. Windows in full screen, and any real-sized Safari window the window server shows on this Space, now count as windows.
- Tests: Swift 153/153 (3 new), TypeScript 75/75. Checked against the live window list while the full-screen window was open: it now counts as a window.

## 1.1.37: No extra window when Orbit starts Safari

- Opening a profile (shortcut, picker, menu) while Safari wasn't running: Orbit started Safari with the normal "open" event, so Safari first opened its own new window in the profile used last, and Orbit then opened the chosen profile's window. Orbit now starts Safari like AppleScript's `launch` (event ascr/noop), which doesn't ask for a window; windows Safari restores from the last session still come back. Checked with TextEdit: 1 window with the normal start, 0 with this one.
- The Dock watcher waits while Orbit starts Safari, so it doesn't open a window for the moment Safari has none. If Orbit can't open the profile's window, it brings Safari up as before.
- Tests: Swift 150/150 (1 new), TypeScript 75/75. Not tried with Safari itself, since that means quitting it.

## 1.1.36: Sending scrolls the sidebar down

- Sending a message (from the input or a suggestion) scrolls the chat to the bottom, also when it was scrolled up; the answer then stays in view as before. Scrolling up while an answer is written still stops the following.
- Tests: TypeScript 75/75, Swift 149/149. Not tried with a real message (that would use the subscription).

## 1.1.35: Picker animation stops when hidden

- With the Floating Pearls design, the pearls' endless bob kept running after the picker closed, because its window is kept for fast reopening. Orbit then used about 9 % CPU (0.9 s per 10 s) with nothing on screen, from the first use of the picker on. The bob now stops when the picker is hidden and starts again when it opens.
- Measured after closing the picker, twice: 0.01–0.02 s CPU per 20 s (before: 1.3–1.5 s). Switching the animation to `nil` did not stop it; only giving the pearl a new identity does (checked in a separate test program).
- Tests: TypeScript 75/75, Swift 149/149.
- Measured for 1.1.34: 9 reconnects in 12 minutes (before: about 27), memory 45 MB after 18 minutes.

## 1.1.34: Less memory and battery use

- Memory leak: Orbit had grown to 837 MB after 6 days (about 192,000 SwiftUI observation trackings, +80 in 90 s with the settings window closed). The closed window was kept and re-rendered on every 5-second status refresh. It is now released when it closes, the refresh runs only while the window can be seen, and unchanged values are no longer published. Measured: 46 MB and no trackings 90 s after opening and closing Settings.
- Extension keep-alive: every 5 minutes instead of every minute. Before, the log showed 135 reconnects per hour over 3 profiles; each one starts the profile's background page. Windows, tabs and pages of a profile still wake it at once.
- Claude sign-in check: when signed in, routine requests reuse the answer for 15 minutes (before 1 minute). `claude --version` runs only after the CLI changed. A sign-in error during a chat, and the explicit refresh, still check at once.
- ChatGPT limits: the routine `codex app-server` query runs at most every 10 minutes (before 1 minute); it still runs after each ChatGPT answer.
- Tests: TypeScript 75/75, Swift 149/149 (1 new).

## 1.1.33: Settings window no longer opens on its own

- Cause (system log): Safari's extension launched Orbit while it was already running (e.g. 12 Dec 17:35 and 18:44, Orbit running since 8 Dec). Its process check is not always complete inside the sandbox. macOS then sends the running Orbit a "reopen", and Orbit answered every reopen with the settings window.
- Extension: before launching, it also checks whether the Orbit that wrote the connection file still runs (its pid), and never launches a second time while Orbit is running but not ready yet.
- Orbit: a reopen only shows the settings window when Orbit was activated (Dock, Finder, Spotlight, Launchpad); background launches are ignored and logged. Launches at login ("Open at login") no longer show the settings window.
- Tests: `open -g -a Orbit` (background relaunch) → no window, log "ignored a reopen without activation"; `open -a Orbit` → settings window shown. Swift 148/148.

## 1.1.32: Agent can upload files; nicer attachment cards

- New browser tool `upload_file`: puts a file the user attached in the chat (also a PDF/image inside an attached email, or the email itself) or a PDF read with `read_pdf` into the page's upload field (`<input type=file>`, also a hidden one beside an upload button, via DataTransfer + input/change events) or drops it onto a drop area — no macOS file dialog. The extension always asks the user first, in every approval mode (summary names the file, its size and the site). Orbit keeps a chat's attachments in memory only (10 chats, 60 MB each; dropped when the chat is deleted or Orbit quits) and hands them out only to the extension or driver, only while that chat runs a task.
- Attachment cards: stacked above the message bubble (before: beside it), with a coloured type tile (PDF, Email, Image, other) and the kind under the name; same cards in the composer.
- Tests: TypeScript 75/75 (5 new for finding upload fields and setting files), Swift 148/148 (3 new for the file shelf). Not tested on a live site (an upload sends the user's file to a real website).

## 1.1.31: Content areas beside the sidebar, ⌘U, email attachments

- Sidebar layout: content areas sized to end at the window's right edge (`calc(100vw - offset)`, e.g. Check24's expense page: an absolute flex row at x=280, 1347 px wide) now end beside the sidebar too (`max-width: calc(100vw - reserve - offset)`), restored when it closes. Before, only elements exactly 100vw wide were adjusted. Measured on the live page with the new driver-only `debug_layout` (geometry and class names, no page text); the fixed page could not be re-measured because the open tab still ran the previous extension instance and was not reloaded.
- ⌘U in the sidebar opens the file picker.
- `.eml` attachments (up to 20 MB): Orbit reads the email (From/To/Cc/Date/Subject, plain text or HTML as text, RFC 2047/2231 names, quoted-printable/base64, charsets; Latin-1 read as Windows-1252) and sends its text plus up to 5 of the mail's own PDFs and images; other attachments are listed by name. Nothing is fetched or stored.
- Tests: TypeScript 70/70, Swift 145/145 (7 new for emails).

## 1.1.30: ChatGPT's per-chat cookies stay limited

- Every profile's extension keeps at most the 50 newest `conv_key_…` and 50 newest `history_off_…` cookies of chatgpt.com (newest by expiry; session cookies count as newest). Checked 2 s after start and 10 s after ChatGPT sets a new one of these cookies. Login and all other cookies are never touched; nothing is logged.
- `caps` reports the last trim (count and time).
- Tests: TypeScript 69/69 (3 new), Swift 138/138.

## 1.1.29: Clearing ChatGPT's piled-up chat cookies

- Cause of the broken chatgpt.com in Safari (HTTP 431): the Personal profile held 482 chatgpt.com cookies, 324 `conv_key_…` and 129 `history_off_…` (one per chat, set by ChatGPT itself, not by Orbit). Their combined Cookie header got too large.
- New driver-only maintenance method `prune_cookies` (domain + name prefixes): removes matching cookies in that profile's store, never names containing session-token/auth/csrf/sid/login, and returns only counts.
- Tests: TypeScript 66/66, Swift test suite rerun.

## 1.1.28: Orbit no longer crashes when the Claude CLI is slow

Orbit quit unexpectedly after hours of running, and Safari then showed "Safari could not
reach the Orbit app extension". The crash log: `NSInvalidArgumentException: -[NSConcreteTask
terminationStatus]: task still running` in `ClaudeCLI.run`, called by the periodic Claude
status check. When `claude --version` or `claude auth status` ran past its timeout, Orbit sent
SIGTERM; the CLI quit by itself, its pipes closed at once and Orbit read the exit status 6 ms
later, before Foundation had noticed the exit. `run` now waits until the process counts as
ended (SIGKILL after 1 s), and returns no result for a process that can't be stopped. The
command tool also escalates to SIGKILL when a command ignores SIGTERM (it waited forever).
Reproduced in `native/Tests` (a process that exits on SIGTERM after a short delay, 40 rounds:
crashed before, passes now). The extension's native handler now answers within 7 s, below
the extension's 8 s limit, so a slow start shows its real reason.

## 1.1.27: shared logins keep browser-bound cookies local

ChatGPT stopped answering in Safari ("No response from ChatGPT", a `bad URL` for the
conversation request, HTTP 431 on a telemetry request) while it worked in a private window.
Orbit's shared login for chatgpt.com/openai.com copied every cookie of the site between
profiles, both ways, and the mirroring removed a profile's own copies. That included cookies
bot protection binds to one browser (Cloudflare `__cf_bm`, `cf_clearance`, `_cfuvid`, …) and
analytics ids; Cloudflare renews `__cf_bm` every 30 minutes, so the login was synced again
and again. A built-in list (`localcookies.ts`: Cloudflare, Akamai, DataDome, Imperva,
PerimeterX, common analytics) is now never exported, imported, mirrored away or compared,
on top of the user's own exceptions. Login cookies such as ChatGPT's
`__Secure-next-auth.session-token` parts are still shared (tests in `sessions.test.ts`).
The chatgpt.com sharing was turned off for this user. Not verified: that the copied cookies
caused the failure; cookies already copied stay until they expire or are removed.
`scripts/install.sh --no-start` installs without starting Orbit.

## 1.1.26: Quit means quit

Quitting Orbit from its menu (or with ⌘Q) started it again within a second. Each Safari
profile's extension keeps a connection to Orbit; when it dropped, the extension asked for the
connection again and its native handler started Orbit in the background. Quitting now leaves
a marker file (`quit-by-user` in Orbit's support folder); while it exists the handler doesn't
start Orbit and the extension reports that Orbit was quit. Any start of Orbit removes it
(opening it, login item, a link from another app), and the extensions then reconnect on
their own. Tested: ⌘Q kept Orbit closed for 15 s (before: back after about 1 s); opening it
again removed the marker and the extension reconnected.

## 1.1.25: opening a profile without an open window

Choosing a profile that had no window open said Safari had no such profile, and opening
a new window took a while. Safari's File menu can hold thousands of hidden entries (8,382
here); asking Accessibility for all of them ran into the 1.5 s timeout and returned
nothing, so Orbit never found File ▸ New Window and fell back to the "no profile" notice.
Orbit now reads only the first entries of the File menu (the profile items are at the top):
reading the menu went from 1.5 s without a result to 2–15 ms, a full sync from Safari from
1.8 s to under 40 ms. The menu items from the last read are kept and pressed directly; the
menu is read again only when they are gone, with a second try if Safari is busy. Measured
with the local test driver (`debug.menu_timing`); focusing an open window took 66 ms.

## 1.1.24: the picker shortcut opens at once

Pressing the shortcut sometimes took seconds before the picker appeared. Before showing
it, Orbit read Safari's profiles over Accessibility on the main thread (File ▸ New Window
and every window); while Safari was busy those calls stalled, and the minute timer doing
the same read could block a press too. Reading Safari now runs on a background queue and
only applying the result happens on the main thread; the picker shows the profiles already
known and the read starts after it is on screen. The picker's screen-sized panel and its
SwiftUI view are also kept between openings instead of being built on every press.

## 1.1.23: popups and vw sizes beside the sidebar

- Lengths in `vw` in the page's stylesheets (e.g. Artemis limits its course title to `35vw`) are measured against the page area beside the sidebar, so headers no longer push their right-most items (the account picture) under the edge. Restored exactly when the sidebar closes.
- Popups placed by Popper/Floating UI (e.g. Artemis' "Access your Repository" menu) stay inside the page area: in the page's world `visualViewport.width` and `<html>.clientWidth` leave out the sidebar, like `innerWidth` already did.
- Tests: TS 61/61 (new `shiftVw` cases). Not checked visually in Safari.

## 1.1.22: composer bar no longer overflows

- The approval option showed "Ask for sensitive · all tabs · files", which ran into the model name. It now shows only the approval mode; tab access and file access are in its tooltip (and its menu). The option shrinks first (ellipsis) and below 380 px shows only its shield; the attach button, model picker and Send never shrink.
- Tests: TypeScript 58/58 (executed). Not checked visually in Safari.

## 1.1.21: a chat per tab, running side by side

- **One chat per sidebar.** Before, the extension had one current chat per profile and the app ran one task per profile, so "New chat" in another tab stopped the running one. Now every tab's sidebar (and the detached window) has its own chat. The app runs one task per chat, several at once (up to 6 per profile). Events, status text and approvals go to the sidebar showing that chat; an approval whose chat no sidebar shows appears in every sidebar. "New chat" and "Stop" only affect their own sidebar; a task left running by "New chat" finishes into the history. When the sidebar follows the agent into a new tab, it keeps the same chat. Which tab shows which chat is kept in session storage, so it survives the background going to sleep.
- **Toolbar button starts a new chat.** Opening the sidebar in a tab (toolbar, shortcut, detached window) starts with an empty chat, unless that tab's chat is still working.
- **Typing while the agent works.** When the agent navigates, the page and its sidebar reload. If you were typing, the new page's sidebar now gets keyboard focus back once it is ready (the draft was already kept). The same applies when the sidebar follows the agent into a new tab.
- Tests: TypeScript 58/58, Swift 135/135 (executed). Not verified live: two chats running at once (would use quota).

## 1.1.20: no routing while typing in an empty tab

- **Typing "Manuel Neuer" routed to Moodle.** Routing log: empty tab, decided "yes" after 165 ms, so the new "wait until the page is visible" path was skipped. Safari's `permissions.contains` answers false even when Orbit has site access, so the fallback (tab URL) ran, and that URL is the address bar's preloaded top hit.
- **Now:** in an empty tab in front, routing always waits for the page's own `page_shown` report; the permission query was removed.
- Tests: TypeScript 58/58 (executed). Not verified live by typing in Safari.

## 1.1.19: routing from empty tabs and redirecting sites

From Orbit's routing log (hosts only):
- **anny.eu typed and opened, but not routed** (only a later click was). The tab was empty; Orbit waited for the tab to show exactly the typed URL, but the site redirected at once, so it never matched and the visit was taken for a background preload.
- **tum.de routed while still typing.** Also an empty tab: on the Start Page, Safari reports the address bar's preloaded top hit as the tab's URL within ~120 ms, so it looked like a real visit.

Now:
- **Empty tab in front:** routing waits for the page itself. The content script reports `page_shown` once the page is visible (`visibilityState`, not prerendering); a preloaded page stays hidden until Return. A report that arrives before the handler is ready is remembered for a moment. Without page access (Safari site permission), the previous tab-URL check is used.
- **Redirects:** a visit counts when the tab shows the same site (same host without `www.`, or a subdomain), also when a preloaded page is swapped in as another tab (`tabs.onReplaced`).
- Tabs that show a page keep the fast path (stop before the new page commits).
- Tests: TypeScript 58/58 (new `sameSite` test), Swift 135/135 (executed). Not verified live by typing in Safari.

## 1.1.18: installed in /Applications

- `scripts/install.sh` now installs to `/Applications` by default (`--user` installs to `~/Applications`, for accounts that aren't administrators). A copy in the other folder is unregistered and removed, so Safari never sees two Orbit extensions.
- Verified after moving the installed copy from `~/Applications`: one registered extension (`/Applications/Orbit.app/…/SafariAgentExtension.appex`, 1.1.18), both connected profiles on 1.1.18, Accessibility and Automation still allowed, profile colors still read from Safari (Full Disk Access kept).

## 1.1.17: Orbit stays out of ⌘Tab

- **Orbit sometimes showed up in ⌘Tab.** Orbit becomes a regular app while its settings window is open and went back to a menu bar app only when that window was closed. A settings window left open (on another Space or behind other windows) or a hidden app kept it in ⌘Tab and the Dock.
- **Now:** Orbit is in ⌘Tab and the Dock only while its settings window can be seen (or is minimized). It switches back when the window is covered or on another Space after you leave Orbit, when the app is hidden, or when the window closes. Opening Settings from the menu bar (or opening Orbit again) brings the window back.
- Tests: Swift 135/135 (executed). After installing, macOS lists Orbit as a menu bar app (`UIElement`). Switching Spaces with the settings window open was not tried.

## 1.1.16: file attachments, PDF tools

- **Attach files in the sidebar** (paperclip, drag and drop, or paste): images (PNG, JPEG, GIF, WebP), PDFs and text files, up to 5 per message, 20 MB each (text 1 MB), 30 MB together. Checked in the panel and again in the app. They go only to the chat's provider as part of the user's message: Claude Code gets image/document content blocks in its stream-json input, ChatGPT gets `input_image`/`input_file` parts. ChatGPT resends attachments with the last 3 user messages; older ones become a note. Chats show the file names, not the data.
- **`read_pdf` tool.** Safari's PDF viewer gives the agent no page text and can't be scrolled by it. The extension now downloads the PDF (the tab's or a linked one) with the profile's own session, and Orbit extracts the text per page with PDFKit or renders up to 6 pages as images (for slides that are pictures). PDF content is marked untrusted. Fetching a link follows the same approval rules as opening it.
- **`save_pdf` tool.** Combines pages of loaded PDFs into a new file in Downloads. The app always asks the user first (independent of the approval mode); names are sanitized and existing files are never overwritten.
- Verified live without prompts: `pdf.load` / `pdf.text` / `pdf.images` on a test PDF. Not verified live: a chat with attachments (would use quota) and `save_pdf` inside a chat.
- Tests: Swift 135/135 (11 new), TypeScript 57/57 (2 new), all executed.

## 1.1.15: ChatGPT usage ring

- **ChatGPT showed no ring.** Checked live: ChatGPT's replies to Orbit carry no limits (neither headers nor stream events), and ChatGPT's usage service (`chatgpt.com/backend-api/wham/usage`) rejects Orbit's sign-in (401).
- **Now:** Orbit asks the user's installed, unmodified Codex app through its local app server (`codex app-server`, JSON-RPC over stdio: `account/read`, `account/rateLimits/read`). That is a read and uses no quota; Orbit never reads Codex's credentials. The limits are only used when Codex is signed in to the same ChatGPT account as Orbit. Refreshed when the provider status is checked (at most once a minute) and after every ChatGPT reply.
- Verified live: 5-hour 6 %, weekly 12 % for ChatGPT; no `codex app-server` process is left running.
- Tests: Swift 125/125, TypeScript 55/55 (executed).

## 1.1.14: plan usage ring, narrow composer

- **Plan usage in the sidebar.** A ring next to the settings button shows the higher of the 5-hour and weekly limit (Claude orange, ChatGPT blue, amber from 90 %). Hovering shows each limit as a bar with its reset time.
  - No extra request is made, so no quota is used: Claude Code reports the limits in its normal stream (`rate_limit_event` → `rate_limit_info.unifiedWindows`, utilization as a fraction). For ChatGPT, Orbit reads Codex-style limits from the headers (`x-codex-primary-used-percent`, …) or a `rate_limits` object of normal responses. ChatGPT's model list (checked live) carries no limit headers, so whether `/responses` does is not verified yet.
  - The last values are kept in `usage.json` (0600, percentages and reset times only). A window whose reset time has passed counts as 0 %. The ring appears after the first reply that reports limits.
- **Narrow sidebar.** The composer bar is a size container: below 330 px the approval option shows only its shield and the model picker drops the effort label, so Send stays visible.
- Tests: Swift 124/124 (5 new for the limit parsing), TypeScript 55/55 (executed). The UI was not checked live in Safari.

## 1.1.13: sidebar keeps responsive layouts intact, shared history removed

- **Overlapping page parts next to the sidebar** (e.g. github.com repository page). The sidebar narrows the page with a margin, but the viewport kept the window's width, so the page's media queries chose the wide layout. Web Inspector docked to the side really narrows the viewport, which an extension can't do. Orbit now adds the sidebar's width to every width condition of the page's media queries while the sidebar is open (`content/media.ts`), including cross-origin sheets (fetched without cookies and inserted as a shifted copy) and the page's scripts (`mainworld.js` in the page world: `matchMedia`, `innerWidth`). Restored exactly when the sidebar closes; while dragging, the layout switches once the pointer rests.
- **Shared history removed** (it couldn't appear in Safari's address bar). The ⌃⌥H search window, the settings pane, the visit reports from the extension and the stored `history.json` (deleted on launch) are gone.
- Tests: Swift 119/119, TypeScript 55/55 (executed; 5 new tests for the media-query shifting). Not yet verified live with the sidebar open in Safari.

## 1.1.12: picker opened new windows with Stage Manager, pearl highlight

- **Picker opened a new window although one was open.** Orbit decides whether a profile's window is on the current Space by looking at the windows macOS shows on screen. It matched them by frame. With Stage Manager, macOS reports the windows in the side strip at their thumbnail size, so they never matched and Orbit opened a new window. Orbit now matches windows by their window id (and compares the extension's window bounds with the real window frames). Seen live: the Quant window was on screen by id but not by frame.
- **Pearl highlight turned grey on hover.** The highlight used a light-adding blend inside the glass, which turned grey when the glass re-rendered. It now sits on top of the glass with a normal blend.
- **Shared history.** Checked live: Safari still gives extensions no history API (`browser.history` is missing), so Orbit can't add to Safari's own per-profile history or its address-bar suggestions.
- New local test-driver call `debug.windows` (Safari's windows as Orbit sees them; no titles or URLs).
- Tests: Swift 119/119, TypeScript 50/50 (executed).

## 1.1.11: address-bar suggestions routed, missed login changes

- **Typing a routed site's name routed it before Return.** Safari loads the address bar's
  top hit in the background while you type; that fires `webNavigation.onBeforeNavigate`
  although the tab keeps showing its page. Routing now first checks that the tab really goes
  there (its URL changes or the page commits). A background preload is remembered and only
  routed if the tab then shows it (you pressed Return). Prerendered documents and tabs
  without an id are ignored. Decisions are kept in memory (host only) in `caps.routing.log`.
- **Shared logins sometimes didn't arrive.** A change report is lost when Safari has the
  profile's extension suspended at that moment (here: signing in to Google and ChatGPT in
  Personal), and since 1.1.10 nothing re-checked. Now, whenever a profile is used or
  connects, Orbit compares its copy with the newest holder's — the extension sends names,
  expiry dates and a 24-bit one-way digest per cookie, never values — and passes on
  whichever copy is newer (all lasting cookies present, later expiry on the ones that
  differ). Bot-check, session and short-lived cookies are not compared. An older copy is
  still never written over a newer one; the blind re-copy from the in-memory cache on
  activation is gone.
- Tests: 5 new Swift checks for the comparison (119/119), TypeScript 50/50. Verified live:
  after install all three profiles hold identical Google cookies (56/56) and identical
  ChatGPT login cookies (only per-profile Cloudflare cookies differ). The address-bar fix
  is not yet verified by typing in Safari.

## 1.1.10: shared Google and ChatGPT logins signed out

- **Cause:** shared logins were copied one way only, from the source to the targets, and again every 10 minutes while a target was in use, from an in-memory copy up to 12 hours old when the source's extension slept. Google and ChatGPT replace their session cookies every few minutes in whichever profile is in use, and treat an already replaced cookie that shows up again as a stolen session: they end it, in every profile. Copying an older login over a newer one did exactly that. Sites with long-lived cookies (GitHub, LinkedIn, Instagram) weren't affected.
- **Fix — the newest copy wins:**
  - Every profile that shares a login (source and targets that received it) reports cookie changes. The profile that changed last becomes the one exported from (remembered across restarts), and its copy goes to all others, the source included.
  - A login is never written into a profile that already holds the newest copy, so there is no periodic re-copy any more. The in-memory copy is dropped on any change and kept for 1 hour at most, and a copy that was on its way while a newer one appeared isn't counted as current.
  - Only the source's copy removes cookies (a sign-out there signs out everywhere); a newer copy from a target only updates, so a target can't sign the others out.
  - Targets that never received the login are ignored (their signed-out cookies are their own).
- **Profile identification:** an instance is only matched to a Safari profile when the window in front has the size and position of the window that got focus, so a late focus event (a sleeping extension waking up) can no longer attach it to the wrong profile.

## 1.1.9: picker focus, Floating Pearls, sidebar resizing, profile shortcut

- **Settings window came forward with the picker:** macOS activates Orbit (the default browser) to open a link from another app, which raises all of Orbit's windows. When the settings window is open and Orbit was activated by the link, Orbit now hands the focus back to the app the link came from before showing the picker (which never needs Orbit to be active).
- **Floating Pearls jerked:** the bob was computed in a 60 fps `TimelineView` that re-rendered every glass pearl each frame, and the hover/appear springs animated the per-frame offset too, so pearls jumped when hovered or while appearing; the interactive glass also reacted to the pointer on top of Orbit's own hover scale. Now each pearl has one repeating ease-in-out animation (run by Core Animation, no per-frame redraw), separate from hover and appear, and the pearls use non-interactive glass.
- **Sidebar resizing:** the drag cover lived inside the panel host, whose `contain: layout` made it the containing block for `position: fixed`, so the cover only covered the sidebar; widening the sidebar moved the pointer off it and ended the drag at once. The handle now captures the pointer (the drag follows it anywhere until release, also ending on cancel, lost capture or window blur), straddles the card edge and is twice as wide. The page margin is updated every frame (no 100 ms lag, transition off while dragging), fixed layers newly reached while widening are scanned during the drag, and the sidebar always leaves at least 280 px of the page.
- **Pages under the sidebar, more cases:** fixed layers inside open shadow roots (web components) are found and their roots observed; absolutely positioned 100vw elements are narrowed like in-flow ones; `html{width}` set by a site can't push the page under the sidebar.
- **Profile shortcut opened a new window:** windows were only recognized by the profile button in their toolbar, and minimized windows were never reused. Minimized windows of the profile are now restored instead, and when the toolbar can't be read (full screen, hidden or rearranged toolbar) the profile's extension reports its windows, which are matched against the windows on the current Space. A new window opens only when the profile really has none here.

## 1.1.8: a routed site opened over and over

- **Cause:** a Safari profile's extension instance had been registered under several ids (old entries stayed behind after it got a new one). A rule still pointed at an old "Universität" entry, so the Universität window's own instance saw tum.de pages as belonging to another profile and sent them to "Universität", which opened them in that same window, where they were routed again: an endless loop of new tabs. The helper's loop guard only caught A → B → A with identical ids.
- **Fixes:**
  - Entries left behind by a Safari profile (same name, instance not connected) are merged into the current one when the instance is matched to its profile and at each sync; rules and shared logins follow.
  - The extension doesn't route to an entry of its own Safari profile.
  - The helper refuses routes to the asking profile itself (by Safari name), and a second profile asking to route a URL that was just sent to the same profile.
  - A tab reloading the page it shows (a reload, or Safari restoring tabs at launch) is never routed, so restarting Safari no longer opens restored pages again in another profile.
  - Tabs opened on another profile's request are exempt by URL too (their first navigation can start before the tab id is known).
  - The helper's routing history is locked (it was used from two threads).
- **Sidebar:** which tabs have the sidebar open and which tabs the agent may use were stored by tab id across Safari restarts, when the ids belong to other tabs. They are now kept in session storage (cleared when Safari quits).

## Remaining limitations

- **Profile identity and names:**
  - Safari doesn't provide `SFExtensionProfileKey` for the default profile, so its id is a random id kept in that profile's extension storage.
  - If you clear Safari's extension data for a profile, it appears as a new profile; rename it or forget the old entry in Settings.
  - Names and icons need Accessibility; colors need Full Disk Access (otherwise Orbit's colors). Icons are known once a window of the profile has been seen.
- **Reachability:** a profile is reachable while its extension instance runs. Without Accessibility, a profile with no windows can't be opened by Orbit, and links then open in Safari normally with a notice.
- **Typed URLs:** stopping relies on a race of about 20–30 ms. If the new page commits first, Orbit goes back. Pages that aren't bfcache-eligible are then reloaded rather than restored. Form POSTs to routed URLs are re-opened as plain GET URLs in the target profile.
- **Shared logins:** this is a cookie copy, not a protocol-level session share. A target receives the login only while it's in use, because Safari doesn't name its cookie store otherwise.
  - Device-bound sessions, passkey-only sites, CHIPS-partitioned cookies and sites that invalidate a session used from two places may not work.
  - Sign-out isn't mirrored.
  - A target updates only while its profile runs.
- **Agent:** input is synthesized, cross-origin iframes are read-only, and only the visible tab can be captured. Shell commands run with your user's rights (each one approved).
- **Picker:** Liquid Glass needs macOS 26+; older systems get a material fallback.

## 0.1.0 results (for reference)

- **Real-Safari acceptance (2026-11-14):** Claude 17/17 and ChatGPT 15/15 (one flaky run, then a clean re-run), on the local test site.
  - Covered: accessibility tree, clicks, typing, forms, submit approval, navigation, tab compare with prompt injection ignored, `switch_tab`, tab binding, error handling, password refusal, cancel, tab scope and per-tab sidebar.
- **Bugs fixed then:** link summary in `get_page_text`; label vs input ranking; `frameId:0` delivery; orphaned content scripts; duplicate helpers; Keychain prompt blocking; toolbar toggle per tab; reload notice; chatgpt.com app-shell overlap.
