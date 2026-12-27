# RAV·Dash 🚗

Tableau de bord auto pour ton **Toyota RAV4** — une application web (PWA) à ouvrir
sur un téléphone ou une tablette monté(e) sur le support du tableau de bord.

Elle remplace l'interface lente de l'autoradio par un affichage clair et grand-tactile,
**sans câble** (GPS, horloge et météo fonctionnent en Wi-Fi/4G), et **installable**
comme une vraie app, même utilisable hors-ligne pour l'affichage.

---

## ✨ Fonctions

| Vue | Contenu |
|-----|---------|
| **Conduite** | Compteur de vitesse GPS (grand), arc de vitesse coloré, cap/boussole, altitude, météo locale |
| **Trajet** | Distance parcourue, durée, vitesse moyenne, vitesse max, temps roulé — mémorisés |
| **Moteur** | Données en direct via dongle **OBD-II Bluetooth** : régime, température, charge, accélérateur, conso instantanée, carburant, tension batterie, **lecture/effacement des codes défaut** |
| **Lanceurs** | Raccourcis Maps, Waze, Spotify, YT Music, Téléphone, SMS, Radio, Météo |

- 🌙 **Thème jour/nuit automatique** (selon le lever/coucher du soleil réel de ta position)
- 📺 **Écran maintenu allumé** (Wake Lock) + mode plein écran
- ⚙️ **Réglages** : unité km/h ↔ mph, thème, taille des chiffres, remise à zéro du trajet
- 📶 **Hors-ligne** : l'interface se charge sans réseau (seule la météo a besoin d'Internet)
- 🔒 Aucune donnée envoyée : tout reste dans le navigateur ; la météo utilise l'API gratuite
  [Open-Meteo](https://open-meteo.com) sans compte ni clé.

---

## 📲 Installation (sur le téléphone monté dans la voiture)

Le compteur GPS a besoin d'une page servie en **HTTPS**. Le plus simple : GitHub Pages (gratuit).

1. Pousse ce dépôt sur GitHub (déjà fait si tu lis ceci depuis une Pull Request).
2. Sur GitHub : **Settings → Pages → Build and deployment → Source : GitHub Actions**.
   Le workflow `.github/workflows/pages.yml` publie le site automatiquement.
3. Ouvre l'URL fournie (ex. `https://<ton-compte>.github.io/rav4/`) **dans Chrome/Safari sur le téléphone**.
4. Autorise la **localisation** quand c'est demandé.
5. Menu du navigateur → **« Ajouter à l'écran d'accueil »**. L'app s'ouvre ensuite en plein écran.

> Astuce : branche le téléphone en charge sur les longs trajets, et active la rotation
> automatique pour profiter du mode paysage.

### Test local (sur ordinateur)
```bash
python3 -m http.server 8899
# puis ouvre http://localhost:8899/  (localhost compte comme contexte sécurisé)
```

---

## 🖥️ « Je veux ça sur l'écran intégré du RAV4 »

C'est la question importante, et la réponse honnête :

- L'écran du RAV4 (unité **Denso-Ten**, Linux fermé) n'exécute que le **logiciel signé Toyota**.
  On ne peut **pas** y installer une app maison sans casser une protection du véhicule
  (risque de brique, perte de garantie, sécurité routière).
- **Android Auto / CarPlay** ne projettent sur cet écran que des **apps validées** par Google/Apple —
  un tableau de bord perso n'y apparaît pas.
- La **seule** voie pour mettre ton propre logiciel sur un écran intégré est de **remplacer l'unité**
  par un **autoradio Android aftermarket** (format adapté au RAV4) : il tourne sous Android,
  on y installe cette app comme sur un téléphone. Voir `docs/ECRAN-RAV4.md`.

En attendant, le téléphone sur le support donne 90 % du résultat, tout de suite et sans risque.

---

## 🔧 OBD-II (données moteur)

La vue **Moteur** lit les données du véhicule via **Web Bluetooth**.

- Il faut un **adaptateur ELM327 *BLE*** (Bluetooth Low Energy) — ex. *Veepeak OBDCheck BLE*,
  *Vgate iCar Pro BLE 4.0*. Les adaptateurs **Bluetooth classique (SPP)** ne marchent **pas**
  dans un navigateur (Web Bluetooth ne parle qu'en BLE).
- **Android + Chrome/Edge uniquement.** Web Bluetooth **n'existe pas sur iPhone/Safari** —
  l'onglet affiche alors un message et l'OBD est indisponible sur iOS.
- Branche l'adaptateur sur la prise OBD (sous le volant), mets le contact, puis **Moteur → Connecter**.
- L'effacement des codes défaut est protégé par confirmation (à ne faire qu'après réparation).

## 🛠️ Personnalisation

- **Lanceurs** : modifie les liens `href` dans `index.html` (section *Lanceurs*).
- **Pleine échelle du compteur** : `SPEEDO_MAX_KMH` dans `app.js`.
- **Couleurs / thèmes** : variables CSS en haut de `app.css`.

## ⚠️ Sécurité

Règle tout **à l'arrêt**. Cet outil est une aide à l'affichage ; le compteur GPS peut
différer de celui du véhicule et dépend de la qualité du signal. Respecte le code de la route.
