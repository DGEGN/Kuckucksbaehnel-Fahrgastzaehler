// ==========================================================
// Kuckucks-Bähnel Fahrgastzähler
// ==========================================================

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getFirestore, doc, getDoc, setDoc, updateDoc, onSnapshot,
  increment, collection, addDoc, serverTimestamp, query,
  orderBy, limit, deleteDoc, getDocs, where, deleteField
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import {
  getAuth, onAuthStateChanged, createUserWithEmailAndPassword,
  signInWithEmailAndPassword, signInAnonymously, signOut, sendPasswordResetEmail
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { LEKTIONEN } from "./lektionen.js";

// ---------------------------------------------------------
// TODO: Hier deine eigene Firebase-Projektkonfiguration eintragen.
// Firebase-Konsole -> Projekteinstellungen -> "Meine Apps" -> Web-App -> Konfiguration
// Diese Werte sind KEINE Geheimnisse, Zugriffsschutz erfolgt über die
// Firestore-Sicherheitsregeln (siehe firestore.rules / README.md).
// ---------------------------------------------------------
const firebaseConfig = {
  apiKey: "AIzaSyCpfHTMh8zx2hmcxjF-ayIjW0lFtJcBtSM",
  authDomain: "kuckuck-fahrkarten.firebaseapp.com",
  databaseURL: "https://kuckuck-fahrkarten-default-rtdb.europe-west1.firebasedatabase.app",
  projectId: "kuckuck-fahrkarten",
  storageBucket: "kuckuck-fahrkarten.firebasestorage.app",
  messagingSenderId: "732559401683",
  appId: "1:732559401683:web:dbfb8ef56c85c73de46a26"
};

const firebaseApp = initializeApp(firebaseConfig);
const db = getFirestore(firebaseApp);
const auth = getAuth(firebaseApp);

// currentUser wird beim Anmelden/Registrieren/Betrachter-Einstieg gesetzt,
// siehe Abschnitt "ANMELDUNG / REGISTRIERUNG". firebaseUser hält lediglich
// das zuletzt bekannte Firebase-Auth-Objekt nach, um beim Klick auf
// "Bearbeiter" zu prüfen, ob schon eine echte Anmeldung besteht.
let currentUser = null; // { uid, email, rolle }
let firebaseUser = null;

// Nur Konten mit dieser E-Mail-Domain dürfen sich als Bearbeiter registrieren.
// Hinweis: Das ist zusätzlich in firestore.rules serverseitig abgesichert –
// diese Prüfung hier ist nur für eine freundliche Fehlermeldung im Browser.
const ALLOWED_EMAIL_DOMAIN = "eisenbahnmuseum-neustadt.de";
function isAllowedEmailDomain(email) {
  return email.toLowerCase().endsWith("@" + ALLOWED_EMAIL_DOMAIN);
}

// ---------------------------------------------------------
// Konstanten & Hilfsfunktionen
// ---------------------------------------------------------
const KATEGORIE_LABEL = {
  einzelperson: "Einzelperson",
  familien: "Familie",
  gruppen: "Gruppe",
  // Legacy-Kategorien aus früheren Versionen (Aktivitätsprotokoll alter Fahrten)
  erwachsene: "Erwachsene",
  kinder: "Kinder"
};

// Summiert alle Fahrgast-Felder eines Fahrt-Dokuments, inkl. der alten
// Felder erwachsene/kinder, damit bereits erfasste Fahrten korrekt bleiben.
function computeTotal(d) {
  return clamp0(d.einzelperson) + clamp0(d.erwachsene) + clamp0(d.kinder) + clamp0(d.familien) + clamp0(d.gruppen);
}
const STANDORT_LABEL = { neustadt: "Neustadt", lambrecht: "Lambrecht", elmstein: "Elmstein" };
const ZUG_LABEL = { d3: "D3", d4: "D4", d5: "D5", d6: "D6", sonderzug: "Sonderzug" };
const LS_KEY = "kb_session_v1";
// Schulungsumgebung: eigene Sammlung "schulung_fahrten" (Unterordner wie bei echten
// Fahrten). Echte Fahrten und die Kassenapp bleiben davon völlig unberührt.
const SCHULUNG_KEY = "kb_schulung";
let schulungAktiv = false;
try {
  schulungAktiv = localStorage.getItem(SCHULUNG_KEY) === "1" || new URLSearchParams(location.search).has("schulung");
} catch (e) { /* ignore */ }
const fahrtenCol = () => (schulungAktiv ? "schulung_fahrten" : "fahrten");

function todayISO() {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit"
  });
  return fmt.format(new Date());
}

// Eine Fahrt gilt als archiviert, sobald ihr Fahrtag (Europe/Berlin) vorbei
// ist. Rein clientseitig zur sofortigen UI-Reaktion – die eigentliche
// Durchsetzung übernehmen die Firestore-Regeln (siehe firestore.rules).
function isFahrtArchiviert(fahrtagStr) {
  if (schulungAktiv) return false; // Übungsfahrten werden nie gesperrt
  return !!fahrtagStr && fahrtagStr < todayISO();
}
function formatDateDE(iso) {
  if (!iso) return "–";
  const [y, m, d] = iso.split("-");
  return `${d}.${m}.${y}`;
}
function formatTimeDE(ts) {
  if (!ts) return "";
  const date = ts.toDate ? ts.toDate() : new Date();
  return new Intl.DateTimeFormat("de-DE", {
    timeZone: "Europe/Berlin", hour: "2-digit", minute: "2-digit", second: "2-digit"
  }).format(date);
}
function clamp0(n) { return Math.max(0, n || 0); }

// ---------------------------------------------------------
// WAGEN-KATALOG
// ---------------------------------------------------------
// Wird live aus der Firestore-Collection "wagen" geladen (siehe
// subscribeToWagenKatalog). Admins pflegen die Wagen im Admin-Bereich der
// App (Name, Sitzplätze, Bild) – kein Code-Eingriff mehr nötig.
// ---------------------------------------------------------
let WAGEN = [];
let unsubWagenKatalog = null;
let sitzplatzReservePct = 0; // globaler Sitzplatz-Puffer in Prozent (0-99), von Admins gepflegt
let neustadtReserveFuerLambrecht = 0; // feste Platzanzahl, die in Neustadt für Lambrecht freigehalten wird
let unsubEinstellungen = null;
let editingWagenId = null; // null = Neuanlage im Admin-Bereich, sonst Bearbeiten-Modus
let selectedWagen = new Set();

// ---------------------------------------------------------
// DOM-Referenzen
// ---------------------------------------------------------
const el = (id) => document.getElementById(id);

const roleChoiceScreen = el("roleChoice");
const chooseBearbeiterBtn = el("chooseBearbeiter");
const chooseBetrachterBtn = el("chooseBetrachter");
const roleChoiceError = el("roleChoiceError");

const authScreen = el("auth");
const authModeGroup = el("authModeGroup");
const authBackBtn = el("authBack");
const loginFormEl = el("loginForm");
const registerFormEl = el("registerForm");
const loginEmailInput = el("loginEmail");
const loginPasswordInput = el("loginPassword");
const loginBtn = el("loginBtn");
const forgotPasswordBtn = el("forgotPasswordBtn");
const registerEmailInput = el("registerEmail");
const registerPasswordInput = el("registerPassword");
const registerPasswordRepeatInput = el("registerPasswordRepeat");
const registerBtn = el("registerBtn");
const authInfo = el("authInfo");
const authError = el("authError");

const pendingScreen = el("pending");
const pendingEmailEl = el("pendingEmail");
const pendingRefreshBtn = el("pendingRefreshBtn");
const pendingGuestBtn = el("pendingGuestBtn");
const pendingLogoutBtn = el("pendingLogoutBtn");
const pendingInfo = el("pendingInfo");

const adminScreen = el("admin");
const adminList = el("adminList");
const adminBackBtn = el("adminBack");
const openAdminBtn = el("openAdmin");
const adminWagenList = el("adminWagenList");
const adminWagenNameInput = el("adminWagenName");
const adminWagenSitzplaetzeInput = el("adminWagenSitzplaetze");
const adminWagenFileInput = el("adminWagenBild");
const adminWagenFileNameEl = el("adminWagenFileName");
const adminWagenPufferInput = el("adminWagenPuffer");
const adminWagenSaveBtn = el("adminWagenSaveBtn");
const adminWagenCancelBtn = el("adminWagenCancelBtn");
const adminWagenInfo = el("adminWagenInfo");
const adminWagenError = el("adminWagenError");
const adminPufferPctInput = el("adminPufferPct");
const adminLambrechtReserveInput = el("adminLambrechtReserve");
const adminPufferSaveBtn = el("adminPufferSaveBtn");
const adminPufferInfo = el("adminPufferInfo");
const adminPufferError = el("adminPufferError");

const impressumOverlay = el("impressumOverlay");
const impressumCloseBtn = el("impressumClose");
const fullOverlay = el("fullOverlay");
const fullOverlayCloseBtn = el("fullOverlayClose");
const openImpressumBtns = document.querySelectorAll(".open-impressum-link");

const setupScreen = el("setup");
const appScreen = el("app");
const viewerScreen = el("viewer");
const viewerArchivBanner = el("viewerArchivBanner");
const accountRow = el("accountRow");
const accountEmail = el("accountEmail");
const logoutBtn = el("logoutBtn");
const logoutBtnApp = el("logoutBtnApp");
const setupBackToRoleBtn = el("setupBackToRole");
const fahrtagInput = el("fahrtag");
const withSonderzugInput = el("withSonderzug");
const standortGroup = el("standortGroup");
const sitzplaetzeInput = el("sitzplaetze");
const wagenGrid = el("wagenGrid");
const wagenTotalSeatsEl = el("wagenTotalSeats");
const wagenReserveHintEl = el("wagenReserveHint");
const toggleSeatOverrideBtn = el("toggleSeatOverride");
const seatOverrideField = el("seatOverrideField");
const sitzplaetzeOverrideInput = el("sitzplaetzeOverride");
const kasseInput = el("kasseInput");
const startBtn = el("startBtn");
const setupInfo = el("setupInfo");
const setupError = el("setupError");
const existingTripsList = el("existingTripsList");
const toggleNewTripBtn = el("toggleNewTrip");
const newTripForm = el("newTripForm");
const newTripDivider = el("newTripDivider");

const fahrtagLabel = el("fahrtagLabel");
const zugLabel = el("zugLabel");
const standortLabel = el("standortLabel");
const kasseLabel = el("kasseLabel");
const changeSessionBtn = el("changeSession");
const previewViewerBtn = el("previewViewerBtn");
const connStatus = el("connStatus");

const seatsBanner = el("seatsBanner");
const archivBanner = el("archivBanner");
const totalTodayEl = el("totalToday");
const seatsTotalEl = el("seatsTotal");
const seatsFreeEl = el("seatsFree");
const seatsFreeLabel = el("seatsFreeLabel");
const seatsReservedEl = el("seatsReserved");
const seatsWarningBadge = el("seatsWarningBadge");
const editSeatsBtn = el("editSeatsBtn");
const reservationsList = el("reservationsList");
const reservationNameInput = el("reservationName");
const reservationAnzahlInput = el("reservationAnzahl");
const reservationAddBtn = el("reservationAdd");
const newTripReservationsList = el("newTripReservationsList");
const resEditOverlay = el("resEditOverlay");
const resEditNameInput = el("resEditName");
const resEditAnzahlInput = el("resEditAnzahl");
const resEditSaveBtn = el("resEditSave");
const resEditCancelBtn = el("resEditCancel");
let resEditTarget = null; // { type: "live", id } | { type: "new", index }
const newTripResNameInput = el("newTripResName");
const newTripResAnzahlInput = el("newTripResAnzahl");
const newTripResKinderInput = el("newTripResKinder");
const reservationKinderInput = el("reservationKinder");
const resEditKinderInput = el("resEditKinder");
const reservationArtInput = el("reservationArt");
const newTripResArtInput = el("newTripResArt");
const resEditArtInput = el("resEditArt");
const newTripResAddBtn = el("newTripResAdd");
const viewerReservedEl = el("viewerReserved");

const countEinzelperson = el("countEinzelperson");
const countFamilien = el("countFamilien");
const countGruppen = el("countGruppen");

const cardEinzelperson = el("cardEinzelperson");
const cardFamilie = el("cardFamilie");
const familieAndereAnzahl = el("familieAndereAnzahl");
const minusEinzelperson = el("minusEinzelperson");
const minusFamilien = el("minusFamilien");
const minusGruppen = el("minusGruppen");

const gruppeMinus = el("gruppeMinus");
const gruppePlus = el("gruppePlus");
const gruppeDisplay = el("gruppeDisplay");
const gruppeAdd = el("gruppeAdd");

const activityList = el("activityList");
const undoLastBtn = el("undoLast");
const exportReportBtn = el("exportReportBtn");
const historyBody = el("historyBody");
const exportCsvBtn = el("exportCsv");
const resetDayBtn = el("resetDay");

const toastEl = el("toast");
const confirmDialog = el("confirmDialog");
const confirmText = el("confirmText");
const confirmOk = el("confirmOk");
const confirmCancel = el("confirmCancel");

const numpadOverlay = el("numpadOverlay");
const numpadTitle = el("numpadTitle");
const numpadDisplay = el("numpadDisplay");
const numpadOk = el("numpadOk");
const numpadCancel = el("numpadCancel");

// Viewer-Screen (Betrachter)
const viewerChangeSessionBtn = el("viewerChangeSession");
const backToEditorBtn = el("backToEditorBtn");
const viewerFahrtagLabel = el("viewerFahrtagLabel");
const viewerZugLabel = el("viewerZugLabel");
const viewerStandortLabel = el("viewerStandortLabel");
const viewerConnStatus = el("viewerConnStatus");
const viewerOccupiedEl = el("viewerOccupied");
const viewerTotalSeatsEl = el("viewerTotalSeats");
const viewerFreeEl = el("viewerFree");
const viewerFreeLabel = el("viewerFreeLabel");
const viewerWarning = el("viewerWarning");

// Wagen-/Sitzplatz-Nachbearbeitung
const wagenEditOverlay = el("wagenEditOverlay");
const wagenEditGrid = el("wagenEditGrid");
const wagenEditTotalSeatsEl = el("wagenEditTotalSeats");
const wagenEditReserveHintEl = el("wagenEditReserveHint");
const toggleSeatEditOverrideBtn = el("toggleSeatEditOverride");
const seatEditOverrideField = el("seatEditOverrideField");
const sitzplaetzeEditOverrideInput = el("sitzplaetzeEditOverride");
const wagenEditCancel = el("wagenEditCancel");
const wagenEditSave = el("wagenEditSave");

