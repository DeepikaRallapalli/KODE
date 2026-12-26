import express from 'express';
import http from 'http';
import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import nodemailer from 'nodemailer';
import { fileURLToPath } from 'url';
import { WebSocket, WebSocketServer } from 'ws';
import { GoogleGenAI, Modality, type LiveServerMessage } from '@google/genai';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const defaultJsonParser = express.json({ limit: '2mb' });
app.use((req, res, next) => {
  if (req.path === '/api/transcribe-audio') return next();
  return defaultJsonParser(req, res, next);
});

const PORT = Number(process.env.PORT) || 3000;

// Module-scope v1beta Gemini clients for audio transcription and Live API
const geminiApiKey = process.env.GEMINI_API_KEY;
const audioAi = geminiApiKey
  ? new GoogleGenAI({
      apiKey: geminiApiKey,
      httpOptions: {
        apiVersion: 'v1beta',
        headers: { 'User-Agent': 'aistudio-build' },
      },
    })
  : null;

const liveAi = geminiApiKey
  ? new GoogleGenAI({
      apiKey: geminiApiKey,
      httpOptions: {
        apiVersion: 'v1beta',
        headers: { 'User-Agent': 'aistudio-build' },
      },
    })
  : null;

function getAudioGeminiClient(): GoogleGenAI {
  if (audioAi) return audioAi;
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in the server environment.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      apiVersion: 'v1beta',
      headers: { 'User-Agent': 'aistudio-build' },
    },
  });
}

function getLiveGeminiClient(): GoogleGenAI {
  if (liveAi) return liveAi;
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in the server environment.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      apiVersion: 'v1beta',
      headers: { 'User-Agent': 'aistudio-build' },
    },
  });
}

const MAX_AUDIO_BASE64_CHARS = 20 * 1024 * 1024; // ~15 MB raw audio
const MIME_NORMALIZATION: Record<string, string> = {
  'audio/mp3': 'audio/mpeg',
  'audio/mpeg': 'audio/mpeg',
  'audio/wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/x-wav': 'audio/wav',
  'audio/webm': 'audio/webm',
  'audio/ogg': 'audio/ogg',
  'audio/mp4': 'audio/mp4',
  'audio/m4a': 'audio/mp4',
  'audio/x-m4a': 'audio/mp4',
  'audio/aac': 'audio/aac',
  'audio/flac': 'audio/flac',
  'audio/x-flac': 'audio/flac',
};

function normalizeAudioMimeType(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const base = raw.split(';')[0]?.trim().toLowerCase() ?? '';
  return MIME_NORMALIZATION[base] ?? null;
}

const PERSONAL_DOMAINS = new Set([
  'gmail.com',
  'yahoo.com',
  'yahoo.in',
  'hotmail.com',
  'outlook.com',
  'icloud.com',
  'rediffmail.com',
  'proton.me',
  'live.com',
  'aol.com',
]);

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_COOLDOWN_MS = 30 * 1000;
const OTP_MAX_ATTEMPTS = 5;

interface OtpRecord {
  hash: string;
  expiresAt: number;
  attempts: number;
  lastSentAt: number;
}

const otpStore = new Map<string, OtpRecord>();

function hashOtp(email: string, code: string): string {
  return crypto.createHash('sha256').update(`${email}:${code}`).digest('hex');
}

function isSmtpConfigured(): boolean {
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

function getSmtpTransporter() {
  const port = Number(process.env.SMTP_PORT) || 587;
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: port === 465,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });
}

