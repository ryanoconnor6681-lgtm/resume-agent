// Netlify serverless function to proxy OpenAI Assistants v2 safely.
// Endpoint (after deploy): https://YOUR-SITE.netlify.app/.netlify/functions/resume-agent

export async function handler(event) {
  // CORS preflight
  if (event.httpMethod === "OPTIONS") {
    return {
      statusCode: 200,
      headers: corsHeaders(),
      body: ""
    };
  }

  if (event.httpMethod !== "POST") {
    return json(405, { error: "Method not allowed" });
  }

  if (!process.env.OPENAI_API_KEY) {
    return json(500, { error: "OPENAI_API_KEY not set in Netlify env vars" });
  }

  try {
    const { assistant_id, thread_id, message } = JSON.parse(event.body || "{}");
    if (!assistant_id || !message) {
      return json(400, { error: "assistant_id and message required" });
    }

    const base = "https://api.openai.com/v1";
    const headers = {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${process.env.OPENAI_API_KEY}`,
      "OpenAI-Beta": "assistants=v2"
    };

    // 1) Create or reuse thread
    let tid = (thread_id && /^thread_/.test(thread_id)) ? thread_id : null;
    if (!tid) {
      const t = await fetch(`${base}/threads`, { method: "POST", headers, body: JSON.stringify({}) });
      const tj = await t.json();
      if (!t.ok) return proxyError(t.status, tj);
      tid = tj.id;
    }

    // 2) Add user message (v2 content shape)
    const m = await fetch(`${base}/threads/${tid}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ role: "user", content: [{ type: "text", text: message }] })
    });
    const mj = await m.json();
    if (!m.ok) return proxyError(m.status, mj);

    // 3) Create a run
    const r = await fetch(`${base}/threads/${tid}/runs`, {
      method: "POST",
      headers,
      body: JSON.stringify({ assistant_id })
    });
    const rj = await r.json();
    if (!r.ok) return proxyError(r.status, rj);

    // 4) Poll until complete
    let status = rj.status;
    const sleep = (ms) => new Promise(res => setTimeout(res, ms));
    while (status === "queued" || status === "in_progress" || status === "requires_action") {
      await sleep(800);
      const pr = await fetch(`${base}/threads/${tid}/runs/${rj.id}`, { headers });
      const prj = await pr.json();
      if (!pr.ok) return proxyError(pr.status, prj);
      status = prj.status;
      if (["failed","cancelled","expired"].includes(status)) {
        return json(500, { error: `Run ${status}` });
      }
    }

    // 5) Fetch newest assistant message
    const lm = await fetch(`${base}/threads/${tid}/messages?limit=50&order=desc`, { headers });
    const lmj = await lm.json();
    if (!lm.ok) return proxyError(lm.status, lmj);

    const list = Array.isArray(lmj.data) ? lmj.data : [];
    const assistantMsg = list.find(m => m.role === "assistant");

    let reply = "";
    if (assistantMsg?.content?.length) {
      const parts = [];
      for (const block of assistantMsg.content) {
        if (block?.type === "text" && block.text?.value) parts.push(block.text.value);
        else if (block?.type === "tool_result" && block.tool_result?.output_text) {
          parts.push([].concat(block.tool_result.output_text).join("\n"));
        }
      }
      reply = parts.join("\n\n");
    }

    return json(200, { thread_id: tid, reply: reply || "No text reply found." });

  } catch (e) {
    return json(500, { error: e?.message || "Unknown error" });
  }
}

// ---- helpers ----
function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Content-Type": "application/json"
  };
}
function json(statusCode, obj) {
  return { statusCode, headers: corsHeaders(), body: JSON.stringify(obj) };
}
function proxyError(status, payload) {
  return json(status, payload || { error: "Upstream error" });
}