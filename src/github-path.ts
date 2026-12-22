/**
 * Encode a repository file path or a release tag for a GitHub URL (Contents API,
 * `blob` link, `releases/tag` link). Each segment is percent-encoded and the `/`
 * separators stay, so `#`, `?` and `%` remain part of the path (issue #352).
 * A wiki slug is one segment: use `encodeURIComponent` for it.
 */
export function encodeRepoPath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}
