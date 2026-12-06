// 生成 App 图标：swiftc 编译后运行 `make-icon <输出目录>`，
// 在 <输出目录>/AppIcon.iconset/ 里产出 iconutil 需要的 10 个 PNG。

import AppKit
import ImageIO

func die(_ message: String) -> Never {
    FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
    exit(1)
}

let iconSizes: [(name: String, pixels: Int)] = [
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024),
]

guard CommandLine.arguments.count == 2 else {
    die("用法：make-icon <输出目录>（会在里面建 AppIcon.iconset）")
}
let outputDir = CommandLine.arguments[1]
let iconsetDir = outputDir + "/AppIcon.iconset"
try? FileManager.default.removeItem(atPath: iconsetDir)
do {
    try FileManager.default.createDirectory(atPath: iconsetDir, withIntermediateDirectories: true)
} catch {
    die("建不了输出目录 \(iconsetDir)：\(error)")
}

// —— 1024 主图：用 NSBitmapImageRep 明确按 1 点 = 1 像素画（NSImage.lockFocus 在 Retina 下尺寸会翻倍）——
// 只从 NSGraphicsContext 取 CGContext，全程用 CoreGraphics 画，不碰 NSGraphicsContext 的状态栈。
let canvas = 1024
guard let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil, pixelsWide: canvas, pixelsHigh: canvas,
    bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
    colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0),
    let bitmapContext = NSGraphicsContext(bitmapImageRep: rep) else {
    die("建 1024 像素画布失败")
}
rep.size = NSSize(width: canvas, height: canvas)
let ctx = bitmapContext.cgContext

// 主体 824，四边各留 100（macOS 图标网格）
let shapeRect = CGRect(x: 100, y: 100, width: 824, height: 824)

/// 超椭圆（|x/a|^n + |y/b|^n = 1，n≈5）近似系统的连续曲率圆角方块。
func superellipsePath(in rect: CGRect, exponent: CGFloat) -> CGPath {
    let path = CGMutablePath()
    let steps = 720
    let a = rect.width / 2, b = rect.height / 2
    for i in 0...steps {
        let t = CGFloat(i) / CGFloat(steps) * 2 * CGFloat.pi
        let cosT = cos(t), sinT = sin(t)
        let x = rect.midX + a * (cosT < 0 ? -1 : 1) * pow(abs(cosT), 2 / exponent)
        let y = rect.midY + b * (sinT < 0 ? -1 : 1) * pow(abs(sinT), 2 / exponent)
        let point = CGPoint(x: x, y: y)
        if i == 0 {
            path.move(to: point)
        } else {
            path.addLine(to: point)
        }
    }
    path.closeSubpath()
    return path
}

let shape = superellipsePath(in: shapeRect, exponent: 5)
ctx.addPath(shape)
ctx.clip() // 四角之外全透明，投影也不能漏出去

let sRGB = CGColorSpace(name: CGColorSpace.sRGB)!
func rgbColor(_ red: CGFloat, _ green: CGFloat, _ blue: CGFloat, _ alpha: CGFloat) -> CGColor {
    CGColor(colorSpace: sRGB, components: [red, green, blue, alpha])!
}

// 底色：靛蓝渐变，上亮下暗
ctx.saveGState()
let background = CGGradient(
    colorsSpace: sRGB,
    colors: [rgbColor(0.53, 0.57, 1.0, 1), rgbColor(0.24, 0.22, 0.78, 1)] as CFArray,
    locations: [0, 1])!
ctx.drawLinearGradient(background, start: CGPoint(x: 512, y: 924), end: CGPoint(x: 512, y: 100), options: [])
ctx.restoreGState()

// 顶部叠一层白色柔光
ctx.saveGState()
let glow = CGGradient(
    colorsSpace: sRGB,
    colors: [rgbColor(1, 1, 1, 0.28), rgbColor(1, 1, 1, 0)] as CFArray,
    locations: [0, 1])!
ctx.drawLinearGradient(glow, start: CGPoint(x: 512, y: 924), end: CGPoint(x: 512, y: 480), options: [])
ctx.restoreGState()

// 中间白色粗圆头折线（「调用轨迹」的脉冲形）：横线—尖峰向上—落到基线下方—回到基线—横线
let pulse = CGMutablePath()
pulse.move(to: CGPoint(x: 240, y: 560))
pulse.addLine(to: CGPoint(x: 380, y: 560))
pulse.addLine(to: CGPoint(x: 470, y: 330))
pulse.addLine(to: CGPoint(x: 560, y: 750))
pulse.addLine(to: CGPoint(x: 650, y: 560))
pulse.addLine(to: CGPoint(x: 784, y: 560))
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -12), blur: 26, color: rgbColor(0, 0, 0, 0.30))
ctx.addPath(pulse)
ctx.setStrokeColor(rgbColor(1, 1, 1, 1))
ctx.setLineWidth(88) // 约为画布宽度的 8.6%，保证小尺寸看得清
ctx.setLineCap(.round)
ctx.setLineJoin(.round)
ctx.strokePath()
ctx.restoreGState()

let masterPath = iconsetDir + "/icon_512x512@2x.png"
guard let png = rep.representation(using: .png, properties: [:]) else {
    die("1024 主图转 PNG 失败")
}
do {
    try png.write(to: URL(fileURLWithPath: masterPath))
} catch {
    die("写 \(masterPath) 失败：\(error)")
}

// —— 其余尺寸用 ImageIO 从主图缩出来 ——
guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: masterPath) as CFURL, nil) else {
    die("读 \(masterPath) 失败")
}
for entry in iconSizes where entry.name != "icon_512x512@2x.png" {
    let options: [CFString: Any] = [
        kCGImageSourceThumbnailMaxPixelSize: entry.pixels,
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
    ]
    guard let thumbnail = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
          let destination = CGImageDestinationCreateWithURL(
            URL(fileURLWithPath: iconsetDir + "/" + entry.name) as CFURL,
            "public.png" as CFString, 1, nil) else {
        die("缩 \(entry.name) 失败")
    }
    CGImageDestinationAddImage(destination, thumbnail, nil)
    guard CGImageDestinationFinalize(destination) else {
        die("写 \(entry.name) 失败")
    }
}

print("图标已生成：\(iconsetDir)")
