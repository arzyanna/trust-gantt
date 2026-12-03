// ---------------------------------------------------------------------------
// Firebase settings
//
// Paste the firebaseConfig object from the Firebase console here (see
// FIREBASE_SETUP.md, step 2). These values are public by design; the access
// rules in firestore.rules are what protect the data.
//
// While this is null, the app runs in local mode: data stays in this browser.
// ---------------------------------------------------------------------------

export const firebaseConfig = {
  apiKey: 'AIzaSyDFY9TI7wu-BdaE_UedIfWTRa7DV_AiKDI',
  authDomain: 'trust-gantt.firebaseapp.com',
  projectId: 'trust-gantt',
  storageBucket: 'trust-gantt.firebasestorage.app',
  messagingSenderId: '1063501886892',
  appId: '1:1063501886892:web:d3b4125d6ab123fbd27609',
};

// ---------------------------------------------------------------------------

const params = new URLSearchParams(location.search);

// Which chart to open. Everyone shares "main" unless the link says otherwise,
// e.g. https://you.github.io/gantt/?chart=grant-proposal for a second chart.
const requested = params.get('chart') || 'main';
export const chartId = /^[\w-]{1,64}$/.test(requested) ? requested : 'main';

// For development only: add ?emulator to a localhost URL to use the local
// Firebase emulators instead of the real project.
export const useEmulators = params.has('emulator') && ['localhost', '127.0.0.1'].includes(location.hostname);

export const emulatorConfig = {
  apiKey: 'demo-key',
  authDomain: 'localhost',
  projectId: 'demo-gantt',
  appId: 'demo-app',
};
