using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.DependencyInjection;
using Npgsql;
using NpgsqlTypes;
using ResourceGraph.Arranging.Worker;

namespace ResourceGraph.Arranging.Postgres;

public static class PostgresExtensions
{
    /// <summary>
    /// Saves the worker's runs in PostgreSQL, in tables of its own in the schema "arrange" (made at the first start).
    /// Takes a postgres:// address or an Npgsql connection string. Use a direct connection, not a transaction pooler.
    /// </summary>
    public static ArrangingBuilder SaveInPostgres(this ArrangingBuilder builder, string connection)
    {
        var settings = PostgresRunStore.Settings(connection);
        builder.Services.AddSingleton<IRunStore>(_ => new PostgresRunStore(settings));
        return builder;
    }
}

/// <summary>The runs, their resources and their events in PostgreSQL. One worker per database.</summary>
public sealed class PostgresRunStore : IRunStore, IAsyncDisposable
{
    private const string Schema = """
        create schema if not exists arrange;
        create table if not exists arrange.runs (
          id uuid primary key,
          request_id text not null unique,
          action text not null check (action in ('arrange', 'destroy')),
          name text,
          environment text not null,
          pipeline text not null,
          status text not null check (status in ('queued', 'running', 'ready', 'failed', 'destroyed')),
          created_at timestamptz not null,
          started_at timestamptz,
          ended_at timestamptz,
          request jsonb not null
        );
        create index if not exists runs_newest on arrange.runs (created_at desc);
        create index if not exists runs_unfinished on arrange.runs (created_at) where status in ('queued', 'running');
        create table if not exists arrange.run_resources (
          run_id uuid not null references arrange.runs (id) on delete cascade,
          key text not null,
          position integer not null,
          kind text not null,
          needs jsonb not null,
          name text,
          external_id text,
          set_values jsonb,               -- what the arranger set, never a secret
          started boolean not null,       -- the arranger was called
          status text check (status in ('created', 'deleted', 'failed', 'skipped')),
          error text,
          primary key (run_id, key)
        );
        create table if not exists arrange.run_events (
          run_id uuid not null references arrange.runs (id) on delete cascade,
          seq integer not null,
          ts double precision not null,
          event text not null,
          body jsonb not null,            -- the whole event, format version 2
          primary key (run_id, seq)
        );
        -- Added later, so these also work on a database that is already there.
        alter table arrange.runs add column if not exists destroys uuid references arrange.runs (id) on delete set null;
        create index if not exists runs_destroys on arrange.runs (destroys) where destroys is not null;
        create index if not exists run_resources_external on arrange.run_resources (external_id);
        update arrange.runs d set destroys = made.id from arrange.runs made
          where d.destroys is null and d.action = 'destroy' and made.action = 'arrange' and d.request->'target'->>'runId' = replace(made.id::text, '-', '');
        """;

    /// <summary>Any fixed number: the lock that says a worker uses this database.</summary>
    private const long WorkerLock = 7_238_114_905;

    private readonly NpgsqlDataSource _db;
    private NpgsqlConnection? _owner;

    internal PostgresRunStore(NpgsqlConnectionStringBuilder settings) => _db = NpgsqlDataSource.Create(settings);

    public PostgresRunStore(string connection) : this(Settings(connection)) { }

    /// <summary>Reads a postgres:// address, or takes a connection string as it is. Its errors never quote the value.</summary>
    internal static NpgsqlConnectionStringBuilder Settings(string connection)
    {
        NpgsqlConnectionStringBuilder settings;
        try
        {
            if (Uri.TryCreate(connection, UriKind.Absolute, out var uri) && uri.Scheme is "postgres" or "postgresql")
            {
                var user = uri.UserInfo.Split(':', 2);
                settings = new() { Host = uri.Host, Port = uri.Port > 0 ? uri.Port : 5432, Database = Uri.UnescapeDataString(uri.AbsolutePath.TrimStart('/')), Username = Uri.UnescapeDataString(user[0]) };
                if (user.Length > 1) settings.Password = Uri.UnescapeDataString(user[1]);
                foreach (var part in uri.Query.TrimStart('?').Split('&', StringSplitOptions.RemoveEmptyEntries))
                {
                    var (name, value) = part.Split('=', 2) is [var n, var v] ? (n, Uri.UnescapeDataString(v)) : (part, "");
                    if (name == "sslmode") settings.SslMode = Enum.Parse<SslMode>(value.Replace("-", ""), ignoreCase: true);
                }
            }
            else settings = new(connection);
        }
        catch (ArgumentException)
        {
            // Without the inner exception: it may quote the password.
            throw new ArgumentException("The database address is not a valid postgres:// address or connection string.");
        }
        if (string.IsNullOrEmpty(settings.Host) || string.IsNullOrEmpty(settings.Database)) throw new ArgumentException("The database address names no host or no database.");
        settings.ApplicationName ??= "resourcegraph-worker";
        // Notices when the connection that holds the lock is gone.
        if (settings.KeepAlive == 0) settings.KeepAlive = 30;
        return settings;
    }

