# RAV·Dash

Un tableau de bord pour la voiture, qui s'ouvre sur le téléphone fixé au support :
compteur de vitesse GPS, alerte de vitesse, ordinateur de trajet, météo, données moteur
par la prise OBD-II, raccourcis vers la navigation, la musique et les appels.

C'est une simple page web installable (PWA) : pas de compte, pas de serveur, rien à compiler.

> **Et l'écran d'origine du RAV4 ?** Le logiciel de l'autoradio Toyota ne peut pas être remplacé.
> Le point complet (ce qu'on sait, ce qu'on ne sait pas, les options réalistes) est dans
> [docs/ECRAN-RAV4.md](docs/ECRAN-RAV4.md).

## Ce que fait l'app

| Écran | Contenu |
|---|---|
| **Conduite** | Vitesse GPS en grands chiffres, cap, distance et durée du trajet, météo, résumé moteur. Panneau rond en bas du compteur : alerte de vitesse (le compteur passe au rouge et un bip retentit au-delà de la limite choisie + tolérance). |
| **Trajet** | Distance, temps roulé, durée totale, vitesse moyenne et maximale, historique des 30 derniers trajets. Un trajet laissé plus de 4 h est rangé tout seul dans l'historique. |
| **Moteur** | Avec un adaptateur OBD-II Bluetooth : régime, température moteur, consommation, charge, papillon, niveau de carburant, tension batterie, air admis, vitesse véhicule. Lecture et effacement des codes défaut (voyant moteur). |
| **Raccourcis** | Itinéraire vers Maison / Travail dans l'app de guidage choisie, appel de deux contacts, ouverture de Maps, Waze, Plans, Spotify, YouTube Music, Apple Music. |
| **Réglages** | km/h ou mph, thème jour / nuit / automatique (selon le lever et le coucher du soleil), écran toujours allumé, affichage tête haute (reflet dans le pare-brise), plein écran, mode démonstration. |

Si le GPS se perd (tunnel, parking couvert) et que l'adaptateur OBD est connecté, le compteur
affiche la vitesse lue sur le véhicule, avec la mention « OBD ».

## Mise en ligne (une seule fois)

L'app doit être servie en **HTTPS** : le GPS, le Bluetooth et l'écran toujours allumé ne
fonctionnent pas autrement. GitHub Pages le fait gratuitement pour un dépôt public.

1. Sur GitHub : **Settings → Pages → Build and deployment → Source : « GitHub Actions »**.
2. Onglet **Actions** → « Déployer RAV·Dash sur GitHub Pages » → **Run workflow**
   (ou relancer la dernière exécution en échec).
3. L'app est alors à l'adresse **<https://brunotahiti.github.io/RAV4/>**
   (majuscules de `RAV4` et barre finale comprises).

Tant que l'étape 1 n'est pas faite, le déploiement échoue et l'adresse répond « 404 ».
Ensuite, chaque modification poussée sur le dépôt est publiée automatiquement, et les
téléphones reçoivent la mise à jour au lancement suivant.

## Installation sur le téléphone

- **Android (Chrome)** : ouvrir l'adresse, menu ⋮ → **Ajouter à l'écran d'accueil** → **Installer**.
- **iPhone (Safari)** : ouvrir l'adresse, bouton **Partager** → **Sur l'écran d'accueil**.

Lancer ensuite l'app depuis son icône, toucher **Démarrer**, et accepter la localisation.
Pour essayer sans rouler : **Essayer en démonstration**.

## Ce qui dépend du téléphone

| | Android (Chrome) | iPhone (Safari) |
|---|---|---|
| Compteur GPS, trajet, météo, raccourcis | oui | oui |
| Écran toujours allumé | oui | oui dans Safari (iOS 16.4+) ; app installée : iOS 18.4+ |
| Plein écran | oui | seulement en installant l'app sur l'écran d'accueil |
| Bip d'alerte | oui | oui, sauf téléphone en mode silencieux (le compteur rouge reste visible) |
| Données moteur OBD-II | oui | **non** : Safari et Chrome sur iPhone n'ont pas accès au Bluetooth |

Autres limites à connaître :

- **L'app ne mesure que lorsqu'elle est à l'écran.** Quand on passe sur Waze ou Maps, le
  téléphone met la page en pause : au retour, la distance de l'interruption est estimée en
  ligne droite (donc un peu sous-évaluée), même si le téléphone a fermé la page entre-temps.
  Pendant ce temps, l'alerte de vitesse ne sonne pas. Sur Android, l'écran partagé permet de garder les deux.
