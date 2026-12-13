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
    /// Takes a postgres:// address or an Npgsql connection string.
    /// </summary>
    /// <param name="keepDays">Older runs are deleted, once a day, unless something they made is still there.</param>
    public static ArrangingBuilder SaveInPostgres(this ArrangingBuilder builder, string connection, int keepDays = 90)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(keepDays, 1);
        var settings = PostgresRunStore.Settings(connection);
        builder.Services.AddSingleton(_ => new PostgresRunStore(settings, keepDays));
        builder.Services.AddSingleton<IRunStore>(s => s.GetRequiredService<PostgresRunStore>());
        builder.Services.AddSingleton<IArrangeKeys>(s => s.GetRequiredService<PostgresRunStore>());
        return builder;
    }
}

/// <summary>
/// The runs, their resources and their events in PostgreSQL. It keeps nothing in a database session, no lock either, so
/// a database that sleeps when idle may drop the connections.
/// </summary>
public sealed class PostgresRunStore : IRunStore, IArrangeKeys, IAsyncDisposable
{
    /// <summary>Raise this with every change to <see cref="Schema"/>: a database that already has it is left alone.</summary>
    private const int SchemaVersion = 2;

    private const string Schema = """
        create schema if not exists arrange;
        create table if not exists arrange.schema_version (version integer not null);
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
        -- Until then an unfinished run is the worker's that has it in memory.
        alter table arrange.runs add column if not exists held_until timestamptz;
        -- The table AppKeys' hostTableSql makes, with created_by as its owner column.
        create table if not exists arrange.app_keys (
          id uuid primary key default gen_random_uuid(),
          created_by text not null,
          name text check (length(name) between 1 and 100),
          key_hash text not null unique check (key_hash ~ '^[a-f0-9]{64}$'),
          key_prefix text,
          scopes text[],
          expires_at timestamptz,
          revoked_at timestamptz,
          created_at timestamptz not null default now(),
          last_used_at timestamptz,
          usage_count bigint not null default 0
        );
        delete from arrange.schema_version;
        """;

    /// <summary>Any fixed number: two workers that start together make the tables one after the other.</summary>
    private const long SchemaLock = 7_238_114_905;

    private readonly NpgsqlDataSource _db;
    private readonly int _keepDays;
    private TimeSpan _lease = TimeSpan.FromSeconds(30);

