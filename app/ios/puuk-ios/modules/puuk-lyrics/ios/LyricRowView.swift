import UIKit

private let dimWord = UIColor(red: 215/255, green: 215/255, blue: 225/255, alpha: 0.4)
private let sectionColor = UIColor(red: 1, green: 218/255, blue: 185/255, alpha: 1)

@MainActor
struct LyricTypography {
  let font: UIFont
  let lineHeight: CGFloat
  let spacing: CGFloat
  let top: CGFloat
  let bottom: CGFloat

  init(row: LyricRow, synced: Bool, scale: CGFloat) {
    if synced {
      font = .systemFont(ofSize: 23 * scale, weight: .bold)
      (lineHeight, spacing, top, bottom) = (33 * scale, -0.4, 24, 24)
    } else if row.type == "header" {
      font = .systemFont(ofSize: 14 * scale, weight: .bold)
      (lineHeight, spacing, top, bottom) = (ceil(font.lineHeight), 1.2, 22, 8)
    } else {
      font = .systemFont(ofSize: 21 * scale, weight: .semibold)
      (lineHeight, spacing, top, bottom) = (34 * scale, -0.3, 4, 4)
    }
  }

  func string(_ text: String) -> NSAttributedString {
    let paragraph = NSMutableParagraphStyle()
    paragraph.minimumLineHeight = lineHeight
    paragraph.maximumLineHeight = lineHeight
    paragraph.alignment = .left
    return NSAttributedString(string: text, attributes: [
      .font: font, .kern: spacing, .paragraphStyle: paragraph,
      .baselineOffset: (lineHeight - font.lineHeight) / 2
    ])
  }
}

struct LyricPiece {
  let string: NSAttributedString
  let frame: CGRect
  let segment: LyricSegment?
}

// Measure and draw with identical TextKit settings. A UILabel used as a live
// layer mask can otherwise clip a different wrap than boundingRect.
@MainActor
final class WrappedLyricText {
  @MainActor
  private struct Glyphs {
    let storage: NSTextStorage
    let manager = NSLayoutManager()
    let container: NSTextContainer

    init(string: NSAttributedString, width: CGFloat) {
      storage = NSTextStorage(attributedString: string)
      container = NSTextContainer(size: CGSize(width: width, height: .greatestFiniteMagnitude))
      container.lineFragmentPadding = 0
      container.maximumNumberOfLines = 0
      container.lineBreakMode = .byWordWrapping
      manager.addTextContainer(container)
      storage.addLayoutManager(manager)
      manager.ensureLayout(for: container)
    }
  }

  private enum Content {
    case deferred(NSAttributedString)
    case ready(Glyphs)
  }
  private var content: Content
  let size: CGSize

  init(string: NSAttributedString, width: CGFloat, lineHeight: CGFloat, measured: CGSize?) {
    if let measured {
      size = measured
      content = .deferred(string)
    } else {
      let glyphs = Glyphs(string: string, width: width)
      let height = glyphs.manager.usedRect(for: glyphs.container).maxY
      size = CGSize(width: width, height: ceil(max(lineHeight, height)))
      content = .ready(glyphs)
    }
  }

  func glyphMask() -> CALayer {
    let glyphs: Glyphs
    switch content {
    case .ready(let existing): glyphs = existing
    case .deferred(let string):
      glyphs = Glyphs(string: string, width: size.width)
      content = .ready(glyphs)
    }
    let image = UIGraphicsImageRenderer(size: size).image { _ in
      glyphs.manager.drawGlyphs(forGlyphRange: glyphs.manager.glyphRange(for: glyphs.container), at: .zero)
    }
    let mask = CALayer()
    mask.frame = CGRect(origin: .zero, size: size)
    mask.contents = image.cgImage
    mask.contentsScale = image.scale
    return mask
  }
}

struct LyricLayout {
  let y: CGFloat
  let height: CGFloat
  let pieces: [LyricPiece]
  private(set) var wrappedText: WrappedLyricText?
  var midY: CGFloat { y + height / 2 }

  @MainActor
  static func measure(_ rows: [LyricRow], synced: Bool, scale: CGFloat, width: CGFloat, top: CGFloat) -> [Self] {
    // One document, wrapping width and synced typography per pass. Only the
    // measured size is reusable. Every mounted occurrence owns its TextKit.
    var sizes: [Data: CGSize] = [:]
    var y = top
    return rows.map { row in
      let layout = Self(row: row, synced: synced, scale: scale, width: width, y: y, sizes: &sizes)
      y += layout.height
      return layout
    }
  }

