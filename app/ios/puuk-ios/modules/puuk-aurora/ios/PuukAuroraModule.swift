import AVFoundation
import CoreImage
import ExpoModulesCore
import MetalKit

public final class PuukAuroraModule: Module {
  public func definition() -> ModuleDefinition {
    Name("PuukAurora")
    View(PuukAuroraView.self) {
      Prop("isPlaying") { (view: PuukAuroraView, playing: Bool) in
        view.setPlaying(playing)
      }
      Prop("mood") { (view: PuukAuroraView, index: Int) in
        view.select(index)
      }
    }
  }
}

// Each frame contains all six resting waves and all 15 paths between them.
// The first two rows hold double-size resting waves. Coordinates in routes.json
// are measured from the top left, in units of one small tile.
private struct AuroraField {
  static let transitionDuration: CFTimeInterval = 2.4
  let routes: [String: [[Int]]]
  var target = 0
  var start: CFTimeInterval = 0
  var origin: [CGFloat] = [1, 0, 0, 0, 0, 0]

  func weights(at time: CFTimeInterval) -> [CGFloat] {
    let fraction = CGFloat(min(1, max(0, (time - start) / Self.transitionDuration)))
    // Invert the x coordinate of cubic-bezier(.49, 0, .51, 1).
    var t = fraction
    for _ in 0..<4 {
      let x = t * (1.47 + t * (-1.41 + 0.94 * t))
      t -= (x - fraction) / (1.47 - 2.82 * t * (1 - t))
    }
    let progress = t * t * (3 - 2 * t)
    var result = origin.map { $0 * (1 - progress) }
    result[target] += progress
    return result
  }

  mutating func select(_ index: Int, animated: Bool) {
    guard origin.indices.contains(index), target != index else { return }
    let now = CACurrentMediaTime()
    origin = weights(at: now)
    target = index
    start = animated ? now : now - Self.transitionDuration
  }

  func image(_ frame: CIImage, at time: CFTimeInterval, size: CGSize) -> CIImage {
    func tile(_ cell: [Int]) -> CIImage {
      let unit = CGSize(width: frame.extent.width / 12, height: frame.extent.height / 12)
      let rect = CGRect(x: CGFloat(cell[0]) * unit.width,
                        y: CGFloat(12 - cell[1] - cell[2]) * unit.height,
                        width: CGFloat(cell[2]) * unit.width, height: CGFloat(cell[2]) * unit.height)
      let transform = CGAffineTransform(scaleX: size.width / rect.width, y: size.height / rect.height)
        .translatedBy(x: -rect.minX, y: -rect.minY)
      return frame.cropped(to: rect).clampedToExtent().transformed(by: transform)
        .cropped(to: CGRect(origin: .zero, size: size))
    }
    func blend(_ a: CIImage, _ b: CIImage, _ amount: CGFloat) -> CIImage {
      a.applyingFilter("CIDissolveTransition", parameters: [
        kCIInputTargetImageKey: b, kCIInputTimeKey: amount
      ])
    }
    // At the clamped endpoint all weight is on the target, even after interruptions.
    if time - start >= Self.transitionDuration {
      return tile([2 * target, 0, 2])
    }

    // An interrupted transition can have more than two active genres.
    // Preserve the visible blend when the next tap changes its destination.
    let w = weights(at: time)
    var result: CIImage?
    var total: CGFloat = 0
    let active = w.indices.filter { w[$0] > 0.00001 }
    for i in active {
      for j in active where j > i {
        guard let route = routes["\(i)\(j)"] else { continue }
        let position = CGFloat(route.count - 1) * w[j] / (w[i] + w[j])
        let lower = min(Int(position), route.count - 2)
        let path = blend(tile(route[lower]), tile(route[lower + 1]), position - CGFloat(lower))
        let weight = w[i] * w[j]
        total += weight
        result = result.map { blend($0, path, weight / total) } ?? path
      }
    }
    return result ?? tile([2 * (active.first ?? target), 0, 2])
  }
}

final class PuukAuroraView: ExpoView, MTKViewDelegate {
  private let player = AVQueuePlayer()
  private var motionRate: Float = 0.35

  func setPlaying(_ playing: Bool) {
    motionRate = playing ? 1 : 0.35
    if window != nil { player.rate = motionRate }
  }

  private var looper: AVPlayerLooper?
  private var field: AuroraField?
  private var canvas: MTKView?
  private var context: CIContext?
  private lazy var outputColorSpace = CGColorSpaceCreateDeviceRGB()
  private var queue: MTLCommandQueue?
  private weak var observedItem: AVPlayerItem?
  private var output: AVPlayerItemVideoOutput?
  private var lastFrame: CIImage?

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    isUserInteractionEnabled = false
    let owner = Bundle(for: PuukAuroraView.self)
    guard let url = owner.url(forResource: "PuukAuroraArt", withExtension: "bundle"),
          let bundle = Bundle(url: url),
          let movie = bundle.url(forResource: "flow", withExtension: "mov"),
          let path = bundle.url(forResource: "routes", withExtension: "json"),
          let data = try? Data(contentsOf: path),
          let routes = try? JSONDecoder().decode([String: [[Int]]].self, from: data),
          let device = MTLCreateSystemDefaultDevice(),
          let commandQueue = device.makeCommandQueue() else { return }
    field = AuroraField(routes: routes)
    queue = commandQueue
    context = CIContext(mtlCommandQueue: commandQueue, options: [.cacheIntermediates: false])
    let view = MTKView(frame: bounds, device: device)
    view.isPaused = true
    view.framebufferOnly = false
    view.preferredFramesPerSecond = 60
    view.delegate = self
    view.alpha = 0.01
    addSubview(view)
    canvas = view
    player.isMuted = true
    player.allowsExternalPlayback = false
    looper = AVPlayerLooper(player: player, templateItem: AVPlayerItem(url: movie))
  }

  func select(_ index: Int) {
    field?.select(index, animated: lastFrame != nil)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    canvas?.frame = bounds
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    canvas?.isPaused = window == nil
    if window == nil { player.pause() } else { player.playImmediately(atRate: motionRate) }
  }

  func mtkView(_ view: MTKView, drawableSizeWillChange size: CGSize) {}

  func draw(in view: MTKView) {
    guard let item = player.currentItem, let field, let context else { return }
    if item !== observedItem {
      if let output { observedItem?.remove(output) }
      let next = AVPlayerItemVideoOutput(pixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
      ])
      item.add(next)
      observedItem = item
      output = next
    }
    guard let output else { return }
    let now = CACurrentMediaTime()
    let time = output.itemTime(forHostTime: now)
    if output.hasNewPixelBuffer(forItemTime: time),
       let buffer = output.copyPixelBuffer(forItemTime: time, itemTimeForDisplay: nil) {
      lastFrame = CIImage(cvPixelBuffer: buffer)
    } else if now - field.start > AuroraField.transitionDuration {
      return
    }
    guard let lastFrame, let drawable = view.currentDrawable,
          let command = queue?.makeCommandBuffer() else { return }
    let image = field.image(lastFrame, at: now, size: view.drawableSize)
    context.render(image, to: drawable.texture, commandBuffer: command,
                   bounds: image.extent, colorSpace: outputColorSpace)
    command.present(drawable)
    command.commit()
    if view.alpha < 1 { view.alpha = 1 }
  }
}
