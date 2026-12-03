import { ATTACHMENT_LIMITS } from '@shitsuji/shared';

const IMAGE_TYPES = new Set<string>(ATTACHMENT_LIMITS.imageTypes);

/** True when the browser file will become an image part rather than a handoff file. */
export function isImageFile(file: File): boolean {
  return IMAGE_TYPES.has(file.type);
}

/** A sentence the composer can show before sending, or undefined when the file is acceptable. */
export function attachmentProblem(file: File, alreadyChosen: number): string | undefined {
  if (alreadyChosen >= ATTACHMENT_LIMITS.maxFiles) {
    return `Attach at most ${ATTACHMENT_LIMITS.maxFiles} files to one message.`;
  }
  if (file.type.startsWith('image/') && !IMAGE_TYPES.has(file.type)) {
    return `${file.name}: images must be PNG, JPEG, WebP or GIF.`;
  }
  const limit = IMAGE_TYPES.has(file.type)
    ? ATTACHMENT_LIMITS.maxImageBytes
    : ATTACHMENT_LIMITS.maxFileBytes;
  if (file.size > limit) {
    return IMAGE_TYPES.has(file.type)
      ? `${file.name}: images can be at most 5 MB.`
      : `${file.name}: files can be at most 25 MB.`;
  }
  return undefined;
}

/** A short size for the pending list, e.g. "12 KB" or "3.4 MB". */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
