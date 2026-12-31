import AppKit
import CryptoKit
import Foundation
import Security

/// Gets new versions of Orbit from its GitHub releases.
///
/// A download is only installed if its Ed25519 signature matches the key below. Releases
/// carry no developer certificate; if this copy of Orbit is signed with one, the update is
/// signed with the same one here, so macOS keeps Orbit's permissions and keychain access.
final class Updater: ObservableObject {
    static let shared = Updater()
    static let publicKey = "OC/iKMVMpJLIFvE3f0CpzI27Q8n971jE1+hPKs/tOTc="
    static let repository = "johstn8/orbit"
    static let currentVersion = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0"

    enum Phase: String { case idle, checking, updating }
    struct State: Equatable {
        var phase = Phase.idle
        /// The newer version on GitHub, if there is one.
        var available: String?
        var dismissed: String?
        var error: String?
        var checked: Date?
    }

    private let lock = NSLock()
    private var _state = State(dismissed: UserDefaults.standard.string(forKey: "dismissedUpdate"))
    private let queue = DispatchQueue(label: "dev.local.SafariAgent.updater")
    private var timer: Timer?
    var onChange: (() -> Void)?

    var state: State { lock.withLock { _state } }
    private func change(_ f: (inout State) -> Void) {
        lock.withLock { f(&_state) }
        DispatchQueue.main.async { self.objectWillChange.send() }
        onChange?()
    }

    func json() -> JSONObject {
        let s = state
        var o: JSONObject = ["current": Self.currentVersion, "phase": s.phase.rawValue, "dismissed": s.available != nil && s.available == s.dismissed]
        if let v = s.available { o["available"] = v }
        if let e = s.error { o["error"] = e }
        if let d = s.checked { o["checkedAt"] = d.timeIntervalSince1970 * 1000 }
        return o
    }

