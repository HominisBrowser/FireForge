// SPDX-License-Identifier: EUPL-1.2
/*
 * worktree-scan ROOT NEW OLD [SKIP...]
 *
 * Looks at every file and symbolic link below ROOT and writes what it saw to
 * the snapshot NEW: path, type, mode, inode, size, modification time and
 * change time. These are the facts git compares to find changed files, read
 * here for a whole directory in one system call (getattrlistbulk) and not for
 * one file at a time. Directories are in the snapshot too, under their path
 * and a "/" (ROOT under ""): their times change when an entry comes or goes,
 * even one that is not there at any scan. With OLD, the snapshot of an earlier
 * scan, the paths that differ go to standard output, each ended by a NUL:
 * "M<path>" for one that is new or whose facts changed, "D<path>" for one that
 * is gone. When none does, nothing is printed and NEW is not written. OLD "-"
 * compares with nothing.
 *
 * Left out: ROOT/.git, the directories named by SKIP directly below ROOT, and
 * what git cannot store (sockets, pipes, devices).
 *
 * Exit status 0 means that everything was seen. Any other status means that
 * nothing may be concluded, with the reason on standard error: a directory
 * that cannot be opened or read in full, a repository inside the tree, a
 * mounted volume, a file system other than APFS, a fact the file system does
 * not give, a path the system does not take, an unusable OLD, too little
 * memory. No failure looks like an empty directory. The caller asks git then.
 * The process ends after one scan, so what is held to the end is not freed.
 *
 * FireForge compiles this file with the system's compiler; see scan.ts.
 */
#include <sys/types.h>

#include <sys/attr.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <sys/vnode.h>

#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>

/* More threads wait for each other inside the file system. */
#define THREADS 4
#define ATTRIBUTE_BUFFER (256 * 1024)

static const char MAGIC[8] = {'f', 'f', 's', 'c', 'a', 'n', '0', '1'};

/* A path and what is compared. An entry is written as it is, so it must have no padding. */
struct entry {
  int64_t size;
  uint64_t inode;
  int64_t modified_s;
  int64_t changed_s;
  uint32_t modified_ns;
  uint32_t changed_ns;
  uint32_t mode;
  uint32_t type;
  uint64_t name; /* where the path starts among the names */
  uint64_t length;
};
_Static_assert(sizeof(struct entry) == 64, "an entry has padding");

struct header {
  char magic[8];
  uint64_t entries;
  uint64_t names; /* bytes of all paths, each ended by a NUL */
};

struct listing {
  struct entry *entries;
  size_t count, room;
  char *names;
  size_t used, names_room;
};

/* The directories still to be read, as paths below ROOT ("" is ROOT), and the state of the scan. */
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t changed = PTHREAD_COND_INITIALIZER;
static char **queue;
static size_t queued, queue_room;
static size_t reading; /* directories taken from the queue and not finished */
static bool failed;

static dev_t root_device;
static char **skipped;
static int skipped_count;

/* Records the first failure. The threads stop when they next ask for a directory. */
__attribute__((format(printf, 1, 2))) static void fail(const char *format, ...) {
  pthread_mutex_lock(&lock);
  if (!failed) {
    va_list arguments;
    va_start(arguments, format);
    vfprintf(stderr, format, arguments);
    va_end(arguments);
    fputc('\n', stderr);
    failed = true;
  }
  pthread_cond_broadcast(&changed);
  pthread_mutex_unlock(&lock);
}

/* Makes room for `needed` items of `size` bytes, or says that there is none. */
static bool reserve(void **memory, size_t *room, size_t needed, size_t size) {
  if (needed <= *room) return true;
  size_t next = *room == 0 ? 1024 : *room;
  while (next < needed) {
    if (next > SIZE_MAX / 2) return false;
    next *= 2;
  }
  if (next > SIZE_MAX / size) return false;
  void *grown = realloc(*memory, next * size);
  if (grown == NULL) return false;
  *memory = grown;
  *room = next;
  return true;
}

