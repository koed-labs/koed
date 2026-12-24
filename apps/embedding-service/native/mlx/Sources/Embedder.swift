import Foundation
import MLX
import MLXEmbedders
import MLXLMCommon
import Metal

enum ServerError: Error {
  case usage, unsupportedModel, metalRequired, invalidInput, invalidOutput
}

struct Embeddings: Encodable {
  struct Row: Encodable {
    let index: Int
    let embedding: [Float]
  }
  let data: [Row]
  let usage: [String: Int]
}

// Only the single inference worker may access the model after construction.
final class Embedder: @unchecked Sendable {
  let device: String
  let tokenizer: Tokenizer
  private let model: Qwen3Model

  init(directory: URL) throws {
    guard let gpu = MTLCreateSystemDefaultDevice(), Device.defaultDevice() == .gpu else {
      throw ServerError.metalRequired
    }
    device = gpu.name
    let config = try Data(contentsOf: directory.appending(path: "config.json"))
    let base = try JSONDecoder().decode(BaseConfiguration.self, from: config)
    tokenizer = try Tokenizer(directory: directory)
    guard base.modelType == "qwen3", base.perLayerQuantization?.quantization?.bits == 8,
      base.effectiveEOSTokenIds == [tokenizer.eos]
    else {
      throw ServerError.unsupportedModel
    }
    model = Qwen3Model(try JSONDecoder().decode(Qwen3Configuration.self, from: config))
    try loadWeights(
      modelDirectory: directory, model: model,
      perLayerQuantization: base.perLayerQuantization)
  }

  func embed(_ texts: [String]) throws -> Embeddings {
    guard !texts.isEmpty, texts.count <= 512, texts.allSatisfy({ !$0.isEmpty }) else { throw ServerError.invalidInput }
    let rows = try texts.map { try tokenizer.encode($0) + [tokenizer.eos] }
    let lengths = rows.map(\.count)
    let width = lengths.max() ?? 0
    let count = lengths.reduce(0, +)
    guard count <= 8192, width * rows.count <= 16384 else { throw ServerError.invalidInput }

    // Qwen3 is causal. Padding to the right cannot affect the last real token.
    let padded = rows.flatMap { $0 + Array(repeating: tokenizer.eos, count: width - $0.count) }
    let tokens = MLXArray(padded, [rows.count, width])
    guard let hidden = model(tokens).hiddenStates, hidden.shape == [rows.count, width, 1024] else {
      throw ServerError.invalidOutput
    }
    let last = MLXArray(lengths.map { $0 - 1 })
    let pooled = hidden[MLXArray(Array(rows.indices)), last].asType(.float32)
    let normalized = pooled / sqrt((pooled * pooled).sum(axis: 1, keepDims: true))
    let flat = normalized.asArray(Float.self)
    guard flat.count == rows.count * 1024, flat.allSatisfy(\.isFinite) else {
      throw ServerError.invalidOutput
    }
    return Embeddings(
      data: rows.indices.map { i in
        Embeddings.Row(index: i, embedding: Array(flat[(i * 1024)..<((i + 1) * 1024)]))
      }, usage: ["prompt_tokens": count])
  }
}
