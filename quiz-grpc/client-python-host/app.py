"""Client animateur QuizLive (Tkinter).

Écrans :  Connexion  ->  Préparation du quiz  ->  Salle d'attente  ->  Partie  ->  Classement final

Principe important : l'interface (thread principal) ne bloque jamais sur le réseau pendant la partie.
Le flux gRPC `Play` tourne dans un thread (voir GameSession) qui dépose les événements dans une file ;
l'interface vide cette file toutes les 100 ms (méthode poll_events).
"""
import json
import math
import time
import tkinter as tk
from tkinter import filedialog, messagebox, ttk
from tkinter import font as tkfont

import grpc

from host_client import QuizHostClient, pb

POLL_MS = 100   # fréquence de lecture des événements du serveur
TICK_MS = 200   # fréquence de rafraîchissement du chrono
LETTERS = "ABCD"
TYPE_QCM = "QCM (2 à 4 choix)"
TYPE_TF = "Vrai / Faux"
TYPE_FILL = "Réponse libre (compléter le vide)"
COLOR_OK, COLOR_KO, COLOR_NEUTRAL = "#D9F3E6", "#FFE2E6", "#F1EEFF"


class App(tk.Tk):
    def __init__(self):
        super().__init__()
        self.title("QuizLive - Animateur")
        self.geometry("860x700")
        self.minsize(760, 620)
        self.configure(background="#F5F3FF")
        self.configure_styles()

        base = tkfont.nametofont("TkDefaultFont")
        self.f_title = base.copy(); self.f_title.configure(size=22, weight="bold")
        self.f_h2 = base.copy(); self.f_h2.configure(size=13, weight="bold")
        self.f_code = base.copy(); self.f_code.configure(size=54, weight="bold")
        self.f_question = base.copy(); self.f_question.configure(size=15, weight="bold")
        self.f_choice = base.copy(); self.f_choice.configure(size=12)

        self.client = None
        self.session = None
        self.state = "LOGIN"         # LOGIN | BUILDER | LOBBY | QUESTION | RESULTS | FINISHED
        self.questions = []          # questions en cours de saisie (dicts)
        self.players = []            # pseudos présents dans la salle
        self.room_code = ""
        self.q_number = self.q_total = 0
        self.current_choices = []
        self.deadline = None         # échéance locale (time.monotonic)
        self.stream_lost = False
        self.is_fill = False         # la question en cours est-elle une réponse libre ?
        self.exam_mode = False
        self.status_var = tk.StringVar()

        self.container = ttk.Frame(self, padding=20, style="App.TFrame")
        self.container.pack(fill="both", expand=True)
        self.protocol("WM_DELETE_WINDOW", self.on_close)
        self.show_login()
        self.after(POLL_MS, self.poll_events)
        self.after(TICK_MS, self.tick)

    def configure_styles(self):
        style = ttk.Style(self)
        if "clam" in style.theme_names():
            style.theme_use("clam")

        style.configure("App.TFrame", background="#F5F3FF")
        style.configure("TFrame", background="#F5F3FF")
        style.configure("TLabel", background="#F5F3FF", foreground="#342B64")
        style.configure("TButton", background="#EAE6FB", foreground="#40347F",
                        borderwidth=0, padding=(12, 8), font=("Segoe UI", 10, "bold"))
        style.map("TButton", background=[("active", "#DCD5FA"), ("disabled", "#EAE6FB")],
                  foreground=[("disabled", "#9B96B4")])
        style.configure("Accent.TButton", background="#6957D9", foreground="white",
                        borderwidth=0, padding=(14, 9), font=("Segoe UI", 10, "bold"))
        style.map("Accent.TButton", background=[("active", "#5644C5"), ("disabled", "#BEB5EE")],
                  foreground=[("disabled", "white")])
        style.configure("TEntry", fieldbackground="white", foreground="#302A55",
                        bordercolor="#DED9F8", padding=7)
        style.configure("TCombobox", fieldbackground="white", foreground="#302A55",
                        background="white", bordercolor="#DED9F8", padding=5)
        style.map("TCombobox", fieldbackground=[("readonly", "white")])
        style.configure("TSpinbox", fieldbackground="white", foreground="#302A55",
                        bordercolor="#DED9F8", padding=5)
        style.configure("TCheckbutton", background="#F5F3FF", foreground="#40347F")
        style.configure("TLabelframe", background="#FFFFFF", bordercolor="#E6E1FA", padding=10)
        style.configure("TLabelframe.Label", background="#FFFFFF", foreground="#6957D9",
                        font=("Segoe UI", 10, "bold"))
        style.configure("Treeview", background="white", fieldbackground="white",
                        foreground="#342B64", rowheight=32, bordercolor="#E6E1FA")
        style.configure("Treeview.Heading", background="#EEEAFE", foreground="#40347F",
                        font=("Segoe UI", 10, "bold"), padding=7)
        style.map("Treeview", background=[("selected", "#DCD5FA")],
                  foreground=[("selected", "#302A55")])

    # ------------------------------------------------------------------ utilitaires
    def clear(self):
        for child in self.container.winfo_children():
            child.destroy()

    def popup(self, kind, title, message):
        # Planifié (et non appelé directement) pour ne pas bloquer poll_events pendant la fenêtre modale
        show = {"error": messagebox.showerror, "warning": messagebox.showwarning, "info": messagebox.showinfo}[kind]
        self.after(0, lambda: show(title, message))

    @staticmethod
    def rpc_message(err):
        return f"{err.code().name}\n{err.details()}"

    def status_label(self, parent):
        ttk.Label(parent, textvariable=self.status_var, foreground="#555").pack(anchor="w", pady=(8, 0))

    # ------------------------------------------------------------------ écran 1 : connexion
    def show_login(self):
        self.clear()
        self.state = "LOGIN"
        c = self.container
        ttk.Label(c, text="QuizLive - Animateur", font=self.f_title,
                  foreground="#6957D9").pack(pady=(50, 6))
        ttk.Label(c, text="Connecte-toi au serveur gRPC pour créer et animer un quiz").pack(pady=(0, 24))

        form = ttk.Frame(c)
        form.pack()
        self.address_var = tk.StringVar(value="localhost:50051")
        self.user_var = tk.StringVar()
        self.pass_var = tk.StringVar()
        for row, (label, var, show) in enumerate([("Serveur", self.address_var, ""),
                                                  ("Pseudo", self.user_var, ""),
                                                  ("Mot de passe", self.pass_var, "*")]):
            ttk.Label(form, text=label).grid(row=row, column=0, sticky="w", pady=5, padx=(0, 12))
            ttk.Entry(form, textvariable=var, show=show, width=32).grid(row=row, column=1, pady=5)

        buttons = ttk.Frame(c)
        buttons.pack(pady=20)
        ttk.Button(buttons, text="Se connecter", style="Accent.TButton",
                   command=lambda: self.authenticate(register=False)).pack(side="left", padx=6)
        ttk.Button(buttons, text="Créer un compte", command=lambda: self.authenticate(register=True)).pack(side="left", padx=6)
        self.status_label(c)

    def authenticate(self, register):
        try:
            if self.client:
                self.client.close()
            self.client = QuizHostClient(self.address_var.get().strip())
            action = self.client.register if register else self.client.login
            action(self.user_var.get().strip(), self.pass_var.get())
        except grpc.RpcError as err:
            messagebox.showerror("Erreur gRPC", self.rpc_message(err))
            return
        self.status_var.set("")
        self.show_builder()

    # ------------------------------------------------------------------ écran 2 : préparation du quiz
    def show_builder(self):
        self.clear()
        self.state = "BUILDER"
        c = self.container
        ttk.Label(c, text=f"Préparer un quiz  (connecté : {self.client.username})", font=self.f_h2).pack(anchor="w")

        top = ttk.Frame(c)
        top.pack(fill="x", pady=(10, 0))
        ttk.Label(top, text="Titre du quiz").pack(side="left")
        self.title_var = tk.StringVar(value="Mon quiz")
        ttk.Entry(top, textvariable=self.title_var).pack(side="left", fill="x", expand=True, padx=8)

        form = ttk.LabelFrame(c, text="Nouvelle question", padding=10)
        form.pack(fill="x", pady=10)
        form.columnconfigure(1, weight=1)
        self.type_var = tk.StringVar(value=TYPE_QCM)
        self.q_text = tk.StringVar()
        self.choice_vars = [tk.StringVar() for _ in range(4)]
        self.accepted_var = tk.StringVar()

        ttk.Label(form, text="Type").grid(row=0, column=0, sticky="w", padx=(0, 10))
        type_box = ttk.Combobox(form, textvariable=self.type_var, values=[TYPE_QCM, TYPE_TF, TYPE_FILL],
                                state="readonly", width=34)
        type_box.grid(row=0, column=1, sticky="w", pady=2)
        type_box.bind("<<ComboboxSelected>>", lambda _event: self.update_form_for_type())

        ttk.Label(form, text="Question").grid(row=1, column=0, sticky="w", padx=(0, 10))
        ttk.Entry(form, textvariable=self.q_text).grid(row=1, column=1, sticky="ew", pady=2)

        self.choice_widgets = []   # lignes "Choix A..D" : visibles seulement pour un QCM
        for i, var in enumerate(self.choice_vars):
            label = ttk.Label(form, text=f"Choix {LETTERS[i]}")
            entry = ttk.Entry(form, textvariable=var)
            label.grid(row=2 + i, column=0, sticky="w", padx=(0, 10))
            entry.grid(row=2 + i, column=1, sticky="ew", pady=2)
            self.choice_widgets += [label, entry]

        self.accepted_label = ttk.Label(form, text="Réponses acceptées\n(séparées par ;)")
        self.accepted_entry = ttk.Entry(form, textvariable=self.accepted_var)
        self.accepted_label.grid(row=6, column=0, sticky="w", padx=(0, 10))
        self.accepted_entry.grid(row=6, column=1, sticky="ew", pady=2)

        opts = ttk.Frame(form)
        opts.grid(row=7, column=0, columnspan=2, sticky="w", pady=(8, 0))
        self.correct_var = tk.StringVar(value="A")
        self.time_var = tk.StringVar(value="20")
        self.points_var = tk.StringVar(value="1000")
        self.correct_label = ttk.Label(opts, text="Bonne réponse")
        self.correct_box = ttk.Combobox(opts, textvariable=self.correct_var, values=list(LETTERS), width=6, state="readonly")
        self.correct_label.grid(row=0, column=0)
        self.correct_box.grid(row=0, column=1, padx=(4, 16))
        ttk.Label(opts, text="Temps (s)").grid(row=0, column=2)
        ttk.Spinbox(opts, from_=5, to=120, textvariable=self.time_var, width=5).grid(row=0, column=3, padx=(4, 16))
        ttk.Label(opts, text="Points").grid(row=0, column=4)
        ttk.Spinbox(opts, from_=100, to=5000, increment=100, textvariable=self.points_var, width=6).grid(row=0, column=5, padx=(4, 16))
        ttk.Button(opts, text="Ajouter la question", style="Accent.TButton",
                   command=self.add_question).grid(row=0, column=6)
        self.update_form_for_type()

        self.count_var = tk.StringVar()
        ttk.Label(c, textvariable=self.count_var, font=self.f_h2).pack(anchor="w")
        listframe = ttk.Frame(c)
        listframe.pack(fill="both", expand=True, pady=6)
        self.listbox = tk.Listbox(listframe, height=6, activestyle="none")
        self.listbox.config(bg="white", fg="#342B64", selectbackground="#DCD5FA",
                            selectforeground="#302A55", highlightbackground="#E6E1FA",
                            relief="flat", borderwidth=0, font=("Segoe UI", 10))
        scroll = ttk.Scrollbar(listframe, command=self.listbox.yview)
        self.listbox.config(yscrollcommand=scroll.set)
        self.listbox.pack(side="left", fill="both", expand=True)
        scroll.pack(side="left", fill="y")

        bar = ttk.Frame(c)
        bar.pack(fill="x", pady=(6, 0))
        ttk.Button(bar, text="Importer un fichier JSON...", command=self.import_json).pack(side="left")
        ttk.Button(bar, text="Supprimer la sélection", command=self.delete_selected).pack(side="left", padx=8)
        self.exam_var = tk.BooleanVar(value=False)
        ttk.Checkbutton(bar, text="Mode examen (fenêtre des joueurs verrouillée)", variable=self.exam_var).pack(side="left", padx=8)
        ttk.Button(bar, text="Créer la salle  \u25B6", style="Accent.TButton",
                   command=self.create_room).pack(side="right")
        self.status_label(c)
        self.refresh_questions()

    @staticmethod
    def kind_label(q):
        if q.get("type") == "FILL_BLANK":
            return "Texte"
        if q.get("choices") == ["Vrai", "Faux"]:
            return "Vrai/Faux"
        return "QCM"

    def refresh_questions(self):
        self.listbox.delete(0, "end")
        for i, q in enumerate(self.questions, start=1):
            self.listbox.insert("end", f"{i}. [{self.kind_label(q)}] {q['text']}   ({q['time_limit_seconds']} s)")
        self.count_var.set(f"Questions du quiz : {len(self.questions)}")

    def update_form_for_type(self):
        """Affiche seulement les champs utiles au type de question choisi."""
        kind = self.type_var.get()
        for widget in self.choice_widgets:
            (widget.grid if kind == TYPE_QCM else widget.grid_remove)()
        if kind == TYPE_FILL:
            self.accepted_label.grid()
            self.accepted_entry.grid()
            self.correct_label.grid_remove()
            self.correct_box.grid_remove()
        else:
            self.accepted_label.grid_remove()
            self.accepted_entry.grid_remove()
            self.correct_label.grid()
            self.correct_box.grid()
            values = ["Vrai", "Faux"] if kind == TYPE_TF else list(LETTERS)
            self.correct_box.config(values=values)
            self.correct_var.set(values[0])

    def add_question(self):
        kind = self.type_var.get()
        text = self.q_text.get().strip()
        if not text:
            messagebox.showwarning("Question incomplète", "Saisis le texte de la question.")
            return
        try:
            seconds, points = int(self.time_var.get()), int(self.points_var.get())
        except ValueError:
            messagebox.showwarning("Valeurs invalides", "Le temps et les points doivent être des nombres entiers.")
            return
        question = {"text": text, "time_limit_seconds": seconds, "points": points}

        if kind == TYPE_FILL:
            accepted = [a.strip() for a in self.accepted_var.get().split(";") if a.strip()]
            if not accepted:
                messagebox.showwarning("Question incomplète", "Saisis au moins une réponse acceptée.")
                return
            question.update(type="FILL_BLANK", choices=[], correct_index=0, accepted_answers=accepted)
        elif kind == TYPE_TF:
            question.update(type="MULTIPLE_CHOICE", choices=["Vrai", "Faux"],
                            correct_index=0 if self.correct_var.get() == "Vrai" else 1)
        else:
            filled = [(i, v.get().strip()) for i, v in enumerate(self.choice_vars) if v.get().strip()]
            correct_letter = LETTERS.index(self.correct_var.get())
            positions = [i for i, _ in filled]
            if len(filled) < 2:
                messagebox.showwarning("Question incomplète", "Saisis au moins 2 choix.")
                return
            if correct_letter not in positions:
                messagebox.showwarning("Bonne réponse", "La bonne réponse doit correspondre à un choix rempli.")
                return
            question.update(type="MULTIPLE_CHOICE", choices=[t for _, t in filled],
                            correct_index=positions.index(correct_letter))  # index dans la liste filtrée

        self.questions.append(question)
        self.q_text.set("")
        self.accepted_var.set("")
        for v in self.choice_vars:
            v.set("")
        self.refresh_questions()

    def import_json(self):
        path = filedialog.askopenfilename(title="Fichier de questions", filetypes=[("JSON", "*.json")])
        if path:
            self.load_questions_file(path)

    def load_questions_file(self, path):
        try:
            with open(path, encoding="utf-8") as f:
                data = json.load(f)
            for q in data:
                assert q["text"]
                if q.get("type") == "FILL_BLANK":
                    assert any(str(a).strip() for a in q["accepted_answers"])
                else:
                    assert len(q["choices"]) >= 2 and 0 <= q["correct_index"] < len(q["choices"])
        except (OSError, ValueError, KeyError, TypeError, AssertionError) as err:
            messagebox.showerror("Fichier invalide", f"Impossible de lire les questions : {err}")
            return
        self.questions.extend(data)
        self.refresh_questions()

    def delete_selected(self):
        for index in reversed(self.listbox.curselection()):
            del self.questions[index]
        self.refresh_questions()

    def create_room(self):
        title = self.title_var.get().strip()
        if not title or not self.questions:
            messagebox.showwarning("Quiz incomplet", "Donne un titre au quiz et ajoute au moins une question.")
            return
        try:
            quiz = self.client.create_quiz(title)                                # unary
            summary = self.client.import_questions(quiz.id, self.questions)      # client streaming
            if summary.imported == 0:
                raise RuntimeError("Aucune question n'a été acceptée : " + "; ".join(summary.errors))
            room = self.client.create_room(quiz.id, exam_mode=self.exam_var.get())  # unary
            self.stream_lost = False
            self.session = self.client.open_game(room.room_code)                 # bidirectional streaming
        except grpc.RpcError as err:
            messagebox.showerror("Erreur gRPC", self.rpc_message(err))
            return
        except RuntimeError as err:
            messagebox.showerror("Import refusé", str(err))
            return
        if summary.rejected:
            messagebox.showwarning("Import partiel", f"{summary.rejected} question(s) rejetée(s) :\n" + "\n".join(summary.errors))
        self.room_code = room.room_code
        self.exam_mode = room.exam_mode
        self.players = []
        self.show_lobby()

    # ------------------------------------------------------------------ écran 3 : salle d'attente
    def show_lobby(self):
        self.clear()
        self.state = "LOBBY"
        c = self.container
        ttk.Label(c, text="Code de la salle", font=self.f_h2).pack(pady=(20, 0))
        ttk.Label(c, text=self.room_code, font=self.f_code).pack()
        ttk.Label(c, text="Les joueurs saisissent ce code dans leur application").pack(pady=(0, 4 if self.exam_mode else 16))
        if self.exam_mode:
            ttk.Label(c, text="Mode examen activé : les joueurs ne pourront pas quitter avant la fin de la partie",
                      foreground="#a33").pack(pady=(0, 12))
        self.players_title = tk.StringVar()
        ttk.Label(c, textvariable=self.players_title, font=self.f_h2).pack(anchor="w")
        self.players_box = tk.Listbox(c, height=8, activestyle="none")
        self.players_box.config(bg="white", fg="#342B64", selectbackground="#DCD5FA",
                                selectforeground="#302A55", highlightbackground="#E6E1FA",
                                relief="flat", borderwidth=0, font=("Segoe UI", 11))
        self.players_box.pack(fill="both", expand=True, pady=6)
        self.start_btn = ttk.Button(c, text="Démarrer la partie  \u25B6", style="Accent.TButton",
                                    command=self.start_game)
        self.start_btn.pack(pady=10)
        self.status_label(c)
        self.update_lobby()

    def update_lobby(self):
        self.players_box.delete(0, "end")
        for name in self.players:
            self.players_box.insert("end", name)
        self.players_title.set(f"Joueurs connectés : {len(self.players)}")
        self.start_btn.config(state="normal" if self.players else "disabled")

    def start_game(self):
        self.start_btn.config(state="disabled")
        self.status_var.set("Démarrage de la partie...")
        self.session.start_game()

    # ------------------------------------------------------------------ écran 4 : partie
    def show_game(self):
        self.clear()
        c = self.container
        self.header_var = tk.StringVar()
        self.timer_var = tk.StringVar()
        self.question_var = tk.StringVar()
        head = ttk.Frame(c)
        head.pack(fill="x")
        ttk.Label(head, textvariable=self.header_var, font=self.f_h2).pack(side="left")
        ttk.Label(head, textvariable=self.timer_var, font=self.f_h2).pack(side="right")
        ttk.Label(c, textvariable=self.question_var, font=self.f_question, wraplength=780, justify="left").pack(anchor="w", pady=14)

        # Les 4 choix vivent dans leur propre cadre : on peut les masquer / réafficher dans l'ordre
        self.choices_frame = ttk.Frame(c)
        self.choices_frame.pack(fill="x")
        self.choice_labels = [tk.Label(self.choices_frame, text="", anchor="w", padx=12, pady=8,
                                       bg=COLOR_NEUTRAL, font=self.f_choice) for _ in range(4)]
        # Question à réponse libre : un seul libellé à la place des 4 choix
        self.free_label = tk.Label(self.choices_frame, text="", anchor="w", padx=12, pady=8, bg=COLOR_NEUTRAL,
                                   font=self.f_choice, wraplength=760, justify="left")

        ttk.Label(c, text="Classement", font=self.f_h2).pack(anchor="w", pady=(14, 2))
        self.board = ttk.Treeview(c, columns=("rank", "name", "score"), show="headings", height=6)
        for col, title, width in (("rank", "Rang", 70), ("name", "Joueur", 380), ("score", "Score", 120)):
            self.board.heading(col, text=title)
            self.board.column(col, width=width, anchor="w")
        self.board.pack(fill="both", expand=True)

        self.next_btn = ttk.Button(c, text="", command=self.next_clicked, state="disabled")
        self.next_btn.pack(pady=10)
        self.status_label(c)

    def on_question(self, q):
        self.state = "QUESTION"
        self.q_number, self.q_total = q.number, q.total
        self.current_choices = list(q.choices)
        # On compte à rebours depuis la réception : pas de dépendance à l'horloge du serveur
        self.deadline = time.monotonic() + q.time_limit_seconds
        self.header_var.set(f"Question {q.number} / {q.total}")
        self.question_var.set(q.text)
        self.is_fill = q.type == pb.FILL_BLANK
        for label in self.choice_labels:
            label.pack_forget()
        self.free_label.pack_forget()
        if self.is_fill:
            self.free_label.config(text="Question à réponse libre : les joueurs saisissent leur réponse...", bg=COLOR_NEUTRAL)
            self.free_label.pack(fill="x", pady=3)
        else:
            for i, choice in enumerate(q.choices):
                self.choice_labels[i].config(text=f"{LETTERS[i]}.  {choice}", bg=COLOR_NEUTRAL)
                self.choice_labels[i].pack(fill="x", pady=3)
        self.board.delete(*self.board.get_children())
        self.next_btn.config(text="En attente des réponses...", state="disabled")
        self.status_var.set("Les joueurs répondent...")

    def on_question_ended(self, ended):
        self.state = "RESULTS"
        self.deadline = None
        self.timer_var.set("Terminé")
        if self.is_fill:
            self.free_label.config(text=f"Bonne réponse : {ended.correct_answer}", bg=COLOR_OK)
        for i, label in enumerate(self.choice_labels):
            if i >= len(self.current_choices):
                continue
            count = ended.answers_per_choice[i] if i < len(ended.answers_per_choice) else 0
            label.config(text=f"{LETTERS[i]}.  {self.current_choices[i]}      ({count} réponse{'s' if count > 1 else ''})",
                         bg=COLOR_OK if i == ended.correct_index else COLOR_KO)
        self.fill_leaderboard(ended.leaderboard)
        last = self.q_number >= self.q_total
        self.next_btn.config(text="Afficher le classement final  \u25B6" if last else "Question suivante  \u25B6", state="normal")
        self.status_var.set("")

    def on_game_finished(self, finished):
        self.state = "FINISHED"
        self.header_var.set("Partie terminée")
        self.timer_var.set("")
        self.question_var.set("Classement final")
        for label in self.choice_labels:
            label.pack_forget()
        self.free_label.pack_forget()
        self.fill_leaderboard(finished.final_leaderboard)
        self.next_btn.config(text="Nouvelle partie", command=self.new_game, state="normal")
        self.status_var.set("")

    def fill_leaderboard(self, leaderboard):
        self.board.delete(*self.board.get_children())
        for e in leaderboard.entries:
            self.board.insert("", "end", values=(e.rank, e.username, e.score))

    def next_clicked(self):
        self.next_btn.config(state="disabled")
        self.session.next_question()

    def new_game(self):
        self.close_session()
        self.questions = []
        self.show_builder()

    # ------------------------------------------------------------------ événements du serveur
    def poll_events(self):
        if self.session:
            while True:
                try:
                    event = self.session.events.get_nowait()
                except Exception:
                    break
                self.handle_event(event)
        self.after(POLL_MS, self.poll_events)

    def handle_event(self, event):
        if isinstance(event, grpc.RpcError):
            self.on_stream_lost(f"{event.code().name} : {event.details()}")
            return
        if event is None:                      # le serveur a fermé le flux
            if self.state in ("LOBBY", "QUESTION", "RESULTS"):
                self.on_stream_lost("le serveur a fermé la connexion")
            return

        kind = event.WhichOneof("event")       # nom du champ du oneof : 'question', 'player_joined', ...
        data = getattr(event, kind)
        if kind == "player_joined":
            if data.username not in self.players:
                self.players.append(data.username)
            if self.state == "LOBBY":
                self.update_lobby()
        elif kind == "player_left":
            if data.username in self.players and self.state == "LOBBY":
                self.players.remove(data.username)
                self.update_lobby()
            elif self.state != "LOBBY":
                self.status_var.set(f"{data.username} a quitté la partie")
        elif kind == "game_started":
            self.q_total = data.total_questions
            self.show_game()
        elif kind == "question":
            self.on_question(data)
        elif kind == "question_ended":
            self.on_question_ended(data)
        elif kind == "game_finished":
            self.on_game_finished(data)
        elif kind == "error":
            self.status_var.set(f"{data.code} : {data.message}")
            if self.state == "LOBBY":
                self.update_lobby()

    def on_stream_lost(self, reason):
        if self.stream_lost:
            return
        self.stream_lost = True
        self.popup("warning", "Connexion perdue", f"Le flux avec le serveur est interrompu :\n{reason}")
        self.close_session()
        self.show_builder()

    def tick(self):
        if self.state == "QUESTION" and self.deadline is not None:
            remaining = max(0, math.ceil(self.deadline - time.monotonic()))
            self.timer_var.set(f"Temps restant : {remaining} s")
        self.after(TICK_MS, self.tick)

    # ------------------------------------------------------------------ fermeture
    def close_session(self):
        if self.session:
            self.session.close()
            self.session = None

    def on_close(self):
        self.close_session()
        if self.client:
            self.client.close()
        self.destroy()


if __name__ == "__main__":
    App().mainloop()