function normalizeWorkEmail(raw: unknown): { email?: string; error?: string } {
  if (typeof raw !== 'string') return { error: 'Enter a valid work email address.' };
  const email = raw.trim().toLowerCase();
  const parts = email.split('@');
  if (parts.length !== 2 || !parts[0] || !parts[1].includes('.')) {
    return { error: 'Enter a valid work email address.' };
  }
  if (PERSONAL_DOMAINS.has(parts[1])) {
    return { error: 'Personal email IDs are not accepted. Use your pharma work email.' };
  }
  return { email };
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in the server environment.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

function getErrorStatus(err: unknown): { status: number; message: string } {
  const msg = err instanceof Error ? err.message : 'Unexpected server error.';
  if (msg.includes('GEMINI_API_KEY')) {
    return { status: 503, message: msg };
  }
  if (/API_KEY_INVALID|INVALID_ARGUMENT/i.test(msg)) {
    return { status: 400, message: 'The configured API key appears invalid. Please check Settings > Secrets.' };
  }
  if (/PERMISSION_DENIED|403/i.test(msg)) {
    return { status: 403, message: 'Gemini API access was denied. Please check your API key in Settings > Secrets.' };
  }
  if (/RESOURCE_EXHAUSTED|429/i.test(msg)) {
    return { status: 429, message: 'Gemini API quota was reached. Please wait a moment and try again.' };
  }
  return { status: 500, message: msg };
}

const parsedEntrySchema = {
  type: 'object',
  properties: {
    priority: { type: 'string', description: 'Optional updated Today\'s One Priority if mentioned, else empty string.' },
    kpis: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          brandName: { type: 'string' },
          salesNote: { type: 'string' },
          whatMovedAndWhy: { type: 'string' },
          competitorMove: {
            type: 'string',
            enum: ['Launch', 'Price', 'Campaign', 'Field tip', 'None'],
          },
          competitorDetail: { type: 'string' },
          confidenceFlag: { type: 'string' },
        },
        required: ['brandName', 'whatMovedAndWhy', 'competitorMove', 'competitorDetail', 'confidenceFlag'],
      },
    },
    approvals: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          item: { type: 'string' },
          brandNames: { type: 'array', items: { type: 'string' } },
          brandUncertain: { type: 'boolean' },
          mlrStatus: { type: 'string' },
          agency: { type: 'string' },
          status: { type: 'string', enum: ['In MLR', 'Approved', 'Changes', 'Pending'] },
          confidenceNote: { type: 'string' },
        },
        required: ['item', 'brandNames', 'brandUncertain', 'mlrStatus', 'agency', 'status'],
      },
    },
    budgetCommitted: {
      type: 'object',
      properties: {
        amountInr: { type: 'number', description: 'Committed budget amount in Indian Rupees (0 if not mentioned).' },
        appliedTo: { type: 'string', description: 'What the budget is applied to (e.g. Q1 campaign).' },
        brandNames: { type: 'array', items: { type: 'string' } },
        brandUncertain: { type: 'boolean' },
      },
      required: ['amountInr', 'appliedTo', 'brandNames', 'brandUncertain'],
    },
    asks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          team: { type: 'string', enum: ['Medical', 'Regulatory', 'Supply', 'Sales', 'Finance'] },
          text: { type: 'string' },
          brandNames: { type: 'array', items: { type: 'string' } },
          brandUncertain: { type: 'boolean' },
          confidenceFlag: { type: 'string' },
        },
        required: ['team', 'text', 'brandNames', 'brandUncertain'],
      },
    },
    decisions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          decision: { type: 'string' },
          why: { type: 'string' },
          agreedBy: { type: 'string' },
          brandNames: { type: 'array', items: { type: 'string' } },
          brandUncertain: { type: 'boolean' },
        },
        required: ['decision', 'why', 'agreedBy', 'brandNames', 'brandUncertain'],
      },
    },
    fieldFeedback: { type: 'string' },
    kolInsight: { type: 'string' },
    actions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          owner: { type: 'string' },
          ownerUncertain: { type: 'boolean' },
          dueDate: { type: 'string' },
          brandNames: { type: 'array', items: { type: 'string' } },
          brandUncertain: { type: 'boolean' },
        },
        required: ['text', 'owner', 'ownerUncertain', 'dueDate', 'brandNames', 'brandUncertain'],
      },
    },
    waitingOn: { type: 'string' },
    wrapUpSummary: { type: 'string' },
    flaggedTerms: {
      type: 'array',
      items: { type: 'string' },
      description: 'Exact short substrings from the raw transcript that need user verification (ambiguous numbers, jargon, owner, brand, or due date).',
    },
  },
  required: [
    'priority',
    'kpis',
    'approvals',
    'budgetCommitted',
    'asks',
    'decisions',
    'fieldFeedback',
    'kolInsight',
    'actions',
    'waitingOn',
    'wrapUpSummary',
    'flaggedTerms',
  ],
};

