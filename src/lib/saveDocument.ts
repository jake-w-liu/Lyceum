import { type EditorDoc, useEditorStore } from "../state/editorStore";
import { writeFile } from "./ipc";

// writeFile already serializes different snapshots per path. Share a pending
// save of the same snapshot across Save, Save All, Run and Build.
const pending = new Map<string, { doc: EditorDoc; done: Promise<void> }>();

export function saveDocument(doc: EditorDoc): Promise<void> {
  const { path, content, instanceId } = doc;
  const previous = pending.get(path);
  if (previous?.doc === doc) return previous.done;

  const done = writeFile(path, content).then(() => {
    // Keep intervening edits dirty. A new tab at this path owns a different
    // saved snapshot and must never receive this write's didSave.
    const state = useEditorStore.getState();
    if (state.docs.some((d) => d.path === path && d.instanceId === instanceId)) {
      state.markSaved(path, content);
    }
  }).finally(() => {
    if (pending.get(path)?.done === done) pending.delete(path);
  });
  pending.set(path, { doc, done });
  return done;
}
