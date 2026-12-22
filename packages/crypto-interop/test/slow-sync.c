/*
 * Test only: makes the server's storage slow. Preloaded into rime-server, it waits after every
 * fsync/fdatasync of a file in RIME_DATA_DIR for the milliseconds written in SLOW_SYNC_FILE.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

static int slow(int fd, const char *name) {
  int (*sync)(int) = (int (*)(int))dlsym(RTLD_NEXT, name);
  int result = sync(fd);
  const char *data = getenv("RIME_DATA_DIR"), *setting = getenv("SLOW_SYNC_FILE");
  char link[64], path[PATH_MAX];
  snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
  ssize_t length = readlink(link, path, sizeof path - 1);
  if (data == NULL || setting == NULL || length < 0) return result;
  path[length] = 0;
  if (strncmp(path, data, strlen(data)) != 0) return result;
  long ms = 0;
  FILE *file = fopen(setting, "r");
  if (file != NULL) {
    if (fscanf(file, "%ld", &ms) != 1) ms = 0;
    fclose(file);
  }
  struct timespec wait = {ms / 1000, ms % 1000 * 1000000L};
  if (ms > 0) nanosleep(&wait, NULL);
  return result;
}

int fsync(int fd) { return slow(fd, "fsync"); }
int fdatasync(int fd) { return slow(fd, "fdatasync"); }
