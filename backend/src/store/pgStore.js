/**
 * PostgreSQL storage (e.g. a free Supabase database). Used when DATABASE_URL is set
 * and MONGODB_URI is not. Same interface as mongoStore.js and memoryStore.js:
 * every method returns plain objects with string ids and ISO date strings.
 *
 * Tables live in their own schema (PG_SCHEMA, default "nova") and are created on start.
 */
import crypto from 'node:crypto';
import pg from 'pg';
import { defaultPreferences, lastDays, DAY } from './defaults.js';

const newId = () => crypto.randomBytes(12).toString('hex');

const iso = (v) => (v instanceof Date ? v.toISOString() : v);

function userRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    name: r.name,
    email: r.email,
    passwordHash: r.password_hash,
    role: r.role,
    tokenVersion: r.token_version,
    preferences: { ...defaultPreferences(), ...(r.preferences || {}) },
    lastActiveAt: iso(r.last_active_at),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
    ...(r.message_count !== undefined ? { messageCount: Number(r.message_count) } : {}),
  };
}

function convRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    user: r.user_id,
    title: r.title,
    category: r.category,
    pinned: r.pinned,
    messageCount: r.message_count,
    lastMessageAt: iso(r.last_message_at),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

function msgRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    conversation: r.conversation_id,
    user: r.user_id,
    role: r.role,
    content: r.content,
    rating: r.rating,
    feedback: r.feedback,
    provider: r.provider,
    model: r.model,
    latencyMs: r.latency_ms,
    cached: r.cached,
    error: r.error,
    ...(r.attachments ? { attachments: r.attachments } : {}),
    ...(r.tools ? { tools: r.tools } : {}),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

const USER_COLS = { name: 'name', email: 'email', passwordHash: 'password_hash', role: 'role', tokenVersion: 'token_version', preferences: 'preferences', lastActiveAt: 'last_active_at' };
const CONV_COLS = { title: 'title', category: 'category', pinned: 'pinned' };
const MSG_COLS = { content: 'content', rating: 'rating', feedback: 'feedback', provider: 'provider', model: 'model', latencyMs: 'latency_ms', cached: 'cached', error: 'error', attachments: 'attachments', tools: 'tools' };
const JSON_COLS = new Set(['preferences', 'attachments', 'tools']);

/** Build "col = $n" pairs for a partial update from an allow-list of fields. */
function setClause(patch, cols, start = 1) {
  const sets = [];
  const values = [];
  for (const [k, v] of Object.entries(patch)) {
    const col = cols[k];
    if (!col || v === undefined) continue;
    values.push(JSON_COLS.has(col) ? JSON.stringify(v) : v);
    sets.push(`${col} = $${start + values.length - 1}`);
  }
  return { sets, values };
}

