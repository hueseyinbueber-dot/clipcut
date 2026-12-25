# ClipCut

Eine sehr einfache CapCut-Alternative für die drei Kernfunktionen **Schneiden**, **Zusammenfügen** und **Text hinzufügen** — läuft komplett im Browser (ffmpeg.wasm), exportiert bis zu 4K.

Kein Server, keine Uploads, keine laufenden Kosten: Die Videos verlassen nie das Gerät der Nutzer:innen. Netlify hostet hier nur statische Dateien.

## Deployment auf Netlify

**Variante A — Drag & Drop (am schnellsten, 2 Minuten):**
1. Auf https://app.netlify.com/drop gehen (Netlify-Account empfohlen, sonst ist der Link nur temporär).
2. Den kompletten Inhalt dieses Ordners (nicht den Ordner selbst, sondern alle Dateien darin) per Drag & Drop in das Browserfenster ziehen.
3. Fertig — Netlify gibt eine URL aus.

**Variante B — Git-Repo (empfohlen für spätere Änderungen):**
1. Diesen Ordner in ein neues GitHub-Repo pushen.
2. Auf https://app.netlify.com → "Add new site" → "Import an existing project" → Repo auswählen.
3. Build command: leer lassen. Publish directory: `.` (ist bereits in `netlify.toml` gesetzt).
4. Deploy klicken.

Es gibt **keinen Build-Schritt** — es ist eine reine HTML/CSS/JS-Seite, nichts muss kompiliert werden.

## Kombinierte Timeline (wie bei CapCut)

Sobald Videos hinzugefügt sind, zeigt Schritt 2 **eine einzige Vorschau für alle Clips zusammen** — genau so, wie sie am Ende zusammengeschnitten werden, nicht pro Clip einzeln:

- Darunter liegt **eine durchgehende Zeitleiste** mit einem Filmstreifen-Segment pro Clip (kleine Vorschaubilder aus dem jeweiligen Video).
- **Trimmen:** An den weißen Griffen links/rechts an jedem Segment ziehen — die große Vorschau springt dabei live an die neue Start-/Endposition.
- **Reihenfolge ändern:** Am ⠿-Griff oben auf einem Segment ziehen, um es an eine andere Stelle zu verschieben (funktioniert auch per Touch).
- **Abspielen:** Der ▶-Button spielt alle Clips der Reihe nach ab (mit Ton), inklusive automatischem Wechsel an den Clip-Grenzen, mit einem weißen Abspielmarker auf der Zeitleiste und Zeitanzeige "aktuelle Zeit / Gesamtlänge".
- **Direkt springen:** Einfach auf eine Stelle in der Zeitleiste tippen/klicken (oder darüber ziehen), um die Vorschau sofort dorthin zu scrubben.
- Ein Segment lässt sich über das ✕ direkt entfernen.

## Offline-Nutzung (auch ohne Internet)

ClipCut ist eine **PWA (Progressive Web App)** mit Service Worker: Beim ersten Öffnen lädt die App einmalig alles herunter (inkl. der 33-MB-FFmpeg-Engine) und speichert es im Browser. Danach funktioniert die komplette App — Schneiden, Zusammenfügen, Text, Export — **ganz ohne Internetverbindung**, z. B. im Flugmodus. Unten auf der Seite steht "✓ Offline-bereit", sobald das abgeschlossen ist.

Zusätzlich lässt sich die App "installieren" für ein eigenes App-Icon ohne Browser-Drumherum:
- **Handy (iOS):** Seite in Safari öffnen → Teilen-Symbol → "Zum Home-Bildschirm".
- **Handy (Android/Chrome):** Seite öffnen → Menü (⋮) → "App installieren" bzw. "Zum Startbildschirm hinzufügen".
- **Desktop (Chrome/Edge):** Install-Symbol in der Adressleiste anklicken.