app.post('/api/auth/send-otp', async (req, res) => {
  try {
    const { email, error } = normalizeWorkEmail(req.body?.email);
    if (error || !email) {
      return res.status(400).json({ error: error || 'Invalid work email.' });
    }

    const now = Date.now();
    const existing = otpStore.get(email);
    if (existing && now - existing.lastSentAt < OTP_COOLDOWN_MS) {
      const waitSec = Math.ceil((OTP_COOLDOWN_MS - (now - existing.lastSentAt)) / 1000);
      return res.status(429).json({
        error: `Please wait ${waitSec}s before requesting another code.`,
      });
    }

    const code = String(crypto.randomInt(100000, 1000000));
    otpStore.set(email, {
      hash: hashOtp(email, code),
      expiresAt: now + OTP_TTL_MS,
      attempts: 0,
      lastSentAt: now,
    });

    if (isSmtpConfigured()) {
      const from = process.env.SMTP_FROM || process.env.SMTP_USER;
      try {
        const transporter = getSmtpTransporter();
        await transporter.sendMail({
          from,
          to: email,
          subject: `${code} is your KODE verification code`,
          text: `Your KODE Brand Manager Day Journal verification code is ${code}.\n\nThis code expires in 10 minutes. If you did not request this, you can safely ignore this email.`,
          html: `
            <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 460px; margin: 0 auto; padding: 28px; background: #FAF7F1; border: 1px solid #E4DDD0; border-radius: 14px; color: #102038;">
              <div style="font-size: 13px; letter-spacing: 0.2em; color: #1E4072; font-weight: 700;">KODE</div>
              <h2 style="margin: 10px 0 8px; font-size: 20px; color: #0C1A30;">Your verification code</h2>
              <p style="margin: 0 0 18px; font-size: 14px; color: #5A6678;">Enter this 6-digit code to sign in to your KODE Brand Manager Day Journal:</p>
              <div style="background: #0C1A30; color: #F1ECE0; font-family: ui-monospace, monospace; font-size: 28px; letter-spacing: 0.35em; text-align: center; padding: 16px; border-radius: 10px; font-weight: 700;">${code}</div>
              <p style="margin: 18px 0 0; font-size: 12px; color: #5A6678;">Expires in 10 minutes. If you didn’t request this code, please ignore this email.</p>
            </div>
          `,
        });
        return res.json({ sent: true, delivery: 'smtp', expiresInSec: OTP_TTL_MS / 1000 });
      } catch (mailErr) {
        otpStore.delete(email);
        const detail = mailErr instanceof Error ? mailErr.message : 'SMTP delivery failed.';
        return res.status(502).json({
          error: `Could not send verification email via SMTP: ${detail}`,
        });
      }
    }

    return res.json({
      sent: true,
      delivery: 'dev_preview',
      devCode: code,
      expiresInSec: OTP_TTL_MS / 1000,
      note: 'SMTP is not configured on this server yet. Use the preview code below, or add SMTP_HOST, SMTP_USER, SMTP_PASS, and SMTP_FROM to send real emails.',
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to send verification code.';
    return res.status(500).json({ error: msg });
  }
});

app.post('/api/auth/verify-otp', (req, res) => {
  const { email, error } = normalizeWorkEmail(req.body?.email);
  if (error || !email) {
    return res.status(400).json({ error: error || 'Invalid work email.' });
  }

  const rawCode = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
  if (!/^\d{6}$/.test(rawCode)) {
    return res.status(400).json({ error: 'Enter the 6-digit verification code.' });
  }

  const record = otpStore.get(email);
  if (!record) {
    return res.status(400).json({ error: 'No active code for this email. Request a new code.' });
  }

  if (Date.now() > record.expiresAt) {
    otpStore.delete(email);
    return res.status(400).json({ error: 'This code has expired. Request a new code.' });
  }

  if (record.attempts >= OTP_MAX_ATTEMPTS) {
    otpStore.delete(email);
    return res.status(429).json({ error: 'Too many failed attempts. Request a new code.' });
  }

  const expectedBuf = Buffer.from(record.hash, 'hex');
  const providedBuf = Buffer.from(hashOtp(email, rawCode), 'hex');
  const matches =
    expectedBuf.length === providedBuf.length && crypto.timingSafeEqual(expectedBuf, providedBuf);

  if (!matches) {
    record.attempts += 1;
    const remaining = OTP_MAX_ATTEMPTS - record.attempts;
    if (remaining <= 0) {
      otpStore.delete(email);
      return res.status(429).json({ error: 'Too many failed attempts. Request a new code.' });
    }
    return res.status(401).json({
      error: `Incorrect 6-digit code. ${remaining} ${remaining === 1 ? 'attempt' : 'attempts'} left.`,
    });
  }

  otpStore.delete(email);
  return res.json({ verified: true, email });
});

app.post('/api/parse-voice', async (req, res) => {
  try {
    const { transcript, brands, teamContacts, currentDateLabel } = req.body ?? {};
    if (typeof transcript !== 'string' || !transcript.trim()) {
      return res.status(400).json({ error: 'Transcript text is required.' });
    }

    const ai = getGeminiClient();
    const brandList = Array.isArray(brands) ? brands : [];
    const teamList = teamContacts && typeof teamContacts === 'object' ? teamContacts : {};

    const systemInstruction = `You are KODE, a structured voice-to-journal parser built exclusively for pharmaceutical brand managers in India.
Parse the manager's natural spoken transcript into the KODE framework:
- K (KPIs & Market Pulse): sales notes, market share, Rx trend, what moved and why, competitor moves (Launch, Price, Campaign, Field tip).
- O (Operations & Approvals): MLR/Medical approval items, agency names, Indian Rupee budget committed ("fifty k" = 50000, "2 lakh" = 200000), and cross-functional asks (Medical, Regulatory, Supply, Sales, Finance).
- D (Decisions & Insights): decisions with rationale ("why") and approver ("agreedBy"), field feedback, KOL/advisory insights.
- E (Execution & Follow-ups): next actions with owner (infer from teamContacts when clear, and set ownerUncertain=true if guessed), due date (resolve relative to ${currentDateLabel || 'Mon 11 Jan 2027'}), waiting-on items, and end-of-day wrap-up summary.

Brand tagging rules:
- Match brand name, molecule, or SKU from the portfolio: ${JSON.stringify(brandList)}.
- If an item applies to multiple brands (e.g. a shared CME), include all matching brand names.
- If the transcript is ambiguous about which brand an item belongs to (e.g. "the campaign", "sample kits", "leaflet" without naming the brand), set brandUncertain=true and leave brandNames empty (or suggest the best guess only if strongly implied).
- Always populate flaggedTerms with exact short substrings from the transcript that deserve a quick check (e.g. "fifty k", "campaign", "KOL deck", "Friday", or drug/medical jargon).
- Never invent facts not present in the transcript. Use empty strings or empty arrays when nothing was mentioned for a section.`;

    const interaction = await ai.interactions.create({
      model: 'gemini-helium',
      system_instruction: systemInstruction,
      input: `Manager team contacts: ${JSON.stringify(teamList)}\n\nRaw spoken transcript:\n"${transcript.trim()}"`,
      store: false,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: parsedEntrySchema,
      },
      generation_config: {
        thinking_level: 'low',
      },
    });

    const rawJson = interaction.output_text?.trim();
    if (!rawJson) {
      return res.status(502).json({ error: 'Gemini did not return structured JSON output.' });
    }
    const parsed = JSON.parse(rawJson);
    return res.json({ parsed });
  } catch (err) {
    const { status, message } = getErrorStatus(err);
    return res.status(status).json({ error: message });
  }
});

app.post('/api/correct-entry', async (req, res) => {
  try {
    const { currentParsed, instruction, brands } = req.body ?? {};
    if (!currentParsed || typeof instruction !== 'string' || !instruction.trim()) {
      return res.status(400).json({ error: 'Current parsed entry and correction instruction are required.' });
    }

    const ai = getGeminiClient();
    const interaction = await ai.interactions.create({
      model: 'gemini-helium',
      system_instruction: `You are KODE. Apply the brand manager's short voice correction to the existing parsed KODE JSON object.
Available brands: ${JSON.stringify(brands ?? [])}.
Examples:
- "Change budget to 60k" -> update budgetCommitted.amountInr to 60000.
- "That was for Cardiozen" -> tag the uncertain or referenced item(s) with ["Cardiozen"] and set brandUncertain=false.
- "Move due date to Monday" -> update the matching action's dueDate.
Preserve every unrelated field unchanged.`,
      input: `Current parsed JSON:\n${JSON.stringify(currentParsed)}\n\nVoice correction:\n"${instruction.trim()}"`,
      store: false,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: parsedEntrySchema,
      },
      generation_config: {
        thinking_level: 'low',
      },
    });

    const rawJson = interaction.output_text?.trim();
    if (!rawJson) {
      return res.status(502).json({ error: 'Gemini did not return the corrected entry.' });
    }
    return res.json({ parsed: JSON.parse(rawJson) });
  } catch (err) {
    const { status, message } = getErrorStatus(err);
    return res.status(status).json({ error: message });
  }
});

