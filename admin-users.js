// Users workspace (admin.carzzyapps.com → Users): edits a player's username and
// profile picture in the carzzy-apps project, in Firebase Auth AND Firestore.
//
// This is the Firebase Admin SDK done by hand: firebase-admin is a Node
// library and doesn't run on Cloudflare Workers, so this file makes the same
// calls it makes. A service-account JWT is exchanged for an OAuth token, then
//   auth.updateUser()  → identitytoolkit.googleapis.com …/accounts:update
//   auth.listUsers()   → identitytoolkit.googleapis.com …/accounts:batchGet
//   firestore writes   → firestore.googleapis.com …/documents:commit
// Requests with that token skip Auth restrictions and Firestore security rules,
// so every endpoint first checks the caller is an allowlisted admin.
//
// Every request: Authorization: Bearer <Firebase ID token from carzzy-apps>
// of an account with adminUsers/{uid} = { enabled: true } (the same allowlist
// as the Rhythm Runner and XP editors).
//
//   POST /api/admin/users/list
//     → { users: [{ uid, email, emailVerified, displayName, photoURL, providers, anonymous,
//                   disabled, createdAt, lastSignInAt, profile }] }
//     profile is usernames/{uid} ({ username, photoURL, uploadedPhotoURL,
//     useGooglePhoto }) or null.
//
//   POST /api/admin/users/update   { uid, username?, photoURL? }
//     username: sets Auth displayName and usernames/{uid}.username/usernameLower
//       (refused if another account has it, case-insensitively).
//     photoURL: an https URL, or "" to remove the picture. Sets Auth photoURL
//       and usernames/{uid}.photoURL/uploadedPhotoURL/originalPhotoURL, and
//       turns useGooglePhoto off so the account page keeps the new picture.
//       The picture it replaces is deleted from Cloudinary if it's this
//       player's upload (see deleteOldPicture).
//     Afterwards the player's entry on every leaderboards/{board} document is
//     renamed / re-pictured in place.
//
//   POST /api/admin/users/photo    multipart: uid, photo (image, ≤ 8 MB)
//     Uploads a picture to Cloudinary as that player's profile picture
//     (tag profile-picture, context uid=<uid>) and returns { url }. Nothing is
//     changed on the account until /update is called with that URL.
//
//   POST /api/admin/users/discard-photo   { uid, url }
//     Deletes an upload from /photo that was never saved to the account.
//
// Secrets:
//   GAME_FIREBASE_SERVICE_ACCOUNT  JSON key of a carzzy-apps service account
//     (Firebase console → carzzy-apps → Project settings → Service accounts →
//     Generate new private key). The default firebase-adminsdk account has
//     the Auth and Firestore roles this needs.
//   CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET  (already used by worker.js)

const PROJECT_ID = "carzzy-apps";
const DOCS_ROOT = `projects/${PROJECT_ID}/databases/(default)/documents`;
const DOCS = `https://firestore.googleapis.com/v1/${DOCS_ROOT}`;
const IDENTITY = `https://identitytoolkit.googleapis.com/v1/projects/${PROJECT_ID}`;
const CLOUD_NAME = "u5bvfdsm";
const CLOUDINARY_UPLOAD = `https://api.cloudinary.com/v1_1/${CLOUD_NAME}/image/upload`;
const CLOUDINARY_RESOURCES = `https://api.cloudinary.com/v1_1/${CLOUD_NAME}/resources/image/upload`;
// Uploads of other kinds that must never be deleted as a profile picture.
const OTHER_UPLOAD_TAGS = ["contact-us", "football-logo"];
const USERNAME_MAX = 20;          // same limit as the account page (auth/username.js)
const PHOTO_MAX_BYTES = 8 * 1024 * 1024;
const UID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export async function handleAdminUsers(request, env, pathname) {
  if (request.method !== "POST") return json({ error: "Use POST." }, 405);
  const route = {
    "/api/admin/users/list": listUsers,
    "/api/admin/users/update": updateUser,
    "/api/admin/users/photo": uploadPhoto,
    "/api/admin/users/discard-photo": discardPhoto
  }[pathname];
  if (!route) return json({ error: "Not found." }, 404);
  try {
    if (!env.GAME_FIREBASE_SERVICE_ACCOUNT) {
      return json({ error: "The GAME_FIREBASE_SERVICE_ACCOUNT secret isn't set on the admin Worker yet, so users can't be edited." }, 500);
    }
    const token = await accessToken(env);
    const denied = await checkAdmin(request, token);
    if (denied) return denied;
    return await route(request, env, token);
  } catch (error) {
    console.error(error);
    return json({ error: error.publicMessage || "Something went wrong. Try again." }, error.status || 500);
  }
}

