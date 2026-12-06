# GrabFlux — extension Chrome de téléchargement vidéo

GrabFlux détecte les vidéos lues dans un onglet (fichiers directs, flux HLS et DASH), liste toutes les qualités disponibles en plaçant la meilleure en premier, puis télécharge et convertit la vidéo dans le format choisi : MP4, MKV, WebM, MP4 H.264 réencodé, MP3, M4A ou fichier original. Toute la conversion se fait localement, dans le navigateur, avec ffmpeg compilé en WebAssembly.

Manifest V3, aucune dépendance distante, aucun serveur tiers.

## Installation

1. Dézippez l'archive.
2. Ouvrez `chrome://extensions` et activez le **Mode développeur** (en haut à droite).
3. Cliquez sur **Charger l'extension non empaquetée** et sélectionnez le dossier `grabflux`.
4. Épinglez l'icône GrabFlux dans la barre d'outils.

Chrome 116 ou plus récent est requis (Edge, Brave et Opera fonctionnent aussi).

## Utilisation

1. Ouvrez une page contenant une vidéo et **lancez la lecture** : c'est à ce moment que le lecteur charge ses manifestes. Le badge de l'icône indique le nombre de médias détectés.
2. Cliquez sur l'icône : chaque média apparaît avec ses qualités (ex. `1080p — H.264 · 5,2 Mb/s`), ses pistes audio s'il y en a plusieurs, et une estimation de taille.
3. Choisissez la qualité, la piste audio et le format, puis **Télécharger**.
4. Le gestionnaire s'ouvre dans un onglet en arrière-plan et affiche la progression (débit, temps restant, phase de conversion). Gardez cet onglet ouvert jusqu'à la fin.

Un clic droit sur un élément `<video>` propose aussi **Télécharger avec GrabFlux**.

### Réglages (icône curseurs du popup)

| Réglage | Par défaut | Effet |
|---|---|---|
| Format par défaut | MP4 | Format présélectionné sur chaque carte |
| Connexions simultanées | 6 | Segments/plages téléchargés en parallèle (1 à 16) |
| Sous-dossier | aucun | Ex. `Vidéos/GrabFlux` dans le dossier Téléchargements |
| Demander où enregistrer | non | Affiche la boîte « Enregistrer sous » |
| Lister les fichiers audio | oui | Affiche aussi les MP3/M4A détectés |

## Formats de sortie

| Format | Méthode | Vitesse |
|---|---|---|
| **MP4** (recommandé) | Copie des flux sans perte ; audio converti en AAC si nécessaire | Quasi instantané |
| **MKV** | Copie sans perte, accepte tous les codecs | Quasi instantané |
| **WebM** | Copie si VP8/VP9/AV1 + Opus/Vorbis, sinon réencodage VP8 + Opus | Lent si réencodage |
| **MP4 H.264** | Réencodage x264 (CRF 20) + AAC 192 kb/s, lisible partout | Lent |
| **MP3** | Audio seul, 320 kb/s | Rapide |
| **M4A** | Audio seul, AAC copié sans perte (sinon AAC 256 kb/s) | Rapide |
| **Original** | Fichier(s) source sans traitement ; vidéo et audio séparés si le site les sépare | Instantané |

Pour les formats audio, seule la piste audio est téléchargée quand le site la fournit séparément (HLS à pistes audio, DASH) : pas de bande passante gaspillée.

## Ce qui est pris en charge

- **Fichiers directs** (MP4, WebM, MOV, MKV, FLV, MP3, M4A…) : téléchargement en plages parallèles de 4 à 16 Mo, nettement plus rapide qu'un flux unique.
- **HLS** : playlists maîtres (toutes les variantes, pistes audio séparées par langue), segments TS ou fMP4 (`EXT-X-MAP`), plages d'octets (`EXT-X-BYTERANGE`), **chiffrement AES-128 standard** (clé fournie par le serveur, IV explicite ou dérivé du numéro de séquence).
- **DASH** : `SegmentTemplate` (`$Number$`, `$Time$`, `SegmentTimeline`, `%05d`…), `SegmentList`, `SegmentBase`/`BaseURL`, hiérarchie de `BaseURL`, MPD multi-périodes (la plus longue est retenue).
- **Sites protégés par Referer/Origin** : l'extension rejoue automatiquement le Referer et l'Origin de la page via une règle `declarativeNetRequest`, limitée à ses propres requêtes.
- **Robustesse** : 5 reprises avec backoff exponentiel par segment, écriture ordonnée sur disque (OPFS) au fil de l'eau, mémoire bornée, annulation et nouvelle tentative depuis le gestionnaire.

## Limites (volontaires ou techniques)

