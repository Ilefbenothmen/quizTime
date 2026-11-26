using System.Collections.ObjectModel;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Threading;
using Grpc.Core;
using Quiz.V1;

namespace QuizPlayer;

public partial class MainWindow : Window
{
    private enum Phase { Login, Join, Lobby, Question, Results, Finished }

    private static readonly string[] Letters = { "A", "B", "C", "D" };
    private static readonly Brush Green = Hex("#C8F0C8");
    private static readonly Brush Red = Hex("#F6C8C8");
    private static readonly Brush Grey = Hex("#E8E8E8");
    private static readonly Brush Blue = Hex("#CFE0FF");

    private static Brush Hex(string color) => (Brush)new BrushConverter().ConvertFromString(color)!;

    private readonly Button[] _choiceButtons;
    private readonly ObservableCollection<string> _players = new();
    private readonly DispatcherTimer _timer = new() { Interval = TimeSpan.FromMilliseconds(200) };

    private GameClient? _client;
    private GameSession? _session;
    private Phase _phase = Phase.Login;
    private string _questionId = "";
    private string[] _choices = Array.Empty<string>();
    private int _chosen = -1;
    private bool _answered;
    private DateTime _deadline;
    private int _totalSeconds = 1;
    private string? _lastServerError;
    private bool _isFill;             // la question en cours est-elle à réponse libre ?
    private bool _locked;             // mode examen : fenêtre verrouillée
    private int _focusLosses;
    private bool _focusLossPending;
    private string _selectedAvatar = "🐱";

    public MainWindow()
    {
        InitializeComponent();

        _choiceButtons = new[] { ChoiceA, ChoiceB, ChoiceC, ChoiceD };
        for (int i = 0; i < _choiceButtons.Length; i++)
            _choiceButtons[i].Tag = i;               // l'index du choix, relu dans OnChoice

        LobbyPlayers.ItemsSource = _players;
        _timer.Tick += OnTick;
        _timer.Start();
        Application.Current.SessionEnding += (_, _) => _locked = false;   // ne jamais empêcher l'arrêt de Windows
        ShowView(RoleView);
    }

    // ------------------------------------------------------------------ utilitaires
    private void ShowView(UIElement view)
    {
        foreach (UIElement v in new UIElement[] { RoleView, LoginView, JoinView, LobbyView, GameView, FinalView })
            v.Visibility = v == view ? Visibility.Visible : Visibility.Collapsed;
    }

    private void OnSelectPlayer(object sender, RoutedEventArgs e)
    {
        StatusText.Text = "";
        ShowView(LoginView);
        UserBox.Focus();
    }

    private void OnSelectHost(object sender, RoutedEventArgs e)
    {
        string? hostDirectory = FindHostDirectory();
        if (hostDirectory is null)
        {
            MessageBox.Show(this, "Le dossier client-python-host avec app.py est introuvable.",
                            "Client animateur introuvable", MessageBoxButton.OK, MessageBoxImage.Warning);
            return;
        }

        var launchers = new (string Executable, string[] Arguments)[]
        {
            ("pyw", new[] { "-3", "app.py" }),
            ("pythonw", new[] { "app.py" }),
            ("py", new[] { "-3", "app.py" }),
            ("python", new[] { "app.py" })
        };

        Win32Exception? lastError = null;
        foreach ((string executable, string[] arguments) in launchers)
        {
            var startInfo = new ProcessStartInfo
            {
                FileName = executable,
                WorkingDirectory = hostDirectory,
                UseShellExecute = false
            };
            foreach (string argument in arguments)
                startInfo.ArgumentList.Add(argument);

            try
            {
                Process? process = Process.Start(startInfo);
                if (process is null)
                {
                    MessageBox.Show(this, "Windows n'a pas pu démarrer le client animateur.",
                                    "Échec du lancement", MessageBoxButton.OK, MessageBoxImage.Warning);
                    return;
                }

                Close();
                return;
            }
            catch (Win32Exception ex)
            {
                lastError = ex;
            }
        }

        MessageBox.Show(this,
                        $"Impossible de démarrer le client animateur. Installe Python 3 et les dépendances de client-python-host, puis réessaie.\n\n{lastError?.Message}",
                        "Python introuvable", MessageBoxButton.OK, MessageBoxImage.Warning);
    }

    private static string? FindHostDirectory()
    {
        DirectoryInfo? directory = new(AppContext.BaseDirectory);
        while (directory is not null)
        {
            string candidate = Path.Combine(directory.FullName, "client-python-host");
            if (File.Exists(Path.Combine(candidate, "app.py")))
                return candidate;

            directory = directory.Parent;
        }

        return null;
    }

