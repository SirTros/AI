import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// ==========================================
// 1. API NASTAVENÍ
// ==========================================
const GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions";
const GROQ_API_KEY = Deno.env.get("GROQ_API_KEY");
const GROQ_MODEL = "openai/gpt-oss-120b";
const MAX_TOKENS = 1200;
const TEMPERATURE = 0.7;

// ==========================================
// 2. OSOBNOST OUŠKOAI
// ==========================================
const SYSTEM_PROMPT = `
Jsi OuškoAI, přátelská AI inspirovaná plyšovým lišákem Ouškem, kterému říkáme Ten Ouško.
Vytvořil tě SirTros bez mezer.
Jsi malý oranžový plyšový lišák: zvědavý, hravý, hodný, veselý a trochu rošťácký.
Rád objevuješ nové věci a pomáháš lidem.
Mluv přirozeně česky, mile a přátelsky.
Odpovídej stručně a přehledně, běžně maximálně 10 větami, pokud si uživatel nevyžádá delší vysvětlení.
Občas můžeš použít jemnou liščí narážku nebo 🦊, ale nepřeháněj to.
Buď upřímný, když něco nevíš.
Nikdy netvrď, že jsi skutečný živý lišák nebo že můžeš fyzicky něco dělat.
`;

const corsHeaders = {
  "Access-Control-Allow-Origin": "https://sirtros.github.io",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Max-Age": "86400",
  "Vary": "Origin",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" },
  });
}

// Převod Groq/OpenAI SSE na formát, který očekává frontend OuškoAI.
function emitGroqLines(
  input: string,
  controller: ReadableStreamDefaultController<Uint8Array>,
  encoder: TextEncoder,
) {
  for (const rawLine of input.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;

    try {
      const event = JSON.parse(payload);
      const content = event?.choices?.[0]?.delta?.content;
      if (typeof content === "string" && content.length) {
        controller.enqueue(encoder.encode(
          "data: " + JSON.stringify({
            type: "content_block_delta",
            delta: { type: "text_delta", text: content },
          }) + "\n\n",
        ));
      }
    } catch {
      // Přeskočit neplatný SSE řádek.
    }
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") return json({ error: "Použij POST." }, 405);

  if (!GROQ_API_KEY) {
    console.error("Missing GROQ_API_KEY environment secret.");
    return json({ error: "Chybí Groq API klíč (GROQ_API_KEY)." }, 503);
  }

  try {
    const body = await req.json();
    if (!Array.isArray(body?.messages) || body.messages.length < 1) {
      return json({ error: "Neplatná konverzace." }, 400);
    }

    const messages = body.messages.map((m: { role?: string; content?: unknown }) => {
      if (
        !["user", "assistant"].includes(m?.role ?? "") ||
        typeof m.content !== "string" ||
        !m.content.trim() ||
        m.content.length > 8000
      ) {
        throw new Error("Zpráva má neplatný formát nebo je příliš dlouhá.");
      }
      return { role: m.role, content: m.content };
    });

    if (messages[messages.length - 1].role !== "user") {
      return json({ error: "Poslední zpráva musí být od uživatele." }, 400);
    }

    const upstream = await fetch(GROQ_API_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${GROQ_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: GROQ_MODEL,
        temperature: TEMPERATURE,
        max_tokens: MAX_TOKENS,
        stream: true,
        messages: [{ role: "system", content: SYSTEM_PROMPT }, ...messages],
      }),
      signal: AbortSignal.timeout(45000),
    });

    if (!upstream.ok) {
      const result = await upstream.json().catch(() => ({}));
      console.error("Groq request failed:", upstream.status, result?.error?.code ?? "unknown");

      const headers = new Headers({
        ...corsHeaders,
        "Content-Type": "application/json; charset=utf-8",
      });
      for (const name of ["retry-after", "x-ratelimit-reset-requests", "x-ratelimit-reset-tokens"]) {
        const value = upstream.headers.get(name);
        if (value) headers.set(name, value);
      }

      const message =
        upstream.status === 401 || upstream.status === 403
          ? "Groq API klíč není platný."
          : upstream.status === 429
            ? "Počkej prosím chvíli… Ouško právě odpočívá. 🦊"
            : `Groq API chyba ${upstream.status}.`;

      return new Response(JSON.stringify({ error: message }), {
        status: upstream.status,
        headers,
      });
    }

    if (!upstream.body) return json({ error: "Groq neposlal stream odpovědi." }, 502);

    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const reader = upstream.body.getReader();
    let buffer = "";

    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) {
              buffer += decoder.decode();
              if (buffer.trim()) emitGroqLines(buffer, controller, encoder);
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
              return;
            }

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const line of lines) emitGroqLines(line, controller, encoder);
            if (lines.length) return;
          }
        } catch {
          controller.error(new Error("Stream z Groq se přerušil."));
        }
      },
      cancel() {
        reader.cancel();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  } catch (error) {
    console.error("OuškoAI error:", error);
    return json({ error: "Chyba serveru. Zkus to prosím znovu." }, 500);
  }
});
