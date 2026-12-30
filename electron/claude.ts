/**
 * Edit Chat through Claude. Runs in the main process so the API key never
 * reaches the renderer. The key is kept encrypted with the OS keychain
 * (Electron safeStorage); ANTHROPIC_API_KEY or an `ant auth login` profile
 * also work. Claude answers with a fixed JSON shape (structured outputs) that
 * the renderer checks and applies as ordinary settings.
 */
import fs from 'node:fs';
import path from 'node:path';
import { app, safeStorage } from 'electron';
import Anthropic from '@anthropic-ai/sdk';
import sharp from 'sharp';
import { CLAUDE_EDIT_SCHEMA, claudeOpsGuide } from '../src/shared/editChat';

export const CLAUDE_MODEL = 'claude-opus-5-6';

const keyFile = () => path.join(app.getPath('userData'), 'claude-key.bin');

function savedKey(): string | null {
  try {
    const buf = fs.readFileSync(keyFile());
    return safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(buf) : null;
  } catch { return null; }
}

export function claudeStatus() {
  const saved = savedKey();
  return { hasKey: !!saved || !!process.env.ANTHROPIC_API_KEY, source: saved ? 'saved' : process.env.ANTHROPIC_API_KEY ? 'environment' : 'none', model: CLAUDE_MODEL, canEncrypt: safeStorage.isEncryptionAvailable() };
}

export function setClaudeKey(key: string | null) {
  if (!key) { try { fs.unlinkSync(keyFile()); } catch { /* none */ } client = null; return claudeStatus(); }
  if (!safeStorage.isEncryptionAvailable()) throw new Error('This computer has no secure key storage, so the key cannot be saved. Set ANTHROPIC_API_KEY instead.');
  fs.writeFileSync(keyFile(), safeStorage.encryptString(key.trim()));
  client = null;
  return claudeStatus();
}

let client: Anthropic | null = null;
function getClient() {
  if (client) return client;
  const key = savedKey();
  // Without a saved key the SDK reads ANTHROPIC_API_KEY or an `ant auth login` profile.
  client = key ? new Anthropic({ apiKey: key }) : new Anthropic();
  return client;
}

export interface ClaudeChatRequest {
  text: string;
  history: { role: 'user' | 'assistant'; text: string }[];
  photo: { jpeg: Uint8Array; filename: string; isRaw: boolean };
  current: string[];
  references: { label: string; jpeg: Uint8Array }[];
}

const SYSTEM = `You are the Edit Chat inside PhotoStudio, a desktop RAW photo editor. The photographer describes in their own words how a photo should look, sometimes with reference photos. You see the photo as it looks now (with its current edit) and any references. Translate the request into PhotoStudio operations; the app applies them as normal, editable sliders and masks, as one undoable step.

Judge amounts from what you see: a photo that is already bright needs less "brighter" than a dark one. Keep skin natural unless asked otherwise. If a request is impossible with these operations (crop, object removal, adding things), say so in the reply and do what you can. If the message is only chat or a question, answer it and return no operations. If reference photos are attached, usually start with a reference operation and then add operations for anything the photographer asked beyond the reference.

${claudeOpsGuide()}`;

async function jpegB64(buf: Uint8Array, edge: number) {
  const out = await sharp(Buffer.from(buf)).resize(edge, edge, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
  return out.toString('base64');
}

export async function claudeEditChat(req: ClaudeChatRequest): Promise<{ reply: string; ops: unknown[] }> {
  const content: Anthropic.Beta.BetaContentBlockParam[] = [];
  content.push({ type: 'text', text: `The photo "${req.photo.filename}" (${req.photo.isRaw ? 'RAW' : 'JPEG/other'}) as it looks now:` });
  content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: await jpegB64(req.photo.jpeg, 1280) } });
  for (const [i, r] of req.references.entries()) {
    content.push({ type: 'text', text: `Reference photo ${i + 1}: "${r.label}"` });
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: await jpegB64(r.jpeg, 1024) } });
  }
  content.push({ type: 'text', text: `Current settings: ${req.current.join('; ') || 'none (original)'}.\n\nPhotographer's message: ${req.text || (req.references.length ? '(no text: edit it like the reference)' : '')}` });

  // Earlier turns as text only (images of older states would be stale)
  const messages: Anthropic.Beta.BetaMessageParam[] = [];
  for (const h of req.history.slice(-12)) {
    if (!h.text) continue;
    const last = messages[messages.length - 1];
    if (last && last.role === h.role) { last.content = `${last.content as string}\n${h.text}`; continue; }
    if (!messages.length && h.role === 'assistant') continue;
    messages.push({ role: h.role, content: h.text });
  }
  if (messages.length && messages[messages.length - 1].role === 'user') messages.push({ role: 'assistant', content: '(noted)' });
  messages.push({ role: 'user', content });

  let res: Anthropic.Beta.BetaMessage;
  try {
    res = await getClient().beta.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: CLAUDE_EDIT_SCHEMA as any } },
      system: SYSTEM,
      messages,
    } as any) as Anthropic.Beta.BetaMessage;
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) throw new Error('Claude rejected the API key. Check it in the chat settings.');
    if (e instanceof Anthropic.RateLimitError) throw new Error('Claude is rate limited right now. Try again in a moment.');
    if (e instanceof Anthropic.APIConnectionError) throw new Error('Could not reach Claude. Check the internet connection.');
    if (e instanceof Anthropic.APIError) throw new Error(`Claude returned an error (${e.status}): ${e.message}`);
    if (e instanceof Error && /credentials|api key|apiKey|authentication/i.test(e.message)) throw new Error('No Claude API key is set. Add one in the chat settings.');
    throw e;
  }
  if (res.stop_reason === 'refusal') throw new Error('Claude declined this request.');
  if (res.stop_reason !== 'end_turn') throw new Error(`Claude stopped early (${res.stop_reason}). Try again.`);
  const text = res.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text').map(b => b.text).join('');
  try {
    const parsed = JSON.parse(text);
    return { reply: String(parsed.reply ?? ''), ops: Array.isArray(parsed.ops) ? parsed.ops : [] };
  } catch { throw new Error('Claude sent an answer the app could not read. Try again.'); }
}