// ---------------------------------------------------------
// Zustand
// ---------------------------------------------------------
let session = null;        // {fahrtag, standort, kasse, sitzplaetze, rolle}
let docRef = null;
let unsubDoc = null;
let unsubActivity = null;
let unsubHistory = null;
let unsubSetupList = null;
let newTripVisible = false;
let selectedStandort = null;
let pendingGruppe = 1;
let numpadValue = "";
let numpadOnConfirm = null;
let latestHistoryRows = [];
let currentTripData = null;   // letzter bekannter Snapshot-Inhalt der aktiven Fahrt
let unsubReservierungen = null;
let unsubOnline = [];            // Listener auf die Online-Tickets der Kassenapp
let onlineByStandort = {};       // Personen je Standort-Dokument
let currentReservations = [];   // vorreservierte Gruppen der aktiven Fahrt
let reservedSum = 0;            // Summe der noch nicht bestätigten Reservierungen
let pendingNewTripReservations = []; // Reservierungen, die beim Anlegen einer neuen Fahrt gesammelt werden
let selectedWagenEdit = new Set();
let unsubAdminList = null;
let lastWarnLevel = null; // verfolgt die zuletzt gesehene Belegungsstufe dieser Fahrt
// Welcher Bildschirm gerade angezeigt wird ("bearbeiter" | "betrachter").
// Kann während einer aktiven Sitzung vom eigentlichen session.rolle abweichen,
// wenn ein Bearbeiter kurz in die Betrachter-Vorschau wechselt.
let displayMode = null;

// ===========================================================
// ROLLENWAHL / ANMELDUNG / REGISTRIERUNG
// ===========================================================
function initAuthScreen() {
  chooseBearbeiterBtn.addEventListener("click", onChooseBearbeiter);
  chooseBetrachterBtn.addEventListener("click", onChooseBetrachter);
  authBackBtn.addEventListener("click", () => showOnly(roleChoiceScreen));
  setupBackToRoleBtn.addEventListener("click", () => showOnly(roleChoiceScreen));

  authModeGroup.querySelectorAll(".toggle-btn").forEach((btn) => {
    btn.addEventListener("click", () => setAuthMode(btn.dataset.mode));
  });
  loginBtn.addEventListener("click", doLogin);
  registerBtn.addEventListener("click", doRegister);
  forgotPasswordBtn.addEventListener("click", doPasswordReset);
  logoutBtn.addEventListener("click", doLogout);
  logoutBtnApp.addEventListener("click", doLogout);

  pendingRefreshBtn.addEventListener("click", () => {
    if (firebaseUser) checkApprovalAndEnter(firebaseUser);
  });
  pendingGuestBtn.addEventListener("click", viewAsBetrachterWhilePending);
  pendingLogoutBtn.addEventListener("click", doLogout);

  openAdminBtn.addEventListener("click", openAdminPanel);
  adminBackBtn.addEventListener("click", closeAdminPanel);
  adminWagenSaveBtn.addEventListener("click", saveWagenForm);
  adminWagenCancelBtn.addEventListener("click", cancelEditWagen);
  adminWagenFileInput.addEventListener("change", () => {
    adminWagenFileNameEl.textContent = adminWagenFileInput.files[0]?.name || "";
  });
  adminPufferSaveBtn.addEventListener("click", saveSitzplatzReserve);

  openImpressumBtns.forEach((btn) => btn.addEventListener("click", () => impressumOverlay.classList.remove("hidden")));
  impressumCloseBtn.addEventListener("click", () => impressumOverlay.classList.add("hidden"));
  fullOverlayCloseBtn.addEventListener("click", () => { fullOverlay.classList.add("hidden"); stopAlertSound(); });

  onAuthStateChanged(auth, (user) => { firebaseUser = user; });
}

// Zeigt genau einen der Hauptbildschirme, versteckt alle anderen.
function showOnly(target) {
  [roleChoiceScreen, authScreen, pendingScreen, setupScreen, adminScreen, appScreen, viewerScreen].forEach((s) => {
    s.classList.toggle("hidden", s !== target);
  });
  if (target === roleChoiceScreen) { roleChoiceError.textContent = ""; }
}

async function onChooseBearbeiter() {
  roleChoiceError.textContent = "";
  if (firebaseUser && !firebaseUser.isAnonymous) {
    chooseBearbeiterBtn.disabled = true;
    try {
      await checkApprovalAndEnter(firebaseUser);
    } finally {
      chooseBearbeiterBtn.disabled = false;
    }
  } else {
    showAuthError(""); showAuthInfo("");
    setAuthMode("login");
    showOnly(authScreen);
  }
}

// Prüft, ob das Konto von einem Admin freigeschaltet wurde, und zeigt
// je nach Ergebnis den Setup- oder den Warte-auf-Freigabe-Screen.
async function checkApprovalAndEnter(user) {
  try {
    const snap = await getDoc(doc(db, "benutzer", user.uid));
    const freigegeben = snap.exists() && snap.data().freigegeben === true;
    if (freigegeben) {
      currentUser = { uid: user.uid, email: user.email, rolle: "bearbeiter" };
      enterSetupForRole("bearbeiter");
    } else {
      showPendingScreen(user.email);
    }
  } catch (err) {
    roleChoiceError.textContent = "Fehler beim Prüfen des Kontos: " + err.message;
  }
}

function showPendingScreen(email) {
  pendingEmailEl.textContent = email || "";
  pendingInfo.textContent = "";
  showOnly(pendingScreen);
}

function viewAsBetrachterWhilePending() {
  if (!firebaseUser) return;
  currentUser = { uid: firebaseUser.uid, email: firebaseUser.isAnonymous ? null : firebaseUser.email, rolle: "betrachter" };
  enterSetupForRole("betrachter");
}

async function onChooseBetrachter() {
  roleChoiceError.textContent = "";
  chooseBetrachterBtn.disabled = true;
  try {
    const user = auth.currentUser || (await signInAnonymously(auth)).user;
    currentUser = { uid: user.uid, email: user.isAnonymous ? null : user.email, rolle: "betrachter" };
    enterSetupForRole("betrachter");
  } catch (err) {
    roleChoiceError.textContent = "Verbindung fehlgeschlagen: " + err.message;
  } finally {
    chooseBetrachterBtn.disabled = false;
  }
}

function setAuthMode(mode) {
  authModeGroup.querySelectorAll(".toggle-btn").forEach((b) => b.classList.toggle("active", b.dataset.mode === mode));
  loginFormEl.classList.toggle("hidden", mode !== "login");
  registerFormEl.classList.toggle("hidden", mode !== "register");
  showAuthError(""); showAuthInfo("");
}

function showAuthError(msg) { authError.textContent = msg; }
function showAuthInfo(msg) { authInfo.textContent = msg; }

function authErrorMessage(err) {
  const map = {
    "auth/invalid-email": "Die E-Mail-Adresse ist ungültig.",
    "auth/user-disabled": "Dieses Konto wurde deaktiviert.",
    "auth/user-not-found": "Kein Konto mit dieser E-Mail gefunden.",
    "auth/wrong-password": "Falsches Passwort.",
    "auth/invalid-credential": "E-Mail oder Passwort ist falsch.",
    "auth/email-already-in-use": "Für diese E-Mail existiert bereits ein Konto.",
    "auth/weak-password": "Das Passwort ist zu schwach (mind. 6 Zeichen).",
    "auth/too-many-requests": "Zu viele Versuche. Bitte kurz warten und erneut versuchen.",
    "auth/network-request-failed": "Netzwerkfehler. Bitte Internetverbindung prüfen."
  };
  return map[err.code] || ("Fehler: " + err.message);
}

async function doLogin() {
  showAuthError(""); showAuthInfo("");
  const email = loginEmailInput.value.trim();
  const password = loginPasswordInput.value;
  if (!email || !password) { showAuthError("Bitte E-Mail und Passwort eingeben."); return; }

  loginBtn.disabled = true; loginBtn.textContent = "Anmelden…";
  try {
    const cred = await signInWithEmailAndPassword(auth, email, password);
    firebaseUser = cred.user;
    await checkApprovalAndEnter(cred.user);
  } catch (err) {
    showAuthError(authErrorMessage(err));
  } finally {
    loginBtn.disabled = false; loginBtn.textContent = "Anmelden";
  }
}

async function doRegister() {
  showAuthError(""); showAuthInfo("");
  const email = registerEmailInput.value.trim();
  const password = registerPasswordInput.value;
  const passwordRepeat = registerPasswordRepeatInput.value;

  if (!email || !password) { showAuthError("Bitte E-Mail und Passwort eingeben."); return; }
  if (!isAllowedEmailDomain(email)) {
    showAuthError(`Registrierung ist nur mit einer @${ALLOWED_EMAIL_DOMAIN}-E-Mail-Adresse möglich.`);
    return;
  }
  if (password.length < 6) { showAuthError("Das Passwort muss mindestens 6 Zeichen lang sein."); return; }
  if (password !== passwordRepeat) { showAuthError("Die Passwörter stimmen nicht überein."); return; }

  registerBtn.disabled = true; registerBtn.textContent = "Konto wird erstellt…";
  try {
    const cred = await createUserWithEmailAndPassword(auth, email, password);
    firebaseUser = cred.user;
    await setDoc(doc(db, "benutzer", cred.user.uid), {
      email: cred.user.email,
      freigegeben: false,
      erstellt: serverTimestamp()
    });
    showPendingScreen(cred.user.email);
  } catch (err) {
    showAuthError(authErrorMessage(err));
  } finally {
    registerBtn.disabled = false; registerBtn.textContent = "Konto erstellen";
  }
}

async function doPasswordReset() {
  showAuthError(""); showAuthInfo("");
  const email = loginEmailInput.value.trim();
  if (!email) { showAuthError("Bitte zuerst deine E-Mail-Adresse im Feld oben eingeben."); return; }
  try {
    await sendPasswordResetEmail(auth, email);
    showAuthInfo("Falls ein Konto mit dieser E-Mail existiert, wurde eine E-Mail zum Zurücksetzen verschickt.");
  } catch (err) {
    showAuthError(authErrorMessage(err));
  }
}

async function doLogout() {
  try {
    stopArchivWatch();
    if (unsubDoc) { unsubDoc(); unsubDoc = null; }
    if (unsubActivity) { unsubActivity(); unsubActivity = null; }
    if (unsubHistory) { unsubHistory(); unsubHistory = null; }
    if (unsubSetupList) { unsubSetupList(); unsubSetupList = null; }
    if (unsubAdminList) { unsubAdminList(); unsubAdminList = null; }
    if (unsubReservierungen) { unsubReservierungen(); unsubReservierungen = null; }
    stopOnlineTickets();
    if (unsubWagenKatalog) { unsubWagenKatalog(); unsubWagenKatalog = null; }
    if (unsubEinstellungen) { unsubEinstellungen(); unsubEinstellungen = null; }
    docRef = null; currentTripData = null; session = null; currentUser = null;
    currentReservations = []; reservedSum = 0; WAGEN = []; sitzplatzReservePct = 0; neustadtReserveFuerLambrecht = 0;
    fullOverlay.classList.add("hidden");
    await signOut(auth);
    showOnly(roleChoiceScreen);
  } catch (err) {
    showToast("Fehler beim Abmelden: " + err.message);
  }
}

// ---------------------------------------------------------
// Admin-Bereich (Bearbeiter-Konten freigeben)
// ---------------------------------------------------------
async function checkAdminStatus() {
  if (!currentUser || currentUser.rolle !== "bearbeiter") {
    openAdminBtn.classList.add("hidden");
    return;
  }
  try {
    const snap = await getDoc(doc(db, "admins", currentUser.uid));
    currentUser.istAdmin = snap.exists();
  } catch (e) {
    currentUser.istAdmin = false;
  }
  openAdminBtn.classList.toggle("hidden", !currentUser.istAdmin);
}

function openAdminPanel() {
  showOnly(adminScreen);
  adminList.innerHTML = '<p class="trip-empty">Lade Konten…</p>';
  const q = query(collection(db, "benutzer"));
  unsubAdminList = onSnapshot(q, renderAdminList, () => {
    adminList.innerHTML = '<p class="trip-empty">Konten konnten nicht geladen werden.</p>';
  });
  cancelEditWagen();
  renderAdminWagenList();
}

function closeAdminPanel() {
  if (unsubAdminList) { unsubAdminList(); unsubAdminList = null; }
  cancelEditWagen();
  showOnly(setupScreen);
}

function renderAdminList(snap) {
  const pending = [];
  const approved = [];
  snap.forEach((docSnap) => {
    const data = docSnap.data();
    (data.freigegeben ? approved : pending).push({ id: docSnap.id, email: data.email || "(unbekannt)" });
  });

  let html = `<h2 class="trip-heading">Warten auf Freigabe (${pending.length})</h2>`;
  if (!pending.length) {
    html += `<p class="trip-empty">Keine offenen Anfragen.</p>`;
  } else {
    html += `<div class="admin-list">` + pending.map((u) => `
      <div class="admin-item">
        <span class="admin-email">${escapeHtml(u.email)}</span>
        <button type="button" class="btn btn-brass btn-small" data-approve="${u.id}">Freigeben</button>
      </div>`).join("") + `</div>`;
  }

  html += `<h2 class="trip-heading admin-approved-heading">Freigegebene Bearbeiter (${approved.length})</h2>`;
  if (!approved.length) {
    html += `<p class="trip-empty">Noch niemand freigegeben.</p>`;
  } else {
    html += `<div class="admin-list">` + approved.map((u) => `
      <div class="admin-item">
        <span class="admin-email">${escapeHtml(u.email)}</span>
        <button type="button" class="btn btn-danger-outline btn-small" data-revoke="${u.id}">Sperren</button>
      </div>`).join("") + `</div>`;
  }

  adminList.innerHTML = html;
  adminList.querySelectorAll("[data-approve]").forEach((btn) => {
    btn.addEventListener("click", () => setFreigabe(btn.dataset.approve, true));
  });
  adminList.querySelectorAll("[data-revoke]").forEach((btn) => {
    btn.addEventListener("click", () => setFreigabe(btn.dataset.revoke, false));
  });
}

async function setFreigabe(uid, wert) {
  try {
    await updateDoc(doc(db, "benutzer", uid), { freigegeben: wert, aktualisiert: serverTimestamp() });
    showToast(wert ? "Konto freigegeben." : "Konto gesperrt.");
  } catch (err) {
    showToast("Fehler: " + err.message);
  }
}

// ---------------------------------------------------------
// Wagen-Katalog verwalten (Admin-Bereich)
// ---------------------------------------------------------
function subscribeToWagenKatalog() {
  const q = query(collection(db, "wagen"), orderBy("erstellt", "asc"));
  unsubWagenKatalog = onSnapshot(q, (snap) => {
    WAGEN = [];
    snap.forEach((docSnap) => WAGEN.push({ id: docSnap.id, ...docSnap.data() }));
    renderWagenGrid();
    if (!adminScreen.classList.contains("hidden")) renderAdminWagenList();
  }, () => {
    showToast("Wagen-Katalog konnte nicht geladen werden.");
  });
}

function renderAdminWagenList() {
  if (!WAGEN.length) {
    adminWagenList.innerHTML = '<p class="trip-empty">Noch keine Wagen angelegt.</p>';
    return;
  }
  adminWagenList.innerHTML = "";
  WAGEN.forEach((w) => {
    const pufferAn = w.pufferAnwenden !== false;
    const item = document.createElement("div");
    item.className = "admin-wagen-item";
    item.innerHTML = `
      <img src="${w.bild}" class="admin-wagen-thumb" alt="${escapeHtml(w.name)}">
      <div class="admin-wagen-meta">
        <span class="admin-wagen-name">${escapeHtml(w.name)}</span>
        <span class="admin-wagen-seats">${clamp0(w.sitzplaetze)} Plätze</span>
        <span class="admin-wagen-puffer-badge ${pufferAn ? "" : "aus"}">${pufferAn ? "Puffer aktiv" : "Ohne Puffer"}</span>
      </div>
      <button type="button" class="btn btn-ghost btn-small" data-edit-wagen="${w.id}">✏️</button>
      <button type="button" class="btn btn-danger-outline btn-small" data-delete-wagen="${w.id}">🗑</button>
    `;
    adminWagenList.appendChild(item);
  });
  adminWagenList.querySelectorAll("[data-edit-wagen]").forEach((btn) => {
    btn.addEventListener("click", () => startEditWagen(btn.dataset.editWagen));
  });
  adminWagenList.querySelectorAll("[data-delete-wagen]").forEach((btn) => {
    btn.addEventListener("click", () => deleteWagen(btn.dataset.deleteWagen));
  });
}

