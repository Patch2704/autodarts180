# Lizenzen und Fremdkomponenten

Stand: 03.12.2026 (v45). Jede neue fremde Bibliothek, jedes fremde Modell und jeder fremde Datensatz wird hier mit
Lizenz und nötiger Quellenangabe eingetragen, bevor er verwendet wird.

## Die App (was weitergegeben wird)

| Teil | Herkunft | Lizenz |
|---|---|---|
| Programmcode (`js/`, `index.html`, `css/`, `sw.js`) | eigener Code | MIT, siehe [LICENSE](LICENSE) |
| Icons (`icon.svg`, `icons/`) | selbst gezeichnet | MIT |
| Schriften | keine eigenen; es werden die Systemschriften des Geräts verwendet | – |
| Spitzenmodell `models/spitze-echt-2026-12-03-bf9cb7255603` | eigenes Netz, ohne fremde vortrainierte Gewichte: zuerst mit selbst erzeugten, simulierten Bildern trainiert, dann mit schmalen Ausschnitten (ca. 84 × 21 mm um die Pfeilspitze) aus eigenen Aufnahmen der eigenen Dartscheibe nachtrainiert. Die Aufnahmen selbst werden nicht veröffentlicht (Entscheidung des Nutzers 03.12.2026). | MIT |

Fremde Bibliotheken, fremde Modelle oder fremde Daten enthält die App nicht. Sie lädt zur Laufzeit nichts von
fremden Servern.

## Nur für Tests (nicht Teil der App)

| Teil | Herkunft | Lizenz |
|---|---|---|
| `tests/ki/spitze.html` lädt **onnxruntime-web 1.31.1** von cdn.jsdelivr.net (Vergleich von Tempo und Ergebnis) | Microsoft, https://github.com/microsoft/onnxruntime | MIT |
| `tests/ki/spitze-echt-2026-12-03.onnx` | dasselbe eigene Spitzenmodell im ONNX-Format | MIT |

## Werkzeuge für das Training (werden nicht weitergegeben)

Sie laufen nur auf dem Entwicklungsrechner; ihr Code steckt weder in der App noch im Modell.

| Werkzeug | Lizenz |
|---|---|
| PyTorch | BSD-3-Clause (mitgelieferte Teile unter Apache-2.0, BSD-2-Clause, MIT, Zlib, ISC, BSL-1.0) |
| NumPy | BSD-3-Clause (Teile unter 0BSD, MIT, Zlib, CC0-1.0) |
| Pillow | MIT-CMU |
| ONNX | Apache-2.0 |
| ONNX Runtime | MIT |

## Daten

- Training: selbst erzeugte Simulation (`tests/darts3d.js`, `training/datensatz.html`) und eigene Fotos und
  Aufnahmen des Entwicklers (nicht veröffentlicht).
- Fremde Datensätze: keine. Würde später z. B. der DeepDarts-Datensatz genutzt (Creative Commons Attribution 4.0),
  käme hier die Quellenangabe hinein: William McNally, „DeepDarts Dataset“, IEEE Dataport, 2021,
  doi:10.21227/05e7-xs69, Lizenz CC BY 4.0, mit Hinweis auf eigene Änderungen. Der DeepDarts-Code hat keine Lizenz
  und wird nicht verwendet.

## Früher enthalten

Vom 30.11. bis 01.12.2026 (Commits `035add2` bis `bc8efa7`, entfernt in v36) lag im Repository eine Tempo-Testseite
mit dem unveränderten, vortrainierten Modell **YOLO26s-pose von Ultralytics** (AGPL-3.0,
https://github.com/ultralytics/ultralytics), mit Lizenzhinweis. Es war nur für diesen Test da. App und eigenes
Spitzenmodell enthalten weder Code noch Gewichte von Ultralytics; auch auf dem Entwicklungsrechner ist Ultralytics
seit dem 01.12.2026 entfernt.
