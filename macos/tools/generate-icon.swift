import AppKit
import CoreGraphics
import Foundation

// Renders icons/icon.svg geometry into a macOS .iconset directory.
// SVG coordinates: 96x96 viewBox
// - Squircle background: x=0,y=0,w=96,h=96,rx=22 fill=#1f1d2b
// - Sun circle: cx=48,cy=58,r=22 gradient(#ffb347 top -> #ff7a59 bottom)
// - Horizon mask rect: x=14,y=58,w=68,h=24 fill=#1f1d2b
// - Bar 1: x=18,y=62,w=60,h=5,rx=2.5 fill=#f4f1ea
// - Bar 2: x=26,y=72,w=44,h=5,rx=2.5 fill=#f4f1ea opacity=0.6

func color(hex: UInt32, alpha: CGFloat = 1.0) -> CGColor {
    let r = CGFloat((hex >> 16) & 0xff) / 255.0
    let g = CGFloat((hex >> 8) & 0xff) / 255.0
    let b = CGFloat(hex & 0xff) / 255.0
    return CGColor(srgbRed: r, green: g, blue: b, alpha: alpha)
}

func renderIcon(pixelSize: Int) -> NSBitmapImageRep? {
    let size = CGFloat(pixelSize)
    guard let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: pixelSize,
        pixelsHigh: pixelSize,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    ) else { return nil }

    guard let nsCtx = NSGraphicsContext(bitmapImageRep: rep) else { return nil }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = nsCtx
    let ctx = nsCtx.cgContext

    ctx.clear(CGRect(x: 0, y: 0, width: size, height: size))

    // Flip Y so coordinates match the 96x96 SVG top-left origin.
    ctx.translateBy(x: 0, y: size)
    ctx.scaleBy(x: size / 96.0, y: -size / 96.0)

    // macOS icon padding convention (~8.3% inset inside 1024 canvas for full-bleed squircle)
    // Apply subtle margin so the icon matches macOS squircle proportions cleanly.
    ctx.translateBy(x: 6.0, y: 6.0)
    ctx.scaleBy(x: 84.0 / 96.0, y: 84.0 / 96.0)

    let bgPath = CGPath(
        roundedRect: CGRect(x: 0, y: 0, width: 96, height: 96),
        cornerWidth: 22,
        cornerHeight: 22,
        transform: nil
    )
    ctx.saveGState()
    ctx.addPath(bgPath)
    ctx.clip()

    ctx.setFillColor(color(hex: 0x1f1d2b))
    ctx.fill(CGRect(x: 0, y: 0, width: 96, height: 96))

    // Sun circle clipped with linear vertical gradient (#ffb347 at y=36 -> #ff7a59 at y=80)
    ctx.saveGState()
    let sunRect = CGRect(x: 48 - 22, y: 58 - 22, width: 44, height: 44)
    ctx.addEllipse(in: sunRect)
    ctx.clip()
    let space = CGColorSpace(name: CGColorSpace.sRGB)!
    let colors = [color(hex: 0xffb347), color(hex: 0xff7a59)] as CFArray
    if let grad = CGGradient(colorsSpace: space, colors: colors, locations: [0.0, 1.0]) {
        ctx.drawLinearGradient(
            grad,
            start: CGPoint(x: 48, y: 36),
            end: CGPoint(x: 48, y: 80),
            options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
        )
    }
    ctx.restoreGState()

    // Horizon mask
    ctx.setFillColor(color(hex: 0x1f1d2b))
    ctx.fill(CGRect(x: 14, y: 58, width: 68, height: 24))

    // Horizon bars
    ctx.setFillColor(color(hex: 0xf4f1ea, alpha: 1.0))
    ctx.addPath(CGPath(
        roundedRect: CGRect(x: 18, y: 62, width: 60, height: 5),
        cornerWidth: 2.5,
        cornerHeight: 2.5,
        transform: nil
    ))
    ctx.fillPath()

    ctx.setFillColor(color(hex: 0xf4f1ea, alpha: 0.6))
    ctx.addPath(CGPath(
        roundedRect: CGRect(x: 26, y: 72, width: 44, height: 5),
        cornerWidth: 2.5,
        cornerHeight: 2.5,
        transform: nil
    ))
    ctx.fillPath()

    ctx.restoreGState()
    NSGraphicsContext.restoreGraphicsState()
    return rep
}

guard CommandLine.arguments.count >= 2 else {
    fputs("Usage: swift generate-icon.swift <output.icns>\n", stderr)
    exit(1)
}

let outURL = URL(fileURLWithPath: CommandLine.arguments[1])
try FileManager.default.createDirectory(at: outURL.deletingLastPathComponent(), withIntermediateDirectories: true)

let specs: [(String, Int)] = [
    ("icp4", 16),
    ("ic11", 32),
    ("icp5", 32),
    ("ic12", 64),
    ("ic07", 128),
    ("ic13", 256),
    ("ic08", 256),
    ("ic14", 512),
    ("ic09", 512),
    ("ic10", 1024),
]

var cachedPNGs: [Int: Data] = [:]
var body = Data()

func appendUInt32BE(_ value: UInt32, to data: inout Data) {
    var be = value.bigEndian
    withUnsafeBytes(of: &be) { data.append(contentsOf: $0) }
}

for (osType, px) in specs {
    let png: Data
    if let existing = cachedPNGs[px] {
        png = existing
    } else {
        guard let rep = renderIcon(pixelSize: px),
              let rendered = rep.representation(using: .png, properties: [:]) else {
            fputs("Failed to render \(px)x\(px)\n", stderr)
            exit(1)
        }
        cachedPNGs[px] = rendered
        png = rendered
    }
    let typeBytes = Array(osType.utf8)
    precondition(typeBytes.count == 4)
    body.append(contentsOf: typeBytes)
    appendUInt32BE(UInt32(8 + png.count), to: &body)
    body.append(png)
}

var icns = Data("icns".utf8)
appendUInt32BE(UInt32(8 + body.count), to: &icns)
icns.append(body)
try icns.write(to: outURL, options: .atomic)
