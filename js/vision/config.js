// Schwellwerte der Pfeilerkennung an einer Stelle (seit v34; Werte unverändert aus detector.js und den Spielregeln).
// Wer hier dreht, misst danach nach CLAUDE.md nach (frische Zufallsreihe, Kategorien getrennt, echte Bilder).

/** Bildvergleich: Bewegung, ruhige Bilder, Differenz, Pfeilgröße, Spitze, Verdeckung */
export const DETECTOR = {
  diffThreshold: 28, // mittlere RGB-Differenz pro Pixel (nach 3x3-Glättung), Obergrenze
  minDiffThreshold: 13, // Untergrenze bei sehr rauscharmem Bild (Schwelle passt sich dem Rauschen an; Bilder sind vorher geglättet)
  motionFraction: 0.0015, // Anteil veränderter Scheiben-Pixel (ohne Kantenwackeln), ab dem "Bewegung" gilt
  stableFrames: 5, // so viele ruhige Frames in Folge, bevor ausgewertet wird
  // Seit v66 (Export v65 vom 14.12.2026: nach einem Kameraneustart wackelte das Bild minutenlang um Bruchteile eines Pixels,
  // die Erkennung wertete erst nach 9–15 s aus, mit mehreren neuen Pfeilen auf einmal): Bewegung, die nur aus verteilten
  // einzelnen Bildpunkten besteht, gilt als ruhig. „Dicht“ sind Zellen von shakeCell px, in denen mindestens shakeCellShare
  // der Bildpunkte verändert sind; liegt höchstens shakeDense der Scheibe in dichten Zellen, ist es Wackeln. Gemessen an
  // echten Bildern: kein Pfeil von 148 darunter, künstliches Wackeln bis 0,8 px meist (bei 1,2 px oder 3 px Unschärfe nicht immer).
  shakeDense: 0.0001, // 0 = wie bis v65 (Vergleichsmessung `wackeln=0`)
  shakeCell: 16,
  shakeCellShare: 0.3,
  // Seit v72 (Export v71 vom 21.12.2026, 15ute): Ein dünner Pfeil schräg zur Kamera sieht auch ruhig steckend manchmal wie
  // verteiltes Wackeln aus (0,21 % verändert, keine Zelle über 29 %; in allen Exporten 11 von 2321 Pfeilbildern). Dann überging
  // ihn auch die regelmäßige Prüfung alle 12 ruhigen Bilder, bis die nächste Bewegung kam (dort 13 s, danach zwei Pfeile auf
  // einmal in falscher Reihenfolge). Wackeln vergeht, ein Pfeil bleibt: Sieht die Prüfung nur Wackeln, sieht sie stableFrames
  // Bilder später noch einmal nach; hat sich das Bild bis dahin um höchstens shakeStay verändert, wird ausgewertet.
  shakeStay: 0.0003, // 0 = wie bis v71 (Vergleichsmessung `bleibt=0`)
  shakeMax: 0.012, // darüber immer Bewegung (Hand, Person)
  // Seit v73 (Export v72 vom 23.12.2026, kx6ft): Ein Pfeil im Doppel oder daneben verändert oft weniger als motionFraction der
  // Scheibe (6 % aller Pfeilbilder, ab 171 mm jeder dritte Pfeil). Bis v72 fand ihn nur die regelmäßige Prüfung alle calmEvery
  // ruhigen Bilder, im Ruhetakt nach bis zu 2,4 s; zwei schnell nacheinander kamen dann in dasselbe Bild. Jetzt merkt sich die
  // Erkennung schon eine Veränderung ab softHit („leiser Einschlag“) und wertet nach stableFrames ruhigen Bildern aus, wie
  // nach einer Bewegung. Dauerndes Wackeln wird nie so lange ruhig, dafür bleibt die regelmäßige Prüfung.
  softHit: 0.0003, // 0 = wie bis v72 (Vergleichsmessung `leise=0`)
  // Verteilt sich der Einschlag auf mehrere Bilder unter softHit (sehr kleine Veränderung, lar1o), hilft öfter nachsehen: alle
  // lookEvery ruhigen Bilder; ausgewertet wird, wenn das Bild stableFrames Bilder später noch genauso aussieht.
  lookEvery: 4, // 0 = nur alle calmEvery Bilder
  calmEvery: 12, // regelmäßige Prüfung wie bis v72
  // Seit v67 (Export v66 vom 15.12.2026: nach einem Aussetzer der Kamera blieben Grün dunkler, Rot kräftiger, Schwarz heller;
  // Weißabgleich und Tonwerte lassen sich in Safari nicht festhalten): Dann weicht jedes Bild überall vom alten Leerbild ab.
  // Rauschpegel (Median der Differenz) dort 2,2–2,8, sonst um 0,6, bei Wackeln bis 1,5. Ohne steckende Pfeile gilt ab
  // recolorNoise das Bild als neues Leerbild, wenn seit der letzten Auswertung nicht geworfen wurde (keine Bewegung bis
  // recolorThrowMax, also nur Hand, Person oder Kamera), sonst das letzte ruhige Bild vor dem Wurf, falls es die neue Farbe hat.
  recolorNoise: 1.8, // 0 = wie bis v66 (Vergleichsmessung `farbe=0`)
  // … und nur, wenn das Bild mindestens so viel mal stärker abweicht als sonst (Median der letzten 5 Auswertungen; Pfeil gegen
  // Pfeil immer, gegen das Leerbild nur unter recolorNoise). Ein Bild, das ständig stark rauscht, ist keine Farbänderung
  // (Simulation „unruhiges Bild“: gegen Leerbild bis 1,9, Pfeil gegen Pfeil 1,4–1,85; Gerät in der Farbphase 2,1–2,7 gegen 0,55–0,72)
  recolorRatio: 2.5,
  // Leiser Einschlag (seit v73, unter der Bewegungsschwelle) zusammen mit der Farbänderung: Bis v75 galt das als „nicht geworfen“,
  // und der Pfeil ging mit ins neue Leerbild (Export v75, 25.12.2026, k5z0g: S10 am Doppel fehlte). Seit v76 zählt er als Wurf,
  // das Leerbild kommt aus einem Bild davor. Zeigt ein Bild ohne erkannten Wurf einen Pfeil mit mindestens dieser Sicherheit,
  // wird es ausgewertet statt übernommen.
  recolorDartConf: 0.4, // 0 = wie bis v75 (Vergleichsmessung `farbwurf=0`)
  recolorThrowMax: 0.05, // Bewegung bis zu diesem Anteil kann ein Wurf sein (Einschläge bisher bis 2,2 %, Hände 11–34 %)
  // Seit v77 (Export v76, 25.12.2026): Das Leerbild entsteht 0,3 s nach der Hand. Dann steht die Kamera noch nicht wieder auf ihren
  // normalen Werten: Gegenüber den Pfeilbildern, die untereinander gleich bleiben (Versatz im Median 0,5 Stufen), waren dunkle, rote
  // und grüne Felder 2–5 Stufen zu dunkel, das Rauschen des ersten Pfeils stieg von 0,6 auf 1,3–2 und löste oft recolor aus (17-mal in
  // 40 Aufnahmen). Solange die Scheibe leer und ruhig ist, sieht die Erkennung alle calmEvery Bilder nach und nimmt ein neues Leerbild
  // (auch das feine), sobald eine Feldfarbe im Mittel um emptyFresh Stufen abweicht und nichts Neues zu sehen ist.
  emptyFresh: 1, // 0 = wie bis v76 (Vergleichsmessung `erneuern=0`)
  emptyFreshMax: 8, // höchstens so oft je Aufnahme (Licht, das dauernd schwankt)
  minDartFraction: 0.0005, // minimale Pfeilfläche relativ zur ROI (dunkler Pfeil vor dunklem Grund ist klein)
  smallDartFraction: 0.0012, // darunter muss die Form deutlich länglich sein (sonst kein Pfeil)
  maxDartFraction: 0.04, // größer = Hand/Person/Lichtwechsel
  edgeTolerance: 0.3, // so weit (px) dürfen Kanten gegenüber der ausgerichteten Referenz verrutschen
  minUnexplained: 0.1, // so viel einer Veränderung darf kein Kantenrest (minimal verschobene/anders scharfe Kante) sein
  minUnexplainedOut: 0.5, // dasselbe neben der Scheibe
  // Verschobener Gegenstand neben der Scheibe (Halterung eines LED-Rings beim Ziehen verrutscht, seit v51): Erklärt eine
  // einzige Verschiebung der Referenz bis movedMaxMm den Fleck bis auf movedResidual, ist nichts Neues hinzugekommen
  // (echter Fall: Halterung 7 px verschoben, Rest 0,00; echter Flight neben der Scheibe: Rest 0,70). Stellen auf der
  // Scheibe (bis 230 mm) und auf steckenden Pfeilen erklären nichts.
  movedMaxMm: 12, // 0 = aus (Vergleichsmessung `halter=0`)
  movedResidual: 0.2,
  // Große Veränderung nur neben der Scheibe (LED-Ring stark verschoben, seit v52): Flecken, die höchstens zu
  // outsideBoardShare auf der Scheibe liegen, ins Referenzbild übernehmen, wenn danach nur noch Pfeilgröße übrig ist;
  // sonst wie bis v51 nach drei Bildern alles als neue Referenz (echter Fall: Ringfleck 7198 px, davon 85 auf der Scheibe)
  absorbOutside: true, // false = aus (Vergleichsmessung `umgebung=0`)
  outsideBoardShare: 0.1,
  // Kleine Veränderung nur neben der Scheibe (seit v59, `absorbOutsideOnly` in detector.js): Liegen alle Flecken eines
  // Bilds ganz neben der Scheibe (keiner mit 12 Bildpunkten bis 222 mm) und stehen still, werden sie in Referenz und
  // Leerbild übernommen statt als Pfeil gewertet. Ein echter Pfeil dort ist ein Miss und zählt beim Ziehen als Abpraller
  // (0); ein Phantom dort kostete einen Dart. Echter Fall (Export 09.12.2026, Nutzer): am Anfang jeder Aufnahme ein Miss vor
  // dem ersten Wurf, einmal blieb die Entnahme aus, bis „Pfeile entfernt“ zweimal gedrückt wurde. Nachgestellt mit einer
  // gedrehten Halterung (eine Verschiebung allein erklärt movedObject seit v51).
  absorbOutsideOnly: true, // false = aus (Vergleichsmessung `neben=0`)
  // Kommt in derselben Auswertung ein neuer Fleck auf der Scheibe dazu (Einschlag erschüttert den Ring), nur Flecken, deren
  // Umriss mindestens so weit von ihm und von steckenden Pfeilen entfernt ist (ein Flight ragt bis etwa 50 mm über das Barrel)
  outsideGapMm: 60,
  // LED-Ring verdreht (seit v69, Export v68): Seine Halterung am Rand der Scheibe (210–222 mm) zählte als Fleck „auf der
  // Scheibe“. Nach jeder Entnahme blieb deshalb ein Bild „unklar“ statt „leer“, das Leerbild wurde nicht mehr erneuert und
  // der erste Pfeil jeder Aufnahme zweimal zurückgestellt (1,4 s statt 0,4 s). Jetzt gilt bei leerer Scheibe, wenn sich
  // zugleich neben der Scheibe (ab 222 mm) rundum etwas verändert hat (zusammen mindestens rimOuterMin der ROI, dort
  // 2,2–3,3 %, und in mindestens drei der vier Viertel um die Scheibe je rimQuadMin: alle vier Arme), ein Fleck mit weniger
  // als 12 Bildpunkten bis rimEmptyMm wie einer neben der Scheibe (strengerer Kantenvergleich, verschobener Gegenstand
  // möglich). Ohne die Viertel reichte schon der Flight eines einzelnen Miss-Pfeils im Zahlenring für die 0,5 %: In den
  // Exporten v40–v65 gingen so 6 echte Miss (Spitze 185–213 mm) verloren. Die Spitze eines zählenden Pfeils liegt immer
  // innerhalb von 170 mm.
  rimEmptyMm: 200, // 0 = aus (Vergleichsmessung `ring=0`)
  rimOuterMin: 0.005,
  rimQuadMin: 0.001,
  // Pfeil angestoßen statt gezogen (seit v70, Export v69 x4sl2): Ein Abpraller stieß den T20 an, die Spitze blieb, der Flight
  // stand danach flacher. Seine alte Stelle sah wieder leer aus („alle Pfeile weg“), und hiddenLeft (v68) zählte ihn als
  // neuen Dart (T20 97 %, Soll Miss). Jetzt gilt ein dort gefundener Pfeil, dessen Spitze höchstens knockTipMm neben der
  // eines gerade „weg“ gemeldeten Pfeils liegt, als derselbe Pfeil in neuer Lage: kein Dart, keine Entnahme.
  knockTipMm: 5, // 0 = aus (Vergleichsmessung `anstoss=0`)
  // Ein steckender Pfeil verdeckt die Mitte des neuen (seit v71, Export v70 uu8nm/3 im Abspieltest): Flight und Barrel sind
  // zwei getrennte Flecken. (1) Die Lücke galt als Schatten, das Barrel wurde nicht angehängt. Liegt mindestens der Anteil
  // shadowOcc der Lücke auf steckenden Pfeilen, ist sie kein Schatten (Exporte v34–v70: echte Schatten höchstens 6 %,
  // Teile hinter einem steckenden Pfeil 96–97 %). (2) Die Gerade mit den meisten Bildpunkten lag quer über dem Flight.
  // Weicht sie so weit von der gelernten Pfeilrichtung ab (Skalarprodukt unter lineDirDot in einer Gruppe, unter axisDirDot
  // beim einzelnen breiten Fleck), wird eine Gerade in Pfeilrichtung gesucht (ab lineDirNew) und genommen, wenn genug
  // Bildpunkte darauf liegen. In Gruppen war eine Gerade unter 0,6 immer falsch (5 von 160), richtige lagen ab 0,69.
  // Ohne gelernte Richtung (erste Pfeile) bleibt (2) aus. Vergleichsmessung `quer=0`: shadowOcc, lineDirDot, axisDirDot 0
  shadowOcc: 0.3,
  // Lücke zwischen zwei Teilen gilt nicht als Schatten, wenn mindestens dieser Anteil des Teils dahinter heller wurde (Barrel,
  // seit v75; Export v74: dunkler Schaft vor schwarzer Umrandung, Flight zählte als „Miss“ und Barrel als zweiter Pfeil).
  // 0 = wie bis v74 (Vergleich `barrel=0`)
  shadowBright: 0.2,
  lineDirDot: 0.6,
  axisDirDot: 0.5,
  lineDirNew: 0.8,
  // Pfeil steckte schon im Leerbild (beim Kamerastart) und wird gezogen (seit v53, `absorbPulled` in detector.js): Fleck,
  // der sich beim Besuch an der Scheibe verändert hat (an mindestens pulledChanged der Stellen anders als davor) und schon
  // im ersten ruhigen Bild danach so aussah (höchstens pulledNewMax anders), ins Leerbild übernehmen. Nur bis pulledWindow Bilder
  // nach diesem ruhigen Bild; mit Entnahme ab pulledMinTake, ohne (noch kein Pfeil bekannt) ab pulledMinFree
  // Bildern mit großer Bewegung seit der letzten Ruhe (Hand an der Scheibe; ein Wackeln beim Einschlag sind 1–2)
  absorbPulled: true, // false = aus (Vergleichsmessung `leerbild=0`)
  pulledWindow: 30, // bei 15 Bildern/s 2 s
  pulledMinTake: 3,
  pulledMinFree: 8,
  pulledHandRun: 3, // so viele Bilder mit großer Bewegung in Folge gelten als Hand (verwerfen das gemerkte ruhige Bild); Einschlag: 1–2
  pulledChanged: 0.6,
  pulledNewMax: 0.2,
  // Alter Pfeil steckt nach der Entnahme noch (seit v63, `leftOver` in detector.js): Ein Fleck, der schon vor dem Ziehen so
  // aussah (höchstens pulledNewMax anders), ist kein neuer Pfeil und kommt nie ins Leerbild
  leftOver: true, // false = aus (Vergleichsmessung `rest=0`)
  // Pfeil wird beim Ziehen frei (seit v68, `hiddenLeft` in detector.js; echter Export v67, 95okd): Sind alle bekannten Pfeile
  // einer Aufnahme mit weniger als 3 Darts gezogen und steckt noch ein klar pfeilförmiger Fleck, der vor dem ersten Pfeil der
  // Aufnahme nicht da war, zählt er als fehlender Dart. Bis v67 galt das als Entnahme, er zählte als Abpraller (0) und kam
  // über absorbPulled ins Leerbild. Nicht in der ersten Aufnahme nach einem ungeprüften Leerbild (Kamerastart, „Pfeile
  // entfernt“): Dort sieht ein gezogener Pfeil aus dem Leerbild genauso aus. Nicht nach Bust, Finish oder „Aufnahme beenden“.
  revealLeft: true, // false = wie bis v67 (Vergleichsmessung `freigelegt=0`)
  // Geist-Schutz (seit v68, `leftOver`; Export v67, obiv6): Ein Fleck nach der Entnahme, der schon vor dem ersten Pfeil der
  // Aufnahme so aussah, ist kein neuer Pfeil (bis v67 nur „wie vor dem Ziehen“, das ein Pfeil davor verdecken kann). Bleibt
  // derselbe Fleck nach der nächsten Entnahme wieder übrig (ghostRepeat seiner Fläche), ist das Leerbild dort falsch (Geist
  // eines gezogenen Pfeils) und wird repariert
  ghostGuard: true, // false = wie bis v67 (Vergleichsmessung `geist=0`)
  ghostRepeat: 0.5,
  // „Pfeile entfernt“ (seit v68, `rebaseSoon`): neues Leerbild erst aus dem rebaseCalm-ten ruhigen Bild in Folge, spätestens
  // nach rebaseWaitMs. Das Antippen wackelt das Handy (Export v67: Bild 3 px verschoben, danach ein Phantom)
  rebaseCalm: 3, // 0 = sofort das letzte Bild wie bis v67 (Vergleichsmessung `knopf=0`)
  rebaseWaitMs: 3000,
  // Neues Leerbild gegenüber der Kalibrierung (seit v55, `setEmpty` in detector.js): Hat sich die Lage um mehr als 1 px
  // bewegt (Stativ angestoßen), bis zu trackRepeat weitere Durchläufe der Schätzung; einer allein bleibt bei 7 px auf
  // halbem Weg stehen (echter Export v52)
  trackRepeat: 3, // 0 = aus (Vergleichsmessung `nachfuehren=0`)
  // Zwei neue Flecken auf einmal, der erste ein Pfeil neben der Scheibe (seit v55, `analyse` in detector.js): Ein weiterer
  // Fleck darf dann zu so viel an steckenden Pfeilen liegen (sonst 0,08, gilt als angestoßener alter Pfeil; echter Fall
  // im Export v52: D20, Flight am ersten Pfeil, 0,13)
  oldTouchOff: 0.3, // 0.08 = wie bis v54 (Vergleichsmessung `rand=0`)
  tipExtend: 1.0, // Korrektur der Spitzenposition, falls die Spitze nicht weiter verfolgt werden kann (px)
  tipRadiusMm: 1.0, // halbe Dicke der Stahlspitze: so weit reicht ihr sichtbares Ende über den Einstich hinaus
  tipBlurPx: 0.4, // Unschärfe/Glättung am Spitzenende (px)
  hiddenTipMm: 20, // endet ein neuer Pfeil an einem steckenden: so weit (mm) hinter diesem kann seine Spitze noch stecken
  occluderAxes: true, // Verdeckung auch über die gemerkten Achsen steckender Pfeile prüfen (nicht nur über deren Pixel)
  occNearTipMm: 10, // endet ein neuer Pfeil so nah (mm) an der Spitze eines unsicher erkannten steckenden: ebenfalls Verdeckung
  // Abgesetztes Teilstück, das nur abdunkelt und schwach ist (Schatten des Pfeils auf Rot/Grün), nicht an den Pfeil
  // hängen und die Spitze nicht hineinverfolgen (seit v35; echte Schatten: 85–90 % Helligkeit, Farbanteil 0,24–0,37):
  darkPartShare: 0.85, // so viele seiner Pixel nur dunkler (alle Farben gleich oder dunkler) …
  darkPartMin: 0.75, // … mit Helligkeit zwischen darkPartMin (schwarzer Pfeil vor schwarzem Feld: 60–67 %) …
  darkPartMax: 0.95, // … und darkPartMax
  darkPartChroma: 0.12, // … auf farbigem Grund (Farbanteil ab hier; auf neutralem Grund sieht eine graue Spitze genauso aus)
  darkPartWeak: 2, // … und mittlere Differenz unter diesem Vielfachen der Maskenschwelle
  // Pfeilgroßer Fleck, der nur eine Lichtänderung auf weißem Grund ist (seit v60, `lightOnlyPart` in detector.js): LED-Ring
  // verrutscht oder die Belichtung springt, ein weißes Feld ändert Farbe oder Helligkeit. Kein Pfeil und keine Veränderung,
  // wenn höchstens 2 % seiner Bildpunkte stärker als lightMaxShare × Weiß der Scheibe abweichen (Fehlfunde: bis 28 Stufen,
  // also rund 0,13; schwächster echter Pfeil vor Weiß: 115, rund 0,5) und mindestens lightGroundShare von ihm auf hellem
  // Grund liegt (ab lightGround × Weiß)
  lightMaxShare: 0.22, // 0 = aus (Vergleichsmessung `licht=0`)
  lightGround: 0.6,
  lightGroundShare: 0.7,
  // Ringdrähte von Triple und Doppel (seit v62): Lage je Feld an der Farbkante im Leerbild messen (`measureRingEdges`)
  ringFit: 1, // 0 = aus (Vergleichsmessung `ringlage=0`)
  // Drähte zwischen den Feldern (seit v61): Lage im Leerbild messen (`measureWires`) statt nur aus der Kalibrierung rechnen
  wireFit: 1, // 0 = aus (Vergleichsmessung `drahtlage=0`)
  // … und ist der Draht zwischen Pfeil und gemeldeter Spitze im feinen Bild frei, steckt der Pfeil davor (`wireFree`):
  // frei bis wireFreeShare × Weiß der Scheibe (gemessen: frei bis 21 Stufen, verdeckt ab 74), höchstens wireFreeMm zurück
  wireFreeShare: 0.17, // 0 = aus (`drahtfrei=0`)
  wireFreeMm: 3.5, // mm
  wireFreeCap: 0.8, // danach höchstens so sicher: die Seite des Drahts ist klar, die Spitze war aber ungenau
  // Verdeckte Spitze (seit v41): Lage aus der gelernten Pfeillänge (Spitze bis Flight-Ende) schätzen, nur für die Knöpfe
  lenMinDarts: 3, // so viele sichere Pfeile müssen die Länge schon gezeigt haben
  lenButtonShare: 0.3, // Gewicht der geschätzten Stelle gegenüber der Suche direkt hinter dem sichtbaren Ende (0,8 verdrängte öfter das richtige Feld bei kurzer Verdeckung)
  lenButtonSigmaMm: 8, // Streuung um die geschätzte Stelle (mm entlang der Achse)
  // Seit v57 zählt bei sehr unsicherem Pfeil, dessen sichtbares Ende an einem anderen Pfeil liegt, still das Feld an der
  // geschätzten Stelle (echte Exporte v52/v54: S20 als Miss 2 %, T20 als S1 3 %, S20 als S1 3 %); `verdeckt=0` setzt 0
  hiddenLenMaxConf: 0.15, // nur bis zu dieser Sicherheit (0 = aus, wie bis v56) …
  // … und nur, wenn dieser Anteil der Stellen um die Schätzung (±2 Streuungen) dasselbe Feld zeigt. An den echten Exporten
  // v41–v54 abgestimmt (knapp): 0,6 machte aus einem bestätigten S19 ein S7 (x7g7e, 72 %), die richtig gestellten lagen
  // bei 79–100 %; ein weiterer richtiger (f2d71, 68 %) fällt damit weg
  hiddenLenShare: 0.75,
  // … und nur, wenn die Schätzung so weit (mm) über das sichtbare Ende hinausgeht: Die Länge streut je Pfeil um ±20 %,
  // ein paar mm sind Rauschen (Test: frei sichtbares T4 sonst als S4 bei 5 mm; echte Fälle 40–66 mm)
  hiddenLenMinMm: 15,
  // Spitze jenseits eines steckenden Pfeils (seit v83): Liegt ein neuer Pfeil fast in einer Linie mit einem steckenden, hört die
  // Erkennung an ihm auf, obwohl die Spitze dahinter wieder zu sehen ist (echte Exporte: s2lh4/2 S18 als S4, sguyf/2 S1 als
  // Miss, wx1di/3 S20 als S1, 876az/3 T20 als S1, alle unter 20 %). Dann rechnet das Spitzenmodell auch weiter vorn entlang der
  // Achse, dort zuerst, wo die Spitze nach der gelernten Pfeillänge läge. Es zählt nur ein Punkt, auf den sich
  // mindestens alongAgree Durchläufe einigen und bei dem der Pfeil im Bild auch endet.
  alongMaxConf: 0.25, // nur bis zu dieser Sicherheit (0 = aus, wie bis v82, Vergleichsmessung `entlang=0`)
  alongStepMm: 8, // Abstand der Stellen; alle 16 mm fand die Suche je nach Startpunkt nur einen oder drei der vier (das Modell schwankt mit ihm)
  alongAgree: 3, // so viele Durchläufe müssen denselben Punkt zeigen (2: dazu ein falscher, cm219/3) …
  alongNearMm: 3, // … höchstens so weit auseinander
  alongMinMm: 8, // erst ab so weit vor der gemeldeten Spitze, darunter ist es Sache des normalen Abgleichs
  alongLen: [0.85, 1.3], // Pfeillänge bis zu diesem Punkt gegenüber der gelernten (die echten Fälle 0,90–1,20)
  alongMass: 0.35, // so sicher muss jeder dieser Durchläufe mindestens sein, der beste tipMass
  alongBehind: 0.75, // auf mindestens diesem Anteil der 6 mm dahinter muss etwas Neues stecken (der Stift) …
  alongFront: 0.5, // … und davor höchstens auf diesem (sonst geht der Pfeil weiter)
  alongEmpty: 5, // zeigen die ersten Durchläufe nichts, aufhören (jeder kostet am iPhone rund 90 ms) …
  alongMax: 8, // … und nie mehr als so viele
  // Faserhof (seit v85, fibre.js): Spitze hinter einem steckenden Pfeil, Feld nach den verschobenen Fasern der Scheibe rund um den
  // Einschlag und der gelernten Pfeillänge.
  fibreMaxConf: 0.4, // nur bis zu dieser Sicherheit (0 = aus, wie bis v84, Vergleichsmessung `faser=0`)
  fibreMinP: 0.7, // ab dieser Wahrscheinlichkeit zählt das Feld (0,6 und 0,8 waren an den Exporten v34–v84 fast gleich gut)
  fibreBackMm: -3, // die wahrscheinlichste Stelle liegt höchstens so weit hinter dem sichtbaren Ende (dort wäre die Spitze zu sehen)
  fibreFromEnd: true, // … gezählt ab dem erkannten Ende, auch wenn das Spitzenmodell die Spitze darüber hinaus gesetzt hat (seit v86; false = ab dem Modellpunkt wie in v85, `faserende=0`)
  fibreOpenMm: 4, // so viel des Wegs dorthin darf frei zu sehen sein (echte Fälle höchstens 2,3 mm); sonst ist es der Hof eines Abprallers
  fibreTex: 1.5, // so viel stärker als das Bildrauschen muss das feine Muster der Fasern sein (echte Bilder meist um 4, simulierte ohne Fasern höchstens 1,2)
  // Zeigen die Fasern dasselbe Feld wie das sichtbare Ende, entscheidet sonst die gelernte Pfeillänge (hiddenLen…, so richtig bei
  // z6e2c/3: Hof 6 mm hinter dem Ende, Stärke −0,4). Liegt der Hof aber vor dem Ende und ist er mindestens so stark, bleibt das Feld
  // (seit v88; Export v87, sk25k/2: Ende und Fasern D7, 11 mm weiter, Stärke 2,6, die Pfeillänge machte Miss daraus).
  fibreKeepGain: 1, // 0 = aus, wie bis v87 (Vergleichsmessung `faserfeld=0`)
  fibreLenDarts: 6, // so viele sichere Pfeile müssen die Länge schon gezeigt haben, sonst zählen nur die Fasern
  // Zweiter neuer Pfeil in derselben Auswertung als eigener Fleck (seit v63): so länglich muss er sein, wenn er mindestens
  // secondMinConf sicher ist (bis v62 immer 3; echte Pfeile mit ihrem Flight liegen bei 2,4–3,0)
  secondMinElong: 2.2, // 3 = wie bis v62 (Vergleichsmessung `zweiter=0`)
  secondMinConf: 0.4,
  // Der neue Pfeil verdreht den Flight eines steckenden (seit v76): Der verdrehte Flight kommt im selben Bild als eigener Fund
  // mit höchstens dieser Sicherheit und dem Grund „evtl. nur ein angestoßener Pfeil“ und zählt nicht. Exporte v34–v75: zwei
  // solche Paare unter 2823 Pfeilen, beide Phantome (0txmo/2 mit 1,6 %, 5w3d7/2 mit 1,1 %); allein im Bild sind so unsichere
  // Pfeile meist echt und zählen weiter.
  knockFlightConf: 0.1, // 0 = wie bis v75 (Vergleichsmessung `flight=0`)
  // … dann darf das Barrel des neuen Pfeils bis zu diesem Anteil am steckenden liegen (sonst 0,08; 5w3d7: 0,20, der S1 ging
  // sonst in fünf von zehn Bildvarianten ganz verloren)
  knockOldShare: 0.35,
  // Spitzenmodell hält das Ende des Barrels für die Spitze (seit v76; Exporte bis v75: gts1b/3, 0nv9m/3, ed64d/2, die Erkennung
  // hatte mit 85–100 % recht): Liegt sein Punkt mindestens barrelBackMm hinter der erkannten Spitze, zählt er nicht, wenn der
  // Pfeil gleich dahinter mindestens barrelTipMm breit ist (Stift 1–3 mm, Barrel 4–8 mm) oder mindestens barrelThinMm und davor
  // auf mindestens barrelFront der Strecke bis zur erkannten Spitze noch etwas Neues steckt (der Stift).
  barrelTipMm: 5, // 0 = wie bis v75 (Vergleichsmessung `barrelende=0`)
  barrelBackMm: 5,
  barrelThinMm: 3.5,
  barrelFront: 0.6,
  // … und beim Wurf auch, wenn der Pfeil dort nur mindestens barrelPinMm breit ist, davor aber auf mindestens barrelPinFront der
  // Strecke weitergeht und die Erkennung mindestens barrelPinConf sicher war (seit v88; Export v87: af136/1 T5 als T20, der grüne
  // Stift lag auf grünem Grund und der Draht sah deshalb frei aus; wk5j0/3 S19 als S3, der Draht lag unter einem
  // steckenden Pfeil). In den Exporten v34–v87 ging der Pfeil vor einem richtigen Punkt des Modells auf höchstens 0,6 der Strecke
  // weiter, oder er war dort nur 0,7–1,3 mm breit (o34qn/3, xe309/1). Ohne die Grenze der Sicherheit kippt 383r9/3 in einer Bildvariante.
  barrelPinMm: 2.3, // 0 = aus, wie bis v87 (Vergleichsmessung `stift=0`)
  barrelPinFront: 0.7,
  barrelPinConf: 0.3,
  // Punkt des Spitzenmodells weit hinter der erkannten Spitze (seit v84; Export v83, 383r9/3: Erkennung S1 richtig, Modell D18,
  // 37 mm dahinter). Dort verschwand der Pfeil unter den durchsichtigen Flights steckender Pfeile; zu sehen war nur ein schmaler
  // Rest, die Regel fürs Barrelende greift dann nicht. Zweiter Fall ozy08/2 (v41): Das Modell sprang vom S4 zum Nachbarpfeil
  // 44 mm daneben, gezählt wurde zweimal Miss. Ab tipBackMm dahinter zählt beim Wurf die Erkennung, wenn auf mindestens
  // tipBackFront der Strecke dazwischen etwas Neues steckt, der Pfeil dort also weitergeht (beide Fälle 0,30 und 0,44, in
  // Bildvarianten ab 0,20). Ist dort nichts, hängt die erkannte Spitze in der Luft, z. B. am Ende eines Schattens, und das Modell
  // hat recht (Simulation 6001 S9 statt 25, 5801 T7 statt T19 und S15 statt S2: 0–0,03). Beim Nachwerten nach dem Ziehen trennt
  // der Anteil nicht (6101: Modell richtig bei 0,82), dort gilt die Regel nicht. Übernahmen im Gerät bis v83: 66, die nächsten
  // bei 17 mm (2dhu9/2, vom Nutzer stehen gelassen) und 15 mm (gts1b/3).
  tipBackMm: 20, // 0 = wie bis v83 (Vergleichsmessung `dahinter=0`)
  tipBackFront: 0.1,
  // Draht zwischen dem Punkt des Spitzenmodells und der erkannten Spitze (seit v87; Export v86, em7bl/3: Erkennung 25 mit 100 %,
  // Modell Bull, 6 mm dahinter, ebenso pu8w7/3 aus v77: D4 als Miss): Verdeckt der neue Pfeil den Draht dazwischen, reicht er
  // darüber hinaus, und beim Wurf zählt die Erkennung. Steckt er wirklich davor, ist der Draht noch zu sehen. Erst ab tipWireMm
  // Abstand der beiden Punkte: Darunter liegt der Draht direkt an der Spitze und ist auch sonst halb verdeckt (i0zrp/2, 2,0 mm).
  // Gemessen an den Exporten v34–v86: Modell zu Recht höchstens 0,12 (23 Pfeile), Erkennung zu Recht mindestens 0,31.
  tipWireShare: 0.2, // so stark muss sich der Draht verändert haben (Anteil vom Weiß der Scheibe; 0 = aus, wie bis v86, `drahtdeckt=0`)
  tipWireMm: 2.5,
  tipWireRest: 1.5, // so weit muss die erkannte Spitze hinter dem Draht liegen (mm); direkt dahinter steckt der Pfeil oft noch davor (rod3r/3, Export v52, T5)
  tipWireFar: 0.8, // auch so weit hinter der Drahtmitte (mm): Endet der Stift genau am Draht, verdeckt er nur dessen Rand (37zfk/2, Export v84, S19)
  secondBarrelElong: 5, // nur das Barrel sichtbar, Flight hängt am ersten Pfeil: so länglich muss es sein (0 = nie, wie bis v62)
  // Zwei neue Pfeile dicht nebeneinander (seit v42, nur wenn die Suche wie bis v41 nichts findet): Querprofil entlang des
  // vorderen Barrels, wenn es höchstens so viel Grad von der Linie Spitze → Flight-Ende abweicht (mehr = eher kein Barrel) …
  parallelBarrelMaxDeg: 12,
  parallelWindow: 0.6, // … über diesen vorderen Anteil der Länge (bis v41 0,45; ein weiter hinten steckender Pfeil beginnt oft erst bei einem Drittel) …
  parallelMinConf: 0.15, // … und bei zwei klar getrennten Streifen genügt für den zweiten Pfeil diese Sicherheit (sonst 0,3; er kommt immer mit Rückfrage)
  // Spitzenmodell, wenn das feine Bild die Spitze weder übernommen noch bestätigt hat (seit v64): Dann genügt dem Modell
  // diese Sicherheit statt DECISION.tipMass. Die grobe Spitze allein schwankt bei einer schwachen Spitze mit dem
  // Bildrauschen (Stabilitätstest an 15 Exporten: Feld kippt bei 34 von 1257 Pfeilen, fast nur unter 60 %). Im Gerät
  // zählten so 985ch/3 (T20 statt S20, Modell S20 mit 0,67) und 8qexk/3 (D8 statt Miss, Modell 0,55) falsch, beide vom
  // Nutzer korrigiert; andere Fälle mit 0,5–0,8 gab es in den Exporten v46–v63 nicht
  tipMassLoose: 0.5, // 0 = wie bis v63 (Vergleichsmessung `stabil=0`)
};

