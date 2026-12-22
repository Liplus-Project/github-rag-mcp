/**
 * Encode a repository file path for a GitHub URL (Contents API, `blob` link).
 * Each segment is percent-encoded and the `/` separators stay, so `#`, `?` and
 * `%` in a file name remain part of the path (issue #352).
 */
export function encodeRepoPath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}