function startEditWagen(wagenId) {
  const w = WAGEN.find((x) => x.id === wagenId);
  if (!w) return;
  editingWagenId = wagenId;
  adminWagenNameInput.value = w.name;
  adminWagenSitzplaetzeInput.value = w.sitzplaetze;
  adminWagenFileInput.value = "";
  adminWagenFileNameEl.textContent = "Bild unverändert lassen oder neues Bild wählen";
  adminWagenPufferInput.checked = w.pufferAnwenden !== false;
  adminWagenSaveBtn.textContent = "Änderungen speichern";
  adminWagenCancelBtn.classList.remove("hidden");
  adminWagenError.textContent = ""; adminWagenInfo.textContent = "";
  adminWagenNameInput.scrollIntoView({ behavior: "smooth", block: "center" });
}

function cancelEditWagen() {
  editingWagenId = null;
  adminWagenNameInput.value = "";
  adminWagenSitzplaetzeInput.value = "";
  adminWagenFileInput.value = "";
  adminWagenFileNameEl.textContent = "";
  adminWagenPufferInput.checked = true;
  adminWagenSaveBtn.textContent = "+ Wagen hinzufügen";
  adminWagenCancelBtn.classList.add("hidden");
  adminWagenError.textContent = ""; adminWagenInfo.textContent = "";
}

function deleteWagen(wagenId) {
  openConfirm(
    "Diesen Wagen wirklich löschen? Falls er in bestehenden Fahrten verwendet wird, verschwindet er dort einfach aus der Auswahl.",
    async () => {
      try {
        await deleteDoc(doc(db, "wagen", wagenId));
        showToast("Wagen gelöscht.");
        if (editingWagenId === wagenId) cancelEditWagen();
      } catch (err) {
        showToast("Fehler: " + err.message);
      }
    },
    "Ja, löschen"
  );
}

// Verkleinert/komprimiert ein Bild im Browser (Canvas), damit es sicher
// als Base64-Data-URI in ein Firestore-Dokument passt (Limit ca. 1 MB).
function compressImageFile(file, maxWidth, quality) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Datei konnte nicht gelesen werden."));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error("Datei ist kein gültiges Bild."));
      img.onload = () => {
        const scale = Math.min(1, maxWidth / img.width);
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w; canvas.height = h;
        canvas.getContext("2d").drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL("image/jpeg", quality));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

async function getCompressedWagenImage(file) {
  // Mehrere Qualitätsstufen probieren, bis das Ergebnis sicher unter dem
  // Firestore-Dokumentlimit liegt.
  const stufen = [[480, 0.72], [360, 0.6], [280, 0.5], [200, 0.4]];
  for (const [maxWidth, quality] of stufen) {
    const dataUrl = await compressImageFile(file, maxWidth, quality);
    if (dataUrl.length < 700000) return dataUrl;
  }
  throw new Error("Das Bild ist auch verkleinert noch zu groß. Bitte ein anderes Foto versuchen.");
}

async function saveWagenForm() {
  adminWagenError.textContent = ""; adminWagenInfo.textContent = "";
  const name = adminWagenNameInput.value.trim();
  const sitzplaetze = parseInt(adminWagenSitzplaetzeInput.value, 10);
  const file = adminWagenFileInput.files[0] || null;
  const pufferAnwenden = adminWagenPufferInput.checked;

  if (!name) { adminWagenError.textContent = "Bitte einen Namen eingeben."; return; }
  if (!sitzplaetze || sitzplaetze < 1) { adminWagenError.textContent = "Bitte eine gültige Sitzplatzzahl eingeben."; return; }
  if (!editingWagenId && !file) { adminWagenError.textContent = "Bitte ein Bild auswählen."; return; }

  const wasEditing = !!editingWagenId;
  adminWagenSaveBtn.disabled = true;
  adminWagenSaveBtn.textContent = wasEditing ? "Speichert…" : "Wird hinzugefügt…";
  try {
    let bild = null;
    if (file) bild = await getCompressedWagenImage(file);

    if (wasEditing) {
      const updateData = { name, sitzplaetze, pufferAnwenden };
      if (bild) updateData.bild = bild;
      await updateDoc(doc(db, "wagen", editingWagenId), updateData);
      showToast("Wagen aktualisiert.");
    } else {
      await addDoc(collection(db, "wagen"), { name, sitzplaetze, bild, pufferAnwenden, erstellt: serverTimestamp() });
      showToast("Wagen hinzugefügt.");
    }
    cancelEditWagen();
  } catch (err) {
    adminWagenError.textContent = "Fehler: " + err.message;
  } finally {
    adminWagenSaveBtn.disabled = false;
    adminWagenSaveBtn.textContent = wasEditing ? "Änderungen speichern" : "+ Wagen hinzufügen";
  }
}

// ---------------------------------------------------------
// Globaler Sitzplatz-Puffer (in %) und Standort-Reserve, von Admins gepflegt
// ---------------------------------------------------------
function subscribeToEinstellungen() {
  unsubEinstellungen = onSnapshot(doc(db, "einstellungen", "global"), (snap) => {
    const data = snap.exists() ? snap.data() : {};
    sitzplatzReservePct = clamp0(data.sitzplatzReservePct);
    neustadtReserveFuerLambrecht = clamp0(data.neustadtReserveFuerLambrecht);
    if (adminPufferPctInput) adminPufferPctInput.value = sitzplatzReservePct;
    if (adminLambrechtReserveInput) adminLambrechtReserveInput.value = neustadtReserveFuerLambrecht;
    // Bereits sichtbare Wagen-Summen mit dem aktuellen Puffer neu berechnen
    updateWagenTotal();
    if (!wagenEditOverlay.classList.contains("hidden")) updateWagenEditTotal();
    renderCounts();
  }, () => {
    showToast("Sitzplatz-Puffer konnte nicht geladen werden.");
  });
}

async function saveSitzplatzReserve() {
  adminPufferError.textContent = ""; adminPufferInfo.textContent = "";
  const pct = parseInt(adminPufferPctInput.value, 10);
  const lambrechtReserve = parseInt(adminLambrechtReserveInput.value, 10) || 0;
  if (isNaN(pct) || pct < 0 || pct > 99) {
    adminPufferError.textContent = "Bitte beim Sitzplatz-Puffer einen Wert zwischen 0 und 99 eingeben.";
    return;
  }
  if (lambrechtReserve < 0) {
    adminPufferError.textContent = "Die Platzreserve für Lambrecht darf nicht negativ sein.";
    return;
  }
  adminPufferSaveBtn.disabled = true;
  adminPufferSaveBtn.textContent = "Speichert…";
  try {
    await setDoc(doc(db, "einstellungen", "global"), {
      sitzplatzReservePct: pct,
      neustadtReserveFuerLambrecht: lambrechtReserve
    }, { merge: true });
    adminPufferInfo.textContent = "Gespeichert.";
  } catch (err) {
    adminPufferError.textContent = "Fehler: " + err.message;
  } finally {
    adminPufferSaveBtn.disabled = false;
    adminPufferSaveBtn.textContent = "Speichern";
  }
}

// Wechselt vom Anmelde- bzw. Rollenwahl-Bildschirm in die Fahrtenliste.
function enterSetupForRole(rolle) {
  showOnly(setupScreen);
  loginPasswordInput.value = "";
  registerPasswordInput.value = ""; registerPasswordRepeatInput.value = "";
  showAuthError(""); showAuthInfo("");

  const istBearbeiter = rolle === "bearbeiter";
  accountRow.classList.toggle("hidden", !istBearbeiter);
  if (istBearbeiter) { accountEmail.textContent = currentUser?.email || ""; checkAdminStatus(); }
  else openAdminBtn.classList.add("hidden");

  // Betrachter legen keine neuen Fahrten an, nur bestehende ansehen
  setupIstBearbeiter = istBearbeiter;
  fahrtAnlegenSichtbar();
  schulungToggleBtn?.closest(".schulung-box")?.classList.toggle("hidden", !istBearbeiter);

  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(LS_KEY) || "null"); } catch (e) { /* ignore */ }
  if (saved?.kasse) kasseInput.value = saved.kasse;
  if (saved?.standort) selectStandort(saved.standort);

  subscribeToExistingTrips();
  renderSchulungUi();
  if (!unsubWagenKatalog) subscribeToWagenKatalog();
  if (!unsubEinstellungen) subscribeToEinstellungen();
}

// ===========================================================
// SETUP SCREEN
// ===========================================================
function initSetupScreen() {
  fahrtagInput.value = todayISO();

  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(LS_KEY) || "null"); } catch (e) { /* ignore */ }
  if (saved) {
    if (saved.standort) selectStandort(saved.standort);
    if (saved.kasse) kasseInput.value = saved.kasse;
  }

  standortGroup.querySelectorAll(".toggle-btn").forEach((btn) => {
    btn.addEventListener("click", () => selectStandort(btn.dataset.standort));
  });


  renderWagenGrid();

  toggleSeatOverrideBtn.addEventListener("click", () => {
    const visible = seatOverrideField.classList.toggle("hidden") === false;
    toggleSeatOverrideBtn.textContent = visible ? "abweichende Gesamtzahl ausblenden" : "abweichende Gesamtzahl…";
    if (!visible) { sitzplaetzeOverrideInput.value = ""; updateWagenTotal(); }
  });
  sitzplaetzeOverrideInput.addEventListener("input", updateWagenTotal);

  renderNewTripReservations();
  newTripResAddBtn?.addEventListener("click", addNewTripReservation);
  reservationAddBtn.addEventListener("click", addReservation);
  resEditCancelBtn?.addEventListener("click", closeResEdit);
  resEditSaveBtn?.addEventListener("click", saveResEdit);

  startBtn.addEventListener("click", startSession);
  toggleNewTripBtn.addEventListener("click", () => setNewTripVisible(!newTripVisible));
}

function setNewTripVisible(visible) {
  newTripVisible = visible;
  newTripForm.classList.toggle("hidden", !visible);
  toggleNewTripBtn.textContent = visible ? "Abbrechen" : "+ Neuen Fahrtag anlegen";
}

function renderWagenGrid() {
  if (!WAGEN.length) {
    wagenGrid.innerHTML = '<p class="trip-empty">Noch keine Wagen angelegt. Ein Admin kann sie im Admin-Bereich hinzufügen.</p>';
    updateWagenTotal();
    return;
  }
  wagenGrid.innerHTML = "";
  WAGEN.forEach((w) => {
    const tile = document.createElement("button");
    tile.type = "button";
    tile.className = "wagen-tile";
    tile.dataset.wagen = w.id;
    tile.innerHTML = `
      <span class="wagen-check">✓</span>
      <img class="wagen-img" src="${w.bild}" alt="${escapeHtml(w.name)}">
      <span class="wagen-name">${escapeHtml(w.name)}</span>
      <span class="wagen-seats">${w.sitzplaetze} Plätze</span>
    `;
    tile.addEventListener("click", () => toggleWagenTile(w.id, tile));
    wagenGrid.appendChild(tile);
  });
  updateWagenTotal();
}

function toggleWagenTile(id, tile) {
  if (selectedWagen.has(id)) selectedWagen.delete(id);
  else selectedWagen.add(id);
  tile.classList.toggle("selected", selectedWagen.has(id));
  updateWagenTotal();
}

// Wendet den globalen Sitzplatz-Puffer (in %) auf eine aus Wagen berechnete
// Summe an. Eine manuell eingetragene abweichende Gesamtzahl bleibt davon
// unberührt (die Person hat dann bewusst einen eigenen Wert festgelegt).
// Effektive Sitzplätze eines einzelnen Wagens: Der Puffer greift nur, wenn
// er beim Wagen im Admin-Bereich aktiviert wurde (Feld "pufferAnwenden").
function wagenEffectiveSeats(w) {
  const roh = clamp0(w.sitzplaetze);
  if (!sitzplatzReservePct || w.pufferAnwenden === false) return roh;
  return Math.max(0, Math.floor(roh * (1 - sitzplatzReservePct / 100)));
}

function reserveHintText(rawSum, effektiv, betroffeneAnzahl, gesamtAnzahl) {
  if (!sitzplatzReservePct || rawSum <= 0 || betroffeneAnzahl === 0) return "";
  const wagenText = betroffeneAnzahl === gesamtAnzahl
    ? `bei allen ${gesamtAnzahl} ausgewählten Wagen`
    : `bei ${betroffeneAnzahl} von ${gesamtAnzahl} ausgewählten Wagen`;
  return `Wagen-Kapazität: ${rawSum} · ${sitzplatzReservePct} % Reserve ${wagenText} = ${effektiv} Sitzplätze`;
}

function updateWagenTotal() {
  const overrideVal = parseInt(sitzplaetzeOverrideInput.value, 10);
  let total;
  if (!seatOverrideField.classList.contains("hidden") && overrideVal > 0) {
    total = overrideVal;
    wagenReserveHintEl.textContent = "";
  } else {
    const selected = WAGEN.filter((w) => selectedWagen.has(w.id));
    const rawSum = selected.reduce((sum, w) => sum + clamp0(w.sitzplaetze), 0);
    const betroffeneAnzahl = selected.filter((w) => w.pufferAnwenden !== false).length;
    total = selected.reduce((sum, w) => sum + wagenEffectiveSeats(w), 0);
    wagenReserveHintEl.textContent = reserveHintText(rawSum, total, betroffeneAnzahl, selected.length);
  }
  wagenTotalSeatsEl.textContent = total;
  sitzplaetzeInput.value = total;
}

// ---------------------------------------------------------
// Nachträgliche Wagen-/Sitzplatz-Bearbeitung (im laufenden Betrieb)
// ---------------------------------------------------------
function openWagenEdit() {
  if (!currentTripData) return;
  if (!verifyNichtArchiviert()) return;
  selectedWagenEdit = new Set(Array.isArray(currentTripData.wagen) ? currentTripData.wagen : []);
  const summeAusWagen = WAGEN.filter((w) => selectedWagenEdit.has(w.id)).reduce((s, w) => s + w.sitzplaetze, 0);
  const aktuelleSitzplaetze = clamp0(currentTripData.sitzplaetze);

  renderWagenEditGrid();

  if (selectedWagenEdit.size === 0 || summeAusWagen !== aktuelleSitzplaetze) {
    // Aktuelle Sitzplatzzahl lässt sich nicht (mehr) aus den Wagen ableiten -> als Override anzeigen
    seatEditOverrideField.classList.remove("hidden");
    toggleSeatEditOverrideBtn.textContent = "abweichende Gesamtzahl ausblenden";
    sitzplaetzeEditOverrideInput.value = aktuelleSitzplaetze || "";
  } else {
    seatEditOverrideField.classList.add("hidden");
    toggleSeatEditOverrideBtn.textContent = "abweichende Gesamtzahl…";
    sitzplaetzeEditOverrideInput.value = "";
  }
  updateWagenEditTotal();
  wagenEditOverlay.classList.remove("hidden");
}

