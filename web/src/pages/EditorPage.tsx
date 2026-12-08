import { indentWithTab } from "@codemirror/commands";
import { javascript } from "@codemirror/lang-javascript";
import { python } from "@codemirror/lang-python";
import { Compartment, EditorState } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import { EditorView, keymap } from "@codemirror/view";
import { SyncClient, type DocMeta, type Peer, type RunResult, type SocketLike, type SyncStatus } from "@pairpad/client";
import { basicSetup } from "codemirror";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, serverConfig, type Me, type Version } from "../api.ts";
import { applyRemote, collab, peersChanged, replaceAll } from "../editor/binding.ts";
import { navigate } from "../router.ts";
import { runInBrowser } from "../runner/sandbox.ts";

const langExtension = (language: string | undefined) =>
  language === "python" ? python() : javascript({ typescript: language === "typescript" });

declare global {
  interface Window {
    /** Exposed for the end-to-end test, which checks editor === CRDT. */
    pairpad?: { client: SyncClient; view: EditorView };
  }
}

export function EditorPage({ id, me }: { id: string; me: Me }) {
  const host = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const clientRef = useRef<SyncClient | null>(null);
  const [meta, setMeta] = useState<DocMeta | null>(null);
  const [status, setStatus] = useState<SyncStatus>("connecting");
  const [saved, setSaved] = useState(true);
  const [peers, setPeers] = useState<Peer[]>([]);
  const [fatal, setFatal] = useState("");
  const [output, setOutput] = useState<RunResult | null>(null);
  const [running, setRunning] = useState<string | null>(null);
  const [loadingLang, setLoadingLang] = useState(false);
  // If whoever is running code closes their tab mid-run, no result ever comes; don't spin forever.
  const runWatchdog = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [tab, setTab] = useState<"output" | "history">("output");
  const [copied, setCopied] = useState(false);
  const [editable, setEditable] = useState(true);
  const [isOwner, setIsOwner] = useState(false);

  useEffect(() => {
    const lang = new Compartment();
    const readOnly = new Compartment();
    // Read-only follows the document's sharing setting, which can change live.
    const syncPermission = () => {
      setEditable(client.canEdit);
      setIsOwner(client.isOwner);
      view?.dispatch({ effects: readOnly.reconfigure(EditorState.readOnly.of(!client.canEdit)) });
    };
    let view: EditorView | null = null;
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const client = new SyncClient({
      url: `${proto}://${location.host}/ws/docs/${id}`,
      createSocket: (url) => new WebSocket(url) as unknown as SocketLike,
      onReady: (doc) => {
        view = new EditorView({
          parent: host.current!,
          state: EditorState.create({
            doc: doc.toString(),
            extensions: [
              basicSetup,
              keymap.of([indentWithTab]),
              oneDark,
              lang.of(langExtension(client.meta?.language)),
              readOnly.of(EditorState.readOnly.of(!client.canEdit)),
              collab(client),
              EditorView.theme({ "&": { height: "100%" }, ".cm-scroller": { fontFamily: "var(--mono)" } }),
            ],
          }),
        });
        viewRef.current = view;
        window.pairpad = { client, view };
        syncPermission();
        view.focus();
      },
      onRemoteChanges: (changes) => view && applyRemote(view, changes),
      onReset: (doc) => view && replaceAll(view, doc.toString()),
      onStatus: setStatus,
      onSavedChange: setSaved,
      onPeers: (p) => {
        setPeers([...p.values()]);
        view?.dispatch({ effects: peersChanged.of(null) });
      },
      onMeta: (m) => {
        setMeta(m);
        view?.dispatch({ effects: lang.reconfigure(langExtension(m.language)) });
        syncPermission();
      },
      onRunStart: (_runId, by) => {
        setRunning(by);
        setTab("output");
        clearTimeout(runWatchdog.current);
        runWatchdog.current = setTimeout(() => setRunning(null), 90_000);
      },
      onRunResult: (r) => {
        clearTimeout(runWatchdog.current);
        setRunning(null);
        setOutput(r);
      },
      onFatal: (code) =>
        setFatal(code === 4404 ? "This document doesn't exist (or was deleted)." : "Your session expired. Log in again."),
    });
    clientRef.current = client;
    // Warn before closing the tab with unsaved edits.
    const beforeUnload = (e: BeforeUnloadEvent) => {
      if (!client.saved) e.preventDefault();
    };
    addEventListener("beforeunload", beforeUnload);
    return () => {
      removeEventListener("beforeunload", beforeUnload);
      client.close();
      view?.destroy();
      viewRef.current = null;
      if (window.pairpad?.client === client) delete window.pairpad;
    };
  }, [id]);

  const run = useCallback(async () => {
    const client = clientRef.current;
    if (!client?.doc) return; // not loaded yet: there's nothing to run
    setRunning(me.name);
    setTab("output");
    try {
      if ((await serverConfig()).runner === "browser") {
        // This server can't run code, so this browser does (in a sandbox) and the server
        // relays the output to everyone else in the document.
        const code = viewRef.current?.state.doc.toString() ?? "";
        const { runId } = await api<{ runId: string }>("POST", `/api/docs/${id}/run/start`);
        const result = await runInBrowser(meta?.language ?? "javascript", code, () => setLoadingLang(true));
        setLoadingLang(false);
        setOutput(await api<RunResult>("POST", `/api/docs/${id}/run/result`, { runId, ...result }));
      } else {
        await client.whenSaved(); // the server runs the saved text
        setOutput(await api<RunResult>("POST", `/api/docs/${id}/run`));
      }
    } catch (e) {
      setOutput({
        runId: "", by: me.name, language: meta?.language ?? "", status: "error", exitCode: null,
        stdout: "", stderr: (e as Error).message, durationMs: 0, truncated: false,
      });
    } finally {
      setLoadingLang(false);
      setRunning(null);
    }
  }, [id, me.name, meta?.language]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        void run();
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [run]);

  async function rename(title: string) {
    if (!meta || !title.trim() || title === meta.title) return;
    setMeta(await api<DocMeta>("PATCH", `/api/docs/${id}`, { title: title.trim() }));
  }

  async function setLanguage(language: string) {
    setMeta(await api<DocMeta>("PATCH", `/api/docs/${id}`, { language }));
  }

  async function setLinkAccess(linkAccess: string) {
    setMeta(await api<DocMeta>("PATCH", `/api/docs/${id}`, { linkAccess }));
  }

  async function share() {
    await navigator.clipboard.writeText(location.href).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  // One avatar per person, even with several tabs open.
  const people = [...new Map(peers.filter((p) => p.user.id !== me.id).map((p) => [p.user.id, p.user])).values()];

  if (fatal) {
    return (
      <div className="center">
        <div className="card">
          <p>{fatal}</p>
          <button onClick={() => navigate("/")}>Back to documents</button>
        </div>
      </div>
    );
  }

  return (
    <div className="page editor-page">
      <header className="topbar">
        <a className="brand" href="/" onClick={(e) => (e.preventDefault(), navigate("/"))}>
          <span className="logo">pp</span>
        </a>
        {meta && (
          <input
            className="title"
            key={meta.title}
            defaultValue={meta.title}
            onBlur={(e) => rename(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
            aria-label="Document title"
            disabled={!editable}
          />
        )}
        {meta && (
          <select value={meta.language} onChange={(e) => setLanguage(e.target.value)} aria-label="Language" disabled={!editable}>
            <option value="javascript">JavaScript</option>
            <option value="typescript">TypeScript</option>
            <option value="python">Python</option>
          </select>
        )}
        {!editable && (
          <span className="badge" data-testid="view-only" title="The owner made this link view-only">
            View only
          </span>
        )}
        <span className={`status ${status}`} data-testid="status">
          {status === "online" ? (saved ? "Saved" : "Saving…") : status === "connecting" ? "Connecting…" : "Offline — edits kept, will sync"}
        </span>
        <span className="spacer" />
        <div className="avatars" data-testid="peers">
          {people.map((u) => (
            <span key={u.id} className="avatar" style={{ background: u.color }} title={u.name}>
              {u.name[0]!.toUpperCase()}
            </span>
          ))}
          <span className="avatar me" style={{ background: me.color }} title={`${me.name} (you)`}>
            {me.name[0]!.toUpperCase()}
          </span>
        </div>
        {isOwner && meta && (
          <select value={meta.linkAccess} onChange={(e) => setLinkAccess(e.target.value)} aria-label="Link access">
            <option value="edit">Link can edit</option>
            <option value="view">Link can view</option>
          </select>
        )}
        <button onClick={share}>{copied ? "Link copied" : "Share"}</button>
        <button className="primary" onClick={run} disabled={!!running || !meta} title="Ctrl/⌘ + Enter">
          {running ? "Running…" : "▶ Run"}
        </button>
      </header>
      <div className="workspace">
        <div className="editor" ref={host} />
        <aside className="panel">
          <nav className="tabs">
            <button className={tab === "output" ? "active" : ""} onClick={() => setTab("output")}>
              Output
            </button>
            <button className={tab === "history" ? "active" : ""} onClick={() => setTab("history")}>
              History
            </button>
          </nav>
          {tab === "output" ? (
            <OutputPanel output={output} running={running} loadingLang={loadingLang} />
          ) : (
            <HistoryPanel id={id} editable={editable} />
          )}
        </aside>
      </div>
    </div>
  );
}

function OutputPanel({ output, running, loadingLang }: { output: RunResult | null; running: string | null; loadingLang: boolean }) {
  if (loadingLang) return <div className="output muted">Loading Python in your browser (first run only, a few seconds)…</div>;
  if (running) return <div className="output muted">{running} is running the code…</div>;
  if (!output) return <div className="output muted">Press Run (Ctrl/⌘ + Enter). Everyone here sees the output.</div>;
  return (
    <div className="output" data-testid="output">
      <div className={`run-status ${output.status}`}>
        {output.status === "ok" ? "Exited 0" : output.status === "timeout" ? "Timed out" : output.status === "unavailable" ? "Unavailable" : `Exited ${output.exitCode ?? "?"}`}
        <span className="muted">
          {" "}· run by {output.by} · {output.durationMs} ms
        </span>
      </div>
      {output.stdout && <pre>{output.stdout}</pre>}
      {output.stderr && <pre className="stderr">{output.stderr}</pre>}
    </div>
  );
}

function HistoryPanel({ id, editable }: { id: string; editable: boolean }) {
  const [versions, setVersions] = useState<Version[] | null>(null);
  const [preview, setPreview] = useState<{ id: string; label: string; content: string } | null>(null);
  const [label, setLabel] = useState("");
  const load = useCallback(() => api<Version[]>("GET", `/api/docs/${id}/versions`).then(setVersions), [id]);
  useEffect(() => void load(), [load]);

  async function save() {
    await api("POST", `/api/docs/${id}/versions`, { label: label.trim() || undefined });
    setLabel("");
    await load();
  }
  async function restore(v: { id: string; label: string }) {
    if (!confirm(`Restore "${v.label}"? The current text is saved as a version first.`)) return;
    await api("POST", `/api/docs/${id}/versions/${v.id}/restore`);
    setPreview(null);
    await load();
  }

  return (
    <div className="history">
      <div className="row">
        <input
          placeholder="Version name (optional)"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          maxLength={120}
          disabled={!editable}
        />
        <button onClick={save} disabled={!editable}>
          Save version
        </button>
      </div>
      {preview && (
        <div className="preview">
          <div className="row">
            <strong>{preview.label}</strong>
            <span className="spacer" />
            <button className="primary" onClick={() => restore(preview)} disabled={!editable}>
              Restore
            </button>
            <button onClick={() => setPreview(null)}>Close</button>
          </div>
          <pre>{preview.content}</pre>
        </div>
      )}
      {versions === null ? (
        <p className="muted">Loading…</p>
      ) : versions.length === 0 ? (
        <p className="muted">No saved versions yet.</p>
      ) : (
        <ul className="versions">
          {versions.map((v) => (
            <li key={v.id}>
              <button
                className="link"
                onClick={async () => setPreview(await api(`GET`, `/api/docs/${id}/versions/${v.id}`))}
              >
                {v.label}
              </button>
              <span className="muted small">
                {new Date(v.created_at).toLocaleString()} {v.created_by && `· ${v.created_by}`}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
