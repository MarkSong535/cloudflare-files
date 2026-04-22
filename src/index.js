const APP_TITLE = "R2 File Share";
const UPLOAD_PREFIX = "uploads/";
const DEFAULT_CONTENT_TYPE = "application/octet-stream";

export default {
  async fetch(request, env) {
    try {
      return await routeRequest(request, env);
    } catch (error) {
      console.error("Unhandled request error", error);
      return renderErrorResponse(request, error);
    }
  },
};

async function routeRequest(request, env) {
  ensureBinding(env);

  const url = new URL(request.url);
  const pathname = normalizePathname(url.pathname);

  if (pathname === "/") {
    return htmlResponse("Home", renderHomePage());
  }

  if (pathname === "/upload") {
    if (request.method === "GET") {
      return htmlResponse("Upload", renderUploadPage());
    }

    if (request.method === "POST") {
      return handleUpload(request, env, url);
    }

    return methodNotAllowed(["GET", "POST"]);
  }

  if (pathname === "/admin") {
    if (request.method !== "GET") {
      return methodNotAllowed(["GET"]);
    }

    return handleAdminPage(env, url);
  }

  if (pathname === "/admin/delete") {
    if (request.method !== "POST") {
      return methodNotAllowed(["POST"]);
    }

    return handleDelete(request, env, url);
  }

  if (pathname.startsWith("/share/")) {
    if (request.method === "GET" || request.method === "HEAD") {
      return handleShare(request, env, pathname);
    }

    return methodNotAllowed(["GET", "HEAD"]);
  }

  return notFoundResponse("That route does not exist.");
}

async function handleUpload(request, env, url) {
  const contentType = request.headers.get("content-type") || "";
  if (!contentType.includes("multipart/form-data")) {
    throw httpError(400, "Upload requests must use multipart/form-data.");
  }

  const formData = await request.formData();
  const file = formData.get("file");

  if (!isFileLike(file)) {
    throw httpError(400, "Choose a file before uploading.");
  }

  const cleanFilename = sanitizeFilename(file.name);
  const storedFilename = await ensureUniqueFilename(env.UPLOADS, cleanFilename);
  const key = objectKey(storedFilename);
  const uploadedAt = new Date().toISOString();

  await env.UPLOADS.put(key, file.stream(), {
    httpMetadata: {
      contentType: file.type || DEFAULT_CONTENT_TYPE,
      cacheControl: "public, max-age=31536000, immutable",
    },
    customMetadata: {
      originalFilename: cleanFilename,
      uploadedAt,
    },
  });

  const sharePath = buildSharePath(storedFilename);
  const payload = {
    ok: true,
    filename: storedFilename,
    originalFilename: cleanFilename,
    sharePath,
    shareUrl: new URL(sharePath, url.origin).toString(),
    uploadedAt,
    size: file.size,
    contentType: file.type || DEFAULT_CONTENT_TYPE,
  };

  if (wantsJson(request)) {
    return jsonResponse(payload, 201);
  }

  return htmlResponse("Upload Complete", renderUploadSuccessPage(payload), 201);
}

async function handleShare(request, env, pathname) {
  const match = pathname.match(/^\/share\/(.+)$/);
  if (!match) {
    return notFoundResponse("Missing filename.");
  }

  const filename = decodePathSegment(match[1]);
  const cleanFilename = sanitizeFilename(filename);

  if (cleanFilename !== filename) {
    throw httpError(400, "Invalid filename.");
  }

  const key = objectKey(cleanFilename);

  if (request.method === "HEAD") {
    const object = await env.UPLOADS.head(key);
    if (!object) {
      return notFoundResponse("File not found.");
    }

    return new Response(null, {
      status: 200,
      headers: buildObjectHeaders(object, cleanFilename),
    });
  }

  const object = await env.UPLOADS.get(key);
  if (!object) {
    return notFoundResponse("File not found.");
  }

  return new Response(object.body, {
    status: 200,
    headers: buildObjectHeaders(object, cleanFilename),
  });
}

