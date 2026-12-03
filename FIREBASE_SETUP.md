# Firebase setup for the team Gantt chart

This sets up the free backend: a database that syncs live (Firestore), Google sign-in, and access rules that only let people on your member list read or edit the chart. It takes about 10–15 minutes and is done once.

> The Firebase console changes its layout from time to time. If a button isn't exactly where described, the section names (Authentication, Firestore Database, Project settings) stay the same.

---

## Step 1: Create the project

1. Go to <https://console.firebase.google.com> and sign in with a Google account.
   - If your UMN Google account is blocked from Firebase by the university admin, use a personal Gmail account. It only owns the project; teammates can still sign in with any Google account.
2. Click **Create a project** (or **Add project**).
3. Name it, e.g. `lab-gantt`. Firebase adds a suffix to make the project ID unique.
4. If offered **Gemini in Firebase** or **AI assistance**, you can turn it off. It isn't needed.
5. When asked about **Google Analytics**, turn it **off**. It isn't needed.
6. Click **Create project**, wait, then click **Continue**.

**Stay on the free Spark plan.** It has no billing account attached, so it can never charge you. If the free limits are ever hit, the app stops working until the next day. Do **not** upgrade to the Blaze plan.

---

## Step 2: Register the web app and copy its config

1. On the project overview page, click the **Web** icon (`</>`). It's under "Get started by adding Firebase to your app".
2. App nickname: `gantt-web`.
3. Leave **"Also set up Firebase Hosting"** unchecked, because GitHub Pages hosts the app.
4. Click **Register app**.
5. Firebase shows a code block containing a `firebaseConfig` object, like this:

   ```js
   const firebaseConfig = {
     apiKey: "AIza...",
     authDomain: "lab-gantt-xxxx.firebaseapp.com",
     projectId: "lab-gantt-xxxx",
     storageBucket: "lab-gantt-xxxx.firebasestorage.app",
     messagingSenderId: "1234567890",
     appId: "1:1234567890:web:abc123"
   };
   ```

   **Copy this object and save it.** It goes into the app's `config.js`.
   These values are public by design and safe to put in a public repo. The access rules in Step 5 protect the data, not these values.
6. Click **Continue to console**.

> You can find the config again later under ⚙️ **Project settings → General → Your apps**.

---

## Step 3: Turn on sign-in

1. Left sidebar: **Build → Authentication → Get started**.
2. **Sign-in method** tab → click **Google** → toggle **Enable**.
   - Public-facing name: e.g. `Lab Gantt`.
   - Support email: pick your email.
   - Click **Save**.
3. So people without a Google account can create one: click **Add new provider → Email/Password**, turn on the first switch (**Email/Password**), leave **Email link (passwordless sign-in)** off, and click **Save**.
4. *(Optional)* Under **Templates**, you can change the sender name and wording of the "confirm your email" and "reset password" messages. They come from `noreply@<your-project>.firebaseapp.com`, so tell people to check their spam folder.

---

## Step 4: Allow your website's address to sign people in

1. Still in **Authentication**, open the **Settings** tab → **Authorized domains**.
2. `localhost` is already listed, which lets me test locally.
3. Click **Add domain** and enter your GitHub Pages domain, **without** `https://` or any path:
   - Personal repo: `yourgithubname.github.io`
   - Org repo: `ivlab.github.io`
4. Click **Add**.

---

## Step 5: Create the database and lock it down

### 5a. Create Firestore

1. Left sidebar: **Build → Firestore Database → Create database**.
2. If asked for an edition, choose **Standard**.
3. Database ID: leave as `(default)`.
4. Location: choose **`nam5 (United States)`** or **`us-central1`**. **The location can't be changed later.**
5. Choose **Start in production mode**, which locks everything until the rules are added. Click **Create**.

### 5b. Paste the access rules

1. Go to the **Rules** tab of Firestore Database.
2. Replace everything there with the following, then click **Publish**. (The same rules are in [`firestore.rules`](firestore.rules) in this project. If you ever change one, change the other to match.)

