# 上品打标（pic-logo）

给商品图批量打右上角 Logo，超长图自动切详情页的桌面工具。Tauri 2 + React + TypeScript。

## 功能

- Logo 上传后缓存在本机（`%APPDATA%/com.tang.piclogo/logo_cache`），下次打开自动带出
- 文件夹内图片按**内容**识别格式（jpg / jfif / png / webp / gif / bmp / tiff / ico 都行），统一输出 JPG
- Logo 贴在右上角：宽 = 图宽 25%，高等比缩放，距右 2%、距顶 2%
- 高度 > 5000px 的长图按 1500px/张切片，输出到 `成品图/详情页/`
- 命名按处理顺序连号：`主图1.jpg`、`详情页1.jpg`；文件排序是自然序（1 < 2 < 10）

## 开发

```bash
npm install
npm run tauri dev
```

## 发版

一条命令搞定改号、提交、打 tag、推送：

```bash
npm run release -- 0.1.1
```

等价于手动 `git tag v0.1.1 && git push origin v0.1.1`。推送后 GitHub Actions 自动构建、签名、发 Release 并同步到又拍云。

## 需要配置的 GitHub Secrets

到仓库 `Settings → Secrets and variables → Actions` 添加：

| Secret | 说明 |
| --- | --- |
| `TAURI_SIGNING_PRIVATE_KEY` | 更新包签名私钥（和河马混合器共用同一对） |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 私钥密码 |
| `UPYUN_BUCKET` | 又拍云服务名，这里填 `tauri-release` |
| `UPYUN_S3_ACCESS_KEY` | 又拍云 S3 的 AccessKey |
| `UPYUN_S3_SECRET_KEY` | 又拍云 S3 的 SecretKey |
| `UPYUN_OPERATOR` / `UPYUN_PASSWORD` | 又拍云表单 API 账号（当前流程未使用，备着） |

Secrets 是仓库级配置，新建仓库要重新填一遍；也可以用组织级 Secrets 共享给多个项目。

## 存储桶结构（一个桶放多个项目）

桶：`tauri-release`，项目按目录隔离，本项目的目录是 `smpic`：

```
tauri-release/
├── smpic/
│   ├── latest.json                                  # 自动更新清单（app 从这里读）
│   ├── license.json                                 # 仓库根有 license.json 时自动上传
│   └── releases/
│       └── v0.1.1/
│           └── PicLogo_0.1.1_x64-setup.exe
└── BBB/                                             # 以后加项目，建一个同名目录即可
    └── ...
```

app 内的更新地址在 `src-tauri/tauri.conf.json` 的 `plugins.updater.endpoints`：

```json
"endpoints": ["http://tauri-release.test.upcdn.net/smpic/latest.json"]
```

新增项目 BBB 时，复制 `.github/workflows/release.yml`，把 `CDN_PREFIX` 改成 `BBB`，endpoints 改成 `.../BBB/latest.json`，其余不用动。

## 关于共用同一份签名密钥

可以共用。更新包的签名只和 `tauri.conf.json` 里的 `plugins.updater.pubkey` 校验，跟项目名、identifier 无关，所以同私钥签出来的包，只要目标 app 配了对应公钥就能验过。

代价是风险边界合并：私钥一旦泄露，所有共用它的 app 都会受影响；另外拿到 `latest.json` 写权限的人，理论上可以把 A 项目的包装到 B 项目里（版本号更高的前提下）。介意的话就 `npm run tauri signer generate` 单独生成一对，换掉 `pubkey`。

## 目录说明

- `src-tauri/src/watermark.rs`：解码、识别、缩放、叠加、切片
- `src-tauri/src/commands.rs`：Logo 缓存、扫描、批量处理、自然排序
- `src/App.tsx`：界面
- `scripts/upyun-s3.mjs`：又拍云 S3 极简客户端（零依赖，SigV4）
- `scripts/set-version.mjs` / `release.mjs` / `tag.mjs`：发版辅助