/* The path of `name` in `directory`, in memory the caller frees; NULL when there is none. */
static char *join(const char *directory, const char *name) {
  size_t head = strlen(directory), tail = strlen(name);
  char *path = malloc(head + tail + 2);
  if (path == NULL) return NULL;
  memcpy(path, directory, head);
  if (head > 0) path[head++] = '/';
  memcpy(path + head, name, tail + 1);
  return path;
}

/* Adds an entry for `name` in `directory`; `facts` has everything but the path. */
static bool record(struct listing *into, struct entry facts, const char *directory,
                   const char *name) {
  size_t head = strlen(directory), tail = strlen(name);
  size_t length = head + (head > 0) + tail;
  if (!reserve((void **)&into->entries, &into->room, into->count + 1, sizeof *into->entries) ||
      !reserve((void **)&into->names, &into->names_room, into->used + length + 1, 1)) {
    return false;
  }
  char *path = into->names + into->used;
  memcpy(path, directory, head);
  if (head > 0) path[head++] = '/';
  memcpy(path + head, name, tail + 1);
  facts.name = into->used;
  facts.length = length;
  into->entries[into->count++] = facts;
  into->used += length + 1;
  return true;
}

static bool enqueue(char *directory) {
  pthread_mutex_lock(&lock);
  bool stored = reserve((void **)&queue, &queue_room, queued + 1, sizeof *queue);
  if (stored) queue[queued++] = directory;
  pthread_cond_signal(&changed);
  pthread_mutex_unlock(&lock);
  return stored;
}

static bool is_skipped(const char *directory, const char *name) {
  if (*directory != '\0') return false;
  for (int i = 0; i < skipped_count; i++) {
    if (strcmp(skipped[i], name) == 0) return true;
  }
  return false;
}

/* What every entry must come with. The kernel packs what it returns in the order of these bits. */
#define COMMON_FACTS                                                                              \
  (ATTR_CMN_NAME | ATTR_CMN_OBJTYPE | ATTR_CMN_MODTIME | ATTR_CMN_CHGTIME | ATTR_CMN_ACCESSMASK | \
   ATTR_CMN_FILEID)

/* Copies the next attribute of an entry, unless the entry ends before it does. */
static bool take(const char **at, const char *end, void *into, size_t size) {
  if ((size_t)(end - *at) < size) return false;
  memcpy(into, *at, size);
  *at += size;
  return true;
}

/* Reads one entry the kernel packed at `at`. */
static bool read_entry(const char *at, const char *end, const char *directory,
                       struct listing *into) {
  attribute_set_t returned;
  if (!take(&at, end, &returned, sizeof returned)) goto malformed;
  if (returned.commonattr & ATTR_CMN_ERROR) {
    uint32_t error;
    if (!take(&at, end, &error, sizeof error)) goto malformed;
    if (error != 0) {
      fail("an entry of ./%s: %s", directory, strerror((int)error));
      return false;
    }
  }
  if ((returned.commonattr & COMMON_FACTS) != COMMON_FACTS) {
    fail("the file system leaves out facts of an entry of ./%s", directory);
    return false;
  }
  const char *reference = at;
  attrreference_t name_at;
  fsobj_type_t type;
  struct timespec modified, changed_at;
  uint32_t mode;
  uint64_t inode;
  if (!take(&at, end, &name_at, sizeof name_at) || !take(&at, end, &type, sizeof type) ||
      !take(&at, end, &modified, sizeof modified) ||
      !take(&at, end, &changed_at, sizeof changed_at) || !take(&at, end, &mode, sizeof mode) ||
      !take(&at, end, &inode, sizeof inode)) {
    goto malformed;
  }
  if (name_at.attr_dataoffset < 0 || name_at.attr_length == 0 ||
      (size_t)(end - reference) < (size_t)name_at.attr_dataoffset + name_at.attr_length) {
    goto malformed;
  }
  const char *name = reference + name_at.attr_dataoffset;
  if (memchr(name, '\0', name_at.attr_length) == NULL || *name == '\0') goto malformed;

  /* On a volume that ignores case git takes any spelling of this name for a repository. */
  if (strcasecmp(name, ".git") == 0) {
    if (*directory == '\0') return true;
    fail("./%s is a repository inside the tree", directory);
    return false;
  }
  if (type == VDIR) {
    if (is_skipped(directory, name)) return true;
    char *path = join(directory, name);
    if (path == NULL || !enqueue(path)) {
      free(path);
      fail("out of memory");
      return false;
    }
    return true;
  }
  if (type == VSOCK || type == VFIFO || type == VCHR || type == VBLK) return true;
  if (type != VREG && type != VLNK) goto malformed;
  int64_t size = 0;
  if (type == VREG) {
    if (!(returned.fileattr & ATTR_FILE_DATALENGTH)) {
      fail("the file system does not give the size of a file in ./%s", directory);
      return false;
    }
    if (!take(&at, end, &size, sizeof size)) goto malformed;
  }
  struct entry facts = {
      .size = size,
      .inode = inode,
      .modified_s = modified.tv_sec,
      .changed_s = changed_at.tv_sec,
      .modified_ns = (uint32_t)modified.tv_nsec,
      .changed_ns = (uint32_t)changed_at.tv_nsec,
      .mode = mode,
      .type = type,
  };
  if (!record(into, facts, directory, name)) {
    fail("out of memory");
    return false;
  }
  return true;

malformed:
  fail("the file system describes an entry of ./%s in an unknown way", directory);
  return false;
}