app.post('/api/generate-summary', async (req, res) => {
  try {
    const { mode, scopeBrand, profile, brands, dayEntries } = req.body ?? {};
    const ai = getGeminiClient();

    const summarySchema = {
      type: 'object',
      properties: {
        headline: { type: 'string' },
        executiveBullets: { type: 'array', items: { type: 'string' } },
        highlights: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              detail: { type: 'string' },
            },
            required: ['title', 'detail'],
          },
        },
        risksAndDeadlines: { type: 'array', items: { type: 'string' } },
        nextWeekFocus: { type: 'array', items: { type: 'string' } },
      },
      required: ['headline', 'executiveBullets', 'highlights', 'risksAndDeadlines', 'nextWeekFocus'],
    };

    const modeLabel =
      mode === 'monthly_deck'
        ? `Monthly Brand Review Deck outline for ${scopeBrand || 'brand'}`
        : mode === 'portfolio'
          ? 'Portfolio Manager Weekly Summary covering all brands'
          : `Weekly Brand Update for ${scopeBrand || 'brand'}`;

    const interaction = await ai.interactions.create({
      model: 'gemini-helium',
      system_instruction: `You are KODE writing a concise, boardroom-ready pharma ${modeLabel}.
Use crisp business language suitable for a pharmaceutical brand manager and reporting manager in India.
Format money in ₹ (Lakhs/Cr where natural). Only cite facts, metrics, decisions, approvals, and deadlines present in the supplied journal data. Do not fabricate numbers or mention emailing/WhatsApping.`,
      input: `Profile: ${JSON.stringify(profile ?? {})}\nBrands: ${JSON.stringify(brands ?? [])}\nJournal Entries: ${JSON.stringify(dayEntries ?? [])}`,
      store: false,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: summarySchema,
      },
      generation_config: {
        thinking_level: 'low',
      },
    });

    const rawJson = interaction.output_text?.trim();
    if (!rawJson) {
      return res.status(502).json({ error: 'Gemini did not return a summary.' });
    }
    return res.json({ summary: JSON.parse(rawJson) });
  } catch (err) {
    const { status, message } = getErrorStatus(err);
    return res.status(status).json({ error: message });
  }
});

