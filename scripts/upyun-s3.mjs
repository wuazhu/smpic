// 又拍云 S3 兼容 API 的极简客户端（AWS Signature V4，零依赖）
//
// 用法：
//   node scripts/upyun-s3.mjs whoami                 # 列出存储空间，用于验证凭据
//   node scripts/upyun-s3.mjs put <本地文件> <key>    # 上传
//   node scripts/upyun-s3.mjs get <key>              # 下载到标准输出
//   node scripts/upyun-s3.mjs del <key>              # 删除
//
// 环境变量：
//   UPYUN_BUCKET          服务名（必填）
//   UPYUN_S3_ACCESS_KEY   AccessKey（必填）
//   UPYUN_S3_SECRET_KEY   SecretAccessKey（必填）
//   UPYUN_S3_REGION       默认 us-east-1（又拍云不区分区域）
import crypto from "node:crypto";
import fs from "node:fs";

const HOST = "s3.api.upyun.com";
const REGION = (process.env.UPYUN_S3_REGION || "us-east-1").trim();
const AK = (process.env.UPYUN_S3_ACCESS_KEY || "").trim();
const SK = (process.env.UPYUN_S3_SECRET_KEY || "").trim();
const BUCKET = (process.env.UPYUN_BUCKET || "").trim();

const sha256 = (d) => crypto.createHash("sha256").update(d).digest("hex");
const hmac = (k, d) => crypto.createHmac("sha256", k).update(d).digest();
// AWS 要求的 URI 编码：除了 A-Za-z0-9-_.~ 之外全部编码
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

/** 生成 SigV4 请求头 */
function sign({ method, canonicalUri, payloadHash, extraHeaders = {} }) {
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);

  const headers = {
    host: HOST,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    ...extraHeaders,
  };
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${headers[n]}\n`).join("");
  const signedHeaders = names.join(";");

  const canonicalRequest = [
    method,
    canonicalUri,
    "",
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${REGION}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonicalRequest)].join("\n");

  const kDate = hmac("AWS4" + SK, dateStamp);
  const kRegion = hmac(kDate, REGION);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = crypto.createHmac("sha256", kSigning).update(stringToSign).digest("hex");

  return {
    ...headers,
    Authorization:
      `AWS4-HMAC-SHA256 Credential=${AK}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function send(method, key, body, cacheControl) {
  const canonicalUri = "/" + [BUCKET, ...(key ? key.split("/") : [])].map(enc).join("/");
  const payloadHash = sha256(body ?? "");

  // 又拍云在请求过于集中时会返回 503 SlowDown，这里做几次退避重试
  let last = { status: 0, ok: false, text: "" };
  for (let attempt = 1; attempt <= 4; attempt++) {
    const headers = sign({ method, canonicalUri, payloadHash });
    // fetch 会自带 Host，不能手动设置
    delete headers.host;
    // Cache-Control 不是 x-amz-* 头，可以不参与签名
    if (cacheControl) headers["cache-control"] = cacheControl;
    try {
      const res = await fetch(`https://${HOST}${canonicalUri}`, { method, headers, body });
      const text = await res.text();
      last = { status: res.status, ok: res.ok, text };
      if (res.status < 500 && res.status !== 429) return last;
    } catch (e) {
      last = { status: 0, ok: false, text: String(e) };
    }
    if (attempt < 4) {
      const wait = attempt * 3000;
      console.log(`  ${method} ${key}: 第 ${attempt} 次失败（${last.status}），${wait / 1000}s 后重试`);
      await sleep(wait);
    }
  }
  return last;
}

function needBucket() {
  if (!AK || !SK) {
    console.error("缺少 UPYUN_S3_ACCESS_KEY / UPYUN_S3_SECRET_KEY 环境变量");
    process.exit(1);
  }
  if (!BUCKET) {
    console.error("缺少 UPYUN_BUCKET 环境变量（服务名）");
    process.exit(1);
  }
}

const [cmd, arg1, arg2] = process.argv.slice(2);

switch (cmd) {
  case "whoami": {
    // 服务级请求 GET /，用来验证密钥是否有效
    const canonicalUri = "/";
    const payloadHash = sha256("");
    const headers = sign({ method: "GET", canonicalUri, payloadHash });
    delete headers.host;
    const res = await fetch(`https://${HOST}/`, { method: "GET", headers });
    const text = await res.text();
    console.log(`GET / -> HTTP ${res.status}`);
    console.log(text.replace(/\s+/g, " ").slice(0, 500));
    process.exit(res.ok ? 0 : 1);
  }
  case "put": {
    needBucket();
    if (!arg1 || !arg2) {
      console.error("用法: put <本地文件> <key>");
      process.exit(1);
    }
    const body = fs.readFileSync(arg1);
    const r = await send("PUT", arg2, body, process.argv[5]);
    console.log(`PUT ${arg2} (${body.length} 字节) -> HTTP ${r.status}`);
    if (!r.ok) console.error(r.text.slice(0, 500));
    process.exit(r.ok ? 0 : 1);
  }
  case "get": {
    needBucket();
    const r = await send("GET", arg1);
    if (!r.ok) {
      console.error(`GET ${arg1} -> HTTP ${r.status}\n${r.text.slice(0, 500)}`);
      process.exit(1);
    }
    process.stdout.write(r.text);
    break;
  }
  case "del": {
    needBucket();
    const r = await send("DELETE", arg1);
    console.log(`DELETE ${arg1} -> HTTP ${r.status}`);
    process.exit(r.ok || r.status === 404 ? 0 : 1);
  }
  default:
    console.error("用法: node scripts/upyun-s3.mjs whoami|put|get|del ...");
    process.exit(1);
}
