# Afficher ton propre logiciel sur un écran intégré au RAV4

Ce document détaille pourquoi on ne peut pas remplacer le logiciel de l'écran d'origine,
et les vraies options pour avoir un écran intégré qui exécute **ton** programme.

## Ce qu'on sait de l'unité d'origine

D'après le code open source publié par Denso Ten pour cette génération :

- **SoC** : ST Automotive STA5xx
- **OS** : Linux noyau 4.9.86
- **Bootloader** : U-Boot 2017.03
- **Interface Toyota** : propriétaire, **signée cryptographiquement**, non fournie.
- Version de ton unité (relevée dans *Réglages → Système*) : `01.112770`, Soft `A0.00.77.2L`.

Le bootloader n'accepte que des images **signées par Toyota/Denso**. Installer un logiciel non
signé exigerait de contourner cette signature : c'est une protection de sécurité du véhicule.
On ne va pas sur ce terrain — risque de **brique** (unité HS), **perte de garantie**, et
l'unité est reliée au bus du véhicule (impact sécurité).

## Les options réelles

### 1. Téléphone/tablette sur support (ce dépôt) — recommandé, 0 risque
Ouvre `RAV·Dash` sur un appareil monté sur le support. Tu as déjà le support Syncwire.
→ Immédiat, gratuit, réversible. **90 % du bénéfice sans toucher à la voiture.**

### 2. Android Auto / CarPlay (si ton unité le supporte)
Projette l'écran du téléphone sur l'écran d'origine, mais **uniquement des apps validées**
(Maps, Spotify, Waze…). Un tableau de bord perso **n'y apparaît pas**.
- RAV4 2019 européens « MM17 » : conversion **MM19** possible chez le concessionnaire
  (parfois gratuite) — c'est un firmware différent, pas une simple mise à jour.

### 3. Mise à jour du firmware Toyota
Pour corriger la lenteur, demande au concessionnaire la dernière version pour ton unité
Denso-Ten (bulletins T-SB-0039-19, T-SB-0047-20, T-SB-0051-21, T-SB-0041-23). Officiel et sûr.

### 4. Autoradio Android aftermarket — la seule voie « écran intégré + ton logiciel »
Remplacer l'unité d'origine par un **autoradio Android du marché** au format RAV4 :
- Il tourne sous **Android** → on installe `RAV·Dash` (et toute autre app) dessus.
- Garde idéalement les commandes au volant (interface CAN fournie avec le kit).
- Points d'attention : perte d'intégrations Toyota (caméra de recul, réglages véhicule
  selon modèle), qualité variable des unités, installation par un pro conseillée.
- À vérifier avant achat : taille/format de la façade RAV4, compatibilité CAN, version d'Android.

> Si tu pars sur l'option 4, dis-le moi : je peux adapter `RAV·Dash` au format paysage de ces
> écrans (souvent 1024×600) et ajouter des fonctions utiles (lecture de données via un dongle
> OBD-II Bluetooth : régime moteur, température, conso, codes défaut).
