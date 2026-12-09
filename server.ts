import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI, Type } from "@google/genai";

const isQuotaOrAuthError = (error: any): boolean => {
  const msg = (typeof error === 'string' ? error : (error?.message || JSON.stringify(error) || "")).toLowerCase();
  return (
    error?.status === 429 ||
    error?.status === 402 ||
    error?.status === 401 ||
    error?.error?.code === 429 ||
    error?.error?.code === 402 ||
    error?.error?.code === 401 ||
    msg.includes('quota') ||
    msg.includes('resource_exhausted') ||
    msg.includes('prepayment') ||
    msg.includes('depleted') ||
    msg.includes('rate limit') ||
    msg.includes('429') ||
    msg.includes('402') ||
    msg.includes('unauthenticated') ||
    msg.includes('invalid authentication') ||
    msg.includes('invalid api key') ||
    msg.includes('api key not valid')
  );
};

// Helper to normalize various date formats to ISO YYYY-MM-DD
function normalizeToIsoDate(dateStr: string): string {
  if (!dateStr || typeof dateStr !== 'string') return '';
  const trimmed = dateStr.trim();
  if (['n/a', 'none', 'unknown', 'null', 'undefined', '-'].includes(trimmed.toLowerCase())) return '';
  
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  
  const parts = trimmed.split(/[\/\-\.\s]+/);
  if (parts.length === 3) {
    if (parts[0].length === 4) {
      const y = parts[0];
      const m = parts[1].padStart(2, '0');
      const d = parts[2].padStart(2, '0');
      return `${y}-${m}-${d}`;
    }
    if (parts[2].length === 4) {
      const y = parts[2];
      const p0 = parseInt(parts[0], 10);
      const p1 = parseInt(parts[1], 10);
      let m = p1;
      let d = p0;
      if (p0 <= 12 && p1 > 12) {
        m = p0;
        d = p1;
      }
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  const parsed = Date.parse(trimmed);
  if (!isNaN(parsed)) {
    const d = new Date(parsed);
    return d.toISOString().split('T')[0];
  }
  return '';
}

/**
 * Strips data URL prefixes (data:image/jpeg;base64,) to extract clean raw base64 data.
 */
function cleanBase64Payload(raw: string): string {
  if (!raw || typeof raw !== 'string') return '';
  if (raw.includes(',')) {
    return raw.split(',')[1];
  }
  return raw.trim();
}

/**
 * Safely parses JSON response text from Gemini API, handling code block backticks if present.
 */
function parseGeminiJson(rawText: string): any {
  if (!rawText) return {};
  const cleaned = rawText.replace(/```json/gi, '').replace(/```/g, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch (e) {
    console.warn("Raw Gemini JSON parse failed, returning fallback:", e);
    return {};
  }
}

function formatExpressError(error: any, fallbackMessage: string): string {
  if (!error) return fallbackMessage;
  const rawMsg = typeof error === 'string' ? error : (error?.message || "");
  if (!rawMsg) return fallbackMessage;
  if (rawMsg.includes('{') && rawMsg.includes('error')) {
    try {
      const jsonStart = rawMsg.indexOf('{');
      const parsed = JSON.parse(rawMsg.substring(jsonStart));
      if (parsed?.error?.message) {
        return parsed.error.message;
      }
    } catch (e) {}
  }
  return rawMsg;
}

const generateContentWithRetry = async (ai: any, primaryModel: string, params: any) => {
  // Model queue with multiple active Gemini flash models for instant fallback during high demand spikes
  const modelQueue = Array.from(new Set([
    primaryModel,
    'gemini-2.5-flash',
    'gemini-3.8-flash',
    'gemini-flash-latest',
    'gemini-3.5-flash',
    'gemini-2.5-flash-lite'
  ])).filter(Boolean);

  let lastError: any = null;

  for (const model of modelQueue) {
    try {
      const { model: _, ...restParams } = params;
      const result: any = await ai.models.generateContent({ ...restParams, model });
      return result;
    } catch (error: any) {
      lastError = error;
      const msg = (typeof error === 'string' ? error : (error?.message || JSON.stringify(error) || "")).toLowerCase();
      console.warn(`Model ${model} execution error:`, error?.message || error);

      // If API key is invalid or unauthorized, stop retrying
      if (msg.includes('invalid api key') || msg.includes('unauthenticated') || error?.status === 401) {
        throw error;
      }
      // For high demand spikes or 429/402 limits, fall back instantly to the next model in queue
      continue;
    }
  }

  const cleanMessage = formatExpressError(lastError, "AI scanning service is currently experiencing high demand. Please try again in a moment.");
  throw new Error(cleanMessage);
};

async function startServer() {
  const app = express();
  const PORT = Number.parseInt(process.env.PORT || "8080", 10);

  // CORS middleware for Android APK and web clients
  app.use((req, res, next) => {
    res.header("Access-Control-Allow-Origin", "*");
    res.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
    res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept, Authorization");
    if (req.method === "OPTIONS") {
      return res.sendStatus(200);
    }
    next();
  });

  app.use(express.json({ limit: "50mb" }));

  // API routes FIRST
  app.get("/health", (req, res) => {
    res.json({ status: "ok" });
  });

  app.get("/api/health", (req, res) => {
    res.json({ status: "ok" });
  });

  app.post("/api/parse-receipt", async (req, res) => {
    try {
      const { image, mimeType } = req.body;
      if (!image || !mimeType) {
        return res.status(400).json({ error: "Image data and mimeType are required" });
      }

      if (!process.env.GEMINI_API_KEY) {
        return res.status(401).json({ error: "GEMINI_API_KEY is missing on the server. Please configure GEMINI_API_KEY." });
      }

      const cleanImage = cleanBase64Payload(image);

      const ai = new GoogleGenAI({
        apiKey: process.env.GEMINI_API_KEY
      });

      const response = await generateContentWithRetry(ai, 'gemini-2.5-flash', {
        contents: [
          {
            text: `Extract receipt or bank statement details into a single valid JSON object with keys:
- "amount": Total amount in numbers (or 0)
- "recipient": Name of merchant or recipient
- "date": Date of transaction in YYYY-MM-DD
- "time": Time of transaction or ""
- "paymentMethod": Method e.g. Cash, Card, M-PESA
- "reference": Receipt or transaction reference
- "type": Either "income" or "expense"
- "purchasedItems": Array of [{ "name": string, "amount": number }]

Return ONLY raw valid JSON.`
          },
          {
            inlineData: {
              data: cleanImage,
              mimeType: mimeType
            }
          }
        ]
      });

      const data = parseGeminiJson(response.text || "{}");
      if (data.date) {
        data.date = normalizeToIsoDate(data.date);
      }
      res.json(data);
    } catch (error: any) {
      if (isQuotaOrAuthError(error)) {
        return res.status(401).json({ error: "Google AI prepayment credits are depleted or quota limit reached. Please verify your GEMINI_API_KEY in AI Studio (https://ai.studio/projects)." });
      }
      console.error("Gemini parse error:", error);
      res.status(500).json({ error: formatExpressError(error, "Failed to parse receipt") });
    }
  });

  app.post("/api/scan-document", async (req, res) => {
    try {
      const { image, mimeType, supportedTypes } = req.body;
      if (!image || !mimeType) {
        return res.status(400).json({ error: "Image data and mimeType are required" });
      }

      if (!process.env.GEMINI_API_KEY) {
        return res.status(401).json({ error: "GEMINI_API_KEY is missing on the server. Please configure GEMINI_API_KEY in Cloud Run or environment." });
      }

      const cleanImage = cleanBase64Payload(image);

      const ai = new GoogleGenAI({
        apiKey: process.env.GEMINI_API_KEY
      });

      const typesList = supportedTypes || "National ID, Passport, Drivers License, Medical Insurance, Hospital Card, KRA PIN, Vehicle Insurance, Employment Card, Students Card, Shopping Card, Business License, Tax Certificate, Birth Certificate, Contract, Incorporation Certificate";

      const response = await generateContentWithRetry(ai, 'gemini-2.5-flash', {
        contents: [
          {
            text: `You are a document OCR engine. Inspect the provided document image and extract fields into a single valid JSON object with keys:
- "documentType": Classify from [${typesList}] or short descriptive category
- "documentNumber": Primary ID or document number (clean, no "ID:" prefix)
- "expiryDate": Expiration date YYYY-MM-DD or ""
- "issueDate": Issue date YYYY-MM-DD or ""
- "fullName": Full legal name or ""
- "suggestedTags": Array of 2-3 short tags e.g. ["Identification", "National ID"]

Return ONLY the raw valid JSON object without markdown code blocks.`
          },
          {
            inlineData: {
              data: cleanImage,
              mimeType: mimeType
            }
          }
        ]
      });

      const data = parseGeminiJson(response.text || "{}");
      
      if (data.expiryDate) {
        data.expiryDate = normalizeToIsoDate(data.expiryDate);
      }
      if (data.issueDate) {
        data.issueDate = normalizeToIsoDate(data.issueDate);
      }
      if (data.documentNumber && ['n/a', 'none', 'null', 'unknown', '-'].includes(data.documentNumber.toLowerCase().trim())) {
        data.documentNumber = "";
      }
      if (data.fullName && ['n/a', 'none', 'null', 'unknown', '-'].includes(data.fullName.toLowerCase().trim())) {
        data.fullName = "";
      }
      if (data.documentType && ['n/a', 'none', 'null', 'unknown', '-'].includes(data.documentType.toLowerCase().trim())) {
        data.documentType = "";
      }

      res.json(data);
    } catch (error: any) {
      if (isQuotaOrAuthError(error)) {
        return res.status(401).json({ error: "Google AI prepayment credits are depleted or quota limit reached. Please verify your GEMINI_API_KEY in AI Studio (https://ai.studio/projects)." });
      }
      console.error("Gemini document scan error:", error);
      res.status(500).json({ error: formatExpressError(error, "Failed to scan document") });
    }
  });

  app.post("/api/discover-socials", async (req, res) => {
    try {
      const { email, name } = req.body;

      if (!process.env.GEMINI_API_KEY) {
        return res.status(401).json({ error: "GEMINI_API_KEY is missing on the server. Please configure GEMINI_API_KEY." });
      }

      const ai = new GoogleGenAI({
        apiKey: process.env.GEMINI_API_KEY
      });
      
      const searchQuery = `${name} ${email || ''}`.trim();

      let response;
      try {
        response = await generateContentWithRetry(ai, 'gemini-2.5-flash', {
          contents: `Find public social media profile URLs and a public email address for "${searchQuery}". 
                     Look for LinkedIn, Twitter (X), GitHub, Instagram, Facebook, TikTok, SoundCloud, YouTube, and a personal Website.
                     Return ONLY a valid JSON object with keys: "linkedin", "twitter", "github", "instagram", "facebook", "website", "tiktok", "soundcloud", "youtube", "email".
                     Values should be the full URL. If not found, use null.`
        });
      } catch (searchError: any) {
        if (isQuotaOrAuthError(searchError)) {
          response = await generateContentWithRetry(ai, 'gemini-2.5-flash', {
            contents: `Find public social media profile URLs and a public email address for "${searchQuery}". 
                       Look for LinkedIn, Twitter (X), GitHub, Instagram, Facebook, TikTok, SoundCloud, YouTube, and a personal Website.
                       Return ONLY a valid JSON object with keys: "linkedin", "twitter", "github", "instagram", "facebook", "website", "tiktok", "soundcloud", "youtube", "email".`
          });
        } else {
          throw searchError;
        }
      }

      const data = parseGeminiJson(response.text || '{}');
      res.json({ data, sources: [] });
    } catch (error: any) {
      if (isQuotaOrAuthError(error)) {
        return res.status(401).json({ error: "Google AI prepayment credits are depleted or quota limit reached. Please verify your GEMINI_API_KEY in AI Studio (https://ai.studio/projects)." });
      }
      console.error("Gemini discover error:", error);
      res.status(500).json({ error: error?.message || "Failed to discover socials" });
    }
  });

  app.post("/api/analyze-finances", async (req, res) => {
    try {
      const { query, contextData } = req.body;
      if (!query) {
        return res.status(400).json({ error: "Query is required" });
      }

      if (!process.env.GEMINI_API_KEY) {
        return res.status(401).json({ error: "GEMINI_API_KEY is missing on the server. Please configure GEMINI_API_KEY." });
      }

      const ai = new GoogleGenAI({
        apiKey: process.env.GEMINI_API_KEY
      });

      const response = await generateContentWithRetry(ai, 'gemini-2.5-flash', {
        contents: `You are a financial AI assistant.
Here are the user's transaction records (both income and expenses): ${JSON.stringify(contextData || [])}.

User Question: "${query}"

Task: Answer the user's question based strictly on the provided financial records. 
Help them understand where they spend the most, their income sources, frequent transactions, etc.
Be concise, analytical, and helpful. Do not use markdown headers larger than h3.`
      });

      res.json({ answer: response.text || "No analysis available." });
    } catch (error: any) {
      if (isQuotaOrAuthError(error)) {
        return res.status(401).json({ error: "Google AI prepayment credits are depleted or quota limit reached. Please verify your GEMINI_API_KEY in AI Studio (https://ai.studio/projects)." });
      }
      console.error("Gemini finances error:", error);
      res.status(500).json({ error: error?.message || "Failed to analyze finances" });
    }
  });

  app.post("/api/analyze-journal", async (req, res) => {
    try {
      const { query, contextData } = req.body;
      if (!query) {
        return res.status(400).json({ error: "Query is required" });
      }

      if (!process.env.GEMINI_API_KEY) {
        return res.status(401).json({ error: "GEMINI_API_KEY is missing on the server. Please configure GEMINI_API_KEY." });
      }

      const ai = new GoogleGenAI({
        apiKey: process.env.GEMINI_API_KEY
      });

      const response = await generateContentWithRetry(ai, 'gemini-2.5-flash', {
        contents: `You are a personal journal assistant.
Here are the user's journal entries: ${JSON.stringify(contextData || [])}.

User Question: "${query}"

Task: Answer the user's question based strictly on the provided journal entries. 
If the user asks to "retrieve" something, summarize it. 
Always mention the date of the entry you are referencing.
Keep it concise and helpful.`
      });

      res.json({ answer: response.text || "No insights found." });
    } catch (error: any) {
      if (isQuotaOrAuthError(error)) {
        return res.status(401).json({ error: "Google AI prepayment credits are depleted or quota limit reached. Please verify your GEMINI_API_KEY in AI Studio (https://ai.studio/projects)." });
      }
      console.error("Gemini journal error:", error);
      res.status(500).json({ error: error?.message || "Failed to analyze journal" });
    }
  });

  app.post("/api/wallet-voice", async (req, res) => {
    try {
      const { audio, mimeType } = req.body;
      if (!audio) {
        return res.status(400).json({ error: "Audio data is required" });
      }

      if (!process.env.GEMINI_API_KEY) {
        return res.status(401).json({ error: "GEMINI_API_KEY is missing on the server. Please configure GEMINI_API_KEY." });
      }

      const cleanAudio = cleanBase64Payload(audio);

      const ai = new GoogleGenAI({
        apiKey: process.env.GEMINI_API_KEY
      });

      const response = await generateContentWithRetry(ai, 'gemini-2.5-flash', {
        contents: [
          { inlineData: { mimeType: mimeType || 'audio/webm', data: cleanAudio } },
          { text: "Listen to the user. If they say 'Hey Wallet' AND ask to scan, extract, or read the document details, return JSON { action: 'SCAN' }. Otherwise return { action: 'NONE' }." }
        ]
      });

      const result = parseGeminiJson(response.text || '{}');
      res.json(result);
    } catch (error: any) {
      if (isQuotaOrAuthError(error)) {
        return res.status(401).json({ error: "Google AI prepayment credits are depleted or quota limit reached. Please verify your GEMINI_API_KEY in AI Studio (https://ai.studio/projects)." });
      }
      console.error("Gemini voice error:", error);
      res.status(500).json({ error: error?.message || "Failed to process voice" });
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*all', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on 0.0.0.0:${PORT}`);
  });
}

startServer();
