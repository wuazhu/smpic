//! Tauri 命令：logo 缓存、目录扫描、批量处理

use std::path::PathBuf;
use std::time::Instant;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::watermark::{self, Cfg};

const LOGO_BIN: &str = "logo_source.img";
const LOGO_META: &str = "logo_meta.json";

// ============ logo 缓存 ============

#[derive(Serialize, Deserialize, Clone)]
struct LogoMeta {
    name: String,
    width: u32,
    height: u32,
}

#[derive(Serialize, Clone)]
pub struct LogoInfo {
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub preview: String,
}

fn logo_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("拿不到应用数据目录: {e}"))?
        .join("logo_cache");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建缓存目录失败: {e}"))?;
    Ok(dir)
}

fn cached_logo_path(app: &AppHandle) -> Option<(PathBuf, LogoMeta)> {
    let dir = logo_dir(app).ok()?;
    let bin = dir.join(LOGO_BIN);
    if !bin.exists() {
        return None;
    }
    let text = std::fs::read_to_string(dir.join(LOGO_META)).ok()?;
    let meta: LogoMeta = serde_json::from_str(&text).ok()?;
    Some((bin, meta))
}

/// 启动时读取上次缓存的 logo
#[tauri::command]
pub async fn get_cached_logo(app: AppHandle) -> Result<Option<LogoInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<Option<LogoInfo>, String> {
        let Some((bin, meta)) = cached_logo_path(&app) else {
            return Ok(None);
        };
        let img = match watermark::decode(&bin) {
            Ok(i) => i,
            Err(_) => return Ok(None),
        };
        let preview = watermark::png_data_url(&img, 520)?;
        Ok(Some(LogoInfo {
            name: meta.name,
            width: meta.width,
            height: meta.height,
            preview,
        }))
    })
    .await
    .map_err(|e| format!("读取缓存失败: {e}"))?
}

/// 选择/更换 logo：校验后复制进应用数据目录，下次启动直接复用
#[tauri::command]
pub async fn set_logo(app: AppHandle, path: String) -> Result<LogoInfo, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<LogoInfo, String> {
        let src = PathBuf::from(&path);
        if !src.is_file() {
            return Err("这个文件不存在".into());
        }
        let img = watermark::decode(&src).map_err(|e| format!("这个文件不是可用图片：{e}"))?;
        let (w, h) = (img.width(), img.height());

        let dir = logo_dir(&app)?;
        std::fs::copy(&src, dir.join(LOGO_BIN)).map_err(|e| format!("缓存 logo 失败: {e}"))?;

        let name = src
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "logo".into());
        let meta = LogoMeta {
            name: name.clone(),
            width: w,
            height: h,
        };
        std::fs::write(
            dir.join(LOGO_META),
            serde_json::to_string_pretty(&meta).unwrap_or_default(),
        )
        .map_err(|e| format!("写入缓存信息失败: {e}"))?;

        let preview = watermark::png_data_url(&img, 520)?;
        Ok(LogoInfo {
            name,
            width: w,
            height: h,
            preview,
        })
    })
    .await
    .map_err(|e| format!("缓存 logo 失败: {e}"))?
}

#[tauri::command]
pub async fn clear_logo(app: AppHandle) -> Result<(), String> {
    let dir = logo_dir(&app)?;
    let _ = std::fs::remove_file(dir.join(LOGO_BIN));
    let _ = std::fs::remove_file(dir.join(LOGO_META));
    Ok(())
}

// ============ 扫描目录 ============

