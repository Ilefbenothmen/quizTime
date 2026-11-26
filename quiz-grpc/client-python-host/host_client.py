"""Couche gRPC du client animateur (aucune interface graphique ici).

Elle encapsule les 4 services du contrat quiz.proto :
  - AuthService  : Register / Login               (unary)
  - QuizService  : CreateQuiz                     (unary)
                   ImportQuestions                (CLIENT streaming)
  - GameService  : CreateRoom                     (unary)
                   Play                           (BIDIRECTIONAL streaming) -> classe GameSession
"""
import queue
import sys
import threading
from pathlib import Path

import grpc

_GENERATED = Path(__file__).resolve().parent / "generated"


def _ensure_stubs():
    """Génère les stubs au premier lancement, et les régénère si quiz.proto est plus récent."""
    stub = _GENERATED / "quiz_pb2.py"
    proto = Path(__file__).resolve().parent.parent / "proto" / "quiz.proto"
    if not stub.exists() or (proto.exists() and proto.stat().st_mtime > stub.stat().st_mtime):
        import generate_stubs
        generate_stubs.main()
    if str(_GENERATED) not in sys.path:
        sys.path.insert(0, str(_GENERATED))


_ensure_stubs()
import quiz_pb2 as pb              # noqa: E402  (messages)
import quiz_pb2_grpc as pb_grpc    # noqa: E402  (stubs clients)

RPC_TIMEOUT = 5  # secondes : évite de geler l'interface si le serveur est injoignable


def to_proto_question(q: dict) -> "pb.Question":
    """Convertit un dict en message Protobuf.

    Deux types de question (champ "type") :
      - "MULTIPLE_CHOICE" (défaut) : QCM, y compris Vrai/Faux -> text, choices, correct_index
      - "FILL_BLANK"               : réponse libre            -> text, accepted_answers
    """
    kind = pb.FILL_BLANK if q.get("type") == "FILL_BLANK" else pb.MULTIPLE_CHOICE
    return pb.Question(
        text=q["text"],
        type=kind,
        choices=q.get("choices", []),
        correct_index=q.get("correct_index", 0),
        accepted_answers=q.get("accepted_answers", []),
        time_limit_seconds=q.get("time_limit_seconds", 20),
        points=q.get("points", 1000),
    )


class GameSession:
    """Un flux Play ouvert pour toute la durée de la partie (RPC bidirectionnel).

    Fonctionnement :
      - envoi    : le stub lit un générateur (_request_iterator) qui vide la file _outgoing ;
      - réception: un thread lit les événements du serveur et les dépose dans `events`.
    L'interface (thread principal) lit simplement `events` : jamais de blocage.
    Contenu de `events` : un GameEvent, une grpc.RpcError (flux interrompu) ou None (flux terminé).
    """

    _STOP = object()

    def __init__(self, game_stub, metadata, room_code):
        self.events = queue.Queue()
        self._outgoing = queue.Queue()
        self._outgoing.put(pb.PlayerEvent(join=pb.Join(room_code=room_code)))  # 1er message obligatoire
        self._call = game_stub.Play(self._request_iterator(), metadata=metadata)
        threading.Thread(target=self._listen, daemon=True).start()

    def _request_iterator(self):
        while True:
            item = self._outgoing.get()
            if item is self._STOP:
                return
            yield item

    def _listen(self):
        try:
            for event in self._call:
                self.events.put(event)
        except grpc.RpcError as err:
            if err.code() != grpc.StatusCode.CANCELLED:
                self.events.put(err)
        finally:
            self.events.put(None)

    def send(self, player_event):
        self._outgoing.put(player_event)

    def start_game(self):
        self.send(pb.PlayerEvent(start_game=pb.StartGame()))

    def next_question(self):
        self.send(pb.PlayerEvent(next_question=pb.NextQuestion()))

    def close(self):
        self._outgoing.put(self._STOP)
        self._call.cancel()


class QuizHostClient:
    def __init__(self, address="localhost:50051"):
        self.address = address
        self.channel = grpc.insecure_channel(address)  # HTTP/2 direct vers le serveur, sans proxy
        self.auth_stub = pb_grpc.AuthServiceStub(self.channel)
        self.quiz_stub = pb_grpc.QuizServiceStub(self.channel)
        self.game_stub = pb_grpc.GameServiceStub(self.channel)
        self.token = None
        self.username = None

    # Le token JWT voyage dans les metadata de chaque appel (équivalent d'un en-tête HTTP)
    @property
    def metadata(self):
        return [("authorization", f"Bearer {self.token}")]

    # ---------- AuthService (unary) ----------
    def register(self, username, password):
        res = self.auth_stub.Register(pb.RegisterRequest(username=username, password=password), timeout=RPC_TIMEOUT)
        self.token, self.username = res.token, res.username
        return res

    def login(self, username, password):
        res = self.auth_stub.Login(pb.LoginRequest(username=username, password=password), timeout=RPC_TIMEOUT)
        self.token, self.username = res.token, res.username
        return res

    # ---------- QuizService ----------
    def create_quiz(self, title):
        """Unary : crée un quiz vide (les questions arrivent ensuite par ImportQuestions)."""
        return self.quiz_stub.CreateQuiz(pb.CreateQuizRequest(title=title), metadata=self.metadata, timeout=RPC_TIMEOUT)

    def import_questions(self, quiz_id, questions):
        """CLIENT streaming : on passe un générateur, gRPC envoie un message par question,
        puis le serveur répond UNE fois avec un ImportSummary."""
        def requests():
            for q in questions:
                yield pb.ImportQuestionRequest(quiz_id=quiz_id, question=to_proto_question(q))
        return self.quiz_stub.ImportQuestions(requests(), metadata=self.metadata, timeout=30)

    # ---------- GameService ----------
    def create_room(self, quiz_id, exam_mode=False):
        """exam_mode : les clients joueurs verrouillent leur fenêtre pendant toute la partie."""
        return self.game_stub.CreateRoom(pb.CreateRoomRequest(quiz_id=quiz_id, exam_mode=exam_mode),
                                         metadata=self.metadata, timeout=RPC_TIMEOUT)

    def open_game(self, room_code):
        return GameSession(self.game_stub, self.metadata, room_code)

    def close(self):
        self.channel.close()
