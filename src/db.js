// D1 database (env.DB)

function visitInfo(request) {
  return {
    ip: request.headers.get("CF-Connecting-IP"),
    country: request.cf?.country ?? null,
  };
}

// Returns { blocked, debug }
export async function recordVisit(user, request, env) {
  if (!env.DB) {
    return { blocked: false, debug: false };
  }

  const { ip, country } = visitInfo(request);
  const now = Date.now();

  const row = await env.DB.prepare(
    `INSERT INTO users (id, email, name, picture, created_at, last_seen_at, last_ip, last_country)
     VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6, ?7)
     ON CONFLICT (id) DO UPDATE SET
       email = ?2, name = ?3, picture = ?4, last_seen_at = ?5, last_ip = ?6, last_country = ?7
     RETURNING blocked, debug`
  )
    .bind(user.id, user.email, user.name ?? null, user.picture ?? null, now, ip, country)
    .first();

  return { blocked: row?.blocked === 1, debug: row?.debug === 1 };
}

// Returns the message ID
export async function saveMessage(m, request, env) {
  if (!env.DB) {
    return null;
  }

  const { ip, country } = visitInfo(request);
  const now = Date.now();

  const [insert] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO messages (user_id, conversation_id, created_at, text, reply, error, refused, ms,
         input_tokens, output_tokens, total_tokens, ip, country)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING id`
    ).bind(
      m.userId, m.conversationId, now, m.text, m.reply ?? null, m.error ?? null, m.refused ? 1 : 0, m.ms,
      m.usage?.total_input_tokens ?? null, m.usage?.total_output_tokens ?? null, m.usage?.total_tokens ?? null,
      ip, country
    ),
    env.DB.prepare("UPDATE users SET last_chat_at = ? WHERE id = ?").bind(now, m.userId),
  ]);

  return insert.results[0]?.id ?? null;
}

// rating: 1, -1 or null
export async function rateMessage(userId, messageId, rating, env) {
  if (!env.DB) {
    return;
  }
  await env.DB.prepare("UPDATE messages SET rating = ? WHERE id = ? AND user_id = ?")
    .bind(rating, messageId, userId)
    .run();
}

export async function listConversations(userId, env) {
  if (!env.DB) {
    return [];
  }
  const { results } = await env.DB.prepare(
    `SELECT m.conversation_id,
       MIN(m.created_at) AS started_at,
       MAX(m.created_at) AS updated_at,
       COUNT(*) AS message_count,
       COALESCE(c.title, (SELECT text FROM messages f
        WHERE f.user_id = m.user_id AND f.conversation_id = m.conversation_id
        ORDER BY f.created_at LIMIT 1)) AS title
     FROM messages m
     LEFT JOIN conversations c ON c.user_id = m.user_id AND c.conversation_id = m.conversation_id
     WHERE m.user_id = ? AND c.deleted_at IS NULL
     GROUP BY m.conversation_id
     ORDER BY updated_at DESC
     LIMIT 50`
  ).bind(userId).all();
  return results;
}

export async function getConversation(userId, conversationId, env) {
  if (!env.DB) {
    return [];
  }
  const { results } = await env.DB.prepare(
    `SELECT id, created_at, text, reply, error, rating
     FROM messages
     WHERE user_id = ?1 AND conversation_id = ?2
       AND NOT EXISTS (SELECT 1 FROM conversations
         WHERE user_id = ?1 AND conversation_id = ?2 AND deleted_at IS NOT NULL)
     ORDER BY created_at`
  ).bind(userId, conversationId).all();
  return results;
}

// title: null goes back to the first message
export async function renameConversation(userId, conversationId, title, env) {
  await env.DB.prepare(
    `INSERT INTO conversations (user_id, conversation_id, title)
     SELECT ?1, ?2, ?3
     WHERE EXISTS (SELECT 1 FROM messages WHERE user_id = ?1 AND conversation_id = ?2)
     ON CONFLICT (user_id, conversation_id) DO UPDATE SET title = excluded.title`
  ).bind(userId, conversationId, title).run();
}

// Hidden from the user; still on the admin page
export async function deleteConversation(userId, conversationId, env) {
  await env.DB.prepare(
    `INSERT INTO conversations (user_id, conversation_id, deleted_at)
     SELECT ?1, ?2, ?3
     WHERE EXISTS (SELECT 1 FROM messages WHERE user_id = ?1 AND conversation_id = ?2)
     ON CONFLICT (user_id, conversation_id) DO UPDATE SET deleted_at = excluded.deleted_at`
  ).bind(userId, conversationId, Date.now()).run();
}

// Admin page

export async function listUsers(env) {
  const { results } = await env.DB.prepare(
    `SELECT u.*,
       COUNT(m.id) AS message_count,
       COUNT(DISTINCT m.conversation_id) AS conversation_count,
       COALESCE(SUM(m.total_tokens), 0) AS total_tokens,
       SUM(m.error IS NOT NULL) AS error_count,
       SUM(m.refused) AS refused_count,
       SUM(m.rating = -1) AS thumbs_down_count
     FROM users u
     LEFT JOIN messages m ON m.user_id = u.id
     GROUP BY u.id
     ORDER BY COALESCE(u.last_chat_at, u.last_seen_at) DESC`
  ).all();
  return results;
}

export async function getUserDetail(userId, env) {
  const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(userId).first();
  if (!user) {
    return null;
  }
  const { results } = await env.DB.prepare(
    "SELECT * FROM messages WHERE user_id = ? ORDER BY created_at"
  ).bind(userId).all();
  const { results: conversations } = await env.DB.prepare(
    "SELECT conversation_id, title, deleted_at FROM conversations WHERE user_id = ?"
  ).bind(userId).all();
  return { user, messages: results, conversations };
}

export async function setBlocked(userId, blocked, env) {
  await env.DB.prepare("UPDATE users SET blocked = ? WHERE id = ?")
    .bind(blocked ? 1 : 0, userId)
    .run();
}

export async function setDebug(userId, debug, env) {
  await env.DB.prepare("UPDATE users SET debug = ? WHERE id = ?")
    .bind(debug ? 1 : 0, userId)
    .run();
}

// Errors, refusals, slow replies, thumbs down
export async function listFlagged(slowMs, env) {
  const { results } = await env.DB.prepare(
    `SELECT m.*, u.name, u.email
     FROM messages m JOIN users u ON u.id = m.user_id
     WHERE m.error IS NOT NULL OR m.refused = 1 OR m.ms > ? OR m.rating = -1
     ORDER BY m.created_at DESC
     LIMIT 200`
  ).bind(slowMs).all();
  return results;
}