    private void ShowRpcError(RpcException ex)
        => MessageBox.Show(this, $"{ex.StatusCode}\n{ex.Status.Detail}", "Erreur gRPC",
                           MessageBoxButton.OK, MessageBoxImage.Warning);

    private void OnAvatarSelected(object sender, RoutedEventArgs e)
    {
        if (sender is RadioButton { Tag: string avatar })
            _selectedAvatar = avatar;
    }

    // ------------------------------------------------------------------ écran 1 : connexion
    private async void OnLogin(object sender, RoutedEventArgs e) => await AuthenticateAsync(register: false);

    private async void OnRegister(object sender, RoutedEventArgs e) => await AuthenticateAsync(register: true);

    private async Task AuthenticateAsync(bool register)
    {
        try
        {
            _client?.Dispose();
            _client = new GameClient(ServerBox.Text.Trim());
            await _client.LoginAsync(UserBox.Text.Trim(), PasswordBox.Password, register);

            StatusText.Text = $"Connecté en tant que {_client.Username}";
            _phase = Phase.Join;
            ShowView(JoinView);
            CodeBox.Focus();
        }
        catch (RpcException ex)
        {
            ShowRpcError(ex);
        }
    }

    // ------------------------------------------------------------------ écran 2 : rejoindre une salle
    private async void OnJoin(object sender, RoutedEventArgs e)
    {
        string code = CodeBox.Text.Trim().ToUpperInvariant();
        if (code.Length != 4)
        {
            MessageBox.Show(this, "Le code de la salle fait 4 caractères.", "Code invalide",
                            MessageBoxButton.OK, MessageBoxImage.Information);
            return;
        }

        try
        {
            Room room = await _client!.JoinRoomAsync(code);          // unary : la salle existe-t-elle ?

            _players.Clear();
            foreach (string name in room.Players) _players.Add(name); // joueurs déjà présents
            _lastServerError = null;

            _session = _client.OpenGame(room.RoomCode);               // bidirectional streaming
            _session.EventReceived += OnGameEvent;
            _session.Disconnected += OnDisconnected;

            RoomText.Text = $"Salle {room.RoomCode}";
            StatusText.Text = room.ExamMode ? "Mode examen : la fenêtre sera verrouillée pendant la partie." : "";
            _phase = Phase.Lobby;
            ShowView(LobbyView);
        }
        catch (RpcException ex)
        {
            ShowRpcError(ex);
        }
    }

    // ------------------------------------------------------------------ événements du serveur
    private void OnGameEvent(GameEvent ev)
    {
        // ev.EventCase = quel champ du "oneof event" du .proto est renseigné
        switch (ev.EventCase)
        {
            case GameEvent.EventOneofCase.PlayerJoined:
                if (!_players.Contains(ev.PlayerJoined.Username)) _players.Add(ev.PlayerJoined.Username);
                break;

            case GameEvent.EventOneofCase.PlayerLeft:
                if (_phase == Phase.Lobby) _players.Remove(ev.PlayerLeft.Username);
                else StatusText.Text = $"{ev.PlayerLeft.Username} a quitté la partie";
                break;

            case GameEvent.EventOneofCase.GameStarted:
                StatusText.Text = "";
                ShowView(GameView);
                if (ev.GameStarted.ExamMode) EnterLock();
                break;

            case GameEvent.EventOneofCase.Question:
                OnQuestion(ev.Question);
                break;

            case GameEvent.EventOneofCase.AnswerResult:
                OnAnswerResult(ev.AnswerResult);
                break;

            case GameEvent.EventOneofCase.QuestionEnded:
                OnQuestionEnded(ev.QuestionEnded);
                break;

            case GameEvent.EventOneofCase.GameFinished:
                OnGameFinished(ev.GameFinished);
                break;

            case GameEvent.EventOneofCase.Error:
                _lastServerError = ev.Error.Message;
                StatusText.Text = $"{ev.Error.Code} : {ev.Error.Message}";
                break;
        }
    }

