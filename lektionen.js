// ===========================================================
// Interaktive Lektionen für den Schulungsmodus.
// Neue Lektionen/Schritte einfach hier ergänzen – kein weiterer Code nötig.
//
// Schritt-Typen:
//   { typ: "info",   text }                           -> "Weiter"-Knopf
//   { typ: "aktion", text, hinweis?, check(c, b) }    -> wird automatisch erkannt
//   { typ: "quiz",   frage, optionen[], richtig, erklaerung }
// c = aktueller Zustand, b = Zustand beim Start des Schritts:
//   inApp, total, einzel, fam, grp, seats, reserved, pct, fullOpen,
//   res[] (Reservierungen), resAnzahl{id:anzahl}
// ===========================================================
const mehr = (a, b) => (a || 0) > (b || 0);

export const LEKTIONEN = [
  {
    id: "zaehlen",
    titel: "1 · Fahrgäste zählen",
    dauer: "ca. 5 Min.",
    schritte: [
      { typ: "info", text: "Du übst jetzt in einer Übungsfahrt – nichts davon landet in der echten Statistik. Tippe unten auf „Weiter“, sobald du bereit bist." },
      {
        typ: "aktion",
        text: "Wähle oben deinen Standort (z. B. Neustadt). Tippe auf „+ Neuen Fahrtag anlegen“, wähle heute und einen Wagen und lege den Fahrtag mit allen Zügen an. Tippe dann in der Liste bei deinem Fahrtag auf einen Zug (z. B. D3).",
        hinweis: "Tipp: Mit „abweichende Gesamtzahl…“ kannst du auch eine kleine Platzzahl wie 12 eingeben – das brauchst du in Lektion 3.",
        check: (c) => c.inApp
      },
      { typ: "aktion", text: "Ein Fahrgast kauft ein Einzelticket: Tippe auf „Einzelperson“.", check: (c, b) => mehr(c.einzel, b.einzel) },
      { typ: "aktion", text: "Eine Familie kommt: Tippe auf „Familie“. Sie zählt automatisch als 4 Personen.", check: (c, b) => mehr(c.fam, b.fam) },
      { typ: "aktion", text: "Eine Gruppe mit 3 Personen steht am Schalter: Stelle 3 ein und tippe auf „Gruppe hinzufügen“.", check: (c, b) => c.grp - b.grp >= 3 },
      { typ: "aktion", text: "Oh, falsch gezählt! Mach die letzte Aktion rückgängig („Letzte Aktion rückgängig“ ganz unten) – oder nutze „− entfernen“.", check: (c, b) => c.total < b.total },
      {
        typ: "quiz", frage: "Wie viele Personen zählt „Familie“ standardmäßig?",
        optionen: ["2", "3", "4", "5"], richtig: 2,
        erklaerung: "Eine Familie zählt standardmäßig 4 Personen. Weicht die Größe ab, nutzt du „abweichende Personenzahl …“."
      }
    ]
  },
  {
    id: "reservierungen",
    titel: "2 · Reservierungen",
    dauer: "ca. 5 Min.",
    schritte: [
      { typ: "info", text: "Öffne deinen Übungs-Zug (oder lege einen Fahrtag an und wähle einen Zug). Du findest das Panel „Reservierte Gruppen“ direkt unter der Sitzplatzanzeige." },
      {
        typ: "aktion",
        text: "Lege eine Gruppenreservierung an: Art „Gruppe“, Name „Schulklasse“, 8 Erwachsene und 2 Kinder → „+ Hinzufügen“.",
        check: (c, b) => c.res.filter((r) => r.art !== "online").length > b.res.filter((r) => r.art !== "online").length
      },
      { typ: "info", text: "Beachte: Die graue Zahl „Reserviert“ wächst und „Frei“ sinkt – reservierte Plätze gelten als vergeben. Auch Kinder belegen einen Sitzplatz." },
      {
        typ: "aktion",
        text: "Die Gruppe ist größer als gemeldet. Tippe bei der Reservierung auf ✏️ und ändere die Anzahl.",
        check: (c, b) => c.res.some((r) => b.resAnzahl[r.id] !== undefined && b.resAnzahl[r.id] !== r.anzahl)
      },
      {
        typ: "aktion",
        text: "Jetzt eine Online-Reservierung: Wähle die Art „Online (pretix)“, gib eine Bestellnummer ein und trage z. B. 2× „Hin/Rück Erw.“ und 2× „Hin/Rück Kind“ ein → „+ Hinzufügen“.",
        check: (c, b) => c.res.filter((r) => r.art === "online" && r.tickets).length > b.res.filter((r) => r.art === "online" && r.tickets).length
      },
      {
        typ: "aktion",
        text: "Die Schulklasse ist angekommen: Tippe bei ihr auf „✓ Angekommen“.",
        check: (c, b) => c.res.length < b.res.length && c.grp > b.grp
      },
      {
        typ: "quiz", frage: "Was passiert mit den Plätzen einer reservierten Gruppe, die noch nicht angekommen ist?",
        optionen: ["Sie bleiben frei, bis die Gruppe da ist", "Sie gelten schon als vergeben", "Sie werden nur in Lambrecht abgezogen"], richtig: 1,
        erklaerung: "Reservierte Plätze zählen sofort als vergeben, damit nichts überbucht wird."
      }
    ]
  },
  {
    id: "auslastung",
    titel: "3 · Auslastung & „Vollbesetzt“",
    dauer: "ca. 3 Min.",
    schritte: [
      {
        typ: "aktion",
        text: "Du brauchst eine Übungsfahrt mit wenigen Plätzen. Lege einen neuen Fahrtag an und gib unter „abweichende Gesamtzahl…“ z. B. 10 Sitzplätze ein – oder nutze einen Zug mit höchstens 20 Plätzen.",
        check: (c) => c.inApp && c.seats > 0 && c.seats <= 20
      },
      { typ: "aktion", text: "Fülle den Zug auf mindestens 50 %: Du siehst einen gelben Warnhinweis.", check: (c) => c.inApp && c.pct >= 0.5 },
      { typ: "aktion", text: "Weiter auf mindestens 75 %: Die Warnung wird deutlicher.", check: (c) => c.inApp && c.pct >= 0.75 },
      { typ: "aktion", text: "Jetzt voll machen (100 %): Es erscheint das Popup „Vollbesetzt!“ mit Gong (Dauerschleife).", hinweis: "Auf dem Handy musst du die Seite vorher einmal angetippt haben, sonst bleibt der Ton aus.", check: (c) => c.fullOpen },
      { typ: "aktion", text: "Schließe das Popup mit „Verstanden“ – der Gong verstummt.", check: (c) => !c.fullOpen && c.pct >= 1 },
      {
        typ: "quiz", frage: "Ab wann erscheint das Popup „Vollbesetzt!“?",
        optionen: ["Ab 75 %", "Bei 100 % (Fahrgäste + Reservierungen)", "Erst wenn alle Plätze gezählt sind, ohne Reservierungen"], richtig: 1,
        erklaerung: "Fahrgäste und Reservierungen zusammen zählen. Bei 100 % erscheint das Popup einmalig mit Gong."
      }
    ]
  },
  {
    id: "wissen",
    titel: "4 · Wissens-Check",
    dauer: "ca. 3 Min.",
    schritte: [
      {
        typ: "quiz", frage: "Eine Fahrt ist von gestern. Was ist möglich?",
        optionen: ["Weiterzählen", "Nur ansehen, Bericht und CSV exportieren", "Wagen ändern"], richtig: 1,
        erklaerung: "Fahrten sind nach dem Fahrtag automatisch archiviert: nur Ansehen und Export."
      },
      {
        typ: "quiz", frage: "Kasse 1 (Neustadt) und Kasse 2 (Elmstein) zählen beide den Zug D3. Wie gehst du vor?",
        optionen: ["Jede Kasse legt einen eigenen Fahrtag an", "Der Fahrtag wird einmal angelegt; alle Kassen wählen dort denselben Zug", "Nur Neustadt darf zählen"], richtig: 1,
        erklaerung: "Pro Fahrtag gibt es D3–D6 nur einmal. Alle Kassen wählen denselben Zug in der Liste – der Standort wird bei jeder Zählung mitgespeichert."
      },
      {
        typ: "quiz", frage: "Eine Online-Familienkarte (pretix) wird reserviert. Wie viele Personen sind das?",
        optionen: ["1", "2", "4"], richtig: 2,
        erklaerung: "Familie = 4 Personen (2 Erwachsene + 2 Kinder). Die App rechnet das aus den Tickets automatisch."
      },
      {
        typ: "quiz", frage: "Ein Fahrtag wurde aus Versehen falsch angelegt. Was tust du?",
        optionen: ["Trotzdem benutzen", "Den Fahrtag in der Liste löschen (Papierkorb) und neu anlegen", "Zählung zurücksetzen"], richtig: 1,
        erklaerung: "Falsch angelegte Fahrtage führen zu falschen Zahlen. Lösche ihn mit dem Papierkorb, solange er noch nicht archiviert ist, und lege ihn neu an."
      },
      {
        typ: "quiz", frage: "Wozu dient der Betrachter-Modus?",
        optionen: ["Zum Zählen ohne Anmeldung", "Zum reinen Ansehen der Sitzplatzauslastung", "Zum Anlegen von Wagen"], richtig: 1,
        erklaerung: "Betrachter sehen nur die Auslastung – zählen, Fahrten anlegen oder Wagen ändern geht nicht."
      }
    ]
  }
];