// ---------- Endpoints ----------

async function listUsers(request, env, token) {
  const accounts = [];
  let pageToken = "";
  do {
    const params = new URLSearchParams({ maxResults: "1000" });
    if (pageToken) params.set("nextPageToken", pageToken);
    const page = await google(token, `${IDENTITY}/accounts:batchGet?${params}`, { method: "GET" });
    accounts.push(...(page.users || []));
    pageToken = page.nextPageToken || "";
  } while (pageToken && accounts.length < 50000);

  const profiles = new Map();
  for (const doc of await listCollection(token, "usernames")) {
    const f = doc.fields || {};
    const uid = str(f.uid);
    const id = doc.name.split("/").pop();
    if (!uid || (profiles.has(uid) && id !== uid)) continue;   // prefer usernames/{uid} over legacy docs
    profiles.set(uid, {
      legacy: id !== uid,
      username: str(f.username),
      photoURL: str(f.photoURL),
      uploadedPhotoURL: str(f.uploadedPhotoURL),
      useGooglePhoto: f.useGooglePhoto?.booleanValue === true
    });
  }

  const users = accounts.map((a) => ({
    uid: a.localId,
    email: a.email || "",
    emailVerified: a.emailVerified === true,
    displayName: a.displayName || "",
    photoURL: a.photoUrl || "",
    providers: (a.providerUserInfo || []).map((p) => p.providerId),
    anonymous: !a.email && !(a.providerUserInfo || []).length,
    disabled: a.disabled === true,
    createdAt: Number(a.createdAt) || 0,
    lastSignInAt: Number(a.lastLoginAt) || 0,
    profile: profiles.get(a.localId) || null
  }));
  return json({ users });
}

