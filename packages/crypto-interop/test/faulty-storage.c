/*
 * Test only: makes the server's storage slow or full. Preloaded into rime-server, it reads
 * STORAGE_FAULT_FILE, which holds "<milliseconds> <full: 0 to 3> [word]", at each call on a file in
 * RIME_DATA_DIR. It waits that long after every fsync/fdatasync. When full, a write to any file but those of
 * local.db fails with ENOSPC. So a row is stored in local.db and its write to main.db fails. With a word,
 * that starts only after the word was written to the log of local.db, so that the test can choose the row.
 * With 2, the writes to local.db fail too. With 3, only the writes to local.db fail, once the word was
 * written to the log of main.db: that commit completes, and local.db cannot confirm it.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

struct fault {
  char file[PATH_MAX];
  long ms;
  int full;
  char after[32];
};

/* Reads the file's name and the setting. Returns 0 for a file outside the server's data directory. */
static int read_fault(int fd, struct fault *fault) {
  const char *data = getenv("RIME_DATA_DIR"), *setting = getenv("STORAGE_FAULT_FILE");
  char link[64], path[PATH_MAX];
  snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
  ssize_t length = readlink(link, path, sizeof path - 1);
  if (data == NULL || setting == NULL || length < 0) return 0;
  path[length] = 0;
  size_t prefix = strlen(data);
  if (strncmp(path, data, prefix) != 0 || path[prefix] != '/') return 0;
  strcpy(fault->file, path + prefix + 1);
  FILE *file = fopen(setting, "r");
  if (file == NULL) return 0;
  fault->after[0] = 0;
  int read = fscanf(file, "%ld %d %31s", &fault->ms, &fault->full, fault->after);
  fclose(file);
  return read >= 2;
}

static int slow(int fd, const char *name) {
  int (*sync)(int) = (int (*)(int))dlsym(RTLD_NEXT, name);
  int result = sync(fd), saved = errno;
  struct fault fault;
  if (read_fault(fd, &fault) && fault.ms > 0) {
    struct timespec wait = {fault.ms / 1000, fault.ms % 1000 * 1000000L};
    nanosleep(&wait, NULL);
  }
  errno = saved;
  return result;
}

int fsync(int fd) { return slow(fd, "fsync"); }
int fdatasync(int fd) { return slow(fd, "fdatasync"); }

static int refused(int fd, const void *bytes, size_t count) {
  /* Only the server's one writer thread writes to these files. */
  static int written = 0;
  struct fault fault;
  if (!read_fault(fd, &fault)) return 0;
  if (!fault.full) return written = 0;
  const char *log = fault.full == 3 ? "main.db-wal" : "local.db-wal";
  if (strcmp(fault.file, log) == 0 && memmem(bytes, count, fault.after, strlen(fault.after)) != NULL)
    written = 1;
  if (fault.full == 2) return 1;
  if (fault.full == 3) return strncmp(fault.file, "local.db", 8) == 0 && written;
  return strncmp(fault.file, "local.db", 8) != 0 && (fault.after[0] == 0 || written);
}

ssize_t pwrite64(int fd, const void *bytes, size_t count, off64_t offset) {
  ssize_t (*next)(int, const void *, size_t, off64_t) =
    (ssize_t (*)(int, const void *, size_t, off64_t))dlsym(RTLD_NEXT, "pwrite64");
  if (refused(fd, bytes, count)) return errno = ENOSPC, -1;
  return next(fd, bytes, count, offset);
}

ssize_t write(int fd, const void *bytes, size_t count) {
  ssize_t (*next)(int, const void *, size_t) = (ssize_t (*)(int, const void *, size_t))dlsym(RTLD_NEXT, "write");
  if (refused(fd, bytes, count)) return errno = ENOSPC, -1;
  return next(fd, bytes, count);
}
