import { posix } from 'node:path';

/** Normalize harmless Git path aliases without resolving paths against a checkout. */
export function normalizeRepositoryPath(file: string): string {
  // A parent segment may reference a missing directory or traverse a symlink.
  // A backslash can be a literal Git filename byte, so leave it as-is.
  if (!file || posix.isAbsolute(file) || /^[a-z]:/i.test(file) || file.split('/').includes('..')) {
    return file;
  }
  return posix.normalize(file);
}
