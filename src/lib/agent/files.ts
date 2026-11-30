// File tools for the built-in agent: read / list / write / edit files where the pane's
// shell runs (this computer, or the SSH host over SFTP) without typing heredocs or `cat`
// into the terminal. Relative paths are taken from the shell's directory (OSC 7).
import { type FsTarget, type LlmToolDef, ipc } from "@/lib/ipc";
import type { Pane } from "@/store/app";

export const FILE_TOOLS: LlmToolDef[] = [
  {
    name: "read_file",
    description:
      "Read a text file where this terminal's shell runs (the SSH host for SSH sessions). Returns numbered lines (line<TAB>text). Use offset/limit for long files. Prefer this over cat / head / less in the terminal.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute, ~/…, or relative to the shell's current directory." },
        offset: { type: "number", description: "First line to return, 1-based (default 1)." },
        limit: { type: "number", description: "How many lines (default 400, max 2000)." },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "list_dir",
    description: "List a directory where this terminal's shell runs: folders first (ending in /), then files with their size.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Default: the shell's current directory." } },
      additionalProperties: false,
    },
  },
  {
    name: "write_file",
    description:
      "Create a text file or replace its whole content (missing folders are created). Use this instead of heredocs, echo > or tee in the terminal. For small changes to an existing file use edit_file.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string", description: "The complete new content." },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "edit_file",
    description:
      "Change part of a text file: replace old_text (copied exactly from read_file output, without the line numbers, including indentation) with new_text. old_text must occur exactly once unless replace_all is true; include a few surrounding lines to make it unique. Use instead of sed -i in the terminal.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        old_text: { type: "string" },
        new_text: { type: "string" },
        replace_all: { type: "boolean", description: "Replace every occurrence (default false)." },
      },
      required: ["path", "old_text", "new_text"],
      additionalProperties: false,
    },
  },
];

export const FILE_TOOL_NAMES = new Set(FILE_TOOLS.map((t) => t.name));

const isWin = navigator.userAgent.includes("Windows");

interface Where {
  target: FsTarget;
  cwd: string | null;
  /** Windows paths (local shell on Windows). */
  win: boolean;
}

/** Where the pane's files live, or why its files can't be reached. */
export function fileWhere(p: Pane): Where | string {
  if (p.kind === "ssh") {
    const sid = p.session?.sessionId;
    if (!sid || p.status !== "connected") return "The SSH session is not connected.";
    return { target: { kind: "ssh", sessionId: sid }, cwd: p.cwd, win: false };
  }
  if (p.kind === "local") return { target: { kind: "local" }, cwd: p.cwd, win: isWin };
  return "This terminal has no file system (serial console).";
}

/** Git Bash `/c/x` and WSL `/mnt/c/x` → `C:\x`; other POSIX paths have no Windows form here. */
function posixToWin(p: string): string | null {
  const m = /^(?:\/mnt)?\/([A-Za-z])(?:\/(.*))?$/.exec(p);
  return m ? `${m[1].toUpperCase()}:\\${(m[2] ?? "").replace(/\//g, "\\")}` : null;
}

