import Foundation

/// Reads an .eml file (RFC 822 / MIME) the user attached in the sidebar and turns it into
/// what a provider can take: one text part with the main headers and the message text,
/// plus the mail's own PDF and image attachments. Other attachments are listed by name
/// only. Nothing is fetched (remote images in HTML mails stay links) and nothing is stored.
enum EmailReader {
    struct Result {
        var text: String
        var files: [(name: String, mime: String, data: Data)]
        var skipped: [String]
    }

    static let maxEmbeddedFiles = 5
    static let maxTextChars = 200_000

    private struct Part {
        var headers: [(String, String)]
        var body: Data
        func header(_ name: String) -> String? { headers.first { $0.0.caseInsensitiveCompare(name) == .orderedSame }?.1 }
    }

    static func read(_ data: Data) -> Result? {
        guard let top = split(data), top.headers.contains(where: { ["from", "subject", "date", "to", "content-type", "mime-version"].contains($0.0.lowercased()) }) else { return nil }
        var plain: [String] = [], html: [String] = []
        var files: [(name: String, mime: String, data: Data)] = []
        var skipped: [String] = []
        walk(top, depth: 0, plain: &plain, html: &html, files: &files, skipped: &skipped)

        var out = ""
        for h in ["From", "To", "Cc", "Date", "Subject"] {
            if let v = top.header(h) { out += "\(h): \(decodeWords(v))\n" }
        }
        var body = plain.joined(separator: "\n\n").trimmingCharacters(in: .whitespacesAndNewlines)
        if body.isEmpty { body = html.map(htmlToText).joined(separator: "\n\n").trimmingCharacters(in: .whitespacesAndNewlines) }
        out += "\n" + (body.isEmpty ? "(no message text)" : body)
        let names = files.map(\.name) + skipped
        if !names.isEmpty { out += "\n\nAttachments in this email: " + names.joined(separator: ", ") }
        if !skipped.isEmpty { out += "\n(Not included: " + skipped.joined(separator: ", ") + ")" }
        if out.count > maxTextChars { out = String(out.prefix(maxTextChars)) + "\n[email text truncated]" }
        return Result(text: out, files: files, skipped: skipped)
    }

    // MARK: - MIME structure

    private static func walk(_ p: Part, depth: Int, plain: inout [String], html: inout [String], files: inout [(name: String, mime: String, data: Data)], skipped: inout [String]) {
        guard depth < 12 else { return }
        let (type, params) = parseValue(p.header("Content-Type") ?? "text/plain")
        let disposition = parseValue(p.header("Content-Disposition") ?? "")
        let filename = disposition.1["filename"] ?? params["name"]
        if type.hasPrefix("multipart/"), let boundary = params["boundary"], !boundary.isEmpty {
            for child in multipartChildren(p.body, boundary: boundary) {
                walk(child, depth: depth + 1, plain: &plain, html: &html, files: &files, skipped: &skipped)
            }
            return
        }
        let body = decodeBody(p.body, encoding: p.header("Content-Transfer-Encoding"))
        if type == "message/rfc822", let inner = split(body) {
            var subject = ""
            if let s = inner.header("Subject") { subject = decodeWords(s) }
            plain.append("--- Forwarded message\(subject.isEmpty ? "" : ": \(subject)") ---")
            walk(inner, depth: depth + 1, plain: &plain, html: &html, files: &files, skipped: &skipped)
            return
        }
        let isAttachment = disposition.0 == "attachment" || (filename != nil && !type.hasPrefix("text/"))
        if !isAttachment && type == "text/plain" { plain.append(decodeText(body, charset: params["charset"])); return }
        if !isAttachment && type == "text/html" { html.append(decodeText(body, charset: params["charset"])); return }
        let name = decodeWords(filename ?? "attachment")
        let mime: String? = Attachment.imageTypes.contains(type) ? type
            : (type == "application/pdf" || name.lowercased().hasSuffix(".pdf") || body.starts(with: Data("%PDF".utf8))) ? "application/pdf" : nil
        if let mime, files.count < maxEmbeddedFiles, body.count <= Attachment.maxFileBytes {
            files.append((name, mime, body))
        } else if isAttachment || filename != nil {
            skipped.append(name)
        }
    }

    /// Headers and body of one entity (headers end at the first empty line).
    private static func split(_ data: Data) -> Part? {
        let bytes = [UInt8](data)
        // An entity that starts with an empty line has no headers.
        if bytes.first == 10 || (bytes.count > 1 && bytes[0] == 13 && bytes[1] == 10) { return nil }
        var i = 0, headerEnd = -1, bodyStart = bytes.count
        while i < bytes.count {
            if bytes[i] == 10 {
                if i + 1 < bytes.count, bytes[i + 1] == 10 { headerEnd = i; bodyStart = i + 2; break }
                if i + 2 < bytes.count, bytes[i + 1] == 13, bytes[i + 2] == 10 { headerEnd = i; bodyStart = i + 3; break }
            }
            i += 1
        }
        if headerEnd < 0 { headerEnd = bytes.count }
        let headText = String(decoding: bytes[0..<headerEnd], as: UTF8.self)
        var headers: [(String, String)] = []
        for line in headText.components(separatedBy: "\n") {
            let raw = line.hasSuffix("\r") ? String(line.dropLast()) : line
            if raw.isEmpty { continue }
            if raw.first == " " || raw.first == "\t", !headers.isEmpty {
                headers[headers.count - 1].1 += " " + raw.trimmingCharacters(in: .whitespaces)
            } else if let c = raw.firstIndex(of: ":") {
                headers.append((String(raw[..<c]).trimmingCharacters(in: .whitespaces), String(raw[raw.index(after: c)...]).trimmingCharacters(in: .whitespaces)))
            }
        }
        guard !headers.isEmpty else { return nil }
        return Part(headers: headers, body: bodyStart < bytes.count ? Data(bytes[bodyStart...]) : Data())
    }