function closeWagenEdit() { wagenEditOverlay.classList.add("hidden"); }

function renderWagenEditGrid() {
  if (!WAGEN.length) {
    wagenEditGrid.innerHTML = '<p class="trip-empty">Noch keine Wagen angelegt.</p>';
    return;
  }
  wagenEditGrid.innerHTML = "";
  WAGEN.forEach((w) => {
    const tile = document.createElement("button");
    tile.type = "button";
    tile.className = "wagen-tile" + (selectedWagenEdit.has(w.id) ? " selected" : "");
    tile.innerHTML = `
      <span class="wagen-check">✓</span>
      <img class="wagen-img" src="${w.bild}" alt="${escapeHtml(w.name)}">
      <span class="wagen-name">${escapeHtml(w.name)}</span>
      <span class="wagen-seats">${w.sitzplaetze} Plätze</span>
    `;
    tile.addEventListener("click", () => {
      if (selectedWagenEdit.has(w.id)) selectedWagenEdit.delete(w.id);
      else selectedWagenEdit.add(w.id);
      tile.classList.toggle("selected", selectedWagenEdit.has(w.id));
      updateWagenEditTotal();
    });
    wagenEditGrid.appendChild(tile);
  });
}

function updateWagenEditTotal() {
  const overrideVal = parseInt(sitzplaetzeEditOverrideInput.value, 10);
  let total;
  if (!seatEditOverrideField.classList.contains("hidden") && overrideVal > 0) {
    total = overrideVal;
    wagenEditReserveHintEl.textContent = "";
  } else {
    const selected = WAGEN.filter((w) => selectedWagenEdit.has(w.id));
    const rawSum = selected.reduce((sum, w) => sum + clamp0(w.sitzplaetze), 0);
    const betroffeneAnzahl = selected.filter((w) => w.pufferAnwenden !== false).length;
    total = selected.reduce((sum, w) => sum + wagenEffectiveSeats(w), 0);
    wagenEditReserveHintEl.textContent = reserveHintText(rawSum, total, betroffeneAnzahl, selected.length);
  }
  wagenEditTotalSeatsEl.textContent = total;
  return total;
}

async function saveWagenEdit() {
  const neueSitzplaetze = updateWagenEditTotal();
  if (!neueSitzplaetze || neueSitzplaetze < 1) {
    showToast("Bitte mindestens einen Wagen auswählen oder eine abweichende Zahl eintragen.");
    return;
  }
  const bisherige = clamp0(currentTripData?.sitzplaetze);
  const wagenAuswahl = Array.from(selectedWagenEdit);

  closeWagenEdit();
  openDoubleConfirm(
    `Sitzplatzanzahl von ${bisherige} auf ${neueSitzplaetze} ändern?`,
    `Wirklich sicher? Diese Änderung gilt sofort für alle Kassen dieser Fahrt.`,
    async () => {
      try {
        await updateDoc(docRef, { sitzplaetze: neueSitzplaetze, wagen: wagenAuswahl, aktualisiert: serverTimestamp() });
        showToast("Sitzplatzanzahl aktualisiert.");
      } catch (err) {
        showToast("Fehler: " + err.message);
      }
    },
    "Ja, ändern"
  );
}

// ---------- Schulungsumgebung ----------
const schulungToggleBtn = el("schulungToggle");
const schulungResetBtn = el("schulungReset");
const schulungBanner = el("schulungBanner");

// Fahrten werden im Echtbetrieb nur noch im Dienstplan angelegt. Neue Fahrtage gibt es hier nur in der Schulung (Übungsdaten).
let setupIstBearbeiter = false;
function fahrtAnlegenSichtbar() {
  const darf = setupIstBearbeiter && schulungAktiv;
  newTripDivider.classList.toggle("hidden", !darf);
  toggleNewTripBtn.classList.toggle("hidden", !darf);
  if (!darf) setNewTripVisible(false);
  el("tripHinweis")?.classList.toggle("hidden", !(setupIstBearbeiter && !schulungAktiv));
}

function renderSchulungUi() {
  document.body.classList.toggle("schulung", schulungAktiv);
  schulungBanner?.classList.toggle("hidden", !schulungAktiv);
  if (schulungToggleBtn) {
    schulungToggleBtn.textContent = schulungAktiv
      ? "🎓 Schulungsmodus AN – zurück zum Echtbetrieb"
      : "🎓 Schulungsmodus starten (Übungsdaten)";
    schulungToggleBtn.classList.toggle("is-on", schulungAktiv);
  }
  schulungResetBtn?.classList.toggle("hidden", !schulungAktiv);
  fahrtAnlegenSichtbar();
  if (typeof lernRender === "function") lernRender();
}

function setSchulung(on) {
  schulungAktiv = on;
  try { localStorage.setItem(SCHULUNG_KEY, on ? "1" : "0"); } catch (e) { /* ignore */ }
  if (unsubSetupList) { unsubSetupList(); unsubSetupList = null; }
  lastTripsSnap = null;
  subscribeToExistingTrips();
  renderSchulungUi();
  showToast(on ? "Schulungsmodus an – alles hier sind Übungsdaten." : "Echtbetrieb – es werden wieder die echten Fahrten angezeigt.");
}

async function schulungDatenLoeschen() {
  if (!schulungAktiv) return;
  try {
    const fahrten = await getDocs(collection(db, "schulung_fahrten"));
    for (const f of fahrten.docs) {
      for (const sub of ["ereignisse", "reservierungen"]) {
        const subSnap = await getDocs(collection(f.ref, sub));
        await Promise.all(subSnap.docs.map((d) => deleteDoc(d.ref)));
      }
      await deleteDoc(f.ref);
    }
    showToast("Alle Übungsfahrten gelöscht.");
  } catch (err) {
    showToast("Fehler: " + err.message);
  }
}

schulungToggleBtn?.addEventListener("click", () => setSchulung(!schulungAktiv));
schulungResetBtn?.addEventListener("click", () => openDoubleConfirm(
  "Alle Übungsfahrten löschen?",
  "Es werden nur Schulungsdaten gelöscht – echte Fahrten bleiben unberührt.",
  schulungDatenLoeschen,
  "Ja, löschen"
));

function subscribeToExistingTrips() {
  existingTripsList.innerHTML = '<p class="trip-empty">Lade Fahrten…</p>';
  const q = query(collection(db, fahrtenCol()), orderBy("fahrtag", "desc"), limit(200));
  unsubSetupList = onSnapshot(q, renderExistingTrips, () => {
    existingTripsList.innerHTML = '<p class="trip-empty">Fahrten konnten nicht geladen werden.</p>';
  });
}

// Zeigt direkt nur Fahrten von heute ±2 Tagen; zukünftige und vergangene
// lassen sich per Knopf ein- bzw. ausblenden.
const TRIP_WINDOW_DAYS = 2;
let lastTripsSnap = null;
const showTripGroups = { future: false, past: false };

function tripDayDiff(fahrtagStr) {
  const toUtc = (iso) => { const [y, m, d] = iso.split("-").map(Number); return Date.UTC(y, m - 1, d); };
  return Math.round((toUtc(fahrtagStr) - toUtc(todayISO())) / 86400000);
}

function renderExistingTrips(snap) {
  if (snap) lastTripsSnap = snap; else snap = lastTripsSnap;
  if (!snap) return;
  if (snap.empty) {
    existingTripsList.innerHTML = '<p class="trip-empty">Noch keine Fahrtage angelegt.</p>';
    if (currentUser?.rolle !== "betrachter") setNewTripVisible(true);
    return;
  }
  // nach Fahrtag gruppieren (die Abfrage liefert absteigend nach Datum)
  const tage = new Map();
  snap.forEach((docSnap) => {
    const tag = docSnap.data().fahrtag || todayISO();
    if (!tage.has(tag)) tage.set(tag, []);
    tage.get(tag).push(docSnap);
  });
  const future = [], current = [], past = [];
  for (const [tag, docs] of tage) {
    const diff = tripDayDiff(tag);
    const eintrag = [tag, docs];
    if (diff > TRIP_WINDOW_DAYS) future.push(eintrag);
    else if (diff < -TRIP_WINDOW_DAYS) past.push(eintrag);
    else current.push(eintrag);
  }

  existingTripsList.innerHTML = "";
  const addToggle = (key, count, labelShow, labelHide) => {
    if (!count) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "trip-group-toggle";
    btn.setAttribute("aria-expanded", String(showTripGroups[key]));
    btn.textContent = showTripGroups[key] ? labelHide : `${labelShow} (${count})`;
    btn.addEventListener("click", () => { showTripGroups[key] = !showTripGroups[key]; renderExistingTrips(); });
    existingTripsList.appendChild(btn);
  };

  addToggle("future", future.length, "▾ Zukünftige Fahrtage einblenden", "▴ Zukünftige Fahrtage ausblenden");
  if (showTripGroups.future) future.slice().reverse().forEach(([t, d]) => renderDayItem(t, d));
  if (!current.length) {
    const p = document.createElement("p");
    p.className = "trip-empty";
    p.textContent = `Keine Fahrtage von heute ±${TRIP_WINDOW_DAYS} Tagen.`;
    existingTripsList.appendChild(p);
  }
  current.forEach(([t, d]) => renderDayItem(t, d));
  addToggle("past", past.length, "▾ Vergangene Fahrtage einblenden", "▴ Vergangene Fahrtage ausblenden");
  if (showTripGroups.past) past.forEach(([t, d]) => renderDayItem(t, d));
}

// Ein Fahrtag mit einem Knopf je Zug
function renderDayItem(fahrtag, docs) {
  const archiviert = isFahrtArchiviert(fahrtag);
  const istBearbeiter = currentUser?.rolle !== "betrachter";
  const byZug = new Map(docs.map((d) => [d.data().zug, d]));
  const vorlage = docs[0].data();

  const item = document.createElement("div");
  item.className = "trip-day";

  const head = document.createElement("div");
  head.className = "trip-day-head";
  head.innerHTML = `<span class="trip-item-date">${formatDateDE(fahrtag)}</span>${archiviert ? '<span class="trip-item-archiv">🔒 archiviert</span>' : ""}`;
  if (istBearbeiter && !archiviert) {
    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "trip-item-delete";
    delBtn.setAttribute("aria-label", "Fahrtag löschen");
    delBtn.textContent = "🗑";
    delBtn.addEventListener("click", () => confirmDeleteFahrtag(fahrtag, docs));
    head.appendChild(delBtn);
  }
  item.appendChild(head);

  const row = document.createElement("div");
  row.className = "trip-day-trains";
  const zuege = [...ZUG_REIHENFOLGE, ...[...byZug.keys()].filter((z) => !ZUG_REIHENFOLGE.includes(z))];
  zuege.forEach((zug) => {
    const docSnap = byZug.get(zug);
    const btn = document.createElement("button");
    btn.type = "button";
    if (docSnap) {
      const d = docSnap.data();
      btn.className = "trip-train-btn";
      btn.innerHTML = `<strong>${ZUG_LABEL[zug] || zug}</strong><small>${computeTotal(d)} / ${clamp0(d.sitzplaetze)}</small>`;
      btn.addEventListener("click", () => joinExistingFahrt(docSnap.id, d));
    } else if (istBearbeiter && !archiviert && ZUEGE_STANDARD.includes(zug)) {
      btn.className = "trip-train-btn missing";
      btn.innerHTML = `<strong>+ ${ZUG_LABEL[zug]}</strong><small>anlegen</small>`;
      btn.addEventListener("click", () => createMissingTrainAndJoin(fahrtag, zug, vorlage));
    } else {
      return;
    }
    row.appendChild(btn);
  });
  item.appendChild(row);
  existingTripsList.appendChild(item);
}

function confirmDeleteFahrtag(fahrtag, docs) {
  if (isFahrtArchiviert(fahrtag)) { showToast("Archivierte Fahrten können nicht mehr gelöscht werden."); return; }
  openConfirm(
    `Fahrtag ${formatDateDE(fahrtag)} mit allen Zügen (${docs.map((d) => ZUG_LABEL[d.data().zug] || d.data().zug).join(", ")}) wirklich löschen? Alle Zählungen und Reservierungen gehen dabei unwiderruflich verloren.`,
    async () => { for (const d of docs) await deleteFahrt(d.id); },
    "Ja, löschen"
  );
}

function confirmDeleteFahrt(docId, data) {
  if (isFahrtArchiviert(data.fahrtag)) {
    showToast("Archivierte Fahrten können nicht mehr gelöscht werden.");
    return;
  }
  const label = `${formatDateDE(data.fahrtag)} (${ZUG_LABEL[data.zug] || data.zug})`;
  openConfirm(
    `Fahrt vom ${label} wirklich löschen? Alle Zählungen dieser Fahrt gehen dabei unwiderruflich verloren.`,
    () => deleteFahrt(docId),
    "Ja, löschen"
  );
}

async function deleteFahrt(docId) {
  try {
    const ref = doc(db, fahrtenCol(), docId);
    const evSnap = await getDocs(collection(ref, "ereignisse"));
    await Promise.all(evSnap.docs.map((d) => deleteDoc(d.ref)));
    await deleteDoc(ref);
    showToast("Fahrt gelöscht.");
  } catch (err) {
    showToast("Fehler beim Löschen: " + err.message);
  }
}

async function joinExistingFahrt(docId, data) {
  showSetupError(""); showSetupInfo("");
  if (!selectedStandort) { showSetupError("Bitte zuerst oben Neustadt oder Lambrecht auswählen."); return; }
  const kasse = kasseInput.value.trim() || "Kasse";
  try {
    session = {
      fahrtag: data.fahrtag, zug: data.zug, standort: selectedStandort, kasse,
      sitzplaetze: clamp0(data.sitzplaetze), rolle: currentUser.rolle
    };
    docRef = doc(db, fahrtenCol(), docId);
    localStorage.setItem(LS_KEY, JSON.stringify({ kasse, standort: selectedStandort }));
    if (unsubSetupList) { unsubSetupList(); unsubSetupList = null; }
    enterApp();
  } catch (err) {
    showSetupError("Fehler: " + err.message);
  }
}

function selectStandort(value) {
  selectedStandort = value;
  standortGroup.querySelectorAll(".toggle-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.standort === value);
  });
}

function showSetupError(msg) { setupError.textContent = msg; }
function showSetupInfo(msg) { setupInfo.textContent = msg; }

const ZUEGE_STANDARD = ["d3", "d4", "d5", "d6"];
const ZUG_REIHENFOLGE = ["d3", "d4", "d5", "d6", "sonderzug"];

