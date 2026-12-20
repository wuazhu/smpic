//! 图片处理核心：解码 / 识别 / 缩放 logo / 叠加 / 切片

use std::io::Cursor;
use std::path::Path;

use image::imageops::FilterType;
use image::metadata::Orientation;
use image::{DynamicImage, GenericImageView, ImageDecoder, ImageFormat, ImageReader, RgbaImage};

#[derive(Clone, Debug)]
pub struct Cfg {
    pub logo_width_ratio: f32,   // logo 宽度占比，默认 0.25
    pub margin_right_ratio: f32, // 距右边缘占比，默认 0.02
    pub margin_top_ratio: f32,   // 距上边缘占比，默认 0.02
    pub long_tall_factor: f32,   // 高 > 宽×3 视为超长图，顶部留边改用宽度基准
    pub min_logo_width: u32,     // logo 最小宽度
    pub jpeg_quality: u8,        // 输出 jpg 质量
    pub split_min_height: u32,   // 高度超过该值才切片
    pub split_slice_height: u32, // 切片高度
}

#[derive(Clone, Debug)]
pub struct Probe {
    pub format: String,
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Debug)]
pub struct Place {
    pub left: i64,
    pub top: i64,
    pub logo_w: u32,
    pub logo_h: u32,
    pub long_tall: bool,
}

fn apply_orientation(img: DynamicImage, o: Orientation) -> DynamicImage {
    match o {
        Orientation::NoTransforms => img,
        Orientation::Rotate90 => img.rotate90(),
        Orientation::Rotate180 => img.rotate180(),
        Orientation::Rotate270 => img.rotate270(),
        Orientation::FlipHorizontal => img.fliph(),
        Orientation::FlipVertical => img.flipv(),
        Orientation::Rotate90FlipH => img.rotate90().fliph(),
        Orientation::Rotate270FlipH => img.rotate270().fliph(),
    }
}

fn is_quarter_turn(o: Orientation) -> bool {
    matches!(
        o,
        Orientation::Rotate90 | Orientation::Rotate270 | Orientation::Rotate90FlipH | Orientation::Rotate270FlipH
    )
}

/// 只读文件头：拿到真实格式（不看扩展名）和摆正后的宽高，不解码像素
pub fn probe(path: &Path) -> Result<Probe, String> {
    let reader = ImageReader::open(path)
        .map_err(|e| format!("打不开文件: {e}"))?
        .with_guessed_format()
        .map_err(|e| format!("无法识别格式: {e}"))?;

    let fmt = reader.format().ok_or_else(|| "无法识别图片格式".to_string())?;

    let mut decoder = reader
        .into_decoder()
        .map_err(|e| format!("无法解码文件头: {e}"))?;

    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let (mut w, mut h) = decoder.dimensions();
    if is_quarter_turn(orientation) {
        std::mem::swap(&mut w, &mut h);
    }
    if w == 0 || h == 0 {
        return Err("图片尺寸为 0".into());
    }

    Ok(Probe {
        format: format_name(fmt),
        width: w,
        height: h,
    })
}

fn format_name(f: ImageFormat) -> String {
    match f {
        ImageFormat::Jpeg => "jpeg".into(),
        ImageFormat::Png => "png".into(),
        ImageFormat::WebP => "webp".into(),
        ImageFormat::Gif => "gif".into(),
        ImageFormat::Bmp => "bmp".into(),
        ImageFormat::Tiff => "tiff".into(),
        ImageFormat::Ico => "ico".into(),
        ImageFormat::Avif => "avif".into(),
        other => format!("{:?}", other).to_lowercase(),
    }
}

/// 完整解码（按 EXIF 摆正）
pub fn decode(path: &Path) -> Result<DynamicImage, String> {
    let reader = ImageReader::open(path)
        .map_err(|e| format!("打不开文件: {e}"))?
        .with_guessed_format()
        .map_err(|e| format!("无法识别格式: {e}"))?;

    let mut decoder = reader
        .into_decoder()
        .map_err(|e| format!("解码失败: {e}"))?;
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let img = DynamicImage::from_decoder(decoder).map_err(|e| format!("解码失败: {e}"))?;
    Ok(apply_orientation(img, orientation))
}

/// 计算 logo 尺寸和在图上的位置
pub fn plan(width: u32, height: u32, logo_w: u32, logo_h: u32, cfg: &Cfg) -> Place {
    let ratio = if logo_w == 0 {
        1.0
    } else {
        logo_h as f32 / logo_w as f32
    };

    let mut lw = (width as f32 * cfg.logo_width_ratio).round() as u32;
    lw = lw.max(cfg.min_logo_width.max(1)).min(width.max(1));
    let lh = ((lw as f32 * ratio).round() as u32).max(1);

    let long_tall = (height as f32) > (width as f32) * cfg.long_tall_factor;
    let base = if long_tall { width } else { height };

    let margin_right = (width as f32 * cfg.margin_right_ratio).round() as i64;
    let margin_top = (base as f32 * cfg.margin_top_ratio).round() as i64;

    let mut left = width as i64 - lw as i64 - margin_right;
    if left < 0 {
        left = 0;
    }
    let mut top = margin_top;
    if top + lh as i64 > height as i64 {
        top = (height as i64 - lh as i64).max(0);
    }

    Place {
        left,
        top,
        logo_w: lw,
        logo_h: lh,
        long_tall,
    }
}

