# CF R2 File Share

A Cloudflare Worker project for:

- Uploading files through `GET /upload` and `POST /upload`
- Serving files back through `GET /share/:filename` as downloads
- Managing uploads through `GET /admin`
- Deleting uploads through `POST /admin/delete`

This app assumes any access control is handled outside the Worker with Cloudflare Zero Trust / Access, so the Worker itself does not enforce authentication.

## How it works

- Files are stored in R2 under the `uploads/` prefix.
- Share URLs use the uploaded filename and are presented as full absolute URLs, for example `https://your-worker.example.workers.dev/share/report.pdf`.
- If the same filename is uploaded more than once, the Worker automatically renames the newer upload to keep the share link unique, for example `report.pdf`, `report-2.pdf`, `report-3.pdf`.
- Shared files are returned with `Content-Disposition: attachment` so browsers download them instead of trying to render them inline.

## Setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Create the R2 bucket referenced by `wrangler.toml`:

   ```bash
   npx wrangler r2 bucket create cf-r2-file-share
   ```

3. Start local development:

   ```bash
   npm run dev
   ```

4. Deploy:

   ```bash
   npm run deploy
   ```

## Routes

- `/` shows a small landing page with links
- `/upload` shows the upload form
- `/share/:filename` serves the file from R2
- `/admin` lists all uploaded files and all share links
- `/admin/delete` deletes a file

## Upload from curl

```bash
curl -F "file=@./example.pdf" -H "Accept: application/json" http://127.0.0.1:8787/upload
```

The JSON response includes both the generated `sharePath` and the full absolute `shareUrl`.

## Notes

- This Worker uses `request.formData()` for the upload form, which is a good fit for straightforward browser uploads.
- If you eventually need very large uploads, direct browser-to-R2 uploads with signed requests would be a better next step.
