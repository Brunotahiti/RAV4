# Et l'écran d'origine du RAV4 ?

Ce document fait le point, honnêtement, sur ce qu'on sait et ce qu'on ne sait pas de
l'autoradio d'origine, et sur les façons réalistes d'avoir un meilleur affichage en voiture.

## Ce qu'on sait de l'autoradio

Relevé sur l'écran *System Version Information* :

| | |
|---|---|
| Build Version | `01.112770` |
| Micon Version | `00.03.0.016` |
| Soft Version | `A0.00.77.2L` |

- Fabricant : **Denso Ten**. L'écran *Open Source License* renvoie à la page
  `denso-ten.com/support/source/oem/22st-M/`.
- L'archive de code libre publiée sur cette page contient un noyau **Linux 4.9.86**, un chargeur
  **U-Boot 2017.03** (pour une plateforme ST désignée « sta5 »), GStreamer, PulseAudio, ALSA…
  Elle ne contient **que** les briques libres : l'interface Toyota elle-même n'est pas publiée.
- Le menu *Réglages* ne propose que *System, Audio, Display, Bluetooth*.

## Ce qu'on ne sait pas

- **Si cet autoradio gère Apple CarPlay ou Android Auto.** L'absence de menu dédié laisse penser
  que non, sans que ce soit une preuve. Test simple : brancher le téléphone avec un câble USB
  **de données** sur la prise USB de la voiture et regarder si l'autoradio propose CarPlay ou
  Android Auto. Le manuel du véhicule le précise aussi.
- **S'il existe une mise à jour officielle.** Aucun bulletin public n'a été trouvé pour cette
  unité. (Les bulletins Toyota « T-SB » qu'on trouve en ligne sont américains et concernent
  d'autres autoradios ; la mise à niveau « MM17 → MM19 » concerne le système européen Toyota
  Touch 2, un autre matériel.) La bonne démarche : montrer les trois numéros de version
  ci-dessus à un **concessionnaire Toyota local** et demander s'il existe une version plus récente.

## Remplacer le logiciel de l'autoradio : non

Le logiciel de l'autoradio est propriétaire, n'est pas publié, et Toyota ne prévoit aucun moyen
d'y installer autre chose. Ce projet ne cherche pas à le modifier : le risque de rendre l'unité
inutilisable est réel, la garantie peut en souffrir, et l'autoradio est relié au reste du véhicule.

## Les options réalistes

### 1. Le téléphone sur son support — ce que fait ce projet
RAV·Dash s'ouvre sur le téléphone fixé au tableau de bord. C'est immédiat, gratuit, réversible,
et ça ne touche pas à la voiture. C'est l'option recommandée.

### 2. CarPlay ou Android Auto, si l'autoradio le propose
À vérifier avec le test du câble USB ci-dessus. Si oui, l'écran d'origine affiche alors
Plans / Google Maps / Waze / musique depuis le téléphone, ce qui remplace déjà l'essentiel de
l'interface Toyota. En revanche CarPlay et Android Auto n'affichent que des applications
approuvées par Apple et Google : RAV·Dash n'y apparaîtrait pas.

> **À propos de HomeCar** (application Android non officielle qui affiche une page web dans
> Android Auto) : elle exige de toute façon un autoradio compatible Android Auto, s'installe
> hors du Play Store, peut être refusée par Android Auto, et sa version voiture n'a accès ni
> au GPS ni au Bluetooth — donc ni compteur de vitesse ni données moteur. Ce n'est pas une
> piste utile pour RAV·Dash.

### 3. Un autoradio Android de remplacement
C'est la voie la plus réaliste pour avoir un **écran intégré** qui exécute le programme de son
choix : un autoradio Android au format du RAV4 remplace l'unité d'origine, et RAV·Dash s'y ouvre
dans Chrome comme sur un téléphone (la mise en page est prévue pour ces écrans, 1024×600 et plus).

Avant d'acheter, faire confirmer **par écrit** par le vendeur, pour l'année et la finition exactes :
- la conservation des **commandes au volant** (interface CAN incluse ou non) ;
- la conservation de la **caméra de recul** d'origine (et de la caméra 360° s'il y en a une) ;
- la compatibilité avec l'amplificateur d'origine s'il y en a un ;
- ce qui est **perdu** (certains réglages du véhicule passent par l'autoradio d'origine).

La pose par un professionnel est conseillée, et l'autoradio d'origine est à conserver pour
pouvoir revenir en arrière.
