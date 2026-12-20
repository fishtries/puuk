// Run with swiftc modules/puuk-background-downloads/ios/MediaFileCheck.swift tests/offline/main.swift -o /tmp/puuk-file-check
import Foundation

func testMediaFiles() throws {
  let fs = FileManager.default
  let root = fs.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
  let directory = root.appendingPathComponent("media", isDirectory: true)
  try fs.createDirectory(at: directory, withIntermediateDirectories: true)
  defer { try? fs.removeItem(at: root) }

  let valid = directory.appendingPathComponent("abc-123.mp3")
  try Data([1, 2, 3]).write(to: valid)
  try fs.createSymbolicLink(at: directory.appendingPathComponent("f.mp3"), withDestinationURL: valid)
  try fs.createDirectory(at: directory.appendingPathComponent("d.mp3"), withIntermediateDirectories: true)
  try Data([1, 2, 3]).write(to: root.appendingPathComponent("a.mp3"))
  let paths = ["media/abc-123.mp3", "media/a.mp3", "media/abc-123.mp3",
               "media/f.mp3", "media/d.mp3", "media/../a.mp3", "media/abc-123.mp3\0.mp3",
               "media/abc-123.mp3", "media/abc-123.mp3"]
  let checked = try MediaFileCheck.mismatches(
    in: directory.path, paths: paths, bytes: [3, 3, 1, 3, 3, 3, 3, 0, 3]
  )
  precondition(checked == [1, 2, 3, 4, 5, 6, 7])
  let page = Array(repeating: paths[0], count: 256)
  let sizes = Array(repeating: 3, count: page.count)
  let good = try MediaFileCheck.mismatches(in: directory.path, paths: page, bytes: sizes)
  precondition(good.isEmpty)
  try Data([1]).write(to: valid)
  let short = try MediaFileCheck.mismatches(in: directory.path, paths: page, bytes: sizes)
  precondition(short == Array(page.indices))
  try fs.removeItem(at: valid)
  let absent = try MediaFileCheck.mismatches(in: directory.path, paths: [paths[0]], bytes: [3])
  precondition(absent == [0])

  for invalid in [page, page + [paths[0]]] {
    do {
      _ = try MediaFileCheck.mismatches(in: directory.path, paths: invalid, bytes: sizes + [3])
      preconditionFailure("Mismatched lengths and oversized batches must fail")
    } catch MediaFileCheck.CheckError.invalidBatch {}
  }
  let alias = root.appendingPathComponent("alias")
  try fs.createSymbolicLink(at: alias, withDestinationURL: directory)
  for unavailable in [alias, root.appendingPathComponent("missing")] {
    do {
      _ = try MediaFileCheck.mismatches(in: unavailable.path, paths: [paths[0]], bytes: [3])
      preconditionFailure("Directory could not be opened safely")
    } catch MediaFileCheck.CheckError.unavailable {}
  }
}

try testMediaFiles()
print("Offline media file checks passed")
