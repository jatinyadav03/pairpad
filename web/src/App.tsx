import { useEffect, useState } from "react";
import { api, ApiError, type Me } from "./api.ts";
import { AuthPage } from "./pages/Auth.tsx";
import { EditorPage } from "./pages/EditorPage.tsx";
import { HomePage } from "./pages/Home.tsx";
import { usePath } from "./router.ts";

export function App() {
  const path = usePath();
  const [me, setMe] = useState<Me | null | undefined>(undefined); // undefined = still checking

  useEffect(() => {
    api<Me>("GET", "/api/auth/me")
      .then(setMe)
      .catch((e) => (e instanceof ApiError && e.status === 401 ? setMe(null) : setMe(null)));
  }, []);

  if (me === undefined) return <div className="center muted">Loading…</div>;
  if (me === null) return <AuthPage onLogin={setMe} />;

  const m = path.match(/^\/d\/([0-9a-f-]{36})$/);
  if (m) return <EditorPage key={m[1]} id={m[1]!} me={me} />;
  return <HomePage me={me} onLogout={() => setMe(null)} />;
}