async function updateUser(request, env, token) {
  const body = await request.json().catch(() => ({}));
  const uid = body.uid;
  if (typeof uid !== "string" || !UID_PATTERN.test(uid)) return json({ error: "Invalid user ID." }, 400);

  let username = null;
  if (body.username !== undefined) {
    username = typeof body.username === "string" ? body.username.trim() : "";
    const problem = usernameProblem(username);
    if (problem) return json({ error: problem }, 400);
  }
  let photo = null;
  if (body.photoURL !== undefined) {
    photo = typeof body.photoURL === "string" ? body.photoURL.trim() : null;
    if (photo === null || (photo && !validPhotoURL(photo))) {
      return json({ error: "The picture must be an https:// link of at most 2048 characters." }, 400);
    }
  }
  if (username === null && photo === null) return json({ error: "Nothing to change." }, 400);

  const account = (await google(token, `${IDENTITY}/accounts:lookup`, { body: { localId: [uid] } })).users?.[0];
  if (!account) return json({ error: "That user doesn't exist in Firebase Auth." }, 404);

  if (username !== null) {
    const owner = await usernameOwner(token, username.toLowerCase(), uid);
    if (owner) return json({ error: `"${username}" is already taken by another account (${owner}).` }, 409);
  }

  // 1. Firestore: usernames/{uid}, the record the site and leaderboards read.
  const profileDoc = await getDoc(token, `usernames/${uid}`);
  const existing = profileDoc?.fields || {};
  const fields = {};
  if (username !== null) {
    fields.username = { stringValue: username };
    fields.usernameLower = { stringValue: username.toLowerCase() };
  }
  if (photo !== null) {
    fields.photoURL = { stringValue: photo };
    fields.uploadedPhotoURL = { stringValue: photo };
    fields.originalPhotoURL = { stringValue: photo };
    fields.useGooglePhoto = { booleanValue: false };
  }
  let firestoreUpdated = false;
  if (profileDoc || username !== null) {
    if (!profileDoc) {
      // A new record needs the same shape the site creates (firestore.rules validUidClaim).
      fields.uid = { stringValue: uid };
      fields.guest = { booleanValue: !account.email && !(account.providerUserInfo || []).length };
    }
    const params = new URLSearchParams();
    for (const key of Object.keys(fields)) params.append("updateMask.fieldPaths", key);
    await google(token, `${DOCS}/usernames/${uid}?${params}`, { method: "PATCH", body: { fields } });
    firestoreUpdated = true;
  }

  // 2. Firebase Auth: displayName / photoURL (what auth.updateUser does).
  const update = { localId: uid };
  const remove = [];
  if (username !== null) update.displayName = username;
  if (photo !== null) {
    if (photo) update.photoUrl = photo;
    else remove.push("PHOTO_URL");
  }
  if (remove.length) update.deleteAttribute = remove;
  await google(token, `${IDENTITY}/accounts:update`, { body: update });

  // 3. Leaderboards keep their own copy of the name and picture.
  const name = username ?? str(existing.username) ?? account.displayName ?? "";
  const leaderboardPhoto = photo ?? str(existing.photoURL) ?? "";
  const leaderboards = await updateLeaderboards(token, uid, username !== null ? name : null, photo !== null ? leaderboardPhoto : null);

  // 4. The picture it replaced, if this player uploaded it.
  let oldPicturesDeleted = 0;
  if (photo !== null) {
    const old = new Set([str(existing.uploadedPhotoURL), str(existing.originalPhotoURL), str(existing.photoURL), account.photoUrl]
      .filter((url) => url && url !== photo));
    for (const url of old) {
      if (await deleteOldPicture(env, token, url, uid).catch((e) => { console.error(e); return false; })) oldPicturesDeleted++;
    }
  }

  return json({
    ok: true,
    firestoreUpdated,
    note: firestoreUpdated ? "" : "This account has no usernames record yet, so only Firebase Auth was changed. Set a username to create one.",
    leaderboardsUpdated: leaderboards,
    oldPicturesDeleted
  });
}

async function uploadPhoto(request, env) {
  if (!env.CLOUDINARY_API_KEY || !env.CLOUDINARY_API_SECRET) {
    return json({ error: "Cloudinary keys aren't set up on the admin Worker, so pictures can't be uploaded. Paste a picture link instead." }, 500);
  }
  const form = await request.formData().catch(() => null);
  const uid = form?.get("uid");
  const file = form?.get("photo");
  if (typeof uid !== "string" || !UID_PATTERN.test(uid)) return json({ error: "Invalid user ID." }, 400);
  if (!file || typeof file === "string") return json({ error: "Choose a picture to upload." }, 400);
  if (!/^image\//.test(file.type)) return json({ error: "Only images can be profile pictures." }, 400);
  if (file.size > PHOTO_MAX_BYTES) return json({ error: "That picture is over 8 MB." }, 400);

  // Same tag and context as the site's own uploads, so the player can later
  // replace or delete it from their account page.
  const params = { context: `uid=${uid}`, tags: "profile-picture", timestamp: String(Math.floor(Date.now() / 1000)) };
  const toSign = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join("&") + env.CLOUDINARY_API_SECRET;
  const upload = new FormData();
  upload.append("file", file, "profile.jpg");
  for (const [k, v] of Object.entries(params)) upload.append(k, v);
  upload.append("api_key", env.CLOUDINARY_API_KEY);
  upload.append("signature", await sha1Hex(toSign));
  const res = await fetch(CLOUDINARY_UPLOAD, { method: "POST", body: upload });
  if (!res.ok) {
    console.error(`Cloudinary upload failed (${res.status}): ${await res.text()}`);
    return json({ error: `Cloudinary refused the upload (${res.status}).` }, 502);
  }
  return json({ url: (await res.json()).secure_url });
}

// ---------- Checks ----------

async function checkAdmin(request, token) {
  const idToken = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!idToken) return json({ error: "Sign in again and retry." }, 401);
  let claims;
  try {
    claims = await verifyIdToken(idToken);
  } catch {
    return json({ error: "Your sign-in has expired. Sign in again and retry." }, 401);
  }
  const admin = await getDoc(token, `adminUsers/${claims.sub}`);
  if (admin?.fields?.enabled?.booleanValue !== true) {
    return json({ error: "This account isn't allowlisted in adminUsers in the carzzy-apps project." }, 403);
  }
  return null;
}

