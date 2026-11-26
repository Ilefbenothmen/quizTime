# QuizLive : quiz multijoueur en temps réel (gRPC)

Architecture orientée services avec un contrat unique `proto/quiz.proto` :

| Dossier | Rôle | Technologie |
|---|---|---|
| `proto/` | Contrat gRPC partagé | Protocol Buffers |
| `server-node/` | Serveur gRPC (Auth, Quiz, Game, Score) | Node.js |
| `client-python-host/` | Client de l'animateur | Python + Tkinter |
| `client-csharp-player/` | Client du joueur | C# + WPF (Windows) |

## Lancer le projet (ouvrir le dossier `quiz-grpc` dans Visual Studio Code)

1. **Serveur** : `cd server-node` puis `npm install` (une seule fois) puis `npm start`
2. **Lanceur** : `cd client-csharp-player` puis `dotnet run`, puis choisir l'espace **animateur** ou **joueur**.
   L'espace animateur nécessite Python 3 et ses dépendances (`cd client-python-host` puis `pip install -r requirements.txt`, une seule fois).
   Pour ouvrir plusieurs fenêtres joueur, lancer `dotnet run` plusieurs fois.

Adresse du serveur dans les clients : `localhost:50051`.

## Sauvegarde des données

Les comptes et quiz (y compris leurs questions) sont conservés dans `server-node/data/quizlive.sqlite`.
Le serveur crée ce fichier automatiquement au premier démarrage. Les parties et leurs classements restent temporaires.
Le serveur nécessite Node.js 22.13 ou une version plus récente.

## Tests automatiques

- Serveur : `cd server-node && npm test` (inclut un test de persistance après redémarrage)
- Client Python (serveur lancé) : `cd client-python-host && python smoke_test.py`

## Types de questions (choisis par l'animateur)

| Type | Dans l'animateur | Côté joueur |
|---|---|---|
| QCM (2 à 4 choix) | « QCM » | boutons A à D |
| Vrai / Faux | « Vrai / Faux » (c'est un QCM à 2 choix) | 2 boutons |
| Réponse libre | « Réponse libre (compléter le vide) » + réponses acceptées séparées par `;` | champ de saisie |

La correction d'une réponse libre ignore la casse, les accents et les espaces multiples.

Dans `questions_exemple.json`, chaque question a un `type` : `MULTIPLE_CHOICE` (avec `choices` et `correct_index`)
ou `FILL_BLANK` (avec `accepted_answers`).

## Mode examen

Case à cocher dans l'animateur avant « Créer la salle ». Pendant la partie, la fenêtre du joueur passe en plein écran,
sans bouton fermer, au premier plan, et la fermeture (croix, Alt+F4) est refusée. Elle se déverrouille à la fin de la partie,
si la connexion est perdue ou si l'animateur quitte. Alt+Tab et la touche Windows ne peuvent pas être bloqués :
la perte de focus est détectée et signalée au joueur.
(Pour une démonstration sur un seul PC, laisser la case décochée, sinon la fenêtre du joueur recouvre celle de l'animateur.)