/* Adds a directory. Its times are read before its entries: one that comes or goes later changes them. */
static bool record_directory(const char *directory, const struct stat *info, struct listing *into) {
  struct entry facts = {
      .inode = info->st_ino,
      .modified_s = info->st_mtimespec.tv_sec,
      .changed_s = info->st_ctimespec.tv_sec,
      .modified_ns = (uint32_t)info->st_mtimespec.tv_nsec,
      .changed_ns = (uint32_t)info->st_ctimespec.tv_nsec,
      .type = VDIR,
  };
  return record(into, facts, directory, "");
}

/* Lists one directory: it and its files go to `into`, its directories to the queue. */
static void read_directory(const char *directory, char *buffer, struct listing *into) {
  /* No link is followed in any part of the path: a directory replaced by a link is not this tree. */
  int fd = open(*directory == '\0' ? "." : directory,
                O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW_ANY);
  if (fd < 0) {
    fail("cannot open ./%s: %s", directory, strerror(errno));
    return;
  }
  struct stat info;
  if (fstat(fd, &info) != 0) {
    fail("cannot look at ./%s: %s", directory, strerror(errno));
  } else if (info.st_dev != root_device) {
    fail("./%s is on another volume", directory);
  } else if (!record_directory(directory, &info, into)) {
    fail("out of memory");
  } else {
    struct attrlist wanted = {
        .bitmapcount = ATTR_BIT_MAP_COUNT,
        .commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_ERROR | COMMON_FACTS,
        .fileattr = ATTR_FILE_DATALENGTH,
    };
    for (;;) {
      int found = getattrlistbulk(fd, &wanted, buffer, ATTRIBUTE_BUFFER, 0);
      if (found < 0) fail("cannot list ./%s: %s", directory, strerror(errno));
      if (found <= 0) break;
      const char *at = buffer, *end = buffer + ATTRIBUTE_BUFFER;
      bool read = true;
      for (int i = 0; read && i < found; i++) {
        uint32_t length;
        const char *start = at;
        if (!take(&at, end, &length, sizeof length) || length < sizeof length ||
            (size_t)(end - start) < length) {
          fail("the file system describes ./%s in an unknown way", directory);
          read = false;
        } else {
          read = read_entry(at, start + length, directory, into);
          at = start + length;
        }
      }
      if (!read) break;
    }
  }
  close(fd);
}

/* One thread: takes directories from the queue until none is left and none is being read. */
static void *work(void *argument) {
  struct listing *into = argument;
  char *buffer = malloc(ATTRIBUTE_BUFFER);
  if (buffer == NULL) {
    fail("out of memory");
    return NULL;
  }
  pthread_mutex_lock(&lock);
  for (;;) {
    while (!failed && queued == 0 && reading > 0) pthread_cond_wait(&changed, &lock);
    if (failed || queued == 0) break;
    char *directory = queue[--queued];
    reading++;
    pthread_mutex_unlock(&lock);
    read_directory(directory, buffer, into);
    free(directory);
    pthread_mutex_lock(&lock);
    reading--;
  }
  pthread_cond_broadcast(&changed);
  pthread_mutex_unlock(&lock);
  free(buffer);
  return NULL;
}