async function handleAdminPage(env, url) {
  const uploads = await listUploads(env.UPLOADS, url.origin);
  const totalSize = uploads.reduce((sum, item) => sum + item.size, 0);

  return htmlResponse(
    "Admin",
    renderAdminPage({
      uploads,
      totalSize,
      deleted: url.searchParams.get("deleted") === "1",
    }),
  );
}

async function handleDelete(request, env, url) {
  const formData = await request.formData();
  const filename = formData.get("filename");

  if (typeof filename !== "string" || filename.length === 0) {
    throw httpError(400, "A filename is required to delete an upload.");
  }

  const cleanFilename = sanitizeFilename(filename);
  if (cleanFilename !== filename) {
    throw httpError(400, "Invalid filename.");
  }

  await env.UPLOADS.delete(objectKey(cleanFilename));

  if (wantsJson(request)) {
    return jsonResponse({
      ok: true,
      deleted: cleanFilename,
    });
  }

  return redirectResponse(new URL("/admin?deleted=1", url.origin).toString());
}

function ensureBinding(env) {
  if (!env || !env.UPLOADS) {
    throw httpError(500, "Missing R2 binding named UPLOADS.");
  }
}

function isFileLike(value) {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof value.name === "string" &&
      typeof value.stream === "function",
  );
}

async function ensureUniqueFilename(bucket, filename) {
  let candidate = filename;
  let counter = 1;

  while (await bucket.head(objectKey(candidate))) {
    counter += 1;
    candidate = addCollisionSuffix(filename, counter);
  }

  return candidate;
}

function addCollisionSuffix(filename, counter) {
  const { stem, extension } = splitFilename(filename);
  return `${stem}-${counter}${extension}`;
}

function splitFilename(filename) {
  const index = filename.lastIndexOf(".");
  if (index <= 0) {
    return {
      stem: filename,
      extension: "",
    };
  }

  return {
    stem: filename.slice(0, index),
    extension: filename.slice(index),
  };
}

function objectKey(filename) {
  return `${UPLOAD_PREFIX}${filename}`;
}

function buildSharePath(filename) {
  return `/share/${encodeURIComponent(filename)}`;
}

async function listUploads(bucket, origin) {
  const uploads = [];
  let cursor;

  do {
    const page = await bucket.list({
      prefix: UPLOAD_PREFIX,
      cursor,
      limit: 1000,
    });

    for (const object of page.objects) {
      const filename = object.key.slice(UPLOAD_PREFIX.length);
      uploads.push({
        filename,
        size: object.size ?? 0,
        uploadedAt: normalizeDate(object.uploaded),
        sharePath: buildSharePath(filename),
        shareUrl: new URL(buildSharePath(filename), origin).toString(),
      });
    }

    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  uploads.sort((left, right) => {
    return right.uploadedAt.valueOf() - left.uploadedAt.valueOf();
  });

  return uploads;
}

function normalizeDate(value) {
  if (value instanceof Date) {
    return value;
  }

  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf()) ? new Date(0) : parsed;
}