// Pre-recorded / uploaded audio transcription via gemini-3.5-transcribe
app.post('/api/transcribe-audio', express.json({ limit: '25mb' }), async (req, res) => {
  try {
    const rawAudio = req.body?.audioBase64;
    if (typeof rawAudio !== 'string' || !rawAudio.trim()) {
      return res.status(400).json({ error: 'Audio data is required.' });
    }

    const base64Data = rawAudio.includes(',') ? rawAudio.split(',').slice(1).join(',') : rawAudio.trim();
    if (!base64Data) {
      return res.status(400).json({ error: 'Uploaded audio appears empty.' });
    }
    if (base64Data.length > MAX_AUDIO_BASE64_CHARS) {
      return res.status(413).json({ error: 'Audio file is too large. Please keep uploads under 15 MB.' });
    }

    const normalizedMime = normalizeAudioMimeType(req.body?.mimeType);
    if (!normalizedMime) {
      return res.status(400).json({
        error: 'Unsupported audio format. Please upload MP3, WAV, M4A, WebM, OGG, AAC, or FLAC audio.',
      });
    }

    const client = getAudioGeminiClient();
    const interaction = await client.interactions.create({
      model: 'gemini-3.5-transcribe',
      input: [
        { type: 'audio', data: base64Data, mime_type: normalizedMime },
        { type: 'text', text: 'Transcribe this audio.' },
      ],
      store: false,
    });

    const transcript = interaction.output_text?.trim() ?? '';
    return res.json({ transcript });
  } catch (err) {
    const { status, message } = getErrorStatus(err);
    return res.status(status).json({ error: message });
  }
});