    /// Looks shortly after Orbit starts and then every hour.
    func start() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 15) { self.check(quiet: true) }
        let t = Timer(timeInterval: 3600, repeats: true) { _ in self.check(quiet: true) }
        t.tolerance = 600
        RunLoop.main.add(t, forMode: .common)
        timer = t
    }

    /// Hides the sidebar's button for this version; Settings keeps offering it.
    func dismiss() {
        guard let v = state.available else { return }
        UserDefaults.standard.set(v, forKey: "dismissedUpdate")
        change { $0.dismissed = v }
    }

    private func begin(_ phase: Phase) -> Bool {
        let ok = lock.withLock { () -> Bool in
            guard _state.phase == .idle else { return false }
            _state.phase = phase
            if phase == .updating { _state.error = nil }
            return true
        }
        if ok { change { _ in } }
        return ok
    }

    func check(quiet: Bool = false, done: (() -> Void)? = nil) {
        guard begin(.checking) else { done?(); return }
        queue.async {
            do {
                let tag = try Self.latestTag()
                self.change {
                    $0.available = tag.flatMap { Self.isNewer($0, than: Self.currentVersion) ? Self.version($0) : nil }
                    $0.checked = Date(); $0.error = nil; $0.phase = .idle
                }
            } catch {
                self.change { $0.phase = .idle; if !quiet { $0.error = Self.message(error) } }
            }
            done?()
        }
    }

    /// Downloads and checks the update, then restarts Orbit with it.
    func install(done: @escaping (AgentError?) -> Void) {
        guard begin(.updating) else { return done(AgentError("busy", "Orbit is already checking or updating. Try again in a moment.")) }
        queue.async {
            do {
                guard let tag = try Self.latestTag(), Self.isNewer(tag, than: Self.currentVersion) else { throw AgentError("no_update", "Orbit is up to date.") }
                let dest = Bundle.main.bundleURL
                guard dest.pathExtension == "app", !dest.path.contains("/AppTranslocation/"), FileManager.default.isWritableFile(atPath: dest.deletingLastPathComponent().path) else {
                    throw AgentError("not_writable", "Orbit can't replace itself where it is. Move it to the Applications folder and open it again.")
                }
                let base = "https://github.com/\(Self.repository)/releases/download/\(tag)/"
                let sig = try Self.get(base + "Orbit.zip.sig", limit: 1000)
                let zip = try Self.get(base + "Orbit.zip", limit: 200_000_000)
                let work = try FileManager.default.url(for: .itemReplacementDirectory, in: .userDomainMask, appropriateFor: dest, create: true)
                do {
                    let app = try Self.stage(zip: zip, signature: sig, tag: tag, current: Self.currentVersion, in: work, signer: try Self.ownSigner())
                    try Self.startSwap(pid: getpid(), new: app, dest: dest, work: work, open: true)
                } catch {
                    try? FileManager.default.removeItem(at: work)
                    throw error
                }
                done(nil)
                // Leaves the marker that keeps Safari's extension from starting Orbit meanwhile;
                // the new version removes it when it starts.
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { AppDelegate.shared?.quitByUser(nil) }
            } catch {
                let m = Self.message(error)
                self.change { $0.phase = .idle; $0.error = m }
                done(AgentError("update_failed", m))
            }
        }
    }

    // MARK: steps

    static func message(_ e: Error) -> String { (e as? AgentError)?.message ?? e.localizedDescription }

    /// "v1.2.3" → "1.2.3"; nil for anything else (the tag becomes part of an address).
    static func version(_ tag: String) -> String? {
        tag.range(of: #"^v[0-9]{1,5}(\.[0-9]{1,5}){1,3}$"#, options: .regularExpression) != nil ? String(tag.dropFirst()) : nil
    }

    static func isNewer(_ tag: String, than current: String) -> Bool {
        guard let v = version(tag) else { return false }
        var a = v.split(separator: ".").map { Int($0) ?? 0 }, b = current.split(separator: ".").map { Int($0) ?? 0 }
        while a.count < b.count { a.append(0) }
        while b.count < a.count { b.append(0) }
        return b.lexicographicallyPrecedes(a)
    }

    private static func latestTag() throws -> String? {
        guard let data = try fetch("https://api.github.com/repos/\(repository)/releases/latest", limit: 2_000_000, missingOK: true) else { return nil }
        guard let tag = JSON.parse(data)?["tag_name"] as? String, version(tag) != nil else { throw AgentError("bad_release", "GitHub's answer wasn't understood.") }
        return tag
    }

    private static func get(_ url: String, limit: Int) throws -> Data {
        guard let d = try fetch(url, limit: limit, missingOK: false) else { throw AgentError("missing", "The update isn't on GitHub.") }
        return d
    }

    private static let session = URLSession(configuration: .ephemeral)

    private static func fetch(_ url: String, limit: Int, missingOK: Bool) throws -> Data? {
        var req = URLRequest(url: URL(string: url)!, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
        req.setValue("Orbit", forHTTPHeaderField: "User-Agent")
        var result: Result<Data?, Error> = .failure(AgentError("network", "GitHub couldn't be reached."))
        let sem = DispatchSemaphore(value: 0)
        session.dataTask(with: req) { data, res, _ in
            let code = (res as? HTTPURLResponse)?.statusCode ?? 0
            if code == 200, let data, data.count <= limit { result = .success(data) }
            else if code == 404, missingOK { result = .success(nil) }
            else if code != 0 { result = .failure(AgentError("network", "GitHub answered with an error (\(code)). Try again later.")) }
            sem.signal()
        }.resume()
        sem.wait()
        return try result.get()
    }

    static func genuine(_ zip: Data, signature: Data, key: String = publicKey) -> Bool {
        guard let k = Data(base64Encoded: key).flatMap({ try? Curve25519.Signing.PublicKey(rawRepresentation: $0) }),
              let s = Data(base64Encoded: String(decoding: signature, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)) else { return false }
        return k.isValidSignature(s, for: zip)
    }

    struct Signer { let sha1: String; let requirement: SecRequirement }

    /// The certificate this copy of Orbit is signed with; nil if it is signed ad hoc.
    static func ownSigner() throws -> Signer? {
        var code: SecCode?, stat: SecStaticCode?
        guard SecCodeCopySelf([], &code) == errSecSuccess, let code, SecCodeCopyStaticCode(code, [], &stat) == errSecSuccess, let stat else { return nil }
        return try signer(of: stat)
    }

    static func signer(of code: SecStaticCode) throws -> Signer? {
        var info: CFDictionary?
        guard SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
              let leaf = ((info as? [String: Any])?[kSecCodeInfoCertificates as String] as? [SecCertificate])?.first else { return nil }
        var req: SecRequirement?
        guard SecCodeCopyDesignatedRequirement(code, [], &req) == errSecSuccess, let req else { throw AgentError("signature", "Orbit's own signature couldn't be read.") }
        let sha1 = Insecure.SHA1.hash(data: SecCertificateCopyData(leaf) as Data).map { String(format: "%02X", $0) }.joined()
        return Signer(sha1: sha1, requirement: req)
    }

    /// Checks the download and prepares the app in `work`. Nothing outside `work` changes.
    static func stage(zip: Data, signature: Data, tag: String, current: String, in work: URL, signer: Signer?, key: String = publicKey) throws -> URL {
        guard genuine(zip, signature: signature, key: key) else { throw AgentError("signature", "The download isn't signed by Orbit's developer. Nothing was changed.") }
        let file = work.appendingPathComponent("Orbit.zip"), out = work.appendingPathComponent("new")
        try zip.write(to: file)
        try tool("/usr/bin/ditto", ["-x", "-k", file.path, out.path], "The download couldn't be unpacked.")
        let app = out.appendingPathComponent("Orbit.app")
        let info = NSDictionary(contentsOf: app.appendingPathComponent("Contents/Info.plist"))
        guard info?["CFBundleIdentifier"] as? String == "dev.local.SafariAgent", let v = info?["CFBundleShortVersionString"] as? String,
              v == version(tag), isNewer(tag, than: current) else { throw AgentError("wrong_app", "The download isn't the expected version of Orbit. Nothing was changed.") }
        if let signer {
            for path in [app.appendingPathComponent("Contents/PlugIns/SafariAgentExtension.appex").path, app.path] {
                try tool("/usr/bin/codesign", ["--force", "--sign", signer.sha1, "--timestamp=none", "--preserve-metadata=entitlements,identifier", path],
                         "The update couldn't be signed with your Apple Development certificate (it may have expired or been removed). Nothing was changed.")
            }
        }
        var code: SecStaticCode?
        let flags = SecCSFlags(rawValue: kSecCSCheckAllArchitectures | kSecCSCheckNestedCode | kSecCSStrictValidate)
        guard SecStaticCodeCreateWithPath(app as CFURL, [], &code) == errSecSuccess, let code,
              SecStaticCodeCheckValidity(code, flags, signer?.requirement) == errSecSuccess else { throw AgentError("signature", "The update's signature isn't valid. Nothing was changed.") }
        return app
    }

    private static func tool(_ exe: String, _ args: [String], _ failure: String) throws {
        guard let r = ClaudeCLI.run(exe, args, timeout: 90, env: nil), r.status == 0 else { throw AgentError("update_failed", failure) }
    }

    /// Waits until Orbit has quit, swaps the apps (the old one comes back if that fails) and opens Orbit.
    static func startSwap(pid: Int32, new: URL, dest: URL, work: URL, open: Bool) throws {
        let script = #"""
        pid=$1 new=$2 dest=$3 work=$4 open=$5
        i=0
        while kill -0 "$pid" 2>/dev/null && [ $i -lt 200 ]; do sleep 0.1; i=$((i+1)); done
        kill -0 "$pid" 2>/dev/null && { kill -9 "$pid"; sleep 0.5; }
        ok=0
        if mv "$dest" "$work/Old.app"; then
          if mv "$new" "$dest"; then ok=1; else mv "$work/Old.app" "$dest"; fi
        fi
        if [ "$open" = 1 ]; then
          /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$dest"
          /usr/bin/open "$dest" --args --background
        fi
        [ -d "$dest" ] && rm -rf "$work"
        [ $ok = 1 ]
        """#
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/sh")
        p.arguments = ["-c", script, "orbit-update", String(pid), new.path, dest.path, work.path, open ? "1" : "0"]
        p.currentDirectoryURL = URL(fileURLWithPath: "/")
        p.standardInput = FileHandle.nullDevice
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        try p.run()
    }
}
