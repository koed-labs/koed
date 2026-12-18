import Foundation

/// Byte-level BPE for the pinned Qwen3 checkpoint. Preserve original UTF-8,
/// including decomposed accents, as the GGUF tokenizer does.
struct Tokenizer {
  enum Failure: Error { case unsupportedCheckpoint, unknownToken }

  private struct Specification: Decodable {
    struct Added: Decodable {
      let id: Int
      let content: String
    }
    struct BPE: Decodable {
      let vocab: [String: Int]
      let merges: [[String]]
    }
    struct PreTokenizer: Decodable {
      struct Step: Decodable { let pattern: [String: String]? }
      let pretokenizers: [Step]
    }
    enum CodingKeys: String, CodingKey {
      case model
      case addedTokens = "added_tokens"
      case preTokenizer = "pre_tokenizer"
    }
    let model: BPE
    let addedTokens: [Added]
    let preTokenizer: PreTokenizer
  }

  private struct Pair: Hashable {
    let left: Int
    let right: Int
  }
  private let byteIDs: [Int]
  private let pieces: [[UInt8]]
  private let merges: [Pair: Int]
  private let words: NSRegularExpression
  private let specials: NSRegularExpression
  private let specialIDs: [String: Int]
  let eos: Int

  init(directory: URL) throws {
    let spec = try JSONDecoder().decode(
      Specification.self,
      from: Data(contentsOf: directory.appending(path: "tokenizer.json")))
    let vocab = spec.model.vocab
    guard let pattern = spec.preTokenizer.pretokenizers.first?.pattern?["Regex"],
      let end = spec.addedTokens.first(where: { $0.content == "<|endoftext|>" })
    else { throw Failure.unsupportedCheckpoint }
    eos = end.id
    words = try NSRegularExpression(pattern: pattern)
    specialIDs = Dictionary(uniqueKeysWithValues: spec.addedTokens.map { ($0.content, $0.id) })
    specials = try NSRegularExpression(
      pattern: spec.addedTokens.map {
        NSRegularExpression.escapedPattern(for: $0.content)
      }.joined(separator: "|"))

    var ids = [Int](repeating: 0, count: 256)
    var bytes = [[UInt8]](repeating: [], count: vocab.count + specialIDs.count)
    // GPT-2 byte alphabet maps control and whitespace bytes above U+00FF.
    var extra = 256
    for byte in 0..<256 {
      let visible = (33...126).contains(byte) || (161...172).contains(byte) || byte >= 174
      guard let scalar = UnicodeScalar(visible ? byte : extra),
        let id = vocab[String(scalar)], id < 256
      else { throw Failure.unsupportedCheckpoint }
      if !visible { extra += 1 }
      ids[byte] = id
      bytes[id] = [UInt8(byte)]
    }
    var table = [Pair: Int]()
    for (rank, pair) in spec.model.merges.enumerated() {
      guard pair.count == 2, let a = vocab[pair[0]], let b = vocab[pair[1]],
        let id = vocab[pair[0] + pair[1]], id == rank + 256,
        a < id, b < id, bytes.indices.contains(id)
      else { throw Failure.unsupportedCheckpoint }
      table[Pair(left: a, right: b)] = id
      bytes[id] = bytes[a] + bytes[b]
    }
    for (text, id) in specialIDs {
      guard bytes.indices.contains(id) else { throw Failure.unsupportedCheckpoint }
      bytes[id] = Array(text.utf8)
    }
    byteIDs = ids
    pieces = bytes
    merges = table
  }

  private func encodeWord(_ word: String) throws -> [Int] {
    if word.utf8.count > 128 { return encodeLongWord(word) }
    var ids = word.utf8.map { byteIDs[Int($0)] }
    // For this checkpoint the ID order is exactly merge priority (checked above).
    while ids.count > 1 {
      var best = Int.max
      var index = 0
      for i in 1..<ids.count {
        if let next = merges[Pair(left: ids[i - 1], right: ids[i])], next < best {
          best = next
          index = i
        }
      }
      if best == Int.max { break }
      ids[index - 1] = best
      ids.remove(at: index)
    }
    return ids
  }

  // Long pre-tokens (e.g. generated code) must not trigger quadratic rescans.
  // Keep the original byte positions as a linked list, and merge by rank,
  // breaking ties from the left. Stale entries are discarded when popped.
  private struct Merge: Comparable {
    let rank: Int
    let index: Int
    static func < (lhs: Self, rhs: Self) -> Bool {
      (lhs.rank, lhs.index) < (rhs.rank, rhs.index)
    }
  }

  private func encodeLongWord(_ word: String) -> [Int] {
    var ids = word.utf8.map { byteIDs[Int($0)] }
    var previous = ids.indices.map { $0 - 1 }
    var next = ids.indices.map { $0 + 1 }
    var heap = [Merge]()
    func enqueue(_ i: Int) {
      guard i >= 0, next[i] < ids.count,
        let rank = merges[Pair(left: ids[i], right: ids[next[i]])] else { return }
      var slot = heap.count
      heap.append(Merge(rank: rank, index: i))
      while slot > 0 {
        let parent = (slot - 1) / 2
        if heap[parent] <= heap[slot] { break }
        heap.swapAt(slot, parent)
        slot = parent
      }
    }
    for i in ids.indices { enqueue(i) }
    while !heap.isEmpty {
      heap.swapAt(0, heap.count - 1)
      let merge = heap.removeLast()
      var slot = 0
      while 2 * slot + 1 < heap.count {
        var child = 2 * slot + 1
        if child + 1 < heap.count, heap[child + 1] < heap[child] { child += 1 }
        if heap[slot] <= heap[child] { break }
        heap.swapAt(slot, child)
        slot = child
      }
      let i = merge.index
      let right = next[i]
      guard right < ids.count,
        merges[Pair(left: ids[i], right: ids[right])] == merge.rank else { continue }
      ids[i] = merge.rank
      ids[right] = -1
      next[i] = next[right]
      if next[i] < ids.count { previous[next[i]] = i }
      enqueue(previous[i])
      enqueue(i)
    }
    return ids.filter { $0 >= 0 }
  }

  func encode(_ text: String) throws -> [Int] {
    let source = text as NSString
    let full = NSRange(location: 0, length: source.length)
    var ids = [Int]()
    var cursor = 0
    func appendWords(until end: Int) throws {
      let range = NSRange(location: cursor, length: end - cursor)
      for match in words.matches(in: text, range: range) {
        ids += try encodeWord(source.substring(with: match.range))
      }
    }
    for special in specials.matches(in: text, range: full) {
      try appendWords(until: special.range.location)
      guard let id = specialIDs[source.substring(with: special.range)] else {
        throw Failure.unknownToken
      }
      ids.append(id)
      cursor = NSMaxRange(special.range)
    }
    try appendWords(until: source.length)
    return ids
  }

  func decode(_ ids: [Int]) throws -> String {
    guard ids.allSatisfy({ pieces.indices.contains($0) }) else { throw Failure.unknownToken }
    return String(decoding: ids.flatMap { pieces[$0] }, as: UTF8.self)
  }
}