    private static func multipartChildren(_ body: Data, boundary: String) -> [Part] {
        // Byte lines, so 8-bit parts in any charset stay intact; the boundary only counts
        // at a line start.
        let bytes = [UInt8](body)
        let open = Array(("--" + boundary).utf8), close = open + [45, 45]
        var parts: [Data] = [], start: Int? = nil, lineStart = 0
        func lineMatches(_ from: Int, _ to: Int, _ m: [UInt8]) -> Bool {
            var end = to
            while end > from, bytes[end - 1] == 13 || bytes[end - 1] == 32 || bytes[end - 1] == 9 { end -= 1 }
            return end - from == m.count && Array(bytes[from..<end]) == m
        }
        var i = 0
        while i <= bytes.count {
            if i == bytes.count || bytes[i] == 10 {
                let isClose = lineMatches(lineStart, i, close), isOpen = !isClose && lineMatches(lineStart, i, open)
                if isClose || isOpen {
                    if let s0 = start { parts.append(Data(bytes[s0..<max(s0, lineStart - 1)])) }
                    start = isClose ? nil : min(i + 1, bytes.count)
                    if isClose { break }
                }
                lineStart = i + 1
            }
            i += 1
        }
        if let s0 = start, s0 < bytes.count { parts.append(Data(bytes[s0...])) }
        return parts.map { split($0) ?? Part(headers: [], body: $0) }
    }

    /// "type/sub; a=b; c=\"d\"" → ("type/sub", [a: b, c: d]); RFC 2231 name*= values decoded.
    private static func parseValue(_ v: String) -> (String, [String: String]) {
        var fields: [String] = []
        var cur = "", quoted = false
        for ch in v {
            if ch == "\"" { quoted.toggle(); cur.append(ch) }
            else if ch == ";" && !quoted { fields.append(cur); cur = "" }
            else { cur.append(ch) }
        }
        fields.append(cur)
        let main = fields.first?.trimmingCharacters(in: .whitespaces).lowercased() ?? ""
        var params: [String: String] = [:]
        var continued: [String: [(Int, String, Bool)]] = [:]
        for f in fields.dropFirst() {
            guard let eq = f.firstIndex(of: "=") else { continue }
            var key = f[..<eq].trimmingCharacters(in: .whitespaces).lowercased()
            var val = f[f.index(after: eq)...].trimmingCharacters(in: .whitespaces)
            if val.hasPrefix("\""), val.hasSuffix("\""), val.count >= 2 { val = String(val.dropFirst().dropLast()) }
            let extended = key.hasSuffix("*")
            if extended { key.removeLast() }
            if let star = key.firstIndex(of: "*"), let n = Int(key[key.index(after: star)...]) {
                continued[String(key[..<star]), default: []].append((n, val, extended))
            } else {
                params[key] = extended ? rfc2231(val, first: true) : val
            }
        }
        for (k, segs) in continued {
            params[k] = segs.sorted { $0.0 < $1.0 }.enumerated().map { i, s in s.2 ? rfc2231(s.1, first: i == 0) : s.1 }.joined()
        }
        return (main, params)
    }

    private static func rfc2231(_ v: String, first: Bool) -> String {
        var charset = "utf-8", value = v
        if first {
            let bits = v.components(separatedBy: "'")
            if bits.count >= 3 { charset = bits[0].isEmpty ? "utf-8" : bits[0]; value = bits[2...].joined(separator: "'") }
        }
        var bytes: [UInt8] = []
        var it = Array(value.utf8)[...]
        while let b = it.first {
            it = it.dropFirst()
            if b == 37, it.count >= 2, let h = UInt8(String(decoding: it.prefix(2), as: UTF8.self), radix: 16) { bytes.append(h); it = it.dropFirst(2) } else { bytes.append(b) }
        }
        return decodeText(Data(bytes), charset: charset)
    }

    // MARK: - decoding

    static func decodeBody(_ data: Data, encoding: String?) -> Data {
        switch (encoding ?? "").trimmingCharacters(in: .whitespaces).lowercased() {
        case "base64":
            let s = String(decoding: data, as: UTF8.self).filter { !$0.isWhitespace }
            return Data(base64Encoded: s, options: .ignoreUnknownCharacters) ?? data
        case "quoted-printable":
            return quotedPrintable(data, underscoreIsSpace: false)
        default:
            return data
        }
    }

