import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { check } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import "./styles.css";

type LogoInfo = { name: string; width: number; height: number; preview: string };

type ScanItem = {
  path: string;
  name: string;
  width: number;
  height: number;
  format: string;
  thumb: string;
};

type ScanResult = { dir: string; items: ScanItem[]; skipped: string[] };
type LocalItem = ScanItem & { selected: boolean };

type ScanProgress = { done: number; total: number; name: string };

type JobItemResult = {
  name: string;
  ok: boolean;
  kind: string;
  width: number;
  height: number;
  logo_w: number;
  logo_h: number;
  left: number;
  top: number;
  long_tall: boolean;
  outputs: string[];
  bytes: number;
  error: string | null;
  ms: number;
};

type JobReport = {
  ok: number;
  fail: number;
  out_dir: string;
  split_dir: string;
  has_split: boolean;
  elapsed_ms: number;
  results: JobItemResult[];
};

type JobProgress = { index: number; total: number; name: string; ok: boolean; message: string };

type Params = {
  logoWidthRatio: number;
  marginRightRatio: number;
  marginTopRatio: number;
  jpegQuality: number;
  splitMinHeight: number;
  splitSliceHeight: number;
  outDir: string;
  splitDir: string;
};

const DEFAULTS: Params = {
  logoWidthRatio: 0.25,
  marginRightRatio: 0.02,
  marginTopRatio: 0.02,
  jpegQuality: 92,
  splitMinHeight: 5000,
  splitSliceHeight: 1500,
  outDir: "成品图",
  splitDir: "详情页",
};