    internal PostgresRunStore(NpgsqlConnectionStringBuilder settings, int keepDays = 90) => (_db, _keepDays) = (NpgsqlDataSource.Create(settings), keepDays);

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
        // Let go of idle connections well before a database that sleeps when idle (Neon: after 5 minutes) cuts them off.
        if (!settings.ShouldSerialize("Connection Idle Lifetime")) settings.ConnectionIdleLifetime = 60;
        return settings;
    }

    public async Task OpenAsync(TimeSpan lease, CancellationToken ct)
    {
        _lease = lease;
        NpgsqlConnection connection;
        try { connection = await _db.OpenConnectionAsync(ct); }
        catch (NpgsqlException error) { throw new InvalidOperationException($"The worker cannot reach its database: {error.Message}", error); }
        await using var _ = connection;
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await using (var wait = new NpgsqlCommand("select pg_advisory_xact_lock($1)", connection, transaction) { Parameters = { new() { Value = SchemaLock } } })
            await wait.ExecuteNonQueryAsync(ct);
        // Changing tables locks them all, and the worker this one replaces may be in the middle of a run.
        if (await VersionAsync(connection, transaction, ct) < SchemaVersion)
        {
            // First all locks, in the order every query takes them, so this waits for a save instead of blocking one.
            await using var tables = new NpgsqlCommand("do $$ begin if to_regclass('arrange.runs') is not null then lock table arrange.runs, arrange.run_resources, arrange.run_events; end if; end $$", connection, transaction);
            await tables.ExecuteNonQueryAsync(ct);
            await using var create = new NpgsqlCommand($"{Schema}insert into arrange.schema_version values ({SchemaVersion});", connection, transaction);
            try { await create.ExecuteNonQueryAsync(ct); }
            catch (PostgresException error) when (error.SqlState == PostgresErrorCodes.InsufficientPrivilege)
            {
                throw new InvalidOperationException("The worker's database needs newer tables than it has, and this role may not make them. Update the tables with the owner's connection first (the sample: npm run online:setup -- --tables).", error);
            }
        }
        await transaction.CommitAsync(ct);
    }

    /// <summary>
    /// Makes the role a worker connects as, or gives it a new password, with no more rights than it needs: it can use
    /// the tables but not change them, and not make keys. Connect as the owner, after <see cref="OpenAsync"/>.
    /// </summary>
    /// <param name="password">Letters, digits, - and _ only: PostgreSQL takes no parameters here.</param>
    public async Task MakeRoleAsync(string role, string password, CancellationToken ct = default)
    {
        if (!role.All(c => c is >= 'a' and <= 'z' or '_') || role.Length is 0 or > 60) throw new ArgumentException("A role's name is lowercase letters and _.");
        if (password.Length < 20 || !password.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_')) throw new ArgumentException("The password must be at least 20 letters, digits, - and _.");
        await using var connection = await _db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await using var command = new NpgsqlCommand("select exists (select from pg_roles where rolname = $1)", connection, transaction) { Parameters = { Of(role) } };
        var there = await command.ExecuteScalarAsync(ct) is true;
        command.Parameters.Clear();
        command.CommandText = $"""
            {(there ? "alter" : "create")} role {role} with login password '{password}';
            grant usage on schema arrange to {role};
            grant select, insert, update, delete on arrange.runs, arrange.run_resources, arrange.run_events to {role};
            grant select, update (last_used_at, usage_count) on arrange.app_keys to {role};
            grant select on arrange.schema_version to {role};
            """;
        await command.ExecuteNonQueryAsync(ct);
        await transaction.CommitAsync(ct);
    }

    /// <summary>The version of the tables there are; 0 for none, or from before they had one.</summary>
    private static async Task<int> VersionAsync(NpgsqlConnection connection, NpgsqlTransaction transaction, CancellationToken ct)
    {
        await using var look = new NpgsqlCommand("select to_regclass('arrange.schema_version') is not null", connection, transaction);
        if (await look.ExecuteScalarAsync(ct) is not true) return 0;
        look.CommandText = "select version from arrange.schema_version";
        return await look.ExecuteScalarAsync(ct) as int? ?? 0;
    }

    public async Task PingAsync(CancellationToken ct)
    {
        await using var command = _db.CreateCommand("select id from arrange.runs limit 1");
        await command.ExecuteScalarAsync(ct);
    }

    public async Task<bool> AddAsync(SavedRun run, IReadOnlyList<SavedResource> resources, CancellationToken ct)
    {
        await using var connection = await _db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await using var insert = new NpgsqlCommand("""
            insert into arrange.runs (id, request_id, action, name, environment, pipeline, status, created_at, request, destroys, held_until)
            values ($1, $2, $3, $4, $5, $6, $7, $8, $9, (select id from arrange.runs where id = $10), now() + $11) on conflict (request_id) do nothing
            """, connection, transaction)
        {
            Parameters =
            {
                Of(Guid.Parse(run.Id)), Of(run.Request.RequestId), Of(Text(run.Request.Action)), Of(run.Request.Name), Of(run.Request.Environment), Of(run.Request.Scope.Pipeline),
                Of(Text(run.Status)), Of(run.CreatedAt), Json(JsonSerializer.Serialize(run.Request, ArrangeJson.Options)),
                new() { Value = run.Destroys is { } made ? Guid.Parse(made) : DBNull.Value, NpgsqlDbType = NpgsqlDbType.Uuid },
                new() { Value = _lease },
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

    public async Task<bool> SaveAsync(SavedRun run, IReadOnlyList<SavedResource> changed, int saved, IReadOnlyList<string> events, CancellationToken ct)
    {
        var id = Guid.Parse(run.Id);
        await using var connection = await _db.OpenConnectionAsync(ct);
        await using var transaction = await connection.BeginTransactionAsync(ct);
        await using var batch = new NpgsqlBatch(connection, transaction)
        {
            // Holds the row until the end, so no other worker ends this run halfway.
            BatchCommands = { new("select status in ('queued', 'running') from arrange.runs where id = $1 for update") { Parameters = { Of(id) } } },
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
                where exists (select from arrange.runs where id = $1 and status in ('queued', 'running'))
                on conflict do nothing
                """)
            { Parameters = { Of(id), Of(saved), Json($"[{string.Join(",", events)}]") } });
        // Last: the events only go in while the run is unfinished.
        batch.BatchCommands.Add(new("update arrange.runs set status = $2, started_at = $3, ended_at = $4 where id = $1 and status in ('queued', 'running') and (status, started_at, ended_at) is distinct from ($2, $3, $4)")
        {
            Parameters = { Of(id), Of(Text(run.Status)), Of(run.StartedAt), Of(run.EndedAt) },
        });
        var mine = await batch.ExecuteScalarAsync(ct) is true;
        await transaction.CommitAsync(ct);
        return mine;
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
            select r.id from arrange.runs r
            join arrange.run_resources m on m.run_id = r.id and m.status = 'created'
            join jsonb_array_elements($2) as x (t) on m.external_id = t->>'externalId' and m.key = t->>'key' and m.kind = t->>'kind'
            where r.action = 'arrange' and r.environment = $1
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

    public async Task RenewAsync(IReadOnlyCollection<string> runs, CancellationToken ct)
    {
        await using var command = _db.CreateCommand("update arrange.runs set held_until = now() + $2 where id = any($1) and status in ('queued', 'running')");
        command.Parameters.Add(Ids(runs));
        command.Parameters.Add(new() { Value = _lease });
        await command.ExecuteNonQueryAsync(ct);
    }

    public async Task<TakenOver> TakeOverAsync(IReadOnlyCollection<string> mine, CancellationToken ct)
    {
        await using var batch = _db.CreateBatch();
        batch.BatchCommands.Add(new("update arrange.runs set held_until = now() + $2 where status in ('queued', 'running') and (held_until is null or held_until < now()) and id <> all($1) returning id")
        { Parameters = { Ids(mine), new() { Value = _lease } } });
        batch.BatchCommands.Add(new("select id from arrange.runs where status in ('queued', 'running') and id <> all($1)") { Parameters = { Ids(mine) } });
        await using var read = await batch.ExecuteReaderAsync(ct);
        var abandoned = new List<string>();
        while (await read.ReadAsync(ct)) abandoned.Add(read.GetGuid(0).ToString("N"));
        await read.NextResultAsync(ct);
        var others = false;
        while (await read.ReadAsync(ct)) others |= !abandoned.Contains(read.GetGuid(0).ToString("N"));
        return new(abandoned, others);
    }

    public async Task<int> CleanAsync(CancellationToken ct)
    {
        // An arrange run is the only record of what it made, so it stays until that is gone, and so does what destroyed
        // a part of it: the list counts with both.
        await using var command = _db.CreateCommand("""
            with old as (
              select id, action, destroys from arrange.runs where created_at < now() - make_interval(days => $1) and status not in ('queued', 'running')),
            gone as (
              select o.id from old o where o.action = 'arrange' and not exists (
                select from arrange.run_resources m where m.run_id = o.id and m.status = 'created' and not exists (
                  select from arrange.runs t join arrange.run_resources x on x.run_id = t.id and x.status = 'deleted' where t.destroys = o.id and x.key = m.key)))
            delete from arrange.runs r using old o
            where r.id = o.id and (o.id in (select id from gone) or o.action = 'destroy' and (o.destroys is null or o.destroys in (select id from gone)))
            """);
        command.Parameters.Add(Of(_keepDays));
        return await command.ExecuteNonQueryAsync(ct);
    }

    public async Task<IReadOnlyList<string>?> UseAsync(string hash, CancellationToken ct)
    {
        await using var command = _db.CreateCommand("update arrange.app_keys set last_used_at = now(), usage_count = usage_count + 1 where key_hash = $1 and revoked_at is null and (expires_at is null or expires_at > now()) returning coalesce(scopes, '{}')");
        command.Parameters.Add(Of(hash));
        return await command.ExecuteScalarAsync(ct) as string[];
    }

    public async Task AddAsync(string name, string hash, string prefix, IReadOnlyList<string> rights, DateTimeOffset expires, string createdBy, CancellationToken ct)
    {
        await using var command = _db.CreateCommand("insert into arrange.app_keys (name, key_hash, key_prefix, scopes, expires_at, created_by) values ($1, $2, $3, $4, $5, $6)");
        foreach (var value in new[] { Of(name), Of(hash), Of(prefix), Of(rights.ToArray()), Of(expires.ToUniversalTime()), Of(createdBy) }) command.Parameters.Add(value);
        await command.ExecuteNonQueryAsync(ct);
    }

    public ValueTask DisposeAsync() => _db.DisposeAsync();

    private static NpgsqlParameter Ids(IEnumerable<string> runs) => new() { Value = runs.Select(Guid.Parse).ToArray(), NpgsqlDbType = NpgsqlDbType.Array | NpgsqlDbType.Uuid };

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
