using Grpc.Core;
using Grpc.Net.Client;
using Quiz.V1;   // namespace défini par "option csharp_namespace" dans quiz.proto

namespace QuizPlayer;

/// <summary>
/// Couche gRPC du client joueur (aucune interface graphique ici).
/// Les classes AuthService.AuthServiceClient, GameService.GameServiceClient, PlayerEvent, GameEvent...
/// sont GÉNÉRÉES automatiquement à la compilation par Grpc.Tools, à partir de quiz.proto.
/// </summary>
public sealed class GameClient : IDisposable
{
    private readonly GrpcChannel _channel;
    private readonly AuthService.AuthServiceClient _auth;
    private readonly GameService.GameServiceClient _game;
    private string? _token;

    public string Username { get; private set; } = "";

    public GameClient(string address)
    {
        if (!address.Contains("://")) address = "http://" + address;   // gRPC sans TLS (développement)
        _channel = GrpcChannel.ForAddress(address);                    // HTTP/2 direct, sans proxy
        _auth = new AuthService.AuthServiceClient(_channel);
        _game = new GameService.GameServiceClient(_channel);
    }

    // Le token JWT voyage dans les metadata de chaque appel (équivalent d'un en-tête HTTP)
    private Metadata AuthHeaders => new() { { "authorization", $"Bearer {_token}" } };

    // Délai maximum d'un appel unary : évite de figer l'interface si le serveur est injoignable
    private static DateTime Deadline => DateTime.UtcNow.AddSeconds(5);

    // ---------- AuthService (unary) ----------
    public async Task LoginAsync(string username, string password, bool register)
    {
        AuthResponse response = register
            ? await _auth.RegisterAsync(new RegisterRequest { Username = username, Password = password }, deadline: Deadline)
            : await _auth.LoginAsync(new LoginRequest { Username = username, Password = password }, deadline: Deadline);

        _token = response.Token;
        Username = response.Username;
    }

    // ---------- GameService ----------
    /// <summary>Unary : vérifie que la salle existe et renvoie ses infos (dont la liste des joueurs).</summary>
    public async Task<Room> JoinRoomAsync(string roomCode)
        => await _game.JoinRoomAsync(new JoinRoomRequest { RoomCode = roomCode }, headers: AuthHeaders, deadline: Deadline);

    /// <summary>Bidirectional streaming : ouvre le flux Play pour toute la partie.</summary>
    public GameSession OpenGame(string roomCode)
        => new(_game.Play(headers: AuthHeaders), roomCode);

    public void Dispose() => _channel.Dispose();
}

/// <summary>
/// Un flux Play ouvert pendant toute la partie (RPC bidirectionnel).
///
/// Point clé en WPF : la boucle de lecture est lancée DEPUIS le thread de l'interface.
/// Après chaque "await", l'exécution reprend sur ce même thread : les événements
/// (EventReceived) peuvent donc modifier directement les contrôles, sans Dispatcher.
/// </summary>
public sealed class GameSession : IDisposable
{
    private readonly AsyncDuplexStreamingCall<PlayerEvent, GameEvent> _call;

    /// <summary>Déclenché pour chaque événement envoyé par le serveur.</summary>
    public event Action<GameEvent>? EventReceived;

    /// <summary>Déclenché quand le flux s'arrête (raison vide = fermeture normale par le serveur).</summary>
    public event Action<string>? Disconnected;

    internal GameSession(AsyncDuplexStreamingCall<PlayerEvent, GameEvent> call, string roomCode)
    {
        _call = call;
        _ = RunAsync(roomCode);   // on lance la boucle sans l'attendre
    }

    private async Task RunAsync(string roomCode)
    {
        try
        {
            // 1er message obligatoire : Join, qui rattache ce flux à la salle
            await _call.RequestStream.WriteAsync(new PlayerEvent { Join = new Join { RoomCode = roomCode } });

            await foreach (GameEvent gameEvent in _call.ResponseStream.ReadAllAsync())
                EventReceived?.Invoke(gameEvent);

            Disconnected?.Invoke("");
        }
        catch (RpcException ex) when (ex.StatusCode == StatusCode.Cancelled)
        {
            // fermeture volontaire (Dispose) : rien à signaler
        }
        catch (RpcException ex)
        {
            Disconnected?.Invoke($"{ex.StatusCode} : {ex.Status.Detail}");
        }
        catch (Exception ex)
        {
            Disconnected?.Invoke($"Erreur : {ex.Message}");
        }
    }

    public Task SubmitAnswerAsync(string questionId, int choiceIndex)
        => _call.RequestStream.WriteAsync(new PlayerEvent
        {
            SubmitAnswer = new SubmitAnswer { QuestionId = questionId, ChoiceIndex = choiceIndex }
        });

    /// <summary>Question à réponse libre (FILL_BLANK) : on envoie le texte saisi.</summary>
    public Task SubmitTextAnswerAsync(string questionId, string text)
        => _call.RequestStream.WriteAsync(new PlayerEvent
        {
            SubmitAnswer = new SubmitAnswer { QuestionId = questionId, TextAnswer = text }
        });

    public void Dispose() => _call.Dispose();   // annule l'appel : le serveur détecte le départ du joueur
}