    private void OnQuestion(PublicQuestion q)
    {
        _phase = Phase.Question;
        _answered = false;
        _chosen = -1;
        _questionId = q.QuestionId;
        _choices = q.Choices.ToArray();

        // Chrono local calculé à la réception : pas de dépendance à l'horloge du serveur
        _totalSeconds = Math.Max(1, q.TimeLimitSeconds);
        _deadline = DateTime.UtcNow.AddSeconds(_totalSeconds);

        HeaderText.Text = $"Question {q.Number} / {q.Total}";
        QuestionText.Text = q.Text;
        FeedbackText.Text = "";
        Board.Items.Clear();

        _isFill = q.Type == QuestionType.FillBlank;

        for (int i = 0; i < _choiceButtons.Length; i++)
        {
            Button button = _choiceButtons[i];
            if (!_isFill && i < _choices.Length)
            {
                button.Content = $"{Letters[i]}.  {_choices[i]}";
                button.Background = Brushes.White;
                button.IsEnabled = true;
                button.Visibility = Visibility.Visible;
            }
            else
            {
                button.Visibility = Visibility.Collapsed;
            }
        }

        // Réponse libre : champ de saisie à la place des boutons
        FillPanel.Visibility = _isFill ? Visibility.Visible : Visibility.Collapsed;
        CorrectText.Visibility = Visibility.Collapsed;
        if (_isFill)
        {
            AnswerBox.Clear();
            AnswerBox.IsEnabled = true;
            SubmitTextButton.IsEnabled = true;
            AnswerBox.Focus();
        }
    }

    private void OnAnswerKeyDown(object sender, KeyEventArgs e)
    {
        if (e.Key == Key.Enter) OnSubmitText(sender, e);   // Entrée = Valider
    }

    private async void OnSubmitText(object sender, RoutedEventArgs e)
    {
        string text = AnswerBox.Text.Trim();
        if (_phase != Phase.Question || !_isFill || _answered || _session is null || text.Length == 0) return;

        _answered = true;
        AnswerBox.IsEnabled = false;
        SubmitTextButton.IsEnabled = false;
        FeedbackText.Foreground = Brushes.DimGray;
        FeedbackText.Text = "Réponse envoyée, en attente des autres joueurs...";

        try
        {
            await _session.SubmitTextAnswerAsync(_questionId, text);
        }
        catch (Exception ex)
        {
            FeedbackText.Text = $"Envoi impossible : {ex.Message}";
        }
    }

    private async void OnChoice(object sender, RoutedEventArgs e)
    {
        if (_phase != Phase.Question || _answered || _session is null) return;

        _answered = true;
        _chosen = (int)((Button)sender).Tag;
        foreach (Button b in _choiceButtons) b.IsEnabled = false;
        _choiceButtons[_chosen].Background = Blue;     // ma réponse
        FeedbackText.Foreground = Brushes.DimGray;
        FeedbackText.Text = "Réponse envoyée, en attente des autres joueurs...";

        try
        {
            await _session.SubmitAnswerAsync(_questionId, _chosen);
        }
        catch (Exception ex)
        {
            FeedbackText.Text = $"Envoi impossible : {ex.Message}";
        }
    }

    private void OnAnswerResult(AnswerResult result)
    {
        if (result.Correct)
        {
            FeedbackText.Foreground = Brushes.DarkGreen;
            FeedbackText.Text = $"Bonne réponse ! +{result.PointsEarned} pts (total : {result.TotalScore})";
        }
        else
        {
            FeedbackText.Foreground = Brushes.Firebrick;
            FeedbackText.Text = $"Mauvaise réponse. Total : {result.TotalScore} pts";
        }
    }

    private void OnQuestionEnded(QuestionEnded ended)
    {
        _phase = Phase.Results;
        TimerText.Text = "Terminé";
        TimeBar.Value = 0;

        AnswerBox.IsEnabled = false;
        SubmitTextButton.IsEnabled = false;
        if (_isFill)
        {
            CorrectText.Text = $"Bonne réponse : {ended.CorrectAnswer}";
            CorrectText.Visibility = Visibility.Visible;
        }

        for (int i = 0; i < _choices.Length; i++)
        {
            int count = i < ended.AnswersPerChoice.Count ? ended.AnswersPerChoice[i] : 0;
            Button button = _choiceButtons[i];
            button.IsEnabled = false;
            button.Content = $"{Letters[i]}.  {_choices[i]}      ({count})";
            button.Background = i == ended.CorrectIndex ? Green : (i == _chosen ? Red : Grey);
        }

        if (!_answered)
        {
            FeedbackText.Foreground = Brushes.DimGray;
            FeedbackText.Text = "Temps écoulé : pas de réponse.";
        }

        FillBoard(Board, ended.Leaderboard);
    }

