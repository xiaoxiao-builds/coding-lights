export const nextPageField = "next_cursor";
export interface ProjectsPageBoundary { next_cursor?: number }
export interface ProjectsPageQuery {
  revision?: number;
  cursor?: number;
  limit?: number;
}

export function parseProjectsPageQuery(query: string): ProjectsPageQuery | null {
  const page: ProjectsPageQuery = {};
  for (const pair of query.split("&")) {
    const match = /^(revision|cursor|limit)=(0|[1-9][0-9]*)$/u.exec(pair);
    if (!match) return null;
    const key = match[1] as keyof ProjectsPageQuery;
    const value = Number(match[2]);
    if (key in page || !Number.isSafeInteger(value) || (key === "limit" && (value < 1 || value > 64))) return null;
    page[key] = value;
  }
  return page;
}
