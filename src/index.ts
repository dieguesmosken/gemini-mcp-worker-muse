import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

export interface Env {
  GEMINI_API_KEY: string;
  MCP_AUTH_TOKEN: string;
  NANO_BANANA_MODEL?: string;
  MEDIA_PUBLIC_BASE_URL?: string;
  MEDIA_BUCKET?: R2Bucket;
}

const GOOGLE_BASE = "https://generativelanguage.googleapis.com/v1beta";

/* ---------------- helpers ---------------- */

function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

function isAuthorized(req: Request, env: Env): boolean {
  if (!env.MCP_AUTH_TOKEN) return false;
  const header = req.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  return timingSafeEqual(token, env.MCP_AUTH_TOKEN);
}

async function googleFetch(
  env: Env,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<any> {
  const res = await fetch(`${GOOGLE_BASE}${path}`, {
    method: init.method ?? (init.body ? "POST" : "GET"),
    headers: {
      "x-goog-api-key": env.GEMINI_API_KEY,
      "content-type": "application/json",
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!res.ok) {
    throw new Error(`Google API ${res.status}: ${JSON.stringify(json).slice(0, 2000)}`);
  }
  return json;
}

function assertPublicHttpsUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== "https:") throw new Error("Only https:// URLs are allowed");
  const host = url.hostname.toLowerCase();
  if (
    host === "localhost" || host.endsWith(".local") ||
    /^127\./.test(host) || /^10\./.test(host) ||
    /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host === "::1"
  ) throw new Error("Private/local URLs are not allowed");
  return url;
}

async function fetchAsInlineData(rawUrl: string): Promise<{ mimeType: string; data: string }> {
  const url = assertPublicHttpsUrl(rawUrl);
  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`Failed to fetch ${url}: ${res.status}`);
  const mimeType = (res.headers.get("content-type") ?? "application/octet-stream").split(";")[0];
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > 20 * 1024 * 1024) throw new Error("File too large (>20 MB). Use the Google Files API via google_raw_request.");
  let binary = "";
  for (let i = 0; i < buf.length; i += 0x8000) {
    binary += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  }
  return { mimeType, data: btoa(binary) };
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function storeMedia(
  env: Env,
  base64: string,
  mimeType: string,
  ext: string,
): Promise<{ url?: string; dataUri?: string }> {
  if (env.MEDIA_BUCKET && env.MEDIA_PUBLIC_BASE_URL) {
    const key = `${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}.${ext}`;
    await env.MEDIA_BUCKET.put(key, base64ToBytes(base64), {
      httpMetadata: { contentType: mimeType },
    });
    return { url: `${env.MEDIA_PUBLIC_BASE_URL.replace(/\/$/, "")}/${key}` };
  }
  if (env.MEDIA_BUCKET) {
    const key = `${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}.${ext}`;
    await env.MEDIA_BUCKET.put(key, base64ToBytes(base64), {
      httpMetadata: { contentType: mimeType },
    });
    // Sem URL pública configurada: devolve a chave do R2 + data URI de fallback
    return { url: `r2://${key}`, dataUri: `data:${mimeType};base64,${base64}` };
  }
  return { dataUri: `data:${mimeType};base64,${base64}` };
}

function partsOf(response: any): any[] {
  return response?.candidates?.[0]?.content?.parts ?? [];
}
function textOf(response: any): string {
  return partsOf(response).map((p) => p.text ?? "").join("");
}
function inlineOf(response: any): { mimeType: string; data: string }[] {
  return partsOf(response)
    .filter((p) => p.inlineData?.data)
    .map((p) => ({ mimeType: p.inlineData.mimeType ?? "application/octet-stream", data: p.inlineData.data }));
}

const textResult = (text: string) => ({ content: [{ type: "text" as const, text }] });

/* ---------------- MCP server ---------------- */