- **Contenus DRM** (Netflix, Disney+, Prime Video, Canal+, Spotify…) : détectés (`SAMPLE-AES`, `ContentProtection`, FairPlay/Widevine/PlayReady) et **refusés**. Contourner un DRM est illégal dans la plupart des pays.
- **YouTube** : non pris en charge. Ses flux reposent sur un protocole propriétaire et des signatures, et les règles du Chrome Web Store interdisent explicitement les extensions qui téléchargent depuis YouTube.
- **Directs** : seule la portion actuellement listée par la playlist est enregistrée.
- **Lecteurs MSE sans manifeste** (segments récupérés via une API JSON maison) : non détectables de manière générique.
- **Taille** : au-delà d'environ 1,8 Go, la conversion WebAssembly n'est pas tentée ; les sources sont enregistrées telles quelles (lisibles avec VLC) et un message l'indique.
- **VP9** : l'encodeur libvpx-vp9 plante dans ffmpeg.wasm 0.12 ; le réencodage WebM utilise donc VP8. La copie de flux VP9 existants fonctionne.

## Architecture

```
manifest.json            MV3 : webRequest, declarativeNetRequest, downloads, storage, contextMenus
background.js            Service worker : écoute réseau, classement, badge, menu contextuel
content/scan.js          Lecture du DOM : <video>/<source>, Open Graph, JSON-LD VideoObject
lib/detect.js            Classement d'une requête (HLS / DASH / fichier / segment à ignorer)
lib/hls.js               Parseur M3U8 (maître + médias, AES-128, MAP, BYTERANGE, détection DRM)
lib/dash.js              Parseur MPD (templates, timeline, listes, base URL, détection DRM)
lib/analyze.js           Média détecté → qualités, pistes audio, formats, estimation de taille
lib/formats.js           Formats de sortie et chaînes de tentatives ffmpeg (copie → réencodage)
lib/headers.js           Réécriture Referer/Origin pour les requêtes de l'extension
popup/                   Interface de choix (qualité, audio, format) et réglages
manager/manager.*        File d'attente (2 jobs en parallèle), progression, enregistrement
manager/downloader.js    Téléchargement parallèle, reprises, plages, déchiffrement AES-128
manager/store.js         Fichiers temporaires OPFS (repli sur Blob si indisponible)
manager/muxer.js         ffmpeg.wasm : montage WORKERFS sans copie, tentatives, récupération après plantage
vendor/                  @ffmpeg/ffmpeg 0.12.15 (MIT) et @ffmpeg/core 0.12.10 (GPL-2.0+)
```

Flux d'un téléchargement : le popup analyse le manifeste et dépose une tâche dans `chrome.storage.session` → le gestionnaire la récupère, télécharge chaque piste vers un fichier OPFS → ffmpeg lit ces fichiers directement depuis le disque (WORKERFS) et produit la sortie → `chrome.downloads` l'enregistre → les fichiers temporaires sont supprimés.

## Tests réalisés

Banc de test local (serveur Node avec plages d'octets et chemins protégés par Referer), extension pilotée dans Chrome 153 via Playwright, fichiers vérifiés avec `ffprobe` et décodage complet :

| Source | Format | Résultat |
|---|---|---|
| MP4 direct protégé par Referer | MP4 / MP3 | Identique à la source octet par octet / MP3 320 kb/s |
| HLS maître, 3 variantes TS | MP4 1080p, H.264 720p, WebM 360p | OK (WebM : bascule VP8 signalée) |
| HLS fMP4 + 2 pistes audio | MKV 1080p anglais, M4A français, Original | Bonne langue vérifiée par analyse spectrale |
| HLS chiffré AES-128 | MP4 | Déchiffré, 0 erreur de décodage |
| DASH 2 qualités + audio | MP4 1080p, MP3 | OK |
| HLS SAMPLE-AES | — | Signalé « protégé par DRM », téléchargement bloqué |

Détection : variantes rattachées à leur playlist maître masquées, segments `.ts`/`.m4s` ignorés, liste vidée au changement de page.

## Publication sur le Chrome Web Store

- Retirer toute mention promotionnelle de YouTube (interdit par le programme).
- `@ffmpeg/core` est sous **GPL-2.0-or-later** : distribuer l'extension sous une licence compatible GPL et publier son code source.
- Justifier dans la fiche les permissions `webRequest` et `<all_urls>` (détection des médias sur toutes les pages) et `declarativeNetRequest` (en-têtes Referer des CDN).

## Usage responsable

Ne téléchargez que des contenus dont vous détenez les droits, qui sont sous licence libre, ou dont l'éditeur autorise le téléchargement. Respectez les conditions d'utilisation des sites.
