# Modell im Messtest

`yolo26s-pose.onnx` ist das unveränderte, vortrainierte Modell YOLO26s-pose von Ultralytics
(https://github.com/ultralytics/ultralytics), exportiert mit ultralytics 8.4.223 nach ONNX (opset 18, 640 × 640).

Lizenz: GNU Affero General Public License v3.0 (AGPL-3.0), https://www.gnu.org/licenses/agpl-3.0.html

Es dient nur dem Tempotest `tempo.html` und wird von der App nicht verwendet. Das Modell liegt nicht im privaten
Projekt-Repository (`.gitignore`), nur im veröffentlichten Paket; erzeugt wird es mit
`yolo export model=yolo26s-pose.pt format=onnx imgsz=640` im lokalen Ordner `_ki/`.
