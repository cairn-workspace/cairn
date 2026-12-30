import { readFileSync } from 'node:fs';
import { analyzeFrameSequence } from '../../gates/ui-flicker-detector.mjs';

export function buildSwiftUnionWindowDetectorSource() {
  return `import CoreGraphics
import Foundation

let pidSet = Set(
  CommandLine.arguments[1]
    .split(separator: ",")
    .compactMap { Int($0.trimmingCharacters(in: .whitespaces)) }
)
let excluded = ["Raycast", "Finder", "Dock", "Window Server", "Control Center", "Notification Center", "Safari"]
let list = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]] ?? []
let screenBounds = CGDisplayBounds(CGMainDisplayID())

var found = false
var minX = Double.greatestFiniteMagnitude
var minY = Double.greatestFiniteMagnitude
var maxX = -Double.greatestFiniteMagnitude
var maxY = -Double.greatestFiniteMagnitude
var primaryPid = 0
var primaryOwner = ""
var primaryWid = 0
var primaryArea = 0.0

for w in list {
  let owner = (w[kCGWindowOwnerName as String] as? String) ?? ""
  if excluded.contains(where: { owner.localizedCaseInsensitiveContains($0) }) { continue }
  let ownerPid = (w[kCGWindowOwnerPID as String] as? Int) ?? -1
  if !pidSet.contains(ownerPid) { continue }
  let layer = (w[kCGWindowLayer as String] as? Int) ?? -1
  if layer < 0 || layer > 103 { continue }
  let alpha = (w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
  if alpha <= 0.01 { continue }
  guard let bounds = w[kCGWindowBounds as String] as? [String: Any] else { continue }
  let x = (bounds["X"] as? NSNumber)?.doubleValue ?? 0
  let y = (bounds["Y"] as? NSNumber)?.doubleValue ?? 0
  let width = (bounds["Width"] as? NSNumber)?.doubleValue ?? 0
  let height = (bounds["Height"] as? NSNumber)?.doubleValue ?? 0
  if width >= 40 && height >= 40 {
    let right = x + width
    let bottom = y + height
    minX = min(minX, x)
    minY = min(minY, y)
    maxX = max(maxX, right)
    maxY = max(maxY, bottom)
    let area = width * height
    if layer == 0 && area > primaryArea {
      primaryArea = area
      primaryPid = ownerPid
      primaryOwner = owner
      primaryWid = (w[kCGWindowNumber as String] as? Int) ?? 0
    } else if primaryArea == 0.0 && area > primaryArea {
      primaryPid = ownerPid
      primaryOwner = owner
      primaryWid = (w[kCGWindowNumber as String] as? Int) ?? 0
    }
    found = true
  }
}

guard found else { exit(1) }
let clampedX = max(screenBounds.minX, minX)
let clampedY = max(screenBounds.minY, minY)
let clampedMaxX = min(screenBounds.maxX, maxX)
let clampedMaxY = min(screenBounds.maxY, maxY)
let finalW = Int((clampedMaxX - clampedX).rounded())
let finalH = Int((clampedMaxY - clampedY).rounded())
if finalW < 200 || finalH < 200 { exit(1) }
print("\\(Int(clampedX.rounded())),\\(Int(clampedY.rounded())),\\(finalW),\\(finalH)|wid=\\(primaryWid)|owner=\\(primaryOwner)|pid=\\(primaryPid)")
exit(0)
`;
}

export function buildSwiftUnionWindowDetectorScript() {
  return `swift - "$pid_csv" <<'SWIFT'\n${buildSwiftUnionWindowDetectorSource()}SWIFT`;
}