    public async Task OpenAsync(CancellationToken ct)
    {
        try { _owner = await _db.OpenConnectionAsync(ct); }
        catch (NpgsqlException error) { throw new InvalidOperationException($"The worker cannot reach its database: {error.Message}", error); }
        // Two workers on one database would end each other's runs. A worker that is just stopping gets a moment.
        for (var attempt = 1; ; attempt++)
        {
            await using var ask = new NpgsqlCommand("select pg_try_advisory_lock($1)", _owner) { Parameters = { new() { Value = WorkerLock } } };
            if (await ask.ExecuteScalarAsync(ct) is true) break;
            if (attempt == 20) throw new InvalidOperationException("Another worker already uses this database. Stop it, or give this one a database of its own.");
            await Task.Delay(250, ct);
        }
        await using var create = new NpgsqlCommand(Schema, _owner);
        await create.ExecuteNonQueryAsync(ct);
    }

    public async Task<bool> AddAsync(SavedRun run, IReadOnlyList<SavedResource> resources, CancellationToken ct)
    {
        await using var connection = await _db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await using var insert = new NpgsqlCommand("""
            insert into arrange.runs (id, request_id, action, name, environment, pipeline, status, created_at, request, destroys)
            values ($1, $2, $3, $4, $5, $6, $7, $8, $9, (select id from arrange.runs where id = $10)) on conflict (request_id) do nothing
            """, connection, transaction)
        {
            Parameters =
            {
                Of(Guid.Parse(run.Id)), Of(run.Request.RequestId), Of(Text(run.Request.Action)), Of(run.Request.Name), Of(run.Request.Environment), Of(run.Request.Scope.Pipeline),
                Of(Text(run.Status)), Of(run.CreatedAt), Json(JsonSerializer.Serialize(run.Request, ArrangeJson.Options)),
                new() { Value = run.Destroys is { } made ? Guid.Parse(made) : DBNull.Value, NpgsqlDbType = NpgsqlDbType.Uuid },
            },
        };
        if (await insert.ExecuteNonQueryAsync(ct) == 0) return false;
        await using var rows = new NpgsqlCommand("""
            insert into arrange.run_resources (run_id, key, position, kind, needs, name, external_id, set_values, started, status, error)
            select $1, r->>'key', n, r->>'kind', r->'needs', r->>'name', r->>'externalId', nullif(r->'set', 'null'), (r->>'started')::boolean, r->>'status', r->>'error'
            from jsonb_array_elements($2) with ordinality as x (r, n)
            """, connection, transaction)
        { Parameters = { Of(Guid.Parse(run.Id)), Json(Rows(resources)) } };
        await rows.ExecuteNonQueryAsync(ct);
        await transaction.CommitAsync(ct);
        return true;
    }

