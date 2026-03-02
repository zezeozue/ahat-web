import { useState, useCallback, useRef, useMemo, useEffect } from "react";
import type {
  OverviewData, HeapInfo,
  InstanceRow, InstanceDetail,
  SiteData, SiteChildRow, SiteObjectsRow,
  PrimOrRef,
} from "./hprof.worker";

// ─── Worker proxy ─────────────────────────────────────────────────────────────

type QueryName = "getOverview" | "getRooted" | "getInstance" | "getSite" | "search" | "getObjects";

interface WorkerProxy {
  query<T>(name: QueryName, params?: any): Promise<T>;
  terminate(): void;
}

function makeWorkerProxy(
  worker: Worker,
  buffer: ArrayBuffer,
  onProgress: (msg: string, pct: number) => void,
): Promise<{ proxy: WorkerProxy; overview: OverviewData }> {
  return new Promise((resolve, reject) => {
    let nextId = 1;
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
    let ready = false;

    worker.onmessage = (e: MessageEvent) => {
      const msg = e.data as any;
      if (msg.type === "progress") {
        onProgress(msg.msg, msg.pct);
      } else if (msg.type === "ready") {
        ready = true;
        const proxy: WorkerProxy = {
          query<T>(name: QueryName, params?: any): Promise<T> {
            return new Promise<T>((res, rej) => {
              const id = nextId++;
              pending.set(id, { resolve: res, reject: rej });
              worker.postMessage({ type: "query", id, name, params });
            });
          },
          terminate() { worker.terminate(); },
        };
        resolve({ proxy, overview: msg.overview });
      } else if (msg.type === "error") {
        if (!ready) reject(new Error(msg.message));
      } else if (msg.type === "result") {
        const p = pending.get(msg.id);
        if (p) { pending.delete(msg.id); p.resolve(msg.data); }
      } else if (msg.type === "queryError") {
        const p = pending.get(msg.id);
        if (p) { pending.delete(msg.id); p.reject(new Error(msg.message)); }
      }
    };
    worker.onerror = (err) => {
      if (!ready) reject(new Error(err.message ?? "Worker error"));
    };

    // Kick off parsing — transfer the buffer so the worker owns it (zero-copy).
    worker.postMessage({ type: "parse", buffer }, [buffer]);
  });
}

// ─── Formatting helpers ──────────────────────────────────────────────────────

