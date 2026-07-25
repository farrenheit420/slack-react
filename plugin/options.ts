import {
  DEFAULT_IMPORT_OPTIONS,
  EMOJI_SIZES,
  ImportOptions,
  EmojiSizeKey,
  STORAGE_KEYS,
  type UnicodeEmojisMode,
} from "./constants";

function isSizeKey(value: unknown): value is EmojiSizeKey {
  return typeof value === "string" && value in EMOJI_SIZES;
}

function isUnicodeMode(value: unknown): value is UnicodeEmojisMode {
  return value === "include" || value === "custom-only";
}

export async function getImportOptions(): Promise<ImportOptions> {
  const [size, unicodeEmojis] = await Promise.all([
    figma.clientStorage.getAsync(STORAGE_KEYS.EMOJI_SIZE),
    figma.clientStorage.getAsync(STORAGE_KEYS.UNICODE_EMOJIS),
  ]);

  return {
    size: isSizeKey(size) ? size : DEFAULT_IMPORT_OPTIONS.size,
    unicodeEmojis: isUnicodeMode(unicodeEmojis)
      ? unicodeEmojis
      : DEFAULT_IMPORT_OPTIONS.unicodeEmojis,
  };
}

export async function saveImportOptions(options: ImportOptions): Promise<void> {
  const normalized = normalizeImportOptions(options);
  await Promise.all([
    figma.clientStorage.setAsync(STORAGE_KEYS.EMOJI_SIZE, normalized.size),
    figma.clientStorage.setAsync(
      STORAGE_KEYS.UNICODE_EMOJIS,
      normalized.unicodeEmojis
    ),
  ]);
}

export function normalizeImportOptions(
  raw: Partial<ImportOptions> | null | undefined
): ImportOptions {
  return {
    size: isSizeKey(raw?.size) ? raw.size : DEFAULT_IMPORT_OPTIONS.size,
    unicodeEmojis: isUnicodeMode(raw?.unicodeEmojis)
      ? raw.unicodeEmojis
      : DEFAULT_IMPORT_OPTIONS.unicodeEmojis,
  };
}
