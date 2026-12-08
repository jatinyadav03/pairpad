// Connects CodeMirror to the CRDT.
//
//   local typing  -> CodeMirror transaction -> sync plugin -> SyncClient.insert/delete
//   remote edits  -> SyncClient.onRemoteChanges -> applyRemote -> CodeMirror (tagged
//                    "remote" so the sync plugin doesn't send them back)
//
// The CRDT and the editor hold the same text at all times; the e2e test
// checks this in a real browser.
import { Annotation, ChangeSet, StateEffect, Transaction, type Extension } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import type { Change, Peer, SyncClient } from "@pairpad/client";

const remote = Annotation.define<boolean>();
/** Dispatched when the list of peers or their cursors changed. */
export const peersChanged = StateEffect.define<null>();

/**
 * Applies CRDT changes to the editor. The CRDT reports them sequentially
 * (each index assumes the previous ones were applied), but one CodeMirror
 * transaction wants all positions relative to the starting document, so
 * compose them into a single ChangeSet.
 */
export function applyRemote(view: EditorView, changes: Change[]) {
  let cs = ChangeSet.empty(view.state.doc.length);
  for (const c of changes) {
    const step =
      c.kind === "insert"
        ? ChangeSet.of({ from: c.index, insert: c.text }, cs.newLength)
        : ChangeSet.of({ from: c.index, to: c.index + c.length }, cs.newLength);
    cs = cs.compose(step);
  }
  view.dispatch({
    changes: cs,
    // Remote edits are not part of MY undo history; CodeMirror maps my
    // undo steps across them.
    annotations: [remote.of(true), Transaction.addToHistory.of(false)],
  });
}

/** Replace everything (used when the client had to reset its document). */
export function replaceAll(view: EditorView, text: string) {
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: text },
    annotations: [remote.of(true), Transaction.addToHistory.of(false)],
  });
}

/** Sends local edits and the local cursor to the server. Must be registered BEFORE remoteCursors. */
function syncPlugin(client: SyncClient) {
  return ViewPlugin.fromClass(
    class {
      update(u: ViewUpdate) {
        let local = false;
        for (const tr of u.transactions) {
          if (tr.annotation(remote)) continue;
          if (tr.selection || tr.docChanged) local = true;
          if (!tr.docChanged) continue;
          // Positions: fromA/toA are in the document before this
          // transaction, fromB in the document after it. Changes are
          // visited in order, and everything before this change has already
          // been applied, so in the CRDT this change starts at fromB.
          tr.changes.iterChanges((fromA, toA, fromB, _toB, inserted) => {
            if (toA > fromA) client.delete(fromB, toA - fromA);
            if (inserted.length) client.insert(fromB, inserted.toString());
          });
        }
        if (local || u.focusChanged) {
          const sel = u.state.selection.main;
          client.setCursor(u.view.hasFocus ? { anchor: sel.anchor, head: sel.head } : null);
        }
      }
    },
  );
}

class CaretWidget extends WidgetType {
  constructor(readonly color: string, readonly name: string) {
    super();
  }
  override eq(other: CaretWidget) {
    return other.color === this.color && other.name === this.name;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = "pp-caret";
    el.style.borderColor = this.color;
    const label = document.createElement("span");
    label.className = "pp-caret-label";
    label.style.background = this.color;
    label.textContent = this.name;
    el.appendChild(label);
    return el;
  }
  override ignoreEvent() {
    return true;
  }
}

/** Draws other people's carets and selections. */
function remoteCursors(client: SyncClient) {
  const build = (view: EditorView): DecorationSet => {
    const doc = client.doc;
    if (!doc) return Decoration.none;
    const len = view.state.doc.length;
    const ranges = [];
    for (const p of client.peers.values()) {
      if (!p.cursor || p.conn === client.connId) continue;
      // Relative positions -> indexes in the current text.
      const anchor = Math.min(doc.absPos(p.cursor.anchor), len);
      const head = Math.min(doc.absPos(p.cursor.head), len);
      if (anchor !== head) {
        ranges.push(
          Decoration.mark({ attributes: { style: `background-color: ${p.user.color}33` } }).range(
            Math.min(anchor, head),
            Math.max(anchor, head),
          ),
        );
      }
      ranges.push(Decoration.widget({ widget: new CaretWidget(p.user.color, p.user.name), side: 1 }).range(head));
    }
    return Decoration.set(ranges, true);
  };
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = build(view);
      }
      update(u: ViewUpdate) {
        if (u.docChanged || u.transactions.some((tr) => tr.effects.some((e) => e.is(peersChanged)))) {
          this.decorations = build(u.view);
        }
      }
    },
    { decorations: (v) => v.decorations },
  );
}

export function collab(client: SyncClient): Extension {
  return [syncPlugin(client), remoteCursors(client)];
}

export type { Peer };