/// 自然排序：文件名里的数字按数值比较，避免 1,10,2 这种错位
fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;

    fn chunks(s: &str) -> Vec<(bool, String)> {
        let mut out: Vec<(bool, String)> = Vec::new();
        let mut cur = String::new();
        let mut cur_digit = false;
        for c in s.chars() {
            let d = c.is_ascii_digit();
            if cur.is_empty() {
                cur_digit = d;
                cur.push(c);
            } else if d == cur_digit {
                cur.push(c);
            } else {
                out.push((cur_digit, std::mem::take(&mut cur)));
                cur_digit = d;
                cur.push(c);
            }
        }
        if !cur.is_empty() {
            out.push((cur_digit, cur));
        }
        out
    }

    let la = a.to_lowercase();
    let lb = b.to_lowercase();
    let ca = chunks(&la);
    let cb = chunks(&lb);

    for (x, y) in ca.iter().zip(cb.iter()) {
        let ord = match (x.0, y.0) {
            (true, true) => {
                let nx: u128 = x.1.parse().unwrap_or(0);
                let ny: u128 = y.1.parse().unwrap_or(0);
                nx.cmp(&ny)
            }
            _ => x.1.cmp(&y.1),
        };
        if ord != Ordering::Equal {
            return ord;
        }
    }
    ca.len().cmp(&cb.len())
}


#[derive(Serialize, Clone)]
pub struct ScanItem {
    pub path: String,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub format: String,
    pub thumb: String,
}

#[derive(Serialize, Clone)]
pub struct ScanResult {
    pub dir: String,
    pub items: Vec<ScanItem>,
    pub skipped: Vec<String>,
}

#[derive(Serialize, Clone)]
struct ScanProgress {
    done: usize,
    total: usize,
    name: String,
}

/// 扫描文件夹：按内容识别图片（不看扩展名），同时生成缩略图
#[tauri::command]
pub async fn scan_folder(app: AppHandle, dir: String) -> Result<ScanResult, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<ScanResult, String> {
        let root = PathBuf::from(&dir);
        if !root.is_dir() {
            return Err("这个文件夹不存在".into());
        }

        let mut files: Vec<PathBuf> = Vec::new();
        let entries = std::fs::read_dir(&root).map_err(|e| format!("读不了文件夹: {e}"))?;
        for ent in entries.flatten() {
            let p = ent.path();
            if !p.is_file() {
                continue;
            }
            let name = p.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
            if name.starts_with('.') {
                continue;
            }
            files.push(p);
        }
        files.sort_by(|a, b| {
            let na = a
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default();
            let nb = b
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default();
            natural_cmp(&na, &nb)
        });

        let total = files.len();
        let mut items = Vec::new();
        let mut skipped = Vec::new();

        for (i, p) in files.iter().enumerate() {
            let name = p.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();

            let _ = app.emit(
                "scan-progress",
                ScanProgress {
                    done: i + 1,
                    total,
                    name: name.clone(),
                },
            );

            match watermark::probe(p) {
                Ok(info) => {
                    let thumb = match watermark::decode(p) {
                        Ok(img) => watermark::thumb_data_url(&img, 360).unwrap_or_default(),
                        Err(_) => String::new(),
                    };
                    items.push(ScanItem {
                        path: p.display().to_string(),
                        name,
                        width: info.width,
                        height: info.height,
                        format: info.format,
                        thumb,
                    });
                }
                Err(_) => skipped.push(name),
            }
        }

        Ok(ScanResult {
            dir: root.display().to_string(),
            items,
            skipped,
        })
    })
    .await
    .map_err(|e| format!("扫描失败: {e}"))?
}

// ============ 批量处理 ============

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct JobCfg {
    pub logo_width_ratio: f32,
    pub margin_right_ratio: f32,
    pub margin_top_ratio: f32,
    pub long_tall_factor: f32,
    pub min_logo_width: u32,
    pub jpeg_quality: u8,
    pub split_min_height: u32,
    pub split_slice_height: u32,
    pub out_dir: String,
    pub split_dir: String,
}

impl JobCfg {
    fn to_core(&self) -> Cfg {
        Cfg {
            logo_width_ratio: self.logo_width_ratio,
            margin_right_ratio: self.margin_right_ratio,
            margin_top_ratio: self.margin_top_ratio,
            long_tall_factor: self.long_tall_factor,
            min_logo_width: self.min_logo_width,
            jpeg_quality: self.jpeg_quality,
            split_min_height: self.split_min_height,
            split_slice_height: self.split_slice_height,
        }
    }
}

