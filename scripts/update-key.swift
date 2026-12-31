// Signs Orbit's downloads (Ed25519), so Orbit only installs updates made by the owner of
// the key. The private key lives in the login keychain and is passed on standard input.
//   update-key.swift keygen        prints "<private> <public>" (base64)
//   update-key.swift sign <file>   prints the signature (base64)
import CryptoKit
import Foundation
let args = CommandLine.arguments
switch args.dropFirst().first {
case "keygen":
    let k = Curve25519.Signing.PrivateKey()
    print(k.rawRepresentation.base64EncodedString(), k.publicKey.rawRepresentation.base64EncodedString())
case "sign" where args.count == 3:
    guard let raw = readLine().flatMap({ Data(base64Encoded: $0) }), let k = try? Curve25519.Signing.PrivateKey(rawRepresentation: raw),
          let data = FileManager.default.contents(atPath: args[2]), let sig = try? k.signature(for: data) else { fputs("Could not sign.\n", stderr); exit(1) }
    print(sig.base64EncodedString())
default:
    fputs("usage: keygen | sign <file>\n", stderr); exit(2)
}
