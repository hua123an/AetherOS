export const PERSONAL_MEMORY_PAGE_SIZE = 12;
export type PageSlice<T> = { items: T[]; page: number; pageCount: number };

export function clampPage(page: number, total: number, pageSize = PERSONAL_MEMORY_PAGE_SIZE): number {
  const size = Number.isFinite(pageSize) ? Math.max(1, Math.floor(pageSize)) : PERSONAL_MEMORY_PAGE_SIZE;
  const count = Math.max(1, Math.ceil(Math.max(0, total) / size));
  const requested = Number.isFinite(page) ? Math.floor(page) : 0;
  return Math.min(Math.max(0, requested), count - 1);
}

export function personalMemoryPageOffset(page: number, pageSize = PERSONAL_MEMORY_PAGE_SIZE): number {
  const size = Number.isFinite(pageSize) ? Math.max(1, Math.floor(pageSize)) : PERSONAL_MEMORY_PAGE_SIZE;
  return (Number.isFinite(page) ? Math.max(0, Math.floor(page)) : 0) * size;
}

export function paginate<T>(items: T[], requestedPage: number, pageSize = PERSONAL_MEMORY_PAGE_SIZE): PageSlice<T> {
  const size = Number.isFinite(pageSize) ? Math.max(1, Math.floor(pageSize)) : PERSONAL_MEMORY_PAGE_SIZE;
  const page = clampPage(requestedPage, items.length, size);
  return {
    items: items.slice(page * size, (page + 1) * size),
    page,
    pageCount: Math.max(1, Math.ceil(items.length / size)),
  };
}

export function projectNameFromWorkspace(workspace?: string): string {
  return workspace?.split(/[\\/]/).filter(Boolean).at(-1) || "未指定项目";
}

export function normalizeHttpProxy(proxy: string | null | undefined): string {
  return proxy ?? "";
}

export function isSuccessfulActionResult(result: unknown): boolean {
  return result !== false;
}

export function nextRefreshNonce(nonce: number): number {
  return nonce + 1;
}
