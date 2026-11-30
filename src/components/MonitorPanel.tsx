// Resource monitor dock, organised by resource: Overview / CPU / Memory / GPU / Disk.
// Charts follow one rule set: one y-axis, thin 2px lines, quiet grid, hover crosshair
// with the value read out in the chart header, a legend only for multi-series charts.
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  Activity,
  ChevronLeft,
  ChevronRight,
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ClipboardCopy,
  Cpu,
  FolderOpen,
  Gpu,
  HardDrive,
  MemoryStick,
  OctagonX,
  X,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { PanelHeader, SearchField } from "@/components/ui/panel";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tooltip } from "@/components/ui/tooltip";
import { ipc, type MonitorDisk, type MonitorGpu, type MonitorProc, type MonitorSnapshot } from "@/lib/ipc";
import {
  fmtBytes,
  fmtRate,
  fmtUptime,
  type MachineState,
  machineKey,
  RANGES,
  type Sample,
  setRange,
  useMonitor,
} from "@/lib/monitor";
import { confirm, toast } from "@/lib/overlay";
import { cn } from "@/lib/utils";
import { useActivePane, useApp } from "@/store/app";
import { lang, tr } from "@/lib/i18n";

export function useActiveMachine(): { key: string | null; state: MachineState | null } {
  const pane = useActivePane();
  const remoteOk = useApp((s) => s.settings.monitorRemote);
  const raw = pane ? machineKey(pane.kind, pane.status === "connected" ? pane.session.sessionId : null) : null;
  const key = raw && (raw === "local" || remoteOk) ? raw : null;
  const state = useMonitor((s) => (key ? (s.machines[key] ?? null) : null));
  return { key, state };
}

type TabId = "overview" | "cpu" | "memory" | "gpu" | "disk";

export function MonitorPanel() {
  const { key, state } = useActiveMachine();
  const pane = useActivePane();
  const snap = state?.snap;
  const [tab, setTab] = useState<TabId>("overview");
  const tabs: { id: TabId; label: string; icon: React.ReactNode }[] = [
    { id: "overview", label: tr("Overview"), icon: <Activity /> },
    { id: "cpu", label: tr("CPU"), icon: <Cpu /> },
    { id: "memory", label: tr("Memory"), icon: <MemoryStick /> },
    ...(snap?.gpus.length ? [{ id: "gpu" as const, label: acceleratorLabel(snap.gpus), icon: <Gpu /> }] : []),
    { id: "disk", label: tr("Disk"), icon: <HardDrive /> },
  ];
  const current = tabs.some((t) => t.id === tab) ? tab : "overview";

  return (
    <div className="@container flex min-h-0 flex-1 flex-col">
      <PanelHeader title={tr("Monitor")} icon={<Activity />}>
        {snap && <span className="pr-1.5 text-[11px] text-muted-foreground">{tr("up")}{" "}{fmtUptime(snap.uptime)}</span>}
      </PanelHeader>
      {!key ? (
        <Empty
          text={
            pane?.kind === "serial"
              ? tr("Serial sessions have no host to monitor")
              : pane?.kind === "ssh" && pane.status === "connected"
                ? tr("Remote monitoring is turned off in Settings")
                : tr("Connect a session to see its machine")
          }
        />
      ) : state?.error && !snap ? (
        <Empty text={state.error} error />
      ) : !snap ? (
        <Empty text={tr("Collecting…")} />
      ) : (
        <>
          <div className="px-2 pb-2">
            <div className="flex items-center gap-2 px-1 pb-2">
              <div className="min-w-0 flex-1 truncate text-[11.5px]">
                <span className="font-medium">{snap.host || "—"}</span>
                <span className="text-muted-foreground"> · {snap.os}</span>
              </div>
              <RangePicker />
            </div>
            <TabStrip active={current} count={tabs.length}>
              {tabs.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  data-active={current === t.id}
                  onClick={() => setTab(t.id)}
                  className={cn(
                    "relative flex h-6.5 shrink-0 items-center justify-center gap-1 rounded-md px-2.5 text-[11.5px] whitespace-nowrap transition-colors [&_svg]:size-3.5",
                    current === t.id ? "text-foreground" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {current === t.id && (
                    <motion.span
                      layoutId="monitor-tab"
                      className="absolute inset-0 rounded-md bg-ov/[0.09] shadow-sm"
                      transition={{ type: "spring", stiffness: 500, damping: 40 }}
                    />
                  )}
                  <span className="relative flex items-center gap-1">
                    {t.icon}
                    {t.label}
                  </span>
                </button>
              ))}
            </TabStrip>
          </div>
          <ScrollArea className="min-h-0 flex-1" viewportClassName="px-2 pb-3">
            <AnimatePresence mode="wait" initial={false}>
              <motion.div
                key={current}
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -4 }}
                transition={{ duration: 0.14 }}
                className="grid grid-cols-[minmax(0,1fr)] gap-2.5"
              >
                {current === "overview" && <Overview state={state!} onOpen={setTab} />}
                {current === "cpu" && <CpuTab state={state!} machine={key} />}
                {current === "memory" && <MemoryTab state={state!} machine={key} />}
                {current === "gpu" && <GpuTab state={state!} machine={key} />}
                {current === "disk" && <DiskTab snap={snap} history={state!.history} />}
              </motion.div>
            </AnimatePresence>
          </ScrollArea>
        </>
      )}
    </div>
  );
}