/** Drop `.` and resolve `..` (no filesystem access). */
function normalize(p: string, win: boolean): string {
  const sep = win ? "\\" : "/";
  const parts = (win ? p.replace(/\//g, "\\") : p).split(sep);
  const head = parts.shift() ?? ""; // "" for /abs, "C:" for C:\abs
  const out: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return `${head}${sep}${out.join(sep)}`;
}

const homes = new Map<string, string>();
async function home(w: Where): Promise<string> {
  const key = w.target.kind === "ssh" ? w.target.sessionId : "local";
  let h = homes.get(key);
  if (!h) homes.set(key, (h = await ipc.fsHome(w.target)));
  return h;
}

export async function resolvePath(w: Where, raw: string): Promise<string> {
  let p = raw.trim();
  if (!p) throw new Error("No path given.");
  if (p === "~" || p.startsWith("~/") || (w.win && p.startsWith("~\\"))) p = `${await home(w)}${w.win ? "\\" : "/"}${p.slice(2)}`;
  if (w.win) {
    if (p.startsWith("\\\\")) return p;
    if (/^[A-Za-z]:[\\/]/.test(p)) return normalize(p, true);
    if (p.startsWith("/")) {
      const m = posixToWin(p);
      if (m) return normalize(m, true);
      throw new Error(`${p} is a path inside WSL / Git Bash that the file tools can't reach; use run_command for it, or a Windows path (C:\\…).`);
    }
    const base = w.cwd && (/^[A-Za-z]:/.test(w.cwd) ? w.cwd : posixToWin(w.cwd));
    if (!base) throw new Error("The shell's current directory isn't known here (or it's inside WSL); use an absolute path.");
    return normalize(`${base}\\${p}`, true);
  }
  if (p.startsWith("/")) return normalize(p, false);
  return normalize(`${w.cwd ?? (await home(w))}/${p}`, false);
}

// ------------------------------------------------------------------ the tools

export interface FileAction {
  /** One line for the step ("edit ~/app/config.yml"). */
  label: string;
  /** Changes something (asks first unless the mode allows it). */
  writes: boolean;
  /** What will change, as a small diff, shown while asking. */
  preview?: string;
  run: () => Promise<string>;
}

const MAX_OUT = 60_000;

/** Read for editing: CRLF files are handled as LF and written back as CRLF. */
async function readForEdit(w: Where, path: string): Promise<{ text: string; crlf: boolean } | null> {
  let f: { text: string; utf8: boolean };
  try {
    f = await ipc.fsReadText(w.target, path);
  } catch (e) {
    const msg = String(e);
    if (/no such file|not found|cannot find|NoSuchFile|os error 2\b|os error 3\b/i.test(msg)) return null;
    throw new Error(msg);
  }
  if (!f.utf8) throw new Error(`${path} isn't UTF-8 text (e.g. GBK / Latin-1); changing it here would damage it. Use run_command instead.`);
  const crlf = f.text.includes("\r\n");
  return { text: crlf ? f.text.replace(/\r\n/g, "\n") : f.text, crlf };
}

/** Prepare a file tool call; `run` does it. Throws for bad input. */
export async function fileAction(w: Where, name: string, input: Record<string, unknown>): Promise<FileAction> {
  const raw = String(input.path ?? (name === "list_dir" ? "." : ""));
  const path = await resolvePath(w, raw);

  if (name === "read_file") {
    return {
      label: `read ${path}`,
      writes: false,
      run: async () => {
        const f = await ipc.fsReadText(w.target, path);
        const lines = f.text.replace(/\r\n/g, "\n").split("\n");
        if (lines.at(-1) === "") lines.pop();
        const from = Math.max(1, Math.floor(Number(input.offset) || 1));
        const n = Math.min(2000, Math.max(1, Math.floor(Number(input.limit) || 400)));
        let out = lines
          .slice(from - 1, from - 1 + n)
          .map((l, i) => `${from + i}\t${l}`)
          .join("\n");
        if (out.length > MAX_OUT) out = `${out.slice(0, MAX_OUT)}\n… (cut; read a smaller range)`;
        if (!lines.length) out = "(empty file)";
        else if (from > lines.length) out = `(the file has only ${lines.length} lines)`;
        else if (from - 1 + n < lines.length) out += `\n… (${lines.length} lines in total; continue with offset ${from + n})`;
        if (!f.utf8) out = `(not valid UTF-8; shown with replacement characters)\n${out}`;
        return out;
      },
    };
  }

  if (name === "list_dir") {
    return {
      label: `list ${path}`,
      writes: false,
      run: async () => {
        const l = await ipc.fsList(w.target, path);
        const sorted = [...l.entries].sort((a, b) => Number(b.kind === "dir") - Number(a.kind === "dir") || a.name.localeCompare(b.name));
        const shown = sorted.slice(0, 500).map((e) => (e.kind === "dir" ? `${e.name}/` : `${e.name}  ${e.size}`));
        return `${l.path}\n${shown.join("\n") || "(empty)"}${sorted.length > 500 ? `\n… (${sorted.length - 500} more)` : ""}`;
      },
    };
  }

  if (name === "write_file") {
    const content = String(input.content ?? "");
    const old = await readForEdit(w, path).catch((e: Error) => {
      // Not text we can show (binary, too big, not UTF-8): overwrite still allowed, no diff.
      if (/isn't UTF-8|binary|too large/.test(e.message)) return { text: "", crlf: false, opaque: true };
      throw e;
    });
    const isNew = old === null;
    const lines = content.split("\n").length;
    return {
      label: `${isNew ? "create" : "write"} ${path} (${lines} line${lines === 1 ? "" : "s"})`,
      writes: true,
      preview: isNew || (old && "opaque" in old) ? head(content) : diff(old.text, content),
      run: async () => {
        const out = old?.crlf && !content.includes("\r") ? content.replace(/\n/g, "\r\n") : content;
        await ipc.fsWriteText(w.target, path, out);
        return isNew ? `Created ${path} (${lines} lines).` : `Wrote ${path} (${lines} lines).`;
      },
    };
  }

  if (name === "edit_file") {
    const from = String(input.old_text ?? "").replace(/\r\n/g, "\n");
    const to = String(input.new_text ?? "").replace(/\r\n/g, "\n");
    if (!from) throw new Error("old_text is empty; to create a file use write_file.");
    const f = await readForEdit(w, path);
    if (!f) throw new Error(`${path} doesn't exist; use write_file to create it.`);
    const count = f.text.split(from).length - 1;
    if (!count)
      throw new Error(`old_text was not found in ${path}. Read the file again (read_file) and copy the text exactly, with its indentation and without the line numbers.`);
    if (count > 1 && !input.replace_all)
      throw new Error(`old_text occurs ${count} times in ${path}; include more surrounding lines to make it unique, or set replace_all.`);
    const next = input.replace_all ? f.text.split(from).join(to) : f.text.replace(from, () => to);
    return {
      label: `edit ${path}${count > 1 ? ` (${count} places)` : ""}`,
      writes: true,
      preview: diff(f.text, next),
      run: async () => {
        await ipc.fsWriteText(w.target, path, f.crlf ? next.replace(/\n/g, "\r\n") : next);
        return `Edited ${path}${count > 1 ? ` (${count} places)` : ""}.`;
      },
    };
  }

  throw new Error(`Unknown tool ${name}.`);
}

// ------------------------------------------------------------------ preview

function head(text: string, max = 60): string {
  const lines = text.split("\n");
  const shown = lines.slice(0, max).map((l) => `+ ${l}`);
  return lines.length > max ? `${shown.join("\n")}\n… (${lines.length - max} more lines)` : shown.join("\n");
}

/** A small diff: the changed region between common head and tail, with 2 lines of context. */
export function diff(a: string, b: string, max = 80): string {
  if (a === b) return "(no change)";
  const x = a.split("\n");
  const y = b.split("\n");
  let s = 0;
  while (s < x.length && s < y.length && x[s] === y[s]) s++;
  let e = 0;
  while (e < x.length - s && e < y.length - s && x[x.length - 1 - e] === y[y.length - 1 - e]) e++;
  const ctx = 2;
  const out: string[] = [];
  const c0 = Math.max(0, s - ctx);
  if (c0 > 0) out.push(`@@ line ${c0 + 1}`);
  for (let i = c0; i < s; i++) out.push(`  ${x[i]}`);
  for (let i = s; i < x.length - e; i++) out.push(`- ${x[i]}`);
  for (let i = s; i < y.length - e; i++) out.push(`+ ${y[i]}`);
  for (let i = x.length - e; i < Math.min(x.length, x.length - e + ctx); i++) out.push(`  ${x[i]}`);
  return out.length > max ? `${out.slice(0, max).join("\n")}\n… (${out.length - max} more lines)` : out.join("\n");
}
