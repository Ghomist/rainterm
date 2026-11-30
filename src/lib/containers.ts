// Container engines for the containers panel: docker, podman, and containerd — through
// nerdctl (docker-compatible) or crictl (Kubernetes nodes). Each engine lists containers
// and images in one shape, says which actions it has, and gives `inspect` output in
// docker's layout so one details window reads them all.

// biome-ignore lint/suspicious/noExplicitAny: engine JSON
type J = any;

export type Engine = "docker" | "podman" | "nerdctl" | "crictl";
export const ENGINES: Engine[] = ["docker", "podman", "nerdctl", "crictl"];

export interface Container {
  id: string;
  name: string;
  image: string;
  /** running | exited | created | paused | restarting | dead | unknown */
  state: string;
  status: string;
  ports: string;
  /** Kubernetes pod ("namespace/pod"), for crictl. */
  pod?: string;
}

export interface ImageRow {
  repo: string;
  tag: string;
  id: string;
  size: string;
  created: string;
  /** What to pass to the tool: repo:tag, or the id for untagged images. */
  ref: string;
}

export interface Layer {
  created: string;
  by: string;
  size: string;
  comment: string;
}

/** Runs the engine's CLI with these arguments (namespace etc. already added); stdout.
 *  `key` names the machine + engine (for caches). */
export type Exec = ((args: string[]) => Promise<string>) & { key?: string };

export interface EngineDef {
  id: Engine;
  label: string;
  /** "Run a container" from an image (docker-style `run`). */
  canRun: boolean;
  canRestart: boolean;
  /** Pull an image again. */
  canPull: boolean;
  list(x: Exec): Promise<Container[]>;
  images(x: Exec): Promise<ImageRow[]>;
  /** docker-inspect-shaped data, plus image layers. */
  inspect(x: Exec, kind: "container" | "image", ref: string): Promise<{ data: J; layers: Layer[] | null }>;
  logs(id: string, follow: boolean): string[];
  shell(id: string): string[];
  action(verb: "start" | "stop" | "restart" | "rm", id: string): string[];
  rmi(ref: string): string[];
  pull(ref: string): string[];
}

const SEP = "|~|";

const byState = (a: Container, b: Container) => Number(b.state === "running") - Number(a.state === "running") || a.name.localeCompare(b.name);

function lines(out: string) {
  return out.split("\n").filter((l) => l.trim());
}

// ------------------------------------------------------------------ docker-compatible

/** State from a docker-style status line ("Up 3 hours", "Exited (0) 2 days ago"). */
export function stateOf(status: string): string {
  const s = status.trim().toLowerCase();
  if (s.startsWith("up")) return s.includes("paused") ? "paused" : "running";
  if (s.startsWith("exited") || s.startsWith("stopped")) return "exited";
  if (s.startsWith("created")) return "created";
  if (s.startsWith("restarting")) return "restarting";
  if (s.startsWith("dead")) return "dead";
  if (s.startsWith("paused")) return "paused";
  return "unknown";
}

function dockerLike(id: "docker" | "podman" | "nerdctl"): EngineDef {
  return {
    id,
    label: id,
    canRun: true,
    canRestart: true,
    canPull: true,
    async list(x) {
      // nerdctl's templates have no .State: it's read from the status line instead.
      const fields = ["{{.ID}}", "{{.Names}}", "{{.Image}}", id === "nerdctl" ? "" : "{{.State}}", "{{.Status}}", "{{.Ports}}"];
      const out = await x(["ps", "-a", "--format", fields.join(SEP)]);
      return out
        .split("\n")
        .filter((l) => l.includes(SEP))
        .map((l) => {
          const [cid, name, image, state, status, ports] = l.split(SEP);
          return { id: cid, name, image, state: (state || stateOf(status)).toLowerCase(), status, ports: ports ?? "" };
        })
        .sort(byState);
    },
    async images(x) {
      const out = await x(["images", "--format", ["{{.Repository}}", "{{.Tag}}", "{{.ID}}", "{{.Size}}", "{{.CreatedSince}}"].join(SEP)]);
      return out
        .split("\n")
        .filter((l) => l.includes(SEP))
        .map((l) => {
          const [repo, tag, iid, size, created] = l.split(SEP);
          return { repo, tag, id: iid, size, created, ref: tag && tag !== "<none>" && repo !== "<none>" ? `${repo}:${tag}` : iid };
        });
    },
    async inspect(x, kind, ref) {
      const [raw, layers] = await Promise.all([
        x(kind === "image" ? ["image", "inspect", ref] : ["inspect", ref]),
        kind === "image" ? x(["history", "--no-trunc", "--format", "{{json .}}", ref]).then(parseLayers, () => [] as Layer[]) : Promise.resolve(null),
      ]);
      const j = JSON.parse(raw);
      return { data: Array.isArray(j) ? j[0] : j, layers };
    },
    logs: (cid, follow) => ["logs", ...(follow ? ["-f"] : []), "--tail", "200", cid],
    shell: (cid) => ["exec", "-it", cid, "sh"],
    action: (verb, cid) => (verb === "rm" ? ["rm", "-f", cid] : [verb, cid]),
    rmi: (ref) => ["rmi", ref],
    pull: (ref) => ["pull", ref],
  };
}

