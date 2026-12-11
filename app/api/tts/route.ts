import { NextResponse } from "next/server";
import { getUser } from "@/lib/auth";
import { AI_VOICE_IDS, DEFAULT_AI_VOICE } from "@/lib/tts-voices";

export const maxDuration = 60;

const env = (name: string) => process.env[name] ?? process.env[name.toLowerCase()];

// Gemini returns raw 16-bit mono PCM; browsers need a WAV header to decode it.
function wavFromPcm(pcm: Buffer, sampleRate: number): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVE", 8);
  h.write("fmt ", 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

type GeminiPart = { inlineData?: { data?: string; mimeType?: string } };

type SynthResult = { status: number; wav: Buffer | null; reason: string };

async function synth(model: string, key: string, text: string, voice: string, timeoutMs: number): Promise<SynthResult> {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "x-goog-api-key": key, "content-type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
      },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const j = await res.json().catch(() => null);
    const reason = String(j?.error?.message ?? "").replace(/\s+/g, " ").slice(0, 220);
    console.error(`[tts] ${model} -> ${res.status} ${reason}`);
    return { status: res.status, wav: null, reason };
  }

  const json = await res.json();
  const parts: GeminiPart[] = json.candidates?.[0]?.content?.parts ?? [];
  const inline = parts.find((p) => p.inlineData?.data)?.inlineData;
  if (!inline?.data) return { status: 502, wav: null, reason: "Google haikurudisha sauti." };
  const rate = Number(/rate=(\d+)/.exec(inline.mimeType ?? "")?.[1] ?? 24000);
  return { status: 200, wav: wavFromPcm(Buffer.from(inline.data, "base64"), rate), reason: "" };
}

// Asks Google which text-to-speech models this key can really use (names change over time).
let discovered: string[] | null = null;
async function discoverTtsModels(key: string): Promise<string[]> {
  if (discovered) return discovered;
  try {
    const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", {
      headers: { "x-goog-api-key": key },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return [];
    const j = await res.json();
    const names: string[] = (j.models ?? [])
      .filter((m: { name?: string; supportedGenerationMethods?: string[] }) =>
        /tts/i.test(m.name ?? "") && (m.supportedGenerationMethods ?? []).includes("generateContent")
      )
      .map((m: { name: string }) => m.name.replace(/^models\//, ""));
    // flash models first (cheaper, bigger free limits)
    names.sort((a, b) => Number(/flash/i.test(b)) - Number(/flash/i.test(a)));
    discovered = names;
    return names;
  } catch {
    return [];
  }
}

export async function POST(req: Request) {
  const { user } = await getUser();
  if (!user) return NextResponse.json({ error: "Ingia kwanza." }, { status: 401 });

  const key = env("GEMINI_API_KEY");
  if (!key) return NextResponse.json({ error: "Funguo ya Gemini haijawekwa." }, { status: 503 });

  const body = await req.json().catch(() => ({}));
  let spoken = String(body.text ?? "").trim().slice(0, 1800);
  if (!spoken) return NextResponse.json({ error: "Hakuna maneno ya kusoma." }, { status: 400 });
  // A sentence that ends with punctuation lets the voice finish cleanly (no trailing noise).
  if (!/[.!?…]$/.test(spoken)) spoken += ".";
  const voice = AI_VOICE_IDS.includes(body.voice) ? (body.voice as string) : DEFAULT_AI_VOICE;
  const style = String(body.style ?? "").trim().slice(0, 160);
  // Natural-language style steers the delivery (e.g. "in a melodic, rhythmic way").
  const text = style ? `Say ${style}: ${spoken}` : spoken;

  const models = Array.from(
    new Set([env("GEMINI_TTS_MODEL") ?? "gemini-3.1-flash-tts-preview", env("GEMINI_TTS_FALLBACK_MODEL") ?? "gemini-2.5-flash-preview-tts"])
  );

  // Vercel stops this function after 60 s and then answers with an empty 504. We keep our own time budget,
  // so we always answer with a clear message before that happens.
  const started = Date.now();
  const remaining = () => 54000 - (Date.now() - started);

  let lastStatus = 502;
  let lastReason = "";
  let limited = false;
  const tried = new Set<string>();

  const attempt = async (model: string) => {
    if (tried.has(model)) return null;
    const ms = Math.min(42000, remaining() - 1500);
    if (ms < 6000) return null; // not enough time left for another try
    tried.add(model);
    try {
      const out = await synth(model, key, text, voice, ms);
      if (out.wav) {
        return new NextResponse(new Uint8Array(out.wav), {
          headers: { "Content-Type": "audio/wav", "Cache-Control": "private, max-age=3600" },
        });
      }
      lastStatus = out.status;
      lastReason = out.reason;
      if (out.status === 429) limited = true;
    } catch {
      lastStatus = 504;
      lastReason = "Google ilichelewa kujibu.";
    }
    return null;
  };

  // 1) the configured models, 2) every TTS model Google lists for this key (handles renamed / retired models)
  for (const model of models) {
    const ok = await attempt(model);
    if (ok) return ok;
    if ([401, 403].includes(lastStatus)) break; // a bad key will not improve with another model
  }
  // Only look for other models when the configured ones do not exist (404 / 400), never after a slow answer.
  if ([400, 404].includes(lastStatus) && !limited && remaining() > 14000) {
    for (const model of (await discoverTtsModels(key)).slice(0, 3)) {
      const ok = await attempt(model);
      if (ok) return ok;
      if (limited) break;
    }
  }

  if (limited) {
    return NextResponse.json(
      {
        error:
          "Kikomo cha sauti ya AI kimefika (huduma ya bure ina idadi ndogo ya maombi kwa siku). Kikomo cha siku huwekwa upya karibu saa 10 hadi 11 asubuhi kwa saa za Tanzania, au washa billing kwenye Google AI Studio.",
      },
      { status: 429 }
    );
  }
  const why = lastReason ? ` Sababu kutoka Google (${lastStatus}): ${lastReason}` : ` (msimbo ${lastStatus})`;
  const message =
    lastStatus === 401 || lastStatus === 403
      ? `Funguo ya Gemini haikubaliwi kwa huduma ya sauti.${why}`
      : lastStatus === 404
        ? `Modeli ya sauti haipatikani kwenye funguo yako.${why}`
        : lastStatus === 504
          ? "Google imechelewa kujibu sauti. Maneno ya eneo hili yanaweza kuwa marefu, au huduma ina kasi ndogo sasa. Jaribu tena."
        : `Huduma ya sauti ya AI imeshindikana.${why}`;
  return NextResponse.json({ error: message }, { status: 503 });
}