function fmtSize(n: number): string {
  if (n === 0) return "0";
  if (n >= 1_073_741_824) return `${(n / 1_073_741_824).toFixed(1)} GB`;
  if (n >= 1_048_576) return `${(n / 1_048_576).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return n.toLocaleString();
}

function fmtHex(id: number): string {
  return "0x" + id.toString(16).padStart(8, "0");
}

// ─── Navigation types ─────────────────────────────────────────────────────────

type NavFn = (view: string, params?: Record<string, any>) => void;
interface NavState { view: string; params: Record<string, any> }

// ─── Reusable components ──────────────────────────────────────────────────────

const SHOW_LIMIT = 200;

function InstanceLink({ row, navigate }: { row: InstanceRow | null; navigate: NavFn }) {
  if (!row || row.id === 0) return <span className="text-stone-500">ROOT</span>;
  return (
    <span>
      {row.reachabilityName !== "unreachable" && row.reachabilityName !== "strong" && (
        <span className="text-amber-600 text-xs mr-1">{row.reachabilityName}</span>
      )}
      {row.isRoot && <span className="text-rose-500 text-xs mr-1">root</span>}
      <button
        className="text-sky-700 hover:text-sky-500 hover:underline font-mono text-sm"
        onClick={() => navigate("object", { id: row.id })}
      >
        {row.display}
      </button>
      {row.str != null && (
        <span className="text-emerald-700 ml-1 text-sm">
          "{row.str.length > 80 ? row.str.slice(0, 80) + "…" : row.str}"
        </span>
      )}
      {row.referent && (
        <span className="text-stone-500 text-sm ml-1">
          {" "}for <InstanceLink row={row.referent} navigate={navigate} />
        </span>
      )}
    </span>
  );
}

function SiteLinkRaw({ id, method, signature, filename, line, navigate }: {
  id: number; method: string; signature: string; filename: string; line: number; navigate: NavFn;
}) {
  const text = `${method}${signature} - ${filename}${line > 0 ? ":" + line : ""}`;
  return (
    <button
      className="text-sky-700 hover:text-sky-500 hover:underline text-sm"
      onClick={() => navigate("site", { id })}
    >{text}</button>
  );
}

function Section({ title, children, defaultOpen = true }: {
  title: string; children: React.ReactNode; defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="bg-white rounded-lg shadow-sm border border-stone-200">
      <button
        className="w-full px-4 py-2.5 flex justify-between items-center text-left"
        onClick={() => setOpen(!open)}
      >
        <span className="text-sm font-semibold text-stone-700">{title}</span>
        <span className="text-stone-400 text-xs">{open ? "▼" : "▶"}</span>
      </button>
      {open && <div className="px-4 pb-4 border-t border-stone-100 pt-3">{children}</div>}
    </div>
  );
}

function SortableTable<T>({ columns, data, limit = SHOW_LIMIT }: {
  columns: {
    label: string;
    align?: string;
    sortKey?: (row: T) => number;
    render: (row: T, idx: number) => React.ReactNode;
  }[];
  data: T[];
  limit?: number;
}) {
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortAsc, setSortAsc] = useState(false);
  const [showCount, setShowCount] = useState(limit);

  const sorted = useMemo(() => {
    if (sortCol === null || !columns[sortCol].sortKey) return data;
    const key = columns[sortCol].sortKey!;
    const copy = [...data];
    copy.sort((a, b) => sortAsc ? key(a) - key(b) : key(b) - key(a));
    return copy;
  }, [data, sortCol, sortAsc]);

  const visible = sorted.slice(0, showCount);

  return (
    <div>
      <table className="w-full text-sm border-collapse">
        <thead>
          <tr>
            {columns.map((c, i) => (
              <th
                key={i}
                className="px-2 py-1.5 text-left bg-stone-700 text-stone-200 text-xs font-medium cursor-pointer select-none whitespace-nowrap border-b border-stone-600"
                onClick={() => { if (sortCol === i) setSortAsc(!sortAsc); else { setSortCol(i); setSortAsc(false); } }}
              >
                {c.label} {sortCol === i ? (sortAsc ? "▲" : "▼") : ""}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {visible.map((row, ri) => (
            <tr key={ri} className="border-b border-stone-200 hover:bg-stone-100">
              {columns.map((c, ci) => (
                <td key={ci} className={`px-2 py-1 ${c.align === "right" ? "text-right font-mono" : ""}`}>
                  {c.render(row, ri)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {sorted.length > showCount && (
        <div className="text-xs text-stone-500 py-2">
          Showing {showCount} of {sorted.length} —{" "}
          <button className="text-sky-600 ml-1 hover:underline" onClick={() => setShowCount(Math.min(showCount + 500, sorted.length))}>show more</button>{" "}
          <button className="text-sky-600 ml-2 hover:underline" onClick={() => setShowCount(sorted.length)}>show all</button>
        </div>
      )}
    </div>
  );
}

function PrimOrRefCell({ v, navigate }: { v: PrimOrRef; navigate: NavFn }) {
  if (v.kind === "ref") {
    return <InstanceLink row={{
      id: v.id, display: v.display, className: "", isRoot: false, rootTypeNames: null,
      reachabilityName: "strong", heap: "", shallowJava: 0, shallowNative: 0,
      retainedTotal: 0, retainedByHeap: [], str: v.str, referent: null,
    }} navigate={navigate} />;
  }
  return <span className="font-mono text-xs">{v.v}</span>;
}

// ─── Views ────────────────────────────────────────────────────────────────────

function OverviewView({ overview }: { overview: OverviewData }) {
  const heaps = overview.heaps.filter(h => h.java + h.native_ > 0);
  const totalJava = heaps.reduce((a, h) => a + h.java, 0);
  const totalNative = heaps.reduce((a, h) => a + h.native_, 0);
  return (
    <div>
      <h2 className="text-xl font-semibold mb-4 text-stone-800">Overview</h2>
      <div className="bg-white rounded-lg shadow-sm border border-stone-200 p-5 mb-5">
        <h3 className="text-sm font-semibold text-stone-600 uppercase tracking-wider mb-3">General Info</h3>
        <div className="grid grid-cols-2 gap-2 text-sm max-w-md">
          <span className="text-stone-500">Total Instances:</span>
          <span className="font-mono">{overview.instanceCount.toLocaleString()}</span>
          <span className="text-stone-500">Heaps:</span>
          <span>{heaps.map(h => h.name).join(", ")}</span>
        </div>
      </div>
      <div className="bg-white rounded-lg shadow-sm border border-stone-200 p-5">
        <h3 className="text-sm font-semibold text-stone-600 uppercase tracking-wider mb-3">Bytes Retained by Heap</h3>
        <table className="w-full text-sm">
          <thead>
            <tr>
              <th className="text-left py-1 px-2 text-stone-600">Heap</th>
              <th className="text-right py-1 px-2 text-stone-600">Java Size</th>
              <th className="text-right py-1 px-2 text-stone-600">Native Size</th>
              <th className="text-right py-1 px-2 text-stone-600">Total Size</th>
            </tr>
          </thead>
          <tbody>
            {heaps.map(h => (
              <tr key={h.name} className="border-t border-stone-100">
                <td className="py-1 px-2">{h.name}</td>
                <td className="py-1 px-2 text-right font-mono">{fmtSize(h.java)}</td>
                <td className="py-1 px-2 text-right font-mono">{fmtSize(h.native_)}</td>
                <td className="py-1 px-2 text-right font-mono font-semibold">{fmtSize(h.java + h.native_)}</td>
              </tr>
            ))}
            <tr className="border-t-2 border-stone-300 font-semibold">
              <td className="py-1 px-2">Total</td>
              <td className="py-1 px-2 text-right font-mono">{fmtSize(totalJava)}</td>
              <td className="py-1 px-2 text-right font-mono">{fmtSize(totalNative)}</td>
              <td className="py-1 px-2 text-right font-mono">{fmtSize(totalJava + totalNative)}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}

function RootedView({ proxy, heaps, navigate }: { proxy: WorkerProxy; heaps: HeapInfo[]; navigate: NavFn }) {
  const [rows, setRows] = useState<InstanceRow[] | null>(null);
  useEffect(() => {
    proxy.query<InstanceRow[]>("getRooted").then(setRows).catch(console.error);
  }, [proxy]);

  if (!rows) return <div className="text-stone-400 p-4">Loading…</div>;

  const heapCols = heaps.filter(h => h.java + h.native_ > 0);

  return (
    <div>
      <h2 className="text-xl font-semibold mb-4 text-stone-800">Rooted Objects</h2>
      <SortableTable<InstanceRow>
        columns={[
          {
            label: "Retained", align: "right",
            sortKey: r => r.retainedTotal,
            render: r => <span className="font-mono text-xs">{fmtSize(r.retainedTotal)}</span>,
          },
          ...heapCols.map(h => ({
            label: h.name, align: "right",
            sortKey: (r: InstanceRow) => r.retainedByHeap.find(x => x.heap === h.name)?.java ?? 0,
            render: (r: InstanceRow) => {
              const s = r.retainedByHeap.find(x => x.heap === h.name);
              return <span className="font-mono text-xs">{fmtSize((s?.java ?? 0) + (s?.native_ ?? 0))}</span>;
            },
          })),
          { label: "Object", render: r => <InstanceLink row={r} navigate={navigate} /> },
        ]}
        data={rows}
      />
    </div>
  );
}

function ObjectView({ proxy, heaps, navigate, params }: {
  proxy: WorkerProxy; heaps: HeapInfo[]; navigate: NavFn; params: any;
}) {
  const [detail, setDetail] = useState<InstanceDetail | null | "loading">("loading");

  useEffect(() => {
    setDetail("loading");
    proxy.query<InstanceDetail | null>("getInstance", { id: params.id })
      .then(setDetail)
      .catch(err => { console.error(err); setDetail(null); });
  }, [proxy, params.id]);

  if (detail === "loading") return <div className="text-stone-400 p-4">Loading…</div>;
  if (!detail) return <div className="text-rose-600 p-4">No object with id {fmtHex(params.id)}</div>;

  const { row } = detail;

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-xl font-semibold mb-1 text-stone-800">Object {fmtHex(row.id)}</h2>
        <div className="text-lg"><InstanceLink row={row} navigate={navigate} /></div>
      </div>

      {detail.siteId > 0 && (
        <Section title="Allocation Site">
          <div className="text-sm space-y-0.5">
            {detail.pathFromRoot?.slice(0, 1).map((_, i) => null)}
            <SiteChainView siteId={detail.siteId} proxy={proxy} navigate={navigate} />
          </div>
        </Section>
      )}

      {detail.pathFromRoot && (
        <Section title="Sample Path from GC Root">
          <div className="text-sm space-y-0.5">
            {detail.pathFromRoot.map((pe, i) => (
              <div key={i} className={`flex items-baseline gap-1 ${pe.isDominator ? "font-semibold" : ""}`} style={{ paddingLeft: i * 12 }}>
                <span className="text-stone-400">{i === 0 ? "" : "→"}</span>
                <InstanceLink row={pe.row} navigate={navigate} />
                {pe.field && <span className="text-stone-500 text-xs">{pe.field}</span>}
              </div>
            ))}
          </div>
        </Section>
      )}

      <Section title="Object Info">
        <div className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <span className="text-stone-500">Class:</span>
          <span>{detail.classObjRow ? <InstanceLink row={detail.classObjRow} navigate={navigate} /> : "???"}</span>
          <span className="text-stone-500">Heap:</span>
          <span>{row.heap}</span>
          {row.isRoot && (
            <><span className="text-stone-500">Root Types:</span><span>{row.rootTypeNames?.join(", ")}</span></>
          )}
          <span className="text-stone-500">Shallow Size:</span>
          <span className="font-mono">{fmtSize(row.shallowJava + row.shallowNative)}</span>
          <span className="text-stone-500">Retained Size:</span>
          <span className="font-mono font-semibold">{fmtSize(row.retainedTotal)}</span>
        </div>
      </Section>

      {detail.isClassObj && (
        <Section title="Class Info">
          <div className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm mb-3">
            <span className="text-stone-500">Name:</span>
            <span className="font-mono">{detail.forClassName}</span>
            <span className="text-stone-500">Super Class:</span>
            <span>{detail.superClassObjId != null
              ? <InstanceLink row={{ id: detail.superClassObjId, display: fmtHex(detail.superClassObjId), className: "", isRoot: false, rootTypeNames: null, reachabilityName: "strong", heap: "", shallowJava: 0, shallowNative: 0, retainedTotal: 0, retainedByHeap: [], str: null, referent: null }} navigate={navigate} />
              : "none"}</span>
            <span className="text-stone-500">Instance Size:</span>
            <span className="font-mono">{detail.instanceSize}</span>
          </div>
          <h4 className="text-sm font-semibold text-stone-600 mb-2">Static Fields</h4>
          <FieldsTable fields={detail.staticFields} navigate={navigate} />
        </Section>
      )}

      {detail.isClassInstance && detail.instanceFields.length > 0 && (
        <Section title="Instance Fields">
          <FieldsTable fields={detail.instanceFields} navigate={navigate} />
        </Section>
      )}

      {detail.isArrayInstance && (
        <Section title={`Array Elements (${detail.arrayLength})`}>
          <ArrayView elems={detail.arrayElems} elemTypeName={detail.elemTypeName ?? "Object"} total={detail.arrayLength} navigate={navigate} />
        </Section>
      )}

      {detail.reverseRefs.length > 0 && (
        <Section title={`References to this Object (${detail.reverseRefs.length})`} defaultOpen={detail.reverseRefs.length < 50}>
          <div className="space-y-0.5 max-h-80 overflow-y-auto">
            {detail.reverseRefs.map((r, i) => (
              <div key={i} className="text-sm"><InstanceLink row={r} navigate={navigate} /></div>
            ))}
          </div>
        </Section>
      )}

      {detail.dominated.length > 0 && (
        <Section title={`Dominated Objects (${detail.dominated.length})`} defaultOpen={detail.dominated.length < 50}>
          <SortableTable<InstanceRow>
            columns={[
              { label: "Retained", align: "right", sortKey: r => r.retainedTotal, render: r => <span className="font-mono text-xs">{fmtSize(r.retainedTotal)}</span> },
              { label: "Object", render: r => <InstanceLink row={r} navigate={navigate} /> },
            ]}
            data={detail.dominated}
          />
        </Section>
      )}
    </div>
  );
}

function SiteChainView({ siteId, proxy, navigate }: { siteId: number; proxy: WorkerProxy; navigate: NavFn }) {
  const [chain, setChain] = useState<SiteData["chain"] | null>(null);
  useEffect(() => {
    proxy.query<SiteData>("getSite", { id: siteId }).then(d => setChain(d.chain)).catch(console.error);
  }, [siteId, proxy]);
  if (!chain) return <span className="text-stone-400 text-xs">…</span>;
  return <>{chain.map((s, i) => (
    <div key={i} style={{ paddingLeft: i * 16 }}>
      {i > 0 && "→ "}
      <SiteLinkRaw {...s} navigate={navigate} />
    </div>
  ))}</>;
}

function FieldsTable({ fields, navigate }: {
  fields: { name: string; typeName: string; value: PrimOrRef }[];
  navigate: NavFn;
}) {
  return (
    <table className="w-full text-sm border-collapse">
      <thead>
        <tr>
          <th className="text-left px-2 py-1 bg-stone-100 text-stone-600 text-xs">Type</th>
          <th className="text-left px-2 py-1 bg-stone-100 text-stone-600 text-xs">Name</th>
          <th className="text-left px-2 py-1 bg-stone-100 text-stone-600 text-xs">Value</th>
        </tr>
      </thead>
      <tbody>
        {fields.map((f, i) => (
          <tr key={i} className="border-t border-stone-100">
            <td className="px-2 py-0.5 text-stone-500 font-mono text-xs">{f.typeName}</td>
            <td className="px-2 py-0.5 font-mono text-xs">{f.name}</td>
            <td className="px-2 py-0.5"><PrimOrRefCell v={f.value} navigate={navigate} /></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ArrayView({ elems, elemTypeName, total, navigate }: {
  elems: { idx: number; value: PrimOrRef }[];
  elemTypeName: string;
  total: number;
  navigate: NavFn;
}) {
  return (
    <div>
      <table className="w-full text-sm border-collapse">
        <thead>
          <tr>
            <th className="text-right px-2 py-1 bg-stone-100 text-stone-600 text-xs w-16">Index</th>
            <th className="text-left px-2 py-1 bg-stone-100 text-stone-600 text-xs">Value ({elemTypeName})</th>
          </tr>
        </thead>
        <tbody>
          {elems.map(e => (
            <tr key={e.idx} className="border-t border-stone-100">
              <td className="px-2 py-0.5 text-right font-mono text-xs text-stone-400">{e.idx}</td>
              <td className="px-2 py-0.5"><PrimOrRefCell v={e.value} navigate={navigate} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      {total > 200 && (
        <div className="text-xs text-stone-500 pt-2">Showing first 200 of {total.toLocaleString()} elements</div>
      )}
    </div>
  );
}

function ObjectsView({ proxy, navigate, params }: { proxy: WorkerProxy; navigate: NavFn; params: any }) {
  const siteId: number = params.siteId ?? 0;
  const className: string = params.className ?? "";
  const heap: string | null = params.heap ?? null;
  const [rows, setRows] = useState<InstanceRow[] | null>(null);

  useEffect(() => {
    setRows(null);
    proxy.query<InstanceRow[]>("getObjects", { siteId, className, heap })
      .then(setRows).catch(console.error);
  }, [proxy, siteId, className, heap]);

  if (!rows) return <div className="text-stone-400 p-4">Loading…</div>;

  return (
    <div>
      <h2 className="text-xl font-semibold mb-3 text-stone-800">Instances of {className}</h2>
      <div className="text-sm text-stone-500 mb-3">
        {heap && <span>Heap: {heap} · </span>}
        Count: {rows.length.toLocaleString()}
      </div>
      <SortableTable<InstanceRow>
        columns={[
          { label: "Size", align: "right", sortKey: r => r.shallowJava + r.shallowNative, render: r => <span className="font-mono text-xs">{fmtSize(r.shallowJava + r.shallowNative)}</span> },
          { label: "Heap", render: r => <span className="text-xs">{r.heap}</span> },
          { label: "Object", render: r => <InstanceLink row={r} navigate={navigate} /> },
        ]}
        data={rows}
      />
    </div>
  );
}

function SiteView({ proxy, heaps, navigate, params }: { proxy: WorkerProxy; heaps: HeapInfo[]; navigate: NavFn; params: any }) {
  const [data, setData] = useState<SiteData | null>(null);
  useEffect(() => {
    setData(null);
    proxy.query<SiteData>("getSite", { id: params.id ?? 0 }).then(setData).catch(console.error);
  }, [proxy, params.id]);

  if (!data) return <div className="text-stone-400 p-4">Loading…</div>;
  const heapCols = heaps.filter(h => h.java + h.native_ > 0);

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-xl font-semibold mb-2 text-stone-800">Site</h2>
        <SiteLinkRaw {...data} navigate={navigate} />
      </div>

      <Section title="Allocation Site">
        <div className="text-sm space-y-0.5">
          {data.chain.map((s, i) => (
            <div key={i} style={{ paddingLeft: i * 16 }}>{i > 0 && "→ "}<SiteLinkRaw {...s} navigate={navigate} /></div>
          ))}
        </div>
      </Section>

      {data.children.length > 0 && (
        <Section title="Sites Called from Here">
          <SortableTable<SiteChildRow>
            columns={[
              { label: "Total Size", align: "right", sortKey: r => r.totalJava + r.totalNative, render: r => <span className="font-mono text-xs">{fmtSize(r.totalJava + r.totalNative)}</span> },
              ...heapCols.map(h => ({
                label: h.name, align: "right",
                sortKey: (r: SiteChildRow) => r.byHeap.find(x => x.heap === h.name)?.java ?? 0,
                render: (r: SiteChildRow) => {
                  const s = r.byHeap.find(x => x.heap === h.name);
                  return <span className="font-mono text-xs">{fmtSize((s?.java ?? 0) + (s?.native_ ?? 0))}</span>;
                },
              })),
              { label: "Child Site", render: r => <SiteLinkRaw {...r} navigate={navigate} /> },
            ]}
            data={data.children}
          />
        </Section>
      )}

      <Section title="Objects Allocated">
        <SortableTable<SiteObjectsRow>
          columns={[
            { label: "Size", align: "right", sortKey: r => r.java + r.native_, render: r => <span className="font-mono text-xs">{fmtSize(r.java + r.native_)}</span> },
            {
              label: "Instances", align: "right",
              sortKey: r => r.numInstances,
              render: r => (
                <button className="text-sky-600 hover:underline font-mono text-xs"
                  onClick={() => navigate("objects", { siteId: data.id, className: r.className, heap: r.heap })}>
                  {r.numInstances.toLocaleString()}
                </button>
              ),
            },
            { label: "Heap", render: r => <span className="text-xs">{r.heap}</span> },
            {
              label: "Class", render: r => r.classObjId != null
                ? <InstanceLink row={{ id: r.classObjId, display: r.className, className: r.className, isRoot: false, rootTypeNames: null, reachabilityName: "strong", heap: r.heap, shallowJava: 0, shallowNative: 0, retainedTotal: 0, retainedByHeap: [], str: null, referent: null }} navigate={navigate} />
                : <span className="text-xs">{r.className}</span>,
            },
          ]}
          data={data.objectsInfos}
        />
      </Section>
    </div>
  );
}

function SearchView({ proxy, navigate }: { proxy: WorkerProxy; navigate: NavFn }) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<InstanceRow[]>([]);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handleChange = useCallback((q: string) => {
    setQuery(q);
    if (timerRef.current) clearTimeout(timerRef.current);
    if (q.length < 2) { setResults([]); return; }
    timerRef.current = setTimeout(() => {
      proxy.query<InstanceRow[]>("search", { query: q }).then(setResults).catch(console.error);
    }, 300);
  }, [proxy]);

  return (
    <div>
      <h2 className="text-xl font-semibold mb-4 text-stone-800">Search</h2>
      <input
        type="text" value={query} onChange={e => handleChange(e.target.value)}
        placeholder="Class name or 0x… hex id"
        className="w-full px-3 py-2 border border-stone-300 rounded-lg mb-4 text-sm focus:outline-none focus:ring-2 focus:ring-sky-400"
      />
      {results.length > 0 && (
        <SortableTable<InstanceRow>
          columns={[
            { label: "Retained", align: "right", sortKey: r => r.retainedTotal, render: r => <span className="font-mono text-xs">{fmtSize(r.retainedTotal)}</span> },
            { label: "Object", render: r => <InstanceLink row={r} navigate={navigate} /> },
          ]}
          data={results}
        />
      )}
      {query.length >= 2 && results.length === 0 && (
        <div className="text-stone-500 text-sm">No results found.</div>
      )}
    </div>
  );
}

// ─── Main App ─────────────────────────────────────────────────────────────────

export default function App() {
  const [proxy, setProxy] = useState<WorkerProxy | null>(null);
  const [overview, setOverview] = useState<OverviewData | null>(null);
  const [view, setView] = useState("overview");
  const [params, setParams] = useState<Record<string, any>>({});
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState({ msg: "", pct: 0 });
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<NavState[]>([]);
  const fileRef = useRef<HTMLInputElement>(null);

  const navigate: NavFn = useCallback((v, p = {}) => {
    setHistory(h => [...h, { view, params }]);
    setView(v); setParams(p);
    window.scrollTo(0, 0);
  }, [view, params]);

  const goBack = useCallback(() => {
    if (history.length > 0) {
      const prev = history[history.length - 1];
      setHistory(h => h.slice(0, -1));
      setView(prev.view); setParams(prev.params);
    }
  }, [history]);

  const loadFile = useCallback(async (file: File) => {
    // Terminate old worker
    proxy?.terminate();
    setProxy(null); setOverview(null); setLoading(true); setError(null);
    setProgress({ msg: "Reading file…", pct: 0 });
    try {
      const buffer = await file.arrayBuffer();
      setProgress({ msg: "Starting parser…", pct: 2 });

      const worker = new Worker(
        new URL("./hprof.worker.ts", import.meta.url),
        { type: "module" },
      );

      const { proxy: p, overview: ov } = await makeWorkerProxy(
        worker,
        buffer,
        (msg: string, pct: number) => setProgress({ msg, pct }),
      );

      setProxy(p);
      setOverview(ov);
      setView("overview"); setParams({}); setHistory([]);
    } catch (err: any) {
      console.error(err);
      setError(err.message || "Failed to parse hprof file");
    } finally {
      setLoading(false);
    }
  }, [proxy]);

  const handleFile = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) loadFile(file);
  }, [loadFile]);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    const file = e.dataTransfer.files?.[0];
    if (file) loadFile(file);
  }, [loadFile]);

  // ── Landing page ──
  if (!proxy && !loading) {
    return (
      <div
        className="min-h-screen bg-gradient-to-br from-stone-50 to-stone-100 flex items-center justify-center p-8"
        onDragOver={e => e.preventDefault()}
        onDrop={handleDrop}
      >
        <div className="max-w-lg w-full">
          <div className="text-center mb-8">
            <div className="inline-flex items-center gap-2 mb-3">
              <div className="w-8 h-8 rounded bg-stone-800 flex items-center justify-center text-white font-bold text-sm">A</div>
              <h1 className="text-3xl font-bold text-stone-800 tracking-tight">
                ahat<span className="text-stone-400 font-normal">.web</span>
              </h1>
            </div>
            <p className="text-stone-500 text-sm">Android Heap Analysis Tool — runs entirely in your browser</p>
          </div>
          <div
            className="bg-white rounded-xl shadow-lg border-2 border-dashed border-stone-300 p-10 text-center cursor-pointer hover:border-sky-400 transition-colors"
            onClick={() => fileRef.current?.click()}
          >
            <div className="mb-4">
              <svg className="w-12 h-12 mx-auto text-stone-300" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5m-13.5-9L12 3m0 0l4.5 4.5M12 3v13.5" />
              </svg>
            </div>
            <p className="text-stone-700 font-medium mb-1">Drop an .hprof file here or click to browse</p>
            <p className="text-stone-400 text-sm">Supports J2SE HPROF format with Android extensions</p>
            <input ref={fileRef} type="file" accept=".hprof" className="hidden" onChange={handleFile} />
          </div>
          {error && (
            <div className="mt-4 p-3 bg-rose-50 border border-rose-200 rounded-lg text-rose-700 text-sm">{error}</div>
          )}
        </div>
      </div>
    );
  }

  // ── Loading screen ──
  if (loading) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-stone-50 to-stone-100 flex items-center justify-center p-8">
        <div className="max-w-md w-full bg-white rounded-xl shadow-lg border border-stone-200 p-8">
          <h2 className="text-lg font-semibold text-stone-800 mb-4">Parsing Heap Dump…</h2>
          <div className="w-full h-2 bg-stone-100 rounded-full overflow-hidden mb-3">
            <div className="h-full bg-sky-500 transition-all duration-300 rounded-full" style={{ width: progress.pct + "%" }} />
          </div>
          <p className="text-sm text-stone-500">{progress.msg}</p>
        </div>
      </div>
    );
  }

  // ── Main app with nav ──
  const navItems = [
    { id: "overview", label: "Overview", params: {} },
    { id: "rooted", label: "Rooted", params: {} },
    { id: "site", label: "Sites", params: { id: 0 } },
    { id: "search", label: "Search", params: {} },
  ];

  return (
    <div className="min-h-screen bg-stone-50 flex flex-col">
      <header className="bg-stone-800 text-white px-4 py-2 flex items-center gap-4 shadow-md flex-shrink-0">
        <div className="flex items-center gap-2">
          <div className="w-6 h-6 rounded bg-sky-500 flex items-center justify-center text-white font-bold text-xs">A</div>
          <span className="font-bold tracking-tight">ahat<span className="text-stone-400 font-normal">.web</span></span>
        </div>
        <nav className="flex gap-1 ml-4">
          {navItems.map(n => (
            <button
              key={n.id}
              className={`px-3 py-1 rounded text-sm transition-colors ${
                view === n.id ? "bg-stone-600 text-white" : "text-stone-300 hover:bg-stone-700 hover:text-white"
              }`}
              onClick={() => navigate(n.id, n.params)}
            >
              {n.label}
            </button>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-3">
          {history.length > 0 && (
            <button className="text-stone-400 hover:text-white text-sm" onClick={goBack}>← Back</button>
          )}
          <button
            className="text-stone-400 hover:text-white text-xs border border-stone-600 px-2 py-0.5 rounded"
            onClick={() => { proxy?.terminate(); setProxy(null); setOverview(null); setError(null); }}
          >
            Load New File
          </button>
        </div>
      </header>

      <main className="flex-1 p-4 max-w-7xl mx-auto w-full">
        {view === "overview" && overview && <OverviewView overview={overview} />}
        {view === "rooted"   && proxy    && <RootedView proxy={proxy} heaps={overview?.heaps ?? []} navigate={navigate} />}
        {view === "object"   && proxy    && <ObjectView proxy={proxy} heaps={overview?.heaps ?? []} navigate={navigate} params={params} />}
        {view === "objects"  && proxy    && <ObjectsView proxy={proxy} navigate={navigate} params={params} />}
        {view === "site"     && proxy    && <SiteView proxy={proxy} heaps={overview?.heaps ?? []} navigate={navigate} params={params} />}
        {view === "search"   && proxy    && <SearchView proxy={proxy} navigate={navigate} />}
      </main>
    </div>
  );
}