function buildObjectHeaders(object, filename) {
  const headers = new Headers();

  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set(
    "content-disposition",
    `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
  );
  headers.set("x-content-type-options", "nosniff");

  if (!headers.has("content-type")) {
    headers.set("content-type", DEFAULT_CONTENT_TYPE);
  }

  if (!headers.has("cache-control")) {
    headers.set("cache-control", "public, max-age=31536000, immutable");
  }

  return headers;
}

function wantsJson(request) {
  const accept = request.headers.get("accept") || "";
  return accept.includes("application/json");
}

function normalizePathname(pathname) {
  if (pathname === "/") {
    return pathname;
  }

  return pathname.replace(/\/+$/, "") || "/";
}

function decodePathSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw httpError(400, "Invalid encoded filename.");
  }
}

function sanitizeFilename(filename) {
  const normalized = String(filename || "upload.bin")
    .normalize("NFKC")
    .trim()
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ");

  const candidate = normalized.replace(/^\.+$/, "").trim();
  return candidate || "upload.bin";
}

function htmlResponse(title, body, status = 200) {
  return new Response(renderDocument(title, body), {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
    },
  });
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
    },
  });
}

function redirectResponse(location) {
  return new Response(null, {
    status: 303,
    headers: {
      location,
    },
  });
}

function methodNotAllowed(methods) {
  return new Response("Method Not Allowed", {
    status: 405,
    headers: {
      allow: methods.join(", "),
      "content-type": "text/plain; charset=utf-8",
    },
  });
}

function notFoundResponse(message) {
  return htmlResponse("Not Found", renderCallout("Not Found", message), 404);
}

function renderErrorResponse(request, error) {
  const status = error?.status || 500;
  const message =
    typeof error?.message === "string"
      ? error.message
      : "Unexpected error while handling the request.";

  if (wantsJson(request)) {
    return jsonResponse(
      {
        ok: false,
        error: message,
      },
      status,
    );
  }

  return htmlResponse("Error", renderCallout("Request Failed", message), status);
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function renderDocument(title, body) {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(title)} · ${APP_TITLE}</title>
    <style>
      :root {
        --bg: #f7f1e3;
        --panel: rgba(255, 250, 242, 0.9);
        --panel-strong: #fffaf2;
        --ink: #1f2933;
        --muted: #5f6c7b;
        --line: #decdb2;
        --accent: #b7561f;
        --accent-strong: #7c3413;
        --teal: #145f66;
        --shadow: 0 18px 50px rgba(32, 28, 20, 0.12);
      }

      * {
        box-sizing: border-box;
      }

      body {
        margin: 0;
        min-height: 100vh;
        color: var(--ink);
        background:
          radial-gradient(circle at top left, rgba(20, 95, 102, 0.18), transparent 34%),
          radial-gradient(circle at top right, rgba(183, 86, 31, 0.16), transparent 30%),
          linear-gradient(180deg, #fbf6ec 0%, var(--bg) 100%);
        font-family: "Trebuchet MS", Verdana, sans-serif;
      }

      main {
        width: min(1080px, calc(100vw - 32px));
        margin: 0 auto;
        padding: 32px 0 56px;
      }

      .mast {
        margin-bottom: 22px;
      }

      .eyebrow {
        margin: 0 0 10px;
        color: var(--accent-strong);
        font-size: 0.82rem;
        font-weight: 700;
        letter-spacing: 0.14em;
        text-transform: uppercase;
      }

      h1, h2, h3 {
        margin: 0;
        font-family: "Palatino Linotype", "Book Antiqua", Georgia, serif;
        line-height: 1.05;
      }

      h1 {
        font-size: clamp(2.2rem, 5vw, 4.4rem);
        max-width: 11ch;
      }

      p {
        color: var(--muted);
        line-height: 1.6;
      }

      a {
        color: var(--teal);
      }

      .grid {
        display: grid;
        gap: 18px;
      }

      .grid.two {
        grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      }

      .card, .hero {
        border: 1px solid var(--line);
        background: var(--panel);
        backdrop-filter: blur(14px);
        border-radius: 24px;
        box-shadow: var(--shadow);
      }

      .hero {
        padding: 28px;
        margin-bottom: 20px;
      }

      .card {
        padding: 22px;
      }

      .card h2 {
        margin-bottom: 10px;
        font-size: 1.5rem;
      }

      .stack {
        display: grid;
        gap: 14px;
      }

      form.stack {
        gap: 16px;
      }

      label {
        display: block;
        font-weight: 700;
        margin-bottom: 8px;
      }

      input[type="file"] {
        width: 100%;
        padding: 14px;
        border: 1px dashed var(--line);
        border-radius: 16px;
        background: rgba(255, 255, 255, 0.75);
      }

      button,
      .button-link {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        min-height: 46px;
        padding: 0 18px;
        border: 0;
        border-radius: 999px;
        background: linear-gradient(135deg, var(--accent) 0%, var(--accent-strong) 100%);
        color: white;
        font-weight: 700;
        cursor: pointer;
        text-decoration: none;
      }

      .button-link.secondary,
      .secondary-button {
        background: white;
        color: var(--ink);
        border: 1px solid var(--line);
      }

      .toolbar {
        display: flex;
        flex-wrap: wrap;
        gap: 12px;
      }

      .pill-row {
        display: flex;
        flex-wrap: wrap;
        gap: 10px;
      }

      .pill {
        display: inline-flex;
        align-items: center;
        min-height: 36px;
        padding: 0 14px;
        border-radius: 999px;
        border: 1px solid var(--line);
        background: rgba(255, 255, 255, 0.8);
        color: var(--muted);
        font-size: 0.95rem;
      }

      .callout {
        border-left: 5px solid var(--accent);
        padding: 16px 18px;
        border-radius: 16px;
        background: rgba(183, 86, 31, 0.08);
      }

      .table-shell {
        overflow-x: auto;
        border: 1px solid var(--line);
        border-radius: 20px;
        background: var(--panel-strong);
      }

      table {
        width: 100%;
        border-collapse: collapse;
        min-width: 760px;
      }

      th, td {
        padding: 14px 16px;
        text-align: left;
        border-bottom: 1px solid rgba(222, 205, 178, 0.7);
        vertical-align: top;
      }

      th {
        color: var(--accent-strong);
        font-size: 0.82rem;
        letter-spacing: 0.08em;
        text-transform: uppercase;
      }

      tr:last-child td {
        border-bottom: 0;
      }

      code {
        padding: 2px 6px;
        border-radius: 8px;
        background: rgba(20, 95, 102, 0.09);
        color: var(--teal);
        font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace;
      }

      .muted {
        color: var(--muted);
      }

      .row-form {
        margin: 0;
      }

      .row-form button {
        min-height: 38px;
        padding: 0 14px;
      }

      .empty {
        padding: 22px;
        text-align: center;
        color: var(--muted);
      }

      @media (max-width: 640px) {
        main {
          width: min(100vw - 20px, 1080px);
          padding-top: 20px;
        }

        .hero, .card {
          padding: 20px;
          border-radius: 20px;
        }

        .toolbar {
          flex-direction: column;
        }

        .toolbar > * {
          width: 100%;
        }
      }
    </style>
  </head>
  <body>
    <main>
      ${body}
    </main>
  </body>
</html>`;
}

function renderHomePage() {
  return `
    <section class="hero stack">
      <div class="mast">
        <p class="eyebrow">Cloudflare Worker + R2</p>
        <h1>Upload once, share by filename, manage from one page.</h1>
      </div>
      <p>
        This worker stores files in R2, exposes public links at <code>/share/:filename</code>,
        and gives you a lightweight admin surface for listing and deleting uploads.
      </p>
      <div class="toolbar">
        <a class="button-link" href="/upload">Open Upload</a>
        <a class="button-link secondary" href="/admin">Open Admin</a>
      </div>
    </section>

    <section class="grid two">
      <article class="card stack">
        <h2>Upload flow</h2>
        <p>Use the browser form at <code>/upload</code> or send a multipart POST to the same route.</p>
        <p>When a filename already exists, the worker keeps the URL unique by renaming the new upload to <code>-2</code>, <code>-3</code>, and so on.</p>
      </article>
      <article class="card stack">
        <h2>Admin flow</h2>
        <p>The admin page lists every stored file, shows each share link, and lets you delete uploads from R2.</p>
        <p>Since you’re handling auth with Cloudflare Zero Trust, the worker does not enforce its own login layer.</p>
      </article>
    </section>
  `;
}

function renderUploadPage() {
  return `
    <section class="hero stack">
      <div class="mast">
        <p class="eyebrow">/upload</p>
        <h1>Upload a file into R2.</h1>
      </div>
      <p>
        Pick a file and the worker will store it in R2, then hand back a share link at
        <code>/share/:filename</code>.
      </p>
    </section>

    <section class="grid two">
      <article class="card">
        <form class="stack" method="post" action="/upload" enctype="multipart/form-data">
          <div>
            <label for="file">Choose a file</label>
            <input id="file" name="file" type="file" required>
          </div>
          <div class="toolbar">
            <button type="submit">Upload File</button>
            <a class="button-link secondary" href="/admin">View Admin</a>
          </div>
        </form>
      </article>

      <article class="card stack">
        <h2>Quick curl example</h2>
        <p><code>curl -F "file=@./example.pdf" -H "Accept: application/json" http://127.0.0.1:8787/upload</code></p>
        <p class="muted">JSON responses include the resolved filename, share path, and absolute share URL.</p>
      </article>
    </section>
  `;
}

function renderUploadSuccessPage(payload) {
  return `
    <section class="hero stack">
      <div class="mast">
        <p class="eyebrow">Upload complete</p>
        <h1>Your share link is ready.</h1>
      </div>
      <div class="callout">
        <strong>${escapeHtml(payload.filename)}</strong><br>
        <a href="${escapeAttribute(payload.shareUrl)}">${escapeHtml(payload.shareUrl)}</a>
      </div>
      <div class="pill-row">
        <span class="pill">Stored as ${escapeHtml(payload.filename)}</span>
        <span class="pill">${escapeHtml(formatBytes(payload.size))}</span>
        <span class="pill">${escapeHtml(payload.contentType)}</span>
      </div>
      <div class="toolbar">
        <a class="button-link" href="${escapeAttribute(payload.shareUrl)}">Open Share Link</a>
        <a class="button-link secondary" href="/upload">Upload Another</a>
        <a class="button-link secondary" href="/admin">Open Admin</a>
      </div>
    </section>
  `;
}

function renderAdminPage({ uploads, totalSize, deleted }) {
  const rows = uploads
    .map((upload) => {
      return `
        <tr>
          <td>
            <strong>${escapeHtml(upload.filename)}</strong><br>
            <span class="muted">${escapeHtml(formatBytes(upload.size))}</span>
          </td>
          <td>${escapeHtml(formatDate(upload.uploadedAt))}</td>
          <td>
            <a href="${escapeAttribute(upload.shareUrl)}">${escapeHtml(upload.shareUrl)}</a>
          </td>
          <td>
            <form class="row-form" method="post" action="/admin/delete">
              <input type="hidden" name="filename" value="${escapeAttribute(upload.filename)}">
              <button type="submit" class="secondary-button">Delete</button>
            </form>
          </td>
        </tr>
      `;
    })
    .join("");

  return `
    <section class="hero stack">
      <div class="mast">
        <p class="eyebrow">/admin</p>
        <h1>Manage every uploaded link from one place.</h1>
      </div>
      <p>Everything stored under the R2 <code>uploads/</code> prefix appears here.</p>
      <div class="pill-row">
        <span class="pill">${uploads.length} files</span>
        <span class="pill">${escapeHtml(formatBytes(totalSize))} total</span>
      </div>
      <div class="toolbar">
        <a class="button-link" href="/upload">Upload Another File</a>
        <a class="button-link secondary" href="/">Back Home</a>
      </div>
      ${deleted ? `<div class="callout"><strong>Deleted.</strong> The selected file was removed from R2.</div>` : ""}
    </section>

    <section class="card stack">
      <h2>Stored files</h2>
      <div class="table-shell">
        ${
          uploads.length
            ? `<table>
                <thead>
                  <tr>
                    <th>Filename</th>
                    <th>Uploaded</th>
                    <th>Share Link</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>${rows}</tbody>
              </table>`
            : `<div class="empty">No uploads yet. Use <a href="/upload">/upload</a> to add the first file.</div>`
        }
      </div>
    </section>
  `;
}

function renderCallout(title, message) {
  return `
    <section class="hero stack">
      <div class="mast">
        <p class="eyebrow">${escapeHtml(APP_TITLE)}</p>
        <h1>${escapeHtml(title)}</h1>
      </div>
      <div class="callout">${escapeHtml(message)}</div>
      <div class="toolbar">
        <a class="button-link" href="/upload">Open Upload</a>
        <a class="button-link secondary" href="/admin">Open Admin</a>
      </div>
    </section>
  `;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }

  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let index = 0;

  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }

  const rounded = value >= 10 || index === 0 ? value.toFixed(0) : value.toFixed(1);
  return `${rounded} ${units[index]}`;
}

function formatDate(date) {
  return new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeAttribute(value) {
  return escapeHtml(value);
}
