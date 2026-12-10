import AppKit
import Foundation
import ImageIO

private let input = FileHandle.standardInput
private let output = FileHandle.standardOutput

private func writeMessage(_ message: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: message) else { return }
    var length = UInt32(data.count).littleEndian
    output.write(Data(bytes: &length, count: 4))
    output.write(data)
}

private func readBytes(_ length: Int) throws -> Data? {
    var bytes = Data()
    while bytes.count < length {
        guard let chunk = try input.read(upToCount: length - bytes.count), !chunk.isEmpty else { return nil }
        bytes.append(chunk)
    }
    return bytes
}

private func readMessage() throws -> [String: Any]? {
    guard let header = try readBytes(4) else { return nil }
    let length = Int(header.withUnsafeBytes { $0.loadUnaligned(as: UInt32.self) }.littleEndian)
    guard (1...16_777_216).contains(length), let payload = try readBytes(length) else { return nil }
    return try JSONSerialization.jsonObject(with: payload) as? [String: Any]
}

private final class OverlayPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

private final class TabButton: NSButton {
    var marked = false { didSet { needsDisplay = true } }
    var preview: NSImage? { didSet { needsDisplay = true } }
    var icon: NSImage? { didSet { needsDisplay = true } }
    var stale = false

    override var isFlipped: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func draw(_ dirtyRect: NSRect) {
        let dark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let ink = dark ? NSColor.white : NSColor.black
        if marked {
            let selection = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 12, yRadius: 12)
            ink.withAlphaComponent(dark ? 0.16 : 0.10).setFill()
            selection.fill()
            ink.withAlphaComponent(dark ? 0.20 : 0.14).setStroke()
            selection.lineWidth = 1
            selection.stroke()
        }

        let frame = NSRect(x: 9, y: 9, width: bounds.width - 18, height: bounds.height - 41)
        let thumbnail = NSBezierPath(roundedRect: frame, xRadius: 7, yRadius: 7)
        ink.withAlphaComponent(0.06).setFill()
        thumbnail.fill()
        if let preview {
            let scale = max(frame.width / preview.size.width, frame.height / preview.size.height)
            let size = NSSize(width: preview.size.width * scale, height: preview.size.height * scale)
            let imageFrame = NSRect(x: frame.midX - size.width / 2, y: frame.maxY - size.height,
                                    width: size.width, height: size.height)
            NSGraphicsContext.saveGraphicsState()
            thumbnail.addClip()
            preview.draw(in: imageFrame, from: .zero, operation: .sourceOver, fraction: stale ? 0.60 : 1)
            NSGraphicsContext.restoreGraphicsState()
        } else {
            let configuration = NSImage.SymbolConfiguration(paletteColors: [.secondaryLabelColor])
            let placeholder = NSImage(systemSymbolName: "macwindow", accessibilityDescription: nil)?
                .withSymbolConfiguration(configuration)
            placeholder?.draw(in: NSRect(x: frame.midX - 17, y: frame.midY - 17, width: 34, height: 34))
        }
        ink.withAlphaComponent(dark ? 0.08 : 0.12).setStroke()
        thumbnail.lineWidth = 1
        thumbnail.stroke()

        let paragraph = NSMutableParagraphStyle()
        paragraph.alignment = .left
        paragraph.lineBreakMode = .byTruncatingTail
        let symbol = NSImage.SymbolConfiguration(paletteColors: [.secondaryLabelColor])
        let fallback = NSImage(systemSymbolName: "globe", accessibilityDescription: nil)?.withSymbolConfiguration(symbol)
        (icon ?? fallback)?.draw(in: NSRect(x: 10, y: bounds.height - 24, width: 16, height: 16))
        (title as NSString).draw(in: NSRect(x: 32, y: bounds.height - 25, width: bounds.width - 42, height: 17), withAttributes: [
            .font: NSFont.systemFont(ofSize: 12.5),
            .foregroundColor: NSColor.labelColor,
            .paragraphStyle: paragraph,
        ])
    }
}

private final class PanelHost: NSObject {
    private let panel = OverlayPanel(
        contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false
    )
    private var buttons: [TabButton] = []
    private var nonce: String?
    private var frontApp: String?
    private var scroll: NSScrollView?
    private var rowFrames: [NSRect] = []
    private var hasPreview = false
    private let previews = NSCache<NSString, NSImage>()
    private var shiftTimer: Timer?
    private var shiftHeld = false