// Legt einen Fahrtag mit allen Zügen an (D3–D6, optional Sonderzug). Vorhandene Züge bleiben unverändert.
async function startSession() {
  showSetupError(""); showSetupInfo("");

  const fahrtag = fahrtagInput.value;
  const sitzplaetze = parseInt(sitzplaetzeInput.value, 10);
  const wagenAuswahl = Array.from(selectedWagen);

  if (!fahrtag) { showSetupError("Bitte einen Fahrtag wählen."); return; }
  if (!sitzplaetze || sitzplaetze < 1) { showSetupError("Bitte mindestens einen Wagen auswählen oder eine abweichende Sitzplatzzahl eingeben."); return; }

  startBtn.disabled = true;
  startBtn.textContent = "Lege an…";

  try {
    const zuege = [...ZUEGE_STANDARD, ...(withSonderzugInput?.checked ? ["sonderzug"] : [])];
    let neu = 0;
    for (const zug of zuege) {
      const ref = doc(db, fahrtenCol(), `${fahrtag}_${zug}`);
      const snap = await getDoc(ref);
      if (snap.exists()) continue;
      await setDoc(ref, {
        fahrtag, zug, sitzplaetze, wagen: wagenAuswahl,
        einzelperson: 0, familien: 0, gruppen: 0,
        erstellt: serverTimestamp(), aktualisiert: serverTimestamp()
      });
      neu += 1;
    }
    showSetupInfo(neu
      ? `Fahrtag ${formatDateDE(fahrtag)} angelegt (${neu} ${neu === 1 ? "Zug" : "Züge"}). Wähle jetzt oben in der Liste deinen Zug.`
      : `Für ${formatDateDE(fahrtag)} gibt es bereits alle Züge. Wähle in der Liste deinen Zug.`);
    setNewTripVisible(false);
  } catch (err) {
    showSetupError("Fehler: " + err.message);
  } finally {
    startBtn.disabled = false;
    startBtn.textContent = "Fahrtag mit allen Zügen anlegen";
  }
}

// Fehlenden Zug eines vorhandenen Fahrtags anlegen (Wagen/Sitzplätze vom ersten vorhandenen Zug übernehmen) und beitreten
async function createMissingTrainAndJoin(fahrtag, zug, vorlage) {
  try {
    const ref = doc(db, fahrtenCol(), `${fahrtag}_${zug}`);
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        fahrtag, zug, sitzplaetze: clamp0(vorlage.sitzplaetze), wagen: vorlage.wagen || [],
        einzelperson: 0, familien: 0, gruppen: 0,
        erstellt: serverTimestamp(), aktualisiert: serverTimestamp()
      });
    }
    const fresh = await getDoc(ref);
    await joinExistingFahrt(ref.id, fresh.data());
  } catch (err) {
    showSetupError("Fehler: " + err.message);
  }
}

// ===========================================================
// APP SCREEN
// ===========================================================
function enterApp() {
  setupScreen.classList.add("hidden");
  resetFullAlertTracking();
  fullOverlay.classList.add("hidden");
  displayMode = session.rolle === "betrachter" ? "betrachter" : "bearbeiter";

  if (displayMode === "betrachter") {
    appScreen.classList.add("hidden");
    viewerScreen.classList.remove("hidden");
    viewerFahrtagLabel.textContent = formatDateDE(session.fahrtag);
    viewerZugLabel.textContent = ZUG_LABEL[session.zug] || session.zug;
    viewerStandortLabel.textContent = STANDORT_LABEL[session.standort] || session.standort;
    backToEditorBtn.classList.add("hidden");
  } else {
    viewerScreen.classList.add("hidden");
    appScreen.classList.remove("hidden");
    fahrtagLabel.textContent = formatDateDE(session.fahrtag);
    zugLabel.textContent = ZUG_LABEL[session.zug] || session.zug;
    standortLabel.textContent = STANDORT_LABEL[session.standort] || session.standort;
    kasseLabel.textContent = session.kasse;
    subscribeToActivity();
    subscribeToHistory();
  }

  subscribeToTrip();
  subscribeToReservierungen();
  subscribeToOnlineTickets();
  startArchivWatch();
}

// Wechselt innerhalb derselben Fahrt kurz in die große Betrachter-Anzeige,
// ohne die Bearbeiter-Sitzung zu verlassen (z. B. um die Auslastung von
// weitem zu prüfen). Über "Zur Zählansicht" geht es zurück.
function showViewerPreview() {
  if (!docRef || !session) return;
  displayMode = "betrachter";
  appScreen.classList.add("hidden");
  viewerScreen.classList.remove("hidden");
  viewerFahrtagLabel.textContent = formatDateDE(session.fahrtag);
  viewerZugLabel.textContent = ZUG_LABEL[session.zug] || session.zug;
  viewerStandortLabel.textContent = STANDORT_LABEL[session.standort] || session.standort;
  backToEditorBtn.classList.remove("hidden");
  applyArchivStatus();
  renderCounts();
}

function backToEditorView() {
  if (session?.rolle !== "bearbeiter") return;
  displayMode = "bearbeiter";
  viewerScreen.classList.add("hidden");
  appScreen.classList.remove("hidden");
  applyArchivStatus();
  renderCounts();
}

// ---------------------------------------------------------
// Archivierungs-Status (Anzeige sperren, sobald der Fahrtag vorbei ist)
// ---------------------------------------------------------
let archivCheckInterval = null;

function applyArchivStatus() {
  if (!session) return;
  const archiviert = isFahrtArchiviert(session.fahrtag);

  archivBanner.classList.toggle("hidden", !archiviert);
  viewerArchivBanner.classList.toggle("hidden", !archiviert);

  const sperren = archiviert && session.rolle === "bearbeiter";
  [
    cardEinzelperson, cardFamilie, minusEinzelperson, minusFamilien, minusGruppen,
    familieAndereAnzahl, gruppeMinus, gruppePlus, gruppeDisplay, gruppeAdd,
    editSeatsBtn, resetDayBtn, undoLastBtn,
    reservationNameInput, reservationAnzahlInput, reservationKinderInput, reservationAddBtn
  ].forEach((elm) => { if (elm) elm.disabled = sperren; });

  renderReservationsList();
}

function startArchivWatch() {
  applyArchivStatus();
  if (archivCheckInterval) clearInterval(archivCheckInterval);
  // Prüft minütlich neu, damit eine offen gelassene Fahrt automatisch kurz
  // nach Mitternacht in den Nur-Ansicht-Modus wechselt, ganz ohne Neuladen.
  archivCheckInterval = setInterval(applyArchivStatus, 60000);
}

function stopArchivWatch() {
  if (archivCheckInterval) { clearInterval(archivCheckInterval); archivCheckInterval = null; }
}

// Zentrale Sperre für alle schreibenden Aktionen – zusätzlich zu den
// Firestore-Regeln, damit sofort eine verständliche Meldung erscheint statt
// eines rohen Berechtigungsfehlers.
function verifyNichtArchiviert() {
  if (session && isFahrtArchiviert(session.fahrtag)) {
    showToast("Diese Fahrt ist bereits archiviert und kann nicht mehr bearbeitet werden.");
    return false;
  }
  return true;
}

function leaveApp() {
  if (unsubDoc) unsubDoc();
  if (unsubActivity) unsubActivity();
  if (unsubHistory) unsubHistory();
  if (unsubReservierungen) { unsubReservierungen(); unsubReservierungen = null; }
  stopOnlineTickets();
  stopArchivWatch();
  docRef = null;
  currentTripData = null;
  currentReservations = [];
  reservedSum = 0;
  pendingNewTripReservations = [];
  displayMode = null;
  backToEditorBtn.classList.add("hidden");
  fullOverlay.classList.add("hidden");
  showSetupError(""); showSetupInfo("");
  fahrtagInput.value = session?.fahrtag || todayISO();
  if (session?.standort) selectStandort(session.standort);
  kasseInput.value = session?.kasse || "";
  selectedWagen = new Set();
  if (withSonderzugInput) withSonderzugInput.checked = false;
  seatOverrideField.classList.add("hidden");
  sitzplaetzeOverrideInput.value = "";
  toggleSeatOverrideBtn.textContent = "abweichende Gesamtzahl…";
  renderWagenGrid();
  renderNewTripReservations();
  setNewTripVisible(false);
  enterSetupForRole(currentUser?.rolle || "betrachter");
}

function warningLevelInfo(pct, free) {
  if (free < 0 || pct >= 1) return { level: "100", text: "Nur noch Stehplätze" };
  if (pct >= 0.75) return { level: "75", text: "≥ 75 % belegt" };
  if (pct >= 0.5) return { level: "50", text: "≥ 50 % belegt" };
  return { level: "0", text: "" };
}

function applyWarningClasses(el, level) {
  el.classList.remove("level-50", "level-75", "level-100");
  if (level !== "0") el.classList.add("level-" + level);
}

// ---------------------------------------------------------
// Vollbesetzt-Warnung (Popup + Ton bei 100 % Belegung)
// ---------------------------------------------------------
const alertAudio = new Audio("assets/sounds/voll-besetzt.mp3");
alertAudio.preload = "auto";
alertAudio.loop = true; // Dauerschleife, bis das Popup geschlossen wird

function stopAlertSound() {
  try { alertAudio.pause(); alertAudio.currentTime = 0; } catch (e) { /* ignorieren */ }
}

function playAlertSound() {
  // Bevorzugt der Schulgong aus der Audiodatei; bei Fehlern (Autoplay-Sperre,
  // Datei nicht ladbar) greift der einfache Piepton als Rückfall.
  try {
    alertAudio.currentTime = 0;
    const p = alertAudio.play();
    if (p && typeof p.catch === "function") p.catch(() => playFallbackBeep());
    return;
  } catch (e) { /* weiter zum Rückfall */ }
  playFallbackBeep();
}

function playFallbackBeep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const now = ctx.currentTime;
    [0, 0.22].forEach((offset, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = i === 0 ? 880 : 660;
      gain.gain.setValueAtTime(0.0001, now + offset);
      gain.gain.exponentialRampToValueAtTime(0.35, now + offset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + 0.22);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now + offset);
      osc.stop(now + offset + 0.26);
    });
  } catch (e) { /* Ton ist optional (z. B. Autoplay-Einschränkungen) – Fehler ignorieren */ }
}

// Ton stoppt automatisch, sobald das Popup auf irgendeinem Weg verschwindet
// (OK-Button, Fahrtwechsel, Zurücksetzen, Abmelden …).
new MutationObserver(() => {
  if (fullOverlay.classList.contains("hidden")) stopAlertSound();
}).observe(fullOverlay, { attributes: true, attributeFilter: ["class"] });

function triggerFullAlert() {
  playAlertSound();
  fullOverlay.classList.remove("hidden");
}

// Wird beim Beitreten/Anlegen einer Fahrt zurückgesetzt, damit die Warnung
// pro Fahrt genau einmal beim Erreichen von 100 % auslöst.
function resetFullAlertTracking() { lastWarnLevel = null; }

function subscribeToTrip() {
  const setStatus = (state) => {
    applyConnStatus(displayMode === "betrachter" ? viewerConnStatus : connStatus, state);
  };

  setStatus("connecting");
  unsubDoc = onSnapshot(docRef, (snap) => {
    setStatus(snap.metadata.fromCache ? "offline" : "online");
    if (!snap.exists()) return;
    currentTripData = snap.data();
    renderCounts();
  }, (err) => {
    setStatus("offline");
    showToast("Verbindungsfehler: " + err.message);
  });
}

// Rendert Zähl-, Sitzplatz- und Warnanzeige aus currentTripData + reservedSum.
// Wird sowohl vom Fahrt-Listener als auch vom Reservierungs-Listener aufgerufen,
// damit beide Datenquellen konsistent zusammen berücksichtigt werden.
function renderCounts() {
  if (!currentTripData) return;
  const d = currentTripData;
  // "einzel" fasst die neue Einzelperson-Kategorie plus alte erwachsene/kinder
  // (falls diese Fahrt noch mit der Vorgängerversion gezählt wurde) zusammen.
  const einzel = clamp0(d.einzelperson) + clamp0(d.erwachsene) + clamp0(d.kinder);
  const fam = clamp0(d.familien), grp = clamp0(d.gruppen);
  const total = computeTotal(d);
  const seats = clamp0(d.sitzplaetze);
  const reserviert = reservedSum;
  // Nur in Neustadt wird zusätzlich die für Lambrecht eingerichtete
  // Platzreserve von "frei" abgezogen – Lambrecht/Elmstein und Betrachter an
  // anderen Standorten sehen davon nichts (bewusst so gewählt).
  // Bei Sonderzügen gibt es keine Lambrecht-Reserve.
  const istSonderzug = String(currentTripData?.zug || session?.zug || "").toLowerCase().includes("sonder");
  const standortReserve = session?.standort === "neustadt" && !istSonderzug ? clamp0(neustadtReserveFuerLambrecht) : 0;
  // Reservierte Plätze gelten als "schon vergeben", auch bevor die Gruppe da ist.
  const free = seats - total - reserviert - standortReserve;
  const pct = seats > 0 ? (total + reserviert + standortReserve) / seats : 0;
  const info = warningLevelInfo(pct, free);

  if (info.level === "100" && lastWarnLevel !== "100") {
    triggerFullAlert();
  }
  lastWarnLevel = info.level;

  if (displayMode === "betrachter") {
    viewerOccupiedEl.textContent = total;
    viewerReservedEl.textContent = reserviert;
    viewerTotalSeatsEl.textContent = seats;
    viewerFreeEl.textContent = free;
    viewerFreeLabel.textContent = free < 0 ? "Überbucht" : "Frei";
    applyWarningClasses(viewerScreen, info.level);
    if (info.text) { viewerWarning.textContent = info.text; viewerWarning.classList.remove("hidden"); }
    else viewerWarning.classList.add("hidden");
  } else {
    countEinzelperson.textContent = einzel;
    countFamilien.textContent = fam;
    countGruppen.textContent = grp;
    totalTodayEl.textContent = total;
    seatsReservedEl.textContent = reserviert;
    seatsTotalEl.textContent = seats;
    seatsFreeEl.textContent = free;
    seatsFreeLabel.textContent = free < 0 ? "überbucht" : "frei";
    applyWarningClasses(seatsBanner, info.level);
    if (info.text) { seatsWarningBadge.textContent = info.text; seatsWarningBadge.classList.remove("hidden"); }
    else seatsWarningBadge.classList.add("hidden");
  }
}

function applyConnStatus(el, state) {
  el.className = "conn-status conn-" + state;
  el.textContent = state === "online" ? "live verbunden" : state === "offline" ? "keine Verbindung" : "verbinde…";
}

// ---------------------------------------------------------
// Vorreservierte Gruppen
// ---------------------------------------------------------
// ---------------------------------------------------------
// Online-Tickets, die in der Kassenapp ausgegeben wurden (nur Anzeige, wird
// NICHT von "Frei" abgezogen – die Kassenapp erhöht dafür bereits die Zähler
// dieser Fahrt). Pfad: verkaeufe/{Fahrtag}_{standort}/eintraege mit
// zahlweise == "online". Familientickets zählen 4 Personen.
// ---------------------------------------------------------
const ONLINE_STANDORTE = ["neustadt", "lambrecht", "elmstein"];

function stopOnlineTickets() {
  unsubOnline.forEach((u) => { try { u(); } catch (e) { /* ignorieren */ } });
  unsubOnline = []; onlineByStandort = {};
  renderOnlineTickets();
}

function subscribeToOnlineTickets() {
  stopOnlineTickets();
  if (!session?.fahrtag || schulungAktiv) return;
  ONLINE_STANDORTE.forEach((st) => {
    const q = query(
      collection(db, "verkaeufe", `${session.fahrtag}_${st}`, "eintraege"),
      where("zahlweise", "==", "online")
    );
    const unsub = onSnapshot(q, (snap) => {
      let n = 0;
      snap.forEach((d) => {
        const e = d.data();
        n += clamp0(e.anzahl) * (/famil/i.test(String(e.ticket || "")) ? 4 : 1);
      });
      onlineByStandort[st] = n;
      renderOnlineTickets();
    }, () => { /* keine Leserechte / keine Daten: Anzeige bleibt ausgeblendet */ });
    unsubOnline.push(unsub);
  });
}

