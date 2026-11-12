/**
 * Which notes the student is currently looking at (the screens that render a
 * note's progress card, tracked with screen focus, not mount — tab screens
 * stay mounted while hidden). Progress banners for a focused note are
 * suppressed: the card on screen already says the same thing, and a banner
 * popping over it is noise, not information.
 *
 * Reference-counted so two screens may show the same note at once (the create
 * tab's editor and the note screen) without one unmount blinding the other.
 */
const focusCounts = new Map<string, number>();

/** Returns the cleanup to pass to useFocusEffect / useEffect. */
export function markNoteFocused(noteId: string): () => void {
  focusCounts.set(noteId, (focusCounts.get(noteId) ?? 0) + 1);
  return () => {
    const next = (focusCounts.get(noteId) ?? 1) - 1;
    if (next <= 0) focusCounts.delete(noteId);
    else focusCounts.set(noteId, next);
  };
}

export function isNoteFocused(noteId: string | null | undefined): boolean {
  return Boolean(noteId && focusCounts.has(noteId));
}