/* An old snapshot in memory, with a hash table over its paths. */
struct snapshot {
  const struct entry *entries;
  const char *names;
  size_t count;
  size_t *table; /* number of an entry plus one; 0 is free */
  size_t mask;
  bool *seen;
};

static size_t hash_of(const char *path) {
  uint64_t hash = 14695981039346656037ULL;
  for (; *path != '\0'; path++) hash = (hash ^ (unsigned char)*path) * 1099511628211ULL;
  return (size_t)(hash ^ (hash >> 32));
}

/* Reads a whole file; false with the reason printed. */
static bool read_file(const char *path, char **content, size_t *size) {
  int fd = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
  struct stat info;
  if (fd < 0 || fstat(fd, &info) != 0 || !S_ISREG(info.st_mode)) {
    fail("cannot open the snapshot %s", path);
    if (fd >= 0) close(fd);
    return false;
  }
  *size = (size_t)info.st_size;
  *content = malloc(*size + 1);
  size_t have = 0;
  while (*content != NULL && have < *size) {
    ssize_t got = read(fd, *content + have, *size - have);
    if (got < 0 && errno == EINTR) continue;
    if (got <= 0) break;
    have += (size_t)got;
  }
  close(fd);
  if (*content == NULL || have < *size) {
    fail("cannot read the snapshot %s", path);
    return false;
  }
  return true;
}

/* Loads a snapshot. Every number in it is checked before it is used. */
static bool load(const char *path, struct snapshot *old) {
  char *content;
  size_t size;
  if (!read_file(path, &content, &size)) return false;
  struct header header;
  bool sound = size >= sizeof header;
  if (sound) {
    memcpy(&header, content, sizeof header);
    size_t rest = size - sizeof header;
    sound = memcmp(header.magic, MAGIC, sizeof MAGIC) == 0 &&
            header.entries <= rest / sizeof(struct entry) &&
            header.names == rest - header.entries * sizeof(struct entry);
  }
  if (!sound) {
    fail("%s is not a snapshot", path);
    return false;
  }
  old->count = header.entries;
  old->entries = (const struct entry *)(const void *)(content + sizeof header);
  old->names = content + sizeof header + header.entries * sizeof(struct entry);
  size_t slots = 1024;
  while (slots < old->count * 2) slots *= 2;
  old->mask = slots - 1;
  old->table = calloc(slots, sizeof *old->table);
  old->seen = calloc(old->count + 1, sizeof *old->seen);
  if (old->table == NULL || old->seen == NULL) {
    fail("out of memory");
    return false;
  }
  for (size_t i = 0; i < old->count; i++) {
    const struct entry *entry = &old->entries[i];
    if (entry->name >= header.names || entry->length >= header.names - entry->name ||
        old->names[entry->name + entry->length] != '\0') {
      fail("%s is damaged", path);
      return false;
    }
    size_t slot = hash_of(old->names + entry->name) & old->mask;
    while (old->table[slot] != 0) slot = (slot + 1) & old->mask;
    old->table[slot] = i + 1;
  }
  return true;
}

/* Whether `old` holds `path` with the same facts. */
static bool unchanged(struct snapshot *old, const struct entry *now, const char *path) {
  for (size_t slot = hash_of(path) & old->mask; old->table[slot] != 0;
       slot = (slot + 1) & old->mask) {
    size_t i = old->table[slot] - 1;
    const struct entry *then = &old->entries[i];
    if (strcmp(old->names + then->name, path) != 0) continue;
    old->seen[i] = true;
    return then->size == now->size && then->inode == now->inode &&
           then->modified_s == now->modified_s && then->modified_ns == now->modified_ns &&
           then->changed_s == now->changed_s && then->changed_ns == now->changed_ns &&
           then->mode == now->mode && then->type == now->type;
  }
  return false;
}

