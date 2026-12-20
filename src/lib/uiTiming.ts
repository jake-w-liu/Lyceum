// Coalesce work during typing, but refresh previews, language services and
// search highlights together after a short pause. Never use a timer to decide
// which edit, file or window owns a result.
export const EDIT_DEBOUNCE_MS = 150;
