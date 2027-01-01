# Carzzyapps Admin

A static Firebase Authentication and Cloud Firestore workspace for browsing Carzzy Apps submissions, managing launch countdowns, and editing the Rhythm Runner, Football and Hockey leaderboards.

## Configure Firebase

1. The dashboard is configured for the same Firebase project as `fdback/firebase-config.js` (`ca-feedback-89122`).
2. In the Firebase console, enable **Authentication → Email/Password** and create accounts. Any signed-in account in this Firebase project can access all feedback submissions and manage countdowns; this app does not include public sign-up.
3. The dashboard includes **Feedback** (`feedbackSubmissions`) and **Contact Form** (`contactSubmissions`) tabs. Both collections need read access for signed-in users in Firestore rules. The site's and admin workspace's rules files preserve submission validation, deny updates, and let signed-in accounts delete; deploy the appropriate rules file to Firebase separately after reviewing it.
4. The **Launch countdowns** workspace stores events in `launchCountdowns`. Deploy the updated local `firestore.rules` to the same Firebase project: signed-in users can create, edit, publish, and delete countdowns; visitors can read published countdowns only. The public listing and shareable event pages are at `https://www.carzzyapps.com/launch-countdowns/`.
   Add an optional HTTP(S) destination link to a countdown; its public page shows a **Now Live** button linking to that destination after the countdown ends.
5. Use **Add more tabs** to connect another top-level Firestore collection. Custom tabs are saved only in the current browser and the collection must permit reads for signed-in users.
6. The Rhythm Runner leaderboard lives in the separate `carzzy-apps` project. Enable Email/Password sign-in for both Firebase projects and use the same admin email and password for both; the admin workspace reuses the credentials from its single sign-in form, so there is no second sign-in. Because Firebase Auth accounts and UIDs are scoped to a project, allowlist the UID for this admin login in the game project's Firestore database by creating `adminUsers/{UID}` with `{ "enabled": true }`, and deploy the root repository's `firestore.rules` to `carzzy-apps`.
7. Add the admin site's hosting domain (for example, `admin.carzzyapps.com`) to **Authentication → Settings → Authorized domains** in the `carzzy-apps` project.
8. Serve or deploy this page over HTTP(S), such as with Firebase Hosting. Opening it directly as a `file:` URL does not support the Firebase module imports.
9. The **Rhythm Runner leaderboard** workspace lists every player's best score (`carzzyPlayers/{uid}.RRBest` in the `carzzy-apps` project, with names from `usernames` and ranks from `leaderboards/rhythmRunner`). Editing or deleting a score calls the main site's Worker (`POST https://www.carzzyapps.com/api/admin/rhythm-runner`), which checks `adminUsers` and also updates the public leaderboard document. Usernames are changed by players on their account page.
   The **Football leaderboard** workspace works the same way for each player's best single game (`footballScores/{uid}.best`, ranks from `leaderboards/footballBest`, edits through `POST /api/admin/football`). Deleting an entry sets the best game to 0; the player's next game can put them back on the board. The **Hockey leaderboard** workspace is the same with `hockeyScores`, `leaderboards/hockeyBest` and `POST /api/admin/hockey`.

10. The **Carzzy XP** workspace lists every player's XP (`xpPlayers` in the `carzzy-apps` project, joined with `usernames` for names) and lets the allowlisted admin set a player's total or add/subtract XP. Only the `xp` field is changed; streaks and bests stay with the Worker. Tick **Include players with no XP yet** to give XP to a signed-up player who hasn't earned any. It needs the main site's `firestore.rules`, which let `adminUsers` read `xpPlayers` and change only `xp`.

