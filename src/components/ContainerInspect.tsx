// Details window for a container or an image (docker / podman inspect), readable at a
// glance: the settings that matter as labelled rows and tables, long command lines split
// one flag per line, secrets in env masked, image layers as a list — and the full JSON
// as a collapsible tree.
import { Check, ChevronRight, Copy, Eye, EyeOff, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { create } from "zustand";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { IconButton, SearchField } from "@/components/ui/panel";
import type { Layer } from "@/lib/containers";
import { lang, tr } from "@/lib/i18n";
import { writeClipboard } from "@/lib/term-session";
import { cn } from "@/lib/utils";
import { Tabs } from "./OpsPanels";

// biome-ignore lint/suspicious/noExplicitAny: docker / podman JSON
type J = any;
type Tab = "overview" | "history" | "json";

interface InspectOpen {
  kind: "container" | "image";
  title: string;
  tab?: Tab;
  /** docker-inspect-shaped data (see lib/containers), and image layers. */
  load: () => Promise<{ data: J; layers: Layer[] | null }>;
}

const useInspect = create<{ open: InspectOpen | null }>(() => ({ open: null }));

export function openInspect(o: InspectOpen) {
  useInspect.setState({ open: o });
}

export function InspectDialog() {
  const open = useInspect((s) => s.open);
  const [data, setData] = useState<J | null>(null);
  const [layers, setLayers] = useState<Layer[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("overview");
  const [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(false);

  // A new subject starts blank; Refresh keeps showing the old data while it loads.
  useEffect(() => {
    setData(null);
    setLayers(null);
    setTab(open?.tab ?? "overview");
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setError(null);
    setLoading(true);
    const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
    open
      .load()
      .then((r) => {
        if (!alive) return;
        setData(r.data);
        setLayers(r.layers ?? []);
      })
      .catch((e) => alive && setError(msg(e)))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [open, reload]);

  const close = () => useInspect.setState({ open: null });
  const isImage = open?.kind === "image";
  const state: string | undefined = data?.State?.Status ?? (typeof data?.State === "string" ? data.State : undefined);

  return (
    <Dialog open={!!open} onOpenChange={(o) => !o && close()}>
      <DialogContent className="flex h-[min(760px,calc(100vh-4rem))] max-w-[min(860px,calc(100%-2rem))] flex-col gap-3 p-0">
        <DialogHeader className="px-5 pt-4">
          <DialogTitle className="flex min-w-0 items-center gap-2 pr-16">
            <span className="truncate">{open?.title}</span>
            {state && <StateBadge state={state} />}
          </DialogTitle>
          <DialogDescription className="truncate font-mono text-[11.5px]">
            {isImage ? (data?.Id ?? "") : data ? `${data.Config?.Image ?? ""} · ${String(data.Id ?? "").slice(0, 12)}` : ""}
          </DialogDescription>
          <IconButton tip={tr("Refresh")} className="absolute top-3 right-10 size-7" onClick={() => setReload((n) => n + 1)}>
            <RefreshCw className={cn(loading && "animate-spin")} />
          </IconButton>
        </DialogHeader>
        <div className="px-5">
          <Tabs
            id="inspect"
            value={tab}
            onChange={setTab}
            options={[
              { value: "overview", label: tr("Overview") },
              ...(isImage ? [{ value: "history" as Tab, label: layers ? tr("Layers ({0})", { 0: layers.length }) : tr("Layers") }] : []),
              { value: "json", label: "JSON" },
            ]}
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-5 select-text">
          {error ? (
            <div className="rounded-md bg-destructive/10 px-3 py-2 text-[12px] whitespace-pre-wrap text-destructive">{error}</div>
          ) : !data ? (
            <div className="py-10 text-center text-[12px] text-muted-foreground">{tr("Loading…")}</div>
          ) : tab === "json" ? (
            <JsonView value={data} />
          ) : tab === "history" ? (
            <LayersView layers={layers} />
          ) : isImage ? (
            <ImageOverview j={data} />
          ) : (
            <ContainerOverview j={data} />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ------------------------------------------------------------------ overview: container

function ContainerOverview({ j }: { j: J }) {
  const st = j.State ?? {};
  const cfg = j.Config ?? {};
  const host = j.HostConfig ?? {};
  const net = j.NetworkSettings ?? {};
  const health = st.Health ?? st.Healthcheck;
  const lastCheck = health?.Log?.at?.(-1);
  const command = [j.Path, ...(j.Args ?? [])].filter((x) => x != null && x !== "");
  const restart = host.RestartPolicy?.Name;

  return (
    <div className="grid gap-3">
      <Section title={tr("General")}>
        <KV
          rows={[
            [tr("Name"), String(j.Name ?? "").replace(/^\//, "")],
            ["ID", <Mono key="id" text={j.Id} copy />],
            [tr("Image"), <Mono key="img" text={cfg.Image ?? j.ImageName} copy />],
            [tr("Created"), when(j.Created)],
            [tr("Command"), command.length ? <Cmd key="cmd" args={command} /> : null],
            [tr("Working dir"), cfg.WorkingDir && <Mono key="wd" text={cfg.WorkingDir} />],
            [tr("User"), cfg.User && <Mono key="u" text={cfg.User} />],
            [tr("Hostname"), cfg.Hostname && <Mono key="h" text={cfg.Hostname} />],
          ]}
        />
      </Section>

      <Section title={tr("State")}>
        <KV
          rows={[
            [tr("Status"), st.Status ? <StateBadge key="s" state={st.Status} /> : null],
            [st.Running ? tr("Running since") : tr("Started"), when(st.StartedAt)],
            [tr("Finished"), st.Running ? null : when(st.FinishedAt)],
            [tr("Exit code"), !st.Running && st.ExitCode != null ? String(st.ExitCode) : null],
            [tr("Error"), st.Error || null],
            [tr("Killed (out of memory)"), st.OOMKilled ? tr("yes") : null],
            [tr("Restarts"), j.RestartCount ? String(j.RestartCount) : null],
            [
              tr("Health"),
              health?.Status ? (
                <div key="hl" className="grid gap-1">
                  <StateBadge state={health.Status} />
                  {lastCheck?.Output?.trim() && <pre className="max-h-24 overflow-auto rounded bg-inset px-2 py-1 font-mono text-[11px] whitespace-pre-wrap">{lastCheck.Output.trim()}</pre>}
                </div>
              ) : null,
            ],
          ]}
        />
      </Section>

      <PortsSection ports={net.Ports ?? host.PortBindings} />

      <EnvSection env={cfg.Env} />

      {!!j.Mounts?.length && (
        <Section title={tr("Mounts")} count={j.Mounts.length}>
          <Table
            head={[tr("Type"), tr("On the host"), tr("In the container"), ""]}
            rows={(j.Mounts as J[]).map((m) => [
              <Chip key="t">{m.Type}</Chip>,
              <Mono key="s" text={m.Type === "volume" && m.Name ? m.Name : m.Source} copy />,
              <Mono key="d" text={m.Destination} copy />,
              <span key="rw" className={cn("text-[11px]", m.RW === false ? "text-warning" : "text-muted-foreground")}>
                {m.RW === false ? tr("read-only") : "rw"}
              </span>,
            ])}
          />
        </Section>
      )}

      {net.Networks && Object.keys(net.Networks).length > 0 && (
        <Section title={tr("Networks")} count={Object.keys(net.Networks).length}>
          <Table
            head={[tr("Network"), tr("IP address"), tr("Gateway"), tr("Aliases")]}
            rows={Object.entries(net.Networks as Record<string, J>).map(([name, n]) => [
              <span key="n" className="font-medium">{name}</span>,
              <Mono key="ip" text={n.IPAddress ? `${n.IPAddress}${n.IPPrefixLen ? `/${n.IPPrefixLen}` : ""}` : ""} copy />,
              <Mono key="gw" text={n.Gateway} />,
              <span key="a" className="text-[11.5px] text-muted-foreground">{(n.Aliases ?? []).filter((a: string) => !String(j.Id).startsWith(a)).join(", ")}</span>,
            ])}
          />
        </Section>
      )}

      <Section title={tr("Runtime settings")}>
        <KV
          rows={[
            [tr("Restart policy"), restart && restart !== "no" ? `${restart}${host.RestartPolicy?.MaximumRetryCount ? ` (max ${host.RestartPolicy.MaximumRetryCount})` : ""}` : tr("never")],
            [tr("Network mode"), host.NetworkMode],
            [tr("Memory limit"), host.Memory ? bytes(host.Memory) : null],
            [tr("CPUs"), host.NanoCpus ? String(host.NanoCpus / 1e9) : host.CpuShares ? `shares ${host.CpuShares}` : null],
            [tr("Privileged"), host.Privileged ? tr("yes") : null],
            [tr("Added capabilities"), host.CapAdd?.length ? <Chips key="cap" items={host.CapAdd} /> : null],
            [tr("Extra hosts"), host.ExtraHosts?.length ? <Chips key="eh" items={host.ExtraHosts} mono /> : null],
            [tr("DNS"), host.Dns?.length ? <Chips key="dns" items={host.Dns} mono /> : null],
            [tr("Devices"), host.Devices?.length ? <Chips key="dev" items={(host.Devices as J[]).map((d) => `${d.PathOnHost}:${d.PathInContainer}`)} mono /> : null],
            [tr("Logging"), host.LogConfig?.Type ? `${host.LogConfig.Type}${optsText(host.LogConfig.Config)}` : null],
            [tr("Auto-remove"), host.AutoRemove ? tr("yes") : null],
          ]}
        />
      </Section>

      <LabelsSection labels={cfg.Labels} />
    </div>
  );
}

// ------------------------------------------------------------------ overview: image

function ImageOverview({ j }: { j: J }) {
  const cfg = j.Config ?? j.ContainerConfig ?? {};
  const platform = [j.Os, j.Architecture, j.Variant].filter(Boolean).join(" / ");
  return (
    <div className="grid gap-3">
      <Section title={tr("General")}>
        <KV
          rows={[
            [tr("Tags"), j.RepoTags?.length ? <Chips key="t" items={j.RepoTags} mono /> : null],
            ["ID", <Mono key="id" text={j.Id} copy />],
            [tr("Digest"), j.RepoDigests?.length ? <div key="d" className="grid gap-0.5">{(j.RepoDigests as string[]).map((d) => <Mono key={d} text={d} copy />)}</div> : null],
            [tr("Created"), when(j.Created)],
            [tr("Size"), j.Size ? bytes(j.Size) : null],
            [tr("Platform"), platform || null],
            [tr("Layers"), j.RootFS?.Layers?.length ? String(j.RootFS.Layers.length) : null],
            [tr("Author"), j.Author || null],
          ]}
        />
      </Section>
      <Section title={tr("Defaults for containers")}>
        <KV
          rows={[
            [tr("Entrypoint"), cfg.Entrypoint?.length ? <Cmd key="ep" args={cfg.Entrypoint} /> : null],
            [tr("Command"), cfg.Cmd?.length ? <Cmd key="cmd" args={cfg.Cmd} /> : null],
            [tr("Working dir"), cfg.WorkingDir && <Mono key="wd" text={cfg.WorkingDir} />],
            [tr("User"), cfg.User && <Mono key="u" text={cfg.User} />],
            [tr("Exposed ports"), cfg.ExposedPorts ? <Chips key="p" items={Object.keys(cfg.ExposedPorts)} mono /> : null],
            [tr("Volumes"), cfg.Volumes ? <Chips key="v" items={Object.keys(cfg.Volumes)} mono /> : null],
            [tr("Stop signal"), cfg.StopSignal || null],
          ]}
        />
      </Section>
      <EnvSection env={cfg.Env} />
      <LabelsSection labels={cfg.Labels} />
    </div>
  );
}

// ------------------------------------------------------------------ sections

function PortsSection({ ports }: { ports: Record<string, { HostIp?: string; HostPort?: string }[] | null> | null | undefined }) {
  if (!ports || !Object.keys(ports).length) return null;
  const rows = Object.entries(ports).flatMap(([cport, binds]) =>
    binds?.length
      ? binds.map((b) => ({ host: `${b.HostIp && b.HostIp !== "0.0.0.0" && b.HostIp !== "::" ? b.HostIp : "*"}:${b.HostPort}`, cport, published: true }))
      : [{ host: "", cport, published: false }],
  );
  // IPv4 and IPv6 bindings of the same port read as one.
  const seen = new Set<string>();
  const uniq = rows.filter((r) => !seen.has(`${r.host}|${r.cport}`) && seen.add(`${r.host}|${r.cport}`));
  return (
    <Section title={tr("Ports")} count={uniq.length}>
      <Table
        head={[tr("On the host"), "", tr("In the container")]}
        rows={uniq.map((r) => [
          r.published ? <Mono key="h" text={r.host} copy /> : <span key="h" className="text-[11.5px] text-muted-foreground">{tr("not published")}</span>,
          <span key="a" className="text-muted-foreground">→</span>,
          <Mono key="c" text={r.cport} />,
        ])}
      />
    </Section>
  );
}

const SECRET = /pass|secret|token|key|credential|pwd|auth/i;

function EnvSection({ env }: { env: string[] | null | undefined }) {
  const [reveal, setReveal] = useState(false);
  if (!env?.length) return null;
  const pairs = env.map((e) => {
    const i = e.indexOf("=");
    return i < 0 ? ([e, ""] as [string, string]) : ([e.slice(0, i), e.slice(i + 1)] as [string, string]);
  });
  const hasSecret = pairs.some(([k]) => SECRET.test(k));
  return (
    <Section
      title={tr("Environment")}
      count={pairs.length}
      actions={
        <>
          {hasSecret && (
            <IconButton tip={reveal ? tr("Hide secret values") : tr("Show secret values")} className="size-6" onClick={() => setReveal(!reveal)}>
              {reveal ? <EyeOff /> : <Eye />}
            </IconButton>
          )}
          <CopyButton text={env.join("\n")} tip={tr("Copy as KEY=value lines")} />
        </>
      }
    >
      <PairTable pairs={pairs} mask={reveal ? undefined : SECRET} />
    </Section>
  );
}

function LabelsSection({ labels }: { labels: Record<string, string> | null | undefined }) {
  if (!labels || !Object.keys(labels).length) return null;
  const pairs = Object.entries(labels).sort(([a], [b]) => a.localeCompare(b));
  return (
    <Section title={tr("Labels")} count={pairs.length} defaultOpen={pairs.length <= 8}>
      <PairTable pairs={pairs} />
    </Section>
  );
}

function LayersView({ layers }: { layers: Layer[] | null }) {
  if (!layers) return <div className="py-10 text-center text-[12px] text-muted-foreground">{tr("Loading…")}</div>;
  if (!layers.length) return <div className="py-10 text-center text-[12px] text-muted-foreground">{tr("No layer history")}</div>;
  // Oldest first: reads like the Dockerfile.
  return (
    <div className="grid gap-1.5">
      {[...layers].reverse().map((l, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static list
        <div key={i} className="rounded-md border border-ov/[0.07] bg-inset/50 px-2.5 py-1.5">
          <div className="mb-1 flex items-center gap-2 text-[11px] text-muted-foreground">
            <span className="font-mono">#{i + 1}</span>
            <span className="flex-1">{l.created}</span>
            <span className={cn("font-mono", l.size !== "0B" && l.size !== "0 B" && "text-foreground")}>{l.size}</span>
          </div>
          <pre className="font-mono text-[11.5px] leading-relaxed break-all whitespace-pre-wrap">{layerStep(l.by)}</pre>
          {l.comment && <div className="mt-0.5 text-[11px] text-muted-foreground">{l.comment}</div>}
        </div>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ building blocks

function Section({
  title,
  count,
  actions,
  defaultOpen = true,
  children,
}: {
  title: string;
  count?: number;
  actions?: React.ReactNode;
  defaultOpen?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className="rounded-lg border border-ov/[0.07]">
      <div className="flex items-center gap-1 px-2.5 py-1.5">
        <button type="button" onClick={() => setOpen(!open)} className="flex flex-1 items-center gap-1.5 text-left text-[12px] font-semibold">
          <ChevronRight className={cn("size-3.5 text-muted-foreground transition-transform", open && "rotate-90")} />
          {title}
          {count != null && <span className="font-normal text-muted-foreground">{count}</span>}
        </button>
        {open && actions}
      </div>
      {open && <div className="border-t border-ov/[0.06] px-2.5 py-2">{children}</div>}
    </section>
  );
}

/** Label / value rows; empty values are left out. */
function KV({ rows }: { rows: [string, React.ReactNode][] }) {
  const shown = rows.filter(([, v]) => v != null && v !== "" && v !== false);
  if (!shown.length) return <div className="text-[12px] text-muted-foreground">{tr("Nothing set")}</div>;
  return (
    <div className="grid grid-cols-[minmax(90px,max-content)_1fr] gap-x-4 gap-y-1.5 text-[12px]">
      {shown.map(([k, v]) => (
        <div key={k} className="contents">
          <div className="pt-px text-muted-foreground">{k}</div>
          <div className="min-w-0 break-words">{v}</div>
        </div>
      ))}
    </div>
  );
}

function Table({ head, rows }: { head: string[]; rows: React.ReactNode[][] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-[12px]">
        <thead>
          <tr className="text-left text-[11px] text-muted-foreground">
            {head.map((h, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: static header
              <th key={i} className="pr-3 pb-1 font-normal">{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static rows
            <tr key={i} className="border-t border-ov/[0.05] align-top">
              {r.map((c, k) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: static cells
                <td key={k} className="py-1 pr-3">{c}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** KEY → value table with a filter for long lists; values whose key matches `mask` are hidden. */
function PairTable({ pairs, mask }: { pairs: [string, string][]; mask?: RegExp }) {
  const [q, setQ] = useState("");
  const f = q.trim().toLowerCase();
  const shown = f ? pairs.filter(([k, v]) => k.toLowerCase().includes(f) || v.toLowerCase().includes(f)) : pairs;
  return (
    <div className="grid gap-1.5">
      {pairs.length > 10 && <SearchField value={q} onChange={setQ} placeholder={tr("Filter")} />}
      <div className="grid grid-cols-[minmax(120px,max-content)_1fr] gap-x-4 font-mono text-[11.5px]">
        {shown.map(([k, v]) => (
          <div key={k} className="contents">
            <div className="border-t border-ov/[0.05] py-1 break-all text-primary/90">{k}</div>
            <div className="group flex min-w-0 items-start gap-1 border-t border-ov/[0.05] py-1">
              <span className="min-w-0 flex-1 break-all whitespace-pre-wrap">
                {mask?.test(k) && v ? "••••••••" : v || <span className="text-muted-foreground">""</span>}
              </span>
              <CopyButton text={v} tip={tr("Copy value")} hover />
            </div>
          </div>
        ))}
        {!shown.length && <div className="col-span-2 py-1 text-muted-foreground">{tr("No matches")}</div>}
      </div>
    </div>
  );
}

function Mono({ text, copy }: { text?: string | null; copy?: boolean }) {
  if (!text) return null;
  return (
    <span className="group inline-flex max-w-full items-start gap-1">
      <span className="min-w-0 font-mono text-[11.5px] break-all">{text}</span>
      {copy && <CopyButton text={text} hover />}
    </span>
  );
}

/** A command line, one flag (with its value) per line when it's long. */
function Cmd({ args }: { args: string[] }) {
  const text = cmdLines(args);
  return (
    <div className="group relative">
      <pre className="overflow-x-auto rounded-md bg-inset px-2 py-1 pr-7 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-all">{text}</pre>
      <span className="absolute top-1 right-1">
        <CopyButton text={args.map(quote).join(" ")} hover />
      </span>
    </div>
  );
}

function Chip({ children, mono }: { children: React.ReactNode; mono?: boolean }) {
  return <span className={cn("inline-block rounded bg-ov/[0.07] px-1.5 py-px text-[11px]", mono && "font-mono")}>{children}</span>;
}

function Chips({ items, mono }: { items: string[]; mono?: boolean }) {
  return (
    <div className="flex flex-wrap gap-1">
      {items.map((x) => (
        <Chip key={x} mono={mono}>
          {x}
        </Chip>
      ))}
    </div>
  );
}

function StateBadge({ state }: { state: string }) {
  const s = state.toLowerCase();
  const cls =
    s === "running" || s === "healthy"
      ? "bg-success/15 text-success"
      : s === "exited" || s === "dead" || s === "unhealthy"
        ? "bg-destructive/12 text-destructive"
        : "bg-warning/15 text-warning";
  return <span className={cn("inline-block rounded px-1.5 py-px text-[11px] font-medium", cls)}>{state}</span>;
}

function CopyButton({ text, tip, hover }: { text: string; tip?: string; hover?: boolean }) {
  const [done, setDone] = useState(false);
  return (
    <IconButton
      tip={done ? tr("Copied") : (tip ?? tr("Copy"))}
      className={cn("size-5 shrink-0 [&_svg]:size-3", hover && !done && "opacity-0 group-hover:opacity-100")}
      onClick={() => {
        void writeClipboard(text);
        setDone(true);
        setTimeout(() => setDone(false), 1200);
      }}
    >
      {done ? <Check className="text-success" /> : <Copy />}
    </IconButton>
  );
}

// ------------------------------------------------------------------ JSON tree

function JsonView({ value }: { value: J }) {
  const text = useMemo(() => JSON.stringify(value, null, 2), [value]);
  return (
    <div className="grid gap-2">
      <div className="flex justify-end">
        <CopyButton text={text} tip={tr("Copy JSON")} />
      </div>
      <div className="font-mono text-[11.5px] leading-relaxed">
        <JsonNode value={value} depth={0} />
      </div>
    </div>
  );
}

function JsonNode({ name, value, depth }: { name?: string; value: J; depth: number }) {
  const isObj = value !== null && typeof value === "object";
  const entries: [string, J][] = isObj ? (Array.isArray(value) ? value.map((v, i) => [String(i), v]) : Object.entries(value)) : [];
  const [open, setOpen] = useState(depth < 1 || (depth < 2 && entries.length <= 6));
  const key = name != null && <span className="text-primary/90">{name}: </span>;
  if (!isObj)
    return (
      <div className="break-all" style={{ paddingLeft: depth ? 14 : 0 }}>
        {key}
        <span className={typeof value === "string" ? "text-success" : value === null ? "text-muted-foreground" : "text-warning"}>{JSON.stringify(value)}</span>
      </div>
    );
  const brackets = Array.isArray(value) ? ["[", "]"] : ["{", "}"];
  return (
    <div style={{ paddingLeft: depth ? 14 : 0 }}>
      <button type="button" onClick={() => setOpen(!open)} className="inline-flex items-center gap-0.5 text-left hover:text-foreground">
        <ChevronRight className={cn("-ml-3.5 size-3 text-muted-foreground transition-transform", open && "rotate-90")} />
        {key}
        <span className="text-muted-foreground">
          {brackets[0]}
          {!open && `${entries.length ? ` ${entries.length} ` : ""}${brackets[1]}`}
        </span>
      </button>
      {open && (
        <>
          {entries.map(([k, v]) => (
            <JsonNode key={k} name={Array.isArray(value) ? undefined : k} value={v} depth={depth + 1} />
          ))}
          <div className="text-muted-foreground">{brackets[1]}</div>
        </>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ formatting

const quote = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** Short commands on one line; long ones one flag (plus its value) per line. */
export function cmdLines(args: string[]): string {
  const q = args.map(quote);
  if (q.join(" ").length <= 70 && q.length <= 5) return q.join(" ");
  const lines: string[][] = [];
  for (const a of q) {
    const last = lines.at(-1);
    const flagWaiting = last && last.length === 1 && last[0].startsWith("-") && !last[0].includes("=");
    if (!last || a.startsWith("-") || !flagWaiting) lines.push([a]);
    else last.push(a);
  }
  // The program and its first plain words (subcommands) stay together.
  while (lines.length > 1 && !lines[1][0].startsWith("-") && !lines[0].some((x) => x.startsWith("-")) && lines[0].join(" ").length < 40)
    lines.splice(0, 2, [...lines[0], ...lines[1]]);
  return lines.map((l, i) => `${i ? "  " : ""}${l.join(" ")}${i < lines.length - 1 ? " \\" : ""}`).join("\n");
}

/** A layer's build step, readable: Dockerfile form, `&&` chains split per line. */
export function layerStep(by: string): string {
  let s = by.trim().replace(/\s*# buildkit$/, "");
  s = s.replace(/^\/bin\/sh -c #\(nop\)\s+/, "");
  s = s.replace(/^\|\d+ (?:\S+=\S* )*/, ""); // build args prefix: |2 A=1 B=2 …
  s = s.replace(/^\/bin\/sh -c /, "RUN ");
  return s.replace(/\s+&&\s+/g, " \\\n    && ").replace(/;\s+(?=\S)/g, "; \\\n    ");
}

function optsText(o: Record<string, string> | null | undefined) {
  const e = o ? Object.entries(o) : [];
  return e.length ? ` (${e.map(([k, v]) => `${k}=${v}`).join(", ")})` : "";
}

function bytes(n: number): string {
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) (n /= 1024), i++;
  return `${n >= 10 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
}

/** "2026-11-29 14:03:12 (3 hours ago)"; nothing for docker's zero time. */
function when(iso: string | number | null | undefined): string | null {
  if (iso == null || iso === "" || String(iso).startsWith("0001-")) return null;
  const d = typeof iso === "number" ? new Date(iso * 1000) : new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const loc = lang() === "zh" ? "zh-CN" : "en";
  const sec = (d.getTime() - Date.now()) / 1000;
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ["year", 31536000],
    ["month", 2592000],
    ["day", 86400],
    ["hour", 3600],
    ["minute", 60],
    ["second", 1],
  ];
  const [unit, size] = units.find(([, s]) => Math.abs(sec) >= s) ?? ["second", 1];
  const rel = new Intl.RelativeTimeFormat(loc, { numeric: "auto" }).format(Math.round(sec / size), unit);
  return `${d.toLocaleString(loc, { hour12: false })} (${rel})`;
}