export function parseLayers(out: string): Layer[] {
  return lines(out)
    .filter((l) => l.trim().startsWith("{"))
    .map((l) => {
      const o = JSON.parse(l);
      return {
        created: String(o.CreatedSince ?? o.CreatedAt ?? o.Created ?? ""),
        by: String(o.CreatedBy ?? ""),
        size: String(o.Size ?? ""),
        comment: String(o.Comment ?? ""),
      };
    });
}

// ------------------------------------------------------------------ crictl

const CRI_STATE: Record<string, string> = {
  CONTAINER_RUNNING: "running",
  CONTAINER_EXITED: "exited",
  CONTAINER_CREATED: "created",
  CONTAINER_UNKNOWN: "unknown",
};

/** crictl times: RFC 3339 strings, or nanoseconds since 1970 as a string / number. */
export function criTime(v: unknown): Date | null {
  if (v == null || v === "" || v === "0") return null;
  if (typeof v === "number" || /^\d+$/.test(String(v))) {
    const n = Number(v);
    return n > 0 ? new Date(n / 1e6) : null;
  }
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) || d.getFullYear() < 1971 ? null : d;
}

function since(d: Date | null): string {
  if (!d) return "";
  const s = Math.max(0, (Date.now() - d.getTime()) / 1000);
  const [n, u] =
    s < 60 ? [s, "second"] : s < 3600 ? [s / 60, "minute"] : s < 86400 ? [s / 3600, "hour"] : s < 86400 * 60 ? [s / 86400, "day"] : [s / (86400 * 30), "month"];
  const r = Math.floor(n);
  return `${r} ${u}${r === 1 ? "" : "s"}`;
}

const shortSha = (s: string) => (s.startsWith("sha256:") ? s.slice(7, 19) : s);

/** Image ids → their first tag (crictl ps shows only ids). Refreshed at most every minute. */
const tagCache = new Map<string, { at: number; tags: Map<string, string> }>();

async function criTags(x: Exec): Promise<Map<string, string>> {
  const hit = tagCache.get(x.key ?? "");
  if (hit && Date.now() - hit.at < 60_000) return hit.tags;
  const tags = new Map<string, string>();
  try {
    for (const im of JSON.parse(await x(["images", "-o", "json"])).images ?? []) {
      if (im.repoTags?.[0]) tags.set(im.id, im.repoTags[0]);
    }
  } catch {
    /* names stay ids */
  }
  tagCache.set(x.key ?? "", { at: Date.now(), tags });
  return tags;
}

const crictl: EngineDef = {
  id: "crictl",
  label: "containerd (crictl)",
  canRun: false,
  canRestart: false,
  canPull: true,
  async list(x) {
    const [out, tags] = await Promise.all([x(["ps", "-a", "-o", "json"]), criTags(x)]);
    return ((JSON.parse(out).containers ?? []) as J[])
      .map((c) => {
        const state = CRI_STATE[c.state] ?? "unknown";
        const img: string = c.image?.userSpecifiedImage || tags.get(c.imageRef) || tags.get(c.image?.image) || c.image?.image || c.imageRef || "";
        const age = since(criTime(c.createdAt));
        const l = c.labels ?? {};
        const pod = l["io.kubernetes.pod.name"] ? `${l["io.kubernetes.pod.namespace"] ?? ""}/${l["io.kubernetes.pod.name"]}` : undefined;
        return {
          id: c.id,
          name: c.metadata?.name ?? shortSha(c.id),
          image: shortSha(img),
          state,
          status: state === "running" ? `Up ${age}` : `${state[0].toUpperCase()}${state.slice(1)} · created ${age} ago`,
          ports: "",
          pod,
        } satisfies Container;
      })
      .sort(byState);
  },
  async images(x) {
    const out = JSON.parse(await x(["images", "-o", "json"]));
    return ((out.images ?? []) as J[]).flatMap((im) => {
      const size = im.size ? fmtSize(Number(im.size)) : "";
      const tags: string[] = im.repoTags?.length ? im.repoTags : [""];
      return tags.map((t) => {
        const i = t.lastIndexOf(":");
        const repo = t ? (i > t.lastIndexOf("/") ? t.slice(0, i) : t) : (im.repoDigests?.[0]?.split("@")[0] ?? "<none>");
        const tag = t && i > t.lastIndexOf("/") ? t.slice(i + 1) : "<none>";
        return { repo, tag, id: shortSha(im.id), size, created: "", ref: t || im.id };
      });
    });
  },
  async inspect(x, kind, ref) {
    if (kind === "image") {
      const j = JSON.parse(await x(["inspecti", ref]));
      return { data: criImage(j), layers: criLayers(j) };
    }
    return { data: criContainer(JSON.parse(await x(["inspect", ref]))), layers: null };
  },
  logs: (id, follow) => ["logs", ...(follow ? ["-f"] : []), "--tail", "200", id],
  shell: (id) => ["exec", "-it", id, "sh"],
  action: (verb, id) => (verb === "rm" ? ["rm", "-f", id] : [verb, id]),
  rmi: (ref) => ["rmi", ref],
  pull: (ref) => ["pull", ref],
};