Wichtig: Für den Offline-Modus muss die Seite **einmal über die echte Netlify-URL (https://…)** besucht worden sein, nicht als lokal doppelt geklickte Datei — Service Worker funktionieren aus Sicherheitsgründen nur über `https://` (oder `localhost`), nicht über `file://`.

## Wie es funktioniert

- **Schneiden/Zusammenfügen/Encoding** läuft über [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm) (WebAssembly-Build von FFmpeg), direkt im Browser-Tab der Nutzer:innen.
- Die FFmpeg-Engine (`vendor/core/ffmpeg-core.wasm`, ca. 33 MB) wird selbst gehostet statt von einem CDN geladen — dadurch funktioniert die App auch offline nach dem ersten Laden, ist nicht von Drittanbieter-Verfügbarkeit abhängig, und der Browser cached die Datei dauerhaft (siehe `_headers`).
- Unterschiedliche Auflösungen beim Zusammenfügen (z. B. ein Handy-Video + eine 4K-Drohnenaufnahme) werden automatisch auf eine einheitliche Zielauflösung skaliert/gelettboxt, damit die Zusammenführung sauber funktioniert.
- Text wird als "Caption"-Overlay direkt in die Pixel eingebrannt (`drawtext`-Filter), inkl. optionaler halbtransparenter Hintergrundbox, Start-/End-Zeit und Position.
- `sw.js` (Service Worker) + `manifest.json` machen die App installierbar und cachen alle Dateien für Offline-Nutzung (siehe oben).

## Bekannte Grenzen (bewusste Trade-offs der client-seitigen Architektur)

- **Geschwindigkeit:** Es wird absichtlich der **Single-Thread**-Kern von ffmpeg.wasm verwendet (maximale Kompatibilität, keine speziellen Server-Header nötig). Das bedeutet: 4K-Export ist spürbar langsamer als Full HD. In Tests: ein 3-Sekunden-Clip auf 4K hochskaliert brauchte ca. 25–30 Sekunden. Bei mehrminütigen 4K-Videos entsprechend mit mehreren Minuten Renderzeit rechnen — für schnellere Exporte 1080p/2K wählen.
- **Speicher:** Alles läuft im Arbeitsspeicher des Browser-Tabs. Sehr viele/sehr lange 4K-Clips gleichzeitig können bei schwächeren Geräten zu Speicherproblemen führen. Für die meisten Social-Media-Clips (Sekunden bis wenige Minuten) ist das unkritisch.
- **Mobile Browser:** Funktioniert in aktuellen Chrome/Safari/Firefox auf dem Handy (getestet per Touch-Emulation: Datei-Auswahl, Trimmen und Reihenfolge-Ändern per Ziehen auf der Zeitleiste, Text hinzufügen), ist dort aber nochmal langsamer beim Rendern als auf dem Desktop.
- **Mehrzeiliger Text / Schriftarten:** Es ist aktuell eine einzige mitgelieferte Schriftart (DejaVu Sans Bold, `assets/font.ttf`) eingebaut; mehrzeiliger Text wird nicht unterstützt.
- **Updates nach Änderungen:** Wird später an den Dateien etwas geändert und neu deployed, muss in `sw.js` die Konstante `CACHE_NAME` hochgezählt werden (aktuell `clipcut-cache-v3`) — sonst bekommen wiederkehrende Besucher:innen wegen des Offline-Caches weiter die alte Version ausgeliefert.

## Möglicher nächster Schritt (nicht enthalten)

Für spürbar schnellere Exporte (ca. 2–4×) könnte der **Multi-Thread-Kern** von ffmpeg.wasm (`@ffmpeg/core-mt`) nachgerüstet werden. Das erfordert zusätzliche Cross-Origin-Isolation-Header (`Cross-Origin-Opener-Policy` / `Cross-Origin-Embedder-Policy`) und etwas mehr Browser-Kompatibilitätstests (z. B. ältere Safari-Versionen). Bewusst nicht in dieser ersten Version enthalten, um die Zuverlässigkeit zu priorisieren.

## Lizenzen der mitgelieferten Drittanbieter-Dateien

- `vendor/ffmpeg/`, `vendor/util/`, `vendor/core/` — [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm), MIT-Lizenz.
- `assets/font.ttf` — DejaVu Sans (Bold), freie Schriftart auf Basis der Bitstream Vera License, uneingeschränkt weitergebbar.