/** Tabs sized to their labels. When they don't fit: the cut-off side fades out and gets an
 *  arrow, the wheel scrolls one notch at a time (smoothly), and the active tab is kept in view. */
function TabStrip({ active, count, children }: { active: string; count: number; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [edge, setEdge] = useState({ left: false, right: false });
  const measure = () => {
    const el = ref.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setEdge((e) => (e.left === left && e.right === right ? e : { left, right }));
  };
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    // Plain wheels scroll sideways, ~one tab per notch (non-passive so the page doesn't scroll).
    const wheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      // Mouse wheel notches (~100px) step one tab smoothly; touchpads (small deltas) track 1:1.
      if (Math.abs(e.deltaY) >= 50) el.scrollBy({ left: Math.sign(e.deltaY) * 72, behavior: "smooth" });
      else el.scrollLeft += e.deltaY;
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => {
      ro.disconnect();
      el.removeEventListener("wheel", wheel);
    };
  }, []);
  // Tabs come and go (GPU): re-check the edges then. (Size changes come via the observer.)
  useEffect(measure, [count]);
  // Keep the selected tab visible (also after clicking a half-hidden one).
  useEffect(() => {
    const el = ref.current;
    const tab = el?.querySelector<HTMLElement>('[data-active="true"]');
    if (!el || !tab) return;
    const pad = 28;
    if (tab.offsetLeft - pad < el.scrollLeft) el.scrollTo({ left: tab.offsetLeft - pad, behavior: "smooth" });
    else if (tab.offsetLeft + tab.offsetWidth + pad > el.scrollLeft + el.clientWidth)
      el.scrollTo({ left: tab.offsetLeft + tab.offsetWidth + pad - el.clientWidth, behavior: "smooth" });
  }, [active]);
  const fade = 28;
  const mask = `linear-gradient(to right, ${edge.left ? `transparent, black ${fade}px` : "black, black"}, ${edge.right ? `black calc(100% - ${fade}px), transparent` : "black"})`;
  const arrow = (side: "left" | "right") => (
    <button
      type="button"
      tabIndex={-1}
      aria-label={side === "left" ? tr("Scroll tabs left") : tr("Scroll tabs right")}
      onClick={() => ref.current?.scrollBy({ left: (side === "left" ? -1 : 1) * 96, behavior: "smooth" })}
      className={cn(
        "press absolute inset-y-0.5 z-10 flex w-5 items-center justify-center rounded-md bg-inset text-muted-foreground transition-opacity duration-150 hover:text-foreground [&_svg]:size-3.5",
        side === "left" ? "left-0.5" : "right-0.5",
        edge[side] ? "opacity-100" : "pointer-events-none opacity-0",
      )}
    >
      {side === "left" ? <ChevronLeft /> : <ChevronRight />}
    </button>
  );
  return (
    <div className="relative rounded-lg bg-inset p-0.5">
      {arrow("left")}
      <div
        ref={ref}
        onScroll={measure}
        className="no-scrollbar flex gap-0.5 overflow-x-auto"
        style={{ maskImage: mask, WebkitMaskImage: mask }}
      >
        {children}
      </div>
      {arrow("right")}
    </div>
  );
}

function Empty({ text, error }: { text: string; error?: boolean }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-[12px] text-muted-foreground">
      {error ? <AlertCircle className="size-5 text-destructive/80" /> : <Activity className="size-5 animate-pulse opacity-60" />}
      <span className="max-w-60 break-words">{text}</span>
    </div>
  );
}

// ------------------------------------------------------------------ tabs

