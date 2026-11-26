"""Test de bout en bout du client Python contre le serveur Node.js (le serveur doit tourner).

    cd ../server-node && npm start        (terminal 1)
    python smoke_test.py [adresse]        (terminal 2)

L'animateur est piloté par QuizHostClient ; un joueur simulé utilise le même GameSession.
"""
import sys
import time
import uuid

import grpc

from host_client import QuizHostClient, pb

ADDRESS = sys.argv[1] if len(sys.argv) > 1 else "localhost:50051"

QUESTIONS = [
    {"text": "Quel protocole de transport utilise gRPC ?", "choices": ["HTTP/1.1", "HTTP/2", "FTP"],
     "correct_index": 1, "time_limit_seconds": 10, "points": 1000},
    {"text": "Quel format de sérialisation par défaut ?", "choices": ["JSON", "XML", "Protobuf", "CSV"],
     "correct_index": 2, "time_limit_seconds": 10, "points": 1000},
    {"text": "gRPC fonctionne uniquement avec HTTP/1.1.", "choices": ["Vrai", "Faux"],
     "correct_index": 1, "time_limit_seconds": 10, "points": 1000},
    {"text": "Complète : gRPC sérialise avec ______.", "type": "FILL_BLANK",
     "accepted_answers": ["Protobuf", "Protocol Buffers"], "time_limit_seconds": 10, "points": 1000},
]


def wait_for(session, kind, timeout=5):
    """Lit les événements jusqu'à trouver celui de type `kind` (champ du oneof)."""
    end = time.time() + timeout
    while time.time() < end:
        try:
            ev = session.events.get(timeout=0.2)
        except Exception:
            continue
        if ev is None or isinstance(ev, grpc.RpcError):
            raise AssertionError(f"flux interrompu en attendant '{kind}': {ev}")
        if ev.WhichOneof("event") == kind:
            return getattr(ev, kind)
    raise AssertionError(f"timeout en attendant '{kind}'")


def main():
    suffix = uuid.uuid4().hex[:6]
    host = QuizHostClient(ADDRESS)
    player = QuizHostClient(ADDRESS)

    print("1. Auth (unary)")
    host.register(f"animateur-{suffix}", "secret1")
    player.register(f"joueur-{suffix}", "secret1")
    try:
        QuizHostClient(ADDRESS).login(f"joueur-{suffix}", "mauvais")
        raise AssertionError("le faux mot de passe aurait dû être refusé")
    except grpc.RpcError as err:
        assert err.code() == grpc.StatusCode.UNAUTHENTICATED
    print("   OK (mauvais mot de passe refusé : UNAUTHENTICATED)")

    print("2. CreateQuiz (unary) + ImportQuestions (client streaming)")
    quiz = host.create_quiz("Quiz Python")
    bad = QUESTIONS + [{"text": "", "choices": ["a"], "correct_index": 0}]
    summary = host.import_questions(quiz.id, bad)
    assert (summary.received, summary.imported, summary.rejected) == (5, 4, 1), summary
    print(f"   OK ({summary.imported} importées, {summary.rejected} rejetée : {summary.errors[0]})")

    print("3. CreateRoom + Play (bidirectional streaming)")
    room = host.create_room(quiz.id, exam_mode=True)
    assert room.exam_mode
    h = host.open_game(room.room_code)
    p = player.open_game(room.room_code)
    joined = wait_for(h, "player_joined")
    assert joined.username == f"joueur-{suffix}"
    h.start_game()
    started = wait_for(h, "game_started")
    assert started.total_questions == 4 and started.exam_mode

    for number, q in enumerate(QUESTIONS, start=1):
        question = wait_for(p, "question")
        assert question.number == number and question.total == 4
        assert not hasattr(question, "correct_index"), "la bonne réponse ne doit pas être envoyée aux joueurs"
        if q.get("type") == "FILL_BLANK":
            assert question.type == pb.FILL_BLANK and len(question.choices) == 0
            # casse, accents et espaces ne comptent pas : "  PROTOCOL   buffers " est accepté
            p.send(pb.PlayerEvent(submit_answer=pb.SubmitAnswer(question_id=question.question_id,
                                                               text_answer="  PROTOCOL   buffers ")))
        else:
            assert question.type == pb.MULTIPLE_CHOICE
            p.send(pb.PlayerEvent(submit_answer=pb.SubmitAnswer(question_id=question.question_id,
                                                               choice_index=q["correct_index"])))
        result = wait_for(p, "answer_result")
        assert result.correct and result.points_earned >= 500
        ended = wait_for(h, "question_ended")
        if q.get("type") == "FILL_BLANK":
            assert ended.correct_answer == "Protobuf / Protocol Buffers", ended.correct_answer
        else:
            assert ended.correct_index == q["correct_index"]
        print(f"   question {number} OK : +{result.points_earned} pts, classement = "
              f"{[(e.rank, e.username, e.score) for e in ended.leaderboard.entries]}")
        h.next_question()

    final = wait_for(h, "game_finished").final_leaderboard
    assert final.entries[0].username == f"joueur-{suffix}" and final.entries[0].score >= 3500
    print(f"4. Fin de partie OK : {final.entries[0].username} = {final.entries[0].score} pts")

    host.close()
    player.close()
    print("\nTous les tests passent")


if __name__ == "__main__":
    main()