// Mount Vite in dev, or serve dist/ in production
const isProd = process.env.NODE_ENV === 'production';

async function startServer() {
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    }
  }

  const httpServer = http.createServer(app);
  const wss = new WebSocketServer({ server: httpServer, path: '/api/live-transcribe' });

  wss.on('connection', (clientWs) => {
    let closed = false;
    let session: Awaited<ReturnType<GoogleGenAI['live']['connect']>> | null = null;
    const pendingChunks: string[] = [];
    const MAX_PENDING_CHUNKS = 30;

    const sendJson = (payload: Record<string, unknown>) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify(payload));
      }
    };

    const cleanup = () => {
      closed = true;
      pendingChunks.length = 0;
      if (session) {
        try {
          session.close();
        } catch {
          // Ignore close errors
        }
        session = null;
      }
    };

    let liveClient: GoogleGenAI;
    try {
      liveClient = getLiveGeminiClient();
    } catch (err) {
      sendJson({ error: getErrorStatus(err).message });
      clientWs.close();
      return;
    }

    liveClient.live
      .connect({
        model: 'gemini-3.5-transcribe-live',
        config: {
          responseModalities: [Modality.TEXT],
          inputAudioTranscription: { languageCodes: [] },
        },
        callbacks: {
          onmessage: (message: LiveServerMessage) => {
            if (closed) return;
            const content = message.serverContent;
            if (content?.interimInputTranscription?.text) {
              sendJson({ interimTranscript: content.interimInputTranscription.text });
            }
            if (content?.inputTranscription?.text) {
              sendJson({ transcript: content.inputTranscription.text });
            }
          },
          onerror: (err: unknown) => {
            const msg = err instanceof Error ? err.message : 'Live transcription stream error.';
            sendJson({ error: msg });
          },
          onclose: () => {
            if (!closed) {
              sendJson({ closed: true });
              if (clientWs.readyState === WebSocket.OPEN) {
                clientWs.close();
              }
            }
          },
        },
      })
      .then((connectedSession) => {
        if (closed) {
          try {
            connectedSession.close();
          } catch {
            // Ignore close errors
          }
          return;
        }
        session = connectedSession;
        sendJson({ ready: true });
        for (const chunk of pendingChunks.splice(0)) {
          try {
            session.sendRealtimeInput({
              audio: { data: chunk, mimeType: 'audio/pcm;rate=16000' },
            });
          } catch {
            // Ignore chunk forward errors during teardown
          }
        }
      })
      .catch((err: unknown) => {
        sendJson({ error: getErrorStatus(err).message });
        cleanup();
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.close();
        }
      });

    clientWs.on('message', (raw) => {
      if (closed) return;
      try {
        const parsed = JSON.parse(raw.toString()) as { audio?: unknown; stop?: unknown };
        if (parsed.stop) {
          cleanup();
          if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.close();
          }
          return;
        }
        if (typeof parsed.audio === 'string' && parsed.audio.length > 0) {
          if (session) {
            session.sendRealtimeInput({
              audio: { data: parsed.audio, mimeType: 'audio/pcm;rate=16000' },
            });
          } else if (pendingChunks.length < MAX_PENDING_CHUNKS) {
            pendingChunks.push(parsed.audio);
          }
        }
      } catch {
        // Ignore malformed client frames
      }
    });

    clientWs.on('close', cleanup);
    clientWs.on('error', cleanup);
  });

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`KODE server listening on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