export function schemaSql(schema) {
  const s = `"${schema}"`;
  const lit = schema.replace(/'/g, "''");
  // CREATE SCHEMA IF NOT EXISTS still needs CREATE on the database, which a
  // least-privilege role that already owns the schema does not have.
  return `
    do $$ begin
      if not exists (select 1 from pg_namespace where nspname = '${lit}') then
        execute 'create schema ${s.replace(/'/g, "''")}';
      end if;
    end $$;
    create table if not exists ${s}.users (
      id text primary key,
      name text not null,
      email text not null unique,
      password_hash text not null,
      role text not null default 'user',
      token_version integer not null default 0,
      preferences jsonb not null default '{}'::jsonb,
      last_active_at timestamptz not null default now(),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create table if not exists ${s}.conversations (
      id text primary key,
      user_id text not null references ${s}.users(id) on delete cascade,
      title text not null default 'New chat',
      category text not null default 'casual',
      pinned boolean not null default false,
      message_count integer not null default 0,
      last_message_at timestamptz not null default now(),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create index if not exists conversations_user_idx on ${s}.conversations (user_id, pinned desc, last_message_at desc);
    create table if not exists ${s}.messages (
      id text primary key,
      conversation_id text not null references ${s}.conversations(id) on delete cascade,
      user_id text not null,
      role text not null check (role in ('user', 'assistant')),
      content text not null default '',
      rating smallint not null default 0 check (rating in (-1, 0, 1)),
      feedback text not null default '',
      provider text not null default '',
      model text not null default '',
      latency_ms integer not null default 0,
      cached boolean not null default false,
      error boolean not null default false,
      attachments jsonb,
      tools jsonb,
      created_at timestamptz not null default clock_timestamp(),
      updated_at timestamptz not null default clock_timestamp()
    );
    create index if not exists messages_conversation_idx on ${s}.messages (conversation_id, created_at);
    create index if not exists messages_created_idx on ${s}.messages (created_at desc);
    create index if not exists messages_role_rating_idx on ${s}.messages (role, rating);
  `;
}

export async function createPgStore(url, { schema = process.env.PG_SCHEMA || 'nova' } = {}) {
  if (!/^[a-z_][a-z0-9_]*$/i.test(schema)) throw new Error('Invalid PG_SCHEMA');
  const isLocal = /@(localhost|127\.0\.0\.1)[:/]|host=\/|^postgres(ql)?:\/\/[^@]*$/.test(url);
  const pool = new pg.Pool({
    connectionString: url,
    max: Number(process.env.PG_POOL_MAX) || 5,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000,
    ssl: isLocal || /sslmode=disable/.test(url) ? undefined : { rejectUnauthorized: false },
  });
  // Serverless functions suspend between requests: let Vercel close idle connections cleanly.
  if (process.env.VERCEL) {
    try {
      const { attachDatabasePool } = await import('@vercel/functions');
      attachDatabasePool(pool);
    } catch {
      /* optional */
    }
  }
  const s = `"${schema}"`;
  const q = (text, values) => pool.query(text, values);
  await q(schemaSql(schema));

  const users = {
    async create({ name, email, passwordHash, role = 'user', preferences, createdAt }) {
      const { rows } = await q(
        `insert into ${s}.users (id, name, email, password_hash, role, preferences, last_active_at, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, coalesce($7::timestamptz, now()), coalesce($7::timestamptz, now()), coalesce($7::timestamptz, now()))
         returning *`,
        [newId(), name, email.toLowerCase(), passwordHash, role, JSON.stringify({ ...defaultPreferences(), ...preferences }), createdAt || null],
      ).catch((err) => {
        if (err.code === '23505') err.code = 11000; // same duplicate-key code the Mongo store raises
        throw err;
      });
      return userRow(rows[0]);
    },
    async findByEmail(email) {
      const { rows } = await q(`select * from ${s}.users where email = $1`, [email.toLowerCase()]);
      return userRow(rows[0]);
    },
    async findById(id) {
      const { rows } = await q(`select * from ${s}.users where id = $1`, [id]);
      return userRow(rows[0]);
    },
    async update(id, patch) {
      const p = { ...patch };
      // Preferences merge with what is stored, like the other stores.
      if (p.preferences) {
        const cur = await users.findById(id);
        if (!cur) return null;
        p.preferences = { ...cur.preferences, ...p.preferences };
      }
      const { sets, values } = setClause(p, USER_COLS, 2);
      const { rows } = await q(
        `update ${s}.users set ${[...sets, 'updated_at = now()'].join(', ')} where id = $1 returning *`,
        [id, ...values],
      );
      return userRow(rows[0]);
    },
    async touch(id) {
      await q(`update ${s}.users set last_active_at = now() where id = $1`, [id]);
    },
    async count() {
      const { rows } = await q(`select count(*)::int as n from ${s}.users`);
      return rows[0].n;
    },
    async list({ search = '', limit = 50 } = {}) {
      const { rows } = await q(
        `select u.*, (select count(*) from ${s}.messages m where m.user_id = u.id and m.role = 'user') as message_count
         from ${s}.users u
         where $1 = '' or u.name ilike '%' || $1 || '%' or u.email ilike '%' || $1 || '%'
         order by u.created_at desc limit $2`,
        [search.trim(), limit],
      );
      return rows.map(userRow);
    },
  };

  const conversations = {
    async create({ user, title = 'New chat', category = 'casual', pinned = false, createdAt }) {
      const { rows } = await q(
        `insert into ${s}.conversations (id, user_id, title, category, pinned, last_message_at, created_at, updated_at)
         values ($1, $2, $3, $4, $5, coalesce($6::timestamptz, now()), coalesce($6::timestamptz, now()), coalesce($6::timestamptz, now()))
         returning *`,
        [newId(), user, title, category, pinned, createdAt || null],
      );
      return convRow(rows[0]);
    },
    async findById(id) {
      const { rows } = await q(`select * from ${s}.conversations where id = $1`, [id]);
      return convRow(rows[0]);
    },
    async listByUser(user, { search = '' } = {}) {
      const term = search.trim();
      const { rows } = await q(
        `select c.* from ${s}.conversations c
         where c.user_id = $1
           and ($2 = '' or c.title ilike '%' || $2 || '%'
                or exists (select 1 from ${s}.messages m where m.conversation_id = c.id and m.content ilike '%' || $2 || '%'))
         order by c.pinned desc, c.last_message_at desc
         limit 200`,
        [user, term],
      );
      return rows.map(convRow);
    },
    async update(id, patch) {
      const { sets, values } = setClause(patch, CONV_COLS, 2);
      const { rows } = await q(
        `update ${s}.conversations set ${[...sets, 'updated_at = now()'].join(', ')} where id = $1 returning *`,
        [id, ...values],
      );
      return convRow(rows[0]);
    },
    async delete(id) {
      await q(`delete from ${s}.conversations where id = $1`, [id]);
    },
    async deleteAllForUser(user) {
      await q(`delete from ${s}.conversations where user_id = $1`, [user]);
    },
  };

  const messages = {
    async create(data) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const { rows } = await client.query(
          `insert into ${s}.messages (id, conversation_id, user_id, role, content, rating, feedback, provider, model, latency_ms, cached, error, attachments, tools, created_at, updated_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, coalesce($15::timestamptz, clock_timestamp()), coalesce($15::timestamptz, clock_timestamp()))
           returning *`,
          [
            newId(),
            data.conversation,
            data.user,
            data.role,
            data.content || '',
            data.rating || 0,
            data.feedback || '',
            data.provider || '',
            data.model || '',
            Math.round(data.latencyMs || 0),
            !!data.cached,
            !!data.error,
            data.attachments?.length ? JSON.stringify(data.attachments) : null,
            data.tools?.length ? JSON.stringify(data.tools) : null,
            data.createdAt || null,
          ],
        );
        await client.query(
          `update ${s}.conversations
           set message_count = message_count + 1, last_message_at = greatest(last_message_at, $2), updated_at = greatest(updated_at, $2)
           where id = $1`,
          [data.conversation, rows[0].created_at],
        );
        await client.query('commit');
        return msgRow(rows[0]);
      } catch (err) {
        await client.query('rollback').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    async findById(id) {
      const { rows } = await q(`select * from ${s}.messages where id = $1`, [id]);
      return msgRow(rows[0]);
    },
    async listByConversation(conversation, { limit } = {}) {
      const { rows } = limit
        ? await q(
            `select * from (select * from ${s}.messages where conversation_id = $1 order by created_at desc limit $2) t order by created_at asc`,
            [conversation, limit],
          )
        : await q(`select * from ${s}.messages where conversation_id = $1 order by created_at asc`, [conversation]);
      return rows.map(msgRow);
    },
    async update(id, patch) {
      const { sets, values } = setClause(patch, MSG_COLS, 2);
      const { rows } = await q(
        `update ${s}.messages set ${[...sets, 'updated_at = clock_timestamp()'].join(', ')} where id = $1 returning *`,
        [id, ...values],
      );
      return msgRow(rows[0]);
    },
    async delete(id) {
      const { rows } = await q(`delete from ${s}.messages where id = $1 returning conversation_id`, [id]);
      if (rows[0]) {
        await q(`update ${s}.conversations set message_count = greatest(message_count - 1, 0) where id = $1`, [rows[0].conversation_id]);
      }
    },
  };

  const analytics = {
    async stats({ days = 14 } = {}) {
      const keys = lastDays(days);
      const start = new Date(`${keys[0]}T00:00:00.000Z`);
      const since = new Date(Date.now() - 7 * DAY);
      const one = async (text, values) => (await q(text, values)).rows;
      const [[totals], [ratings], dailyMsgs, dailyConvs, cats, top, hourly, feedback, activity] = await Promise.all([
        one(
          `select
             (select count(*) from ${s}.users)::int as users,
             (select count(*) from ${s}.conversations)::int as conversations,
             (select count(*) from ${s}.messages)::int as messages,
             (select count(*) from ${s}.users where last_active_at >= $1)::int as active7,
             (select coalesce(round(avg(latency_ms)), 0) from ${s}.messages
               where role = 'assistant' and not cached and not error and latency_ms > 0)::int as avg_latency,
             (select count(*) from ${s}.messages where role = 'assistant' and cached and not error)::int as cache_hits,
             (select count(*) from ${s}.messages where error)::int as errors`,
          [since],
        ),
        one(
          `select count(*) filter (where rating = 1)::int as up, count(*) filter (where rating = -1)::int as down, count(*) filter (where rating = 0)::int as unrated
           from ${s}.messages where role = 'assistant' and not error`,
        ),
        one(
          `select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD') as day, count(*)::int as messages, count(distinct user_id)::int as users
           from ${s}.messages where created_at >= $1 group by 1`,
          [start],
        ),
        one(
          `select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD') as day, count(*)::int as n
           from ${s}.conversations where created_at >= $1 group by 1`,
          [start],
        ),
        one(`select category, count(*)::int as count from ${s}.conversations group by category order by count desc`),
        one(
          `select m.user_id as id, coalesce(u.name, 'Deleted user') as name, coalesce(u.email, '') as email, count(*)::int as messages
           from ${s}.messages m left join ${s}.users u on u.id = m.user_id
           where m.role = 'user' group by m.user_id, u.name, u.email order by messages desc limit 5`,
        ),
        one(
          `select extract(hour from created_at at time zone 'UTC')::int as hour, count(*)::int as n
           from ${s}.messages where created_at >= $1 group by 1`,
          [start],
        ),
        one(
          `select m.id, m.rating, m.feedback, left(m.content, 160) as excerpt, coalesce(u.name, 'Unknown') as user_name, m.updated_at
           from ${s}.messages m left join ${s}.users u on u.id = m.user_id
           where m.role = 'assistant' and m.rating <> 0 order by m.updated_at desc limit 8`,
        ),
        one(
          `select c.id, c.title, c.category, c.message_count, c.last_message_at, coalesce(u.name, 'Deleted user') as user_name
           from ${s}.conversations c left join ${s}.users u on u.id = c.user_id
           order by c.last_message_at desc limit 10`,
        ),
      ]);
      const dm = Object.fromEntries(dailyMsgs.map((d) => [d.day, d]));
      const dc = Object.fromEntries(dailyConvs.map((d) => [d.day, d.n]));
      const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, messages: 0 }));
      for (const h of hourly) hours[h.hour].messages = h.n;
      const { up, down } = ratings;
      return {
        totals: {
          users: totals.users,
          conversations: totals.conversations,
          messages: totals.messages,
          activeUsers7d: totals.active7,
          avgLatencyMs: totals.avg_latency,
          satisfaction: up + down ? Math.round((up / (up + down)) * 100) : null,
          cacheHits: totals.cache_hits,
          errors: totals.errors,
        },
        ratings: { up, down, unrated: ratings.unrated },
        daily: keys.map((date) => ({
          date,
          messages: dm[date]?.messages || 0,
          activeUsers: dm[date]?.users || 0,
          conversations: dc[date] || 0,
        })),
        hourly: hours,
        categories: cats,
        topUsers: top,
        recentFeedback: feedback.map((f) => ({
          id: f.id,
          rating: f.rating,
          feedback: f.feedback,
          excerpt: f.excerpt,
          userName: f.user_name,
          updatedAt: iso(f.updated_at),
        })),
        recentActivity: activity.map((c) => ({
          id: c.id,
          title: c.title,
          category: c.category,
          messageCount: c.message_count,
          lastMessageAt: iso(c.last_message_at),
          userName: c.user_name,
        })),
      };
    },
  };

  return {
    kind: 'postgres',
    users,
    conversations,
    messages,
    analytics,
    close: () => pool.end(),
    /** Test helper. */
    async _reset() {
      await q(`truncate ${s}.messages, ${s}.conversations, ${s}.users`);
    },
  };
}