```
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {

    // Signed in with a verified email address
    function signedIn() {
      return request.auth != null
        && request.auth.token.email != null
        && request.auth.token.email_verified == true;
    }

    function myEmail() {
      return request.auth.token.email.lower();
    }

    // Has a document in the members collection
    function isMember() {
      return signedIn()
        && exists(/databases/$(database)/documents/members/$(myEmail()));
    }

    // Member whose role is "admin"
    function isAdmin() {
      return isMember()
        && get(/databases/$(database)/documents/members/$(myEmail())).data.role == 'admin';
    }

    // Member list: members can see it; only admins can add or remove people
    match /members/{memberEmail} {
      allow read: if isMember();
      allow write: if isAdmin();
    }

    // Access requests: anyone signed in with a confirmed email can ask for
    // access for their own address. Only admins can see the list and act on it.
    match /accessRequests/{reqEmail} {
      allow create: if signedIn()
        && reqEmail == myEmail()
        && request.resource.data.keys().hasOnly(['email', 'name', 'requestedAt'])
        && request.resource.data.email == myEmail()
        && request.resource.data.name is string
        && request.resource.data.name.size() <= 100;
      allow read, delete: if isAdmin() || (signedIn() && reqEmail == myEmail());
      allow update: if false;
    }

    // Charts and everything inside them (tasks, people, etc.)
    match /charts/{chartId} {
      allow read, write: if isMember();
      match /{document=**} {
        allow read, write: if isMember();
      }
    }

    // Everything else is denied by default
  }
}
```

What these rules do:
- Only people listed in `members` can read or edit anything. Everyone else, including people who are signed in, sees nothing.
- Only admins can change the member list.
- Anyone signed in with a confirmed email address can file an access request for their own address. Only admins can see requests and approve or decline them.

---

## Step 6: Add yourself as the first admin

The Firebase console ignores the rules above, so you can create the first admin here.

1. Firestore Database → **Data** tab → **+ Start collection**.
2. Collection ID: `members` → **Next**.
3. Document ID: **your email address, all lowercase** (the one you'll sign in with).
4. Add fields:
   | Field | Type | Value |
   |---|---|---|
   | `role` | string | `admin` |
   | `name` | string | your name |
5. Click **Save**.

### Adding teammates

There are two ways, and neither needs the console:

- **They ask:** send them the link. They click **Create account** (or **Continue with Google**), confirm their email, and click **Ask for access**. Admins see **Members · 1 waiting** in the top bar and approve the request with one click.
- **You add them:** under **Members**, enter their email address. They can then sign in right away, with Google or with an email-and-password account for that address.

---

## Step 7: Connect the app

1. Open [`js/config.js`](js/config.js) and replace `export const firebaseConfig = null;` with the object from Step 2, e.g.
   ```js
   export const firebaseConfig = {
     apiKey: "AIza...",
     authDomain: "lab-gantt-xxxx.firebaseapp.com",
     projectId: "lab-gantt-xxxx",
     storageBucket: "lab-gantt-xxxx.firebasestorage.app",
     messagingSenderId: "1234567890",
     appId: "1:1234567890:web:abc123"
   };
   ```
2. Reload the app. You'll see a **Sign in with Google** screen. Sign in with the email you added in Step 6.
3. **Moving data you made in local mode:** local data isn't copied over automatically. Before step 1, click **Export** in the app to save a backup file. After signing in, click **Import** and choose that file.

**Never send or commit** anything from ⚙️ **Project settings → Service accounts**, such as "Generate new private key". Those are real secrets, and the app doesn't need them.

---

## Free-tier limits (Spark plan), for reference

| Resource | Free allowance | Typical team Gantt use |
|---|---|---|
| Firestore storage | 1 GiB | A few MB at most |
| Document reads | 50,000 / day | Hundreds to a few thousand |
| Document writes | 20,000 / day | Dozens to hundreds |
| Google sign-in | Free | — |

Check the current numbers at <https://firebase.google.com/pricing>, since free tiers can change.