    override init() {
        super.init()
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.hasShadow = true
        panel.level = .floating
        panel.animationBehavior = .none
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary, .transient]
        previews.countLimit = 32
        previews.totalCostLimit = 32 * 1024 * 1024
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector: #selector(focusChanged), name: NSWorkspace.didActivateApplicationNotification, object: nil
        )
    }

    func receive(_ message: [String: Any]) {
        switch message["type"] as? String {
        case "hello":
            writeMessage(["type": "ready", "version": 1, "thumbnailCache": true])
        case "previewStore":
            if let key = message["key"] as? String, let image = decodePreview(message),
               let bitmap = image.representations.first {
                previews.setObject(image, forKey: key as NSString, cost: bitmap.pixelsWide * bitmap.pixelsHigh * 4)
            }
        case "previewDrop":
            if let key = message["key"] as? String { previews.removeObject(forKey: key as NSString) }
        case "show":
            show(message)
        case "select":
            if message["nonce"] as? String == nonce, let index = message["selected"] as? Int { select(index) }
        case "thumbnail":
            setThumbnail(message)
        case "icon":
            if message["nonce"] as? String == nonce,
               let index = message["index"] as? Int, buttons.indices.contains(index) {
                buttons[index].icon = decodeImage(message["image"] as? String, maxPixels: 32)
            }
        case "hide":
            if message["nonce"] as? String == nonce { hide() }
        default:
            break
        }
    }

    private func show(_ message: [String: Any]) {
        guard let id = message["nonce"] as? String,
              let tabs = message["tabs"] as? [[String: Any]], !tabs.isEmpty,
              let bounds = message["bounds"] as? [String: Double],
              let left = bounds["left"], let top = bounds["top"],
              let browserWidth = bounds["width"], let browserHeight = bounds["height"],
              let primary = NSScreen.screens.first else { return }
        let origin = NSPoint(x: left, y: primary.frame.maxY - top - browserHeight)
        let browser = NSRect(origin: origin, size: NSSize(width: browserWidth, height: browserHeight))
        let screen = NSScreen.screens.first(where: { $0.frame.contains(NSPoint(x: browser.midX, y: browser.midY)) }) ?? primary
        let visible = screen.visibleFrame
        let cell = NSSize(width: 216, height: 165)
        let pad: CGFloat = 14
        let gap: CGFloat = 6
        let maxWidth = max(cell.width + pad * 2, min(browser.width, visible.width) - 24)
        let columns = min(tabs.count, 5, max(1, Int((maxWidth - pad * 2 + gap) / (cell.width + gap))))
        let rows = (tabs.count + columns - 1) / columns
        let width = pad * 2 + CGFloat(columns) * (cell.width + gap) - gap
        let contentHeight = pad * 2 + CGFloat(rows) * (cell.height + gap) - gap
        let height = min(contentHeight, max(120, min(browser.height, visible.height) - 48))
        let x = max(visible.minX, min(browser.midX - width / 2, visible.maxX - width))
        let y = max(visible.minY, min(browser.midY - height / 2, visible.maxY - height))
        panel.setFrame(NSRect(x: x, y: y, width: width, height: height), display: false)
        let effect = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: width, height: height))
        effect.material = .popover
        effect.blendingMode = .behindWindow
        effect.state = .active
        effect.wantsLayer = true
        effect.layer?.cornerRadius = 16
        effect.layer?.masksToBounds = true
        let dark = effect.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let tint = NSColor(white: dark ? 0.14 : 0.96, alpha: 0.85)
        let backdrop = NSView(frame: effect.bounds)
        backdrop.wantsLayer = true
        backdrop.layer?.backgroundColor = tint.cgColor
        effect.addSubview(backdrop)
        let scroller = NSScrollView(frame: effect.bounds)
        scroller.drawsBackground = false
        scroller.hasVerticalScroller = height < contentHeight
        scroller.scrollerStyle = .overlay
        let document = NSView(frame: NSRect(x: 0, y: 0, width: width, height: contentHeight))
        scroller.documentView = document
        effect.addSubview(scroller)
        panel.contentView = effect
        scroll = scroller
        rowFrames = []
        var cachedIndexes: [Int] = []
        buttons = tabs.enumerated().map { index, tab in
            let row = index / columns
            let rowCount = min(columns, tabs.count - row * columns)
            let rowOffset = CGFloat(columns - rowCount) * (cell.width + gap) / 2
            let frame = NSRect(x: pad + rowOffset + CGFloat(index % columns) * (cell.width + gap),
                               y: contentHeight - pad - cell.height - CGFloat(row) * (cell.height + gap),
                               width: cell.width, height: cell.height)
            rowFrames.append(frame)
            let button = TabButton(frame: frame)
            button.isBordered = false
            button.tag = index
            button.target = self
            button.action = #selector(picked(_:))
            button.title = (tab["title"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "（無題）"
            button.icon = decodeImage(tab["icon"] as? String, maxPixels: 32)
            button.setButtonType(.momentaryChange)
            if let key = tab["cacheKey"] as? String, let preview = previews.object(forKey: key as NSString) {
                button.stale = tab["stale"] as? Bool ?? false
                button.preview = preview
                cachedIndexes.append(index)
            }
            document.addSubview(button)
            return button
        }
        nonce = id
        hasPreview = !cachedIndexes.isEmpty
        let before = NSWorkspace.shared.frontmostApplication?.bundleIdentifier
        frontApp = before
        select(message["selected"] as? Int ?? 0)
        panel.orderFrontRegardless()
        shiftTimer?.invalidate()
        shiftTimer = nil
        if message["nativeShift"] as? Bool == true {
            shiftHeld = isControlShift(NSEvent.modifierFlags)
            let timer = Timer(timeInterval: 0.012, repeats: true) { [weak self] _ in
                self?.pollShift()
            }
            RunLoop.main.add(timer, forMode: .common)
            shiftTimer = timer
        }
        writeMessage([
            "type": "shown", "nonce": id, "borderless": !panel.styleMask.contains(.titled),
            "transparent": !panel.isOpaque, "focused": panel.isKeyWindow,
            "frontAppUnchanged": before == NSWorkspace.shared.frontmostApplication?.bundleIdentifier,
            "shown": panel.isVisible,
            "cachedIndexes": cachedIndexes,
        ])
    }

    private func decodePreview(_ message: [String: Any]) -> NSImage? {
        decodeImage(message["image"] as? String, maxPixels: 640)
    }

    private func decodeImage(_ encoded: String?, maxPixels: Int) -> NSImage? {
        guard let encoded, let data = Data(base64Encoded: encoded),
              let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixels,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        guard let bitmap = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return NSImage(cgImage: bitmap, size: .zero)
    }

    private func setThumbnail(_ message: [String: Any]) {
        guard message["nonce"] as? String == nonce,
              let index = message["index"] as? Int, buttons.indices.contains(index) else { return }
        let cached = (message["cacheKey"] as? String).flatMap { previews.object(forKey: $0 as NSString) }
        guard let image = cached ?? decodePreview(message) else { return }
        buttons[index].stale = message["stale"] as? Bool ?? false
        buttons[index].preview = image
        if !hasPreview {
            hasPreview = true
            writeMessage(["type": "previewReady", "nonce": message["nonce"] as? String ?? "", "index": index])
        }
    }

    private func select(_ index: Int) {
        guard buttons.indices.contains(index) else { return }
        for (i, button) in buttons.enumerated() {
            if button.marked != (i == index) { button.marked = i == index }
        }
        scroll?.documentView?.scrollToVisible(rowFrames[index])
    }

    private func hide() {
        shiftTimer?.invalidate()
        shiftTimer = nil
        panel.orderOut(nil)
        nonce = nil
        panel.contentView = nil
        scroll = nil
        buttons.removeAll()
        rowFrames.removeAll()
    }

    private func isControlShift(_ flags: NSEvent.ModifierFlags) -> Bool {
        // Karabiner の Ctrl 解放通知は Command + Shift を生成する。
        flags.contains([.control, .shift]) && flags.intersection([.command, .option]).isEmpty
    }

    private func pollShift() {
        guard let nonce else { return }
        let pressed = isControlShift(NSEvent.modifierFlags)
        guard pressed != shiftHeld else { return }
        shiftHeld = pressed
        writeMessage(["type": pressed ? "shiftDown" : "shiftUp", "nonce": nonce])
    }

    @objc private func picked(_ sender: TabButton) {
        guard let nonce else { return }
        writeMessage(["type": "picked", "nonce": nonce, "index": sender.tag])
    }

    @objc private func focusChanged() {
        guard let nonce, NSWorkspace.shared.frontmostApplication?.bundleIdentifier != frontApp else { return }
        hide()
        writeMessage(["type": "dismissed", "nonce": nonce])
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
private let host = PanelHost()
DispatchQueue.global(qos: .userInitiated).async {
    do {
        while let message = try readMessage() {
            DispatchQueue.main.async { host.receive(message) }
        }
    } catch {
        FileHandle.standardError.write(Data("Native panel protocol: \(error)\n".utf8))
    }
    DispatchQueue.main.async { app.terminate(nil) }
}
app.run()
