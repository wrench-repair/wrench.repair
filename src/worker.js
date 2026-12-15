import { askGemini, isRefusal } from "./chat.js";
import { verifyGoogleToken, createSessionCookie, clearSessionCookie, getUser } from "./auth.js";
import { notifyWebhook, describeError } from "./webhook.js";
import { recordVisit, saveMessage, rateMessage, listConversations, getConversation, renameConversation, deleteConversation } from "./db.js";
import { handleAdmin, isAdmin } from "./admin.js";

// Database errors shouldn't break sign-in or chat
async function safely(promise, fallback = null) {
  try {
    return await promise;
  } catch (error) {
    console.error("Database error: " + error.message);
    return fallback;
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return Response.json({
        message: "Your Worker is running."
      });
    }

    if (url.pathname === "/api/auth/google") {
      if (request.method !== "POST") {
        return Response.json(
          { error: "Please send a POST request." },
          { status: 405 }
        );
      }

      const { credential } = await request.json().catch(() => ({}));

      if (typeof credential !== "string") {
        return Response.json(
          { error: "Missing Google credential." },
          { status: 400 }
        );
      }

      try {
        const user = await verifyGoogleToken(credential, env);
        const cookie = await createSessionCookie(user, env);

        await safely(recordVisit(user, request, env));

        return Response.json({ user }, { headers: { "Set-Cookie": cookie } });

      } catch (error) {
        console.error(error.message);

        return Response.json(
          { error: "Google sign-in couldn't be verified." },
          { status: 401 }
        );
      }
    }
    if (url.pathname === "/api/profile") {
      const send = (body, status = 200) => Response.json(body, {
        status,
        headers: { "Cache-Control": "no-store" }
      });

      if (!["GET", "POST"].includes(request.method)) {
        return new Response(null, {
          status: 405,
          headers: { Allow: "GET, POST" }
        });
      }

      const user = await getUser(request, env);
      if (!user?.id) {
        return send({ error: "Please sign in first." }, 401);
      }

      try {
        if (request.method === "GET") {
          const profile = await env.DB.prepare(
            "SELECT experience, updated_at FROM user_profiles WHERE user_id = ?"
          ).bind(user.id).first();

          return send({ profile });
        }

        const origin = request.headers.get("Origin");
        if (origin && origin !== url.origin) {
          return send({ error: "Invalid origin." }, 403);
        }

        const type = request.headers.get("Content-Type")
          ?.split(";")[0].trim().toLowerCase();

        if (type !== "application/json") {
          return send({ error: "Send JSON." }, 415);
        }

        const body = await request.json().catch(() => null);

        if (!["beginner", "intermediate", "advanced"].includes(body?.experience)) {
          return send({ error: "Choose a valid experience level." }, 400);
        }

        await recordVisit(user, request, env);

        const profile = {
          experience: body.experience,
          updated_at: Date.now()
        };

        await env.DB.prepare(`
          INSERT INTO user_profiles (user_id, experience, updated_at)
          VALUES (?1, ?2, ?3)
          ON CONFLICT(user_id) DO UPDATE SET
            experience = excluded.experience,
            updated_at = excluded.updated_at
        `).bind(user.id, profile.experience, profile.updated_at).run();

        return send({ profile });
      } catch (error) {
        console.error("Profile database error:", error.message);
        return send({
          error: "Couldn't load or save your profile. Please try again."
        }, 503);
      }
    }
    if (url.pathname === "/api/me") {
      const user = await getUser(request, env);

      if (!user) {
        return Response.json(
          { error: "Not signed in." },
          { status: 401 }
        );
      }

      return Response.json({ user, admin: isAdmin(user, env) });
    }

    if (url.pathname.startsWith("/api/admin/")) {
      return handleAdmin(request, url, env);
    }

    // The signed-in user's own past chats
    if (url.pathname === "/api/chats" || url.pathname.startsWith("/api/chats/")) {
      const user = await getUser(request, env);

      if (!user) {
        return Response.json(
          { error: "Please sign in first." },
          { status: 401 }
        );
      }

      const id = decodeURIComponent(url.pathname.slice("/api/chats/".length));

      if (!id) {
        return Response.json({ chats: await listConversations(user.id, env) });
      }

      if (request.method === "PATCH") {
        const { title } = await request.json().catch(() => ({}));
        if (typeof title !== "string") {
          return Response.json({ error: "Send { title }." }, { status: 400 });
        }
        const clean = title.trim().slice(0, 100) || null;
        await renameConversation(user.id, id, clean, env);
        return Response.json({ title: clean });
      }

      if (request.method === "DELETE") {
        await deleteConversation(user.id, id, env);
        return Response.json({ deleted: true });
      }

      return Response.json({ messages: await getConversation(user.id, id, env) });
    }

    // Thumbs up / down
    if (url.pathname === "/api/chat/feedback") {
      if (request.method !== "POST") {
        return Response.json(
          { error: "Please send a POST request." },
          { status: 405 }
        );
      }

      const user = await getUser(request, env);

      if (!user) {
        return Response.json(
          { error: "Please sign in first." },
          { status: 401 }
        );
      }

      const { messageId, rating } = await request.json().catch(() => ({}));

      if (!Number.isInteger(messageId) || ![1, -1, null].includes(rating)) {
        return Response.json(
          { error: "Send { messageId, rating: 1 | -1 | null }." },
          { status: 400 }
        );
      }

      await rateMessage(user.id, messageId, rating, env);
      return Response.json({ rating });
    }

    if (url.pathname === "/api/logout") {
      if (request.method !== "POST") {
        return Response.json(
          { error: "Please send a POST request." },
          { status: 405 }
        );
      }

      return Response.json(
        { message: "Signed out." },
        { headers: { "Set-Cookie": clearSessionCookie() } }
      );
    }
    if (url.pathname === "/api/chats") {
      const send = (body, status = 200) =>
        Response.json(body, {
          status,
          headers: { "Cache-Control": "private, no-store" }
        });

      if (request.method !== "GET") {
        return new Response(null, {
          status: 405,
          headers: { Allow: "GET" }
        });
      }

      const user = await getUser(request, env);

      if (!user?.id) {
        return send({ error: "Please sign in first." }, 401);
      }

      const offset = Number(url.searchParams.get("offset") ?? "0");

      if (!Number.isSafeInteger(offset) || offset < 0) {
        return send({ error: "Invalid offset." }, 400);
      }

      try {
        const { results } = await env.DB.prepare(`
          SELECT
            m.conversation_id AS id,
            (
              SELECT substr(first.text, 1, 60)
              FROM messages AS first
              WHERE first.user_id = ?1
                AND first.conversation_id = m.conversation_id
              ORDER BY first.created_at ASC, first.id ASC
              LIMIT 1
            ) AS title,
            COUNT(*) AS message_pairs,
            MAX(m.created_at) AS updated_at
          FROM messages AS m
          WHERE m.user_id = ?1
          GROUP BY m.conversation_id
          ORDER BY updated_at DESC, m.conversation_id DESC
          LIMIT 31 OFFSET ?2
        `).bind(user.id, offset).all();

        return send({
          chats: results.slice(0, 30),
          nextOffset: results.length > 30 ? offset + 30 : null
        });
      } catch (error) {
        console.error("Chat history error:", error.message);
        return send({ error: "Couldn't load chat history." }, 503);
      }
    }
    if (url.pathname === "/api/chat") {
      if (request.method !== "POST") {
        return Response.json(
          { error: "Please send a POST request." },
          { status: 405 }
        );
      }

      const user = await getUser(request, env);

      if (!user) {
        return Response.json(
          { error: "Please sign in first." },
          { status: 401 }
        );
      }

      const { blocked, debug } = await safely(recordVisit(user, request, env), { blocked: false, debug: false });

      if (blocked) {
        return Response.json(
          { error: "Your account can't use the chat right now." },
          { status: 403 }
        );
      }

      const body = await request.json().catch(() => ({}));
      const { messages } = body;

      const conversationId = typeof body.conversationId === "string" && body.conversationId.length <= 64
        ? body.conversationId
        : crypto.randomUUID();

      const valid = Array.isArray(messages) &&
        messages.length > 0 &&
        messages.every(m => (m.role === "user" || m.role === "model") && typeof m.text === "string") &&
        messages.at(-1).role === "user" &&
        messages.at(-1).text.trim();

      if (!valid) {
        return Response.json(
          { error: "Please type a message." },
          { status: 400 }
        );
      }

      const recent = messages.slice(-20).map(m => ({ role: m.role, text: m.text.slice(0, 4000) }));

      const log = {
        user,
        text: recent.at(-1).text,
        messageNumber: messages.filter(m => m.role === "user").length,
        country: request.cf?.country,
      };
      const started = Date.now();
      const saved = { userId: user.id, conversationId, text: log.text };

      try {
        const { reply, usage } = await askGemini(recent, env);
        const ms = Date.now() - started;

        // Runs in the background
        ctx.waitUntil(notifyWebhook({ ...log, reply, usage, ms }, env));

        // Awaited so the chat page gets the ID for ratings
        const messageId = await safely(
          saveMessage({ ...saved, reply, usage, ms, refused: isRefusal(reply) }, request, env)
        );

        // Same numbers as the webhook
        const tokens = debug
          ? { total: usage.total_tokens, input: usage.total_input_tokens, output: usage.total_output_tokens }
          : undefined;

        return Response.json({ reply, messageId, conversationId, tokens });

      } catch (error) {
        console.error(error.message);
        const ms = Date.now() - started;

        ctx.waitUntil(notifyWebhook({ ...log, error, ms }, env));
        ctx.waitUntil(safely(
          saveMessage({ ...saved, ms, error: describeError(error) + ": " + error.message }, request, env)
        ));

        return Response.json(
          { error: "Gemini couldn't reply. Please try again." },
          { status: 502 }
        );
      }
    }

    return env.ASSETS.fetch(request);
  }
};