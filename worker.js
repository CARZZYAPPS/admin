// Server-side code for admin.carzzyapps.com. Only /api/* requests run it
// (see "run_worker_first" in wrangler.jsonc); everything else is a static file.
//
// POST /api/contact-submissions/delete  { "id": "<contactSubmissions doc id>" }
//   Authorization: Bearer <Firebase ID token from the ca-feedback-89122 project>
// Deletes the contact submission and its attachments (images and videos) on Cloudinary.
// Firestore checks the ID token and the rules (read, then delete) with the
// admin's own sign-in, so this endpoint can do nothing the admin couldn't.
// It only deletes files listed on that submission AND tagged "contact-us",
// so it can never remove a profile picture.
//
// Secrets (set once in the admin repo):
//   npx wrangler secret put CLOUDINARY_API_KEY
//   npx wrangler secret put CLOUDINARY_API_SECRET
//
// /api/admin/users/* (the Users workspace) is in admin-users.js and also needs
// GAME_FIREBASE_SERVICE_ACCOUNT, a carzzy-apps service account JSON key.

import { handleAdminUsers } from "./admin-users.js";

const PROJECT_ID = "ca-feedback-89122";
const CLOUD_NAME = "u5bvfdsm";
const CONTACT_TAG = "contact-us";
const FIRESTORE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
const CLOUDINARY = `https://api.cloudinary.com/v1_1/${CLOUD_NAME}`;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/contact-submissions/delete") {
      if (request.method !== "POST") return json({ error: "Use POST." }, 405);
      try {
        return await deleteContactSubmission(request, env);
      } catch (error) {
        console.error(error);
        return json({ error: "Something went wrong deleting this submission." }, 500);
      }
    }
    if (url.pathname.startsWith("/api/admin/users/")) return handleAdminUsers(request, env, url.pathname);
    if (url.pathname.startsWith("/api/")) return json({ error: "Not found." }, 404);
    return env.ASSETS.fetch(request);
  }
};

async function deleteContactSubmission(request, env) {
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return json({ error: "Sign in again and retry." }, 401);

  const body = await request.json().catch(() => ({}));
  const id = typeof body.id === "string" ? body.id : "";
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return json({ error: "Invalid submission ID." }, 400);

  const docUrl = `${FIRESTORE}/contactSubmissions/${id}`;
  const firebaseAuth = { Authorization: `Bearer ${token}` };

  // 1. Read the submission as the signed-in admin.
  const read = await fetch(docUrl, { headers: firebaseAuth });
  if (read.status === 404) return json({ error: "This submission was already deleted.", submissionDeleted: true }, 404);
  if (read.status === 401 || read.status === 403) return json({ error: "Your sign-in isn't allowed to read this submission. Sign in again and retry." }, 403);
  if (!read.ok) return json({ error: `Couldn't read the submission (Firestore ${read.status}).` }, 502);
  const document = await read.json();

  const publicIds = (document.fields?.images?.arrayValue?.values || [])
    .map((value) => cloudinaryAsset(value.stringValue))
    .filter(Boolean);
  const cloudinaryAuth = publicIds.length ? cloudinaryAuthHeader(env) : null;
  if (publicIds.length && !cloudinaryAuth) {
    return json({ error: "Cloudinary keys aren't set up on the admin Worker yet, so its attachments can't be deleted. Nothing was deleted." }, 500);
  }

  // 2. Delete the submission. Done before the images so that if the rules
  //    don't allow it, nothing has been removed.
  const removed = await fetch(docUrl, { method: "DELETE", headers: firebaseAuth });
  if (removed.status === 401 || removed.status === 403) {
    return json({ error: "Firestore rules don't allow deleting yet. Deploy the updated firestore.rules. Nothing was deleted." }, 403);
  }
  if (!removed.ok) return json({ error: `Couldn't delete the submission (Firestore ${removed.status}). Nothing was deleted.` }, 502);

  // 3. Delete its images from Cloudinary.
  if (!publicIds.length) return json({ ok: true, submissionDeleted: true, imagesDeleted: 0 });
  const failed = [];
  let deleted = 0;
  for (const asset of publicIds) {
    const result = await deleteContactAsset(asset, cloudinaryAuth);
    if (result === "deleted") deleted++;
    else if (result !== "gone" && result !== "skipped") failed.push(asset.publicId);
  }
  if (failed.length) {
    return json({
      error: `The submission was deleted, but ${failed.length} attachment${failed.length === 1 ? "" : "s"} couldn't be removed from Cloudinary: ${failed.join(", ")}`,
      submissionDeleted: true
    }, 502);
  }
  return json({ ok: true, submissionDeleted: true, imagesDeleted: deleted });
}

// "deleted", "gone" (already missing), "skipped" (not a contact upload) or "error".
async function deleteContactAsset({ type, publicId }, authHeader) {
  const path = publicId.split("/").map(encodeURIComponent).join("/");
  const info = await fetch(`${CLOUDINARY}/resources/${type}/upload/${path}`, { headers: { Authorization: authHeader } });
  if (info.status === 404) return "gone";
  if (!info.ok) return "error";
  const resource = await info.json();
  if (!(resource.tags || []).includes(CONTACT_TAG)) return "skipped";

  const params = new URLSearchParams();
  params.append("public_ids[]", publicId);
  const response = await fetch(`${CLOUDINARY}/resources/${type}/upload?${params}`, {
    method: "DELETE",
    headers: { Authorization: authHeader }
  });
  if (!response.ok) return "error";
  const status = (await response.json()).deleted?.[publicId];
  return status === "deleted" ? "deleted" : status === "not_found" ? "gone" : "error";
}

// https://res.cloudinary.com/<cloud>/<image|video>/upload/v123/<public id>.<ext>
//   → { type: "image" | "video", publicId }
function cloudinaryAsset(value) {
  if (typeof value !== "string") return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== "https:" || url.hostname !== "res.cloudinary.com") return null;
  const match = url.pathname.match(new RegExp(`^/${CLOUD_NAME}/(image|video)/upload/(?:v\\d+/)?(.+?)(?:\\.[A-Za-z0-9]+)?$`));
  if (!match) return null;
  try { return { type: match[1], publicId: decodeURIComponent(match[2]) }; } catch { return null; }
}

function cloudinaryAuthHeader(env) {
  if (!env.CLOUDINARY_API_KEY || !env.CLOUDINARY_API_SECRET) return null;
  return `Basic ${btoa(`${env.CLOUDINARY_API_KEY}:${env.CLOUDINARY_API_SECRET}`)}`;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
  });
}
