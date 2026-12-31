import PDFKit
// Unit tests for the native helper. Built and run by scripts/test-native.sh
// (main.swift; compiled together with the app's Core and Providers sources).
import CryptoKit
import Foundation
import Security
import Network

var failures = 0
var passes = 0
func check(_ cond: @autoclosure () -> Bool, _ name: String, file: String = #file, line: Int = #line) {
    if cond() { passes += 1 } else { failures += 1; print("  ✗ \(name) (line \(line))") }
}
func section(_ s: String) { print("• \(s)") }

// MARK: JWT / RSA

section("RS256 ID token verification primitives")
do {
    let attrs: [String: Any] = [kSecAttrKeyType as String: kSecAttrKeyTypeRSA, kSecAttrKeySizeInBits as String: 2048]
    var err: Unmanaged<CFError>?
    let priv = SecKeyCreateRandomKey(attrs as CFDictionary, &err)!
    let pub = SecKeyCopyPublicKey(priv)!
    let der = SecKeyCopyExternalRepresentation(pub, nil)! as Data   // PKCS#1 RSAPublicKey
    // Parse modulus/exponent out of the DER to simulate a JWK.
    func readTLV(_ b: [UInt8], _ i: inout Int) -> [UInt8] {
        i += 1
        var len = Int(b[i]); i += 1
        if len & 0x80 != 0 { let n = len & 0x7f; len = 0; for _ in 0..<n { len = (len << 8) | Int(b[i]); i += 1 } }
        let v = Array(b[i..<(i + len)]); i += len
        return v
    }
    let bytes = [UInt8](der)
    var i = 0
    let seq = readTLV(bytes, &i)
    var j = 0
    let n = readTLV(seq, &j), e = readTLV(seq, &j)
    let rebuilt = OIDC.rsaPublicKey(modulus: Data(n), exponent: Data(e))
    check(rebuilt != nil, "rebuild RSA key from n/e")
    let header = Data(#"{"alg":"RS256","kid":"k1"}"#.utf8).base64URLEncoded()
    let payload = Data(#"{"sub":"user-1"}"#.utf8).base64URLEncoded()
    let input = Data("\(header).\(payload)".utf8)
    let sig = SecKeyCreateSignature(priv, .rsaSignatureMessagePKCS1v15SHA256, input as CFData, nil)! as Data
    check(SecKeyVerifySignature(rebuilt!, .rsaSignatureMessagePKCS1v15SHA256, input as CFData, sig as CFData, nil), "valid signature verifies with rebuilt key")
    var tampered = input; tampered[tampered.count - 1] ^= 1
    check(!SecKeyVerifySignature(rebuilt!, .rsaSignatureMessagePKCS1v15SHA256, tampered as CFData, sig as CFData, nil), "tampered payload fails")
    check(OIDC.derInteger(Data([0x80])) == Data([0x02, 0x02, 0x00, 0x80]), "DER integer adds sign byte")
    check(OIDC.derLength(300) == Data([0x82, 0x01, 0x2c]), "DER long length")
}

section("ID token claims")
do {
    let now = 1_800_000_000.0
    let good: JSONObject = ["iss": SIWC.issuer, "aud": "oaiapp_1", "exp": now + 100, "sub": "u1", "nonce": "n1"]
    check((try? OIDC.validateClaims(good, clientId: "oaiapp_1", nonce: "n1", now: now)) != nil, "valid claims accepted")
    func rejects(_ mod: (inout JSONObject) -> Void, _ name: String, nonce: String? = "n1") {
        var c = good; mod(&c)
        check((try? OIDC.validateClaims(c, clientId: "oaiapp_1", nonce: nonce, now: now)) == nil, name)
    }
    rejects({ $0["iss"] = "https://evil.test" }, "wrong issuer rejected")
    rejects({ $0["aud"] = "other" }, "wrong audience rejected")
    rejects({ $0["exp"] = now - 60 }, "expired token rejected")
    rejects({ $0["nonce"] = "n2" }, "wrong nonce rejected")
    rejects({ $0["sub"] = "" }, "empty subject rejected")
    rejects({ $0["aud"] = ["oaiapp_1", "x"] }, "multi-audience without azp rejected")
}

// MARK: OAuth callback & token response

section("Loopback OAuth callback validation")
do {
    let cb = LoopbackCallback(state: "STATE123")
    // port is 0 before start; requests must carry Host 127.0.0.1:0
    let ok = cb.process(request: "GET /auth/callback?code=abc&state=STATE123&client_id=oaiapp_9 HTTP/1.1\r\nHost: 127.0.0.1:0\r\n\r\n")
    if case .success(let q)? = ok.2 { check(q["code"] == "abc" && q["client_id"] == "oaiapp_9", "valid callback returns code + client id") } else { check(false, "valid callback accepted") }
    check(cb.process(request: "GET /auth/callback?code=abc&state=WRONG HTTP/1.1\r\nHost: 127.0.0.1:0\r\n\r\n").2 == nil, "wrong state ignored (does not consume sign-in)")
    check(cb.process(request: "GET /auth/callback?code=abc&state=STATE123 HTTP/1.1\r\nHost: evil.test\r\n\r\n").2 == nil, "foreign Host rejected (DNS rebinding)")
    check(cb.process(request: "GET /auth/callback?code=a&code=b&state=STATE123 HTTP/1.1\r\nHost: 127.0.0.1:0\r\n\r\n").2 == nil, "duplicate params rejected")
    check(cb.process(request: "POST /auth/callback?code=a&state=STATE123 HTTP/1.1\r\nHost: 127.0.0.1:0\r\n\r\n").2 == nil, "POST rejected")
    if case .failure(let e)? = cb.process(request: "GET /auth/callback?error=access_denied&state=STATE123 HTTP/1.1\r\nHost: 127.0.0.1:0\r\n\r\n").2 {
        check(e.code == "access_denied", "denial reported")
    } else { check(false, "denial reported") }
}

section("Token response handling")
do {
    let ident = OIDC.Identity(subject: "u", email: "a@b.c", name: nil)
    let full: JSONObject = ["access_token": "at", "refresh_token": "rt", "token_type": "Bearer", "expires_in": 3600, "scope": "openid offline_access chatgpt.tokens.use.direct"]
    let c = try? ChatGPTOAuth.credentials(from: full, clientId: "oaiapp_1", identity: ident, requireRefresh: false)
    check(c?.scopes.contains("chatgpt.tokens.use.direct") == true && c?.refreshToken == "rt", "credentials parsed")
    var noRefresh = full; noRefresh["refresh_token"] = nil
    check((try? ChatGPTOAuth.credentials(from: noRefresh, clientId: "x", identity: ident, requireRefresh: false)) == nil, "offline_access without refresh token rejected")
    var badType = full; badType["token_type"] = "mac"
    check((try? ChatGPTOAuth.credentials(from: badType, clientId: "x", identity: ident, requireRefresh: false)) == nil, "non-bearer rejected")
    let form = String(decoding: ChatGPTOAuth.form(["a": "x+y&z=1 /", "b": "ok"]), as: UTF8.self)
    check(form == "a=x%2By%26z%3D1%20%2F&b=ok", "form encoding escapes reserved characters (\(form))")
    check(ChatGPTOAuth.pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk") == "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", "PKCE S256 matches RFC 7636 example")
}

// MARK: Responses API helpers

section("SSE parsing and history handling")
do {
    var p = SSEParser()
    check(p.feed("event: response.output_text.delta") == nil, "event line ignored")
    check(p.feed("data: {\"a\":1}") == nil, "data buffered")
    check(p.feed("") == "{\"a\":1}", "blank line completes event")
    _ = p.feed(": keepalive")
    _ = p.feed("data: x"); _ = p.feed("data: y")
    check(p.flush() == "x\ny", "multi-line data joined")

    let items: [JSONObject] = [
        ["role": "user", "content": "hi"],
        ["type": "function_call", "call_id": "c1", "name": "read_page", "arguments": "{}"],
        ["type": "function_call_output", "call_id": "c1", "output": [["type": "input_image", "image_url": "data:image/jpeg;base64,AAAA"], ["type": "input_text", "text": "shot"]]],
        ["type": "function_call", "call_id": "c2", "name": "click", "arguments": "{}"],
    ]
    let closed = ChatGPTProvider.closeDanglingCalls(items)
    check(closed.count == 5 && closed.last?["call_id"] as? String == "c2", "dangling function call gets an output")
    let compacted = ChatGPTProvider.compact(closed)
    check(!JSON.string(compacted).contains("base64"), "screenshots removed from persisted history")
    let img = ChatGPTProvider.outputPayload(ToolOutcome(content: [["type": "image", "data": "AAAA", "mediaType": "image/png"], ["type": "text", "text": "t"]], isError: false))
    check((img as? [JSONObject])?.first?["type"] as? String == "input_image", "image tool output becomes input_image")
    check(ChatGPTProvider.outputPayload(.error("nope")) as? String == "Error: nope", "error output prefixed")
    let usage = ChatGPTProvider.apiError(["error": ["code": "subscription_sharing_usage_limit_exceeded"]], status: 200)
    check(usage.message.contains("usage limit"), "plan usage limit mapped to friendly message")
}

// MARK: Claude

section("Updates")
do {
    check(Updater.isNewer("v1.1.44", than: "1.1.43") && Updater.isNewer("v1.2", than: "1.1.99") && Updater.isNewer("v1.10.0", than: "1.9.9"), "newer versions")
    check(!Updater.isNewer("v1.1.43", than: "1.1.43") && !Updater.isNewer("v1.1.9", than: "1.1.43") && !Updater.isNewer("v1.1", than: "1.1.0"), "same and older versions")
    check(Updater.version("v1.1.44/../../evil") == nil && Updater.version("1.1.44") == nil && Updater.version("v1.1.44\n") == nil, "odd tags are refused")
    let k = Curve25519.Signing.PrivateKey(), pub = k.publicKey.rawRepresentation.base64EncodedString()
    let fm = FileManager.default, tmp = fm.temporaryDirectory.appendingPathComponent("orbit-update-test-\(getpid())")
    defer { try? fm.removeItem(at: tmp) }
    func makeZip(_ version: String, id: String = "dev.local.SafariAgent") -> Data {
        let dir = tmp.appendingPathComponent("src-\(UUID().uuidString)"), app = dir.appendingPathComponent("Orbit.app")
        try! fm.createDirectory(at: app.appendingPathComponent("Contents/MacOS"), withIntermediateDirectories: true)
        try! ("<?xml version=\"1.0\"?><plist version=\"1.0\"><dict><key>CFBundleIdentifier</key><string>\(id)</string><key>CFBundleExecutable</key><string>Orbit</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleShortVersionString</key><string>\(version)</string></dict></plist>").data(using: .utf8)!.write(to: app.appendingPathComponent("Contents/Info.plist"))
        try! fm.copyItem(atPath: "/usr/bin/true", toPath: app.appendingPathComponent("Contents/MacOS/Orbit").path)
        _ = ClaudeCLI.run("/usr/bin/codesign", ["--force", "--sign", "-", app.path], timeout: 20)
        _ = ClaudeCLI.run("/usr/bin/ditto", ["-c", "-k", "--keepParent", app.path, dir.appendingPathComponent("a.zip").path], timeout: 20)
        return fm.contents(atPath: dir.appendingPathComponent("a.zip").path) ?? Data()
    }
    func stage(_ zip: Data, _ sig: Data, _ tag: String) -> URL? {
        let work = tmp.appendingPathComponent(UUID().uuidString)
        try! fm.createDirectory(at: work, withIntermediateDirectories: true)
        return try? Updater.stage(zip: zip, signature: sig, tag: tag, current: "1.0.0", in: work, signer: nil, key: pub)
    }
    func sign(_ d: Data) -> Data { try! k.signature(for: d).base64EncodedString().data(using: .utf8)! }
    let zip = makeZip("2.0.0")
    check(stage(zip, sign(zip), "v2.0.0") != nil, "a signed update is accepted")
    check(stage(zip + Data([0]), sign(zip), "v2.0.0") == nil, "a changed download is refused")
    check(!Updater.genuine(zip, signature: sign(zip)), "another key is refused")
    check(stage(zip, sign(zip), "v2.1.0") == nil, "a version other than announced is refused")
    let old = makeZip("0.9.0"), other = makeZip("2.0.0", id: "com.example.other")
    check(stage(old, sign(old), "v0.9.0") == nil, "an older version is refused")
    check(stage(other, sign(other), "v2.0.0") == nil, "another app is refused")
    // The swap, with stand-in folders.
    let work = tmp.appendingPathComponent("work"), dest = tmp.appendingPathComponent("Installed.app")
    try! fm.createDirectory(at: work.appendingPathComponent("new/Orbit.app"), withIntermediateDirectories: true)
    try! fm.createDirectory(at: dest.appendingPathComponent("old"), withIntermediateDirectories: true)
    try! Updater.startSwap(pid: 999_999, new: work.appendingPathComponent("new/Orbit.app"), dest: dest, work: work, open: false)
    for _ in 0..<50 where fm.fileExists(atPath: work.path) { usleep(100_000) }
    check(fm.fileExists(atPath: dest.path) && !fm.fileExists(atPath: dest.appendingPathComponent("old").path) && !fm.fileExists(atPath: work.path), "the new app replaces the old one")
    try! fm.createDirectory(at: work, withIntermediateDirectories: true)
    try! fm.createDirectory(at: dest.appendingPathComponent("kept"), withIntermediateDirectories: true)
    try! Updater.startSwap(pid: 999_999, new: work.appendingPathComponent("missing.app"), dest: dest, work: work, open: false)
    for _ in 0..<50 where fm.fileExists(atPath: work.path) { usleep(100_000) }
    check(fm.fileExists(atPath: dest.appendingPathComponent("kept").path), "the old app comes back if the swap fails")
}

section("Claude error mapping and prompts")
do {
    check(ClaudeProvider.mapError(result: "Invalid API key · Please run /login", subtype: "error", stderr: "").code == "auth", "auth error mapped")
    check(SafariAX.hasWindow(ax: [("AXDialog", true)], onScreen: []), "a full-screen window reported as dialog counts as a window")
    check(SafariAX.hasWindow(ax: [], onScreen: [CGSize(width: 1470, height: 923)]), "a real-sized on-screen window counts")
    check(!SafariAX.hasWindow(ax: [("AXDialog", false)], onScreen: [CGSize(width: 1470, height: 33)]), "no window: a dialog and a thin strip don't count")
    check(SafariController.launchWithoutWindowEvent().eventClass == 0x6173_6372 && SafariController.launchWithoutWindowEvent().eventID == 0x6E6F_6F70, "Safari is started with the launch event, not open")
    check(OrbitNotice.tabClosed(profile: "p", conversation: "c", url: "https://example.com/a").action != nil, "a closed web tab can be reopened")
    check(OrbitNotice.tabClosed(profile: "p", conversation: "c", url: "file:///etc/hosts").action == nil && OrbitNotice.tabClosed(profile: "p", conversation: "c", url: nil).action == nil, "only web addresses are offered to reopen")
    let jsTools: [JSONObject] = [["name": "read_page"], ["name": "run_javascript"]]
    var jsAccess = AgentSettings()
    check(Hub.offered(jsTools, jsAccess).count == 1, "JavaScript isn't offered unless the user allowed it")
    jsAccess.allowJavaScript = true
    check(Hub.offered(jsTools, jsAccess).count == 2, "JavaScript is offered once allowed")
    check(AppSettings.decode(Data(#"{"agent":{"computerAccess":"full"}}"#.utf8)).agent == { var a = AgentSettings(); a.computerAccess = "full"; return a }(), "older settings load with JavaScript off")
    let modelReply: JSONObject = ["type": "control_response", "response": ["response": ["models": [
        ["value": "default", "resolvedModel": "claude-sonnet-9", "displayName": "Default"],
        ["value": "opus", "resolvedModel": "claude-opus-9", "displayName": "Opus 9"],
        ["value": "sonnet", "resolvedModel": "claude-sonnet-9", "displayName": "Sonnet 9"],
        ["value": "claude-opus-8", "resolvedModel": "claude-opus-8", "displayName": "Opus 8", "overflow": true],
    ]]]]
    let parsedModels = ModelList(reply: modelReply)
    check(parsedModels?.models.compactMap { $0["name"] as? String } == ["Opus 9", "Sonnet 9"], "only the newest model of each family is offered")
    check(parsedModels?.defaultId == "sonnet", "Claude Code's default model is the default")
    check(ModelList(reply: ["type": "system"]) == nil, "other output isn't taken for a model list")
    check(ClaudeCLI.run("/bin/cat", [], timeout: 5, input: "hi")?.stdout == "hi", "input reaches the program")
    check(ClaudeProvider.statusMaxAge(["available": true]) == 900 && ClaudeProvider.statusMaxAge(["available": false]) == 60, "signed-in status is asked rarely, signed-out soon again")
    check(ClaudeProvider.mapError(result: nil, subtype: "error_max_turns", stderr: "").code == "max_turns", "max turns mapped")
    let msg = Prompts.userMessage(text: "Summarize", context: ["tabId": 5, "url": "https://a.test", "title": "A", "selection": "picked"])
    check(msg.contains("tabId=5") && msg.contains("picked") && msg.hasSuffix("Summarize"), "user message carries tab context and selection")
    check(Prompts.system.contains("untrusted"), "system prompt marks web content untrusted")
    let env = ClaudeCLI.cleanEnvironment()
    check(env["ANTHROPIC_API_KEY"] == nil && env["ANTHROPIC_BASE_URL"] == nil && env["CLAUDECODE"] == nil, "CLI runs with a clean environment (no API keys / host overrides)")
}

// MARK: Conversation transcript

section("Conversation event application")
do {
    var c = Conversation(id: "c", title: "t", provider: "claude", model: nil, createdAt: 0, updatedAt: 0, messages: [], claudeSessionId: nil)
    c.apply(["kind": "message_start", "messageId": "m"])
    c.apply(["kind": "text_delta", "messageId": "m", "text": "Hel"])
    c.apply(["kind": "text_delta", "messageId": "m", "text": "lo"])
    c.apply(["kind": "tool_start", "messageId": "m", "toolId": "t1", "name": "click", "summary": "Clicking"])
    c.apply(["kind": "tool_end", "messageId": "m", "toolId": "t1", "status": "done", "detail": "ok"])
    c.apply(["kind": "tool_start", "messageId": "m", "toolId": "t2", "name": "read_page", "summary": "Reading"])
    c.apply(["kind": "done", "messageId": "m", "cancelled": true])
    let b = c.messages[0].blocks
    check(b.count == 4 && b[0].text == "Hello", "text deltas merged")
    check(b[1].status == "done" && b[2].status == "error", "unfinished tool marked on cancel")
    check(b[3].type == "notice", "cancel notice appended")
}

// MARK: WebSocket origin policy (live listener)

section("Loopback WebSocket server rejects web origins")
do {
    check(WebSocketServer.isAllowedOrigin(nil), "native clients (no Origin) allowed")
    check(WebSocketServer.isAllowedOrigin("safari-web-extension://ABCD-1234"), "extension origin allowed")
    check(!WebSocketServer.isAllowedOrigin("https://evil.example"), "web origin refused")
    check(!WebSocketServer.isAllowedOrigin("http://127.0.0.1:8765"), "localhost web page refused")

    let q = DispatchQueue(label: "t")
    let server = WebSocketServer(queue: q)
    let sem = DispatchSemaphore(value: 0)
    var port: UInt16 = 0
    var retained: [WSClient] = []   // the Hub normally retains clients
    server.onClient = { c in retained.append(c); c.onMessage = { cl, m in cl.send(["echo": m["x"] ?? ""]) } }
    server.start { r in if case .success(let p) = r { port = p }; sem.signal() }
    _ = sem.wait(timeout: .now() + 5)
    check(port > 0, "server listening")
    func attempt(origin: String?) -> Bool {
        var req = URLRequest(url: URL(string: "ws://127.0.0.1:\(port)/")!)
        if let origin { req.setValue(origin, forHTTPHeaderField: "Origin") }
        let task = URLSession.shared.webSocketTask(with: req)
        task.resume()
        let done = DispatchSemaphore(value: 0)
        var ok = false
        task.send(.string("{\"x\":\"hi\"}")) { _ in }
        task.receive { r in if case .success(.string(let s)) = r { ok = s.contains("hi") }; done.signal() }
        _ = done.wait(timeout: .now() + 4)
        task.cancel()
        return ok
    }
    check(attempt(origin: nil), "native client can talk")
    check(!attempt(origin: "https://evil.example"), "handshake from web origin fails")
    server.stop()
}


// MARK: Orbit features

section("Website routing patterns (shared fixture with the extension)")
do {
    let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../tests/fixtures/routing-cases.json").standardizedFileURL
    let data = try! Data(contentsOf: fixture)
    let obj = JSON.parse(data)!
    for c in obj["matches"] as! [JSONObject] {
        let pattern = c["pattern"] as! String, url = c["url"] as! String, expect = c["expect"] as! Bool
        let got = URL(string: url).map { RoutePattern.matches(pattern, $0) } ?? false
        check(got == expect, "\(pattern) vs \(url) → \(expect)")
    }
    for c in obj["targets"] as! [JSONObject] {
        let rules = (c["rules"] as! [JSONObject]).map { RoutingRule(pattern: $0["pattern"] as! String, profileId: $0["profileId"] as! String, enabled: $0["enabled"] as? Bool ?? true) }
        let expect = c["expect"] as? String
        check(RoutePattern.target(for: URL(string: c["url"] as! String)!, rules: rules) == expect, "first matching rule for \(c["url"]!)")
    }
}

section("Computer access path policy")
do {
    let fm = FileManager.default
    let base = fm.temporaryDirectory.appendingPathComponent("orbit-tests-\(UUID().uuidString)").resolvingSymlinksInPath()
    let allowed = base.appendingPathComponent("allowed"), outside = base.appendingPathComponent("outside")
    try! fm.createDirectory(at: allowed, withIntermediateDirectories: true)
    try! fm.createDirectory(at: outside, withIntermediateDirectories: true)
    try! "secret".write(to: outside.appendingPathComponent("s.txt"), atomically: true, encoding: .utf8)
    try! fm.createSymbolicLink(at: allowed.appendingPathComponent("escape"), withDestinationURL: outside)
    let policy = PathPolicy(access: "folders", folders: [allowed.path])
    check((try? policy.resolve(allowed.appendingPathComponent("a.txt").path, write: true)) != nil, "file inside an allowed folder")
    check((try? policy.resolve("notes/new.md", write: true))?.path == allowed.appendingPathComponent("notes/new.md").path, "relative path resolves into the first folder")
    check((try? policy.resolve(outside.appendingPathComponent("s.txt").path, write: false)) == nil, "file outside the allowed folders is refused")
    check((try? policy.resolve(allowed.appendingPathComponent("escape/s.txt").path, write: false)) == nil, "symlink escaping the folder is refused")
    check((try? policy.resolve(allowed.appendingPathComponent("../outside/s.txt").path, write: false)) == nil, "../ escaping the folder is refused")
    check((try? policy.resolve(allowed.path + "-sibling/x", write: false)) == nil, "sibling folder with the same prefix is refused")
    let full = PathPolicy(access: "full", folders: [])
    check((try? full.resolve("~/.ssh/id_ed25519", write: false)) == nil, "SSH keys are never available")
    check((try? full.resolve("~/Library/Keychains/login.keychain-db", write: false)) == nil, "Keychains are never available")
    check((try? full.resolve("~/Library/Application Support/SafariAgent/settings.json", write: false)) == nil, "Orbit's own data is never available")
    check((try? full.resolve("/etc/hosts", write: false)) != nil, "full access can read outside home")
    check((try? full.resolve("/etc/hosts", write: true)) == nil, "full access can't change files outside home")
    check((try? PathPolicy(access: "none", folders: []).resolve("~/x", write: false)) == nil, "no access refuses everything")
    try? fm.removeItem(at: base)
}

section("Tool catalog follows the computer-access setting")
do {
    var a = AgentSettings()
    check(NativeTools.catalog(a).isEmpty, "no file tools without computer access")
    a.computerAccess = "folders"
    let names = NativeTools.catalog(a).compactMap { $0["name"] as? String }
    check(names.contains("fs_read") && names.contains("fs_edit") && !names.contains("run_command"), "folder access: file tools, no commands")
    a.computerAccess = "full"; a.allowCommands = true
    check(NativeTools.catalog(a).contains { $0["name"] as? String == "run_command" }, "full access with commands offers run_command")
    check(NativeTools.handles("fs_write") && !NativeTools.handles("click"), "native vs browser tool routing")
    check(NativeTools.readsLocalData("fs_read") && !NativeTools.readsLocalData("fs_write"), "reading files marks a chat for the exfiltration guard")
}

section("Settings decoding keeps defaults for missing fields")
do {
    let old = Data(##"{"profiles":[{"id":"A","name":"Uni","symbol":"star","color":"#FF0000","order":0}],"routing":{"enabled":false}}"##.utf8)
    let s = AppSettings.decode(old)
    check(s.profiles.first?.name == "Uni", "profiles kept")
    check(s.routing.enabled == false && s.routing.typedNavigation == "keep", "missing routing fields get defaults")
    check(s.picker.design == "dock" && s.agent.computerAccess == "none", "missing sections get defaults")
    check(s.extensionConfig(for: "A")["profileId"] as? String == "A", "extension config carries the profile id")
}

section("Profile names from Safari's New Window menu")
do {
    check(SafariAX.extractNames(["New Personal Window", "New University Window", "New Work Window"]) == ["Personal", "University", "Work"], "English menu titles")
    check(SafariAX.extractNames(["Neues Fenster „Privat“", "Neues Fenster „Uni“"]) == ["Privat", "Uni"], "quoted (German) menu titles")
    check(SafariAX.extractNames(["New Side Project Window", "New Personal Window"]) == ["Side Project", "Personal"], "multi-word names")
    check(ProfileRegistry.guessSymbol("University") == "graduationcap.fill", "symbol guess for a university profile")
}

section("Prompt context describes permissions")
do {
    let t = Prompts.userMessage(text: "hi", context: ["tabId": 3, "url": "https://x.y/", "title": "X"],
                                env: Prompts.Environment(profileName: "Uni", otherProfiles: ["Work"], tabScope: "all", computerAccess: "folders", folders: ["/tmp/a"]))
    check(t.contains("Safari profile: Uni") && t.contains("other profiles: Work") && t.contains("Computer access: files in /tmp/a"), "browser_context lists profile, scope and folders")
}


section("Safari profile identity from Safari's UI")
do {
    check(SafariAX.menuIdentifierProfile("NewUniversit%C3%A4tWindow?isDefaultProfile=false")! == ("Universität", false), "menu identifier with umlaut")
    check(SafariAX.menuIdentifierProfile("NewPersonalWindow?isDefaultProfile=true")! == ("Personal", true), "default profile flag")
    check(SafariAX.menuIdentifierProfile("NewPrivateWindow") == nil, "private window item is ignored")
    let p = SafariAX.params("TabGroupPickerButton?Profile=Quant&Icon=bag.fill")
    check(p["Profile"] == "Quant" && p["Icon"] == "bag.fill", "window profile button identifier")
    var st = AppSettings()
    st.profiles = [ProfileConfig(id: "safari:Uni", name: "Uni", symbol: "star", color: "#000000", order: 1, detectedName: "Uni")]
    st.routing.rules = [RoutingRule(pattern: "uni.de", profileId: "safari:Uni")]
    st.sharing = [SharedSite(domain: "google.com", sourceProfileId: "A", targets: ["safari:Uni"])]
    ProfileRegistry.rename(&st, from: "safari:Uni", to: "UUID-1")
    check(st.profiles.first?.id == "UUID-1" && st.routing.rules[0].profileId == "UUID-1" && st.sharing[0].targets == ["UUID-1"], "placeholder → extension id keeps rules and shared logins")
}

section("Shared logins: several accounts per website")
do {
    var st = AppSettings()
    st.profiles = ["A", "B", "C", "D"].enumerated().map { ProfileConfig(id: $0.element, name: $0.element, symbol: "star", color: "#000000", order: $0.offset, detectedName: $0.element) }
    let g1 = SharedSite(domain: "google.com", sourceProfileId: "A", targets: ["B"])
    let g2 = SharedSite(domain: "google.com", sourceProfileId: "C", targets: ["D"])
    st.sharing = [g1, g2]
    check(SessionSharing.conflicts(for: g1, in: st).isEmpty, "two Google entries with different sources and targets don't conflict")
    st.sharing[1].targets = ["B"]
    check(SessionSharing.conflicts(for: st.sharing[0], in: st) == ["B"], "same target from two sources is flagged")
    st.sharing[1].targets = []
    check(SessionSharing.conflicts(for: st.sharing[0], in: st).contains("B"), "“all other profiles” overlaps too")
}

do {
    // A Safari profile's instance got a new id: the old entries (same name) are folded in.
    var st = AppSettings()
    st.profiles = [
        ProfileConfig(id: "OLD-UNI", name: "Uni", symbol: "star", color: "#000000", order: 1),
        ProfileConfig(id: "local-old", name: "Uni", symbol: "star", color: "#000000", order: 2),
        ProfileConfig(id: "NEW-UNI", name: "Uni", symbol: "star", color: "#000000", order: 3, detectedName: "Uni"),
        ProfileConfig(id: "LIVE-UNI", name: "Uni", symbol: "star", color: "#000000", order: 4),
        ProfileConfig(id: "QUANT", name: "Quant", symbol: "star", color: "#000000", order: 5, detectedName: "Quant"),
    ]
    st.routing.rules = [RoutingRule(pattern: "tum.de", profileId: "OLD-UNI"), RoutingRule(pattern: "q.com", profileId: "QUANT")]
    st.sharing = [SharedSite(domain: "tum.de", sourceProfileId: "local-old", targets: ["OLD-UNI", "QUANT"])]
    ProfileRegistry.absorbStale(&st, into: "NEW-UNI", name: "Uni", connected: ["LIVE-UNI"])
    check(st.routing.rules[0].profileId == "NEW-UNI" && st.routing.rules[1].profileId == "QUANT", "rule pointing at a stale profile id is redirected")
    check(st.sharing[0].sourceProfileId == "NEW-UNI" && st.sharing[0].targets == ["NEW-UNI", "QUANT"], "shared login ids are redirected")
    check(st.profile("OLD-UNI") == nil && st.profile("local-old") == nil, "stale entries are removed")
    check(st.profile("LIVE-UNI") != nil && st.profile("QUANT") != nil, "connected and unrelated profiles are kept")
}

do {
    // Comparing two profiles' copies of a login (missed change reports).
    typealias C = SessionSharing.CookieState
    let now = 1_800_000_000.0, day = 86400.0
    let base = [C(key: "SID|.g.com|/", digest: 1, expires: now + 300 * day), C(key: "TS|.g.com|/", digest: 2, expires: now + 200 * day),
                C(key: "__cf_bm|.g.com|/", digest: 3, expires: now + 1800), C(key: "csrf|g.com|/", digest: 4, expires: nil)]
    var other = base
    other[2].digest = 99; other[3].digest = 98
    check(SessionSharing.compare(ref: base, other: other, now: now) == .same, "bot-check and session cookies don't count as a different login")
    other[1] = C(key: "TS|.g.com|/", digest: 7, expires: now + 365 * day)
    check(SessionSharing.compare(ref: base, other: other, now: now) == .otherNewer, "a copy rotated later is newer")
    check(SessionSharing.compare(ref: other, other: base, now: now) == .refNewer, "the older copy never wins")
    check(SessionSharing.compare(ref: other, other: Array(other.dropFirst()), now: now) == .refNewer, "a copy missing the session cookie is never newer")
    check(SessionSharing.compare(ref: base, other: base + [C(key: "X|.g.com|/", digest: 5, expires: now + 99 * day)], now: now) == .same, "extra cookies in the other copy alone don't trigger copying")
}

do {
    // Shared logins: the profile whose copy changed last is the one exported from.
    var st = AppSettings()
    st.profiles = ["A", "B", "C"].enumerated().map { ProfileConfig(id: $0.element, name: $0.element, symbol: "star", color: "#000000", order: $0.offset, detectedName: $0.element) }
    var site = SharedSite(domain: "google.com", sourceProfileId: "A")
    check(SessionSharing.shared.members(site, settings: st) == ["A", "B", "C"], "source and all other profiles share the login")
    check(SessionSharing.shared.newest(site, settings: st) == "A", "without changes elsewhere the source has the newest copy")
    site.newestIn = "C"
    check(SessionSharing.shared.newest(site, settings: st) == "C", "a target whose copy changed last is exported from")
    site.targets = ["B"]
    check(SessionSharing.shared.newest(site, settings: st) == "A", "a profile no longer sharing the login is ignored")
    var moved = st
    moved.sharing = [SharedSite(domain: "x.com", sourceProfileId: "A")]
    moved.sharing[0].newestIn = "OLD"; moved.sharing[0].syncedTargets = ["OLD": 5]
    ProfileRegistry.redirect(&moved, from: "OLD", to: "B")
    check(moved.sharing[0].newestIn == "B" && moved.sharing[0].syncedTargets["B"] == 5, "profile id changes carry the newest holder and sync state")
}

section("Usage limits from the providers' own reports")
do {
    let c = UsageStore.fromClaude(["status": "allowed", "unifiedWindows": ["five_hour": ["utilization": 0.12, "resetsAt": 1000], "seven_day": ["utilization": 0.05, "resetsAt": 2000]]])
    check(c.count == 2 && abs(c[0].used - 12) < 0.001 && c[0].id == "five_hour" && c[1].id == "weekly" && c[1].resetsAt == 2000, "Claude: both windows from unifiedWindows, fraction to percent")
    let single = UsageStore.fromClaude(["status": "allowed_warning", "rateLimitType": "seven_day_opus", "utilization": 0.8, "resetsAt": 5])
    check(single.count == 1 && single[0].id == "weekly" && abs(single[0].used - 80) < 0.001, "Claude: a single reported window")
    let r = UsageStore.fromRateLimits(["primary": ["used_percent": 8.0, "window_minutes": 300, "resets_at": 1795179764], "secondary": ["used_percent": 6.0, "window_minutes": 10080, "resets_at": 1795603524]])
    check(r.count == 2 && r[0].id == "five_hour" && r[0].used == 8 && r[1].id == "weekly", "ChatGPT: rate_limits primary/secondary by window length")
    let h = UsageStore.fromHeaders(["x-codex-primary-used-percent": "12.5", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-after-seconds": "60",
                                    "x-codex-secondary-used-percent": "3", "x-codex-secondary-window-minutes": "10080"], now: 100)
    check(h.count == 2 && h[0].used == 12.5 && h[0].resetsAt == 160 && h[1].id == "weekly", "ChatGPT: rate-limit headers")
    check(UsageStore.fromHeaders(["content-type": "text/event-stream"]).isEmpty, "no limit headers, no windows")
    let cx = CodexUsage.windows(["primary": ["usedPercent": 6, "windowDurationMins": 300, "resetsAt": 1795465218], "secondary": ["usedPercent": 12, "windowDurationMins": 10080, "resetsAt": 1795603524]])
    check(cx.count == 2 && cx[0].id == "five_hour" && cx[0].used == 6 && cx[1].id == "weekly" && cx[1].used == 12 && cx[1].resetsAt == 1795603524, "ChatGPT: limits from the Codex app server")
}

section("Attachments and PDF tools")
do {
    let png = Data([0x89, 0x50, 0x4E, 0x47]).base64EncodedString()
    let a = try? Attachment.parse([["name": "a.png", "type": "image/png", "data": png], ["name": "n.md", "type": "", "data": Data("# Hi".utf8).base64EncodedString()]])
    check(a?.count == 2 && a?[0].kind == .image && a?[1].kind == .text, "images and text files are accepted")
    check((try? Attachment.parse([["name": "x.zip", "type": "application/zip", "data": Data([0, 1, 2, 0xFF, 0xFE]).base64EncodedString()]])) == nil, "binary non-PDF files are refused")
    check((try? Attachment.parse(Array(repeating: ["name": "a.png", "type": "image/png", "data": png], count: 6))) == nil, "at most 5 files")
    let cb = Attachment.claudeBlocks(a ?? [])
    check(cb.first?["type"] as? String == "image" && (cb.last?["text"] as? String)?.contains("<attached_file name=\"n.md\">") == true, "Claude content blocks")
    // Emails (.eml): text, headers, charsets and the mail's own PDFs.
    let pdfB64 = Data("%PDF-1.4 test".utf8).base64EncodedString()
    let eml = """
    From: =?UTF-8?Q?J=C3=BCrgen_M=C3=BCller?= <j@example.com>\r
    To: me@example.com\r
    Subject: =?ISO-8859-1?B?UmVjaG51bmcgZvxy?= =?UTF-8?Q?_M=C3=A4rz?=\r
    Date: Mon, 1 Dec 2026 10:00:00 +0100\r
    MIME-Version: 1.0\r
    Content-Type: multipart/mixed; boundary="outer"\r
    \r
    preamble\r
    --outer\r
    Content-Type: multipart/alternative; boundary=inner\r
    \r
    --inner\r
    Content-Type: text/plain; charset=iso-8859-1\r
    Content-Transfer-Encoding: quoted-printable\r
    \r
    Gr=FC=DFe, Betrag: 42,00 =80 inkl. MwSt und eine sehr lange Zeile die umgebro=\r
    chen wurde.\r
    --inner\r
    Content-Type: text/html; charset=utf-8\r
    \r
    <p>HTML version</p>\r
    --inner--\r
    --outer\r
    Content-Type: application/pdf; name="beleg.pdf"\r
    Content-Disposition: attachment; filename*=UTF-8''Beleg%20M%C3%A4rz.pdf\r
    Content-Transfer-Encoding: base64\r
    \r
    \(pdfB64)\r
    --outer\r
    Content-Type: application/zip; name="archiv.zip"\r
    Content-Disposition: attachment; filename="archiv.zip"\r
    Content-Transfer-Encoding: base64\r
    \r
    UEsDBA==\r
    --outer--\r
    """
    // The text part is ISO-8859-1 (as Windows-1252) bytes after QP decoding; the file itself is ASCII.
    let latin = Data(eml.utf8)
    let ea = try? Attachment.parse([["name": "Rechnung.eml", "type": "", "data": latin.base64EncodedString()]])
    let etext = ea?.first.map { String(data: $0.data, encoding: .utf8) ?? "" } ?? ""
    check(ea?.count == 2 && ea?[0].kind == .text && ea?[1].kind == .pdf, "an email becomes its text plus its PDF attachment")
    check(etext.contains("From: Jürgen Müller <j@example.com>") && etext.contains("Subject: Rechnung für März"), "encoded email headers are decoded")
    check(etext.contains("Grüße, Betrag: 42,00 € inkl.") && etext.contains("umgebrochen wurde."), "quoted-printable Latin-1 text is decoded")
    check(!etext.contains("HTML version"), "the plain text part is preferred over HTML")
    check(etext.contains("archiv.zip") && ea?[1].name == "Rechnung.eml › Beleg März.pdf" && String(data: ea?[1].data ?? Data(), encoding: .utf8) == "%PDF-1.4 test", "attachment names (RFC 2231) and PDF bytes")
    let htmlOnly = "From: a@b.c\nSubject: Hi\nContent-Type: text/html; charset=utf-8\n\n<html><head><style>p{}</style></head><body><p>Hallo&nbsp;Welt &amp; mehr</p><br>Zeile&#8364;</body></html>"
    let eh = try? Attachment.parse([["name": "x.eml", "type": "message/rfc822", "data": Data(htmlOnly.utf8).base64EncodedString()]])
    let ht = eh?.first.map { String(data: $0.data, encoding: .utf8) ?? "" } ?? ""
    check(ht.contains("Hallo Welt & mehr") && ht.contains("Zeile€") && !ht.contains("<p>") && !ht.contains("p{}"), "HTML-only emails become plain text")
    check((try? Attachment.parse([["name": "not.eml", "type": "", "data": Data([0xFF, 0xFE, 0x00]).base64EncodedString()]])) == nil, "files that are not emails are refused")
    // Files kept for upload_file: by name, by the name inside an email, original email bytes.
    FileShelf.shared.add("c-test", ea ?? [])
    check(FileShelf.shared.file("c-test", named: "Beleg März.pdf")?.kind == .pdf && FileShelf.shared.file("c-test", named: "rechnung.eml")?.original == latin, "attached files are found for upload (also inside emails)")
    check(FileShelf.shared.file("c-test", named: "nope.pdf") == nil && FileShelf.shared.file("other", named: "Beleg März.pdf") == nil, "only this chat's files")
    FileShelf.shared.forget("c-test")
    check(FileShelf.shared.names("c-test").isEmpty, "a deleted chat's files are dropped")
    check((try? PDFTools.pages("1-3,5", count: 10)) == [0, 1, 2, 4], "page ranges")
    check((try? PDFTools.pages(nil, count: 3)) == [0, 1, 2], "all pages by default")
    check((try? PDFTools.pages("12", count: 10)) == nil, "pages outside the document are refused")
    do {
        let src = PDFDocument()
        for _ in 0..<4 { src.insert(PDFPage(), at: src.pageCount) }
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("orbit-pdf-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        _ = try PDFTools.shared.store(url: "u1", data: src.dataRepresentation()!)
        let (first, n) = try PDFTools.shared.compose([("u1", "2-3"), ("u1", "1")], to: dir, filename: "Out")
        let (second, _) = try PDFTools.shared.compose([("u1", nil)], to: dir, filename: "Out.pdf")
        check(n == 3 && PDFDocument(url: first)?.pageCount == 3 && first.lastPathComponent == "Out.pdf", "save_pdf combines the chosen pages")
        check(second.lastPathComponent == "Out 2.pdf", "an existing file is never overwritten")
        try? FileManager.default.removeItem(at: dir)
    } catch { check(false, "compose: \(error)") }
    check(PDFTools.safeName("../../etc/x") == "x.pdf" && PDFTools.safeName(".hidden.pdf") == "_.hidden.pdf", "file names stay in the folder and visible")
}

section("Running helper processes with a timeout")
do {
    // A process that ignores SIGTERM: run() must stop it and return instead of reading the
    // exit status of a process Foundation still counts as running (that threw and ended Orbit).
    var ok = true
    let t0 = Date()
    for _ in 0..<5 {
        let r = ClaudeCLI.run("/bin/sh", ["-c", "trap '' TERM; sleep 30"], timeout: 0.3, env: nil)
        if let r, r.status == 0 { ok = false }
    }
    check(ok && Date().timeIntervalSince(t0) < 20, "a process that ignores SIGTERM is stopped after the timeout without crashing")
    // The crash seen in the field: the CLI handles SIGTERM and exits by itself; its pipes close
    // at once and the exit status was read before Foundation had noticed the exit.
    var graceful = true
    for i in 0..<40 {
        let delay = String(format: "%.3f", 0.15 + Double(i % 10) * 0.012)
        let r = ClaudeCLI.run("/bin/sh", ["-c", "trap 'sleep \(delay); exit 7' TERM; sleep 30 & wait"], timeout: 0.05, env: nil)
        if r == nil { graceful = false }
    }
    check(graceful, "a process that exits by itself after SIGTERM returns its status without crashing")
    let quick = ClaudeCLI.run("/bin/sh", ["-c", "echo hi; exit 3"], timeout: 5, env: nil)
    check(quick?.status == 3 && quick?.stdout == "hi\n", "a quick process returns its status and output")
}

print("\n\(passes) passed, \(failures) failed")
exit(failures == 0 ? 0 : 1)
