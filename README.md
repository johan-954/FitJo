# FitJo

Appli perso de suivi nutrition et musculation : repas et macros selon le type de jour (sèche, maintien, cheat meal), séances push, pull et legs avec minuteur, calendrier, poids, scan des codes-barres (Open Food Facts) et synchronisation entre appareils (Firebase).

## Fichiers

| Fichier | Rôle |
| --- | --- |
| `index.html` | Toute l'appli (interface, logique, synchro, scan) |
| `img/` | Photos des exercices (Free Exercise DB, domaine public) |
| `manifest.webmanifest`, `icon-*.png` | Installation sur l'écran d'accueil |
| `sw.js` | Cache pour l'utilisation hors ligne |
| `firestore.rules` | Règles de sécurité à coller dans Firebase |

## Mise en ligne

1. **Firebase** : créer le projet, ajouter une appli Web, activer Authentication > Google, créer Firestore (europe-west9, mode production).
2. Coller l'objet `firebaseConfig` dans `index.html`, à la ligne `const FIREBASE_CONFIG=null;`.
3. **Firestore > Règles** : remplacer le contenu par celui de `firestore.rules`, puis Publier.
4. **GitHub** : créer un dépôt public `FitJo` et y envoyer tous les fichiers (dossier `img` compris).
5. Dépôt > Settings > Pages : Source « Deploy from a branch », branche `main`, dossier `/ (root)`.
6. **Firebase > Authentication > Paramètres > Domaines autorisés** : ajouter `johan-954.github.io`.
7. Ouvrir `https://johan-954.github.io/FitJo/` sur le téléphone, se connecter, puis menu ⋮ > « Ajouter à l'écran d'accueil ».

## Lien d'ajout rapide

Un lien de la forme `https://johan-954.github.io/FitJo/#add=2026-12-17,dej,3450970000192:125,f0:30` ouvre FitJo avec un récapitulatif (les éléments sont séparés par des virgules ; `|` et `;` marchent aussi). Rien n'est ajouté avant d'appuyer sur « Ajouter ».

- Date `AAAA-MM-JJ` en premier (facultative, aujourd'hui par défaut).
- Repas : `pdj`, `dej`, `col` ou `din`. Les éléments qui suivent vont dans ce repas, on peut en enchaîner plusieurs.
- `code-barres:grammes` pour un produit, `id:grammes` pour un aliment perso (ex. `f0` pour la whey).
- `t:Nom:kcal:prot:gluc:lip` pour une saisie libre (valeurs totales, nom encodé pour une URL).

## Mettre à jour

Modifier les fichiers sur GitHub : la nouvelle version est en ligne en environ une minute. Si l'ancienne reste affichée, changer `fitjo-v1` en `fitjo-v2` dans `sw.js`.

## Coût

Tout est sur les offres gratuites : GitHub Pages, et la formule Spark de Firebase (aucune carte bancaire). Ne pas passer à la formule Blaze.