function fmtBytes(n: number) {
  if (!n) return "0B";
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(2)}MB`;
}

function NumberField(props: {
  label: string;
  value: number;
  unit?: string;
  min?: number;
  max?: number;
  step?: number;
  onChange: (v: number) => void;
  hint?: string;
}) {
  const { label, value, unit, min, max, step = 1, onChange, hint } = props;
  return (
    <label className="field">
      <span className="field-label">
        {label}
        {hint && <em>{hint}</em>}
      </span>
      <span className="field-input">
        <input
          type="number"
          value={value}
          min={min}
          max={max}
          step={step}
          onChange={(e) => {
            const v = Number(e.target.value);
            if (!Number.isNaN(v)) onChange(v);
          }}
        />
        {unit && <i>{unit}</i>}
      </span>
    </label>
  );
}

export default function App() {
  const [logo, setLogo] = useState<LogoInfo | null>(null);
  const [logoBusy, setLogoBusy] = useState(false);

  const [dir, setDir] = useState<string>("");
  const [items, setItems] = useState<LocalItem[]>([]);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [scanning, setScanning] = useState(false);
  const [scanProg, setScanProg] = useState<ScanProgress | null>(null);

  const [params, setParams] = useState<Params>(DEFAULTS);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<JobProgress | null>(null);
  const [logs, setLogs] = useState<JobProgress[]>([]);
  const [report, setReport] = useState<JobReport | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [appVer, setAppVer] = useState("");
  const [updState, setUpdState] = useState("");

  const logRef = useRef<HTMLDivElement | null>(null);

  // 启动时读缓存 logo
  useEffect(() => {
    invoke<LogoInfo | null>("get_cached_logo")
      .then((l) => {
        if (l) {
          setLogo(l);
          setNotice({ kind: "ok", text: `已载入上次的 Logo：${l.name}` });
        }
      })
      .catch(() => {});
    invoke<{ version: string }>("app_info")
      .then((i) => setAppVer(i.version))
      .catch(() => {});
  }, []);

  // 事件监听
  useEffect(() => {
    const un1 = listen<ScanProgress>("scan-progress", (e) => setScanProg(e.payload));
    const un2 = listen<JobProgress>("job-progress", (e) => {
      setProgress(e.payload);
      setLogs((prev) => [...prev, e.payload]);
    });
    return () => {
      un1.then((f) => f());
      un2.then((f) => f());
    };
  }, []);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [logs]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 4200);
    return () => clearTimeout(t);
  }, [notice]);

  const pickLogo = useCallback(async () => {
    try {
      const selected = await open({
        multiple: false,
        directory: false,
        title: "选择 Logo 图片",
        filters: [
          {
            name: "图片",
            extensions: ["png", "jpg", "jpeg", "jfif", "webp", "bmp", "gif", "tif", "tiff", "ico"],
          },
        ],
      });
      if (!selected || Array.isArray(selected)) return;
      setLogoBusy(true);
      const info = await invoke<LogoInfo>("set_logo", { path: selected });
      setLogo(info);
      setNotice({ kind: "ok", text: `Logo 已缓存，下次打开自动带出` });
    } catch (e) {
      setNotice({ kind: "err", text: String(e) });
    } finally {
      setLogoBusy(false);
    }
  }, []);

  const removeLogo = useCallback(async () => {
    try {
      await invoke("clear_logo");
      setLogo(null);
      setNotice({ kind: "ok", text: "已移除缓存的 Logo" });
    } catch (e) {
      setNotice({ kind: "err", text: String(e) });
    }
  }, []);

  const scanDir = useCallback(async (target: string) => {
    setScanning(true);
    setScanProg(null);
    setItems([]);
    setSkipped([]);
    setReport(null);
    setLogs([]);
    setProgress(null);
    try {
      const res = await invoke<ScanResult>("scan_folder", { dir: target });
      setDir(res.dir);
      setItems(res.items.map((i) => ({ ...i, selected: true })));
      setSkipped(res.skipped);
      if (res.items.length === 0) {
        setNotice({ kind: "err", text: "这个文件夹里没有识别到图片" });
      }
    } catch (e) {
      setNotice({ kind: "err", text: String(e) });
    } finally {
      setScanning(false);
      setScanProg(null);
    }
  }, []);

  const pickFolder = useCallback(async () => {
    try {
      const selected = await open({ multiple: false, directory: true, title: "选择图片文件夹" });
      if (!selected || Array.isArray(selected)) return;
      await scanDir(selected);
    } catch (e) {
      setNotice({ kind: "err", text: String(e) });
    }
  }, [scanDir]);

  const checkUpdate = useCallback(async (manual: boolean) => {
    if (updState) return;
    if (running) {
      if (manual) setNotice({ kind: "err", text: "正在处理图片，完成后再更新" });
      return;
    }
    try {
      setUpdState("检查中…");
      const update = await check();
      if (!update) {
        setUpdState("");
        if (manual) setNotice({ kind: "ok", text: "已经是最新版本" });
        return;
      }
      setUpdState("");
      const ok = confirm(
        `发现新版本 v${update.version}\n\n${update.body ?? ""}\n\n是否立即更新？（安装完成后自动重启）`,
      );
      if (!ok) return;
      let total = 0;
      let got = 0;
      await update.downloadAndInstall((ev) => {
        switch (ev.event) {
          case "Started":
            total = ev.data.contentLength ?? 0;
            setUpdState("下载 0%");
            break;
          case "Progress":
            got += ev.data.chunkLength;
            setUpdState(
              total ? `下载 ${Math.floor((got * 100) / total)}%` : `下载 ${(got / 1048576).toFixed(1)}MB`,
            );
            break;
          case "Finished":
            setUpdState("正在安装…");
            break;
        }
      });
      await relaunch();
    } catch (e) {
      setUpdState("");
      if (manual) setNotice({ kind: "err", text: `检查更新失败：${e}` });
    }
  }, [updState, running]);

  const run = useCallback(async () => {
    const chosen = items.filter((i) => i.selected);
    if (!chosen.length) {
      setNotice({ kind: "err", text: "先勾选要处理的图片" });
      return;
    }
    if (!logo) {
      setNotice({ kind: "err", text: "先选择 Logo" });
      return;
    }
    setRunning(true);
    setLogs([]);
    setProgress(null);
    setReport(null);
    try {
      const rep = await invoke<JobReport>("run_batch", {
        paths: chosen.map((i) => i.path),
        cfg: {
          logoWidthRatio: params.logoWidthRatio,
          marginRightRatio: params.marginRightRatio,
          marginTopRatio: params.marginTopRatio,
          longTallFactor: 3,
          minLogoWidth: 12,
          jpegQuality: params.jpegQuality,
          splitMinHeight: params.splitMinHeight,
          splitSliceHeight: params.splitSliceHeight,
          outDir: params.outDir,
          splitDir: params.splitDir,
        },
      });
      setReport(rep);
      setNotice({
        kind: rep.fail ? "err" : "ok",
        text: `处理完成：成功 ${rep.ok} 张${rep.fail ? `，失败 ${rep.fail} 张` : ""}`,
      });
    } catch (e) {
      setNotice({ kind: "err", text: String(e) });
    } finally {
      setRunning(false);
    }
  }, [items, logo, params]);

  const openOut = useCallback(async (path: string) => {
    try {
      await invoke("open_path", { path });
    } catch (e) {
      setNotice({ kind: "err", text: String(e) });
    }
  }, []);

  const selectedCount = items.filter((i) => i.selected).length;
  const tallCount = useMemo(
    () => items.filter((i) => i.selected && i.height > params.splitMinHeight).length,
    [items, params.splitMinHeight]
  );

  const toggleAll = (v: boolean) => setItems((prev) => prev.map((i) => ({ ...i, selected: v })));
  const toggleOne = (path: string) =>
    setItems((prev) => prev.map((i) => (i.path === path ? { ...i, selected: !i.selected } : i)));

  const percent = progress && progress.total ? Math.round((progress.index / progress.total) * 100) : 0;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">标</div>
          <div className="brand-text">
            <h1>上品打标</h1>
            <p>批量给图片右上角加 Logo · 超长图自动切详情页</p>
          </div>
        </div>
        <div className="topbar-right">
          <span className="chip">输出统一 JPG</span>
          <span className="chip">任意格式输入</span>
        </div>
      </header>

      <div className="layout">
        <aside className="sidebar">
          <section className="card">
            <div className="card-head">
              <h2>Logo</h2>
              <span className="sub">本机缓存</span>
            </div>

            {logo ? (
              <>
                <div className="logo-row">
                  <div className="logo-thumb checker">
                    <img src={logo.preview} alt="logo" />
                  </div>
                  <div className="logo-info">
                    <div className="logo-name" title={logo.name}>
                      {logo.name}
                    </div>
                    <div className="logo-size">
                      {logo.width} × {logo.height}
                    </div>
                    <div className="logo-state">
                      <span className="dot ok" /> 已缓存
                    </div>
                  </div>
                </div>
                <div className="row-actions">
                  <button className="btn ghost" onClick={pickLogo} disabled={logoBusy || running}>
                    {logoBusy ? "处理中…" : "更换"}
                  </button>
                  <button className="btn plain" onClick={removeLogo} disabled={running}>
                    移除
                  </button>
                </div>
              </>
            ) : (
              <button className="dropzone" onClick={pickLogo} disabled={logoBusy}>
                <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" strokeWidth="1.6">
                  <path d="M12 16V4m0 0L8 8m4-4 4 4" strokeLinecap="round" strokeLinejoin="round" />
                  <path d="M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" strokeLinecap="round" />
                </svg>
                <strong>{logoBusy ? "正在缓存…" : "点击选择 Logo 图片"}</strong>
                <span>PNG / JPG / WEBP 都行 · 透明底 PNG 效果最好</span>
              </button>
            )}
          </section>

          <section className="card">
            <div className="card-head">
              <h2>参数</h2>
              <button className="link" onClick={() => setParams(DEFAULTS)}>
                恢复默认
              </button>
            </div>

            <NumberField
              label="Logo 宽度"
              hint="占图片宽度"
              value={Math.round(params.logoWidthRatio * 100)}
              unit="%"
              min={2}
              max={80}
              onChange={(v) => setParams((p) => ({ ...p, logoWidthRatio: v / 100 }))}
            />
            <NumberField
              label="距右边缘"
              value={+(params.marginRightRatio * 100).toFixed(2)}
              unit="%"
              min={0}
              max={30}
              step={0.5}
              onChange={(v) => setParams((p) => ({ ...p, marginRightRatio: v / 100 }))}
            />
            <NumberField
              label="距顶部"
              value={+(params.marginTopRatio * 100).toFixed(2)}
              unit="%"
              min={0}
              max={30}
              step={0.5}
              onChange={(v) => setParams((p) => ({ ...p, marginTopRatio: v / 100 }))}
            />
            <NumberField
              label="JPG 质量"
              value={params.jpegQuality}
              unit="q"
              min={40}
              max={100}
              onChange={(v) => setParams((p) => ({ ...p, jpegQuality: v }))}
            />

            <button className="advanced-toggle" onClick={() => setShowAdvanced((v) => !v)}>
              <span className={`caret ${showAdvanced ? "open" : ""}`}>▸</span> 高级设置
            </button>

            {showAdvanced && (
              <div className="advanced">
                <NumberField
                  label="超高图阈值"
                  hint="超过就切片"
                  value={params.splitMinHeight}
                  unit="px"
                  min={1000}
                  max={30000}
                  step={100}
                  onChange={(v) => setParams((p) => ({ ...p, splitMinHeight: v }))}
                />
                <NumberField
                  label="切片高度"
                  value={params.splitSliceHeight}
                  unit="px"
                  min={200}
                  max={10000}
                  step={100}
                  onChange={(v) => setParams((p) => ({ ...p, splitSliceHeight: v }))}
                />
                <label className="field">
                  <span className="field-label">输出目录名</span>
                  <span className="field-input">
                    <input
                      type="text"
                      value={params.outDir}
                      onChange={(e) => setParams((p) => ({ ...p, outDir: e.target.value }))}
                    />
                  </span>
                </label>
                <label className="field">
                  <span className="field-label">详情页目录名</span>
                  <span className="field-input">
                    <input
                      type="text"
                      value={params.splitDir}
                      onChange={(e) => setParams((p) => ({ ...p, splitDir: e.target.value }))}
                    />
                  </span>
                </label>
                <p className="note">超高图的顶部留边会改用“图宽”作基准，避免长图上 Logo 掉到图中间。</p>
              </div>
            )}
          </section>

          <section className="card rules">
            <div className="card-head">
              <h2>当前规则</h2>
            </div>
            <ul>
              <li>
                Logo 宽度 = 图宽 × <b>{Math.round(params.logoWidthRatio * 100)}%</b>，高度等比缩放
              </li>
              <li>
                贴右上角，距右 <b>{+(params.marginRightRatio * 100).toFixed(1)}%</b>、距顶{" "}
                <b>{+(params.marginTopRatio * 100).toFixed(1)}%</b>
              </li>
              <li>
                高 &gt; <b>{params.splitMinHeight}</b>px 的图切成 <b>{params.splitSliceHeight}</b>px/张
              </li>
              <li>
                输出到 <code>{params.outDir}/</code> 与 <code>{params.outDir}/{params.splitDir}/</code>
              </li>
              <li>
                按处理顺序连号命名：<code>主图1.jpg</code>~<code>主图N.jpg</code>、<code>详情页1.jpg</code>~
                <code>详情页N.jpg</code>
              </li>
            </ul>
          </section>
        </aside>

        <main className="main">
          <div className="toolbar">
            <button className="btn primary" onClick={pickFolder} disabled={scanning || running}>
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8">
                <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" strokeLinejoin="round" />
              </svg>
              {dir ? "换一个文件夹" : "选择图片文件夹"}
            </button>
            <div className="path-box" title={dir}>
              {dir || "支持 jpg / jfif / png / webp / bmp / gif / tiff，按文件内容识别，不看扩展名"}
            </div>
            {items.length > 0 && !scanning && (
              <button className="btn plain" onClick={() => dir && scanDir(dir)} disabled={running}>
                重新扫描
              </button>
            )}
          </div>

          {scanning && (
            <div className="scan-banner">
              <div className="spinner" />
              <span>
                正在读取图片{scanProg ? ` ${scanProg.done}/${scanProg.total}` : ""}
                {scanProg ? ` · ${scanProg.name}` : "…"}
              </span>
            </div>
          )}

          {items.length > 0 && (
            <div className="list-head">
              <div className="list-tools">
                <label className="check">
                  <input
                    type="checkbox"
                    checked={selectedCount === items.length}
                    onChange={(e) => toggleAll(e.target.checked)}
                    disabled={running}
                  />
                  全选
                </label>
                <span className="count">
                  共 {items.length} 张 · 已选 {selectedCount}
                  {tallCount > 0 && ` · 其中 ${tallCount} 张会切片`}
                </span>
              </div>
              {skipped.length > 0 && (
                <span className="skip" title={skipped.join("\n")}>
                  跳过 {skipped.length} 个非图片文件
                </span>
              )}
            </div>
          )}

          <div className="grid-wrap">
            {items.length === 0 && !scanning && (
              <div className="empty">
                <div className="empty-icon">
                  <svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" strokeWidth="1.2">
                    <rect x="3" y="4" width="18" height="16" rx="3" />
                    <circle cx="9" cy="10" r="1.6" />
                    <path d="M4 17l5-4 4 3 3-2 4 3" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </div>
                <h3>先选一个放满商品图的文件夹</h3>
                <p>选好后会列出所有图片和缩略图，Logo 由上面那张卡片决定，处理结果写进「{params.outDir}」。</p>
              </div>
            )}

            {items.map((it) => {
              const willSplit = it.height > params.splitMinHeight;
              const slices = willSplit ? Math.ceil(it.height / params.splitSliceHeight) : 0;
              return (
                <div
                  key={it.path}
                  className={`thumb-card ${it.selected ? "" : "off"}`}
                  onClick={() => !running && toggleOne(it.path)}
                  title={it.path}
                >
                  <div className="thumb-img">
                    {it.thumb ? <img src={it.thumb} alt={it.name} loading="lazy" /> : <div className="noimg">无预览</div>}
                    <label className="thumb-check" onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        checked={it.selected}
                        onChange={() => toggleOne(it.path)}
                        disabled={running}
                      />
                    </label>
                    {willSplit && <span className="badge split">详情图 · {slices} 片</span>}
                    {it.height > it.width * 3 && !willSplit && <span className="badge tall">长图</span>}
                  </div>
                  <div className="thumb-meta">
                    <div className="thumb-name" title={it.name}>
                      {it.name}
                    </div>
                    <div className="thumb-size">
                      {it.width}×{it.height} · {it.format}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {(running || logs.length > 0 || report) && (
            <div className="console card">
              <div className="console-head">
                <h3>处理日志</h3>
                {report && (
                  <span className={`elapsed ${report.fail ? "warn" : ""}`}>
                    成功 {report.ok} · 失败 {report.fail} · 用时 {(report.elapsed_ms / 1000).toFixed(1)}s
                  </span>
                )}
              </div>
              {running && (
                <div className="progress">
                  <div className="bar">
                    <div className="fill" style={{ width: `${percent}%` }} />
                  </div>
                  <span>{percent}%</span>
                </div>
              )}
              <div className="log" ref={logRef}>
                {logs.map((l, idx) => (
                  <div key={idx} className={`log-line ${l.ok ? "ok" : "err"}`}>
                    <span className="idx">
                      {l.index}/{l.total}
                    </span>
                    <span className="nm">{l.name}</span>
                    <span className="msg">{l.message}</span>
                  </div>
                ))}
                {logs.length === 0 && <div className="log-empty">等待开始…</div>}
              </div>
              {report && (
                <div className="console-foot">
                  <div className="out-path" title={report.out_dir}>
                    输出：{report.out_dir}
                  </div>
                  <div className="row-actions">
                    <button className="btn ghost" onClick={() => openOut(report.out_dir)}>
                      打开成品图
                    </button>
                    {report.has_split && (
                      <button className="btn plain" onClick={() => openOut(report.split_dir)}>
                        打开详情页
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </main>
      </div>

      <footer className="actionbar">
        <div className="action-left">
          <span className="ver-chip">
            {appVer ? `v${appVer}` : ""}
            <button className="link-btn" onClick={() => checkUpdate(true)} disabled={!!updState}>
              {updState || "检查更新"}
            </button>
          </span>
          {!logo && <span className="warn-text">① 还没有 Logo</span>}
          {logo && !items.length && <span className="dim">② 选一个图片文件夹</span>}
          {logo && items.length > 0 && !running && (
            <span className="dim">
              将处理 <b>{selectedCount}</b> 张{tallCount > 0 ? `（${tallCount} 张会切详情页）` : ""}
            </span>
          )}
        </div>
        <button className="btn primary big" onClick={run} disabled={running || !logo || selectedCount === 0}>
          {running ? "处理中…" : "开始处理"}
        </button>
      </footer>

      {notice && <div className={`toast ${notice.kind}`}>{notice.text}</div>}
    </div>
  );
}