static bool report(char letter, const char *path) {
  return putchar(letter) != EOF && fwrite(path, strlen(path) + 1, 1, stdout) == 1;
}

/* Prints how the listings differ from `old`, and counts the differences. */
static bool compare(const struct listing *lists, struct snapshot *old, size_t *differences) {
  bool printed = true;
  for (int t = 0; t < THREADS; t++) {
    for (size_t i = 0; i < lists[t].count; i++) {
      const char *path = lists[t].names + lists[t].entries[i].name;
      if (unchanged(old, &lists[t].entries[i], path)) continue;
      printed = report('M', path) && printed;
      ++*differences;
    }
  }
  for (size_t i = 0; i < old->count; i++) {
    if (old->seen[i]) continue;
    printed = report('D', old->names + old->entries[i].name) && printed;
    ++*differences;
  }
  if (fflush(stdout) != 0) printed = false;
  if (!printed) fail("cannot write the list of changes");
  return printed;
}

/* Writes the listings as one snapshot to the new file `path`. */
static bool save(const char *path, const struct listing *lists) {
  int fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
  FILE *file = fd < 0 ? NULL : fdopen(fd, "w");
  if (file == NULL) {
    fail("cannot create %s: %s", path, strerror(errno));
    if (fd >= 0) close(fd);
    return false;
  }
  struct header header = {0};
  memcpy(header.magic, MAGIC, sizeof MAGIC);
  for (int t = 0; t < THREADS; t++) {
    header.entries += lists[t].count;
    header.names += lists[t].used;
  }
  bool written = fwrite(&header, sizeof header, 1, file) == 1;
  uint64_t before = 0;
  for (int t = 0; t < THREADS; t++) {
    for (size_t i = 0; written && i < lists[t].count; i++) {
      struct entry entry = lists[t].entries[i];
      entry.name += before;
      written = fwrite(&entry, sizeof entry, 1, file) == 1;
    }
    before += lists[t].used;
  }
  for (int t = 0; t < THREADS; t++) {
    if (written && lists[t].used > 0) {
      written = fwrite(lists[t].names, lists[t].used, 1, file) == 1;
    }
  }
  if (fclose(file) != 0) written = false;
  if (!written) fail("cannot write %s", path);
  return written;
}

/* Reads the whole tree with every thread that can be started. */
static bool scan(struct listing *lists) {
  char *top = strdup("");
  if (top == NULL || !enqueue(top)) {
    free(top);
    fail("out of memory");
    return false;
  }
  pthread_t threads[THREADS];
  int started = 0;
  while (started < THREADS &&
         pthread_create(&threads[started], NULL, work, &lists[started]) == 0) {
    started++;
  }
  if (started == 0) fail("cannot start a thread");
  for (int t = 0; t < started; t++) {
    if (pthread_join(threads[t], NULL) != 0) fail("cannot wait for a thread");
  }
  return !failed;
}

int main(int count, char **arguments) {
  if (count < 4) {
    fail("usage: worktree-scan ROOT NEW OLD [SKIP...]");
    return 2;
  }
  const char *root = arguments[1], *new_path = arguments[2], *old_path = arguments[3];
  skipped = arguments + 4;
  skipped_count = count - 4;
  struct statfs volume;
  struct stat info;
  if (chdir(root) != 0 || statfs(".", &volume) != 0 || stat(".", &info) != 0) {
    fail("cannot look at %s: %s", root, strerror(errno));
    return 2;
  }
  /* Others keep times in whole seconds, or give facts that do not move with every write. */
  if (strcmp(volume.f_fstypename, "apfs") != 0) {
    fail("%s is on %s, not on APFS", root, volume.f_fstypename);
    return 2;
  }
  root_device = info.st_dev;

  static struct listing lists[THREADS];
  if (!scan(lists)) return 2;
  if (strcmp(old_path, "-") != 0) {
    struct snapshot old;
    size_t differences = 0;
    if (!load(old_path, &old) || !compare(lists, &old, &differences)) return 2;
    if (differences == 0) return 0;
  }
  return save(new_path, lists) ? 0 : 2;
}