function usernameProblem(username) {
  if (!username) return "Enter a username.";
  if (username.length > USERNAME_MAX) return `Usernames are at most ${USERNAME_MAX} characters.`;
  if (username.includes("/")) return "Usernames can't contain a slash (/).";
  if (/[\u0000-\u001f\u007f]/.test(username)) return "Usernames can't contain control characters.";
  return "";
}

function validPhotoURL(url) {
  return url.length <= 2048 && /^https:\/\/[^\s"<>]+$/.test(url);
}

// The UID of another account that has this username, or "".
async function usernameOwner(token, lower, uid) {
  const rows = await google(token, `${DOCS}:runQuery`, { body: {
    structuredQuery: {
      from: [{ collectionId: "usernames" }],
      where: { fieldFilter: { field: { fieldPath: "usernameLower" }, op: "EQUAL", value: { stringValue: lower } } },
      limit: 10
    }
  } });
  for (const row of rows) {
    const owner = str(row.document?.fields?.uid);
    if (owner && owner !== uid) return owner;
  }
  // Legacy records are named after the lowercase username.
  const legacy = await getDoc(token, `usernames/${lower}`);
  const legacyOwner = str(legacy?.fields?.uid);
  return legacyOwner && legacyOwner !== uid ? legacyOwner : "";
}

// ---------- Leaderboards ----------

// Renames / re-pictures the player's entry on each leaderboards/{board}
// document (see the main site's worker/leaderboard.js), keeping its place.
async function updateLeaderboards(token, uid, name, photo) {
  const updated = [];
  for (const board of await listCollection(token, "leaderboards")) {
    const boardPath = `leaderboards/${board.name.split("/").pop()}`;
    let current = board;
    for (let attempt = 0; attempt < 5 && current; attempt++) {
      const values = current.fields?.entries?.arrayValue?.values || [];
      const entry = values.find((v) => v.mapValue?.fields?.uid?.stringValue === uid);
      if (!entry) break;
      const f = entry.mapValue.fields;
      if (name !== null) f.name = { stringValue: String(name || "Player").slice(0, 30) };
      if (photo !== null) f.photo = { stringValue: photo };
      const res = await fetch(`${DOCS}:commit`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          writes: [{
            update: { name: `${DOCS_ROOT}/${boardPath}`, fields: { entries: { arrayValue: { values } } } },
            updateMask: { fieldPaths: ["entries"] },
            updateTransforms: [{ fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" }],
            currentDocument: { updateTime: current.updateTime }
          }]
        })
      });
      if (res.ok) { updated.push(boardPath); break; }
      const text = await res.text();
      if (res.status !== 409 && !/FAILED_PRECONDITION/.test(text)) throw new Error(`Leaderboard update failed (${res.status}): ${text}`);
      current = await getDoc(token, boardPath);   // changed meanwhile: reread and retry
    }
  }
  return updated;
}

// ---------- Cloudinary ----------

// The player's previous picture, after a new one is saved. Deleted when it's
// on our cloud and either
//   - tagged with this player's UID (every upload since the UID was added), or
//   - an older upload with no UID that isn't a contact attachment or football
//     logo and that no other player's usernames record uses.
// Google photos and other links are never touched.
async function deleteOldPicture(env, token, url, uid) {
  const found = await cloudinaryResource(env, url);
  if (!found) return false;
  const { publicId, resource } = found;
  const owner = resource.context?.custom?.uid;
  if (owner !== uid) {
    if (owner) return false;   // someone else's
    if ((resource.tags || []).some((tag) => OTHER_UPLOAD_TAGS.includes(tag))) return false;
    if (await usedByAnotherPlayer(token, url, uid)) return false;
  }
  return destroyPicture(env, publicId);
}

