// Resource monitor data: one poller for the machine behind the active pane (the local
// machine, or the remote Linux host of an SSH session), with 15 minutes of history for
// the charts. Machines looked at in the last 15 minutes keep being sampled slowly in the
// background, so their charts have no hole when you come back to them.
import { create } from "zustand";
import { ipc, type MonitorSnapshot } from "./ipc";

/** One GPU / NPU at one moment (null: the device doesn't report it). */
export interface DevSample {
  util: number | null;
  /** Bytes used. */
  mem: number | null;
  temp: number | null;
  power: number | null;
  clock: number | null;
  /** Slowed down at this moment: "thermal" | "power" | "hw". */
  throttle: Throttle | null;
}

export type Throttle = "thermal" | "power" | "hw";

export interface Sample {
  t: number;
  cpu: number;
  /** Average core clock, MHz (Linux). */
  mhz: number | null;
  /** The CPU was slowed for heat during this sample. */
  cpuThrottle: Throttle | null;
  /** Per logical core, 0..100. */
  cores: number[];
  /** 1-minute load average (Linux / macOS). */
  load: number | null;
  mem: number; // 0..100
  swap: number | null; // 0..100, null without swap
  rx: number;
  tx: number;
  /** Per GPU / NPU, in the snapshot's order. */
  devs: DevSample[];
  /** All disks, bytes/s. */
  diskR: number;
  diskW: number;
}

export interface MachineState {
  snap: MonitorSnapshot | null;
  error: string | null;
  history: Sample[];
}

/** How far back history goes (and the longest chart range). */
export const KEEP_MS = 15 * 60_000;
/** Chart ranges offered, in seconds. */
export const RANGES = [60, 300, 900] as const;
export type Range = (typeof RANGES)[number];

export const useMonitor = create<{ machines: Record<string, MachineState>; range: Range }>(() => ({ machines: {}, range: 300 }));

export const setRange = (range: Range) => useMonitor.setState({ range });

function record(key: string, snap: MonitorSnapshot | null, error: string | null) {
  useMonitor.setState((s) => {
    const prev = s.machines[key] ?? { snap: null, error: null, history: [] };
    let history = prev.history;
    if (snap) {
      const now = Date.now();
      const io = snap.disks.reduce((a, d) => ({ r: a.r + d.readRate, w: a.w + d.writeRate }), { r: 0, w: 0 });
      const cut = now - KEEP_MS;
      history = [
        ...history.filter((h) => h.t >= cut),
        {
          t: now,
          cpu: snap.cpu,
          mhz: snap.cpuMhz ?? null,
          cpuThrottle: snap.cpuThrottled ? "thermal" : null,
          cores: snap.cores,
          load: snap.load?.[0] ?? null,
          mem: snap.memTotal ? (snap.memUsed / snap.memTotal) * 100 : 0,
          swap: snap.swapTotal ? (snap.swapUsed / snap.swapTotal) * 100 : null,
          rx: snap.netRx,
          tx: snap.netTx,
          devs: snap.gpus.map((g) => ({
            util: g.util,
            mem: g.memUsed,
            temp: g.temp,
            power: g.power,
            clock: g.clock ?? null,
            // One reason per moment: heat outranks the power cap.
            throttle: g.throttle?.includes("thermal") ? "thermal" : g.throttle?.includes("power") ? "power" : g.throttle?.length ? "hw" : null,
          })),
          diskR: io.r,
          diskW: io.w,
        },
      ];
    }
    return { machines: { ...s.machines, [key]: { snap: snap ?? prev.snap, error, history } } };
  });
}

/** Machine key for a pane: "local" or the SSH session id. */
export function machineKey(kind: string, sessionId: string | null) {
  if (kind === "local") return "local";
  if (kind === "ssh" && sessionId) return `ssh:${sessionId}`;
  return null;
}

let timer: number | null = null;
let current: { key: string; interval: number } | null = null;
const inflight = new Set<string>();

/** Machines that were active lately → when they last were. */
const recent = new Map<string, number>();
const BACKGROUND_MS = 10_000;
let bgTimer: number | null = null;

async function tick(key: string): Promise<boolean> {
  if (inflight.has(key)) return true;
  inflight.add(key);
  try {
    const snap = key === "local" ? await ipc.monitorLocal() : await ipc.monitorRemote(key.slice(4));
    record(key, snap, null);
    return true;
  } catch (e) {
    record(key, null, String(e));
    return false;
  } finally {
    inflight.delete(key);
  }
}

/** Sample machines looked at in the last 15 minutes, other than the active one. */
function background() {
  const now = Date.now();
  for (const [key, at] of recent) {
    if (key === current?.key) continue;
    if (now - at > KEEP_MS) {
      recent.delete(key);
      continue;
    }
    // A machine that stopped answering (session closed) is dropped.
    void tick(key).then((ok) => ok || recent.delete(key));
  }
}

/** Poll `key` every `interval` ms (null stops polling). Re-calling with the same args is a no-op. */
export function pollMachine(key: string | null, interval: number) {
  if (current?.key === key && current?.interval === interval) return;
  if (current) recent.set(current.key, Date.now());
  if (timer !== null) clearInterval(timer);
  timer = null;
  current = key ? { key, interval } : null;
  bgTimer ??= window.setInterval(background, BACKGROUND_MS);
  if (!key) return;
  recent.set(key, Date.now());
  void tick(key);
  timer = window.setInterval(() => {
    recent.set(key, Date.now());
    void tick(key);
  }, interval);
}

export function fmtBytes(n: number, digits = 1) {
  if (!Number.isFinite(n)) return "–";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i === 0 ? 0 : n < 10 ? digits : 0)} ${u[i]}`;
}

export function fmtRate(n: number) {
  return `${fmtBytes(n)}/s`;
}

export function fmtUptime(sec: number) {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}
