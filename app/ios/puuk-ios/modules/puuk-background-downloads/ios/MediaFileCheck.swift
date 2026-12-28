#if canImport(Darwin)
import Darwin
#else
import Glibc
#endif

// Only inspect Puuk's offline files. No file contents, cleanup or SQLite
// mutations cross this boundary. JS confirms any mismatch against the index.
enum MediaFileCheck {
  enum CheckError: Error { case invalidBatch, unavailable }

  // Documents comes from the OS. Reopen each directory on every probe so
  // replacing a folder or symlinking an intermediate component cannot hide a miss.
  static func hasOfflineCover(in documents: String, name: String) -> Bool {
    let bytes = name.utf8
    guard bytes.count == 68, bytes.suffix(4).elementsEqual(".jpg".utf8),
          bytes.prefix(64).allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
          !documents.hasSuffix("/") else { return false }

    let flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC
    let base = open(documents, flags)
    guard base >= 0 else { return false }
    defer { close(base) }
    let offline = openat(base, "puuk-offline", flags)
    guard offline >= 0 else { return false }
    defer { close(offline) }
    let covers = openat(offline, "covers", flags)
    guard covers >= 0 else { return false }
    defer { close(covers) }

    var info = stat()
    return fstatat(covers, name, &info, AT_SYMLINK_NOFOLLOW) == 0 &&
      info.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG) && info.st_size > 0
  }

  // The audio and cover folders are flat. Sum logical sizes, including
  // unindexed and hidden files, without allocating an attributes dictionary
  // for each entry. An incomplete scan must never authorize a download.
  static func directoryBytes(in directory: String) throws -> Int {
    guard let offset = MemoryLayout<dirent>.offset(of: \.d_name) else { throw CheckError.unavailable }
    let fd = open(directory, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard fd >= 0 else { throw CheckError.unavailable }
    guard let stream = fdopendir(fd) else {
      close(fd)
      throw CheckError.unavailable
    }
    defer { closedir(stream) }

    var total = 0
    while true {
      errno = 0
      guard let entry = readdir(stream) else {
        guard errno == 0 else { throw CheckError.unavailable }
        return total
      }
      // readdir's name is valid until the next call, even for short records.
      let name = UnsafeRawPointer(entry).advanced(by: offset).assumingMemoryBound(to: CChar.self)
      if name[0] == 46 && (name[1] == 0 || (name[1] == 46 && name[2] == 0)) { continue }
      var info = stat()
      guard fstatat(fd, name, &info, AT_SYMLINK_NOFOLLOW) == 0,
            info.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG),
            let size = Int(exactly: info.st_size), size >= 0, size <= Int.max - total
      else { throw CheckError.unavailable }
      total += size
    }
  }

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
