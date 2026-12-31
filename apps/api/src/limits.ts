// Upload size limits. Leaf module with no imports, so the Notion exporter can read them without loading the database.
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const DEFAULT_MAX_FILE_BYTES = 25 * 1024 * 1024;
export const DEFAULT_MAX_AUDIO_BYTES = 25 * 1024 * 1024;
export const DEFAULT_MAX_VIDEO_BYTES = 100 * 1024 * 1024;