#[derive(Serialize, Clone)]
pub struct ItemResult {
    pub name: String,
    pub ok: bool,
    pub kind: String,
    pub width: u32,
    pub height: u32,
    pub logo_w: u32,
    pub logo_h: u32,
    pub left: i64,
    pub top: i64,
    pub long_tall: bool,
    pub outputs: Vec<String>,
    pub bytes: u64,
    pub error: Option<String>,
    pub ms: u64,
}

#[derive(Serialize, Clone)]
pub struct JobReport {
    pub ok: u32,
    pub fail: u32,
    pub out_dir: String,
    pub split_dir: String,
    pub has_split: bool,
    pub elapsed_ms: u64,
    pub results: Vec<ItemResult>,
}

#[derive(Serialize, Clone)]
struct JobProgress {
    index: usize,
    total: usize,
    name: String,
    ok: bool,
    message: String,
}

/// 批量处理
#[tauri::command]
pub async fn run_batch(
    app: AppHandle,
    paths: Vec<String>,
    cfg: JobCfg,
) -> Result<JobReport, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<JobReport, String> {
        let started = Instant::now();

        let Some((logo_path, _meta)) = cached_logo_path(&app) else {
            return Err("还没有选择 logo".into());
        };
        let logo = watermark::decode(&logo_path).map_err(|e| format!("读取 logo 失败: {e}"))?;
        let (logo_w, logo_h) = (logo.width(), logo.height());
        let core = cfg.to_core();

        if paths.is_empty() {
            return Err("没有要处理的图片".into());
        }

        // 输出根目录 = 第一张图所在文件夹 / out_dir
        let first_parent = PathBuf::from(&paths[0])
            .parent()
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| PathBuf::from("."));
        let out_root = first_parent.join(if cfg.out_dir.trim().is_empty() {
            "成品图".to_string()
        } else {
            cfg.out_dir.trim().to_string()
        });
        std::fs::create_dir_all(&out_root).map_err(|e| format!("创建输出目录失败: {e}"))?;
        let split_dir_name = if cfg.split_dir.trim().is_empty() {
            "详情页".to_string()
        } else {
            cfg.split_dir.trim().to_string()
        };
        let split_root = out_root.join(&split_dir_name);

        let total = paths.len();
        let mut split_next: u32 = 1;
        let mut main_next: u32 = 1;
        let mut results = Vec::with_capacity(total);
        let mut ok_count = 0u32;
        let mut fail_count = 0u32;
        let mut has_split = false;

        for (i, p) in paths.iter().enumerate() {
            let path = PathBuf::from(p);
            let name = path
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| p.clone());
            let t0 = Instant::now();

            let outcome = (|| -> Result<ItemResult, String> {
                let img = watermark::decode(&path)?;
                let (w, h) = (img.width(), img.height());
                let place = watermark::plan(w, h, logo_w, logo_h, &core);
                let canvas = watermark::compose(&img, &logo, &place);

                if h > core.split_min_height {
                    let start = split_next;
                    let (count, last_h, bytes) = watermark::slice_and_save(
                        &canvas,
                        &split_root,
                        start,
                        core.split_slice_height,
                        core.jpeg_quality,
                    )?;
                    split_next += count;
                    let _ = last_h;
                    let outputs = (0..count)
                        .map(|k| format!("详情页{}{}", start + k, ".jpg"))
                        .collect::<Vec<_>>();
                    Ok(ItemResult {
                        name: name.clone(),
                        ok: true,
                        kind: "split".into(),
                        width: w,
                        height: h,
                        logo_w: place.logo_w,
                        logo_h: place.logo_h,
                        left: place.left,
                        top: place.top,
                        long_tall: place.long_tall,
                        bytes,
                        error: None,
                        ms: t0.elapsed().as_millis() as u64,
                        outputs,
                    })
                } else {
                    // 主图按处理顺序连号命名：主图1.jpg、主图2.jpg ...
                    let out_name = format!("主图{}", main_next);
                    main_next += 1;
                    let dest = out_root.join(format!("{out_name}.jpg"));
                    let bytes = watermark::save_jpeg(&canvas, &dest, core.jpeg_quality)?;
                    Ok(ItemResult {
                        name: name.clone(),
                        ok: true,
                        kind: "single".into(),
                        width: w,
                        height: h,
                        logo_w: place.logo_w,
                        logo_h: place.logo_h,
                        left: place.left,
                        top: place.top,
                        long_tall: place.long_tall,
                        bytes,
                        error: None,
                        ms: t0.elapsed().as_millis() as u64,
                        outputs: vec![format!("{out_name}.jpg")],
                    })
                }
            })();

            let result = match outcome {
                Ok(r) => {
                    ok_count += 1;
                    if r.kind == "split" {
                        has_split = true;
                    }
                    r
                }
                Err(e) => {
                    fail_count += 1;
                    ItemResult {
                        name: name.clone(),
                        ok: false,
                        kind: "error".into(),
                        width: 0,
                        height: 0,
                        logo_w: 0,
                        logo_h: 0,
                        left: 0,
                        top: 0,
                        long_tall: false,
                        outputs: vec![],
                        bytes: 0,
                        error: Some(e.clone()),
                        ms: t0.elapsed().as_millis() as u64,
                    }
                }
            };

            let message = if result.ok {
                if result.kind == "split" {
                    format!(
                        "{}x{} → 切成 {} 张（{}）",
                        result.width,
                        result.height,
                        result.outputs.len(),
                        result.outputs.first().cloned().unwrap_or_default()
                    )
                } else {
                    format!(
                        "{}x{} → {} · logo {}x{} @ ({},{})",
                        result.width,
                        result.height,
                        result.outputs.join(", "),
                        result.logo_w,
                        result.logo_h,
                        result.left,
                        result.top
                    )
                }
            } else {
                result.error.clone().unwrap_or_else(|| "处理失败".into())
            };

            let _ = app.emit(
                "job-progress",
                JobProgress {
                    index: i + 1,
                    total,
                    name: name.clone(),
                    ok: result.ok,
                    message,
                },
            );

            results.push(result);
        }

        Ok(JobReport {
            ok: ok_count,
            fail: fail_count,
            out_dir: out_root.display().to_string(),
            split_dir: split_root.display().to_string(),
            has_split,
            elapsed_ms: started.elapsed().as_millis() as u64,
            results,
        })
    })
    .await
    .map_err(|e| format!("处理失败: {e}"))?
}