function Overview({ state, onOpen }: { state: MachineState; onOpen: (t: TabId) => void }) {
  const snap = state.snap!;
  const h = state.history;
  const memPct = pct(snap.memUsed, snap.memTotal);
  const gpu = snap.gpus[0];
  const rootDisk = snap.disks.find((d) => d.mount === "/" || /^C:/i.test(d.mount)) ?? snap.disks[0];
  return (
    <>
      <div className="grid grid-cols-2 gap-1.5">
        <Tile icon={<Cpu />} label={tr("CPU")} value={`${snap.cpu.toFixed(0)}%`} sub={snap.load ? tr("load {0}", { 0: snap.load.map((l) => l.toFixed(2)).join(" ") }) : tr("{0} cores", { 0: snap.cores.length })} onClick={() => onOpen("cpu")} />
        <Tile icon={<MemoryStick />} label={tr("Memory")} value={`${memPct.toFixed(0)}%`} sub={`${fmtBytes(snap.memUsed)} / ${fmtBytes(snap.memTotal)}`} onClick={() => onOpen("memory")} />
        {gpu ? (
          <Tile icon={<Gpu />} label={gpu.kind === "npu" ? tr("NPU") : tr("GPU")} value={gpu.util != null ? `${gpu.util.toFixed(0)}%` : "–"} sub={gpu.temp != null ? `${gpu.temp.toFixed(0)}°C · ${gpu.name}` : gpu.name} onClick={() => onOpen("gpu")} />
        ) : (
          <Tile icon={<ArrowDown />} label={tr("Network")} value={fmtRate(snap.netRx)} sub={`↑ ${fmtRate(snap.netTx)}`} />
        )}
        <Tile icon={<HardDrive />} label={tr("Disk")} value={rootDisk ? `${pct(rootDisk.used, rootDisk.total).toFixed(0)}%` : "–"} sub={rootDisk ? tr("{0} free on {1}", { 0: fmtBytes(rootDisk.avail), 1: rootDisk.mount }) : ""} onClick={() => onOpen("disk")} />
      </div>
      <Card title={tr("CPU")}>
        <UsageChart samples={h} pick={(s) => s.cpu} />
      </Card>
      <Card title={tr("Memory")}>
        <UsageChart samples={h} pick={(s) => s.mem} />
      </Card>
      <Card title={tr("Network")}>
        <NetChart samples={h} />
      </Card>
    </>
  );
}

function CpuTab({ state, machine }: { state: MachineState; machine: string }) {
  const snap = state.snap!;
  return (
    <>
      <Card title={tr("Usage")} detail={snap.cpuName}>
        <UsageChart samples={state.history} pick={(s) => s.cpu} />
        <div className="flex justify-between text-[11px] text-muted-foreground tabular-nums">
          <span>{snap.cores.length} {tr("logical cores")}</span>
          {snap.load && <span>{tr("load")}{" "}{snap.load.map((l) => l.toFixed(2)).join(" · ")}</span>}
        </div>
      </Card>
      <Card title={tr("Per core")}>
        <Cores cores={snap.cores} />
      </Card>
      <Processes procs={snap.procs} machine={machine} memTotal={snap.memTotal} sortBy="cpu" />
    </>
  );
}

function MemoryTab({ state, machine }: { state: MachineState; machine: string }) {
  const snap = state.snap!;
  return (
    <>
      <Card title={tr("Usage")}>
        <UsageChart samples={state.history} pick={(s) => s.mem} />
        <Meter label={tr("RAM")} used={snap.memUsed} total={snap.memTotal} />
        {snap.swapTotal > 0 && <Meter label={tr("Swap")} used={snap.swapUsed} total={snap.swapTotal} />}
      </Card>
      <Processes procs={snap.procs} machine={machine} memTotal={snap.memTotal} sortBy="mem" />
    </>
  );
}

/** "GPU", "NPU" (Huawei Ascend), or "GPU / NPU" when a machine has both. */
function acceleratorLabel(gpus: MonitorGpu[]) {
  const npu = gpus.some((g) => g.kind === "npu");
  const gpu = gpus.some((g) => g.kind !== "npu");
  return npu && gpu ? tr("GPU / NPU") : npu ? tr("NPU") : tr("GPU");
}

function GpuTab({ state, machine }: { state: MachineState; machine: string }) {
  const snap = state.snap!;
  const gpuProcs = snap.procs.filter((p) => p.gpu != null || p.gpuMem != null);
  const allNpu = snap.gpus.every((g) => g.kind === "npu");
  // Number each kind on its own: GPU 0, GPU 1, NPU 0…
  const seen = { gpu: 0, npu: 0 };
  return (
    <>
      {snap.gpus.map((g, i) => {
        const npu = g.kind === "npu";
        const n = seen[g.kind]++;
        const several = snap.gpus.filter((x) => x.kind === g.kind).length > 1;
        const title = npu ? (several ? tr("NPU {0}", { 0: n }) : tr("NPU")) : several ? tr("GPU {0}", { 0: n }) : tr("GPU");
        const sick = g.health && g.health.toUpperCase() !== "OK";
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: device index is its identity
          <Card key={i} title={title} detail={g.name}>
            {i === 0 && g.util != null && (
              <UsageChart samples={state.history} pick={(s) => s.gpu} />
            )}
            {i > 0 && g.util != null && <Meter label={npu ? tr("AI Core") : tr("Usage")} used={g.util} total={100} percentOnly />}
            {g.memTotal != null && g.memUsed != null && g.memTotal > 0 && (
              <Meter label={npu ? tr("Device memory") : tr("VRAM")} used={g.memUsed} total={g.memTotal} />
            )}
            {(g.temp != null || g.power != null || g.health) && (
              <div className="flex flex-wrap justify-between gap-x-3 text-[11px] text-muted-foreground">
                {g.temp != null && (
                  <span>
                    {tr("Temperature")}{" "}
                    <span className={cn("tabular-nums text-foreground/85", g.temp > 80 && "text-warning")}>{g.temp.toFixed(0)}°C</span>
                  </span>
                )}
                {g.power != null && (
                  <span>
                    {tr("Power")} <span className="tabular-nums text-foreground/85">{g.power.toFixed(0)} W</span>
                  </span>
                )}
                {g.health && (
                  <span>
                    {tr("Health")}{" "}
                    <span className={cn(sick ? "font-medium text-warning" : "text-success")}>{g.health}</span>
                  </span>
                )}
              </div>
            )}
          </Card>
        );
      })}
      {gpuProcs.length > 0 ? (
        <Processes procs={gpuProcs} machine={machine} memTotal={snap.memTotal} sortBy="gpu" />
      ) : (
        <div className="px-1 text-[11.5px] text-muted-foreground">
          {allNpu ? tr("No processes are using the NPU right now.") : tr("No processes are using the GPU right now.")}
        </div>
      )}
    </>
  );
}

