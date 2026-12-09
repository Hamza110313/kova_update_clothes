import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT) || 3000;
const GEMINI_MODEL = 'gemini-4-hydrogen';

interface CatalogCandidate {
  id: string;
  name: string;
  department: string;
  category: string;
  salePrice: number;
  originalPrice: number;
  sizes: string[];
  colors: string[];
  description: string;
  stock: number;
}

function getGeminiClient(): GoogleGenAI {
  const rawKey = process.env.GEMINI_API_KEY?.trim() ?? '';
  const apiKey = rawKey.replace(/^["']|["']$/g, '').trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error(
      'GEMINI_API_KEY is not configured on the server. Please add a valid key in Settings > Secrets.'
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

async function generateWithRetry<T>(fn: () => Promise<T>, maxAttempts = 2): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const msg = error instanceof Error ? error.message : String(error);
      const isTransient = msg.includes('429') || msg.includes('503') || msg.includes('UNAVAILABLE');
      if (!isTransient || attempt === maxAttempts) break;
      await new Promise((resolve) => setTimeout(resolve, attempt * 650));
    }
  }
  throw lastError;
}

function formatGeminiError(error: unknown): { status: number; message: string } {
  const raw = error instanceof Error ? error.message : String(error);
  if (raw.includes('GEMINI_API_KEY is not configured')) {
    return { status: 500, message: raw };
  }
  if (
    raw.includes('UNAUTHENTICATED') ||
    raw.includes('ACCESS_TOKEN_TYPE_UNSUPPORTED') ||
    raw.includes('API key not valid') ||
    raw.includes('API_KEY_INVALID') ||
    raw.includes('"code":401') ||
    raw.includes('PERMISSION_DENIED') ||
    raw.includes('"code":403')
  ) {
    return {
      status: 401,
      message:
        'Your Gemini API key is invalid or unauthorized. Please check or select a valid GEMINI_API_KEY in Settings > Secrets.',
    };
  }
  if (raw.includes('RESOURCE_EXHAUSTED') || raw.includes('"code":429')) {
    return {
      status: 429,
      message: 'Gemini API rate limit reached. Please wait a moment and try again.',
    };
  }
  if (raw.includes('NOT_FOUND') || raw.includes('"code":404')) {
    return {
      status: 404,
      message: `Requested Gemini model (${GEMINI_MODEL}) was unavailable.`,
    };
  }
  if (raw.includes('UNAVAILABLE') || raw.includes('"code":503')) {
    return {
      status: 503,
      message: 'The AI stylist is experiencing high demand right now. Please try again in a few seconds.',
    };
  }
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string } };
    if (parsed?.error?.message) {
      return { status: 500, message: parsed.error.message };
    }
  } catch {
    // Not JSON; fall through to raw message
  }
  return { status: 500, message: raw || 'Unable to generate AI outfit curation right now.' };
}