  @MainActor
  private init(row: LyricRow, synced: Bool, scale: CGFloat, width: CGFloat, y: CGFloat, sizes: inout [Data: CGSize]) {
    self.y = y
    if row.type == "stanza" {
      height = 18
      pieces = []
      return
    }
    let style = LyricTypography(row: row, synced: synced, scale: scale)
    let options: NSStringDrawingOptions = [.usesLineFragmentOrigin, .usesFontLeading]
    let maxSize = CGSize(width: width, height: .greatestFiniteMagnitude)
    if row.hasWords, let segments = row.segments {
      // The original layout wraps whole segments, including the authored punctuation and spaces.
      var x: CGFloat = 0, top = style.top, bandHeight = style.lineHeight
      var parts: [LyricPiece] = []
      for segment in segments {
        let string = style.string(segment.text)
        let size = string.boundingRect(with: maxSize, options: options, context: nil).size
        let w = min(width, ceil(size.width))
        let h = max(ceil(style.lineHeight), ceil(size.height))
        if x > 0 && x + w > width {
          top += bandHeight
          x = 0
          bandHeight = style.lineHeight
        }
        let rect = CGRect(x: x, y: top, width: w, height: h)
        parts.append(LyricPiece(string: string, frame: rect, segment: segment))
        x += w
        bandHeight = max(bandHeight, h)
      }
      height = top + bandHeight + style.bottom
      pieces = parts
    } else if synced {
      let text = row.text ?? ""
      // Swift String equality would merge canonically equivalent spellings.
      let key = Data(text.utf8)
      let measured = sizes[key]
      let wrapped = WrappedLyricText(string: style.string(text), width: width,
                                    lineHeight: style.lineHeight, measured: measured)
      if measured == nil { sizes[key] = wrapped.size }
      wrappedText = wrapped
      height = style.top + wrapped.size.height + style.bottom
      pieces = []
    } else {
      let text = row.text ?? ""
      let string = style.string(row.type == "header" ? text.uppercased() : text)
      let h = max(ceil(style.lineHeight), ceil(string.boundingRect(with: maxSize, options: options, context: nil).height))
      height = style.top + h + style.bottom
      pieces = [LyricPiece(string: string, frame: CGRect(x: 0, y: style.top, width: width, height: h), segment: nil)]
    }
  }
}

@MainActor
private func label(for piece: LyricPiece) -> UILabel {
  let label = UILabel(frame: piece.frame)
  label.numberOfLines = 0
  label.attributedText = piece.string
  label.isAccessibilityElement = false
  return label
}

// Only a currently sounding word owns a gradient and glyph mask.
@MainActor
private final class LyricWord {
  let piece: LyricPiece
  let base: UILabel
  private var sweep: CAGradientLayer?
  private var past = false

  init(piece: LyricPiece, base: UILabel) {
    self.piece = piece
    self.base = base
  }

  func update(at ms: Double) {
    guard let segment = piece.segment else { return }
    let progress = segment.progress(at: ms)
    if (progress == 1) != past {
      past = progress == 1
      base.textColor = past ? .white : dimWord
    }
    guard progress > 0, progress < 1, base.bounds.width > 0, base.bounds.height > 0 else {
      sweep?.removeFromSuperlayer()
      sweep = nil
      return
    }
    let gradient: CAGradientLayer
    if let sweep { gradient = sweep } else {
      gradient = CAGradientLayer()
      gradient.frame = base.bounds
      let glyphs = label(for: piece)
      glyphs.frame = base.bounds
      glyphs.textColor = .white
      // Render a static alpha mask once for the interval. The letters never move.
      let image = UIGraphicsImageRenderer(bounds: base.bounds).image { ctx in
        glyphs.layer.render(in: ctx.cgContext)
      }
      let mask = CALayer()
      mask.frame = base.bounds
      mask.contents = image.cgImage
      gradient.mask = mask
      gradient.startPoint = CGPoint(x: 0, y: 0.5)
      gradient.endPoint = CGPoint(x: 1, y: 0.5)
      gradient.colors = [UIColor.white.cgColor, UIColor.white.withAlphaComponent(0).cgColor]
      base.layer.addSublayer(gradient)
      sweep = gradient
    }
    // Same 3x-wide gradient, stops .64/.70, translation (-2.1 + 1.2p) widths.
    gradient.startPoint = CGPoint(x: -0.18 + 1.2 * progress, y: 0.5)
    gradient.endPoint = CGPoint(x: 1.2 * progress, y: 0.5)
  }
}

final class LyricRowView: UIControl {
  let index: Int
  private let restingY: CGFloat
  private let words: [LyricWord]
  private let lineFill: UIView?