function renderOnlineTickets() {
  const sum = Object.values(onlineByStandort).reduce((a, b) => a + b, 0);
  const show = sum > 0;
  const set = (boxId, numId) => {
    const box = el(boxId), num = el(numId);
    if (!box || !num) return;
    num.textContent = sum;
    box.classList.toggle("hidden", !show);
  };
  set("onlineTicketsInfo", "onlineTicketsCount");
  set("viewerOnlineInfo", "viewerOnlineCount");
}

function subscribeToReservierungen() {
  const q = query(collection(docRef, "reservierungen"), orderBy("erstellt", "asc"));
  unsubReservierungen = onSnapshot(q, (snap) => {
    currentReservations = [];
    snap.forEach((docSnap) => currentReservations.push({ id: docSnap.id, ...docSnap.data() }));
    reservedSum = currentReservations.reduce((sum, r) => sum + clamp0(r.anzahl), 0);
    renderReservationsList();
    renderCounts();
  }, () => {
    reservationsList.innerHTML = '<li class="activity-empty">Reservierungen konnten nicht geladen werden.</li>';
  });
}

function renderReservationsList() {
  if (!currentReservations.length) {
    reservationsList.innerHTML = '<li class="activity-empty">Keine Reservierungen für diese Fahrt.</li>';
    return;
  }
  const gesperrt = session && isFahrtArchiviert(session.fahrtag);
  reservationsList.innerHTML = "";
  currentReservations.forEach((r) => {
    const li = document.createElement("li");
    li.className = "reservation-item";
    li.innerHTML = `
      <span class="reservation-name">${resArtBadge(r)}${escapeHtml(r.name)}</span>
      <span class="reservation-anzahl">${resLabel(r)}${r.tickets ? `<small class="res-tickets-text">${escapeHtml(resTicketsText(r))}</small>` : ""}</span>
      <button type="button" class="reservation-edit" data-edit="${r.id}" aria-label="Reservierung bearbeiten" ${gesperrt ? "disabled" : ""}>✏️</button>
      <button type="button" class="btn btn-brass btn-small" data-confirm="${r.id}" ${gesperrt ? "disabled" : ""}>✓ Angekommen</button>
      <button type="button" class="reservation-remove" data-remove="${r.id}" aria-label="Reservierung entfernen" ${gesperrt ? "disabled" : ""}>✕</button>
    `;
    reservationsList.appendChild(li);
  });
  reservationsList.querySelectorAll("[data-confirm]").forEach((btn) => {
    btn.addEventListener("click", () => confirmReservation(btn.dataset.confirm));
  });
  reservationsList.querySelectorAll("[data-edit]").forEach((btn) => {
    btn.addEventListener("click", () => openResEdit({ type: "live", id: btn.dataset.edit }));
  });
  reservationsList.querySelectorAll("[data-remove]").forEach((btn) => {
    btn.addEventListener("click", () => removeReservation(btn.dataset.remove));
  });
}

async function confirmReservation(resId) {
  const res = currentReservations.find((r) => r.id === resId);
  if (!res || !docRef) return;
  if (!verifyNichtArchiviert()) return;
  try {
    await deleteDoc(doc(collection(docRef, "reservierungen"), resId));
    await addFahrgaeste("gruppen", clamp0(res.anzahl), `${resArt(res) === "online" ? "Online-Reservierung" : "Reservierung"}: ${res.name}`, res.name, { erwachsene: resErw(res), kinder: resKin(res) }, resArt(res));
    showToast(`„${res.name}" bestätigt (+${res.anzahl} ${resArt(res) === "online" ? "online" : "zur Gruppe"}).`);
  } catch (err) {
    showToast("Fehler: " + err.message);
  }
}

async function removeReservation(resId) {
  if (!docRef) return;
  if (!verifyNichtArchiviert()) return;
  try {
    await deleteDoc(doc(collection(docRef, "reservierungen"), resId));
  } catch (err) {
    showToast("Fehler: " + err.message);
  }
}

// Liest Erwachsene/Kinder aus zwei Feldern; null bei ungültiger Eingabe
function readGroupSplit(erwInput, kinInput) {
  const erwachsene = parseInt(erwInput.value, 10) || 0;
  const kinder = parseInt(kinInput?.value, 10) || 0;
  if (erwachsene < 0 || kinder < 0 || erwachsene + kinder < 1) {
    showToast("Bitte Erwachsene und/oder Kinder (mind. 1 Person) eingeben.");
    return null;
  }
  return { erwachsene, kinder, anzahl: erwachsene + kinder };
}
// Ältere Reservierungen ohne Aufteilung: alle als Erwachsene darstellen
function resErw(r) { return r.erwachsene !== undefined ? clamp0(r.erwachsene) : clamp0(r.anzahl); }
function resKin(r) { return clamp0(r.kinder); }
function resLabel(r) {
  return `${clamp0(r.anzahl)} Pers. (${resErw(r)} Erw. / ${resKin(r)} Kinder)`;
}
// Art der Reservierung: "gruppe" (Standard, auch für alte Einträge) oder "online" (pretix)
function resArt(r) { return r && r.art === "online" ? "online" : "gruppe"; }
function resArtBadge(r) {
  return resArt(r) === "online" ? '<span class="res-art-badge res-art-online">Online</span>' : "";
}
// ---- Online-Tickets je Reservierung (Map "tickets", z. B. { ra: 2, rk: 2 }) ----
const TICKET_ARTEN = [
  ["ea", "Einfach Erw."], ["ek", "Einfach Kind"], ["ef", "Einfach Familie"],
  ["ra", "Hin/Rück Erw."], ["rk", "Hin/Rück Kind"], ["rf", "Hin/Rück Familie"]
];
const TICKET_LABEL = Object.fromEntries(TICKET_ARTEN);
const resTicketsBoxes = { reservation: el("reservationTickets"), newTrip: el("newTripResTickets"), edit: el("resEditTickets") };
Object.values(resTicketsBoxes).forEach((box) => {
  if (!box) return;
  box.innerHTML = TICKET_ARTEN.map(([k, l]) =>
    `<label class="res-ticket"><span>${l}</span><input type="number" min="0" step="1" inputmode="numeric" data-ticket="${k}" placeholder="0"></label>`
  ).join("");
});
function readTickets(box) {
  const t = {};
  box?.querySelectorAll("[data-ticket]").forEach((i) => {
    const n = parseInt(i.value, 10) || 0;
    if (n > 0) t[i.dataset.ticket] = n;
  });
  return t;
}
function setTickets(box, t) {
  box?.querySelectorAll("[data-ticket]").forEach((i) => { i.value = t && t[i.dataset.ticket] > 0 ? t[i.dataset.ticket] : ""; });
}
// Erwachsene/Kind = 1 Person, Familie = 4 Personen (2 Erw. + 2 Kinder)
function ticketSplit(t) {
  const n = (k) => clamp0(t[k]);
  const erwachsene = n("ea") + n("ra") + 2 * (n("ef") + n("rf"));
  const kinder = n("ek") + n("rk") + 2 * (n("ef") + n("rf"));
  return { erwachsene, kinder, anzahl: erwachsene + kinder };
}
function resTicketsText(r) {
  if (!r || !r.tickets) return "";
  return TICKET_ARTEN.filter(([k]) => clamp0(r.tickets[k]) > 0).map(([k, l]) => `${r.tickets[k]}× ${l}`).join(", ");
}
// Liest eine Reservierung aus den Eingabefeldern: bei "online" aus den Tickets, sonst Erwachsene/Kinder
function readResInput(sel, erwInput, kinInput, box) {
  if (readArt(sel) === "online") {
    const tickets = readTickets(box);
    const split = ticketSplit(tickets);
    if (split.anzahl < 1) { showToast("Bitte mindestens ein Ticket eingeben."); return null; }
    return { ...split, tickets };
  }
  return readGroupSplit(erwInput, kinInput);
}
function updateArtPlaceholders() {
  [
    [reservationArtInput, reservationNameInput, reservationAnzahlInput, reservationKinderInput, resTicketsBoxes.reservation],
    [newTripResArtInput, newTripResNameInput, newTripResAnzahlInput, newTripResKinderInput, resTicketsBoxes.newTrip],
    [resEditArtInput, resEditNameInput, resEditAnzahlInput, resEditKinderInput, resTicketsBoxes.edit]
  ].forEach(([sel, inp, erw, kin, box]) => {
    if (!sel || !inp) return;
    const online = sel.value === "online";
    inp.placeholder = online ? "Bestellnr. / Name (pretix)" : "Gruppenname";
    erw?.classList.toggle("hidden", online);
    kin?.classList.toggle("hidden", online);
    box?.classList.toggle("hidden", !online);
  });
}
[reservationArtInput, newTripResArtInput, resEditArtInput].forEach((sel) => sel?.addEventListener("change", updateArtPlaceholders));
// Beim Wechsel der Art im Bearbeiten-Dialog die Zahlen sinnvoll übernehmen
resEditArtInput?.addEventListener("change", () => {
  const box = resTicketsBoxes.edit;
  if (resEditArtInput.value === "online") {
    if (!Object.keys(readTickets(box)).length) {
      setTickets(box, { ea: parseInt(resEditAnzahlInput.value, 10) || 0, ek: parseInt(resEditKinderInput?.value, 10) || 0 });
    }
  } else {
    const sp = ticketSplit(readTickets(box));
    if (sp.anzahl > 0 && !(parseInt(resEditAnzahlInput.value, 10) > 0)) {
      resEditAnzahlInput.value = sp.erwachsene;
      if (resEditKinderInput) resEditKinderInput.value = sp.kinder;
    }
  }
});
function readArt(sel) { return sel && sel.value === "online" ? "online" : "gruppe"; }
updateArtPlaceholders();

async function addReservation() {
  if (!docRef) return;
  if (!verifyNichtArchiviert()) return;
  const name = reservationNameInput.value.trim();
  if (!name) { showToast("Bitte einen Gruppennamen eingeben."); return; }
  const split = readResInput(reservationArtInput, reservationAnzahlInput, reservationKinderInput, resTicketsBoxes.reservation);
  if (!split) return;
  try {
    await addDoc(collection(docRef, "reservierungen"), { name, ...split, art: readArt(reservationArtInput), erstellt: serverTimestamp() });
    reservationNameInput.value = "";
    if (reservationArtInput) reservationArtInput.value = "gruppe";
    setTickets(resTicketsBoxes.reservation, null);
    updateArtPlaceholders();
    reservationAnzahlInput.value = "";
    if (reservationKinderInput) reservationKinderInput.value = "";
  } catch (err) {
    showToast("Fehler: " + err.message);
  }
}

function openResEdit(target) {
  const r = target.type === "live"
    ? currentReservations.find((x) => x.id === target.id)
    : pendingNewTripReservations[target.index];
  if (!r) return;
  resEditTarget = target;
  resEditNameInput.value = r.name;
  if (resEditArtInput) resEditArtInput.value = resArt(r);
  setTickets(resTicketsBoxes.edit, r.tickets || (resArt(r) === "online" ? { ea: resErw(r), ek: resKin(r) } : null));
  updateArtPlaceholders();
  resEditAnzahlInput.value = resErw(r);
  if (resEditKinderInput) resEditKinderInput.value = resKin(r);
  resEditOverlay?.classList.remove("hidden");
  resEditNameInput.focus();
}

function closeResEdit() {
  resEditOverlay?.classList.add("hidden");
  resEditTarget = null;
}

async function saveResEdit() {
  if (!resEditTarget) return;
  const name = resEditNameInput.value.trim();
  if (!name) { showToast("Bitte einen Gruppennamen eingeben."); return; }
  const split = readResInput(resEditArtInput, resEditAnzahlInput, resEditKinderInput, resTicketsBoxes.edit);
  if (!split) return;
  if (resEditTarget.type === "new") {
    const r = pendingNewTripReservations[resEditTarget.index];
    if (r) {
      Object.assign(r, { name }, split, { art: readArt(resEditArtInput) });
      if (!split.tickets) delete r.tickets;
    }
    closeResEdit();
    renderNewTripReservations();
    return;
  }
  if (!docRef || !verifyNichtArchiviert()) return;
  try {
    await updateDoc(doc(collection(docRef, "reservierungen"), resEditTarget.id), { name, ...split, art: readArt(resEditArtInput), tickets: split.tickets || deleteField() });
    closeResEdit();
    showToast("Reservierung aktualisiert.");
  } catch (err) {
    showToast("Fehler: " + err.message);
  }
}

// --- Vorreservierte Gruppen beim Anlegen einer NEUEN Fahrt (noch ohne docRef) ---
function renderNewTripReservations() {
  if (!newTripReservationsList) return;
  if (!pendingNewTripReservations.length) {
    newTripReservationsList.innerHTML = '<li class="activity-empty">Noch keine Reservierung hinzugefügt.</li>';
    return;
  }
  newTripReservationsList.innerHTML = "";
  pendingNewTripReservations.forEach((r, i) => {
    const li = document.createElement("li");
    li.className = "reservation-item";
    li.innerHTML = `
      <span class="reservation-name">${resArtBadge(r)}${escapeHtml(r.name)}</span>
      <span class="reservation-anzahl">${resLabel(r)}${r.tickets ? `<small class="res-tickets-text">${escapeHtml(resTicketsText(r))}</small>` : ""}</span>
      <button type="button" class="reservation-edit" data-edit-index="${i}" aria-label="Reservierung bearbeiten">✏️</button>
      <button type="button" class="reservation-remove" data-remove-index="${i}" aria-label="Reservierung entfernen">✕</button>
    `;
    newTripReservationsList.appendChild(li);
  });
  newTripReservationsList.querySelectorAll("[data-edit-index]").forEach((btn) => {
    btn.addEventListener("click", () => openResEdit({ type: "new", index: parseInt(btn.dataset.editIndex, 10) }));
  });
  newTripReservationsList.querySelectorAll("[data-remove-index]").forEach((btn) => {
    btn.addEventListener("click", () => {
      pendingNewTripReservations.splice(parseInt(btn.dataset.removeIndex, 10), 1);
      renderNewTripReservations();
    });
  });
}

function addNewTripReservation() {
  const name = newTripResNameInput.value.trim();
  if (!name) { showToast("Bitte einen Gruppennamen eingeben."); return; }
  const split = readResInput(newTripResArtInput, newTripResAnzahlInput, newTripResKinderInput, resTicketsBoxes.newTrip);
  if (!split) return;
  pendingNewTripReservations.push({ name, ...split, art: readArt(newTripResArtInput) });
  if (newTripResArtInput) newTripResArtInput.value = "gruppe";
  setTickets(resTicketsBoxes.newTrip, null);
  updateArtPlaceholders();
  newTripResNameInput.value = "";
  newTripResAnzahlInput.value = "";
  if (newTripResKinderInput) newTripResKinderInput.value = "";
  renderNewTripReservations();
}
function setConnStatus(state) { applyConnStatus(connStatus, state); }

async function addFahrgaeste(kategorie, delta, hinweis, gruppenName, split, art) {
  if (!docRef || !delta) return;
  if (!verifyNichtArchiviert()) return;
  try {
    await updateDoc(docRef, { [kategorie]: increment(delta), aktualisiert: serverTimestamp() });
    const eventData = {
      kategorie, anzahl: delta, kasse: session.kasse, standort: session.standort, zeit: serverTimestamp()
    };
    if (hinweis) eventData.hinweis = hinweis;
    if (gruppenName) eventData.gruppenName = gruppenName;
    if (split) { eventData.erwachsene = split.erwachsene; eventData.kinder = split.kinder; }
    if (art) eventData.art = art;
    await addDoc(collection(docRef, "ereignisse"), eventData);
  } catch (err) {
    showToast("Fehler beim Speichern: " + err.message);
  }
}