function createServer(env: Env): McpServer {
  const server = new McpServer({ name: "gemini-mcp-worker", version: "1.0.0" });

  // 1) Nano Banana 3 — geração e edição de imagens
  server.registerTool(
    "nano_banana_3",
    {
      description:
        "Generate or edit images with Nano Banana 3 (default gemini-nano-banana-3, configurable via NANO_BANANA_MODEL or the model argument). Supports text-to-image, image-to-image editing with reference images, aspect ratio, 1K/2K/4K/8K, transparent background and mask editing when the model supports it. Returns an R2 URL when MEDIA_BUCKET + MEDIA_PUBLIC_BASE_URL are configured, otherwise the image inline.",
      inputSchema: {
        prompt: z.string().min(1),
        model: z.string().optional().describe("Override model id, e.g. gemini-nano-banana-3, gemini-3-pro-image, gemini-2.5-flash-image, imagen-3.0-generate-002"),
        reference_image_urls: z.array(z.string().url()).max(14).optional(),
        reference_images_base64: z.array(z.object({ mime_type: z.string(), data: z.string() })).max(14).optional(),
        mask_image_url: z.string().url().optional().describe("Binary mask for inpainting, when supported"),
        aspect_ratio: z.enum(["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9", "4:1", "1:4", "8:1", "1:8"]).optional(),
        resolution: z.enum(["512", "1K", "2K", "4K", "8K"]).optional(),
        transparent_background: z.boolean().optional(),
        number_of_images: z.number().int().min(1).max(4).optional().describe("Imagen models only; Gemini image models return 1 per call"),
      },
    },
    async (args) => {
      const model = args.model ?? env.NANO_BANANA_MODEL ?? "gemini-nano-banana-3";
      const prompt = args.transparent_background
        ? `${args.prompt}\n\nTransparent background, native transparent PNG with alpha channel, no background fill.`
        : args.prompt;

      // Imagen family uses :predict instead of :generateContent
      if (model.startsWith("imagen-")) {
        const json = await googleFetch(env, `/models/${model}:predict`, {
          body: {
            instances: [{ prompt }],
            parameters: {
              sampleCount: args.number_of_images ?? 1,
              aspectRatio: args.aspect_ratio ?? "1:1",
            },
          },
        });
        const images = (json.predictions ?? []).filter((p: any) => p.bytesBase64Encoded);
        if (!images.length) return textResult(`No image returned: ${JSON.stringify(json).slice(0, 1000)}`);
        const content: any[] = [];
        for (const img of images) {
          const stored = await storeMedia(env, img.bytesBase64Encoded, "image/png", "png");
          content.push({ type: "text", text: stored.url ?? "Image generated (inline below)." });
          content.push({ type: "image", data: img.bytesBase64Encoded, mimeType: "image/png" });
        }
        return { content };
      }

      const parts: any[] = [{ text: prompt }];
      for (const url of args.reference_image_urls ?? []) {
        parts.push({ inlineData: await fetchAsInlineData(url) });
      }
      for (const img of args.reference_images_base64 ?? []) {
        parts.push({ inlineData: { mimeType: img.mime_type, data: img.data } });
      }
      if (args.mask_image_url) {
        parts.push({ text: "Use the following image as the binary inpainting mask:" });
        parts.push({ inlineData: await fetchAsInlineData(args.mask_image_url) });
      }

      const json = await googleFetch(env, `/models/${model}:generateContent`, {
        body: {
          contents: [{ role: "user", parts }],
          generationConfig: {
            responseModalities: ["TEXT", "IMAGE"],
            imageConfig: {
              ...(args.aspect_ratio ? { aspectRatio: args.aspect_ratio } : {}),
              ...(args.resolution ? { imageSize: args.resolution } : {}),
            },
          },
        },
      });

      const images = inlineOf(json);
      if (!images.length) return textResult(textOf(json) || `No image returned: ${JSON.stringify(json).slice(0, 1000)}`);
      const content: any[] = [];
      const caption = textOf(json);
      if (caption) content.push({ type: "text", text: caption });
      for (const img of images) {
        const ext = img.mimeType.includes("png") ? "png" : img.mimeType.includes("webp") ? "webp" : "jpg";
        const stored = await storeMedia(env, img.data, img.mimeType, ext);
        if (stored.url) content.push({ type: "text", text: stored.url });
        content.push({ type: "image", data: img.data, mimeType: img.mimeType });
      }
      return { content };
    },
  );

  // 2) Gemini texto / raciocínio / multimodal
  server.registerTool(
    "gemini_generate",
    {
      description: "Call a Gemini text/multimodal model (e.g. gemini-2.5-pro, gemini-2.5-flash, gemini-3-pro) with optional system instruction, temperature, thinking budget, image/document URLs and Google Search grounding.",
      inputSchema: {
        prompt: z.string().min(1),
        model: z.string().default("gemini-2.5-flash"),
        system_instruction: z.string().optional(),
        temperature: z.number().min(0).max(2).optional(),
        max_output_tokens: z.number().int().positive().optional(),
        thinking_budget: z.number().int().min(0).optional(),
        media_urls: z.array(z.string().url()).max(10).optional().describe("Images/documents/audio/video by public https URL"),
        google_search_grounding: z.boolean().optional(),
      },
    },
    async (args) => {
      const parts: any[] = [{ text: args.prompt }];
      for (const url of args.media_urls ?? []) parts.push({ inlineData: await fetchAsInlineData(url) });
      const json = await googleFetch(env, `/models/${args.model}:generateContent`, {
        body: {
          ...(args.system_instruction
            ? { systemInstruction: { parts: [{ text: args.system_instruction }] } }
            : {}),
          contents: [{ role: "user", parts }],
          generationConfig: {
            ...(args.temperature !== undefined ? { temperature: args.temperature } : {}),
            ...(args.max_output_tokens ? { maxOutputTokens: args.max_output_tokens } : {}),
            ...(args.thinking_budget !== undefined
              ? { thinkingConfig: { thinkingBudget: args.thinking_budget } }
              : {}),
          },
          ...(args.google_search_grounding ? { tools: [{ google_search: {} }] } : {}),
        },
      });
      const grounding = json.candidates?.[0]?.groundingMetadata;
      return textResult(
        textOf(json) +
          (grounding ? `\n\n--- grounding ---\n${JSON.stringify(grounding).slice(0, 3000)}` : ""),
      );
    },
  );

  // 3) Veo — vídeo (operação assíncrona)
  server.registerTool(
    "veo_generate",
    {
      description: "Start a Veo video generation (long-running operation) or poll an existing operation. Call with prompt to start; call again with operation_name to check status and get the video URL when done.",
      inputSchema: {
        prompt: z.string().optional(),
        model: z.string().default("veo-3.0-generate-001"),
        image_url: z.string().url().optional().describe("First-frame image for image-to-video"),
        aspect_ratio: z.enum(["16:9", "9:16"]).optional(),
        duration_seconds: z.number().int().min(4).max(8).optional(),
        operation_name: z.string().optional().describe("Poll this operation instead of starting a new one"),
      },
    },
    async (args) => {
      if (args.operation_name) {
        const name = args.operation_name.replace(/^\//, "");
        if (!/^[a-zA-Z0-9._\-/]+$/.test(name)) throw new Error("Invalid operation_name");
        const json = await googleFetch(env, `/${name}`);
        return textResult(JSON.stringify(json, null, 2).slice(0, 8000));
      }
      if (!args.prompt) throw new Error("prompt is required when operation_name is not given");
      const instance: any = { prompt: args.prompt };
      if (args.image_url) {
        const img = await fetchAsInlineData(args.image_url);
        instance.image = { bytesBase64Encoded: img.data, mimeType: img.mimeType };
      }
      const json = await googleFetch(env, `/models/${args.model}:predictLongRunning`, {
        body: {
          instances: [instance],
          parameters: {
            ...(args.aspect_ratio ? { aspectRatio: args.aspect_ratio } : {}),
            ...(args.duration_seconds ? { durationSeconds: args.duration_seconds } : {}),
          },
        },
      });
      return textResult(
        `Veo operation started. Poll with veo_generate(operation_name="${json.name}").\n${JSON.stringify(json).slice(0, 1000)}`,
      );
    },
  );

  // 4a) TTS
  server.registerTool(
    "gemini_tts",
    {
      description: "Text-to-speech with a Gemini TTS model. Returns audio inline and, when R2 is configured, a URL. Note: Gemini TTS returns raw PCM (audio/L16, 24kHz) wrapped here as WAV for playback.",
      inputSchema: {
        text: z.string().min(1),
        model: z.string().default("gemini-2.5-flash-preview-tts"),
        voice_name: z.string().default("Kore"),
        style_instruction: z.string().optional().describe("e.g. 'Say cheerfully:' — prepended to the text"),
      },
    },
    async (args) => {
      const json = await googleFetch(env, `/models/${args.model}:generateContent`, {
        body: {
          contents: [{ role: "user", parts: [{ text: `${args.style_instruction ?? ""} ${args.text}`.trim() }] }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: args.voice_name } } },
          },
        },
      });
      const audios = inlineOf(json);
      if (!audios.length) return textResult(`No audio returned: ${JSON.stringify(json).slice(0, 1000)}`);
      const content: any[] = [];
      for (const audio of audios) {
        const wav = pcmToWavBase64(audio.data, 24000);
        const stored = await storeMedia(env, wav, "audio/wav", "wav");
        if (stored.url) content.push({ type: "text", text: stored.url });
        content.push({ type: "audio", data: wav, mimeType: "audio/wav" });
      }
      return { content };
    },
  );

  // 4b) Análise / transcrição de áudio
  server.registerTool(
    "gemini_audio_analyze",
    {
      description: "Transcribe or analyze an audio file by public https URL (or base64) with a Gemini model.",
      inputSchema: {
        instruction: z.string().default("Transcribe this audio verbatim, then summarize it in Portuguese."),
        audio_url: z.string().url().optional(),
        audio_base64: z.object({ mime_type: z.string(), data: z.string() }).optional(),
        model: z.string().default("gemini-2.5-flash"),
      },
    },
    async (args) => {
      const parts: any[] = [{ text: args.instruction }];
      if (args.audio_url) parts.push({ inlineData: await fetchAsInlineData(args.audio_url) });
      if (args.audio_base64) parts.push({ inlineData: { mimeType: args.audio_base64.mime_type, data: args.audio_base64.data } });
      if (parts.length === 1) throw new Error("audio_url or audio_base64 is required");
      const json = await googleFetch(env, `/models/${args.model}:generateContent`, {
        body: { contents: [{ role: "user", parts }] },
      });
      return textResult(textOf(json));
    },
  );

  // 5) Embeddings
  server.registerTool(
    "gemini_embed",
    {
      description: "Generate embeddings with text-embedding-004 / gemini-embedding-001 (or another embedding model).",
      inputSchema: {
        texts: z.array(z.string().min(1)).min(1).max(100),
        model: z.string().default("gemini-embedding-001"),
        task_type: z.enum(["RETRIEVAL_QUERY", "RETRIEVAL_DOCUMENT", "SEMANTIC_SIMILARITY", "CLASSIFICATION", "CLUSTERING"]).optional(),
        output_dimensionality: z.number().int().positive().optional(),
      },
    },
    async (args) => {
      const json = await googleFetch(env, `/models/${args.model}:batchEmbedContents`, {
        body: {
          requests: args.texts.map((text) => ({
            model: `models/${args.model}`,
            content: { parts: [{ text }] },
            ...(args.task_type ? { taskType: args.task_type } : {}),
            ...(args.output_dimensionality ? { outputDimensionality: args.output_dimensionality } : {}),
          })),
        },
      });
      return textResult(JSON.stringify(json.embeddings ?? json).slice(0, 12000));
    },
  );

  // 6a) Listar modelos
  server.registerTool(
    "google_list_models",
    {
      description: "List models available to your Google API key (GET /v1beta/models). Use this to confirm exact model IDs, e.g. whether gemini-nano-banana-3 is enabled on your key.",
      inputSchema: {
        page_size: z.number().int().min(1).max(1000).default(200),
        filter_contains: z.string().optional().describe("Only return models whose name contains this text"),
      },
    },
    async (args) => {
      const json = await googleFetch(env, `/models?pageSize=${args.page_size}`);
      let models = json.models ?? [];
      if (args.filter_contains) {
        models = models.filter((m: any) => JSON.stringify(m).toLowerCase().includes(args.filter_contains!.toLowerCase()));
      }
      return textResult(JSON.stringify(models, null, 2).slice(0, 12000));
    },
  );

  // 6b) Raw request (restrito ao host oficial da Gemini API)
  server.registerTool(
    "google_raw_request",
    {
      description:
        "Call any Gemini API REST endpoint without changing this Worker. Host is fixed to generativelanguage.googleapis.com; path must start with /v1beta/ or /v1/ (e.g. /v1beta/models, /v1beta/files, /v1beta/models/gemini-2.5-flash:generateContent). The API key is injected server-side and never returned.",
      inputSchema: {
        method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).default("GET"),
        path: z.string().regex(/^\/(v1beta|v1)\/[A-Za-z0-9._\-/:]+(\?[A-Za-z0-9._\-=&%]+)?$/),
        body: z.record(z.string(), z.unknown()).optional(),
      },
    },
    async (args) => {
      if (args.path.includes("..")) throw new Error("Invalid path");
      const json = await googleFetch(env, args.path.replace(/^\/v1beta/, ""), {
        method: args.method,
        body: args.body,
      });
      return textResult(JSON.stringify(json, null, 2).slice(0, 12000));
    },
  );

  return server;
}