/**
 * Takt der Kameraschleife im Spiel (seit v47): so viele Bilder pro Sekunde werden geholt und ausgewertet. Das Holen und
 * Verkleinern eines 4K-Bilds ist der größte Rechenaufwand (am PC ca. 70 ms je Bild, die Ruheprüfung der Erkennung 3 ms);
 * in Ruhe genügen weniger Bilder, die erste Bewegung schaltet sofort zurück.
 */
export const LOOP = {
  // Akku (Nutzer 23.12.2026: „geht schneller leer als bei anderen Apps“): Ein Bild zu holen dauert auf dem iPhone 44 ms, bei
  // 10 Bildern/s ist es damit fast die halbe Zeit beschäftigt. Seit v75 liefert die Kamera 15 statt 30 Bilder/s (mehr wertet
  // die Schleife nie aus), und der Ruhetakt beginnt nach 15 statt 30 ruhigen Bildern. Zwischen zwei Würfen vergehen im
  // Median 2,5 s: Bis v74 lief dabei fast durchgehend der volle Takt.
  cameraFps: 15, // von der Kamera angeforderte Bilder pro Sekunde (bis v74 30)
  fps: 15, // normal (bis v46 immer)
  idleFps: 5, // nach idleAfter ruhigen Bildern in Folge (Zähler `stable` der Erkennung) …
  idleAfter: 15, // … (1 s bei 15 Bildern/s; bis v74 30); ein Pfeil erscheint dann höchstens ca. 0,2 s später
  sleepFps: 2, // nach sleepAfter ruhigen Bildern (2 min, niemand spielt; seit v75), die erste Bewegung schaltet zurück
  sleepAfter: 600,
  pausedFps: 2, // Spiel pausiert: Bild nur noch für Anzeige und „neu erkennen“ holen, nicht auswerten
  outageMs: 3000, // so lange kein neues Bild: Kamera ausgefallen (seit v79); Aussetzer von 1–1,4 s sind normal (Export v66)
};

