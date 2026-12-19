import Foundation

// Standalone CPU check. Only the pinned tokenizer.json is needed.
@main
struct TokenizerCheck {
  static func main() throws {
    let directory = URL(filePath: CommandLine.arguments[1], directoryHint: .isDirectory)
    let tokenizer = try Tokenizer(directory: directory)
    let cases: [(String, [Int])] = [
      ("", []),
      ("hello", [14990]),
      ("<|im_start|>user\nhello<|im_end|>", [151644, 872, 198, 14990, 151645]),
      ("a<|im_start|>b", [64, 151644, 65]),
      ("\n\t\r\n", [198, 4474]),
      (
        "漢字と日本語 🧑🏽‍💻 café e\u{301}",
        [
          110007, 18600, 19182, 101059, 102819, 11162, 100, 239, 145375, 378, 235, 145851,
          51950, 384, 53839,
        ]
      ),
    ]
    for (text, expected) in cases {
      let ids = try tokenizer.encode(text)
      precondition(ids == expected)
      let decoded = try tokenizer.decode(ids)
      precondition(decoded.utf8.elementsEqual(text.utf8))
    }
    for count in [128, 129, 4096, 4097, 100_000] {
      let text = String(repeating: "a", count: count)
      let ids = try tokenizer.encode(text)
      let unit = try tokenizer.encode("aaaaaaaa")
      let tail = try tokenizer.encode(String(repeating: "a", count: count % 8))
      precondition(ids == Array(repeating: unit, count: count / 8).flatMap { $0 } + tail)
      let decoded = try tokenizer.decode(ids)
      precondition(decoded == text)
    }
    precondition(tokenizer.eos == 151643)
    for invalid in [[-1], [151669]] {
      do {
        _ = try tokenizer.decode(invalid)
        preconditionFailure("Expected invalid token rejection")
      } catch Tokenizer.Failure.unknownToken {}
    }
    print("Tokenizer checks passed")
  }
}
