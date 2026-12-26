// server.ts
import express from "express";
import dotenv from "dotenv";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { GoogleGenAI } from "@google/genai";
dotenv.config();
var __filename = fileURLToPath(import.meta.url);
var __dirname = path.dirname(__filename);
var app = express();
app.use(express.json({ limit: "2mb" }));
var PORT = Number(process.env.PORT) || 3e3;
function getGeminiClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not configured in the server environment.");
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { "User-Agent": "aistudio-build" } }
  });
}
function getErrorStatus(err) {
  const msg = err instanceof Error ? err.message : "Unexpected server error.";
  if (msg.includes("GEMINI_API_KEY")) {
    return { status: 503, message: msg };
  }
  if (/API_KEY_INVALID|INVALID_ARGUMENT/i.test(msg)) {
    return { status: 400, message: "The configured API key appears invalid. Please check Settings > Secrets." };
  }
  if (/PERMISSION_DENIED|403/i.test(msg)) {
    return { status: 403, message: "Gemini API access was denied. Please check your API key in Settings > Secrets." };
  }
  if (/RESOURCE_EXHAUSTED|429/i.test(msg)) {
    return { status: 429, message: "Gemini API quota was reached. Please wait a moment and try again." };
  }
  return { status: 500, message: msg };
}
var parsedEntrySchema = {
  type: "object",
  properties: {
    priority: { type: "string", description: "Optional updated Today's One Priority if mentioned, else empty string." },
    kpis: {
      type: "array",
      items: {
        type: "object",
        properties: {
          brandName: { type: "string" },
          salesNote: { type: "string" },
          whatMovedAndWhy: { type: "string" },
          competitorMove: {
            type: "string",
            enum: ["Launch", "Price", "Campaign", "Field tip", "None"]
          },
          competitorDetail: { type: "string" },
          confidenceFlag: { type: "string" }
        },
        required: ["brandName", "whatMovedAndWhy", "competitorMove", "competitorDetail", "confidenceFlag"]
      }
    },
    approvals: {
      type: "array",
      items: {
        type: "object",
        properties: {
          item: { type: "string" },
          brandNames: { type: "array", items: { type: "string" } },
          brandUncertain: { type: "boolean" },
          mlrStatus: { type: "string" },
          agency: { type: "string" },
          status: { type: "string", enum: ["In MLR", "Approved", "Changes", "Pending"] },
          confidenceNote: { type: "string" }
        },
        required: ["item", "brandNames", "brandUncertain", "mlrStatus", "agency", "status"]
      }
    },
    budgetCommitted: {
      type: "object",
      properties: {
        amountInr: { type: "number", description: "Committed budget amount in Indian Rupees (0 if not mentioned)." },
        appliedTo: { type: "string", description: "What the budget is applied to (e.g. Q1 campaign)." },
        brandNames: { type: "array", items: { type: "string" } },
        brandUncertain: { type: "boolean" }
      },
      required: ["amountInr", "appliedTo", "brandNames", "brandUncertain"]
    },
    asks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          team: { type: "string", enum: ["Medical", "Regulatory", "Supply", "Sales", "Finance"] },
          text: { type: "string" },
          brandNames: { type: "array", items: { type: "string" } },
          brandUncertain: { type: "boolean" },
          confidenceFlag: { type: "string" }
        },
        required: ["team", "text", "brandNames", "brandUncertain"]
      }
    },
    decisions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          decision: { type: "string" },
          why: { type: "string" },
          agreedBy: { type: "string" },
          brandNames: { type: "array", items: { type: "string" } },
          brandUncertain: { type: "boolean" }
        },
        required: ["decision", "why", "agreedBy", "brandNames", "brandUncertain"]
      }
    },
    fieldFeedback: { type: "string" },
    kolInsight: { type: "string" },
    actions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          text: { type: "string" },
          owner: { type: "string" },
          ownerUncertain: { type: "boolean" },
          dueDate: { type: "string" },
          brandNames: { type: "array", items: { type: "string" } },
          brandUncertain: { type: "boolean" }
        },
        required: ["text", "owner", "ownerUncertain", "dueDate", "brandNames", "brandUncertain"]
      }
    },
    waitingOn: { type: "string" },
    wrapUpSummary: { type: "string" },
    flaggedTerms: {
      type: "array",
      items: { type: "string" },
      description: "Exact short substrings from the raw transcript that need user verification (ambiguous numbers, jargon, owner, brand, or due date)."
    }
  },
  required: [
    "priority",
    "kpis",
    "approvals",
    "budgetCommitted",
    "asks",
    "decisions",
    "fieldFeedback",
    "kolInsight",
    "actions",
    "waitingOn",
    "wrapUpSummary",
    "flaggedTerms"
  ]
};
app.post("/api/parse-voice", async (req, res) => {
  try {
    const { transcript, brands, teamContacts, currentDateLabel } = req.body ?? {};
    if (typeof transcript !== "string" || !transcript.trim()) {
      return res.status(400).json({ error: "Transcript text is required." });
    }
    const ai = getGeminiClient();
    const brandList = Array.isArray(brands) ? brands : [];
    const teamList = teamContacts && typeof teamContacts === "object" ? teamContacts : {};
    const systemInstruction = `You are KODE, a structured voice-to-journal parser built exclusively for pharmaceutical brand managers in India.
Parse the manager's natural spoken transcript into the KODE framework:
- K (KPIs & Market Pulse): sales notes, market share, Rx trend, what moved and why, competitor moves (Launch, Price, Campaign, Field tip).
- O (Operations & Approvals): MLR/Medical approval items, agency names, Indian Rupee budget committed ("fifty k" = 50000, "2 lakh" = 200000), and cross-functional asks (Medical, Regulatory, Supply, Sales, Finance).
- D (Decisions & Insights): decisions with rationale ("why") and approver ("agreedBy"), field feedback, KOL/advisory insights.
- E (Execution & Follow-ups): next actions with owner (infer from teamContacts when clear, and set ownerUncertain=true if guessed), due date (resolve relative to ${currentDateLabel || "Mon 11 Jan 2027"}), waiting-on items, and end-of-day wrap-up summary.

Brand tagging rules:
- Match brand name, molecule, or SKU from the portfolio: ${JSON.stringify(brandList)}.
- If an item applies to multiple brands (e.g. a shared CME), include all matching brand names.
- If the transcript is ambiguous about which brand an item belongs to (e.g. "the campaign", "sample kits", "leaflet" without naming the brand), set brandUncertain=true and leave brandNames empty (or suggest the best guess only if strongly implied).
- Always populate flaggedTerms with exact short substrings from the transcript that deserve a quick check (e.g. "fifty k", "campaign", "KOL deck", "Friday", or drug/medical jargon).
- Never invent facts not present in the transcript. Use empty strings or empty arrays when nothing was mentioned for a section.`;
    const interaction = await ai.interactions.create({
      model: "gemini-helium",
      system_instruction: systemInstruction,
      input: `Manager team contacts: ${JSON.stringify(teamList)}

Raw spoken transcript:
"${transcript.trim()}"`,
      store: false,
      response_format: {
        type: "text",
        mime_type: "application/json",
        schema: parsedEntrySchema
      },
      generation_config: {
        thinking_level: "low"
      }
    });
    const rawJson = interaction.output_text?.trim();
    if (!rawJson) {
      return res.status(502).json({ error: "Gemini did not return structured JSON output." });
    }
    const parsed = JSON.parse(rawJson);
    return res.json({ parsed });
  } catch (err) {
    const { status, message } = getErrorStatus(err);
    return res.status(status).json({ error: message });
  }
});
app.post("/api/correct-entry", async (req, res) => {
  try {
    const { currentParsed, instruction, brands } = req.body ?? {};
    if (!currentParsed || typeof instruction !== "string" || !instruction.trim()) {
      return res.status(400).json({ error: "Current parsed entry and correction instruction are required." });
    }
    const ai = getGeminiClient();
    const interaction = await ai.interactions.create({
      model: "gemini-helium",
      system_instruction: `You are KODE. Apply the brand manager's short voice correction to the existing parsed KODE JSON object.
Available brands: ${JSON.stringify(brands ?? [])}.
Examples:
- "Change budget to 60k" -> update budgetCommitted.amountInr to 60000.
- "That was for Cardiozen" -> tag the uncertain or referenced item(s) with ["Cardiozen"] and set brandUncertain=false.
- "Move due date to Monday" -> update the matching action's dueDate.
Preserve every unrelated field unchanged.`,
      input: `Current parsed JSON:
${JSON.stringify(currentParsed)}

Voice correction:
"${instruction.trim()}"`,
      store: false,
      response_format: {
        type: "text",
        mime_type: "application/json",
        schema: parsedEntrySchema
      },
      generation_config: {
        thinking_level: "low"
      }
    });
    const rawJson = interaction.output_text?.trim();
    if (!rawJson) {
      return res.status(502).json({ error: "Gemini did not return the corrected entry." });
    }
    return res.json({ parsed: JSON.parse(rawJson) });
  } catch (err) {
    const { status, message } = getErrorStatus(err);
    return res.status(status).json({ error: message });
  }
});
app.post("/api/generate-summary", async (req, res) => {
  try {
    const { mode, scopeBrand, profile, brands, dayEntries } = req.body ?? {};
    const ai = getGeminiClient();
    const summarySchema = {
      type: "object",
      properties: {
        headline: { type: "string" },
        executiveBullets: { type: "array", items: { type: "string" } },
        highlights: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              detail: { type: "string" }
            },
            required: ["title", "detail"]
          }
        },
        risksAndDeadlines: { type: "array", items: { type: "string" } },
        nextWeekFocus: { type: "array", items: { type: "string" } }
      },
      required: ["headline", "executiveBullets", "highlights", "risksAndDeadlines", "nextWeekFocus"]
    };
    const modeLabel = mode === "monthly_deck" ? `Monthly Brand Review Deck outline for ${scopeBrand || "brand"}` : mode === "portfolio" ? "Portfolio Manager Weekly Summary covering all brands" : `Weekly Brand Update for ${scopeBrand || "brand"}`;
    const interaction = await ai.interactions.create({
      model: "gemini-helium",
      system_instruction: `You are KODE writing a concise, boardroom-ready pharma ${modeLabel}.
Use crisp business language suitable for a pharmaceutical brand manager and reporting manager in India.
Format money in \u20B9 (Lakhs/Cr where natural). Only cite facts, metrics, decisions, approvals, and deadlines present in the supplied journal data. Do not fabricate numbers or mention emailing/WhatsApping.`,
      input: `Profile: ${JSON.stringify(profile ?? {})}
Brands: ${JSON.stringify(brands ?? [])}
Journal Entries: ${JSON.stringify(dayEntries ?? [])}`,
      store: false,
      response_format: {
        type: "text",
        mime_type: "application/json",
        schema: summarySchema
      },
      generation_config: {
        thinking_level: "low"
      }
    });
    const rawJson = interaction.output_text?.trim();
    if (!rawJson) {
      return res.status(502).json({ error: "Gemini did not return a summary." });
    }
    return res.json({ summary: JSON.parse(rawJson) });
  } catch (err) {
    const { status, message } = getErrorStatus(err);
    return res.status(status).json({ error: message });
  }
});
var isProd = process.env.NODE_ENV === "production";
async function startServer() {
  if (!isProd) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa"
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, "dist");
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath));
      app.get("*", (_req, res) => {
        res.sendFile(path.join(distPath, "index.html"));
      });
    }
  }
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`KODE server listening on http://localhost:${PORT}`);
  });
}
startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