function fmtSize(n: number) {
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1000 && i < u.length - 1) (n /= 1000), i++;
  return `${n >= 10 || i === 0 ? Math.round(n) : n.toFixed(1)}${u[i]}`;
}

const iso = (v: unknown) => criTime(v)?.toISOString() ?? "";

/** `crictl inspect` → the parts of docker's layout the details window reads. */
export function criContainer(j: J): J {
  const st = j.status ?? {};
  const info = j.info ?? {};
  const spec = info.runtimeSpec ?? {};
  const proc = spec.process ?? {};
  const cfg = info.config ?? {};
  const state = CRI_STATE[st.state] ?? "unknown";
  const args: string[] = proc.args ?? [...(cfg.command ?? []), ...(cfg.args ?? [])];
  const env: string[] = proc.env ?? (cfg.envs ?? []).map((e: J) => `${e.key}=${e.value}`);
  const res = spec.linux?.resources ?? {};
  const quota = res.cpu?.quota;
  const period = res.cpu?.period;
  return {
    Id: st.id,
    Name: st.metadata?.name ?? "",
    Created: iso(st.createdAt),
    Path: args[0],
    Args: args.slice(1),
    State: {
      Status: state,
      Running: state === "running",
      StartedAt: iso(st.startedAt),
      FinishedAt: iso(st.finishedAt),
      ExitCode: state === "exited" ? st.exitCode : undefined,
      Error: [st.reason, st.message].filter(Boolean).join(": "),
      Pid: info.pid,
    },
    Config: {
      Image: st.image?.userSpecifiedImage || st.image?.image || st.imageRef,
      Env: env,
      Labels: { ...(st.annotations ?? {}), ...(st.labels ?? {}) },
      WorkingDir: proc.cwd,
      User: proc.user ? `${proc.user.uid ?? 0}:${proc.user.gid ?? 0}` : undefined,
      Hostname: spec.hostname,
    },
    HostConfig: {
      Memory: res.memory?.limit > 0 ? res.memory.limit : 0,
      NanoCpus: quota > 0 && period > 0 ? Math.round((quota / period) * 1e9) : 0,
      Privileged: cfg.linux?.security_context?.privileged,
    },
    Mounts: ((st.mounts ?? []) as J[]).map((m) => ({
      Type: "bind",
      Source: m.hostPath,
      Destination: m.containerPath,
      RW: !m.readonly,
    })),
    NetworkSettings: {},
  };
}

/** `crictl inspecti` → docker image-inspect layout. */
export function criImage(j: J): J {
  const st = j.status ?? {};
  const spec = j.info?.imageSpec ?? {};
  return {
    Id: st.id,
    RepoTags: st.repoTags ?? [],
    RepoDigests: st.repoDigests ?? [],
    Size: Number(st.size) || 0,
    Created: spec.created,
    Os: spec.os,
    Architecture: spec.architecture,
    Variant: spec.variant,
    Author: spec.author,
    Config: spec.config ?? {},
    RootFS: { Layers: spec.rootfs?.diff_ids ?? [] },
  };
}

function criLayers(j: J): Layer[] {
  const h: J[] = j.info?.imageSpec?.history ?? [];
  // Newest first, like `docker history`.
  return h
    .map((l) => ({
      created: l.created ? since(new Date(l.created)) + " ago" : "",
      by: String(l.created_by ?? ""),
      size: l.empty_layer ? "0B" : "",
      comment: String(l.comment ?? ""),
    }))
    .reverse();
}

export function engineDef(e: Engine): EngineDef {
  return e === "crictl" ? crictl : dockerLike(e);
}

/** POSIX-quote an argument for a command typed into the terminal. */
export const shq = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