export function buildSwiftSckRecorderSource() {
  return `import AVFoundation
import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import ScreenCaptureKit

final class SckMp4Recorder: NSObject, SCStreamOutput, SCStreamDelegate {
  private let writer: AVAssetWriter
  private let videoInput: AVAssetWriterInput
  private let handshakeDir: String
  private let outQueue = DispatchQueue(label: "cairn.sck.recorder")
  private var sessionStarted = false
  private var wroteStartMarker = false
  private var frameCount = 0
  private var stopped = false
  private var startPts: CMTime = .zero
  private let finishSem = DispatchSemaphore(value: 0)
  private var streamError: Error?

  init(outputURL: URL, width: Int, height: Int, handshakeDir: String) throws {
    self.handshakeDir = handshakeDir
    try? FileManager.default.removeItem(at: outputURL)
    self.writer = try AVAssetWriter(outputURL: outputURL, fileType: .mp4)
    let settings: [String: Any] = [
      AVVideoCodecKey: AVVideoCodecType.h264,
      AVVideoWidthKey: width,
      AVVideoHeightKey: height,
      AVVideoCompressionPropertiesKey: [
        AVVideoAverageBitRateKey: max(1_500_000, width * height * 3),
        AVVideoExpectedSourceFrameRateKey: 30,
      ],
    ]
    let input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
    input.expectsMediaDataInRealTime = true
    guard writer.canAdd(input) else {
      throw NSError(domain: "cairn.sck", code: 1, userInfo: [NSLocalizedDescriptionKey: "Cannot add AVAssetWriterInput"])
    }
    writer.add(input)
    self.videoInput = input
    super.init()
  }

  func startWriter() throws {
    guard writer.startWriting() else {
      throw writer.error ?? NSError(domain: "cairn.sck", code: 2, userInfo: [NSLocalizedDescriptionKey: "AVAssetWriter failed to start"])
    }
  }

  func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .screen else { return }
    guard CMSampleBufferIsValid(sampleBuffer) else { return }
    guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
          let statusRaw = attachments.first?[.status] as? Int,
          let status = SCFrameStatus(rawValue: statusRaw),
          status == .complete else {
      return
    }
    outQueue.sync {
      if self.stopped { return }
      let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
      if !self.sessionStarted {
        self.writer.startSession(atSourceTime: pts)
        self.startPts = pts
        self.sessionStarted = true
      }
      if self.videoInput.isReadyForMoreMediaData {
        if self.videoInput.append(sampleBuffer) {
          self.frameCount += 1
          if !self.wroteStartMarker {
            self.wroteStartMarker = true
            let marker = URL(fileURLWithPath: self.handshakeDir).appendingPathComponent("recording-started")
            try? "ok\\n".data(using: .utf8)?.write(to: marker)
          }
        }
      }
    }
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    outQueue.sync {
      self.streamError = error
    }
    finishSem.signal()
  }

  func finish(stream: SCStream) async -> (frames: Int, error: Error?) {
    try? await stream.stopCapture()
    var frames = 0
    var err: Error? = nil
    outQueue.sync {
      self.stopped = true
      frames = self.frameCount
      err = self.streamError
    }
    if self.sessionStarted {
      self.videoInput.markAsFinished()
      await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
        self.writer.finishWriting { cont.resume() }
      }
      if err == nil && self.writer.status == .failed {
        err = self.writer.error
      }
    } else {
      self.writer.cancelWriting()
      if err == nil {
        err = NSError(domain: "cairn.sck", code: 3, userInfo: [NSLocalizedDescriptionKey: "No video frames received from ScreenCaptureKit"])
      }
    }
    let stopMarker = URL(fileURLWithPath: self.handshakeDir).appendingPathComponent("recording-stopped")
    try? "ok\\n".data(using: .utf8)?.write(to: stopMarker)
    return (frames, err)
  }
}

func makeEven(_ value: Int, minimum: Int = 2) -> Int {
  let clamped = max(minimum, value)
  return clamped % 2 == 0 ? clamped : clamped - 1
}

let args = Array(CommandLine.arguments.dropFirst())
if args.count < 6 {
  fputs("Usage: cairn-sck-record <pid_csv> <x,y,w,h> <duration_sec> <out_mp4> <handshake_dir> <test_pid> [target_wid]\\n", stderr)
  exit(2)
}

let pidSet = Set(args[0].split(separator: ",").compactMap { Int32($0.trimmingCharacters(in: .whitespaces)) })
let rectParts = args[1].split(separator: ",").compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
guard rectParts.count == 4 else {
  fputs("Invalid rect argument: \\(args[1])\\n", stderr)
  exit(2)
}
let durationSec = max(2.0, Double(args[2]) ?? 12.0)
let outMp4Path = args[3]
let handshakeDir = args[4]
let testPid = Int32(args[5]) ?? 0
let targetWid = args.count >= 7 ? UInt32(args[6]) ?? 0 : 0

var stopRequested: sig_atomic_t = 0
signal(SIGINT) { _ in stopRequested = 1 }
signal(SIGTERM) { _ in stopRequested = 1 }

try? FileManager.default.createDirectory(atPath: handshakeDir, withIntermediateDirectories: true)

let exitSem = DispatchSemaphore(value: 0)
var exitCode: Int32 = 0
let strongBgColor = CGColor(gray: 0.96, alpha: 1.0)

Task {
  do {
    var display: SCDisplay? = nil
    var matchingApps: [SCRunningApplication] = []
    var windowFallback: [SCWindow] = []
    for _ in 0..<25 {
      let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
      display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ?? content.displays.first
      matchingApps = content.applications.filter { pidSet.contains($0.processID) }
      let matchingAppPids = Set(matchingApps.map { $0.processID })
      windowFallback = content.windows.filter { win in
        if targetWid > 0 && win.windowID == targetWid { return true }
        guard let ownerPid = win.owningApplication?.processID else { return false }
        return pidSet.contains(ownerPid) && !matchingAppPids.contains(ownerPid)
      }
      if display != nil && (!matchingApps.isEmpty || !windowFallback.isEmpty) {
        break
      }
      try? await Task.sleep(nanoseconds: 150_000_000)
    }
    guard let display else {
      fputs("SCK_ERROR: no display found\\n", stderr)
      exitCode = 1
      exitSem.signal()
      return
    }
    if matchingApps.isEmpty && windowFallback.isEmpty {
      fputs("SCK_ERROR: no ScreenCaptureKit app/window matched pids=\\(args[0]) wid=\\(targetWid)\\n", stderr)
      exitCode = 1
      exitSem.signal()
      return
    }

    let filter: SCContentFilter
    if !matchingApps.isEmpty {
      filter = SCContentFilter(display: display, including: matchingApps, exceptingWindows: [])
    } else {
      filter = SCContentFilter(desktopIndependentWindow: windowFallback[0])
    }

    let displayBounds = display.frame
    let rx = max(displayBounds.minX, rectParts[0])
    let ry = max(displayBounds.minY, rectParts[1])
    let rMaxX = min(displayBounds.maxX, rectParts[0] + rectParts[2])
    let rMaxY = min(displayBounds.maxY, rectParts[1] + rectParts[3])
    let srcW = max(200.0, rMaxX - rx)
    let srcH = max(200.0, rMaxY - ry)

    let maxOutW = 1280.0
    let scale = srcW > maxOutW ? (maxOutW / srcW) : 1.0
    let outW = makeEven(Int((srcW * scale).rounded()), minimum: 200)
    let outH = makeEven(Int((srcH * scale).rounded()), minimum: 200)

    let cfg = SCStreamConfiguration()
    cfg.sourceRect = CGRect(x: rx - displayBounds.minX, y: ry - displayBounds.minY, width: srcW, height: srcH)
    cfg.width = outW
    cfg.height = outH
    cfg.minimumFrameInterval = CMTime(value: 1, timescale: 30)
    cfg.pixelFormat = kCVPixelFormatType_32BGRA
    cfg.backgroundColor = strongBgColor
    cfg.showsCursor = true
    cfg.queueDepth = 6

    let recorder = try SckMp4Recorder(outputURL: URL(fileURLWithPath: outMp4Path), width: outW, height: outH, handshakeDir: handshakeDir)
    try recorder.startWriter()

    let stream = SCStream(filter: filter, configuration: cfg, delegate: recorder)
    try stream.addStreamOutput(recorder, type: .screen, sampleHandlerQueue: DispatchQueue(label: "cairn.sck.samples"))
    try await stream.startCapture()

    let testDonePath = URL(fileURLWithPath: handshakeDir).appendingPathComponent("test-done.json").path
    let startTime = Date()
    while true {
      if stopRequested != 0 { break }
      if Date().timeIntervalSince(startTime) >= durationSec { break }
      if FileManager.default.fileExists(atPath: testDonePath) {
        try? await Task.sleep(nanoseconds: 450_000_000)
        break
      }
      if testPid > 0 && kill(testPid, 0) != 0 {
        try? await Task.sleep(nanoseconds: 250_000_000)
        break
      }
      try? await Task.sleep(nanoseconds: 100_000_000)
    }

    let result = await recorder.finish(stream: stream)
    if let err = result.error {
      fputs("SCK_ERROR: \\(err.localizedDescription)\\n", stderr)
      exitCode = 1
    } else {
      print("SCK_RECORD_OK frames=\\(result.frames) size=\\(outW)x\\(outH) apps=\\(matchingApps.count)")
      exitCode = 0
    }
  } catch {
    fputs("SCK_ERROR: \\(error.localizedDescription)\\n", stderr)
    exitCode = 1
  }
  exitSem.signal()
}
exitSem.wait()
exit(exitCode)
`;
}