/// 把 alpha 压到白底上（JPG 不支持透明）
fn flatten_to_white(img: &mut RgbaImage) {
    for p in img.pixels_mut() {
        let a = p[3] as u32;
        if a < 255 {
            for i in 0..3 {
                p[i] = ((p[i] as u32 * a + 255 * (255 - a) + 127) / 255) as u8;
            }
            p[3] = 255;
        }
    }
}

/// 合成：底图压白底 + 右上角叠加 logo
pub fn compose(base: &DynamicImage, logo: &DynamicImage, place: &Place) -> RgbaImage {
    let mut canvas = base.to_rgba8();
    flatten_to_white(&mut canvas);

    let logo_rgba = logo.to_rgba8();
    let small = image::imageops::resize(
        &logo_rgba,
        place.logo_w.max(1),
        place.logo_h.max(1),
        FilterType::Lanczos3,
    );
    image::imageops::overlay(&mut canvas, &small, place.left, place.top);
    canvas
}

/// 存 jpg，返回文件字节数
pub fn save_jpeg(img: &RgbaImage, path: &Path, quality: u8) -> Result<u64, String> {
    let rgb = DynamicImage::ImageRgba8(img.clone()).to_rgb8();
    let mut buf: Vec<u8> = Vec::new();
    let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, quality.clamp(40, 100));
    enc.encode_image(&rgb).map_err(|e| format!("编码失败: {e}"))?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    std::fs::write(path, &buf).map_err(|e| format!("写文件失败: {e}"))?;
    Ok(buf.len() as u64)
}

/// 按 slice_h 高度切片保存，返回 (片数, 最后一片高度, 总字节)
pub fn slice_and_save(
    canvas: &RgbaImage,
    dir: &Path,
    start_index: u32,
    slice_h: u32,
    quality: u8,
) -> Result<(u32, u32, u64), String> {
    let (w, h) = canvas.dimensions();
    let slice_h = slice_h.max(1);
    let count = (h + slice_h - 1) / slice_h;
    std::fs::create_dir_all(dir).map_err(|e| format!("创建目录失败: {e}"))?;

    let mut total = 0u64;
    let mut last_h = 0u32;

    for i in 0..count {
        let top = i * slice_h;
        let sh = slice_h.min(h - top);
        let part = image::imageops::crop_imm(canvas, 0, top, w, sh).to_image();
        let path = dir.join(format!("详情页{}{}", start_index + i, ".jpg"));
        total += save_jpeg(&part, &path, quality)?;
        last_h = sh;
    }

    Ok((count, last_h, total))
}

/// 生成预览用 data URL（png，保留透明度）
pub fn png_data_url(img: &DynamicImage, max_w: u32) -> Result<String, String> {
    use base64::Engine;
    let (w, h) = img.dimensions();
    let scale = (max_w as f32 / w as f32).min(1.0);
    let nw = ((w as f32 * scale).round() as u32).max(1);
    let nh = ((h as f32 * scale).round() as u32).max(1);
    let small = if scale < 1.0 {
        img.resize_exact(nw, nh, FilterType::Lanczos3)
    } else {
        img.clone()
    };

    let mut buf = Cursor::new(Vec::new());
    small
        .write_to(&mut buf, ImageFormat::Png)
        .map_err(|e| format!("生成预览失败: {e}"))?;
    Ok(format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(buf.get_ref())
    ))
}

/// 生成列表缩略图 data URL（jpg，白底）
pub fn thumb_data_url(img: &DynamicImage, max_w: u32) -> Result<String, String> {
    use base64::Engine;
    let (w, h) = img.dimensions();
    let scale = (max_w as f32 / w as f32).min(1.0);
    let nw = ((w as f32 * scale).round() as u32).max(1);
    let nh = ((h as f32 * scale).round() as u32).max(1);

    let mut rgba = img.to_rgba8();
    flatten_to_white(&mut rgba);
    let resized = image::imageops::resize(&rgba, nw, nh, FilterType::Triangle);
    let rgb = DynamicImage::ImageRgba8(resized).to_rgb8();

    let mut buf: Vec<u8> = Vec::new();
    let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, 78);
    enc.encode_image(&rgb).map_err(|e| format!("生成缩略图失败: {e}"))?;
    Ok(format!(
        "data:image/jpeg;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(&buf)
    ))
}