function DiskTab({ snap, history }: { snap: MonitorSnapshot; history: Sample[] }) {
  const totals = snap.disks.reduce((a, d) => ({ r: a.r + d.readRate, w: a.w + d.writeRate }), { r: 0, w: 0 });
  return (
    <>
      <div className="grid grid-cols-2 gap-1.5">
        <Tile icon={<ArrowDown />} label={tr("Read")} value={fmtRate(totals.r)} sub={tr("all disks")} />
        <Tile icon={<ArrowUp />} label={tr("Write")} value={fmtRate(totals.w)} sub={tr("all disks")} />
      </div>
      <Card title={tr("Disk activity")}>
        <DiskIoChart samples={history} />
      </Card>
      <Card title={tr("File systems")} detail={tr("like df -h")}>
        <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
          {snap.disks.map((d) => (
            <DiskRow key={`${d.mount}:${d.device}`} d={d} />
          ))}
        </div>
      </Card>
    </>
  );
}

function DiskRow({ d }: { d: MonitorDisk }) {
  const p = pct(d.used, d.total);
  const detail = [d.device, d.fs, d.kind, d.removable ? "removable" : ""].filter(Boolean).join(" · ");
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1.5">
      <div className="flex min-w-0 items-baseline gap-2">
        {/* Long mount points / device paths shrink (mount first keeps more room), never the % */}
        <Tooltip content={`${d.mount}${detail ? ` · ${detail}` : ""}`} side="top" delay={500}>
          <span className="min-w-0 shrink truncate text-[12.5px] font-medium">{d.mount}</span>
        </Tooltip>
        <span className="min-w-0 flex-1 shrink-[3] truncate text-[10.5px] text-muted-foreground">{detail}</span>
        <span className={cn("ml-auto shrink-0 text-[12px] font-medium tabular-nums", p > 90 && "text-destructive", p > 75 && p <= 90 && "text-warning")}>
          {p.toFixed(0)}%
        </span>
      </div>
      <Bar pct={p} />
      <div className="grid grid-cols-3 gap-2 text-[10.5px] text-muted-foreground tabular-nums">
        <span>
          {tr("Size")}{" "}<span className="text-foreground/85">{fmtBytes(d.total)}</span>
        </span>
        <span>
          {tr("Used")}{" "}<span className="text-foreground/85">{fmtBytes(d.used)}</span>
        </span>
        <span className="text-right">
          {tr("Free")}{" "}<span className="text-foreground/85">{fmtBytes(d.avail)}</span>
        </span>
      </div>
      {(d.readRate > 0 || d.writeRate > 0) && (
        <div className="flex gap-3 text-[10.5px] text-muted-foreground tabular-nums">
          <span>{tr("↓ read")}{" "}{fmtRate(d.readRate)}</span>
          <span>{tr("↑ write")}{" "}{fmtRate(d.writeRate)}</span>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ processes

type SortKey = "cpu" | "mem" | "gpu";

function Processes({
  procs,
  machine,
  memTotal,
  sortBy,
}: {
  procs: MonitorProc[];
  machine: string;
  memTotal: number;
  sortBy: SortKey;
}) {
  const [sort, setSort] = useState<SortKey>(sortBy);
  const [q, setQ] = useState("");
  const rows = useMemo(() => {
    const f = q.trim().toLowerCase();
    const val = (p: MonitorProc) => (sort === "cpu" ? p.cpu : sort === "mem" ? p.mem : (p.gpu ?? 0) * 1e12 + (p.gpuMem ?? 0));
    return procs
      .filter((p) => !f || p.name.toLowerCase().includes(f) || String(p.pid).includes(f) || p.cmd.toLowerCase().includes(f))
      .sort((a, b) => val(b) - val(a))
      .slice(0, 30);
  }, [procs, sort, q]);
  const cols: readonly SortKey[] = sortBy === "gpu" ? ["gpu", "mem"] : ["cpu", "mem"];
  const head = { cpu: tr("CPU"), mem: sortBy === "gpu" ? tr("VRAM") : tr("Memory"), gpu: tr("GPU") };
  return (
    <Card title={tr("Processes")} detail={tr("right-click for actions")}>
      <SearchField value={q} onChange={setQ} placeholder={tr("Filter by name, PID or command")} />
      <div className="grid grid-cols-[minmax(0,1fr)_56px_64px] gap-2 px-1 text-[10.5px] font-medium text-muted-foreground">
        <span>{tr("Name")}</span>
        {cols.map((k) => (
          <button
            key={k}
            type="button"
            onClick={() => setSort(k)}
            className={cn("text-right transition-colors hover:text-foreground", sort === k && "text-foreground")}
          >
            {head[k]}
            {sort === k && " ↓"}
          </button>
        ))}
      </div>
      <div className="grid">
        <AnimatePresence initial={false}>
          {rows.map((p) => (
            <ProcRow key={p.pid} p={p} cols={cols} gpuView={sortBy === "gpu"} machine={machine} memTotal={memTotal} />
          ))}
        </AnimatePresence>
      </div>
    </Card>
  );
}

function ProcRow({
  p,
  cols,
  gpuView,
  machine,
  memTotal,
}: {
  p: MonitorProc;
  cols: readonly SortKey[];
  gpuView: boolean;
  machine: string;
  memTotal: number;
}) {
  const remote = machine !== "local";
  const cell = (k: SortKey) =>
    k === "cpu" ? (
      <span key={k} className={cn("text-right tabular-nums", p.cpu > 50 && "text-warning")}>
        {p.cpu.toFixed(1)}%
      </span>
    ) : k === "mem" ? (
      <span key={k} className="text-right text-muted-foreground tabular-nums">
        {gpuView ? (p.gpuMem != null ? fmtBytes(p.gpuMem) : "–") : fmtBytes(p.mem)}
      </span>
    ) : (
      <span key={k} className="text-right tabular-nums">
        {p.gpu != null ? `${p.gpu.toFixed(0)}%` : "–"}
      </span>
    );

  const kill = async (force: boolean) => {
    const ok = await confirm({
      title: tr(force ? "Force kill {0} ({1})?" : "End {0} ({1})?", { 0: p.name, 1: p.pid }),
      message: force
        ? tr("The process is killed immediately (SIGKILL) — unsaved work in it is lost.")
        : tr("The process is asked to exit (SIGTERM). It may take a moment, or refuse."),
      confirmLabel: force ? tr("Force kill") : tr("End process"),
      danger: true,
    });
    if (!ok) return;
    try {
      await ipc.processKill(remote ? machine.slice(4) : null, p.pid, force);
      toast({ kind: "success", title: `${force ? "Killed" : "Ended"} ${p.name}` });
    } catch (e) {
      toast({ kind: "error", title: tr("Couldn't end {0}", { 0: p.name }), description: String(e) });
    }
  };

  const copy = (text: string, what: string) => {
    void navigator.clipboard.writeText(text);
    toast({ kind: "success", title: what, description: text.length > 80 ? `${text.slice(0, 80)}…` : text, duration: 1800 });
  };

  return (
    <ContextMenu>
      <Tooltip
        delay={700}
        side="left"
        content={[p.cmd || p.name, p.user && `user ${p.user}`, memTotal ? `${pct(p.mem, memTotal).toFixed(1)}% of RAM` : ""]
          .filter(Boolean)
          .join(" · ")}
      >
        <ContextMenuTrigger asChild>
          <motion.div
            layout="position"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
            className="grid h-6 cursor-default grid-cols-[minmax(0,1fr)_56px_64px] items-center gap-2 rounded px-1 text-[11.5px] hover:bg-ov/[0.05] data-[state=open]:bg-primary/12"
          >
            <span className="min-w-0 truncate">
              {p.name} <span className="text-[10px] text-muted-foreground/70">{p.pid}</span>
            </span>
            {cols.map(cell)}
          </motion.div>
        </ContextMenuTrigger>
      </Tooltip>
      <ContextMenuContent className="min-w-48">
        <ContextMenuItem onSelect={() => copy(String(p.pid), tr("Copied the PID"))}>
          <ClipboardCopy /> {tr("Copy PID")}
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => copy(p.name, tr("Copied the name"))}>
          <ClipboardCopy /> {tr("Copy name")}
        </ContextMenuItem>
        {p.cmd && (
          <ContextMenuItem onSelect={() => copy(p.cmd, tr("Copied the command line"))}>
            <ClipboardCopy /> {tr("Copy command line")}
          </ContextMenuItem>
        )}
        {!remote && p.exe && (
          <ContextMenuItem onSelect={() => void revealItemInDir(p.exe!)}>
            <FolderOpen /> {tr("Open file location")}
          </ContextMenuItem>
        )}
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={() => void kill(false)}>
          <X /> {tr("End process")}
        </ContextMenuItem>
        <ContextMenuItem destructive onSelect={() => void kill(true)}>
          <OctagonX /> {tr("Force kill")}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

// ------------------------------------------------------------------ pieces

const pct = (used: number, total: number) => (total ? Math.min(100, (used / total) * 100) : 0);

function Tile({
  icon,
  label,
  value,
  sub,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  sub: string;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={!onClick}
      className="rounded-lg border border-ov/[0.06] bg-ov/[0.03] px-2.5 py-2 text-left transition-colors enabled:hover:border-ov/[0.12] enabled:hover:bg-ov/[0.05] disabled:cursor-default"
    >
      <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground [&_svg]:size-3.5">
        {icon}
        {label}
      </div>
      <div className="mt-0.5 text-[17px] font-semibold tabular-nums">{value}</div>
      <div className="truncate text-[10.5px] text-muted-foreground tabular-nums">{sub}</div>
    </button>
  );
}

function Card({ title, detail, children }: { title: string; detail?: string; children: React.ReactNode }) {
  return (
    <section className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2 rounded-lg border border-ov/[0.06] bg-ov/[0.02] p-2.5">
      <header className="flex min-w-0 items-baseline gap-2">
        <h3 className="text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">{title}</h3>
        {detail && <span className="min-w-0 truncate text-[11px] text-muted-foreground/70">{detail}</span>}
      </header>
      {children}
    </section>
  );
}

function Bar({ pct: p }: { pct: number }) {
  return (
    <div className="h-1.5 overflow-hidden rounded-full bg-ov/[0.08]">
      <motion.div
        className={cn("h-full rounded-full", p > 90 ? "bg-destructive" : p > 75 ? "bg-warning" : "bg-primary")}
        initial={false}
        animate={{ width: `${p}%` }}
        transition={{ duration: 0.5, ease: "easeOut" }}
      />
    </div>
  );
}

function Meter({ label, used, total, percentOnly }: { label: string; used: number; total: number; percentOnly?: boolean }) {
  return (
    <div className="grid gap-1">
      <div className="flex items-baseline gap-2 text-[11.5px]">
        <span className="min-w-0 truncate">{label}</span>
        <span className="ml-auto shrink-0 text-muted-foreground tabular-nums">
          {percentOnly ? `${pct(used, total).toFixed(0)}%` : `${fmtBytes(used)} / ${fmtBytes(total)}`}
        </span>
      </div>
      <Bar pct={pct(used, total)} />
    </div>
  );
}

/** Per-core load. Up to 20 cores: bars in at most two rows, numbered. More than that
 *  (big servers): a compact numbered heat grid plus the busiest cores spelled out. */
function Cores({ cores }: { cores: number[] }) {
  if (!cores.length) return null;
  if (cores.length > 20) return <CoreHeat cores={cores} />;
  const cols = cores.length <= 10 ? cores.length : Math.ceil(cores.length / 2);
  return (
    <div className="grid gap-x-[3px] gap-y-1.5" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
      {cores.map((c, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: core index is its identity
        <Tooltip key={i} content={tr("Core {0} · {1}%", { 0: i, 1: c.toFixed(0) })} side="top" delay={150}>
          <div className="grid gap-0.5">
            <div className="relative h-7 overflow-hidden rounded-[3px] bg-ov/[0.07]">
              <div
                className={cn(
                  "absolute inset-x-0 bottom-0 rounded-[3px] transition-[height] duration-500 ease-out",
                  "bg-primary",
                )}
                style={{ height: `${Math.max(4, c)}%` }}
              />
            </div>
            <span className="text-center text-[9px] leading-none text-muted-foreground/80 tabular-nums">{i}</span>
          </div>
        </Tooltip>
      ))}
    </div>
  );
}

function CoreHeat({ cores }: { cores: number[] }) {
  const avg = cores.reduce((a, b) => a + b, 0) / cores.length;
  const busy = cores.filter((c) => c >= 80).length;
  const top = cores
    .map((c, i) => [i, c] as const)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3);
  return (
    <div className="grid gap-1.5">
      <div className="grid gap-[2px]" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(24px, 1fr))" }}>
        {cores.map((c, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: core index is its identity
          <Tooltip key={i} content={tr("Core {0} · {1}%", { 0: i, 1: c.toFixed(0) })} side="top" delay={150}>
            <div
              className={cn(
                "flex h-[18px] items-center justify-center rounded-[3px] text-[9px] tabular-nums transition-colors duration-500",
                c >= 55 ? "text-primary-foreground" : "text-muted-foreground",
              )}
              style={{
                background: `color-mix(in oklab, var(--primary) ${Math.round(6 + c * 0.94)}%, color-mix(in oklab, var(--ov) 7%, transparent))`,
              }}
            >
              {i}
            </div>
          </Tooltip>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10.5px] text-muted-foreground tabular-nums">
        <span>
          {tr("avg")}{" "}<span className="text-foreground/85">{avg.toFixed(0)}%</span>
        </span>
        <span>
          ≥80% <span className="text-foreground/85">{busy}</span>
        </span>
        <span className="min-w-0 truncate">
          {tr("busiest")}{" "}
          {top.map(([i, c], k) => (
            <span key={i}>
              {k > 0 && ", "}
              <span className="text-foreground/85">#{i}</span> {c.toFixed(0)}%
            </span>
          ))}
        </span>
        <span className="ml-auto flex items-center gap-1">
          0
          <span className="h-1.5 w-10 rounded-full bg-gradient-to-r from-ov/[0.07] to-primary" />
          100%
        </span>
      </div>
    </div>
  );
}

const W = 300;
const H = 64;

interface Series {
  label: string;
  color: string;
  pick: (s: Sample) => number | null;
}

/** "1 min" / "5 min" / "15 min". */
const rangeLabel = (sec: number) => tr("{0} min", { 0: sec / 60 });

/** Wall-clock time of a sample ("14:03:12"). */
const clock = (t: number) => new Date(t).toLocaleTimeString(lang() === "zh" ? "zh-CN" : "en-GB", { hour12: false });

/** Typical gap between samples: lines break where the machine wasn't sampled. */
function gapLimit(s: Sample[]) {
  const d: number[] = [];
  for (let i = 1; i < s.length; i++) d.push(s[i].t - s[i - 1].t);
  d.sort((a, b) => a - b);
  const med = d.length ? d[Math.floor(d.length / 2)] : 2000;
  return Math.max(12_000, med * 3);
}

/** A time chart over the chosen range (1 / 5 / 15 min): x is time, so pauses in sampling
 *  show as breaks. One y-axis; hover reads out the values at that moment; the header shows
 *  the latest value, or the average and peak over the range. */
function TimeChart({
  samples,
  series,
  max: fixedMax,
  format,
}: {
  samples: Sample[];
  series: Series[];
  /** Fixed top of the y-axis (100 for %); unset = fit the data. */
  max?: number;
  format: (v: number) => string;
}) {
  const range = useMonitor((s) => s.range);
  const span = range * 1000;
  const now = samples.at(-1)?.t ?? Date.now();
  const t0 = now - span;
  // One sample before the window keeps the line running into the left edge.
  const first = Math.max(0, samples.findIndex((s) => s.t >= t0) - 1);
  const vis = samples.findIndex((s) => s.t >= t0) < 0 ? [] : samples.slice(first);
  const gap = gapLimit(vis);
  const max = fixedMax ?? Math.max(1024, ...vis.flatMap((s) => series.map((se) => se.pick(s) ?? 0))) * 1.15;
  const x = (t: number) => Math.max(0, ((t - t0) / span) * W);
  const y = (v: number) => H - 2 - (Math.min(Math.max(v, 0), max) / max) * (H - 6);
  const id = useMemo(() => `g${Math.random().toString(36).slice(2)}`, []);
  const [hover, setHover] = useState<number | null>(null);

  const segments = (pick: Series["pick"]) => {
    const segs: [number, number][][] = [];
    let cur: [number, number][] = [];
    let prevT = 0;
    for (const s of vis) {
      const v = pick(s);
      if (v == null || (cur.length && s.t - prevT > gap)) {
        if (cur.length) segs.push(cur);
        cur = [];
      }
      if (v != null) cur.push([x(s.t), y(v)]);
      prevT = s.t;
    }
    if (cur.length) segs.push(cur);
    return segs;
  };
  const line = (seg: [number, number][]) => seg.map(([px, py], i) => `${i ? "L" : "M"}${px.toFixed(1)},${py.toFixed(1)}`).join("");

  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const tp = t0 + ((e.clientX - r.left) / r.width) * span;
    let best = -1;
    let dist = Number.POSITIVE_INFINITY;
    vis.forEach((s, i) => {
      const d = Math.abs(s.t - tp);
      if (d < dist) (dist = d), (best = i);
    });
    setHover(best >= 0 && dist <= gap / 2 ? best : null);
  };

  if (vis.length < 2) return <div className="h-16 rounded-md bg-ov/[0.03]" />;
  const h = hover !== null && hover < vis.length ? vis[hover] : null;
  const last = vis.at(-1)!;
  const inRange = vis.filter((s) => s.t >= t0);
  const stat = (pick: Series["pick"]) => {
    const v = inRange.map(pick).filter((n): n is number => n != null);
    return v.length ? { avg: v.reduce((a, b) => a + b, 0) / v.length, peak: Math.max(...v) } : null;
  };
  const single = series.length === 1;
  const st = single ? stat(series[0].pick) : null;

  return (
    <div className="grid gap-1">
      <div className="flex min-w-0 items-baseline gap-3 text-[10.5px] text-muted-foreground tabular-nums">
        {single ? (
          <span className="text-[12px] font-medium text-foreground">{format(series[0].pick(h ?? last) ?? 0)}</span>
        ) : (
          series.map((s) => (
            <span key={s.label} className="flex items-center gap-1 text-[11px]">
              <span className="h-0.5 w-3 rounded-full" style={{ background: s.color }} />
              <span>{s.label}</span>
              <span className="font-medium text-foreground">{format(s.pick(h ?? last) ?? 0)}</span>
            </span>
          ))
        )}
        <span className="ml-auto truncate">
          {h ? clock(h.t) : st ? tr("avg {0} · peak {1}", { 0: format(st.avg), 1: format(st.peak) }) : ""}
        </span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="h-16 w-full cursor-crosshair overflow-visible" onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
        <defs>
          <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor={series[0].color} stopOpacity="0.28" />
            <stop offset="1" stopColor={series[0].color} stopOpacity="0" />
          </linearGradient>
        </defs>
        {[0.25, 0.5, 0.75].map((g) => (
          <line key={`h${g}`} x1="0" x2={W} y1={H * g} y2={H * g} stroke="var(--ov)" strokeOpacity="0.06" vectorEffect="non-scaling-stroke" />
        ))}
        {[0.25, 0.5, 0.75].map((g) => (
          <line key={`v${g}`} x1={W * g} x2={W * g} y1="0" y2={H} stroke="var(--ov)" strokeOpacity="0.04" vectorEffect="non-scaling-stroke" />
        ))}
        {series.map((s, si) =>
          segments(s.pick).map((seg, k) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: segments in time order
            <g key={`${s.label}${k}`}>
              {single && seg.length > 1 && <path d={`${line(seg)}L${seg.at(-1)![0]},${H}L${seg[0][0]},${H}Z`} fill={`url(#${id})`} />}
              <path d={line(seg)} fill="none" stroke={s.color} strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" opacity={si ? 0.9 : 1} />
            </g>
          )),
        )}
        {h && (
          <>
            <line x1={x(h.t)} x2={x(h.t)} y1="0" y2={H} stroke="var(--ov)" strokeOpacity="0.3" vectorEffect="non-scaling-stroke" />
            {series.map((s) => {
              const v = s.pick(h);
              return v == null ? null : (
                <circle key={s.label} cx={x(h.t)} cy={y(v)} r="3.5" fill={s.color} stroke="var(--surface)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
              );
            })}
          </>
        )}
      </svg>
      <div className="flex justify-between text-[9.5px] text-muted-foreground/70 tabular-nums">
        <span>−{rangeLabel(range)}</span>
        <span>−{rangeLabel(range / 2)}</span>
        <span>{tr("now")}</span>
      </div>
    </div>
  );
}

/** 1 / 5 / 15 min for every chart. */
function RangePicker() {
  const range = useMonitor((s) => s.range);
  return (
    <div className="flex shrink-0 gap-0.5 rounded-md bg-inset p-0.5">
      {RANGES.map((r) => (
        <button
          key={r}
          type="button"
          onClick={() => setRange(r)}
          className={cn(
            "h-5 rounded px-1.5 text-[10.5px] tabular-nums transition-colors",
            range === r ? "bg-ov/[0.1] text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
          )}
        >
          {rangeLabel(r)}
        </button>
      ))}
    </div>
  );
}

const pctFmt = (v: number) => `${v.toFixed(0)}%`;
const PRIMARY = "var(--primary)";
const SECOND = "var(--term-magenta)";

function UsageChart({ samples, pick }: { samples: Sample[]; pick: Series["pick"] }) {
  return <TimeChart samples={samples} series={[{ label: "", color: PRIMARY, pick }]} max={100} format={pctFmt} />;
}

function NetChart({ samples }: { samples: Sample[] }) {
  return (
    <TimeChart
      samples={samples}
      series={[
        { label: tr("Down"), color: PRIMARY, pick: (s) => s.rx },
        { label: tr("Up"), color: SECOND, pick: (s) => s.tx },
      ]}
      format={fmtRate}
    />
  );
}

function DiskIoChart({ samples }: { samples: Sample[] }) {
  return (
    <TimeChart
      samples={samples}
      series={[
        { label: tr("Read"), color: PRIMARY, pick: (s) => s.diskR ?? null },
        { label: tr("Write"), color: SECOND, pick: (s) => s.diskW ?? null },
      ]}
      format={fmtRate}
    />
  );
}