11. The **Users** workspace lists every Firebase Auth account in the `carzzy-apps` project (joined with `usernames/{uid}`), shows whether each email is verified, and lets an allowlisted admin change a player's **username** and **profile picture** in both Firebase Auth and Firestore. It runs server-side in `admin-users.js` (`POST /api/admin/users/list`, `/update`, `/photo`) with the Admin API: the Worker signs in as a service account, so it isn't limited by Firestore rules, and it checks `adminUsers/{uid}` first.
   - Username: sets the Auth display name and `usernames/{uid}.username`/`usernameLower`; refused if another account already has it (case-insensitive). Max 20 characters, no `/`.
   - Picture: upload one (cropped to a square, stored on Cloudinary tagged `profile-picture` with the player's UID, so they can still replace or remove it themselves) or paste an `https://` link, or remove it. Sets the Auth photo URL and `usernames/{uid}.photoURL`/`uploadedPhotoURL`/`originalPhotoURL`, and turns `useGooglePhoto` off. The picture it replaces is deleted from Cloudinary if it was uploaded for that player, or if it's an older upload with no player tag that isn't a contact attachment or football logo and no other player uses. Google photos and other links are never deleted. Pictures uploaded in the editor but not saved (cancelled, or replaced before saving) are deleted when the editor closes.
   - The player's entry on each `leaderboards/*` document is renamed / re-pictured in place.
   - Setup: in the Firebase console → `carzzy-apps` → Project settings → Service accounts, generate a private key and add the whole JSON as the GitHub repository secret `GAME_FIREBASE_SERVICE_ACCOUNT`; the deploy workflow copies it into the Worker. Uploads also need the Cloudinary secrets below.

## Announcements

The **Announcements** workspace writes popups for the www.carzzyapps.com home page: a layout (center card, full screen, bottom banner, corner card), title and message sizes, alignment, color and an optional button, with a live preview. They're in `announcements/{id}` in `ca-feedback-89122` and shown by `announcement-popup.js` in the main site repo, newest first, one per page load, until the visitor closes them. The preview's `.ap-*` styles in `index.html` mirror that script's, so change both together.

## Polls

The **Polls** workspace creates polls from a template (multiple choice, select all, yes or no, this or that, reaction, star rating, 0 to 10 scale, written answer) and shows their results.

- Polls are in `polls/{id}` in `ca-feedback-89122`, with one document per answer in `polls/{id}/votes`. An answer holds the choice (or text), the time, and the visitor's username if they were signed in on the site or "Guest" if not. The name is sent by the page, so it isn't proof of who answered. Only admins can read answers.
- A poll can have up to 10 questions, each with its own template. The first is in the poll's own fields; the rest are in `more` (template, type, options) and `moreQuestions` (wording), with their answers in `polls/{id}/questions/{1–9}/votes`. Visitors answer every question before anything is sent.
- An open poll pops up on the www.carzzyapps.com home page through `poll-popup.js` in the main site repo, which decides who sees it: visitors who haven't answered it in this browser and whose first visit was at least a day ago. Closing it hides it for a day.
- Visitors answer without signing in. Every signed-in account in this project is an admin, so never add visitor sign-in here (including anonymous sign-in).
- "One answer each" is remembered in the visitor's browser, so someone who clears their site data or uses another device can answer again.
- A poll's template and answers are locked once it has been opened. Closing keeps the results; deleting removes them.
- **View results** lists who answered each question, with a button to delete a single answer (for example, when someone asks for theirs to be removed).

## Deleting submissions

Open a Feedback or Contact Form submission and choose **Delete submission**. Contact messages can carry up to 5 attachments (images or videos) that the contact page uploaded to Cloudinary (tagged `contact-us`); they're stored in the `images` field, shown in the details and deleted with the message.

- Feedback is deleted straight from the page. Contact messages go through `worker.js` (`POST /api/contact-submissions/delete`), which reads and deletes the submission in Firestore with the admin's own sign-in, then deletes its Cloudinary images. It only deletes images listed on that submission that are tagged `contact-us`, so profile pictures are never touched.
- `firestore.rules` deploys automatically when it changes on `main` (`.github/workflows/deploy-firestore-rules.yml`, needs the `FEEDBACK_FIREBASE_SERVICE_ACCOUNT` secret). Its rules: signed-in accounts can delete `feedbackSubmissions` and `contactSubmissions`, and contact messages may include an `images` list.
- Give the Worker the Cloudinary API key and secret (Cloudinary console → Settings → API Keys), from this repo:
  add them as GitHub repository secrets `CLOUDINARY_API_KEY` and `CLOUDINARY_API_SECRET`; the deploy workflow copies them into the Worker.
  Until they're set, deleting a contact message that has images is refused and nothing is deleted.

**Access note:** every Firebase Auth account in this project can read and delete feedback and contact form documents (including submitters' names, email addresses, ratings, messages and attached images), and can manage countdowns. Keep account creation restricted to people you trust. The Feedback tab queries the newest 100 documents by `createdAt`. The Contact Form tab reads every document and sorts them by any recognized submission date; this also includes records that do not have a `createdAt` field. Opening a row shows every document field.

The Rhythm Runner leaderboard editor connects to the separate `carzzy-apps` project. Its read/write access is restricted by the `adminUsers` allowlist in that project's Firestore rules.
