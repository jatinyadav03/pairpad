import { useEffect, useState } from "react";
import { api, type DocSummary, type Me } from "../api.ts";
import { navigate } from "../router.ts";

export function HomePage({ me, onLogout }: { me: Me; onLogout: () => void }) {
  const [docs, setDocs] = useState<DocSummary[] | null>(null);
  const [title, setTitle] = useState("");
  const [language, setLanguage] = useState("javascript");
  const [error, setError] = useState("");

  useEffect(() => {
    api<DocSummary[]>("GET", "/api/docs").then(setDocs, (e) => setError(e.message));
  }, []);

  async function create() {
    try {
      const d = await api<{ id: string }>("POST", "/api/docs", { title: title.trim() || "Untitled", language });
      navigate(`/d/${d.id}`);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function logout() {
    await api("POST", "/api/auth/logout");
    onLogout();
  }

  return (
    <div className="page">
      <header className="topbar">
        <span className="brand">
          <span className="logo">pp</span> pairpad
        </span>
        <span className="spacer" />
        <span className="avatar" style={{ background: me.color }} title={me.name}>
          {me.name[0]!.toUpperCase()}
        </span>
        <span className="muted">{me.name}</span>
        <button onClick={logout}>Log out</button>
      </header>
      <main className="home">
        <section className="card">
          <h2>New document</h2>
          <div className="row">
            <input placeholder="Title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} />
            <select value={language} onChange={(e) => setLanguage(e.target.value)}>
              <option value="javascript">JavaScript</option>
              <option value="typescript">TypeScript</option>
              <option value="python">Python</option>
            </select>
            <button className="primary" onClick={create}>
              Create
            </button>
          </div>
          {error && <div className="error">{error}</div>}
        </section>
        <section className="card">
          <h2>Your documents</h2>
          {docs === null ? (
            <p className="muted">Loading…</p>
          ) : docs.length === 0 ? (
            <p className="muted">Nothing yet. Create a document, or open a link someone shared with you.</p>
          ) : (
            <ul className="doclist">
              {docs.map((d) => (
                <li key={d.id}>
                  <a
                    href={`/d/${d.id}`}
                    onClick={(e) => {
                      e.preventDefault();
                      navigate(`/d/${d.id}`);
                    }}
                  >
                    {d.title}
                  </a>
                  <span className="tag">{d.language}</span>
                  <span className="muted small">
                    by {d.owner} · opened {new Date(d.last_opened_at).toLocaleString()}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </main>
    </div>
  );
}
