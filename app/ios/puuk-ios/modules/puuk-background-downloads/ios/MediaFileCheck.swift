#if canImport(Darwin)
import Darwin
#else
import Glibc
#endif

// Only inspect Puuk's published audio. No file contents, cleanup or SQLite
// mutations cross this boundary. JS confirms any mismatch against the index.
enum MediaFileCheck {
  enum CheckError: Error { case invalidBatch, unavailable }

  static func mismatches(in directory: String, paths: [String], bytes: [Int]) throws -> [Int] {
    guard paths.count == bytes.count, paths.count <= 256 else { throw CheckError.invalidBatch }
    let fd = open(directory, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard fd >= 0 else { throw CheckError.unavailable }
    defer { close(fd) }

    return paths.indices.filter { index in
      let path = paths[index]
      guard path.hasPrefix("media/"), path.hasSuffix(".mp3"), bytes[index] > 0 else { return true }
      let name = path.dropFirst(6)
      let stem = name.dropLast(4).utf8
      guard !stem.isEmpty, stem.allSatisfy({ $0 == 45 || (48...57).contains($0) || (97...102).contains($0) })
        else { return true }
      var info = stat()
      return String(name).withCString {
        fstatat(fd, $0, &info, AT_SYMLINK_NOFOLLOW) != 0 ||
          (info.st_mode & mode_t(S_IFMT)) != mode_t(S_IFREG) || info.st_size != bytes[index]
      }
    }
  }
}
