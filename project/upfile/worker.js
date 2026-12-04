/**
 * Cloudflare Worker API cho dự án XFILE (Lưu trữ file trên Cloudflare R2)
 * Hỗ trợ:
 *  - GET  /?action=list : Lấy danh sách file trong R2 Bucket kèm Presigned Download URL
 *  - POST { action: "get_upload_url", name, type } : Tạo Presigned PUT URL để upload thẳng từ trình duyệt lên R2 (tối đa 5GB/file)
 *  - POST { action: "delete", fileId } : Xóa file khỏi R2 Bucket
 *
 * Biến môi trường cần cấu hình trên Cloudflare Worker:
 *  - BUCKET (R2 Bucket Binding)
 *  - R2_ACCOUNT_ID (Text)
 *  - R2_BUCKET_NAME (Text)
 *  - R2_ACCESS_KEY_ID (Text / Secret)
 *  - R2_SECRET_ACCESS_KEY (Secret)
 *  - ALLOWED_ORIGIN (Tùy chọn, mặc định "*")
 */

export default {
  async fetch(request, env) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Upload-Pin",
      "Access-Control-Max-Age": "86400",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    try {
      const url = new URL(request.url);

      if (request.method === "GET") {
        const action = url.searchParams.get("action") || "list";
        if (action === "list") {
          const files = await listFiles(env);
          return jsonResponse({ status: "success", data: files }, 200, corsHeaders);
        }
        return jsonResponse({ status: "error", message: "Action không hợp lệ" }, 400, corsHeaders);
      }

      if (request.method === "POST") {
        const body = await request.json();
        const action = body.action;

        // Nếu Worker có cấu hình UPLOAD_PIN, bắt buộc kiểm tra mã PIN cho upload & delete
        if (env.UPLOAD_PIN && (action === "get_upload_url" || action === "delete")) {
          const clientPin = request.headers.get("X-Upload-Pin") || body.pin || "";
          if (clientPin !== env.UPLOAD_PIN) {
            return jsonResponse(
              { status: "error", code: "REQUIRE_PIN", message: "Mã PIN không đúng hoặc chưa nhập mã PIN" },
              401,
              corsHeaders
            );
          }
        }

        if (action === "get_upload_url") {
          if (!body.name) {
            return jsonResponse({ status: "error", message: "Thiếu tên file" }, 400, corsHeaders);
          }
          if (body.size && Number(body.size) > 5 * 1024 * 1024 * 1024) {
            return jsonResponse({ status: "error", message: "File vượt quá giới hạn 5GB" }, 400, corsHeaders);
          }
          const safeName = String(body.name).replace(/[\\/:*?"<>|]/g, "_").trim();
          const key = `${Date.now()}__${safeName}`;
          const uploadUrl = await createPresignedUrl(env, "PUT", key, 3600);
          return jsonResponse({ status: "success", data: { uploadUrl, key } }, 200, corsHeaders);
        }

        if (action === "delete") {
          if (!body.fileId) {
            return jsonResponse({ status: "error", message: "Thiếu fileId" }, 400, corsHeaders);
          }
          await env.BUCKET.delete(body.fileId);
          return jsonResponse({ status: "success", data: "Đã xóa" }, 200, corsHeaders);
        }

        return jsonResponse({ status: "error", message: "Action không hợp lệ: " + action }, 400, corsHeaders);
      }

      return jsonResponse({ status: "error", message: "Method không hỗ trợ" }, 405, corsHeaders);
    } catch (err) {
      return jsonResponse({ status: "error", message: err.message || String(err) }, 500, corsHeaders);
    }
  },
};

function jsonResponse(payload, status, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

async function listFiles(env) {
  const listed = await env.BUCKET.list({ limit: 1000 });
  const objects = listed.objects || [];

  // Sắp xếp mới nhất lên đầu
  objects.sort((a, b) => new Date(b.uploaded).getTime() - new Date(a.uploaded).getTime());

  const files = await Promise.all(
    objects.map(async (obj) => {
      const sepIndex = obj.key.indexOf("__");
      const displayName = sepIndex > 0 ? obj.key.slice(sepIndex + 2) : obj.key;
      const uploadedDate = new Date(obj.uploaded);
      const downloadUrl = await createPresignedUrl(env, "GET", obj.key, 3600, displayName);

      return {
        id: obj.key,
        name: displayName,
        url: downloadUrl,
        size: formatSizeMB(obj.size),
        date: formatDateVN(uploadedDate),
        timestamp: uploadedDate.getTime(),
        isTrashed: false,
      };
    })
  );

  return files;
}

function formatSizeMB(bytes) {
  if (!bytes) return "0.00 MB";
  const mb = bytes / 1024 / 1024;
  if (mb >= 1024) return (mb / 1024).toFixed(2) + " GB";
  return mb.toFixed(2) + " MB";
}

function formatDateVN(date) {
  const vnTime = new Date(date.getTime() + 7 * 60 * 60 * 1000);
  const hh = String(vnTime.getUTCHours()).padStart(2, "0");
  const mm = String(vnTime.getUTCMinutes()).padStart(2, "0");
  const dd = String(vnTime.getUTCDate()).padStart(2, "0");
  const mo = String(vnTime.getUTCMonth() + 1).padStart(2, "0");
  const yyyy = vnTime.getUTCFullYear();
  return `${hh}:${mm} - ${dd}/${mo}/${yyyy}`;
}

// ==================== AWS Signature V4 (Thuần Web Crypto API) ====================
function encodeRfc3986(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

async function createPresignedUrl(env, method, key, expiresIn = 3600, downloadFilename = null) {
  const accountId = env.R2_ACCOUNT_ID;
  const bucketName = env.R2_BUCKET_NAME;
  const accessKeyId = env.R2_ACCESS_KEY_ID;
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY;

  if (!accountId || !bucketName || !accessKeyId || !secretAccessKey) {
    throw new Error("Thiếu cấu hình biến môi trường R2 (R2_ACCOUNT_ID, R2_BUCKET_NAME, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY)");
  }

  const host = `${accountId}.r2.cloudflarestorage.com`;
  const region = "auto";
  const service = "s3";

  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, ""); // YYYYMMDDTHHMMSSZ
  const dateStamp = amzDate.slice(0, 8); // YYYYMMDD

  const encodedKey = key.split("/").map(encodeRfc3986).join("/");
  const canonicalUri = `/${encodeRfc3986(bucketName)}/${encodedKey}`;

  const queryParams = {
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${accessKeyId}/${dateStamp}/${region}/${service}/aws4_request`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(expiresIn),
    "X-Amz-SignedHeaders": "host",
  };

  if (method === "GET" && downloadFilename) {
    queryParams["response-content-disposition"] = `attachment; filename*=UTF-8''${encodeRfc3986(downloadFilename)}`;
  }

  const canonicalQueryString = Object.keys(queryParams)
    .sort()
    .map((k) => `${encodeRfc3986(k)}=${encodeRfc3986(queryParams[k])}`)
    .join("&");

  const canonicalHeaders = `host:${host}\n`;
  const signedHeaders = "host";
  const payloadHash = "UNSIGNED-PAYLOAD";

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const canonicalRequestHash = await sha256Hex(canonicalRequest);
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, credentialScope, canonicalRequestHash].join("\n");

  const signingKey = await getSignatureKey(secretAccessKey, dateStamp, region, service);
  const signature = await hmacHex(signingKey, stringToSign);

  return `https://${host}${canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signature}`;
}

async function sha256Hex(message) {
  const data = new TextEncoder().encode(message);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return bufferToHex(hashBuffer);
}

async function hmacRaw(key, message) {
  const keyData = typeof key === "string" ? new TextEncoder().encode(key) : key;
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyData,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(message));
}

async function hmacHex(key, message) {
  const sig = await hmacRaw(key, message);
  return bufferToHex(sig);
}

async function getSignatureKey(secretKey, dateStamp, region, service) {
  const kDate = await hmacRaw("AWS4" + secretKey, dateStamp);
  const kRegion = await hmacRaw(kDate, region);
  const kService = await hmacRaw(kRegion, service);
  return await hmacRaw(kService, "aws4_request");
}

function bufferToHex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