// An admin upload that was never saved (the editor was cancelled, or another
// picture was uploaded or saved instead). Only pictures tagged with this
// player's UID that the account isn't using are deleted.
async function discardPhoto(request, env, token) {
  const body = await request.json().catch(() => ({}));
  const { uid, url } = body;
  if (typeof uid !== "string" || !UID_PATTERN.test(uid)) return json({ error: "Invalid user ID." }, 400);
  if (typeof url !== "string" || !cloudinaryPublicId(url)) return json({ error: "Not a Cloudinary picture." }, 400);

  const account = (await google(token, `${IDENTITY}/accounts:lookup`, { body: { localId: [uid] } })).users?.[0];
  const profile = (await getDoc(token, `usernames/${uid}`))?.fields || {};
  const inUse = [account?.photoUrl, str(profile.photoURL), str(profile.uploadedPhotoURL), str(profile.originalPhotoURL)].includes(url);
  if (inUse) return json({ ok: true, deleted: false, reason: "in use" });

  const found = await cloudinaryResource(env, url);
  if (!found) return json({ ok: true, deleted: false });
  if (found.resource.context?.custom?.uid !== uid) return json({ error: "That picture wasn't uploaded for this player." }, 403);
  return json({ ok: true, deleted: await destroyPicture(env, found.publicId) });
}

async function usedByAnotherPlayer(token, url, uid) {
  for (const field of ["photoURL", "uploadedPhotoURL", "originalPhotoURL"]) {
    const rows = await google(token, `${DOCS}:runQuery`, { body: {
      structuredQuery: {
        from: [{ collectionId: "usernames" }],
        where: { fieldFilter: { field: { fieldPath: field }, op: "EQUAL", value: { stringValue: url } } },
        limit: 10
      }
    } });
    if (rows.some((row) => row.document && str(row.document.fields?.uid) !== uid)) return true;
  }
  return false;
}

function cloudinaryAuth(env) {
  if (!env.CLOUDINARY_API_KEY || !env.CLOUDINARY_API_SECRET) return null;
  return `Basic ${btoa(`${env.CLOUDINARY_API_KEY}:${env.CLOUDINARY_API_SECRET}`)}`;
}