// ---------------------------------------------------------
// Fahrtbericht exportieren (Statistik + komplette Live-Aktivität)
// ---------------------------------------------------------
async function exportFahrtBericht() {
  if (!docRef || !currentTripData) { showToast("Keine aktive Fahrt zum Exportieren."); return; }
  exportReportBtn.disabled = true;
  const originalLabel = exportReportBtn.textContent;
  exportReportBtn.textContent = "Erstelle Bericht…";
  try {
    const q = query(collection(docRef, "ereignisse"), orderBy("zeit", "asc"));
    const snap = await getDocs(q);
    const events = [];
    snap.forEach((d) => events.push(d.data()));
    printHtmlDocument(buildFahrtBerichtHtml(events));
  } catch (err) {
    showToast("Fehler beim Erstellen des Berichts: " + err.message);
  } finally {
    exportReportBtn.disabled = false;
    exportReportBtn.textContent = originalLabel;
  }
}

function buildFahrtBerichtHtml(events) {
  const d = currentTripData;
  const einzel = clamp0(d.einzelperson) + clamp0(d.erwachsene) + clamp0(d.kinder);
  const fam = clamp0(d.familien), grp = clamp0(d.gruppen);
  const total = computeTotal(d);
  const seats = clamp0(d.sitzplaetze);
  const reserviert = reservedSum;
  const free = seats - total - reserviert;
  const auslastung = seats > 0 ? Math.round(((total + reserviert) / seats) * 100) : 0;

  const erstelltText = d.erstellt && typeof d.erstellt.toDate === "function"
    ? new Intl.DateTimeFormat("de-DE", { dateStyle: "medium", timeStyle: "short" }).format(d.erstellt.toDate())
    : "–";

  const eventRows = events.map((e) => {
    const ort = e.standort ? (STANDORT_LABEL[e.standort] || e.standort) : "–";
    const kat = KATEGORIE_LABEL[e.kategorie] || e.kategorie;
    const hinweisText = e.hinweis ? ` (${e.hinweis})` : "";
    const sign = e.anzahl > 0 ? "+" : "";
    return `<tr>
      <td>${formatTimeDE(e.zeit)}</td>
      <td>${escapeHtml(ort)}</td>
      <td>${escapeHtml(e.kasse || "–")}</td>
      <td>${escapeHtml(kat + hinweisText)}</td>
      <td class="num">${sign}${e.anzahl}</td>
    </tr>`;
  }).join("");

  const reservationRows = currentReservations.length
    ? currentReservations.map((r) => `<tr><td>${escapeHtml(r.name)}${resArt(r) === "online" ? " (Online)" : ""}${r.tickets ? `<br><small>${escapeHtml(resTicketsText(r))}</small>` : ""}</td><td class="num">${resErw(r)}</td><td class="num">${resKin(r)}</td><td class="num">${clamp0(r.anzahl)}</td></tr>`).join("")
    : `<tr><td colspan="4" class="empty">Keine offenen Reservierungen</td></tr>`;

  const gruppenEvents = events.filter((e) => e.kategorie === "gruppen" && e.gruppenName && e.anzahl > 0);
  const gruppenRows = gruppenEvents.length
    ? gruppenEvents.map((e) => `<tr><td>${escapeHtml(e.gruppenName)}${e.art === "online" ? " (Online)" : ""}</td><td>${formatTimeDE(e.zeit)}</td><td class="num">${e.erwachsene ?? e.anzahl}</td><td class="num">${e.kinder ?? 0}</td><td class="num">${e.anzahl}</td></tr>`).join("")
    : `<tr><td colspan="5" class="empty">Keine namentlichen Gruppen erfasst</td></tr>`;

  const erstelltBerichtText = new Intl.DateTimeFormat("de-DE", { dateStyle: "medium", timeStyle: "short" }).format(new Date());

  return `<!DOCTYPE html>
<html lang="de"><head><meta charset="UTF-8">
<title>Fahrtbericht ${formatDateDE(d.fahrtag)} – ${ZUG_LABEL[d.zug] || d.zug}</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: Arial, Helvetica, sans-serif; color: #201c15; margin: 28px; }
  h1 { color: #263c2b; font-size: 22px; margin: 0 0 2px; }
  .sub { color: #a8532f; font-weight: bold; font-size: 12px; text-transform: uppercase; letter-spacing: 0.05em; margin: 0 0 22px; }
  h2 { color: #263c2b; font-size: 14px; border-bottom: 2px solid #263c2b; padding-bottom: 4px; margin: 26px 0 10px; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { border-bottom: 1px solid #ddd; padding: 6px 8px; text-align: left; }
  th { background: #f2f3f6; font-size: 10px; text-transform: uppercase; letter-spacing: 0.03em; color: #555; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  td.empty { text-align: center; color: #888; }
  .meta-grid { display: flex; gap: 30px; flex-wrap: wrap; margin-bottom: 4px; }
  .meta-item { min-width: 110px; }
  .meta-label { font-size: 10px; text-transform: uppercase; color: #888; display: block; }
  .meta-value { font-size: 15px; font-weight: bold; }
  .stat-grid { display: flex; gap: 14px; flex-wrap: wrap; }
  .stat-box { border: 1px solid #ddd; border-radius: 6px; padding: 8px 14px; min-width: 90px; text-align: center; }
  .stat-box .n { font-size: 19px; font-weight: bold; display: block; }
  .stat-box .l { font-size: 9px; text-transform: uppercase; color: #888; letter-spacing: 0.03em; }
  .footer { margin-top: 30px; font-size: 10px; color: #999; text-align: center; }
  @media print {
    body { margin: 12mm; }
    h2 { page-break-after: avoid; }
    tr { page-break-inside: avoid; }
  }
</style>
</head>
<body>
  <h1>Fahrtbericht${schulungAktiv ? " (SCHULUNG – Übungsdaten)" : ""}</h1>
  <p class="sub">Fahrgastzähler · Kuckucks-Bähnel</p>

  <div class="meta-grid">
    <div class="meta-item"><span class="meta-label">Fahrtag</span><span class="meta-value">${formatDateDE(d.fahrtag)}</span></div>
    <div class="meta-item"><span class="meta-label">Zug</span><span class="meta-value">${ZUG_LABEL[d.zug] || d.zug}</span></div>
    <div class="meta-item"><span class="meta-label">Sitzplätze</span><span class="meta-value">${seats}</span></div>
    <div class="meta-item"><span class="meta-label">Fahrt angelegt</span><span class="meta-value" style="font-size:12px;">${erstelltText}</span></div>
  </div>

  <h2>Statistik</h2>
  <div class="stat-grid">
    <div class="stat-box"><span class="n">${einzel}</span><span class="l">Einzelperson</span></div>
    <div class="stat-box"><span class="n">${fam}</span><span class="l">Familie</span></div>
    <div class="stat-box"><span class="n">${grp}</span><span class="l">Gruppe</span></div>
    <div class="stat-box"><span class="n">${total}</span><span class="l">Fahrgäste gesamt</span></div>
    <div class="stat-box"><span class="n">${reserviert}</span><span class="l">Reserviert (offen)</span></div>
    <div class="stat-box"><span class="n">${free}</span><span class="l">Frei</span></div>
    <div class="stat-box"><span class="n">${auslastung}%</span><span class="l">Auslastung</span></div>
  </div>

  <h2>Gruppen (angekommen)</h2>
  <table>
    <thead><tr><th>Gruppe</th><th>Uhrzeit</th><th class="num">Erwachsene</th><th class="num">Kinder</th><th class="num">Gesamt</th></tr></thead>
    <tbody>${gruppenRows}</tbody>
  </table>

  <h2>Offene Reservierungen</h2>
  <table>
    <thead><tr><th>Gruppe</th><th class="num">Erwachsene</th><th class="num">Kinder</th><th class="num">Gesamt</th></tr></thead>
    <tbody>${reservationRows}</tbody>
  </table>

  <h2>Live-Aktivität – chronologisch (${events.length} Einträge)</h2>
  <table>
    <thead><tr><th>Uhrzeit</th><th>Standort</th><th>Kasse</th><th>Kategorie</th><th class="num">Änderung</th></tr></thead>
    <tbody>${eventRows || '<tr><td colspan="5" class="empty">Keine Zählungen erfasst</td></tr>'}</tbody>
  </table>

  <p class="footer">Erstellt am ${erstelltBerichtText} · Fahrgastzähler Kuckucks-Bähnel</p>

  <script>
    window.onload = function () {
      setTimeout(function () { window.focus(); window.print(); }, 200);
    };
  </script>
</body></html>`;
}

// Rendert ein HTML-Dokument in einem unsichtbaren iframe und öffnet dafür
// den Browser-Druckdialog (dort kann als Ziel "Als PDF speichern" gewählt
// werden) – ganz ohne zusätzliche Bibliotheken oder Pop-up-Fenster.
function printHtmlDocument(htmlContent) {
  const iframe = document.createElement("iframe");
  iframe.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden;";
  document.body.appendChild(iframe);
  const frameDoc = iframe.contentWindow.document;
  frameDoc.open();
  frameDoc.write(htmlContent);
  frameDoc.close();

  const cleanup = () => { if (iframe.parentNode) iframe.remove(); };
  iframe.contentWindow.addEventListener("afterprint", cleanup);
  setTimeout(cleanup, 120000); // Absicherung, falls "afterprint" nicht feuert
}

function subscribeToActivity() {
  const q = query(collection(docRef, "ereignisse"), orderBy("zeit", "desc"), limit(20));
  unsubActivity = onSnapshot(q, (snap) => {
    if (snap.empty) {
      activityList.innerHTML = '<li class="activity-empty">Noch keine Zählungen für diese Fahrt.</li>';
      return;
    }
    activityList.innerHTML = "";
    snap.forEach((docSnap) => {
      const d = docSnap.data();
      const li = document.createElement("li");
      const sign = d.anzahl > 0 ? "+" : "";
      const deltaClass = d.anzahl > 0 ? "activity-delta-pos" : "activity-delta-neg";
      const ort = d.standort ? `${STANDORT_LABEL[d.standort] || d.standort} – ` : "";
      const hinweis = d.hinweis ? ` · ${escapeHtml(d.hinweis)}` : "";
      li.innerHTML = `
        <span>${ort}${escapeHtml(d.kasse || "Kasse")} · ${KATEGORIE_LABEL[d.kategorie] || d.kategorie}${hinweis}</span>
        <span class="${deltaClass}">${sign}${d.anzahl}</span>
        <span class="activity-time">${formatTimeDE(d.zeit)}</span>
      `;
      activityList.appendChild(li);
    });
  });
}

async function undoLast() {
  if (!docRef) return;
  if (!verifyNichtArchiviert()) return;
  const q = query(collection(docRef, "ereignisse"), orderBy("zeit", "desc"), limit(1));
  const snap = await getDocs(q);
  if (snap.empty) { showToast("Keine Aktion zum Rückgängigmachen."); return; }
  const last = snap.docs[0];
  const d = last.data();
  try {
    await updateDoc(docRef, { [d.kategorie]: increment(-d.anzahl), aktualisiert: serverTimestamp() });
    await deleteDoc(last.ref);
    showToast(`Rückgängig: ${KATEGORIE_LABEL[d.kategorie] || d.kategorie} ${d.anzahl > 0 ? "-" : "+"}${Math.abs(d.anzahl)}`);
  } catch (err) {
    showToast("Fehler: " + err.message);
  }
}