- La vitesse GPS est en général plus juste que celle du compteur de la voiture (qui surestime
  de quelques km/h), mais elle a une seconde de retard et se perd dans les tunnels.
- La consommation est **estimée** à partir du débit d'air mesuré par le moteur : c'est un ordre
  de grandeur, pas une mesure. Sur une hybride, elle tombe à 0 quand le moteur thermique s'arrête.

## Données moteur : quel adaptateur ?

Il faut un adaptateur OBD-II **ELM327 en Bluetooth LE** (aussi noté « BLE » ou « Bluetooth 4.0 »).
Les adaptateurs Bluetooth « classique » (souvent les moins chers, notés « Bluetooth 2.0 »,
« Android uniquement ») et les adaptateurs Wi-Fi ne sont **pas** utilisables depuis une page web.

1. Brancher l'adaptateur sur la prise OBD-II (sous le tableau de bord, côté conducteur) et mettre le contact.
2. Dans l'app : **Moteur → Connecter l'adaptateur**, choisir l'adaptateur dans la liste.
   Il n'y a pas d'appairage à faire dans les réglages Bluetooth du téléphone.

Le code reconnaît les services Bluetooth des adaptateurs les plus répandus (dont ceux des
Vgate iCar Pro et des clones « OBDII » courants). **Rien n'a encore été essayé sur un vrai
adaptateur ni sur le RAV4** : tout est validé avec un simulateur (voir Tests). Le premier essai
réel dira si ton adaptateur est reconnu ; s'il ne l'est pas, son nom et le message affiché
suffiront pour corriger.

L'app ne fait que **lire**. La seule action qui écrit dans le véhicule est l'effacement des
codes défaut, demandé explicitement et confirmé. Ne pas manipuler le téléphone en roulant.

## Vie privée

Réglages, trajets, adresses et numéros restent dans le téléphone (stockage local du navigateur).
Une seule chose sort : pour la météo et les heures de lever/coucher du soleil, la position
**arrondie à environ 1 km** est envoyée au service [Open-Meteo](https://open-meteo.com/)
(sans compte ni identifiant) : à chaque déplacement de plus de 10 km, sinon toutes les
20 minutes (nouvel essai après 2 minutes si le service n'a pas répondu). Aucune statistique, aucun traceur.

## Pour modifier l'app

| Fichier | Rôle |
|---|---|
| `index.html`, `app.css` | structure et apparence |
| `app.js` | GPS, trajet, alerte, météo, thème, réglages, raccourcis |
| `obd.js` | dialogue avec l'adaptateur ELM327 (Web Bluetooth) |
| `sw.js`, `manifest.webmanifest`, `icons/` | installation et fonctionnement hors connexion |
| `tests/` | tests automatiques |

Pour essayer en local : `python3 -m http.server 8000` puis ouvrir <http://localhost:8000>.

Numéro de version : il figure dans `app.js` **et** `sw.js` (`VERSION`), à changer ensemble.
L'arrivée des mises à jour sur les téléphones ne dépend pas de ce numéro : le déploiement
inscrit l'identifiant du commit dans `sw.js` à chaque publication.

## Tests

```bash
node tests/run.js
```

Les tests ouvrent l'app dans Chromium (via [Playwright](https://playwright.dev/), à installer)
avec un faux GPS et un faux adaptateur ELM327 qui reproduit les pièges du vrai : réponses de
plusieurs calculateurs, réponses longues découpées ou entremêlées, « NO DATA », calculateur
occupé, réponses en retard, liaison coupée, adaptateur qui se réinitialise. Ils couvrent le calcul de vitesse et de trajet, l'alerte, le thème, les raccourcis,
la connexion OBD et les codes défaut, le fonctionnement hors connexion et la mise en page sur
onze tailles d'écran, avec et sans adaptateur. `node tests/run.js obd` ne lance que les tests dont le nom contient « obd ».

Ce que les tests ne remplacent pas : un essai sur un vrai téléphone, avec un vrai adaptateur,
dans la voiture.

## Sources

- Météo et éphémérides : [Open-Meteo](https://open-meteo.com/) (données sous licence CC BY 4.0).
- Projets consultés pour le dialogue OBD-II par Web Bluetooth : `ahrazzle/core-dashboard`,
  `PaulJulius/obdscope`, `aleksejhalimonenko/auris-obd2`.