    private void OnGameFinished(GameFinished finished)
    {
        _phase = Phase.Finished;
        ExitLock();
        FillBoard(FinalBoard, finished.FinalLeaderboard);
        FinalAvatarText.Text = _selectedAvatar;

        LeaderboardEntry? mine = finished.FinalLeaderboard.Entries.FirstOrDefault(x => x.Username == _client?.Username);
        FinalText.Text = mine is null
            ? "Partie terminée"
            : $"Partie terminée : tu finis n°{mine.Rank} avec {mine.Score} pts";
        ShowView(FinalView);
    }

    private void FillBoard(ItemsControl target, Leaderboard board)
    {
        target.Items.Clear();
        foreach (LeaderboardEntry entry in board.Entries)
        {
            string me = entry.Username == _client?.Username ? "     \u2190 toi" : "";
            target.Items.Add($"{entry.Rank}.  {entry.Username}  \u2014  {entry.Score} pts{me}");
        }
    }

    // ------------------------------------------------------------------ fin de flux / nouvelle partie
    private void OnDisconnected(string reason)
    {
        if (_session is null || _phase == Phase.Finished) return;   // fermeture normale après la fin de partie

        string message = !string.IsNullOrEmpty(reason) ? reason : _lastServerError ?? "Le serveur a fermé la connexion.";
        ResetToJoin();
        MessageBox.Show(this, message, "Déconnecté de la partie", MessageBoxButton.OK, MessageBoxImage.Information);
    }

    private void OnNewGame(object sender, RoutedEventArgs e) => ResetToJoin();

    private void ResetToJoin()
    {
        ExitLock();
        _session?.Dispose();
        _session = null;
        _players.Clear();
        CodeBox.Clear();
        _phase = Phase.Join;
        ShowView(JoinView);
        CodeBox.Focus();
    }

    // ------------------------------------------------------------------ mode examen
    // Verrouille la fenêtre : plein écran sans bouton fermer, toujours au premier plan, fermeture refusée.
    // Déverrouillage : fin de la partie, perte de connexion ou départ de l'animateur.
    // Limites : Windows ne permet pas de bloquer Alt+Tab, la touche Windows ni Ctrl+Alt+Suppr ;
    // on détecte donc la perte de focus et on prévient le joueur.
    private void EnterLock()
    {
        _locked = true;
        WindowStyle = WindowStyle.None;
        ResizeMode = ResizeMode.NoResize;
        WindowState = WindowState.Maximized;
        Topmost = true;
        StatusText.Text = "Mode examen : la fenêtre est verrouillée jusqu'à la fin de la partie.";

        // Le changement de style provoque lui-même une perte de focus : on remet le compteur à zéro ensuite
        Dispatcher.BeginInvoke(DispatcherPriority.ApplicationIdle, new Action(() =>
        {
            _focusLosses = 0;
            _focusLossPending = false;
        }));
    }

    private void ExitLock()
    {
        if (!_locked) return;
        _locked = false;
        Topmost = false;
        WindowState = WindowState.Normal;
        ResizeMode = ResizeMode.CanResize;
        WindowStyle = WindowStyle.SingleBorderWindow;
        StatusText.Text = "";
    }

    protected override void OnClosing(CancelEventArgs e)
    {
        if (_locked)
        {
            e.Cancel = true;   // Alt+F4 et la croix sont refusés pendant la partie
            StatusText.Text = "Mode examen : tu ne peux pas quitter avant la fin de la partie.";
            return;
        }
        base.OnClosing(e);
    }

    protected override void OnDeactivated(EventArgs e)
    {
        base.OnDeactivated(e);
        if (_locked)
        {
            _focusLosses++;
            _focusLossPending = true;
        }
    }

    protected override void OnActivated(EventArgs e)
    {
        base.OnActivated(e);
        if (_locked && _focusLossPending)
        {
            _focusLossPending = false;
            StatusText.Text = $"Attention : tu as quitté la fenêtre du quiz ({_focusLosses} fois).";
        }
    }

    // ------------------------------------------------------------------ chrono
    private void OnTick(object? sender, EventArgs e)
    {
        if (_phase != Phase.Question) return;

        double remaining = Math.Max(0, (_deadline - DateTime.UtcNow).TotalSeconds);
        TimerText.Text = $"{Math.Ceiling(remaining)} s";
        TimeBar.Value = remaining / _totalSeconds * 100;
    }

    // ------------------------------------------------------------------ fermeture de la fenêtre
    protected override void OnClosed(EventArgs e)
    {
        _timer.Stop();
        _session?.Dispose();
        _client?.Dispose();
        base.OnClosed(e);
    }
}