function subscribeToHistory() {
  const q = query(collection(db, fahrtenCol()), orderBy("fahrtag", "desc"), limit(10));
  unsubHistory = onSnapshot(q, (snap) => {
    if (snap.empty) {
      historyBody.innerHTML = '<tr><td colspan="5" class="history-empty">Noch keine Fahrten erfasst.</td></tr>';
      latestHistoryRows = [];
      return;
    }
    historyBody.innerHTML = "";
    latestHistoryRows = [];
    snap.forEach((docSnap) => {
      const d = docSnap.data();
      const total = computeTotal(d);
      const seats = clamp0(d.sitzplaetze);
      const free = seats - total;
      latestHistoryRows.push({ fahrtag: d.fahrtag, zug: d.zug, total, seats, free });
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td>${formatDateDE(d.fahrtag)}</td>
        <td>${ZUG_LABEL[d.zug] || d.zug}</td>
        <td>${total}</td>
        <td>${seats}</td>
        <td>${free}</td>
      `;
      historyBody.appendChild(tr);
    });
  });
}

function exportCsv() {
  if (!latestHistoryRows.length) { showToast("Kein Verlauf zum Exportieren."); return; }
  const header = "Datum,Zug,Fahrgaeste,Sitzplaetze,Frei\n";
  const rows = latestHistoryRows.map(r =>
    `${r.fahrtag},${ZUG_LABEL[r.zug] || r.zug},${r.total},${r.seats},${r.free}`
  ).join("\n");
  const blob = new Blob([header + rows], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `kuckucksbaehnel_fahrten_${todayISO()}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

// ---------------------------------------------------------
// Reset-Bestätigung
// ---------------------------------------------------------
function openConfirm(text, onOk, okLabel = "Ja, zurücksetzen") {
  confirmText.textContent = text;
  confirmOk.textContent = okLabel;
  confirmDialog.classList.remove("hidden");
  const handler = () => { confirmDialog.classList.add("hidden"); confirmOk.removeEventListener("click", handler); onOk(); };
  confirmOk.addEventListener("click", handler);
}
confirmCancel.addEventListener("click", () => confirmDialog.classList.add("hidden"));

// Fragt zweimal nacheinander nach, für besonders folgenreiche Aktionen.
function openDoubleConfirm(text1, text2, onOk, okLabel = "Ja") {
  openConfirm(text1, () => {
    openConfirm(text2, onOk, okLabel);
  }, "Weiter");
}

async function resetTrip() {
  if (!docRef) return;
  if (!verifyNichtArchiviert()) return;
  try {
    await updateDoc(docRef, {
      einzelperson: 0, erwachsene: 0, kinder: 0, familien: 0, gruppen: 0, aktualisiert: serverTimestamp()
    });
    const evSnap = await getDocs(collection(docRef, "ereignisse"));
    await Promise.all(evSnap.docs.map((d) => deleteDoc(d.ref)));
    showToast("Zählung wurde zurückgesetzt.");
  } catch (err) {
    showToast("Fehler: " + err.message);
  }
}

// ---------------------------------------------------------
// Numpad
// ---------------------------------------------------------
function openNumpad(title, initial, onConfirm) {
  numpadTitle.textContent = title;
  numpadValue = initial > 0 ? String(initial) : "";
  numpadDisplay.textContent = numpadValue || "0";
  numpadOnConfirm = onConfirm;
  numpadOverlay.classList.remove("hidden");
}
function closeNumpad() { numpadOverlay.classList.add("hidden"); numpadOnConfirm = null; }

numpadOverlay.querySelectorAll(".numpad-key").forEach((btn) => {
  btn.addEventListener("click", () => {
    const key = btn.dataset.key;
    if (key === "clear") numpadValue = "";
    else if (key === "back") numpadValue = numpadValue.slice(0, -1);
    else if (numpadValue.length < 4) numpadValue += key;
    numpadDisplay.textContent = numpadValue || "0";
  });
});
numpadCancel.addEventListener("click", closeNumpad);
numpadOk.addEventListener("click", () => {
  const value = parseInt(numpadValue, 10);
  const cb = numpadOnConfirm;
  closeNumpad();
  if (cb && value > 0) cb(value);
  else if (value <= 0 || isNaN(value)) showToast("Bitte eine Anzahl größer 0 eingeben.");
});

// ---------------------------------------------------------
// Toast
// ---------------------------------------------------------
let toastTimer = null;
function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("show"), 3200);
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[c]);
}

// ---------------------------------------------------------
// Event-Listener: Zähl-Karten
// ---------------------------------------------------------
cardEinzelperson.addEventListener("click", () => addFahrgaeste("einzelperson", 1));
cardFamilie.addEventListener("click", () => addFahrgaeste("familien", 4));
familieAndereAnzahl.addEventListener("click", () => {
  openNumpad("Familie – abweichende Personenzahl", 0, (n) => addFahrgaeste("familien", n));
});

function openEntfernenNumpad(kategorie, label, countEl) {
  openNumpad(`${label} entfernen`, 0, (n) => {
    const aktuell = parseInt(countEl.textContent, 10) || 0;
    const menge = Math.min(n, aktuell);
    if (menge <= 0) { showToast("Niemand zum Entfernen vorhanden."); return; }
    addFahrgaeste(kategorie, -menge);
  });
}
minusEinzelperson.addEventListener("click", (e) => {
  e.stopPropagation();
  openEntfernenNumpad("einzelperson", "Einzelpersonen", countEinzelperson);
});
minusFamilien.addEventListener("click", (e) => {
  e.stopPropagation();
  openEntfernenNumpad("familien", "Personen aus Familie", countFamilien);
});
minusGruppen.addEventListener("click", (e) => {
  e.stopPropagation();
  openEntfernenNumpad("gruppen", "Personen aus Gruppe", countGruppen);
});

function updateGruppeDisplay() { gruppeDisplay.textContent = pendingGruppe; }
gruppeMinus.addEventListener("click", () => { pendingGruppe = Math.max(1, pendingGruppe - 1); updateGruppeDisplay(); });
gruppePlus.addEventListener("click", () => { pendingGruppe = Math.min(999, pendingGruppe + 1); updateGruppeDisplay(); });
gruppeDisplay.addEventListener("click", () => {
  openNumpad("Gruppengröße eingeben", pendingGruppe, (n) => { pendingGruppe = Math.min(999, n); updateGruppeDisplay(); });
});
gruppeAdd.addEventListener("click", () => {
  addFahrgaeste("gruppen", pendingGruppe);
  pendingGruppe = 1;
  updateGruppeDisplay();
});

undoLastBtn.addEventListener("click", undoLast);
exportReportBtn.addEventListener("click", exportFahrtBericht);
resetDayBtn.addEventListener("click", () => {
  openDoubleConfirm(
    "Zählung dieser Fahrt wirklich auf 0 zurücksetzen? Die Sitzplatzanzahl bleibt erhalten.",
    "Wirklich sicher? Alle bisherigen Zählungen dieser Fahrt gehen dabei unwiderruflich verloren.",
    resetTrip,
    "Ja, zurücksetzen"
  );
});
exportCsvBtn.addEventListener("click", exportCsv);
changeSessionBtn.addEventListener("click", leaveApp);
viewerChangeSessionBtn.addEventListener("click", leaveApp);
previewViewerBtn.addEventListener("click", showViewerPreview);
backToEditorBtn.addEventListener("click", backToEditorView);

editSeatsBtn.addEventListener("click", openWagenEdit);
wagenEditCancel.addEventListener("click", closeWagenEdit);
wagenEditSave.addEventListener("click", saveWagenEdit);
toggleSeatEditOverrideBtn.addEventListener("click", () => {
  const visible = seatEditOverrideField.classList.toggle("hidden") === false;
  toggleSeatEditOverrideBtn.textContent = visible ? "abweichende Gesamtzahl ausblenden" : "abweichende Gesamtzahl…";
  if (!visible) sitzplaetzeEditOverrideInput.value = "";
  updateWagenEditTotal();
});
sitzplaetzeEditOverrideInput.addEventListener("input", updateWagenEditTotal);

window.addEventListener("online", () => { if (docRef) subscribeToTrip(); });
window.addEventListener("offline", () => {
  if (session?.rolle === "betrachter") applyConnStatus(viewerConnStatus, "offline");
  else applyConnStatus(connStatus, "offline");
});

// ---------------------------------------------------------
// Design-Umschalter (klassisch / modern)
// ---------------------------------------------------------
const THEME_KEY = "kb_theme";
const themeToggleBtn = document.getElementById("themeToggleBtn");
const themeToggleLabel = document.getElementById("themeToggleLabel");

function applyThemeToggleLabel() {
  const current = document.documentElement.getAttribute("data-theme") || "classic";
  themeToggleLabel.textContent = current === "classic" ? "Modernes Design" : "Klassisches Design";
  themeToggleBtn.querySelector(".theme-toggle-icon").textContent = current === "classic" ? "🚉" : "🎫";
}

function initThemeToggle() {
  applyThemeToggleLabel();
  themeToggleBtn.addEventListener("click", () => {
    const current = document.documentElement.getAttribute("data-theme") || "classic";
    const next = current === "classic" ? "modern" : "classic";
    document.documentElement.setAttribute("data-theme", next);
    try { localStorage.setItem(THEME_KEY, next); } catch (e) { /* ignore */ }
    applyThemeToggleLabel();
  });
}


// ---------------------------------------------------------
// Interaktive Lektionen (nur im Schulungsmodus) – Inhalte in lektionen.js
// ---------------------------------------------------------
const LERN_KEY = "kb_lernen_v1";
let lernFortschritt = {};
try { lernFortschritt = JSON.parse(localStorage.getItem(LERN_KEY) || "{}") || {}; } catch (e) { /* ignore */ }
const saveLern = () => { try { localStorage.setItem(LERN_KEY, JSON.stringify(lernFortschritt)); } catch (e) { /* ignore */ } };

let lernOpen = false;
let lernLesson = null;      // aktive Lektion (Objekt) oder null = Übersicht
let lernStepBase = null;    // Zustand beim Start des aktuellen Schrittes
let lernStepDone = false;
let lernQuizPick = null;
let lernTimer = null;

const lernFab = document.createElement("button");
lernFab.type = "button"; lernFab.id = "lernenFab"; lernFab.className = "lernen-fab hidden";
lernFab.textContent = "🎓 Lektionen";
const lernPanel = document.createElement("div");
lernPanel.id = "lernenPanel"; lernPanel.className = "lernen-panel hidden"; lernPanel.setAttribute("role", "dialog");
document.body.append(lernFab, lernPanel);

function lernState() {
  const d = currentTripData;
  const inApp = !!(d && session && !appScreen.classList.contains("hidden"));
  const einzel = d ? clamp0(d.einzelperson) + clamp0(d.erwachsene) + clamp0(d.kinder) : 0;
  const total = d ? computeTotal(d) : 0;
  const seats = d ? clamp0(d.sitzplaetze) : 0;
  return {
    inApp, total, einzel, fam: d ? clamp0(d.familien) : 0, grp: d ? clamp0(d.gruppen) : 0,
    seats, reserved: reservedSum, pct: seats > 0 ? (total + reservedSum) / seats : 0,
    fullOpen: !fullOverlay.classList.contains("hidden"),
    res: currentReservations.map((r) => ({ id: r.id, art: r.art, tickets: r.tickets, anzahl: clamp0(r.anzahl) })),
    resAnzahl: Object.fromEntries(currentReservations.map((r) => [r.id, clamp0(r.anzahl)]))
  };
}
const lernProg = (id) => (lernFortschritt[id] ||= { step: 0, done: false });

function lernRender() {
  lernFab.classList.toggle("hidden", !schulungAktiv);
  if (!schulungAktiv || !lernOpen) { lernPanel.classList.add("hidden"); return; }
  lernPanel.classList.remove("hidden");
  if (!lernLesson) {
    lernPanel.innerHTML = `<div class="lernen-head"><strong>🎓 Lektionen für neue Kolleg:innen</strong><button type="button" class="lernen-x" data-l="close" aria-label="Schließen">✕</button></div>
      <p class="lernen-sub">Übe Schritt für Schritt – die App erkennt automatisch, wenn du eine Aufgabe erledigt hast.</p>
      ${LEKTIONEN.map((l) => { const p = lernProg(l.id); const n = l.schritte.length;
        return `<button type="button" class="lernen-lesson" data-lesson="${l.id}"><span>${p.done ? "✅" : "▶"} ${l.titel}</span><small>${l.dauer} · ${p.done ? "abgeschlossen" : `Schritt ${Math.min(p.step + 1, n)}/${n}`}</small></button>`; }).join("")}`;
    return;
  }
  const l = lernLesson, p = lernProg(l.id), n = l.schritte.length;
  if (p.step >= n) {
    p.done = true; saveLern();
    lernPanel.innerHTML = `<div class="lernen-head"><strong>${l.titel}</strong><button type="button" class="lernen-x" data-l="close">✕</button></div>
      <p class="lernen-done">🎉 Geschafft! Lektion abgeschlossen.</p>
      <div class="lernen-actions"><button type="button" class="btn btn-ghost btn-small" data-l="restart">Nochmal üben</button><button type="button" class="btn btn-brass btn-small" data-l="list">Zur Übersicht</button></div>`;
    return;
  }
  const st = l.schritte[p.step];
  let body = "";
  if (st.typ === "info") {
    body = `<p class="lernen-text">${st.text}</p><div class="lernen-actions"><button type="button" class="btn btn-brass btn-small" data-l="next">Weiter</button></div>`;
  } else if (st.typ === "aktion") {
    body = `<p class="lernen-text">${st.text}</p>${st.hinweis ? `<p class="lernen-hint">💡 ${st.hinweis}</p>` : ""}
      <p class="lernen-status ${lernStepDone ? "ok" : ""}">${lernStepDone ? "✅ Erkannt – gut gemacht!" : "⏳ Ich warte auf deine Aktion …"}</p>
      <div class="lernen-actions"><button type="button" class="link-btn" data-l="skip">Überspringen</button>${lernStepDone ? '<button type="button" class="btn btn-brass btn-small" data-l="next">Weiter</button>' : ""}</div>`;
  } else {
    const fertig = lernQuizPick === st.richtig;
    body = `<p class="lernen-text"><strong>${st.frage}</strong></p>
      <div class="lernen-opts">${st.optionen.map((o, i) => `<button type="button" class="lernen-opt ${lernQuizPick === i ? (i === st.richtig ? "ok" : "bad") : ""}" data-pick="${i}" ${fertig ? "disabled" : ""}>${o}</button>`).join("")}</div>
      ${lernQuizPick !== null ? `<p class="lernen-status ${fertig ? "ok" : ""}">${fertig ? "✅ Richtig! " : "❌ Leider nicht. "}${st.erklaerung}</p>` : ""}
      <div class="lernen-actions">${fertig ? '<button type="button" class="btn btn-brass btn-small" data-l="next">Weiter</button>' : ""}</div>`;
  }
  lernPanel.innerHTML = `<div class="lernen-head"><strong>${l.titel}</strong><button type="button" class="lernen-x" data-l="close" aria-label="Schließen">✕</button></div>
    <div class="lernen-bar"><span style="width:${Math.round((p.step / n) * 100)}%"></span></div>
    <p class="lernen-sub">Schritt ${p.step + 1} von ${n}</p>${body}
    <button type="button" class="link-btn lernen-back" data-l="list">‹ Übersicht</button>`;
}

function lernStartStep() {
  lernStepBase = lernState(); lernStepDone = false; lernQuizPick = null; lernRender();
}
function lernTick() {
  if (!schulungAktiv || !lernOpen || !lernLesson) return;
  const p = lernProg(lernLesson.id);
  const st = lernLesson.schritte[p.step];
  if (!st || st.typ !== "aktion" || lernStepDone) return;
  if (st.check(lernState(), lernStepBase)) { lernStepDone = true; lernRender(); }
}
function lernNext() {
  const p = lernProg(lernLesson.id); p.step += 1; saveLern();
  if (p.step >= lernLesson.schritte.length) { lernRender(); return; }
  lernStartStep();
}
lernFab.addEventListener("click", () => { lernOpen = !lernOpen; lernRender(); });
lernPanel.addEventListener("click", (ev) => {
  const t = ev.target.closest("button"); if (!t) return;
  if (t.dataset.lesson) {
    lernLesson = LEKTIONEN.find((x) => x.id === t.dataset.lesson);
    const p = lernProg(lernLesson.id); if (p.done) { p.step = 0; p.done = false; saveLern(); }
    lernStartStep(); return;
  }
  if (t.dataset.pick !== undefined) { lernQuizPick = parseInt(t.dataset.pick, 10); lernRender(); return; }
  switch (t.dataset.l) {
    case "close": lernOpen = false; lernRender(); break;
    case "list": lernLesson = null; lernRender(); break;
    case "next": case "skip": lernNext(); break;
    case "restart": { const p = lernProg(lernLesson.id); p.step = 0; p.done = false; saveLern(); lernStartStep(); break; }
  }
});
lernTimer = setInterval(lernTick, 600);


// ---------------------------------------------------------
// App installieren (PWA): Installieren-Knopf + Service Worker
// ---------------------------------------------------------
const installBtn = el("installBtn");
let installPrompt = null;
const istInstalliert = () => window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
const istIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

if ("serviceWorker" in navigator && location.protocol !== "file:") {
  navigator.serviceWorker.register("sw.js").catch(() => { /* ignore */ });
}
function zeigeInstallHinweis() {
  const ov = document.createElement("div");
  ov.className = "install-hint-overlay";
  ov.innerHTML = `<div class="install-hint-card"><strong>📲 App installieren</strong>
    <p>${istIos()
      ? "Tippe unten in Safari auf <b>Teilen</b> (Quadrat mit Pfeil) und wähle <b>„Zum Home-Bildschirm“</b>."
      : "Öffne das Browser-Menü (⋮) und wähle <b>„App installieren“</b> bzw. <b>„Zum Startbildschirm hinzufügen“</b>."}</p>
    <button type="button" class="btn btn-brass btn-small">Verstanden</button></div>`;
  ov.addEventListener("click", () => ov.remove());
  document.body.appendChild(ov);
}
function renderInstallBtn() {
  if (!installBtn) return;
  const zeigen = !istInstalliert() && (installPrompt || istIos());
  installBtn.classList.toggle("hidden", !zeigen);
}
window.addEventListener("beforeinstallprompt", (ev) => { ev.preventDefault(); installPrompt = ev; renderInstallBtn(); });
window.addEventListener("appinstalled", () => { installPrompt = null; renderInstallBtn(); showToast("App installiert."); });
installBtn?.addEventListener("click", async () => {
  if (installPrompt) {
    installPrompt.prompt();
    try { await installPrompt.userChoice; } catch (e) { /* ignore */ }
    installPrompt = null; renderInstallBtn();
  } else {
    zeigeInstallHinweis();
  }
});
renderInstallBtn();

// ---------------------------------------------------------
// Start
// ---------------------------------------------------------
initThemeToggle();
initAuthScreen();
initSetupScreen();