  init(index: Int, row: LyricRow, layout: LyricLayout, width: CGFloat, synced: Bool) {
    self.index = index
    restingY = layout.midY
    let labels = layout.pieces.map(label(for:))
    words = zip(layout.pieces, labels).compactMap { piece, label in
      piece.segment?.isWord == true ? LyricWord(piece: piece, base: label) : nil
    }
    lineFill = layout.wrappedText.map { UIView(frame: CGRect(origin: .zero, size: $0.size)) }
    super.init(frame: .zero)
    layer.anchorPoint = CGPoint(x: 0, y: 0.5)
    bounds.size = CGSize(width: width, height: layout.height)
    layer.position = CGPoint(x: 30, y: layout.midY)
    if let lineFill, let wrapped = layout.wrappedText {
      lineFill.frame.origin.y = (layout.height - wrapped.size.height) / 2
      lineFill.layer.mask = wrapped.glyphMask()
      lineFill.isUserInteractionEnabled = false
      addSubview(lineFill)
    }
    for label in labels {
      label.textColor = row.hasWords ? dimWord : row.type == "header" ? sectionColor : .white
      addSubview(label)
    }
    isAccessibilityElement = row.type != "stanza"
    accessibilityLabel = row.text
    accessibilityTraits = synced && row.time != nil ? .button : .staticText
    isUserInteractionEnabled = synced
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }

  override func accessibilityActivate() -> Bool {
    guard isUserInteractionEnabled else { return super.accessibilityActivate() }
    sendActions(for: .touchUpInside)
    return true
  }

  override var isHighlighted: Bool {
    didSet { for view in subviews { view.alpha = isHighlighted ? 0.8 : 1 } }
  }

  func updateWord(_ index: Int, at milliseconds: Double) {
    words[index].update(at: milliseconds)
  }

  func updateWords(at milliseconds: Double) {
    for word in words { word.update(at: milliseconds) }
  }

  func positionForLiner(_ offset: CGFloat, trail: CGFloat) {
    let y = restingY + offset
    if layer.position.y != y { layer.position.y = y }
    let strength = Float(min(0.42, abs(trail) * 0.055))
    if strength != layer.shadowOpacity {
      layer.shadowOpacity = strength
      layer.shadowColor = UIColor.white.cgColor
      layer.shadowRadius = 0.65
    }
    if strength > 0 { layer.shadowOffset = CGSize(width: 0, height: trail) }
  }

  func focus(active: Int, manual: Bool, positionShift: CGFloat?, animate: Bool) {
    let appearance = LyricAppearance(row: index, active: active, manual: manual)
    let spring = LyricSpring(row: index, active: active, manual: manual)
    let previous = layer.presentation() ?? layer
    let oldY = previous.position.y + (positionShift ?? 0)
    let oldScale = previous.transform.m11
    let oldOpacity = previous.opacity
    layer.removeAllAnimations()
    layer.position.y = restingY
    layer.shadowOpacity = 0
    layer.setAffineTransform(CGAffineTransform(scaleX: appearance.scale, y: appearance.scale))
    layer.opacity = appearance.opacity
    if let lineFill {
      let p = appearance.brightness
      let from: CGFloat = p < 0.55 ? 215 : 235
      let to: CGFloat = p < 0.55 ? 235 : 255
      let t = p < 0.55 ? p / 0.55 : (p - 0.55) / 0.45
      let rg = (from + (to - from) * t) / 255
      let b = p < 0.55 ? (225 + 20 * t) / 255 : (245 + 10 * t) / 255
      let a = p < 0.55 ? 0.65 + 0.2 * t : 0.85 + 0.15 * t
      let fill = lineFill.layer
      let previousColor = (fill.presentation() ?? fill).backgroundColor
      let color = UIColor(red: rg, green: rg, blue: b, alpha: a).cgColor
      fill.removeAnimation(forKey: "backgroundColor")
      fill.backgroundColor = color
      if animate, let previousColor, previousColor != color {
        let animation = springAnimation("backgroundColor", spring: spring, layer: fill)
        animation.fromValue = previousColor
        animation.toValue = color
        fill.add(animation, forKey: "backgroundColor")
      }
    }
    guard animate else { return }
    func transition(_ path: String, from: CGFloat, to: CGFloat) {
      guard abs(to - from) > 0.0001 else { return }
      let animation = springAnimation(path, spring: spring, layer: layer)
      animation.fromValue = from
      animation.toValue = to
      layer.add(animation, forKey: path)
    }
    if positionShift != nil { transition("position.y", from: oldY, to: restingY) }
    transition("transform.scale", from: oldScale, to: appearance.scale)
    transition("opacity", from: CGFloat(oldOpacity), to: CGFloat(appearance.opacity))
  }

  private func springAnimation(_ path: String, spring: LyricSpring, layer: CALayer) -> CASpringAnimation {
    let animation = CASpringAnimation(keyPath: path)
    animation.mass = spring.mass
    animation.stiffness = spring.stiffness
    animation.damping = spring.damping
    animation.beginTime = layer.convertTime(CACurrentMediaTime(), from: nil) + spring.delay
    animation.duration = animation.settlingDuration
    animation.fillMode = .backwards
    return animation
  }
}