/** Wrap raw little-endian PCM16 in a WAV header so players accept it. */
function pcmToWavBase64(pcmBase64: string, sampleRate: number): string {
  const pcm = base64ToBytes(pcmBase64);
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const writeStr = (off: number, s: string) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, "RIFF"); view.setUint32(4, 36 + pcm.length, true); writeStr(8, "WAVE");
  writeStr(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
  view.setUint16(22, 1, true); view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  writeStr(36, "data"); view.setUint32(40, pcm.length, true);
  const out = new Uint8Array(44 + pcm.length);
  out.set(new Uint8Array(header), 0);
  out.set(pcm, 44);
  let binary = "";
  for (let i = 0; i < out.length; i += 0x8000) binary += String.fromCharCode(...out.subarray(i, i + 0x8000));
  return btoa(binary);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return Response.json({ ok: true, service: "gemini-mcp-worker" });
    }
    if (url.pathname !== "/mcp") {
      return new Response("Not found. MCP endpoint is POST /mcp", { status: 404 });
    }
    if (!isAuthorized(request, env)) {
      return new Response("Unauthorized", {
        status: 401,
        headers: { "WWW-Authenticate": 'Bearer realm="gemini-mcp-worker"' },
      });
    }
    if (request.method !== "POST") {
      return new Response("Method not allowed (stateless server: POST only)", { status: 405 });
    }

    // Stateless: novo server + transport por requisição (requisito do SDK >= 1.26)
    const server = createServer(env);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    return transport.handleRequest(request);
  },
};