// ============ 杂项 ============

#[tauri::command]
pub fn open_path(app: AppHandle, path: String) -> Result<(), String> {
    let _ = app;
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(&path)
            .spawn()
            .map_err(|e| format!("打开失败: {e}"))?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&path)
            .spawn()
            .map_err(|e| format!("打开失败: {e}"))?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&path)
            .spawn()
            .map_err(|e| format!("打开失败: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
pub fn app_info(app: AppHandle) -> Result<serde_json::Value, String> {
    let dir = logo_dir(&app)?;
    Ok(serde_json::json!({
        "version": env!("CARGO_PKG_VERSION"),
        "cacheDir": dir.display().to_string(),
    }))
}

#[cfg(test)]
mod tests {
    use super::natural_cmp;

    #[test]
    fn natural_order_puts_1_2_10_in_right_order() {
        let mut v = vec!["10.jfif", "2.jfif", "zt.jpg", "1.jfif", "3.jfif"];
        v.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(v, vec!["1.jfif", "2.jfif", "3.jfif", "10.jfif", "zt.jpg"]);
    }

    #[test]
    fn natural_order_handles_chinese_prefix() {
        let mut v = vec!["商品10.jpg", "商品2.jpg", "商品1.jpg"];
        v.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(v, vec!["商品1.jpg", "商品2.jpg", "商品10.jpg"]);
    }
}

