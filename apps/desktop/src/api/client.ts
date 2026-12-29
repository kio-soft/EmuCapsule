import { reactive } from "vue";
import { isRegion, type Paginated, type Region } from "@emucapsule/shared";

export interface ClientSettings {
  serverUrl: string;
  downloadDir: string;
  downloadTempDir: string;
  concurrency: number;
  preferredRegion: Region;
}

const SETTINGS_KEY = "emucapsule.settings";
const SESSION_KEY = "emucapsule.session";

function defaultServer(): string {
  const configured = import.meta.env.VITE_API_BASE;
  return configured && configured.length > 0
    ? configured.replace(/\/+$/, "")
    : "http://127.0.0.1:3000";
}

export function normalizeServer(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("请输入有效的服务端地址");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("服务端地址必须使用 http 或 https");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("服务端地址不能包含账号、查询参数或片段");
  }
  return url.toString().replace(/\/+$/, "").replace(/\/api$/, "");
}

function read(key: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

const saved = read(SETTINGS_KEY);
const savedSession = read(SESSION_KEY);

export const settings = reactive<ClientSettings>({
  serverUrl:
    typeof saved.serverUrl === "string" && saved.serverUrl
      ? saved.serverUrl
      : defaultServer(),
  downloadDir: typeof saved.downloadDir === "string" ? saved.downloadDir : "",
  downloadTempDir: typeof saved.downloadTempDir === "string" ? saved.downloadTempDir : "",
  concurrency:
    typeof saved.concurrency === "number" &&
    Number.isInteger(saved.concurrency) &&
    saved.concurrency >= 1 &&
    saved.concurrency <= 10
      ? saved.concurrency
      : 3,
  preferredRegion:
    typeof saved.preferredRegion === "string" && isRegion(saved.preferredRegion)
      ? saved.preferredRegion
      : "cn",
});

export const session = reactive({
  token:
    typeof savedSession.token === "string" && savedSession.serverUrl === settings.serverUrl
      ? savedSession.token
      : "",
  username:
    typeof savedSession.username === "string" && savedSession.serverUrl === settings.serverUrl
      ? savedSession.username
      : "",
  revision: 0,
});

export function clearSession(): void {
  session.token = "";
  session.username = "";
  localStorage.removeItem(SESSION_KEY);
}

export function saveSettings(next: ClientSettings): void {
  const serverUrl = normalizeServer(next.serverUrl);
  if (
    !Number.isInteger(next.concurrency) ||
    next.concurrency < 1 ||
    next.concurrency > 10
  ) {
    throw new Error("并发数必须是 1 到 10 之间的整数");
  }
  const value: ClientSettings = {
    ...next,
    serverUrl,
    downloadDir: next.downloadDir.trim(),
    downloadTempDir: next.downloadTempDir.trim(),
  };
  if (
    value.downloadTempDir &&
    !value.downloadTempDir.startsWith("browser:") &&
    !/^(?:[a-zA-Z]:[\\/]|\\\\|\/)/.test(value.downloadTempDir)
  ) {
    throw new Error("下载临时目录必须是绝对路径");
  }
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(value));
  const changed = serverUrl !== settings.serverUrl;
  Object.assign(settings, value);
  if (changed) {
    clearSession();
    session.revision++;
  }
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code = "",
  ) {
    super(message);
  }
}

export type Params = Record<string, string | number | boolean | null | undefined>;

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return "操作失败";
}

export function buildUrl(path: string, params?: Params): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value !== undefined && value !== null && value !== "") {
      query.set(key, String(value));
    }
  }
  const suffix = query.toString();
  return `${settings.serverUrl}/api${path}${suffix ? `?${suffix}` : ""}`;
}

async function responseError(response: Response): Promise<ApiError> {
  let message = `请求失败（${response.status}）`;
  let code = "";
  try {
    const body = (await response.json()) as {
      error?: { message?: string; code?: string; details?: Record<string, unknown> };
    };
    if (body.error?.message) message = body.error.message;
    code = body.error?.code ?? "";
  } catch {
    // 非 JSON 错误使用默认提示。
  }
  return new ApiError(message, response.status, code);
}

async function send(
  method: string,
  path: string,
  options: { params?: Params; body?: unknown; signal?: AbortSignal } = {},
): Promise<Response> {
  const token = session.token;
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let body: BodyInit | undefined;
  if (options.body instanceof FormData) {
    body = options.body;
  } else if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  let response: Response;
  try {
    response = await fetch(buildUrl(path, options.params), {
      method,
      headers,
      body,
      signal: options.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new ApiError("无法连接服务端，请检查服务端地址和网络", 0);
  }
  if (!response.ok) {
    if (response.status === 401 && token && token === session.token) {
      clearSession();
    }
    throw await responseError(response);
  }
  return response;
}

export async function api<T>(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  options: { params?: Params; body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  const response = await send(method, path, options);
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

export function get<T>(path: string, params?: Params, signal?: AbortSignal): Promise<T> {
  return api<T>("GET", path, { params, signal });
}

export function post<T>(path: string, body?: unknown): Promise<T> {
  return api<T>("POST", path, { body });
}

export async function getAll<T>(path: string, params: Params = {}): Promise<T[]> {
  const result: T[] = [];
  for (let page = 1; ; page++) {
    const data = await get<Paginated<T>>(path, { ...params, page, pageSize: 100 });
    result.push(...data.data);
    if (data.data.length === 0 || result.length >= data.meta.total) return result;
  }
}

export async function getBlob(path: string, signal?: AbortSignal): Promise<Blob> {
  const response = await send("GET", path, { signal });
  return response.blob();
}

export async function login(username: string, password: string): Promise<void> {
  const serverUrl = settings.serverUrl;
  const result = await post<{ token: string; expiresAt: string }>("/auth/login", {
    username,
    password,
  });
  if (serverUrl !== settings.serverUrl) {
    throw new Error("服务端地址已更改，请重新登录");
  }
  localStorage.setItem(
    SESSION_KEY,
    JSON.stringify({ token: result.token, username, serverUrl }),
  );
  session.username = username;
  session.token = result.token;
}

export async function logout(): Promise<void> {
  try {
    if (session.token) await post<void>("/auth/logout");
  } finally {
    clearSession();
  }
}

export async function downloadRequest(
  serverUrl: string,
  method: "GET" | "POST",
  path: string,
  options: {
    body?: unknown;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  } = {},
): Promise<Response> {
  if (serverUrl !== settings.serverUrl) {
    throw new ApiError("服务端地址已更改", 0, "SERVER_CHANGED");
  }
  const token = session.token;
  if (!token) throw new ApiError("请先登录", 401, "AUTH_REQUIRED");
  const headers: Record<string, string> = {
    ...options.headers,
    Authorization: `Bearer ${token}`,
  };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  let response: Response;
  try {
    response = await fetch(`${serverUrl}/api${path}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
      cache: "no-store",
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new ApiError("网络中断：无法连接服务端", 0);
  }
  if (!response.ok && response.status !== 416) {
    if (response.status === 401 && token === session.token) clearSession();
    throw await responseError(response);
  }
  return response;
}

export function enc(value: string): string {
  return encodeURIComponent(value);
}