    private static func quotedPrintable(_ data: Data, underscoreIsSpace: Bool) -> Data {
        let b = [UInt8](data)
        var out: [UInt8] = []
        out.reserveCapacity(b.count)
        var i = 0
        func hex(_ c: UInt8) -> UInt8? {
            switch c { case 48...57: return c - 48; case 65...70: return c - 55; case 97...102: return c - 87; default: return nil }
        }
        while i < b.count {
            let c = b[i]
            if c == 61 { // "="
                if i + 1 < b.count, b[i + 1] == 10 { i += 2; continue }
                if i + 2 < b.count, b[i + 1] == 13, b[i + 2] == 10 { i += 3; continue }
                if i + 2 < b.count, let h = hex(b[i + 1]), let l = hex(b[i + 2]) { out.append(h << 4 | l); i += 3; continue }
            }
            out.append(underscoreIsSpace && c == 95 ? 32 : c)
            i += 1
        }
        return Data(out)
    }

    static func decodeText(_ data: Data, charset: String?) -> String {
        if var cs = charset?.trimmingCharacters(in: CharacterSet(charactersIn: "\" ")), !cs.isEmpty {
            // Mail clients label Windows-1252 text (€, „“) as Latin-1; browsers decode it so too.
            if ["iso-8859-1", "latin1", "iso_8859-1", "us-ascii", "ascii"].contains(cs.lowercased()) { cs = "windows-1252" }
            let cf = CFStringConvertIANACharSetNameToEncoding(cs as CFString)
            if cf != kCFStringEncodingInvalidId, let s = String(data: data, encoding: String.Encoding(rawValue: CFStringConvertEncodingToNSStringEncoding(cf))) { return s }
        }
        return String(data: data, encoding: .utf8) ?? String(data: data, encoding: .windowsCP1252) ?? String(decoding: data, as: UTF8.self)
    }

    /// RFC 2047 encoded words in headers (=?charset?B|Q?text?=); whitespace between two
    /// encoded words is dropped.
    static func decodeWords(_ s: String) -> String {
        guard s.contains("=?") else { return s }
        let re = try! NSRegularExpression(pattern: "=\\?([^?]+)\\?([bBqQ])\\?([^?]*)\\?=")
        let ns = s as NSString
        var out = "", last = 0, lastWasWord = false
        for m in re.matches(in: s, range: NSRange(location: 0, length: ns.length)) {
            let gap = ns.substring(with: NSRange(location: last, length: m.range.location - last))
            if !(lastWasWord && gap.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) { out += gap }
            let charset = ns.substring(with: m.range(at: 1)).components(separatedBy: "*").first
            let text = ns.substring(with: m.range(at: 3))
            let raw = ns.substring(with: m.range(at: 2)).lowercased() == "b"
                ? (Data(base64Encoded: text, options: .ignoreUnknownCharacters) ?? Data(text.utf8))
                : quotedPrintable(Data(text.utf8), underscoreIsSpace: true)
            out += decodeText(raw, charset: charset)
            last = m.range.location + m.range.length
            lastWasWord = true
        }
        out += ns.substring(from: last)
        return out
    }

    static func htmlToText(_ html: String) -> String {
        var t = html
        let rules: [(String, String)] = [
            ("(?is)<(script|style|head)[^>]*>.*?</\\1>", ""),
            ("(?i)<br\\s*/?>", "\n"),
            ("(?i)</(p|div|tr|li|h[1-6]|table|blockquote)>", "\n"),
            ("(?i)<li[^>]*>", "• "),
            ("(?i)</t[dh]>", "\t"),
            ("(?s)<[^>]+>", ""),
        ]
        for (p, r) in rules { t = t.replacingOccurrences(of: p, with: r, options: .regularExpression) }
        let entities = ["&nbsp;": " ", "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": "\"", "&#39;": "'", "&apos;": "'", "&euro;": "€", "&auml;": "ä", "&ouml;": "ö", "&uuml;": "ü", "&Auml;": "Ä", "&Ouml;": "Ö", "&Uuml;": "Ü", "&szlig;": "ß"]
        for (k, v) in entities { t = t.replacingOccurrences(of: k, with: v) }
        let numeric = try! NSRegularExpression(pattern: "&#(x?)([0-9a-fA-F]+);")
        for m in numeric.matches(in: t, range: NSRange(t.startIndex..., in: t)).reversed() {
            guard let r = Range(m.range, in: t), let hr = Range(m.range(at: 1), in: t), let nr = Range(m.range(at: 2), in: t),
                  let n = UInt32(t[nr], radix: t[hr].isEmpty ? 10 : 16), let u = Unicode.Scalar(n) else { continue }
            t.replaceSubrange(r, with: String(Character(u)))
        }
        t = t.replacingOccurrences(of: "[ \\t]+\\n", with: "\n", options: .regularExpression)
        t = t.replacingOccurrences(of: "\\n{3,}", with: "\n\n", options: .regularExpression)
        return t.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