    public async Task SaveAsync(SavedRun run, IReadOnlyList<SavedResource> changed, int saved, IReadOnlyList<string> events, CancellationToken ct)
    {
        var id = Guid.Parse(run.Id);
        await using var connection = await _db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await using var batch = new NpgsqlBatch(connection, transaction)
        {
            BatchCommands =
            {
                new("update arrange.runs set status = $2, started_at = $3, ended_at = $4 where id = $1 and (status, started_at, ended_at) is distinct from ($2, $3, $4)")
                {
                    Parameters = { Of(id), Of(Text(run.Status)), Of(run.StartedAt), Of(run.EndedAt) },
                },
            },
        };
        if (changed.Count > 0)
            batch.BatchCommands.Add(new("""
                update arrange.run_resources t set name = r->>'name', external_id = r->>'externalId', set_values = nullif(r->'set', 'null'),
                  started = (r->>'started')::boolean, status = r->>'status', error = r->>'error'
                from jsonb_array_elements($2) as x (r) where t.run_id = $1 and t.key = r->>'key'
                """)
            { Parameters = { Of(id), Json(Rows(changed)) } });
        if (events.Count > 0)
            batch.BatchCommands.Add(new("""
                insert into arrange.run_events (run_id, seq, ts, event, body)
                select $1, $2 + n, (e->>'ts')::double precision, e->>'event', e from jsonb_array_elements($3) with ordinality as x (e, n)
                on conflict do nothing
                """)
            { Parameters = { Of(id), Of(saved), Json($"[{string.Join(",", events)}]") } });
        await batch.ExecuteNonQueryAsync(ct);
        await transaction.CommitAsync(ct);
    }

    public async Task<SavedHistory?> FindAsync(string id, CancellationToken ct)
    {
        if (!Guid.TryParseExact(id, "N", out var run)) return null;
        await using var batch = _db.CreateBatch();
        batch.BatchCommands.Add(new("select request, status, created_at, started_at, ended_at, destroys from arrange.runs where id = $1") { Parameters = { Of(run) } });
        batch.BatchCommands.Add(new("select key, kind, needs, name, external_id, set_values, started, status, error from arrange.run_resources where run_id = $1 order by position") { Parameters = { Of(run) } });
        batch.BatchCommands.Add(new("select body from arrange.run_events where run_id = $1 order by seq") { Parameters = { Of(run) } });
        await using var read = await batch.ExecuteReaderAsync(ct);
        if (!await read.ReadAsync(ct)) return null;
        var head = new SavedRun(id, JsonSerializer.Deserialize<WireRequest>(read.GetString(0), ArrangeJson.Options)!, Enum.Parse<RunStatus>(read.GetString(1), ignoreCase: true), Time(read, 2)!.Value, Time(read, 3), Time(read, 4), Id(read, 5));
        var resources = new List<SavedResource>();
        await read.NextResultAsync(ct);
        while (await read.ReadAsync(ct))
            resources.Add(new(read.GetString(0), read.GetString(1), JsonSerializer.Deserialize<string[]>(read.GetString(2))!, String(read, 3), String(read, 4), String(read, 5) is { } set ? JsonNode.Parse(set)!.AsObject() : null,
                read.GetBoolean(6), String(read, 7) is { } status ? Enum.Parse<ResourceStatus>(status, ignoreCase: true) : null, String(read, 8)));
        var events = new List<string>();
        await read.NextResultAsync(ct);
        while (await read.ReadAsync(ct)) events.Add(read.GetString(0));
        return new(head, resources, events);
    }

    public async Task<string?> MadeByAsync(string environment, IReadOnlyList<SavedResource> resources, CancellationToken ct)
    {
        await using var command = _db.CreateCommand("""
            select r.id from jsonb_array_elements($2) as x (t)
            join arrange.run_resources m on m.external_id = t->>'externalId' and m.key = t->>'key' and m.kind = t->>'kind' and m.status = 'created'
            join arrange.runs r on r.id = m.run_id and r.action = 'arrange' and r.environment = $1
            group by r.id having count(*) = $3 order by r.created_at desc limit 1
            """);
        command.Parameters.Add(Of(environment));
        command.Parameters.Add(Json(Rows(resources)));
        command.Parameters.Add(Of(resources.Count));
        return await command.ExecuteScalarAsync(ct) is Guid id ? id.ToString("N") : null;
    }

