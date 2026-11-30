import AppKit
import CoreGraphics
import Foundation
import ImageIO

guard CommandLine.arguments.count >= 2 else {
    fputs("Usage: swift optimize-art.swift <art-dir>\n", stderr)
    exit(1)
}

let dirURL = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let maxWidth: CGFloat = 1280.0
let jpegQuality: CGFloat = 0.80

let files = try FileManager.default.contentsOfDirectory(at: dirURL, includingPropertiesForKeys: nil)
for file in files where ["jpg", "jpeg"].contains(file.pathExtension.lowercased()) {
    guard let src = CGImageSourceCreateWithURL(file as CFURL, nil),
          let cgImage = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        continue
    }
    let origW = CGFloat(cgImage.width)
    let origH = CGFloat(cgImage.height)
    let scale = origW > maxWidth ? (maxWidth / origW) : 1.0
    let targetW = max(1, Int((origW * scale).rounded()))
    let targetH = max(1, Int((origH * scale).rounded()))

    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
        data: nil,
        width: targetW,
        height: targetH,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
    ) else { continue }

    ctx.interpolationQuality = .high
    ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: targetW, height: targetH))
    guard let resized = ctx.makeImage() else { continue }

    let rep = NSBitmapImageRep(cgImage: resized)
    guard let outData = rep.representation(using: .jpeg, properties: [.compressionFactor: jpegQuality]) else {
        continue
    }
    try outData.write(to: file, options: .atomic)
}
