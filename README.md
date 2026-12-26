# Radio Station Speakers

Homey-app die radiozenders op de Homey Portal zet, met het logo van de zender op het scherm.

Een radio is in Homey een speaker-apparaat. Daardoor werkt hij op de Portal zoals elke speaker:

- het zenderlogo staat als albumhoes op het scherm;
- tijdens een nummer zie je de albumhoes, artiest en titel, als de zender die doorgeeft;
- vegen kiest de volgende zender;
- de ring regelt het volume van de gekozen speaker.

Een radio met één zender krijgt het logo van die zender als icoon, handig als snelkoppeling.

## Speakers

| Speaker | Aansturing |
|---|---|
| Google Cast (Nest, Chromecast, speakergroepen) | Rechtstreeks, CASTV2 (`lib/cast.js`) |
| HEOS (Denon, Marantz) | Rechtstreeks, UPnP op poort 60006 (`lib/heos.js`) |
| Andere, zoals HomePod | Via een Flow: kaart "Een zender is gestart" met de tag URL |

In stand-by negeert een Marantz-receiver het volume. Hij start dan op het volume van de vorige keer.

## Huidig nummer

`lib/nowplaying.js` vraagt tijdens het afspelen het huidige nummer op bij de zender (NPO, Qmusic, Joe) of zijn streamingdienst (Triton). Geeft die geen hoes, dan zoekt de app hem op artiest en titel in de iTunes Search API van Apple. Zonder nummer of hoes blijft het zenderlogo staan.

De hoes hoort te wisselen op het moment dat je het nieuwe nummer hoort, en dat is niet het moment waarop de zender het meldt. Qmusic en Joe melden een nummer ruim voordat het uit de speaker komt: `delay` in `nowPlaying` is het aantal seconden dat de app daarom wacht. Sky Radio, 100% NL en KINK melden een nummer juist te laat, maar sturen de titel mee in de stream. Met `stream: true` leest de app rond het einde van een nummer die titel, en loopt hij niet meer achter.

De speaker krijgt bij het starten het adres van het plaatje van de radio mee. Daardoor toont ook het eigen apparaat van de speaker in Homey (bijvoorbeeld van de Chromecast-app) steeds de huidige hoes. Na een herstart van de app heeft het plaatje een nieuw adres. Speelt de speaker dan nog, dan start de app de stream één keer opnieuw.

BNR, GPR Sportradio, Arrow Classic Rock en Classicnl hebben geen bron en tonen altijd het logo.

## Installeren

Nodig: Node.js 22 en een Homey Pro met versie 12.4.0 of hoger. Voer dit uit in de map van de app zelf, niet met `-p` vanuit een andere map.

```bash
npx homey@4.4.0 login
npx homey@4.4.0 app install
```

Voeg daarna in de Homey-app een apparaat toe: Radio Station Speakers > Radio. Zenders of speaker wijzigen kan later via Repareren.

## Ontwikkelen

```bash
npm test
npx homey@4.4.0 app validate --level publish
```

`app.json` wordt gemaakt uit `.homeycompose/` en de `*.compose.json`-bestanden. Pas dus die bestanden aan.
`drivers/radio/pair/setup.html` en `drivers/radio/repair/setup.html` moeten gelijk blijven.

### Zender toevoegen

1. Zet de zender in `data/stations.json`, met een MP3-stream. `nowPlaying` is optioneel.
2. Voeg het logo toe als `assets/stations/<id>.png` (500x500) en `assets/thumbs/<id>.jpg` (160x160). Houd ruimte langs de rand, want het scherm is rond.
3. Voeg het icoon toe als `drivers/radio/assets/stations/<id>.svg`: één kleur, 960x960 en gecentreerd.

## Licentie

De code valt onder de [MIT-licentie](LICENSE).

De namen en logo's van de zenders vallen daar niet onder. Dat zijn de bestanden in `assets/stations`, `assets/thumbs` en `drivers/radio/assets/stations`. Ze blijven van de zenders zelf en staan er alleen in om de zenders herkenbaar te maken. Deze app is niet van de zenders en is niet door hen goedgekeurd.
