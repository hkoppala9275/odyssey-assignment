/** Orval mutator: adds the base URL and the selected demo bearer token to every call. */
export const API_BASE = "http://localhost:8787";

let token = localStorage.getItem("odyssey-token") ?? "demo-bistro-token";
export const getToken = () => token;
export const setToken = (t: string) => {
  token = t;
  localStorage.setItem("odyssey-token", t);
};

export async function apiFetch<T>(url: string, options: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${url}`, {
    ...options,
    headers: { ...(options.headers as Record<string, string>), Authorization: `Bearer ${token}` },
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  return { data, status: res.status, headers: res.headers } as T;
}