/**
 * Eigenes Spitzenmodell (Gewichte unter models/, Name mit den ersten 12 Zeichen der SHA-256-Prüfsumme; derselbe Name
 * steht in sw.js, build.ps1 prüft beides). Ein neues Modell bekommt immer einen neuen Namen.
 */
export const TIP_MODEL = { name: 'spitze-echt-2026-12-03', url: 'models/spitze-echt-2026-12-03-bf9cb7255603', sha256: 'bf9cb7255603046aa58750c259cd466ccf0c937760e51fbf1b05173dbfd06d31' };

/** Entscheidungen: Draht, Sicherheit, Nachwertung beim Ziehen */
export const DECISION = {
  // Unsichere Pfeile zählen auch dann ohne Rückfrage, wenn sie das Leg beenden oder überwerfen (seit v75, Nutzer 23.12.2026);
  // false = dann fragen wie bis v74 (Vergleich im Spieltest `immer=0`)
  alwaysCount: true,
  confThreshold: 0.6, // Standard der Einstellung „Sicherheitsschwelle“: darunter offen bzw. Rückfrage
  // Pfeil im Bot-Zug erkannt, der noch im Bot-Zug wieder weg ist (Entnahme): zählt nicht (seit v68, game.js). Bis v67 wurde
  // er Dart 1 des Spielers, dessen erster echter Pfeil die Aufnahme dann mit 0, 0 beendete (Export v67, Phantom nach
  // „Pfeile entfernt“). false = wie bis v67 (Vergleich im Spieltest `botzug=0`)
  dropGoneDeferred: true,
  // Draht: Wahrscheinlichkeit, dass das Feld bei der gemessenen Unsicherheit der Spitze stimmt (kein fester mm-Abstand)
  wireNear: 0.93, // darunter Grund „nahe am Draht“
  wireDirect: 0.75, // darunter „direkt am Draht“
  fieldWeight: 1.6, // Sicherheit wird mit Feld-Wahrscheinlichkeit hoch fieldWeight multipliziert
  revealOther: 0.75, // offener, nicht verdeckter Pfeil, freie Sicht zeigt ein anderes Feld als die erste Wertung: erst ab 75 %
  correctMin: 0.85, // gezählten Pfeil beim Ziehen korrigieren: freie Sicht mindestens so sicher
  correctOverlap: 0.4, // … und mindestens so viel Überlappung mit dem gemerkten Pfeil
  correctDoubtful: 0.8, // … und nur, wenn die erste Wertung darunter lag (oder die Spitze verdeckt war)
  // Eigenes Spitzenmodell (seit v39, nur mit feinem Kamerabild und eingeschaltetem Modell): Abgleich mit der Erkennung
  tipMass: 0.8, // so sicher muss das Modell selbst sein (Anteil im Fenster um seine Spitze), sonst zählt es nicht
  // erst ab so viel Abstand zur Spitze der Erkennung (bei anderem Feld) gilt es als Widerspruch. Bis v44: 3 mm, das schloss
  // Drahtfälle aus; seit v45 0 (an echten, markierten Exporten v34–v42: drei Drahtfälle richtig gestellt, keiner verschlechtert)
  tipDisagreeMm: 0,
  tipCap: 0.5, // bei Widerspruch oder „Spitze nicht hier“ höchstens so sicher (also Rückfrage bzw. offen)
  tipOldMm: 4, // neuer Pfeil: Spitze des Modells so nah an der Spitze eines steckenden Pfeils → nicht übernehmen
  // Zweiter Durchlauf mit dem Streifen an der gefundenen Spitze (seit v58; 0 = wie bis v57 nur einer), nur wenn die erste
  // Antwort näher als tipRepeatWireMm am Draht liegt oder ein anderes Feld zeigt als die Erkennung. Die zweite gilt, wenn
  // sie höchstens tipRepeatMm neben der ersten liegt (Exporte v48–v57: zweiter Schritt im Median 0,21 mm, 98 % unter
  // 1,6 mm; ein verdeckter Pfeil sprang 48 mm weit).
  tipRepeatMm: 3,
  tipRepeatWireMm: 3,
};
