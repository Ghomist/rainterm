// Rich markdown for agent reports and outputs (GFM: tables, task lists, strikethrough),
// selectable, with copy / export actions.
import { BookPlus, Check, Copy, Download } from "lucide-react";
import { useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ipc } from "@/lib/ipc";
import { newNote } from "@/lib/kb";
import { tr } from "@/lib/i18n";
import { toast } from "@/lib/overlay";
import { writeClipboard } from "@/lib/term-session";
import { cn } from "@/lib/utils";
import { IconButton } from "./panel";
import { useApp } from "@/store/app";

/** Small "Copy" button for a code block (shown on hover, top right). */
export function CopyCodeButton({ text, className }: { text: () => string; className?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void writeClipboard(text().replace(/\n$/, ""));
        setCopied(true);
        setTimeout(() => setCopied(false), 1400);
      }}
      className={cn(
        "press flex items-center gap-1 rounded bg-popover px-1.5 py-0.5 text-[10.5px] text-muted-foreground opacity-0 shadow-sm transition-opacity group-hover:opacity-100 hover:text-foreground",
        copied && "opacity-100",
        className,
      )}
    >
      {copied ? <Check className="size-3 text-success" /> : <Copy className="size-3" />} {copied ? tr("Copied") : tr("Copy")}
    </button>
  );
}

function CodePre(props: React.ComponentProps<"pre">) {
  const ref = useRef<HTMLPreElement>(null);
  const { node: _, ...rest } = props as React.ComponentProps<"pre"> & { node?: unknown };
  return (
    <div className="group relative">
      <pre ref={ref} {...rest} />
      <CopyCodeButton text={() => ref.current?.innerText ?? ""} className="absolute top-1 right-1" />
    </div>
  );
}

export function RichMarkdown({ text, className, compact }: { text: string; className?: string; compact?: boolean }) {
  return (
    <div className={cn("md select-text", compact && "md-compact", className)}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          pre: CodePre,
          a: ({ href, children }) => (
            <a
              href={href}
              onClick={(e) => {
                e.preventDefault();
                if (href && /^https?:\/\//.test(href)) void import("@tauri-apps/plugin-opener").then((o) => o.openUrl(href));
              }}
            >
              {children}
            </a>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

/** Copy, "Save as .md" and "Save to knowledge base" for a piece of markdown. */
export function MarkdownActions({ text, name, className }: { text: string; name: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const kbOn = useApp((s) => s.settings.agentsBoard);
  const copy = async () => {
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };
  const exportMd = async () => {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const safe = name.replace(/[\\/:*?"<>|\n]+/g, " ").trim().slice(0, 60) || "report";
    const path = await save({ defaultPath: `${safe}.md`, filters: [{ name: "Markdown", extensions: ["md"] }] });
    if (!path) return;
    try {
      await ipc.fileWriteText(path, text);
      toast({ kind: "success", title: tr("Saved"), description: path });
    } catch (e) {
      toast({ kind: "error", title: tr("Couldn't save"), description: String(e) });
    }
  };
  return (
    <div className={cn("flex items-center gap-0.5", className)}>
      <IconButton tip={copied ? tr("Copied") : tr("Copy as markdown")} className="size-7" onClick={() => void copy()}>
        {copied ? <Check className="text-success" /> : <Copy />}
      </IconButton>
      <IconButton tip={tr("Export as .md file")} className="size-7" onClick={() => void exportMd()}>
        <Download />
      </IconButton>
      {kbOn && (
        <IconButton tip={tr("Save to knowledge base")} className="size-7" onClick={() => newNote({ title: name, body: text })}>
          <BookPlus />
        </IconButton>
      )}
    </div>
  );
}
