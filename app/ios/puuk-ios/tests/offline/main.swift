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

func testDirectoryBytes() throws {
  let fs = FileManager.default
  let root = fs.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
  let media = root.appendingPathComponent("media", isDirectory: true)
  try fs.createDirectory(at: media, withIntermediateDirectories: true)
  defer { try? fs.removeItem(at: root) }
  func check(_ expected: Int) throws {
    let size = try MediaFileCheck.directoryBytes(in: media.path)
    precondition(size == expected)
  }
  func requireFallback(_ url: URL) throws {
    do {
      _ = try MediaFileCheck.directoryBytes(in: url.path)
      preconditionFailure("Incomplete or non-flat directory must use the recursive fallback")
    } catch MediaFileCheck.CheckError.unavailable {}
  }
  try check(0)
  let track = media.appendingPathComponent("a.mp3")
  try Data([1, 2, 3]).write(to: track)
  try Data([4, 5]).write(to: media.appendingPathComponent(".hidden"))
  try Data([6]).write(to: media.appendingPathComponent("обложка 🎵.jpg"))
  try Data().write(to: media.appendingPathComponent(String(repeating: "a", count: 250)))
  try check(6)
  try Data([1]).write(to: track)
  try check(4)
  let link = media.appendingPathComponent("link")
  try fs.createSymbolicLink(at: link, withDestinationURL: track)
  try requireFallback(media)
  try fs.removeItem(at: link)
  try fs.removeItem(at: track)
  try check(3)
  try fs.createDirectory(at: link, withIntermediateDirectories: false)
  try requireFallback(media)
  let alias = root.appendingPathComponent("alias")
  try fs.createSymbolicLink(at: alias, withDestinationURL: media)
  try requireFallback(alias)
  try requireFallback(root.appendingPathComponent("missing"))
}

func testOfflineCovers() throws {
  let fs = FileManager.default
  let root = fs.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
  let documents = root.appendingPathComponent("Documents", isDirectory: true)
  let offline = documents.appendingPathComponent("puuk-offline", isDirectory: true)
  let covers = offline.appendingPathComponent("covers", isDirectory: true)
  let key = String(repeating: "0123456789abcdef", count: 4)
  let name = key + ".jpg"
  let cover = covers.appendingPathComponent(name)
  func present(_ candidate: String) -> Bool {
    MediaFileCheck.hasOfflineCover(in: documents.path, name: candidate)
  }
  try fs.createDirectory(at: root, withIntermediateDirectories: true)
  defer { try? fs.removeItem(at: root) }
  precondition(!present(name))
  try fs.createDirectory(at: covers, withIntermediateDirectories: true)
  precondition(!present(name))
  try Data([1]).write(to: cover)
  precondition(present(name))
  try Data().write(to: cover)
  precondition(!present(name))
  try fs.removeItem(at: cover)
  try fs.createDirectory(at: cover, withIntermediateDirectories: false)
  precondition(!present(name))
  try fs.removeItem(at: cover)
  let outside = offline.appendingPathComponent(name)
  try Data([1]).write(to: outside)
  try fs.createSymbolicLink(at: cover, withDestinationURL: outside)
  precondition(!present(name))
  try fs.removeItem(at: cover)
  try Data([2]).write(to: cover)
  precondition(present(name))

  // Malformed names must fail even when they refer to real, nonempty files.
  for invalid in [key.uppercased() + ".jpg", key + ".JPG", key + ".png",
                  String(name.dropFirst()), "a" + name, "g" + name.dropFirst(),
                  "é" + name.dropFirst(2), key + ".jpg.bak"] {
    try Data([1]).write(to: covers.appendingPathComponent(invalid))
    precondition(!present(invalid))
  }
  for invalid in ["", "./" + name, "../" + name, cover.path, name + "\0.jpg"] {
    precondition(!present(invalid))
  }

  // A replaced directory must be re-opened, even if its old contents still exist.
  for directory in [covers, offline, documents] {
    let moved = root.appendingPathComponent("moved", isDirectory: true)
    try fs.moveItem(at: directory, to: moved)
    precondition(!present(name))
    try fs.createSymbolicLink(at: directory, withDestinationURL: moved)
    precondition(!present(name))
    try fs.removeItem(at: directory)
    try fs.moveItem(at: moved, to: directory)
    precondition(present(name))
  }
  try fs.removeItem(at: cover)
  precondition(!present(name))
}

try testOfflineCovers()
try testDirectoryBytes()
try testMediaFiles()
print("Offline media file checks passed")
