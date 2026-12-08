export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body !== undefined ? { "content-type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : undefined;
  if (!res.ok) throw new ApiError(res.status, data?.error ?? data?.message ?? res.statusText);
  return data as T;
}

/** Where code runs: on the server in Docker, or in the browser of whoever pressed Run. */
export interface ServerConfig {
  runner: "docker" | "browser";
}
let config: Promise<ServerConfig> | null = null;
export const serverConfig = () => (config ??= api<ServerConfig>("GET", "/api/config").catch((e) => ((config = null), Promise.reject(e))));

export interface Me {
  id: number;
  name: string;
  color: string;
}

export interface DocSummary {
  id: string;
  title: string;
  language: string;
  owner: string;
  last_opened_at: string;
}

export interface Version {
  id: string;
  label: string;
  created_at: string;
  created_by: string | null;
  size: number;
}
