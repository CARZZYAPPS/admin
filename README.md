# Carzzyapps Admin

A static Firebase Authentication and Cloud Firestore workspace for browsing Carzzy Apps submissions, managing launch countdowns, and correcting Crema Rush best scores.

## Configure Firebase

1. The dashboard is configured for the same Firebase project as `fdback/firebase-config.js` (`ca-feedback-89122`).
2. In the Firebase console, enable **Authentication → Email/Password** and create accounts. Any signed-in account in this Firebase project can access all feedback submissions and manage countdowns; this app does not include public sign-up.
3. The dashboard includes **Feedback** (`feedbackSubmissions`) and **Contact Form** (`contactSubmissions`) tabs. Both collections need read access for signed-in users in Firestore rules. The site's and admin workspace's rules files preserve submission validation, deny updates, and let signed-in accounts delete; deploy the appropriate rules file to Firebase separately after reviewing it.
4. The **Launch countdowns** workspace stores events in `launchCountdowns`. Deploy the updated local `firestore.rules` to the same Firebase project: signed-in users can create, edit, publish, and delete countdowns; visitors can read published countdowns only. The public listing and shareable event pages are at `https://www.carzzyapps.com/launch-countdowns/`.
   Add an optional HTTP(S) destination link to a countdown; its public page shows a **Now Live** button linking to that destination after the countdown ends.
5. Use **Add more tabs** to connect another top-level Firestore collection. Custom tabs are saved only in the current browser and the collection must permit reads for signed-in users.
6. To edit Crema Rush scores, enable Email/Password sign-in for both Firebase projects and use the same admin email and password for the admin workspace and the `carzzy-apps` project. The admin workspace reuses the credentials from its single sign-in form for both projects; there is no second Crema Rush sign-in. Because Firebase Auth accounts and UIDs are scoped to a project, allowlist the UID for this same admin login in the game project's Firestore database by creating `adminUsers/{UID}` with `{ "enabled": true }`. Deploy the root repository's `firestore.rules` to `carzzy-apps`. The editor can change a player's best shift score; player accounts cannot edit other players' scores. Admin edits are revisioned so a lower corrected score is not restored from the player's old local save.
7. Add the admin site's hosting domain (for example, `admin.carzzyapps.com`) to **Authentication → Settings → Authorized domains** in the `carzzy-apps` project.
8. Serve or deploy this page over HTTP(S), such as with Firebase Hosting. Opening it directly as a `file:` URL does not support the Firebase module imports.
9. The **Rhythm Runner leaderboard** workspace reads all `rhythmRunnerScores` records from the `carzzy-apps` project and lets the allowlisted admin edit or delete scores and usernames. Its edit form includes a random username generator. Deploy the root repository's `firestore.rules` and `submitRhythmRunnerScore` Cloud Function to that project; the public game calls the function to validate usernames and save best scores.

## Deleting submissions

Open a Feedback or Contact Form submission and choose **Delete submission**. Contact messages can carry up to 5 images that the contact page uploaded to Cloudinary (tagged `contact-us`); they're shown in the details and deleted with the message.

- Feedback is deleted straight from the page. Contact messages go through `worker.js` (`POST /api/contact-submissions/delete`), which reads and deletes the submission in Firestore with the admin's own sign-in, then deletes its Cloudinary images. It only deletes images listed on that submission that are tagged `contact-us`, so profile pictures are never touched.
- `firestore.rules` deploys automatically when it changes on `main` (`.github/workflows/deploy-firestore-rules.yml`, needs the `FEEDBACK_FIREBASE_SERVICE_ACCOUNT` secret). Its rules: signed-in accounts can delete `feedbackSubmissions` and `contactSubmissions`, and contact messages may include an `images` list.
- Give the Worker the Cloudinary API key and secret (Cloudinary console → Settings → API Keys), from this repo:
  add them as GitHub repository secrets `CLOUDINARY_API_KEY` and `CLOUDINARY_API_SECRET`; the deploy workflow copies them into the Worker.
  Until they're set, deleting a contact message that has images is refused and nothing is deleted.

Crema Rush progress records include the player's display username. Each successful game save and admin correction also writes an immutable `cremaRushScoreEvents` record in the same Firestore batch as the score update. The **Recent score activity** panel shows the latest 20 saves with their player, score details, timestamp, and admin email for corrections. Deploy the updated root `firestore.rules` to enable event writes and admin reads.

The score editor prioritizes `cremaRushNoGraphicsProgress` records and also
shows legacy `cremaRushProgress` records that have not yet been migrated by a
player opening the updated no-graphics game. The graphics/Tycoon game stores
saves separately in `cremaRushYesGraphicsSaves`; existing `cremaTycoonSaves`
documents are copied forward the next time their owner opens that game.

**Access note:** every Firebase Auth account in this project can read and delete feedback and contact form documents (including submitters' names, email addresses, ratings, messages and attached images), and can manage countdowns. Keep account creation restricted to people you trust. The Feedback tab queries the newest 100 documents by `createdAt`. The Contact Form tab reads up to 100 documents and sorts them by any recognized submission date; this also includes records that do not have a `createdAt` field. Opening a row shows every document field.

The Crema Rush score editor connects to the separate `carzzy-apps` project. Its score read/write access is restricted by the `adminUsers` allowlist in that project's Firestore rules; signed-in players can only edit their own game progress.