async function createServer() {
  const app = express();
  const isProd = process.env.NODE_ENV === 'production';

  app.disable('x-powered-by');
  app.use((req: Request, res: Response, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');

    if (isProd) {
      const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
      const cspDirectives = [
        "default-src 'self'",
        "script-src 'self' https://apis.google.com https://www.gstatic.com",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' https://fonts.gstatic.com data:",
        "img-src 'self' data: blob: https:",
        "media-src 'self' blob: https:",
        "connect-src 'self' https://*.googleapis.com https://*.firebaseio.com wss://*.firebaseio.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://firestore.googleapis.com https://firebaseinstallations.googleapis.com https://www.googleapis.com",
        "frame-src 'self' https://*.firebaseapp.com https://accounts.google.com",
        "frame-ancestors 'self' https://aistudio.google.com https://*.google.com",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
      ];
      if (isHttps) {
        cspDirectives.push('upgrade-insecure-requests');
      }
      res.setHeader('Content-Security-Policy', cspDirectives.join('; '));
    }
    next();
  });

  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, service: 'kova-atelier-store', model: GEMINI_MODEL });
  });

  app.post('/api/ai/budget-shop', async (req: Request, res: Response) => {
    try {
      const { budget, department = 'All', occasionPrompt = '', catalog } = req.body ?? {};
      const numericBudget = Number(budget);
      if (!Number.isFinite(numericBudget) || numericBudget < 500 || numericBudget > 5000000) {
        res.status(400).json({ error: 'Please enter a valid shopping budget between PKR 500 and PKR 5,000,000.' });
        return;
      }
      if (!Array.isArray(catalog) || catalog.length === 0) {
        res.status(400).json({ error: 'Store catalog snapshot is required for AI curation.' });
        return;
      }

      const eligibleCatalog: CatalogCandidate[] = catalog
        .filter(
          (item: CatalogCandidate) =>
            item &&
            typeof item.id === 'string' &&
            typeof item.salePrice === 'number' &&
            item.stock > 0 &&
            item.salePrice <= numericBudget &&
            (department === 'All' || item.department === department)
        )
        .slice(0, 40);

      if (eligibleCatalog.length === 0) {
        res.json({
          stylistNote: `No in-stock items in ${department === 'All' ? 'our collection' : department} are currently priced at or below PKR ${numericBudget.toFixed(0)}. Try increasing your budget slightly or switching to All departments.`,
          totalCost: 0,
          remainingBudget: numericBudget,
          recommendations: [],
        });
        return;
      }

      const ai = getGeminiClient();
      const prompt = [
        `You are KOVA Atelier's senior fashion stylist.`,
        `A customer wants to shop within a strict maximum budget of PKR ${numericBudget.toFixed(0)} (Pakistani Rupees).`,
        `Preferred department: ${String(department)}.`,
        occasionPrompt
          ? `Customer style/occasion request: "${String(occasionPrompt).slice(0, 300)}".`
          : `Curate a cohesive, wearable fashion bundle (up to 4 items) that maximizes style and value without exceeding PKR ${numericBudget.toFixed(0)}.`,
        '',
        'Rules:',
        `1. Select ONLY productIds from the AVAILABLE CATALOG below.`,
        `2. The sum of salePrice of your selected items MUST BE LESS THAN OR EQUAL TO ${numericBudget.toFixed(0)}.`,
        `3. Choose an exact size from each item's sizes array and an exact color from its colors array.`,
        `4. Write a concise, warm stylist note referencing PKR pricing and a 1-sentence pairing reason per selected product.`,
        '',
        'AVAILABLE CATALOG (JSON):',
        JSON.stringify(
          eligibleCatalog.map((p) => ({
            id: p.id,
            name: p.name,
            department: p.department,
            category: p.category,
            salePrice: p.salePrice,
            sizes: p.sizes,
            colors: p.colors,
            description: p.description.slice(0, 120),
          }))
        ),
      ].join('\n');

      const response = await generateWithRetry(() =>
        ai.models.generateContent({
          model: GEMINI_MODEL,
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                stylistNote: {
                  type: Type.STRING,
                  description: 'Warm, concise 2-sentence styling overview for the customer.',
                },
                recommendations: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      productId: { type: Type.STRING },
                      selectedSize: { type: Type.STRING },
                      selectedColor: { type: Type.STRING },
                      reason: { type: Type.STRING },
                    },
                    required: ['productId', 'selectedSize', 'selectedColor', 'reason'],
                  },
                },
              },
              required: ['stylistNote', 'recommendations'],
            },
          },
        })
      );

      const parsed = JSON.parse((response.text ?? '{}').trim()) as {
        stylistNote?: string;
        recommendations?: {
          productId: string;
          selectedSize: string;
          selectedColor: string;
          reason: string;
        }[];
      };

      const byId = new Map(eligibleCatalog.map((item) => [item.id, item]));
      const pickedIds = new Set<string>();
      const validRecommendations: {
        productId: string;
        selectedSize: string;
        selectedColor: string;
        reason: string;
        salePrice: number;
      }[] = [];

      let runningTotal = 0;
      for (const rec of parsed.recommendations ?? []) {
        const prod = byId.get(rec.productId);
        if (!prod || pickedIds.has(prod.id)) continue;
        if (runningTotal + prod.salePrice > numericBudget) continue;

        pickedIds.add(prod.id);
        runningTotal += prod.salePrice;
        validRecommendations.push({
          productId: prod.id,
          selectedSize: prod.sizes.includes(rec.selectedSize)
            ? rec.selectedSize
            : prod.sizes[0] || 'M',
          selectedColor: prod.colors.includes(rec.selectedColor)
            ? rec.selectedColor
            : prod.colors[0] || 'Charcoal',
          reason: String(rec.reason || 'Pairs effortlessly with the rest of your curated look.'),
          salePrice: prod.salePrice,
        });
      }

      // If Gemini returned nothing under budget despite eligible items, pick the highest-value fitting item deterministically from catalog
      if (validRecommendations.length === 0) {
        const sorted = [...eligibleCatalog].sort((a, b) => b.salePrice - a.salePrice);
        for (const cand of sorted) {
          if (runningTotal + cand.salePrice <= numericBudget && validRecommendations.length < 3) {
            runningTotal += cand.salePrice;
            validRecommendations.push({
              productId: cand.id,
              selectedSize: cand.sizes[0] || 'M',
              selectedColor: cand.colors[0] || 'Charcoal',
              reason: 'Selected within your budget cap for everyday versatility.',
              salePrice: cand.salePrice,
            });
          }
        }
      }

      res.json({
        stylistNote:
          parsed.stylistNote ||
          `Curated ${validRecommendations.length} tailored piece${validRecommendations.length === 1 ? '' : 's'} totaling PKR ${Math.round(runningTotal).toLocaleString('en-US')} inside your PKR ${Math.round(numericBudget).toLocaleString('en-US')} budget.`,
        totalCost: Number(runningTotal.toFixed(2)),
        remainingBudget: Number(Math.max(0, numericBudget - runningTotal).toFixed(2)),
        recommendations: validRecommendations,
      });
    } catch (error) {
      const formatted = formatGeminiError(error);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.post('/api/ai/shopping-chat', async (req: Request, res: Response) => {
    try {
      const {
        userMessage,
        history = [],
        preferences = {},
        recommendationMode = 'balanced',
        catalog,
      } = req.body ?? {};

      const cleanMessage = typeof userMessage === 'string' ? userMessage.trim().slice(0, 500) : '';
      if (!cleanMessage) {
        res.status(400).json({ error: 'Please enter a message for the AI Shopping Assistant.' });
        return;
      }
      if (!Array.isArray(catalog) || catalog.length === 0) {
        res.status(400).json({ error: 'Live product catalog snapshot is required.' });
        return;
      }

      const sanitizedCatalog = catalog
        .filter(
          (item: CatalogCandidate & { discountPercent?: number; avgRating?: number; reviewCount?: number; isNewArrival?: boolean; isTrending?: boolean; isBestSeller?: boolean; fabric?: string }) =>
            item && typeof item.id === 'string' && typeof item.name === 'string'
        )
        .slice(0, 60);

      const safeHistory = Array.isArray(history)
        ? history
            .slice(-8)
            .map((m: { role?: string; text?: string }) => ({
              role: m?.role === 'assistant' ? 'assistant' : 'user',
              text: String(m?.text || '').slice(0, 350),
            }))
        : [];

      const modeInstruction =
        recommendationMode === 'budget-first'
          ? 'Prioritize discounted items and the lowest-priced quality matches first.'
          : recommendationMode === 'trending-first'
            ? 'Prioritize trending and best-selling items first when multiple matches exist.'
            : recommendationMode === 'new-arrivals'
              ? 'Prioritize new arrivals and fresh seasonal pieces first.'
              : 'Balance style fit, customer budget, stock availability, and outfit versatility.';

      const ai = getGeminiClient();

      const prompt = [
        `You are KOVA Atelier's Personal Fashion Stylist & AI Shopping Assistant.`,
        `Store sells clothing, shoes, and accessories for Men, Women, and Kids priced in PKR (Pakistani Rupees, Rs.), with 25% off every item.`,
        `Recommendation strategy: ${modeInstruction}`,
        ``,
        `CRITICAL GROUNDING RULES:`,
        `1. ONLY recommend products whose exact "id" appears in LIVE STORE CATALOG below. NEVER invent product names, prices, images, or stock.`,
        `2. Respect stock: prioritize items with stock > 0. If the user asks for an item that is out of stock or unavailable in a specific size/color, mention it honestly and suggest the closest in-stock alternative.`,
        `3. Remember preferences across turns (gender/department, category, color, size, budget, occasion/style).`,
        `4. If a user asks an open question (e.g. "I need a black shirt"), you may EITHER show initial matching shirts AND ask a crisp follow-up (e.g. formal vs. casual, preferred size) OR ask one quick clarifying question with clickable quickReplies.`,
        `5. When the user confirms a preference (e.g. "Formal", "Under PKR 10,000", "Pair with shoes"), immediately return 1 to 4 exact matching products from the catalog.`,
        `6. Always quote prices in PKR (e.g. PKR 5,100 or Rs. 5,100). Treat "Rs." and "PKR" identically as the store currency.`,
        `7. Set compareMode=true when the user asks to compare products.`,
        ``,
        `REMEMBERED SESSION PREFERENCES:`,
        JSON.stringify(preferences),
        ``,
        `RECENT CONVERSATION HISTORY:`,
        JSON.stringify(safeHistory),
        ``,
        `CURRENT CUSTOMER MESSAGE: "${cleanMessage}"`,
        ``,
        `LIVE STORE CATALOG:`,
        JSON.stringify(
          sanitizedCatalog.map((p: CatalogCandidate & { discountPercent?: number; avgRating?: number; isNewArrival?: boolean; isTrending?: boolean; isBestSeller?: boolean; fabric?: string }) => ({
            id: p.id,
            name: p.name,
            department: p.department,
            category: p.category,
            originalPrice: p.originalPrice,
            salePrice: p.salePrice,
            discountPercent: p.discountPercent ?? 0,
            sizes: p.sizes,
            colors: p.colors,
            stock: p.stock,
            avgRating: p.avgRating ?? null,
            isNewArrival: Boolean(p.isNewArrival),
            isTrending: Boolean(p.isTrending),
            isBestSeller: Boolean(p.isBestSeller),
            fabric: p.fabric ?? '',
            description: p.description.slice(0, 140),
          }))
        ),
      ].join('\n');

      const response = await generateWithRetry(() =>
        ai.models.generateContent({
          model: GEMINI_MODEL,
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                reply: {
                  type: Type.STRING,
                  description: 'Helpful, friendly, concise stylist response addressing the customer.',
                },
                followUpQuestion: {
                  type: Type.STRING,
                  description: 'Optional short follow-up question to refine size, occasion, or budget.',
                },
                quickReplies: {
                  type: Type.ARRAY,
                  items: { type: Type.STRING },
                  description: '2 to 4 short clickable follow-up buttons for the customer.',
                },
                compareMode: {
                  type: Type.BOOLEAN,
                  description: 'True if the customer asked to compare recommended products side-by-side.',
                },
                updatedPreferences: {
                  type: Type.OBJECT,
                  properties: {
                    department: { type: Type.STRING },
                    category: { type: Type.STRING },
                    color: { type: Type.STRING },
                    size: { type: Type.STRING },
                    maxBudget: { type: Type.NUMBER },
                    style: { type: Type.STRING },
                  },
                },
                recommendedProducts: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      productId: { type: Type.STRING },
                      suggestedSize: { type: Type.STRING },
                      suggestedColor: { type: Type.STRING },
                      badgeReason: { type: Type.STRING },
                    },
                    required: ['productId', 'suggestedSize', 'suggestedColor', 'badgeReason'],
                  },
                },
              },
              required: ['reply', 'quickReplies', 'compareMode', 'recommendedProducts'],
            },
          },
        })
      );

      const parsed = JSON.parse((response.text ?? '{}').trim()) as {
        reply?: string;
        followUpQuestion?: string;
        quickReplies?: string[];
        compareMode?: boolean;
        updatedPreferences?: Record<string, unknown>;
        recommendedProducts?: {
          productId: string;
          suggestedSize: string;
          suggestedColor: string;
          badgeReason: string;
        }[];
      };

      const byId = new Map(sanitizedCatalog.map((item) => [item.id, item]));
      const seen = new Set<string>();
      const validProducts: {
        productId: string;
        suggestedSize: string;
        suggestedColor: string;
        badgeReason: string;
      }[] = [];

      for (const rec of parsed.recommendedProducts ?? []) {
        const real = byId.get(rec.productId);
        if (!real || seen.has(real.id)) continue;
        seen.add(real.id);
        validProducts.push({
          productId: real.id,
          suggestedSize: real.sizes.includes(rec.suggestedSize)
            ? rec.suggestedSize
            : real.sizes[0] || 'M',
          suggestedColor: real.colors.includes(rec.suggestedColor)
            ? rec.suggestedColor
            : real.colors[0] || 'Black',
          badgeReason: String(rec.badgeReason || 'Tailored match for your request').slice(0, 120),
        });
        if (validProducts.length >= 4) break;
      }

      res.json({
        reply:
          parsed.reply ||
          (validProducts.length > 0
            ? 'Here are the closest in-stock pieces from our collection matching what you described.'
            : 'Tell me who you are shopping for (Men, Women, or Kids), your preferred style, or budget and I will curate options.'),
        followUpQuestion: parsed.followUpQuestion || '',
        quickReplies: Array.isArray(parsed.quickReplies)
          ? parsed.quickReplies.map(String).slice(0, 4)
          : ['Show trending pieces', 'Filter under PKR 10,000', 'Suggest matching outfit'],
        compareMode: Boolean(parsed.compareMode),
        updatedPreferences: parsed.updatedPreferences ?? preferences,
        recommendedProducts: validProducts,
      });
    } catch (error) {
      const formatted = formatGeminiError(error);
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    if (fs.existsSync(distDir)) {
      const MIME_TYPES: Record<string, string> = {
        '.html': 'text/html; charset=utf-8',
        '.js': 'application/javascript; charset=utf-8',
        '.mjs': 'application/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.txt': 'text/plain; charset=utf-8',
        '.xml': 'application/xml; charset=utf-8',
        '.avif': 'image/avif',
        '.webp': 'image/webp',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.mp4': 'video/mp4',
        '.webm': 'video/webm',
      };

      const setStaticCacheHeader = (res: Response, reqPath: string) => {
        if (
          reqPath.startsWith('/assets/opt/') ||
          /^\/assets\/[^/]+-[a-zA-Z0-9_-]{6,}\.(js|css|woff2?|avif|webp)$/.test(reqPath)
        ) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else if (reqPath.startsWith('/assets/') || reqPath.startsWith('/src/assets/')) {
          res.setHeader('Cache-Control', 'public, max-age=2592000');
        } else if (reqPath === '/robots.txt' || reqPath === '/sitemap.xml') {
          res.setHeader('Cache-Control', 'public, max-age=86400');
        } else if (reqPath === '/' || reqPath.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-cache, max-age=0, must-revalidate');
        }
      };

      app.use((req: Request, res: Response, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          next();
          return;
        }
        const cleanPath = decodeURIComponent(req.path);
        const relPath = cleanPath === '/' ? 'index.html' : cleanPath.replace(/^\/+/, '');
        const resolved = path.resolve(distDir, relPath);
        if (!resolved.startsWith(distDir + path.sep) && resolved !== distDir) {
          next();
          return;
        }
        if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
          next();
          return;
        }

        const ext = path.extname(resolved).toLowerCase();
        const mime = MIME_TYPES[ext];
        if (mime) {
          res.setHeader('Content-Type', mime);
        }
        setStaticCacheHeader(res, cleanPath);

        const acceptEncoding = String(req.headers['accept-encoding'] || '');
        if (acceptEncoding.includes('br') && fs.existsSync(`${resolved}.br`)) {
          res.setHeader('Content-Encoding', 'br');
          res.setHeader('Vary', 'Accept-Encoding');
          res.sendFile(`${resolved}.br`);
          return;
        }
        if (acceptEncoding.includes('gzip') && fs.existsSync(`${resolved}.gz`)) {
          res.setHeader('Content-Encoding', 'gzip');
          res.setHeader('Vary', 'Accept-Encoding');
          res.sendFile(`${resolved}.gz`);
          return;
        }
        next();
      });

      app.use(
        express.static(distDir, {
          setHeaders(res, filePath) {
            const rel = '/' + path.relative(distDir, filePath).replace(/\\/g, '/');
            setStaticCacheHeader(res, rel);
          },
        })
      );

      app.get('*', (req: Request, res: Response) => {
        const indexFile = path.join(distDir, 'index.html');
        res.setHeader('Cache-Control', 'no-cache, max-age=0, must-revalidate');
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        const acceptEncoding = String(req.headers['accept-encoding'] || '');
        if (acceptEncoding.includes('br') && fs.existsSync(`${indexFile}.br`)) {
          res.setHeader('Content-Encoding', 'br');
          res.setHeader('Vary', 'Accept-Encoding');
          res.sendFile(`${indexFile}.br`);
          return;
        }
        if (acceptEncoding.includes('gzip') && fs.existsSync(`${indexFile}.gz`)) {
          res.setHeader('Content-Encoding', 'gzip');
          res.setHeader('Vary', 'Accept-Encoding');
          res.sendFile(`${indexFile}.gz`);
          return;
        }
        res.sendFile(indexFile);
      });
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`KOVA Atelier fashion store server running on http://0.0.0.0:${PORT}`);
  });
}

createServer().catch((err) => {
  console.error('Failed to start KOVA Atelier server:', err);
  process.exit(1);
});