export function buildSwiftFlickerProbeScript() {
  return `swift - "$REMOTE_MP4" "$REMOTE_FRAMES/flicker-probe.raw" "$REMOTE_FRAMES/flicker-probe.json" <<'FLICKER_SWIFT'
import AVFoundation
import CoreGraphics
import Foundation

let argv = CommandLine.arguments
let mp4Path = argv[1]
let rawOutPath = argv[2]
let metaOutPath = argv[3]
let targetW = 160
let targetH = 90
let fps = 6.0

let asset = AVURLAsset(url: URL(fileURLWithPath: mp4Path))
let durationSec = CMTimeGetSeconds(asset.duration)
guard durationSec > 0 else {
  fputs("FLICKER_PROBE_ERROR: zero duration\\n", stderr)
  exit(1)
}
let gen = AVAssetImageGenerator(asset: asset)
gen.appliesPreferredTrackTransform = true
gen.maximumSize = CGSize(width: targetW, height: targetH)
gen.requestedTimeToleranceBefore = CMTime(seconds: 0.05, preferredTimescale: 600)
gen.requestedTimeToleranceAfter = CMTime(seconds: 0.05, preferredTimescale: 600)

let graySpace = CGColorSpaceCreateDeviceGray()
let totalFrames = max(1, Int(ceil(durationSec * fps)))
var rawData = Data(capacity: totalFrames * targetW * targetH)
var framePixels = [UInt8](repeating: 0, count: targetW * targetH)
var extractedCount = 0

for idx in 0..<totalFrames {
  let t = min(max(0.0, Double(idx) / fps), max(0.0, durationSec - 0.02))
  let cmTime = CMTime(seconds: t, preferredTimescale: 600)
  guard let cg = try? gen.copyCGImage(at: cmTime, actualTime: nil) else { continue }
  framePixels.withUnsafeMutableBytes { ptr in
    guard let ctx = CGContext(
      data: ptr.baseAddress,
      width: targetW,
      height: targetH,
      bitsPerComponent: 8,
      bytesPerRow: targetW,
      space: graySpace,
      bitmapInfo: CGImageAlphaInfo.none.rawValue
    ) else { return }
    ctx.interpolationQuality = .low
    ctx.draw(cg, in: CGRect(x: 0, y: 0, width: targetW, height: targetH))
  }
  rawData.append(contentsOf: framePixels)
  extractedCount += 1
}

try rawData.write(to: URL(fileURLWithPath: rawOutPath))
let meta: [String: Any] = [
  "width": targetW,
  "height": targetH,
  "fps": fps,
  "durationSec": durationSec,
  "frameCount": extractedCount,
]
let metaData = try JSONSerialization.data(withJSONObject: meta, options: [.prettyPrinted])
try metaData.write(to: URL(fileURLWithPath: metaOutPath))
print("FLICKER_PROBE_OK frames=\\(extractedCount)")
FLICKER_SWIFT`;
}

