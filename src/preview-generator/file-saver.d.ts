// Minimal typing for the one file-saver export this tool uses, so the repo
// doesn't need @types/file-saver just for the internal preview generator.
declare module 'file-saver' {
  export function saveAs (data: Blob | string, filename?: string): void
}
