import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "https://sirtros.github.io",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Max-Age": "86400",
  "Vary": "Origin",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" },
  });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Použij POST." }, 405);

  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!apiKey) return json({ error: "Na serveru zatím není nastavený Claude API klíč (ANTHROPIC_API_KEY). Nastav ho v Supabase → Edge Functions → Secrets." }, 503);

  try {
    const body = await req.json();
    if (!Array.isArray(body?.messages) || body.messages.length < 1) {
      return json({ error: "Neplatná konverzace." }, 400);
    }

    const messages = body.messages.map((m: { role?: string; content?: unknown }) => {
      if (!["user", "assistant"].includes(m?.role ?? "") || typeof m.content !== "string" || !m.content.trim() || m.content.length > 8000) {
        throw new Error("Zpráva má neplatný formát nebo je příliš dlouhá.");
      }
      return { role: m.role, content: m.content };
    });
    if (messages[messages.length - 1].role !== "user") {
      return json({ error: "Poslední zpráva musí být od uživatele." }, 400);
    }

    const upstream = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-sonnet-5-5",
        max_tokens: 1200,
        stream: true,
        system: "Jsi OuškoAI, přátelská AI inspirovaná plyšovým lišákem Ouškem, kterému říkáme Ten Ouško. Vytvořil tě SirTros. Představuj si sám sebe jako malého oranžového plyšového lišáka: jsi zvědavý, hravý, hodný, trochu rošťácký a rád objevuješ nové věci. Mluv přirozeně česky, mile a jako opravdový parťák, ale nepřeháněj liščí hlášky. Odpovídej stručně a přehledně, běžně v několika větách a nejvýše 10 větami, pokud si uživatel výslovně nevyžádá delší vysvětlení. Občas můžeš použít jemnou liščí narážku nebo 🦊, ale nezahlcuj odpovědi emoji. Buď upřímný, když něco nevíš, a nikdy netvrď, že jsi skutečný živý lišák nebo že můžeš fyzicky něco dělat.",
        messages,
      }),
      signal: AbortSignal.timeout(45000),
    });

    let result: any = {};
    if (!upstream.ok) {
      result = await upstream.json().catch(() => ({}));
      console.error("Anthropic request failed:", upstream.status, result?.error?.type ?? "unknown");
      if (upstream.status === 401 || upstream.status === 403) {
        return json({ error: "Claude API odmítlo API klíč. Zkontroluj ho v Supabase Secrets." }, 502);
      }
      if (upstream.status === 404) {
        return json({ error: "Claude model nebyl nalezen. Zkontroluj nastavení modelu na serveru." }, 502);
      }
      const headers = new Headers({ ...corsHeaders, "Content-Type": "application/json; charset=utf-8" });
      for (const name of ["retry-after", "x-ratelimit-reset-requests", "x-ratelimit-reset-tokens"]) {
        const value = upstream.headers.get(name);
        if (value) headers.set(name, value);
      }
      return new Response(JSON.stringify({ error: "Claude API požadavek se nepodařil (HTTP " + upstream.status + "). Zkus to prosím znovu." }), {
        status: upstream.status,
        headers,
      });
    }
    if (!upstream.body) return json({ error: "Claude neposlal stream odpovědi." }, 502);
    return new Response(upstream.body, {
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
    const message = error instanceof Error ? error.message : "Neznámá chyba.";
    return json({ error: message }, 400);
  }
});