export function buildSwiftCompareStitchScript() {
  return `swift - "$BEFORE_DIR" "$AFTER_DIR" "$OUT_DIR" <<'COMPARE_SWIFT'
import AppKit
import AVFoundation
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let argv = CommandLine.arguments
let beforeDir = argv[1]
let afterDir = argv[2]
let outDir = argv[3]
let fm = FileManager.default
try fm.createDirectory(atPath: outDir, withIntermediateDirectories: true)

func loadCG(_ path: String) -> CGImage? {
  guard fm.fileExists(atPath: path),
        let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil) else { return nil }
  return CGImageSourceCreateImageAtIndex(src, 0, nil)
}

func savePNG(_ cg: CGImage, to path: String) throws {
  guard let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL, UTType.png.identifier as CFString, 1, nil) else {
    throw NSError(domain: "compare", code: 1, userInfo: [NSLocalizedDescriptionKey: "failed to create PNG dest"])
  }
  CGImageDestinationAddImage(dest, cg, nil)
  if !CGImageDestinationFinalize(dest) {
    throw NSError(domain: "compare", code: 2, userInfo: [NSLocalizedDescriptionKey: "failed to finalize PNG"])
  }
}

func rgbaBytes(_ cg: CGImage, width: Int, height: Int) -> [UInt8] {
  var buf = [UInt8](repeating: 0, count: width * height * 4)
  let cs = CGColorSpaceCreateDeviceRGB()
  buf.withUnsafeMutableBytes { ptr in
    if let ctx = CGContext(
      data: ptr.baseAddress,
      width: width,
      height: height,
      bitsPerComponent: 8,
      bytesPerRow: width * 4,
      space: cs,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) {
      ctx.draw(cg, in: CGRect(x: 0, y: 0, width: width, height: height))
    }
  }
  return buf
}

func drawLabel(_ text: String, in rect: CGRect, bgColor: NSColor, textColor: NSColor, ctx: CGContext) {
  ctx.saveGState()
  ctx.setFillColor(bgColor.cgColor)
  ctx.fill(rect)
  ctx.restoreGState()
  NSGraphicsContext.saveGraphicsState()
  let nsCtx = NSGraphicsContext(cgContext: ctx, flipped: false)
  NSGraphicsContext.current = nsCtx
  let attrs: [NSAttributedString.Key: Any] = [
    .font: NSFont.monospacedSystemFont(ofSize: 16, weight: .semibold),
    .foregroundColor: textColor,
  ]
  let str = NSAttributedString(string: text, attributes: attrs)
  let size = str.size()
  str.draw(at: NSPoint(x: rect.minX + 12, y: rect.minY + (rect.height - size.height) / 2.0))
  NSGraphicsContext.restoreGraphicsState()
}

func listStepPngs(_ dir: String) -> [String] {
  guard let entries = try? fm.contentsOfDirectory(atPath: dir) else { return [] }
  return entries.filter { $0.hasSuffix(".png") && !$0.hasPrefix("compare-") }.sorted()
}

let beforePngs = Set(listStepPngs(beforeDir))
let afterPngs = Set(listStepPngs(afterDir))
let allNames = Array(beforePngs.union(afterPngs)).sorted()

var stepEntries: [[String: Any]] = []
var maxDiffPct = 0.0
var comparedCount = 0

for name in allNames {
  let stepId = String(name.dropLast(4))
  let bImg = loadCG("\\(beforeDir)/\\(name)")
  let aImg = loadCG("\\(afterDir)/\\(name)")
  let targetW = max(bImg?.width ?? 0, aImg?.width ?? 0)
  let targetH = max(bImg?.height ?? 0, aImg?.height ?? 0)
  if targetW <= 0 || targetH <= 0 { continue }

  var diffPct = 0.0
  var compared = false
  if let b = bImg, let a = aImg {
    let dw = min(320, max(1, targetW))
    let dh = min(200, max(1, targetH))
    let bPx = rgbaBytes(b, width: dw, height: dh)
    let aPx = rgbaBytes(a, width: dw, height: dh)
    let totalPx = dw * dh
    var changedPx = 0
    for i in 0..<totalPx {
      let idx = i * 4
      let dr = abs(Int(bPx[idx]) - Int(aPx[idx]))
      let dg = abs(Int(bPx[idx + 1]) - Int(aPx[idx + 1]))
      let db = abs(Int(bPx[idx + 2]) - Int(aPx[idx + 2]))
      if dr > 10 || dg > 10 || db > 10 {
        changedPx += 1
      }
    }
    diffPct = Double(changedPx) * 100.0 / Double(totalPx)
    if diffPct > maxDiffPct { maxDiffPct = diffPct }
    compared = true
    comparedCount += 1
  }

  let headerH = 38
  let gap = 8
  let canvasW = targetW * 2 + gap
  let canvasH = targetH + headerH
  let cs = CGColorSpaceCreateDeviceRGB()
  guard let ctx = CGContext(
    data: nil,
    width: canvasW,
    height: canvasH,
    bitsPerComponent: 8,
    bytesPerRow: 0,
    space: cs,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
  ) else { continue }
  ctx.setFillColor(NSColor(calibratedWhite: 0.94, alpha: 1.0).cgColor)
  ctx.fill(CGRect(x: 0, y: 0, width: canvasW, height: canvasH))

  let diffLabel = compared ? String(format: "diff=%.2f%%", diffPct) : "new-surface"
  drawLabel("BEFORE · \\(stepId)", in: CGRect(x: 0, y: targetH, width: targetW, height: headerH), bgColor: NSColor(calibratedRed: 0.16, green: 0.16, blue: 0.18, alpha: 1.0), textColor: .white, ctx: ctx)
  drawLabel("AFTER · \\(stepId) (\\(diffLabel))", in: CGRect(x: targetW + gap, y: targetH, width: targetW, height: headerH), bgColor: NSColor(calibratedRed: 0.08, green: 0.36, blue: 0.24, alpha: 1.0), textColor: .white, ctx: ctx)

  if let b = bImg {
    ctx.draw(b, in: CGRect(x: 0, y: 0, width: targetW, height: targetH))
  } else {
    drawLabel("No before capture", in: CGRect(x: 0, y: 0, width: targetW, height: targetH), bgColor: NSColor(calibratedWhite: 0.9, alpha: 1.0), textColor: NSColor.darkGray, ctx: ctx)
  }
  if let a = aImg {
    ctx.draw(a, in: CGRect(x: targetW + gap, y: 0, width: targetW, height: targetH))
  } else {
    drawLabel("No after capture", in: CGRect(x: targetW + gap, y: 0, width: targetW, height: targetH), bgColor: NSColor(calibratedWhite: 0.9, alpha: 1.0), textColor: NSColor.darkGray, ctx: ctx)
  }

  let outPng = "\\(outDir)/compare-\\(stepId).png"
  if let finalImg = ctx.makeImage() {
    try savePNG(finalImg, to: outPng)
  }
  stepEntries.append([
    "stepId": stepId,
    "png": "compare-\\(stepId).png",
    "hasBefore": bImg != nil,
    "hasAfter": aImg != nil,
    "diffPct": (diffPct * 100.0).rounded() / 100.0,
  ])
}

let beforeMp4 = "\\(beforeDir)/recording.mp4"
let afterMp4 = "\\(afterDir)/recording.mp4"
let outCompareMp4 = "\\(outDir)/compare-before-after.mp4"
var videoStitched = false

if fm.fileExists(atPath: beforeMp4), fm.fileExists(atPath: afterMp4) {
  let bAsset = AVURLAsset(url: URL(fileURLWithPath: beforeMp4))
  let aAsset = AVURLAsset(url: URL(fileURLWithPath: afterMp4))
  if let bTrack = bAsset.tracks(withMediaType: .video).first,
     let aTrack = aAsset.tracks(withMediaType: .video).first {
    let duration = max(bAsset.duration, aAsset.duration)
    let panelW: CGFloat = 640
    let panelH: CGFloat = 400
    let renderSize = CGSize(width: panelW * 2, height: panelH)
    let comp = AVMutableComposition()
    if let cb = comp.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid),
       let ca = comp.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid) {
      let bRange = CMTimeRange(start: .zero, duration: min(bAsset.duration, duration))
      let aRange = CMTimeRange(start: .zero, duration: min(aAsset.duration, duration))
      try cb.insertTimeRange(bRange, of: bTrack, at: .zero)
      try ca.insertTimeRange(aRange, of: aTrack, at: .zero)

      let bNat = bTrack.naturalSize.applying(bTrack.preferredTransform)
      let aNat = aTrack.naturalSize.applying(aTrack.preferredTransform)
      let bScale = min(panelW / max(1, abs(bNat.width)), panelH / max(1, abs(bNat.height)))
      let aScale = min(panelW / max(1, abs(aNat.width)), panelH / max(1, abs(aNat.height)))

      let bLayer = AVMutableVideoCompositionLayerInstruction(assetTrack: cb)
      bLayer.setTransform(bTrack.preferredTransform.concatenating(CGAffineTransform(scaleX: bScale, y: bScale)), at: .zero)

      let aLayer = AVMutableVideoCompositionLayerInstruction(assetTrack: ca)
      aLayer.setTransform(
        aTrack.preferredTransform
          .concatenating(CGAffineTransform(scaleX: aScale, y: aScale))
          .concatenating(CGAffineTransform(translationX: panelW, y: 0)),
        at: .zero
      )

      let inst = AVMutableVideoCompositionInstruction()
      inst.timeRange = CMTimeRange(start: .zero, duration: duration)
      inst.layerInstructions = [bLayer, aLayer]

      let vComp = AVMutableVideoComposition()
      vComp.renderSize = renderSize
      vComp.frameDuration = CMTime(value: 1, timescale: 30)
      vComp.instructions = [inst]

      try? fm.removeItem(atPath: outCompareMp4)
      if let exporter = AVAssetExportSession(asset: comp, presetName: AVAssetExportPreset1280x720) {
        exporter.outputURL = URL(fileURLWithPath: outCompareMp4)
        exporter.outputFileType = .mp4
        exporter.shouldOptimizeForNetworkUse = true
        exporter.videoComposition = vComp
        let sem = DispatchSemaphore(value: 0)
        exporter.exportAsynchronously { sem.signal() }
        sem.wait()
        if exporter.status == .completed {
          videoStitched = true
        }
      }
    }
  }
}

let summary: [String: Any] = [
  "comparedCount": comparedCount,
  "maxDiffPct": (maxDiffPct * 100.0).rounded() / 100.0,
  "videoStitched": videoStitched,
  "compareVideo": videoStitched ? "compare-before-after.mp4" : NSNull(),
  "steps": stepEntries,
]
let json = try JSONSerialization.data(withJSONObject: summary, options: [.prettyPrinted])
try json.write(to: URL(fileURLWithPath: "\\(outDir)/compare-summary.json"))
print("COMPARE_STITCH_OK maxDiffPct=\\(String(format: "%.2f", maxDiffPct)) videoStitched=\\(videoStitched)")
COMPARE_SWIFT`;
}

