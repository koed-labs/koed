import Foundation
import Metal
import NIOCore
import NIOHTTP1
import NIOPosix

private struct Request: Decodable {
  let content: String?
  let tokens: [Int]?
  let input: [String]?
  let with_pieces: Bool?
  let add_special: Bool?
  let parse_special: Bool?
}

private struct Piece: Encodable {
  let id: Int
  let piece: String
}

private func route(_ uri: String, _ body: Data, _ engine: Embedder) throws -> Data {
  let encoder = JSONEncoder()
  let input = try JSONDecoder().decode(Request.self, from: body)
  let tokenizer = engine.tokenizer
  switch uri {
  case "/tokenize":
    guard let text = input.content, input.add_special != true,
      input.parse_special != false else { throw ServerError.invalidInput }
    let ids = try tokenizer.encode(text)
    if input.with_pieces == true {
      let tokens = try ids.map { Piece(id: $0, piece: try tokenizer.decode([$0])) }
      return try encoder.encode(["tokens": tokens])
    }
    return try encoder.encode(["tokens": ids])
  case "/detokenize":
    guard let ids = input.tokens, ids.count <= 32768 else { throw ServerError.invalidInput }
    return try encoder.encode(["content": tokenizer.decode(ids)])
  case "/v1/embeddings":
    guard let texts = input.input else { throw ServerError.invalidInput }
    return try encoder.encode(engine.embed(texts))
  default:
    throw ServerError.invalidInput
  }
}

// All channels share one network event loop. The single worker owns MLX and
// serializes computation, leaving health and overload responses independent.
private final class Service: @unchecked Sendable {
  let engine: Embedder
  let pool: NIOThreadPool
  let health: Data
  let authorization: String
  var pending = 0  // confined to the network event loop

  init(engine: Embedder, pool: NIOThreadPool) throws {
    self.engine = engine
    self.pool = pool
    guard let token = ProcessInfo.processInfo.environment["KOED_MLX_CHILD_TOKEN"],
      token.utf8.count == 64 else { throw ServerError.usage }
    self.authorization = "Bearer " + token
    self.health = try JSONEncoder().encode([
      "status": "ok", "device": engine.device, "runtime": "swift", "backend": "metal",
      "pid": String(ProcessInfo.processInfo.processIdentifier)
    ])
  }
}

private final class Handler: ChannelInboundHandler {
  typealias InboundIn = HTTPServerRequestPart
  typealias OutboundOut = HTTPServerResponsePart
  private let service: Service
  private var head: HTTPRequestHead?
  private var body = Data()
  private var closing = false

  init(_ service: Service) { self.service = service }

  func channelRead(context: ChannelHandlerContext, data: NIOAny) {
    if closing { return }
    switch unwrapInboundIn(data) {
    case .head(let request):
      if request.headers.first(name: "authorization") != service.authorization {
        reject(context, .unauthorized)
        return
      }
      head = request
      body = Data()
    case .body(let buffer):
      guard body.count + buffer.readableBytes <= 4_000_000 else {
        reject(context, .payloadTooLarge)
        return
      }
      body.append(contentsOf: buffer.readableBytesView)
    case .end:
      guard let request = head else { return }
      head = nil
      if request.method == .GET && request.uri == "/health" {
        respond(context, .ok, service.health)
        return
      }
      guard request.method == .POST,
        ["/tokenize", "/detokenize", "/v1/embeddings"].contains(request.uri)
      else { return reject(context, .notFound) }
      guard service.pending < 8 else { return reject(context, .tooManyRequests) }
      service.pending += 1
      let bound = NIOLoopBound((self, context), eventLoop: context.eventLoop)
      service.pool.runIfActive(eventLoop: context.eventLoop) { [body, engine = service.engine] in
        try route(request.uri, body, engine)
      }.whenComplete { result in
        let (handler, context) = bound.value
        handler.service.pending -= 1
        guard context.channel.isActive else { return }
        switch result {
        case .success(let payload): handler.respond(context, .ok, payload)
        case .failure(ServerError.invalidOutput): handler.reject(context, .internalServerError)
        case .failure: handler.reject(context, .badRequest)
        }
      }
    }
  }

  private func reject(_ context: ChannelHandlerContext, _ status: HTTPResponseStatus) {
    closing = true
    respond(context, status, Data("{\"error\":\"\(status.reasonPhrase)\"}".utf8))
  }

  private func respond(_ context: ChannelHandlerContext, _ status: HTTPResponseStatus, _ data: Data) {
    var headers = HTTPHeaders()
    headers.add(name: "Content-Type", value: "application/json")
    headers.add(name: "Content-Length", value: String(data.count))
    if closing { headers.add(name: "Connection", value: "close") }
    let response = HTTPResponseHead(version: .http1_1, status: status, headers: headers)
    context.write(wrapOutboundOut(.head(response)), promise: nil)
    context.write(wrapOutboundOut(.body(.byteBuffer(ByteBuffer(bytes: data)))), promise: nil)
    let channel = context.channel
    context.writeAndFlush(wrapOutboundOut(.end(nil)), promise: nil)
    if closing { channel.close(promise: nil) }
  }
}

@main
struct Server {
  static func main() {
    do {
      try run()
    } catch {
      // Never emit checkpoint contents, request text or environment variables.
      FileHandle.standardError.write(Data("MLX initialization or listener failed\n".utf8))
      exit(1)
    }
  }

  static func run() throws {
    let args = CommandLine.arguments
    if args.count == 2 && args[1] == "--version" {
      print("koed-mlx-server 1 (MLX 0.33.0)")
      return
    }
    if args.count == 2 && args[1] == "--list-devices" {
      guard let device = MTLCreateSystemDefaultDevice() else { throw ServerError.metalRequired }
      print("Metal0: " + device.name)
      return
    }
    if args.count == 3 && args[1] == "--validate" {
      let engine = try Embedder(directory: URL(filePath: args[2], directoryHint: .isDirectory))
      let result = try engine.embed(["Koed", "Koed validation"])
      guard result.data.count == 2 else { throw ServerError.invalidOutput }
      print("Swift MLX Metal inference verified")
      return
    }
    guard args.count == 5, args[1] == "--model", args[3] == "--port",
      let port = UInt16(args[4]), port > 0
    else { throw ServerError.usage }
    let pool = NIOThreadPool(numberOfThreads: 1)
    pool.start()
    defer { try? pool.syncShutdownGracefully() }
    let group = MultiThreadedEventLoopGroup(numberOfThreads: 1)
    defer { try? group.syncShutdownGracefully() }
    let engine = try pool.runIfActive(eventLoop: group.next()) {
      let engine = try Embedder(directory: URL(filePath: args[2], directoryHint: .isDirectory))
      _ = try engine.embed(["Koed"])
      return engine
    }.wait()
    let service = try Service(engine: engine, pool: pool)
    let server = try ServerBootstrap(group: group)
      .serverChannelOption(ChannelOptions.socketOption(.so_reuseaddr), value: 1)
      .childChannelInitializer { channel in
        channel.eventLoop.makeCompletedFuture {
          try channel.pipeline.syncOperations.configureHTTPServerPipeline()
          try channel.pipeline.syncOperations.addHandler(Handler(service))
        }
      }.bind(host: "127.0.0.1", port: Int(port)).wait()
    try server.closeFuture.wait()
  }
}