    public async Task<IReadOnlyList<RunSummary>> ListAsync(int limit, CancellationToken ct)
    {
        await using var command = _db.CreateCommand("""
            select r.id, r.request_id, r.name, r.action, r.status, r.environment, r.created_at, r.started_at, r.ended_at, c.resources, c.failed,
              case when r.action = 'arrange' then c.made - c.gone end, d.id
            from (select * from arrange.runs order by created_at desc limit $1) r
            cross join lateral (
              select count(*)::integer as resources, (count(*) filter (where m.status in ('failed', 'skipped')))::integer as failed,
                (count(*) filter (where m.status = 'created'))::integer as made, (count(*) filter (where m.status = 'created' and g.key is not null))::integer as gone
              from arrange.run_resources m
              left join (
                select distinct x.key from arrange.runs t join arrange.run_resources x on x.run_id = t.id and x.status = 'deleted' where t.destroys = r.id) g on g.key = m.key
              where m.run_id = r.id) c
            left join lateral (
              select t.id from arrange.runs t where t.destroys = r.id and exists (select from arrange.run_resources x where x.run_id = t.id and x.status = 'deleted')
              order by t.created_at desc limit 1) d on true
            order by r.created_at desc
            """);
        command.Parameters.Add(Of(limit));
        await using var read = await command.ExecuteReaderAsync(ct);
        var runs = new List<RunSummary>();
        while (await read.ReadAsync(ct))
            runs.Add(new(read.GetGuid(0).ToString("N"), read.GetString(1), String(read, 2), Enum.Parse<ArrangeAction>(read.GetString(3), ignoreCase: true), Enum.Parse<RunStatus>(read.GetString(4), ignoreCase: true), read.GetString(5),
                Time(read, 6)!.Value, Time(read, 7), Time(read, 8), read.GetInt32(9), read.GetInt32(10), read.IsDBNull(11) ? null : read.GetInt32(11), Id(read, 12)));
        return runs;
    }

    public async Task<IReadOnlyList<string>> UnfinishedAsync(CancellationToken ct)
    {
        await using var command = _db.CreateCommand("select id from arrange.runs where status in ('queued', 'running') order by created_at");
        await using var read = await command.ExecuteReaderAsync(ct);
        var ids = new List<string>();
        while (await read.ReadAsync(ct)) ids.Add(read.GetGuid(0).ToString("N"));
        return ids;
    }

    public async ValueTask DisposeAsync()
    {
        // A pooled connection would keep the lock, so let go of it first.
        if (_owner is { State: System.Data.ConnectionState.Open })
            try
            {
                await using var release = new NpgsqlCommand("select pg_advisory_unlock_all()", _owner);
                await release.ExecuteNonQueryAsync();
            }
            catch (NpgsqlException) { }
        if (_owner is not null) await _owner.DisposeAsync();
        await _db.DisposeAsync();
    }

    private static string Rows(IReadOnlyList<SavedResource> resources) => new JsonArray([.. resources.Select(r => (JsonNode)new JsonObject
    {
        ["key"] = r.Key,
        ["kind"] = r.Kind,
        ["needs"] = new JsonArray([.. r.Needs.Select(n => (JsonNode)n)]),
        ["name"] = r.Name,
        ["externalId"] = r.ExternalId,
        ["set"] = r.Set?.DeepClone(),
        ["started"] = r.Started,
        ["status"] = r.Status is { } status ? Text(status) : null,
        ["error"] = r.Error,
    })]).ToJsonString();

    private static string Text<T>(T value) where T : struct, Enum => value.ToString().ToLowerInvariant();

    private static NpgsqlParameter Of(object? value) => new() { Value = value ?? DBNull.Value };
    private static NpgsqlParameter Of(string? value) => new() { Value = (object?)value ?? DBNull.Value, NpgsqlDbType = NpgsqlDbType.Text };
    private static NpgsqlParameter Of(DateTimeOffset? value) => new() { Value = (object?)value ?? DBNull.Value, NpgsqlDbType = NpgsqlDbType.TimestampTz };
    private static NpgsqlParameter Json(string value) => new() { Value = value, NpgsqlDbType = NpgsqlDbType.Jsonb };

    private static string? String(NpgsqlDataReader read, int column) => read.IsDBNull(column) ? null : read.GetString(column);
    private static string? Id(NpgsqlDataReader read, int column) => read.IsDBNull(column) ? null : read.GetGuid(column).ToString("N");
    private static DateTimeOffset? Time(NpgsqlDataReader read, int column) => read.IsDBNull(column) ? null : read.GetFieldValue<DateTimeOffset>(column);
}
