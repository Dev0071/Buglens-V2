const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

export function timeAgo(iso: string): string {
  const seconds = Math.round((new Date(iso).getTime() - Date.now()) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 60) return rtf.format(seconds, "second");
  if (abs < 3600) return rtf.format(Math.round(seconds / 60), "minute");
  if (abs < 86400) return rtf.format(Math.round(seconds / 3600), "hour");
  return rtf.format(Math.round(seconds / 86400), "day");
}

export function githubFileUrl(repo: string, sha: string, path: string, line?: number): string {
  return `https://github.com/${repo}/blob/${sha}/${path}${line ? `#L${line}` : ""}`;
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/** One-line summary of a tool call's input for the transcript. */
export function describeToolInput(tool: string, input: Record<string, unknown>): string {
  const path = typeof input.path === "string" ? input.path : "";
  switch (tool) {
    case "read_file":
    case "git_blame":
      return `${path}:${input.start_line}-${input.end_line}`;
    case "grep":
      return `/${input.pattern}/${input.path_glob ? ` in ${input.path_glob}` : ""}`;
    case "git_log":
      return path || "all files";
    case "show_commit":
      return `${shortSha(String(input.sha ?? ""))}${path ? ` — ${path}` : ""}`;
    default:
      return JSON.stringify(input).slice(0, 120);
  }
}