export function evaluateFlickerProbeBuffer(rawBuffer, meta = {}) {
  const width = Number(meta.width ?? 160);
  const height = Number(meta.height ?? 90);
  const fps = Number(meta.fps ?? 6);
  const frameSize = width * height;
  if (!Buffer.isBuffer(rawBuffer) || frameSize <= 0) {
    throw new Error('Invalid flicker probe buffer or dimensions');
  }
  const count = Math.floor(rawBuffer.length / frameSize);
  const frames = [];
  for (let i = 0; i < count; i += 1) {
    frames.push({
      timestampMs: Math.round((i * 1000) / fps),
      width,
      height,
      pixels: new Uint8Array(rawBuffer.buffer, rawBuffer.byteOffset + i * frameSize, frameSize),
    });
  }
  return analyzeFrameSequence(frames);
}

export function runFlickerProbeAnalysis(rawPath, metaPath) {
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  const rawBuffer = readFileSync(rawPath);
  return evaluateFlickerProbeBuffer(rawBuffer, meta);
}

export function buildCompareStitchShellScript({
  remoteBefore,
  remoteAfter,
  remoteOut,
  withTrap = false,
}) {
  const quote = (v) => `'${String(v).replaceAll("'", "'\\''")}'`;
  const trapLine = withTrap
    ? `trap 'rm -rf "$BEFORE_DIR" "$AFTER_DIR" "$OUT_DIR"' EXIT INT TERM\n`
    : '';
  return `#!/usr/bin/env bash
set -euo pipefail
BEFORE_DIR=${quote(remoteBefore)}
AFTER_DIR=${quote(remoteAfter)}
OUT_DIR=${quote(remoteOut)}
${trapLine}${buildSwiftCompareStitchScript()}
`;
}

export function evaluateCompareResult({
  summary,
  afterFlicker,
  allowZeroDiff = false,
  newSurface = false,
  allowFlicker = false,
} = {}) {
  const maxDiffPct = Number(summary?.maxDiffPct ?? 0);
  if (!newSurface && !allowZeroDiff && !(maxDiffPct > 0)) {
    throw new Error(
      `Compare rejected: maxDiffPct=${maxDiffPct}% (before and after captures are identical; capture did not hit the visual change). Pass --allow-zero-diff only for intentional no-op baseline checks or --new-surface for brand-new screens.`,
    );
  }
  if (afterFlicker && afterFlicker.ok === false && !allowFlicker) {
    const reasons = Array.isArray(afterFlicker.reasons)
      ? afterFlicker.reasons.join(', ')
      : 'unknown';
    throw new Error(
      `Compare rejected: after recording failed flicker/flash gate (${reasons}). Fix the flash/layout jump or pass --allow-flicker only with explicit justification.`,
    );
  }
  return {
    ok: true,
    maxDiffPct,
    afterFlickerOk: afterFlicker ? afterFlicker.ok === true : null,
  };
}