// { publicId, resource } from the Admin API, or null (not ours, gone, no keys).
async function cloudinaryResource(env, url) {
  const publicId = cloudinaryPublicId(url);
  const auth = cloudinaryAuth(env);
  if (!publicId || !auth) return null;
  const path = publicId.split("/").map(encodeURIComponent).join("/");
  const res = await fetch(`${CLOUDINARY_RESOURCES}/${path}`, { headers: { Authorization: auth } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Cloudinary lookup failed (${res.status}): ${await res.text()}`);
  return { publicId, resource: await res.json() };
}

async function destroyPicture(env, publicId) {
  const params = new URLSearchParams({ "public_ids[]": publicId, invalidate: "true" });
  const res = await fetch(`${CLOUDINARY_RESOURCES}?${params}`, { method: "DELETE", headers: { Authorization: cloudinaryAuth(env) } });
  if (!res.ok) throw new Error(`Cloudinary delete failed (${res.status}): ${await res.text()}`);
  return (await res.json()).deleted?.[publicId] === "deleted";
}

function cloudinaryPublicId(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== "https:" || url.hostname !== "res.cloudinary.com") return null;
  const match = url.pathname.match(new RegExp(`^/${CLOUD_NAME}/image/upload/(?:v\\d+/)?(.+?)(?:\\.[A-Za-z0-9]+)?$`));
  if (!match) return null;
  try { return decodeURIComponent(match[1]); } catch { return null; }
}

async function sha1Hex(text) {
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- Google APIs ----------

// JSON request with the service-account token; throws on an error status.
async function google(token, url, { method = "POST", body } = {}) {
  const init = { method, headers: { Authorization: `Bearer ${token}` } };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  if (!res.ok) {
    const text = await res.text();
    const error = new Error(`${method} ${url.split("?")[0]} failed (${res.status}): ${text}`);
    error.status = 502;
    error.publicMessage = res.status === 403
      ? "The carzzy-apps service account doesn't have permission for this. Use the firebase-adminsdk service account key."
      : `Google returned an error (${res.status}). Try again.`;
    throw error;
  }
  return res.json();
}

async function getDoc(token, path) {
  const res = await fetch(`${DOCS}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Firestore get ${path} failed (${res.status}): ${await res.text()}`);
  return res.json();
}

async function listCollection(token, collection) {
  const docs = [];
  let pageToken = "";
  do {
    const params = new URLSearchParams({ pageSize: "300" });
    if (pageToken) params.set("pageToken", pageToken);
    const page = await google(token, `${DOCS}/${collection}?${params}`, { method: "GET" });
    docs.push(...(page.documents || []));
    pageToken = page.nextPageToken || "";
  } while (pageToken);
  return docs;
}

let cachedToken = { value: null, expires: 0, account: "" };

// OAuth token for the service account: the exchange the Admin SDK does.
async function accessToken(env) {
  if (cachedToken.value && cachedToken.account === env.GAME_FIREBASE_SERVICE_ACCOUNT && Date.now() < cachedToken.expires) {
    return cachedToken.value;
  }
  let sa;
  try { sa = JSON.parse(env.GAME_FIREBASE_SERVICE_ACCOUNT); } catch { sa = null; }
  if (!sa?.client_email || !sa?.private_key) {
    const error = new Error("GAME_FIREBASE_SERVICE_ACCOUNT is not a service account JSON key");
    error.publicMessage = "GAME_FIREBASE_SERVICE_ACCOUNT on the admin Worker isn't a valid service account JSON key.";
    throw error;
  }
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const key = await crypto.subtle.importKey(
    "pkcs8", Uint8Array.from(atob(pem), (c) => c.charCodeAt(0)),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]
  );
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/identitytoolkit https://www.googleapis.com/auth/datastore",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600
  }));
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${header}.${claims}`));
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${header}.${claims}.${b64url(signature)}`
    })
  });
  if (!res.ok) {
    const error = new Error(`Service account token exchange failed (${res.status}): ${await res.text()}`);
    error.publicMessage = "Google refused the GAME_FIREBASE_SERVICE_ACCOUNT key. Generate a new key and update the secret.";
    throw error;
  }
  const data = await res.json();
  cachedToken = { value: data.access_token, expires: Date.now() + (data.expires_in - 300) * 1000, account: env.GAME_FIREBASE_SERVICE_ACCOUNT };
  return cachedToken.value;
}

// ---------- ID tokens (what auth.verifyIdToken does) ----------

let googleKeys = { keys: null, expires: 0 };

async function verifyIdToken(idToken) {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new Error("Malformed token");
  const header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
  const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
  if (header.alg !== "RS256") throw new Error("Bad alg");
  if (!googleKeys.keys || Date.now() > googleKeys.expires) {
    const res = await fetch("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com");
    if (!res.ok) throw new Error(`Could not fetch Google's signing keys (${res.status})`);
    const maxAge = Number((res.headers.get("Cache-Control") || "").match(/max-age=(\d+)/)?.[1]) || 3600;
    googleKeys = { keys: (await res.json()).keys, expires: Date.now() + maxAge * 1000 };
  }
  const jwk = googleKeys.keys.find((k) => k.kid === header.kid);
  if (!jwk) throw new Error("Unknown key");
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlDecode(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw new Error("Bad signature");
  const now = Math.floor(Date.now() / 1000);
  if (claims.aud !== PROJECT_ID || claims.iss !== `https://securetoken.google.com/${PROJECT_ID}`) throw new Error("Wrong project");
  if (typeof claims.sub !== "string" || !claims.sub || claims.sub.length > 128) throw new Error("Bad sub");
  if (!(claims.exp > now - 300) || !(claims.iat <= now + 300)) throw new Error("Expired");
  return claims;
}

// ---------- Helpers ----------

function str(value) {
  return typeof value?.stringValue === "string" ? value.stringValue : undefined;
}

function b64url(data) {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(text) {
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
  });
}
