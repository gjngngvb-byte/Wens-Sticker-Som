import { createServer } from 'node:http';
import { readFile, mkdir, rm, readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { randomBytes, randomUUID, createHmac, timingSafeEqual, createHash, createCipheriv, createDecipheriv } from 'node:crypto';
import makeWASocket, { DisconnectReason, fetchLatestWaWebVersion, useMultiFileAuthState, type WAMessage } from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import pino from 'pino';
import { createAnimatedSticker, createImageSoundSticker, createAudioTrack, getAudioDuration, MAX_INPUT_BYTES } from './src/convert.js';
import { sendSoundSticker } from './src/sound-sticker.js';

const PORT = Number(process.env.PORT || 3000);
const logger = pino({ level: process.env.LOG_LEVEL || 'silent' });
const AUTH_DIR = process.env.AUTH_DIR || (existsSync('/var/data') ? '/var/data/stickersom-session' : './data/session');
const MAX_AGE = 15 * 60 * 1000;
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_KEY = process.env.SUPABASE_ANON_KEY || '';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const ADMIN_PASSWORD = process.env.STICKERSOM_ADMIN_PASSWORD || '';
const ADMIN_SESSION_SECRET = process.env.STICKERSOM_ADMIN_SESSION_SECRET || ADMIN_PASSWORD;
const ADMIN_COOKIE = 'stickersom_admin';
const AUTH_BUCKET = 'stickersom-private';
const AUTH_OBJECT = 'whatsapp/session.enc';
let authInitialized = false;
let authPersistenceQueue: Promise<void> = Promise.resolve();

function authEncryptionKey() {
  const secret = process.env.STICKERSOM_AUTH_ENCRYPTION_KEY || SUPABASE_SERVICE_KEY;
  if (!secret) throw new Error('Configure uma chave secreta para proteger a sessão do WhatsApp.');
  return createHash('sha256').update('StickerSom WhatsApp auth v1:' + secret).digest();
}
async function uploadAuthSnapshot() {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) throw new Error('O armazenamento seguro da sessão do WhatsApp não está configurado.');
  const entries = await readdir(AUTH_DIR, { withFileTypes: true });
  const files: Record<string, string> = {};
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.includes('/') || entry.name.includes('\\')) continue;
    files[entry.name] = await readFile(join(AUTH_DIR, entry.name), 'utf8');
  }
  const plain = Buffer.from(JSON.stringify({ version: 1, files }), 'utf8');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', authEncryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  const payload = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
  const response = await fetch(`${SUPABASE_URL}/storage/v1/object/${AUTH_BUCKET}/${AUTH_OBJECT}`, {
    method: 'POST',
    headers: { ...serviceHeaders(), 'content-type': 'application/octet-stream', 'x-upsert': 'true' },
    body: new Uint8Array(payload)
  });
  if (!response.ok) throw new Error(`Falha ao proteger a sessão do WhatsApp (${response.status}).`);
}
async function restoreAuthSnapshot() {
  const response = await fetch(`${SUPABASE_URL}/storage/v1/object/authenticated/${AUTH_BUCKET}/${AUTH_OBJECT}`, { headers: serviceHeaders() });
  if (response.status === 404) return false;
  if (!response.ok) {
    const detail = await response.text();
    if (response.status === 400 && /NoSuchKey|not_found|Object not found/i.test(detail)) return false;
    throw new Error(`Não consegui recuperar a sessão protegida do WhatsApp (${response.status}).`);
  }
  const payload = Buffer.from(await response.arrayBuffer());
  if (payload.length < 29) throw new Error('A cópia protegida da sessão do WhatsApp está inválida.');
  const decipher = createDecipheriv('aes-256-gcm', authEncryptionKey(), payload.subarray(0, 12));
  decipher.setAuthTag(payload.subarray(12, 28));
  const plain = Buffer.concat([decipher.update(payload.subarray(28)), decipher.final()]);
  const snapshot = JSON.parse(plain.toString('utf8')) as { version?: number; files?: Record<string, string> };
  if (snapshot.version !== 1 || !snapshot.files || typeof snapshot.files !== 'object') throw new Error('Formato da sessão protegida do WhatsApp não reconhecido.');
  await rm(AUTH_DIR, { recursive: true, force: true });
  await mkdir(AUTH_DIR, { recursive: true });
  for (const [name, contents] of Object.entries(snapshot.files)) {
    if (!name || name !== name.split(/[\\/]/).pop() || name === '.' || name === '..' || typeof contents !== 'string') continue;
    await writeFile(join(AUTH_DIR, name), contents, 'utf8');
  }
  return true;
}
async function deleteRemoteAuthSnapshot() {
  const response = await fetch(`${SUPABASE_URL}/storage/v1/object/${AUTH_BUCKET}/${AUTH_OBJECT}`, { method: 'DELETE', headers: serviceHeaders() });
  if (!response.ok && response.status !== 404) throw new Error(`Não consegui apagar a sessão protegida do WhatsApp (${response.status}).`);
}
function queueAuthPersistence(write: () => Promise<void>) {
  const next = authPersistenceQueue.catch(() => {}).then(async () => {
    await write();
    await uploadAuthSnapshot();
  });
  authPersistenceQueue = next;
  return next;
}
const CATEGORIES = ['engracado','triste','amor','raiva','reacoes','fofo','jogos','filmes_series','musica','animais','troll','adulto','outros'];
type StickerMeta = { name: string; creatorName: string; info: string; category: string; isAdult: boolean; mediaType: 'image'|'gif'|'video' };
async function createEmbedding(meta: StickerMeta) {
  if (!GEMINI_API_KEY) return null;
  const input = [meta.name, meta.category, meta.info, meta.creatorName].filter(Boolean).join('. ').slice(0, 2000);
  const response = await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent', {
    method: 'POST',
    headers: { 'x-goog-api-key': GEMINI_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'models/gemini-embedding-001',
      content: { parts: [{ text: input }] },
      taskType: 'RETRIEVAL_DOCUMENT',
      outputDimensionality: 1536
    })
  });
  if (!response.ok) {
    const detail = await response.text();
    console.error('[StickerSom] Gemini embeddings:', response.status, detail.slice(0, 500));
    throw new Error('Falha ao gerar embedding com Gemini.');
  }
  const data = await response.json() as { embedding?: { values?: number[] } };
  return data.embedding?.values || null;
}
async function saveStickerEmbedding(id: string, meta: StickerMeta) {
  if (!GEMINI_API_KEY) return;
  try {
    const embedding = await createEmbedding(meta);
    if (!embedding) return;
    const headers = { ...serviceHeaders(), 'content-type': 'application/json', prefer: 'return=minimal' };
    await fetch(`${SUPABASE_URL}/rest/v1/stickers?id=eq.${encodeURIComponent(id)}`, { method: 'PATCH', headers, body: JSON.stringify({ embedding: `[${embedding.join(',')}]` }) });
  } catch (error) { console.error('[StickerSom] Embedding não salvo:', error); }
}
async function rpc(name: string, body: Record<string, unknown>) {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, { method: 'POST', headers: { ...serviceHeaders(), 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error('Não consegui consultar os dados de descoberta.');
  return response.json();
}
async function persistSticker(sticker: Buffer, audio: Buffer, meta: StickerMeta) {
  if (!SUPABASE_URL || !SUPABASE_KEY) throw new Error('O armazenamento permanente ainda não está configurado.');
  const id = randomUUID();
  const deliveryCode = 'SS-' + id.replace(/-/g, '').slice(-6).toUpperCase();
  const stickerPath = `${id}/sticker.webp`, audioPath = `${id}/audio.ogg`;
  const headers = { apikey: SUPABASE_KEY, authorization: `Bearer ${SUPABASE_KEY}` };
  const upload = async (path: string, data: Buffer, contentType: string) => {
    const response = await fetch(`${SUPABASE_URL}/storage/v1/object/stickersom-media/${path}`, { method: 'POST', headers: { ...headers, 'content-type': contentType, 'x-upsert': 'false' }, body: new Uint8Array(data) });
    if (!response.ok) throw new Error(`Falha ao salvar mídia (${response.status}).`);
  };
  await upload(stickerPath, sticker, 'image/webp');
  try { await upload(audioPath, audio, 'audio/ogg'); } catch (error) { await fetch(`${SUPABASE_URL}/storage/v1/object/stickersom-media/${stickerPath}`, { method: 'DELETE', headers }); throw error; }
  const record = { id, delivery_code: deliveryCode, name: meta.name, site_name: 'StickerSom', creator_name: meta.creatorName || null, info: meta.info || null, category: meta.category, is_adult: meta.isAdult, media_type: meta.mediaType, media_path: stickerPath, audio_path: audioPath };
  const response = await fetch(`${SUPABASE_URL}/rest/v1/stickers`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json', prefer: 'return=representation' }, body: JSON.stringify(record) });
  if (!response.ok) throw new Error(`Falha ao registrar figurinha (${response.status}).`);
  const saved = (await response.json())[0];
  await saveStickerEmbedding(saved.id, meta);
  return saved;
}
async function listStickers(category = '') {
  if (!SUPABASE_URL || !SUPABASE_KEY) throw new Error('Galeria indisponível no momento.');
  const params = new URLSearchParams({ select: '*', order: 'created_at.desc', limit: '100' });
  params.set('status', 'eq.active');
  if (category === 'adulto') params.set('is_adult', 'eq.true'); else if (category && CATEGORIES.includes(category)) params.set('category', `eq.${category}`);
  const response = await fetch(`${SUPABASE_URL}/rest/v1/stickers?${params}`, { headers: { apikey: SUPABASE_KEY, authorization: `Bearer ${SUPABASE_KEY}` } });
  if (!response.ok) throw new Error('Não consegui carregar a galeria.');
  return (await response.json()).map((item: any) => ({ ...item, media_url: `${SUPABASE_URL}/storage/v1/object/public/stickersom-media/${item.media_path}`, audio_url: item.audio_path ? `${SUPABASE_URL}/storage/v1/object/public/stickersom-media/${item.audio_path}` : null }));
}
const pending = new Map<string, { sticker: Buffer; audio: Buffer; durationMs: number; expires: number }>();
// Cache quente de mídias: evita consultar e baixar novamente cada figurinha já conhecida.
const deliveryCache = new Map<string, { sticker: Buffer; audio: Buffer; category: string }>();
function cacheDelivery(code: string, sticker: Buffer, audio: Buffer, category = 'outros') {
  if (deliveryCache.has(code)) deliveryCache.delete(code);
  while (deliveryCache.size >= 500) deliveryCache.delete(deliveryCache.keys().next().value!);
  deliveryCache.set(code, { sticker, audio, category });
}
const prepared = new Map<string, { sticker: Buffer; source: Buffer; startSec: number; durationMs: number; videoDurationSec: number; expires: number; meta: StickerMeta }>();
let socket: ReturnType<typeof makeWASocket> | undefined;
let qrDataUrl = '';
let connectedPhone = '';
let connectionState: 'connecting' | 'open' | 'close' = 'connecting';
let whatsappWasConnected = false;
let pairingRegistered = false;
let pairingReady = false;
let lastPairingRequest = 0;
let reconnectTimer: NodeJS.Timeout | undefined;
let resettingSession = false;
let connectPromise: Promise<void> | undefined;
let socketGeneration = 0;
// Incrementado apenas quando o administrador apaga a sessão. Reconexões automáticas não cancelam pedidos de pareamento.
let sessionResetGeneration = 0;
let pairingError = '';
// Última versão que o WhatsApp aceitou nesta instalação; evita voltar ao protocolo antigo quando sw.js falha.
let lastKnownWaWebVersion: [number, number, number] = [2, 3000, 1057118016];
let resetInProgress = false;
const rate = new Map<string, { count: number; reset: number }>();

async function sendTelegramWithRetry(token: string, chatId: string, message: string) {
  const delays = [1000, 3000];
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text: message }),
        signal: AbortSignal.timeout(12000)
      });
      if (!response.ok) {
        throw new Error(`Telegram respondeu ${response.status}: ${(await response.text()).slice(0, 300)}`);
      }
      return;
    } catch (error) {
      lastError = error;
      if (attempt < delays.length) {
        await new Promise(resolve => setTimeout(resolve, delays[attempt]));
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function notifyTelegramConnection(connected: boolean) {
  const token = process.env.TELEGRAM_BOT_TOKEN || '';
  const chatId = process.env.TELEGRAM_CHAT_ID || '';
  if (!token || !chatId) {
    console.warn('[StickerSom] Alertas imediatos do Telegram não configurados no Render.');
    return;
  }
  const text = connected
    ? '✅ StickerSom: WhatsApp conectado! A conexão está ativa.'
    : '⚠️ StickerSom: WhatsApp desconectado. Verifique a conexão.';
  try {
    await sendTelegramWithRetry(token, chatId, text);
  } catch (error) {
    console.error('[StickerSom] Falha ao enviar alerta imediato ao Telegram após 3 tentativas:', error);
  }
}
const deliveryAlertLast = new Map<string, number>();
const handledDeliveryMessages = new Map<string, number>();
async function notifyTelegramDeliveryFailure(code: string, stage: string, error: unknown) {
  const token = process.env.TELEGRAM_BOT_TOKEN || '';
  const chatId = process.env.TELEGRAM_CHAT_ID || '';
  if (!token || !chatId) {
    console.warn('[StickerSom] Falha de entrega sem alerta: configure TELEGRAM_BOT_TOKEN e TELEGRAM_CHAT_ID no Render.');
    return;
  }
  const key = code + ':' + stage;
  const now = Date.now();
  const last = deliveryAlertLast.get(key) || 0;
  if (now - last < 60_000) return;
  deliveryAlertLast.set(key, now);
  const detail = error instanceof Error ? error.message : String(error || 'Erro desconhecido');
  const text = [
    '🚨 StickerSom: falha na entrega de figurinha',
    'Código: ' + code,
    'Etapa: ' + stage,
    'Motivo: ' + detail.slice(0, 500)
  ].join('\n');
  try {
    await sendTelegramWithRetry(token, chatId, text);
  } catch (telegramError) {
    console.error('[StickerSom] Não consegui enviar alerta de falha ao Telegram após 3 tentativas:', telegramError);
  }
}
function adminSignature(payload: string) { return createHmac('sha256', ADMIN_SESSION_SECRET).update(payload).digest('hex'); }
function adminCookieToken() { const payload = String(Date.now() + 12 * 60 * 60 * 1000); return payload + '.' + adminSignature(payload); }
function isAdmin(req: import('node:http').IncomingMessage) {
  if (!ADMIN_PASSWORD || !ADMIN_SESSION_SECRET) return false;
  const raw = String(req.headers.cookie || '').split(';').map(v => v.trim()).find(v => v.startsWith(ADMIN_COOKIE + '='));
  if (!raw) return false;
  const parts = decodeURIComponent(raw.slice(ADMIN_COOKIE.length + 1)).split('.');
  if (parts.length !== 2 || !/^\d+$/.test(parts[0]) || Number(parts[0]) < Date.now()) return false;
  const expected = adminSignature(parts[0]);
  return parts[1].length === expected.length && timingSafeEqual(Buffer.from(parts[1]), Buffer.from(expected));
}
function serviceHeaders() { if (!SUPABASE_SERVICE_KEY) throw new Error('Configure SUPABASE_SERVICE_ROLE_KEY no servidor para habilitar a administração.'); return { apikey: SUPABASE_SERVICE_KEY, authorization: 'Bearer ' + SUPABASE_SERVICE_KEY }; }
async function permanentlyDeleteSticker(id: string) {
  const headers = serviceHeaders();
  const lookup = await fetch(SUPABASE_URL + '/rest/v1/stickers?select=id,media_path,audio_path&id=eq.' + encodeURIComponent(id) + '&limit=1', { headers });
  if (!lookup.ok) throw new Error('Não consegui localizar a figurinha para apagar.');
  const rows = await lookup.json() as Array<{id:string;media_path:string;audio_path:string|null}>;
  if (!rows.length) throw new Error('Figurinha não encontrada.');
  for (const path of [rows[0].media_path, rows[0].audio_path].filter(Boolean)) { const removed = await fetch(SUPABASE_URL + '/storage/v1/object/stickersom-media/' + path, { method:'DELETE', headers }); if (!removed.ok && removed.status !== 404) throw new Error('Não consegui remover os arquivos da figurinha.'); }
  const deleted = await fetch(SUPABASE_URL + '/rest/v1/stickers?id=eq.' + encodeURIComponent(id), { method:'DELETE', headers });
  if (!deleted.ok) throw new Error('Não consegui apagar o registro da figurinha.');
}
function json(res: import('node:http').ServerResponse, status: number, body: object) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}
function messageText(m: WAMessage): string {
  let c: any = m.message;
  // WhatsApp pode encapsular o texto em mensagens temporárias ou de visualização única.
  for (let i = 0; i < 6 && c; i++) {
    const nested = c.ephemeralMessage?.message
      || c.viewOnceMessage?.message
      || c.viewOnceMessageV2?.message
      || c.viewOnceMessageV2Extension?.message
      || c.documentWithCaptionMessage?.message
      || c.editedMessage?.message;
    if (!nested) break;
    c = nested;
  }
  return String(c?.conversation || c?.extendedTextMessage?.text || c?.imageMessage?.caption || c?.videoMessage?.caption || '').replace(/[\u200e\u200f\u202a-\u202e]/g, '').trim();
}
function cleanExpired() {
  const now = Date.now();
  for (const [code, item] of pending) if (item.expires < now) pending.delete(code);
}
function makeCode() { return 'SS-' + randomBytes(3).toString('hex').toUpperCase(); }
async function makePending(sticker: Buffer, audio: Buffer, durationMs: number, meta: StickerMeta) {
  cleanExpired();
  if (pending.size >= 100) throw new Error('O serviço está cheio. Tente novamente em alguns minutos.');
  let code = makeCode(); while (pending.has(code)) code = makeCode();
  const saved = await persistSticker(sticker, audio, meta);
  code = saved.delivery_code;
  pending.set(code, { sticker, audio, durationMs, expires: Date.now() + MAX_AGE });
  cacheDelivery(code, sticker, audio, meta.category);
  console.log('[StickerSom] Figurinha criada e salva na galeria:', code, 'WhatsApp conectado:', !!connectedPhone);
  return { ok: true, code, expiresIn: 900, phone: connectedPhone, whatsappUrl: connectedPhone ? `https://wa.me/${connectedPhone}?text=${encodeURIComponent(code)}` : null };
}

const DELIVERY_RETRY_DELAYS = [5000, 15000, 45000, 120000, 300000, 600000];
let deliveryWorkerRunning = false;
async function processDeliveryQueue() {
  if (deliveryWorkerRunning || !socket || !connectedPhone || !SUPABASE_SERVICE_KEY) return;
  deliveryWorkerRunning = true;
  try {
    const staleBefore = new Date(Date.now() - 120000).toISOString();
    await fetch(SUPABASE_URL + '/rest/v1/sticker_delivery_jobs?status=eq.processing&updated_at=lt.' + encodeURIComponent(staleBefore), {
      method: 'PATCH', headers: { ...serviceHeaders(), 'content-type': 'application/json', prefer: 'return=minimal' },
      body: JSON.stringify({ status: 'queued', next_attempt_at: new Date().toISOString(), updated_at: new Date().toISOString(), last_error: 'Recolocada na fila após reinício ou interrupção do processo.' })
    });
    const now = new Date().toISOString();
    const lookup = await fetch(SUPABASE_URL + '/rest/v1/sticker_delivery_jobs?select=id,message_id,delivery_code,chat_jid,push_name,attempts&status=eq.queued&next_attempt_at=lte.' + encodeURIComponent(now) + '&order=created_at.asc&limit=5', { headers: serviceHeaders() });
    if (!lookup.ok) throw new Error('Falha ao consultar fila de entregas (' + lookup.status + ').');
    const jobs = await lookup.json() as Array<{id:string;message_id:string;delivery_code:string;chat_jid:string;push_name:string|null;attempts:number}>;
    for (const job of jobs) {
      const attempt = Number(job.attempts || 0) + 1;
      const claim = await fetch(SUPABASE_URL + '/rest/v1/sticker_delivery_jobs?id=eq.' + encodeURIComponent(job.id) + '&status=eq.queued', {
        method: 'PATCH',
        headers: { ...serviceHeaders(), 'content-type': 'application/json', prefer: 'return=representation' },
        body: JSON.stringify({ status: 'processing', attempts: attempt, updated_at: new Date().toISOString() })
      });
      if (!claim.ok || !(await claim.json()).length) continue;
      let stage = 'consultar armazenamento';
      try {
        let media = deliveryCache.get(job.delivery_code);
        if (!media) {
          const headers = { apikey: SUPABASE_KEY, authorization: 'Bearer ' + SUPABASE_KEY };
          const result = await fetch(SUPABASE_URL + '/rest/v1/stickers?select=media_path,audio_path,category&delivery_code=eq.' + encodeURIComponent(job.delivery_code) + '&status=eq.active&limit=2', { headers });
          if (!result.ok) throw new Error('Falha ao consultar figurinha salva (' + result.status + ').');
          const rows = await result.json() as Array<{media_path:string;audio_path:string|null;category:string}>;
          if (rows.length !== 1) throw new Error(rows.length ? 'Código duplicado no armazenamento.' : 'Código não encontrado ou figurinha indisponível.');
          if (!rows[0].audio_path) throw new Error('O áudio desta figurinha não está registrado.');
          stage = 'baixar arquivos';
          const mediaResults = await Promise.all([
            fetch(SUPABASE_URL + '/storage/v1/object/public/stickersom-media/' + rows[0].media_path),
            fetch(SUPABASE_URL + '/storage/v1/object/public/stickersom-media/' + rows[0].audio_path)
          ]);
          if (!mediaResults[0].ok || !mediaResults[1].ok) throw new Error('Falha ao baixar mídia (figurinha: ' + mediaResults[0].status + ', áudio: ' + mediaResults[1].status + ').');
          const buffers = await Promise.all([mediaResults[0].arrayBuffer(), mediaResults[1].arrayBuffer()]);
          media = { sticker: Buffer.from(buffers[0]), audio: Buffer.from(buffers[1]), category: rows[0].category || 'outros' };
          cacheDelivery(job.delivery_code, media.sticker, media.audio, media.category);
        }
        const activeSocket = socket;
        if (!activeSocket || !connectedPhone) throw new Error('WhatsApp desconectado antes do envio.');
        stage = 'enviar figurinha';
        await sendSoundSticker(activeSocket, job.chat_jid, { sticker: media.sticker, audio: media.audio, durationMs: 10000 });
        stage = 'enviar confirmação';
        const rawDisplayName = (job.push_name || 'amigo').replace(/[\r\n]/g, ' ').trim();
        const displayName = rawDisplayName.toLocaleLowerCase('pt-BR') === 'we' ? 'Wen' : rawDisplayName;
        const indentMain = '\u00A0'.repeat(6);
        const indentCallout = '\u00A0'.repeat(25);
        const deliveryMessage = [
          '*╭━━━━〔 ✦ Olá, @' + displayName + '! ✦ 〕━━━━╮*',
          indentMain + '🎶 _Sua figurinha sonora chegou_',
          indentCallout + '🎁 _Crie mais:_',
          indentMain + '_https://stickersom.onrender.com_',
          '*╰────〔 ✦ Sticker Som ✦ 〕────╯*'
        ].join('\n');
        await activeSocket.sendMessage(job.chat_jid, { text: deliveryMessage });
        await fetch(SUPABASE_URL + '/rest/v1/sticker_delivery_jobs?id=eq.' + encodeURIComponent(job.id), {
          method: 'PATCH',
          headers: { ...serviceHeaders(), 'content-type': 'application/json', prefer: 'return=minimal' },
          body: JSON.stringify({ status: 'delivered', delivered_at: new Date().toISOString(), updated_at: new Date().toISOString(), last_error: null })
        });
        console.log('[StickerSom] Entrega concluída pela fila persistente. Código preservado para reutilização:', job.delivery_code, 'tentativa:', attempt);
      } catch (error) {
        console.error('[StickerSom] Falha na fila de entrega', job.delivery_code, 'etapa', stage, 'tentativa', attempt, error);
        const detail = error instanceof Error ? error.message : String(error);
        const exhausted = attempt >= DELIVERY_RETRY_DELAYS.length;
        await fetch(SUPABASE_URL + '/rest/v1/sticker_delivery_jobs?id=eq.' + encodeURIComponent(job.id), {
          method: 'PATCH',
          headers: { ...serviceHeaders(), 'content-type': 'application/json', prefer: 'return=minimal' },
          body: JSON.stringify({
            status: exhausted ? 'failed' : 'queued',
            next_attempt_at: new Date(Date.now() + (DELIVERY_RETRY_DELAYS[attempt - 1] || 600000)).toISOString(),
            updated_at: new Date().toISOString(),
            last_error: stage + ': ' + detail.slice(0, 700)
          })
        });
        void notifyTelegramDeliveryFailure(job.delivery_code, stage + ' (tentativa ' + attempt + (exhausted ? ', esgotada' : '') + ')', error);
      }
    }
  } catch (error) {
    console.error('[StickerSom] Erro ao processar fila persistente:', error);
  } finally {
    deliveryWorkerRunning = false;
  }
}
setInterval(() => { void processDeliveryQueue(); }, 5000);

function connect(): Promise<void> {
  if (resettingSession) return Promise.resolve();
  if (connectPromise) return connectPromise;
  if (socket && connectionState !== 'close') return Promise.resolve();
  const generation = ++socketGeneration;
  connectionState = 'connecting';
  pairingReady = false;
  pairingError = '';
  const task = connectInternal(generation).catch(error => {
    const detail = error instanceof Error ? error.message : String(error);
    if (generation === socketGeneration && !resettingSession) {
      pairingError = detail;
      connectionState = 'close';
    }
    console.error('[StickerSom] Falha ao iniciar WhatsApp:', error);
    throw error;
  }).finally(() => {
    if (connectPromise === task) connectPromise = undefined;
  });
  connectPromise = task;
  return task;
}

async function connectInternal(generation: number) {
  const isCurrent = () => generation === socketGeneration && !resettingSession;
  console.log('[StickerSom] Iniciando preparação da conexão WhatsApp.');
  await mkdir(AUTH_DIR, { recursive: true });
  let restored = false;
  if (!authInitialized) {
    restored = await restoreAuthSnapshot();
    authInitialized = true;
    console.log('[StickerSom] Verificação da sessão protegida concluída. Sessão recuperada:', restored);
  }
  if (!isCurrent()) return;
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  if (!isCurrent()) return;
  const originalKeysSet = state.keys.set.bind(state.keys);
  (state.keys as any).set = async (data: any) => queueAuthPersistence(() => originalKeysSet(data));
  if (!restored) await queueAuthPersistence(async () => {});
  if (!isCurrent()) return;
  console.log('[StickerSom] Estado de autenticação carregado. Consultando a versão atual do WhatsApp Web.');
  const waWebVersion = await fetchLatestWaWebVersion();
  let versionSource = 'última versão válida conhecida';
  if (waWebVersion.isLatest) {
    lastKnownWaWebVersion = [...waWebVersion.version] as [number, number, number];
    versionSource = 'consulta ao WhatsApp Web';
  }
  const socketVersion = lastKnownWaWebVersion;
  console.log('[StickerSom] Versão do WhatsApp Web selecionada:', socketVersion.join('.'), '| origem:', versionSource, '| consulta atualizada:', waWebVersion.isLatest, '| erro da consulta:', waWebVersion.error ? String((waWebVersion.error as any).message || waWebVersion.error).slice(0, 300) : 'nenhum');
  const current = makeWASocket({ version: socketVersion, auth: state, logger, printQRInTerminal: false, markOnlineOnConnect: false, syncFullHistory: false });
  socket = current;
  pairingRegistered = !!state.creds.registered;
  current.ev.on('creds.update', () => {
    if (!isCurrent() || socket !== current) return;
    void queueAuthPersistence(saveCreds).catch(error => console.error('[StickerSom] Falha ao salvar a sessão protegida:', error));
  });
  current.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (!isCurrent() || socket !== current) return;
    const disconnectStatus = (lastDisconnect?.error as { output?: { statusCode?: number } })?.output?.statusCode;
    const disconnectMessage = lastDisconnect?.error instanceof Error ? lastDisconnect.error.message : '';
    console.log('[StickerSom] Estado da conexão WhatsApp:', JSON.stringify({ connection: connection || 'connecting', hasQr: !!qr, disconnectStatus: disconnectStatus ?? null, disconnectMessage }));
    if (qr) {
      pairingReady = false;
      pairingError = '';
      try {
        const image = await QRCode.toDataURL(qr, { width: 320, margin: 2 });
        if (!isCurrent() || socket !== current || connectionState === 'open') return;
        qrDataUrl = image;
        pairingReady = true;
        console.log('[StickerSom] Novo QR Code de pareamento disponível.');
      } catch (error) {
        pairingError = error instanceof Error ? error.message : String(error);
        console.error('[StickerSom] Falha ao preparar QR Code:', error);
      }
    }
    if (connection === 'open') {
      pairingReady = false;
      connectionState = 'open';
      pairingRegistered = true;
      qrDataUrl = '';
      connectedPhone = current.user?.id?.split(':')[0]?.split('@')[0] || '';
      console.log('[StickerSom] WhatsApp conectado:', connectedPhone);
      if (!whatsappWasConnected) void notifyTelegramConnection(true);
      whatsappWasConnected = true;
    }
    if (connection === 'close' && socket === current) {
      pairingReady = false;
      connectionState = 'close';
      connectedPhone = '';
      if (whatsappWasConnected) void notifyTelegramConnection(false);
      whatsappWasConnected = false;
      socket = undefined;
      qrDataUrl = '';
      if (resettingSession) return;
      const status = (lastDisconnect?.error as { output?: { statusCode?: number } })?.output?.statusCode;
      if (status === DisconnectReason.loggedOut) {
        console.error('[StickerSom] Sessão desconectada. É necessário parear novamente.');
        return;
      }
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        void connect().catch(error => {
          connectionState = 'close';
          pairingError = error instanceof Error ? error.message : String(error);
          console.error('[StickerSom] Falha ao reconectar WhatsApp:', error);
        });
      }, status === DisconnectReason.restartRequired ? 500 : status === 405 ? 30000 : 5000);
    }
  });
  current.ev.on('messages.upsert', async ({ messages, type }) => {
    if (!isCurrent() || socket !== current) return;
    console.log('[StickerSom] Evento messages.upsert:', type, messages.map(m => ({ jid: m.key.remoteJid, alt: m.key.remoteJidAlt, fromMe: m.key.fromMe, text: messageText(m).slice(0, 24) })));
    if (type !== 'notify' && type !== 'append') return;
    for (const msg of messages) {
      const remoteJid = msg.key.remoteJid || '';
      const isDirectChat = remoteJid.endsWith('@s.whatsapp.net') || remoteJid.endsWith('@lid');
      if (!msg.message || !isDirectChat) continue;
      const code = messageText(msg).trim().toUpperCase();
      if (!/^SS-[A-F0-9]{6}$/.test(code)) continue;
      // Marco o instante em que o servidor reconhece o código recebido pelo WhatsApp.
      const codeReceivedAtMs = Date.now();
      const codeReceivedAt = new Date(codeReceivedAtMs).toISOString();
      const rawMessageTimestamp: any = msg.messageTimestamp;
      const whatsappTimestampSeconds = typeof rawMessageTimestamp?.toNumber === 'function'
        ? rawMessageTimestamp.toNumber()
        : Number(rawMessageTimestamp);
      const whatsappSentAt = Number.isFinite(whatsappTimestampSeconds) && whatsappTimestampSeconds > 0
        ? new Date(whatsappTimestampSeconds * 1000).toISOString()
        : null;
      console.log('[StickerSom] CODE_RECEIVED', JSON.stringify({
        code,
        receivedAt: codeReceivedAt,
        receivedAtMs: codeReceivedAtMs,
        whatsappSentAt,
        delayFromWhatsAppMs: whatsappSentAt ? codeReceivedAtMs - whatsappTimestampSeconds * 1000 : null,
        messageId: msg.key.id || null,
        jid: remoteJid
      }));
      const messageId = msg.key.id || randomUUID();
      if (handledDeliveryMessages.has(messageId)) continue;
      handledDeliveryMessages.set(messageId, Date.now());
      if (handledDeliveryMessages.size > 2000) {
        const cutoff = Date.now() - 24 * 60 * 60 * 1000;
        for (const [id, seenAt] of handledDeliveryMessages) if (seenAt < cutoff) handledDeliveryMessages.delete(id);
        while (handledDeliveryMessages.size > 2000) handledDeliveryMessages.delete(handledDeliveryMessages.keys().next().value!);
      }

      // Caminho rápido: entregar diretamente ao receber a mensagem, sem passar primeiro pela fila.
      let stage = 'consultar figurinha';
      try {
        let media = deliveryCache.get(code);
        if (!media) {
          const headers = { apikey: SUPABASE_KEY, authorization: 'Bearer ' + SUPABASE_KEY };
          const lookup = await fetch(SUPABASE_URL + '/rest/v1/stickers?select=media_path,audio_path,category&delivery_code=eq.' + encodeURIComponent(code) + '&status=eq.active&limit=2', { headers });
          if (!lookup.ok) throw new Error('Falha ao consultar figurinha salva (' + lookup.status + ').');
          const rows = await lookup.json() as Array<{media_path:string;audio_path:string|null;category:string}>;
          if (rows.length !== 1) throw new Error(rows.length ? 'Código duplicado no armazenamento.' : 'Código não encontrado ou figurinha indisponível.');
          if (!rows[0].audio_path) throw new Error('O áudio desta figurinha não está registrado.');
          stage = 'baixar arquivos';
          const files = await Promise.all([
            fetch(SUPABASE_URL + '/storage/v1/object/public/stickersom-media/' + rows[0].media_path),
            fetch(SUPABASE_URL + '/storage/v1/object/public/stickersom-media/' + rows[0].audio_path)
          ]);
          if (!files[0].ok || !files[1].ok) throw new Error('Falha ao baixar mídia (figurinha: ' + files[0].status + ', áudio: ' + files[1].status + ').');
          const buffers = await Promise.all([files[0].arrayBuffer(), files[1].arrayBuffer()]);
          media = { sticker: Buffer.from(buffers[0]), audio: Buffer.from(buffers[1]), category: rows[0].category || 'outros' };
          cacheDelivery(code, media.sticker, media.audio, media.category);
        }

        if (socket !== current || !connectedPhone) throw new Error('WhatsApp desconectado antes do envio.');
        stage = 'reagir ao código';
        const categoryReactions: Record<string, string> = { engracado: '🤣', triste: '😢', amor: '❤️', raiva: '😡', reacoes: '😮', fofo: '🥰', jogos: '🎮', filmes_series: '🎬', musica: '🎵', animais: '🐾', troll: '🤡', adulto: '🔞', outros: '✨' };
        try {
          await current.sendMessage(remoteJid, { react: { text: categoryReactions[media.category] || '✨', key: msg.key } });
          console.log('[StickerSom] Reação de categoria enviada:', media.category, code);
        } catch (reactionError) {
          console.warn('[StickerSom] Não consegui reagir ao código; a entrega continuará:', reactionError);
        }
        stage = 'enviar figurinha';
        await sendSoundSticker(current, remoteJid, { sticker: media.sticker, audio: media.audio, durationMs: 10000 });
        stage = 'enviar confirmação';
        const rawDisplayName = (msg.pushName || 'amigo').replace(/[\r\n]/g, ' ').trim();
        const displayName = rawDisplayName.toLocaleLowerCase('pt-BR') === 'we' ? 'Wen' : rawDisplayName;
        const indentMain = '\u00A0'.repeat(6);
        const indentCallout = '\u00A0'.repeat(25);
        const deliveryMessage = [
          '*╭━━━━〔 ✦ Olá, @' + displayName + '! ✦ 〕━━━━╮*',
          indentMain + '🎶 _Sua figurinha sonora chegou_',
          indentCallout + '🎁 _Crie mais:_',
          indentMain + '_https://stickersom.onrender.com_',
          '*╰────〔 ✦ Sticker Som ✦ 〕────╯*'
        ].join('\n');
        await current.sendMessage(remoteJid, { text: deliveryMessage });
        console.log('[StickerSom] Entrega imediata concluída. Código preservado para reutilização:', code, 'mensagem:', messageId);
      } catch (error) {
        console.error('[StickerSom] Falha no caminho imediato:', code, 'etapa:', stage, error);
        // A fila persistente fica como plano B somente para falhas no envio direto.
        try {
          const response = await fetch(SUPABASE_URL + '/rest/v1/sticker_delivery_jobs?on_conflict=message_id', {
            method: 'POST',
            headers: { ...serviceHeaders(), 'content-type': 'application/json', prefer: 'resolution=ignore-duplicates,return=minimal' },
            body: JSON.stringify({ message_id: messageId, delivery_code: code, chat_jid: remoteJid, push_name: msg.pushName || null, status: 'queued', attempts: 0, next_attempt_at: new Date().toISOString(), last_error: stage + ': ' + (error instanceof Error ? error.message : String(error)).slice(0, 600) })
          });
          if (!response.ok) throw new Error('Falha ao registrar tentativa de recuperação (' + response.status + '): ' + (await response.text()).slice(0,300));
          console.log('[StickerSom] Entrega enviada para a fila de recuperação:', code, 'mensagem:', messageId);
          void processDeliveryQueue();
        } catch (queueError) {
          console.error('[StickerSom] Não consegui registrar a recuperação da entrega:', code, queueError);
          void notifyTelegramDeliveryFailure(code, stage + ' / registrar recuperação', queueError);
        }
        void notifyTelegramDeliveryFailure(code, stage, error);
      }
    }
  });;
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    if (req.method === 'POST' && url.pathname === '/api/admin/login') {
      if (!ADMIN_PASSWORD || !ADMIN_SESSION_SECRET) return json(res,503,{error:'Acesso administrativo ainda não configurado no servidor.'});
      let body=''; for await (const chunk of req) body += chunk.toString(); let password=''; try { password=String(JSON.parse(body).password || ''); } catch {}
      const a=Buffer.from(password), b=Buffer.from(ADMIN_PASSWORD); if(a.length!==b.length || !timingSafeEqual(a,b)) return json(res,401,{error:'Senha incorreta.'});
      res.setHeader('Set-Cookie', ADMIN_COOKIE+'='+adminCookieToken()+'; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=43200'); return json(res,200,{ok:true,admin:true});
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/logout') { res.setHeader('Set-Cookie',ADMIN_COOKIE+'=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0'); return json(res,200,{ok:true}); }
    if (req.method === 'GET' && url.pathname === '/api/admin/status') return json(res,200,{admin:isAdmin(req)});
    if (req.method === 'POST' && url.pathname === '/api/delete-request') {
      let body=''; for await (const chunk of req) body += chunk.toString(); let id=''; try{id=String(JSON.parse(body).id||'');}catch{}
      if(!/^[0-9a-f-]{36}$/i.test(id)) return json(res,400,{error:'Figurinha inválida.'});
      const headers={apikey:SUPABASE_KEY,authorization:'Bearer '+SUPABASE_KEY,'content-type':'application/json',prefer:'return=minimal'};
      const check=await fetch(SUPABASE_URL+'/rest/v1/stickers?select=id&id=eq.'+encodeURIComponent(id)+'&limit=1',{headers}); if(!check.ok || !(await check.json()).length) return json(res,404,{error:'Figurinha não encontrada.'});
      const saved=await fetch(SUPABASE_URL+'/rest/v1/sticker_delete_requests',{method:'POST',headers,body:JSON.stringify({sticker_id:id})}); if(!saved.ok) throw new Error('Não consegui registrar a solicitação. Tente novamente.');
      const quarantine=await fetch(SUPABASE_URL+'/rest/v1/stickers?id=eq.'+encodeURIComponent(id),{method:'PATCH',headers:{...serviceHeaders(),'content-type':'application/json','prefer':'return=minimal'},body:JSON.stringify({status:'quarantined'})});
      if(!quarantine.ok) throw new Error('O pedido foi registrado, mas não consegui colocar a figurinha em quarentena.');
      return json(res,200,{ok:true});
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/reindex-embeddings') {
      if (!isAdmin(req)) return json(res,401,{error:'Acesso restrito ao administrador.'});
      if (!GEMINI_API_KEY) return json(res,503,{error:'Configure GEMINI_API_KEY nas variáveis do Render para ativar embeddings semânticos.'});
      const headers=serviceHeaders();
      const lookup=await fetch(SUPABASE_URL+'/rest/v1/stickers?select=id,name,category,info,creator_name&status=eq.active&limit=100',{headers});
      if(!lookup.ok) throw new Error('Não consegui localizar as figurinhas que precisam de índice.');
      const rows=await lookup.json() as Array<{id:string;name:string;category:string;info:string|null;creator_name:string|null}>;
      let indexed=0;
      for(const row of rows){
        const embedding=await createEmbedding({name:row.name,category:row.category,info:row.info||'',creatorName:row.creator_name||'',isAdult:false,mediaType:'image'});
        if(!embedding) continue;
        const saved=await fetch(SUPABASE_URL+'/rest/v1/stickers?id=eq.'+encodeURIComponent(row.id),{method:'PATCH',headers:{...headers,'content-type':'application/json','prefer':'return=minimal'},body:JSON.stringify({embedding:`[${embedding.join(',')}]`})});
        if(saved.ok) indexed++;
      }
      return json(res,200,{ok:true,indexed,remaining:Math.max(0,rows.length-indexed)});
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/stats') {
      if (!isAdmin(req)) return json(res,401,{error:'Acesso restrito ao administrador.'});
      return json(res,200,{ok:true,stats:await rpc('stickersom_admin_stats',{})});
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/feature') {
      if (!isAdmin(req)) return json(res,401,{error:'Acesso restrito ao administrador.'});
      let body=''; for await (const chunk of req) body+=chunk.toString(); let id='',featured=false;
      try { const b=JSON.parse(body); id=String(b.id||''); featured=!!b.featured; } catch {}
      if (!/^[0-9a-f-]{36}$/i.test(id)) return json(res,400,{error:'Figurinha inválida.'});
      if(featured){
        const clear=await fetch(SUPABASE_URL+'/rest/v1/stickers?is_featured=eq.true&id=neq.'+encodeURIComponent(id),{method:'PATCH',headers:{...serviceHeaders(),'content-type':'application/json','prefer':'return=minimal'},body:JSON.stringify({is_featured:false})});
        if(!clear.ok) throw new Error('Não consegui atualizar a vitrine ADM.');
      }
      const result=await fetch(SUPABASE_URL+'/rest/v1/stickers?id=eq.'+encodeURIComponent(id),{method:'PATCH',headers:{...serviceHeaders(),'content-type':'application/json','prefer':'return=representation'},body:JSON.stringify({is_featured:featured})});
      if(!result.ok) throw new Error('Não consegui atualizar a vitrine ADM.');
      return json(res,200,{ok:true,featured});
    }
    if (req.method === 'POST' && url.pathname === '/api/events') {
      let body=''; for await (const chunk of req) body+=chunk.toString();
      let stickerId='',visitorId='',eventType='';
      try { const b=JSON.parse(body); stickerId=String(b.stickerId||''); visitorId=String(b.visitorId||''); eventType=String(b.eventType||''); } catch {}
      if(!/^[0-9a-f-]{36}$/i.test(stickerId) || !/^[a-zA-Z0-9_-]{12,80}$/.test(visitorId) || !['view','select','send','favorite'].includes(eventType)) return json(res,400,{error:'Evento inválido.'});
      const saved=await fetch(SUPABASE_URL+'/rest/v1/sticker_events',{method:'POST',headers:{...serviceHeaders(),'content-type':'application/json','prefer':'return=minimal'},body:JSON.stringify({sticker_id:stickerId,visitor_id:visitorId,event_type:eventType})});
      if(!saved.ok) throw new Error('Não consegui registrar a interação.');
      return json(res,200,{ok:true});
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/requests') {
      if(!isAdmin(req)) return json(res,401,{error:'Acesso restrito ao administrador.'}); const headers=serviceHeaders();
      const r=await fetch(SUPABASE_URL+'/rest/v1/sticker_delete_requests?select=id,sticker_id,requester_note,status,created_at,stickers(name,category)&order=created_at.desc',{headers}); if(!r.ok) throw new Error('Não consegui carregar as solicitações.'); return json(res,200,{ok:true,requests:await r.json()});
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/delete') {
      if(!isAdmin(req)) return json(res,401,{error:'Acesso restrito ao administrador.'}); let body=''; for await (const chunk of req) body+=chunk.toString(); let id='',requestId=''; try{const b=JSON.parse(body);id=String(b.id||'');requestId=String(b.requestId||'');}catch{}
      if(!/^[0-9a-f-]{36}$/i.test(id)) return json(res,400,{error:'Figurinha inválida.'}); await permanentlyDeleteSticker(id);
      if(/^[0-9a-f-]{36}$/i.test(requestId)) await fetch(SUPABASE_URL+'/rest/v1/sticker_delete_requests?id=eq.'+encodeURIComponent(requestId),{method:'PATCH',headers:{...serviceHeaders(),'content-type':'application/json'},body:JSON.stringify({status:'approved',resolved_at:new Date().toISOString()})}); return json(res,200,{ok:true});
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/restore') {
      if(!isAdmin(req)) return json(res,401,{error:'Acesso restrito ao administrador.'}); let body=''; for await(const chunk of req) body+=chunk.toString(); let id='',requestId=''; try{const b=JSON.parse(body);id=String(b.id||'');requestId=String(b.requestId||'');}catch{}
      if(!/^[0-9a-f-]{36}$/i.test(id)) return json(res,400,{error:'Figurinha inválida.'});
      const restored=await fetch(SUPABASE_URL+'/rest/v1/stickers?id=eq.'+encodeURIComponent(id),{method:'PATCH',headers:{...serviceHeaders(),'content-type':'application/json','prefer':'return=representation'},body:JSON.stringify({status:'active'})});
      if(!restored.ok) throw new Error('Não consegui restaurar a figurinha.'); const rows=await restored.json(); if(!rows.length) return json(res,404,{error:'Figurinha não encontrada.'});
      if(/^[0-9a-f-]{36}$/i.test(requestId)) await fetch(SUPABASE_URL+'/rest/v1/sticker_delete_requests?id=eq.'+encodeURIComponent(requestId),{method:'PATCH',headers:{...serviceHeaders(),'content-type':'application/json'},body:JSON.stringify({status:'rejected',resolved_at:new Date().toISOString()})});
      return json(res,200,{ok:true});
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/reject') {
      if(!isAdmin(req)) return json(res,401,{error:'Acesso restrito ao administrador.'}); let body=''; for await (const chunk of req) body+=chunk.toString(); let id=''; try{id=String(JSON.parse(body).id||'');}catch{}
      if(!/^[0-9a-f-]{36}$/i.test(id)) return json(res,400,{error:'Solicitação inválida.'}); const r=await fetch(SUPABASE_URL+'/rest/v1/sticker_delete_requests?id=eq.'+encodeURIComponent(id),{method:'PATCH',headers:{...serviceHeaders(),'content-type':'application/json'},body:JSON.stringify({status:'rejected',resolved_at:new Date().toISOString()})}); if(!r.ok) throw new Error('Não consegui recusar a solicitação.'); return json(res,200,{ok:true});
    }
    if (req.method === 'POST' && url.pathname === '/api/send-created') {
      const activeSocket = socket;
      const targetPhone = connectedPhone;
      if (!activeSocket || !targetPhone) return json(res,409,{error:'Conecte o WhatsApp do StickerSom antes de enviar.'});
      let body=''; for await(const chunk of req) body+=chunk.toString();
      let code=''; try{code=String(JSON.parse(body).code||'').trim().toUpperCase();}catch{}
      if (!/^SS-[A-F0-9]{6}$/.test(code)) return json(res,400,{error:'Código de figurinha inválido.'});
      let media = deliveryCache.get(code);
      if (!media) {
        const headers={apikey:SUPABASE_KEY,authorization:'Bearer '+SUPABASE_KEY};
        const lookup=await fetch(SUPABASE_URL+'/rest/v1/stickers?select=media_path,audio_path,category&delivery_code=eq.'+encodeURIComponent(code)+'&status=eq.active&limit=2',{headers});
        if(!lookup.ok) throw new Error('Não consegui consultar a figurinha salva.');
        const rows=await lookup.json() as Array<{media_path:string;audio_path:string|null;category:string}>;
        if(rows.length!==1) return json(res,404,{error:'Figurinha não encontrada ou indisponível.'});
        if(!rows[0].audio_path) return json(res,404,{error:'O áudio desta figurinha não está disponível.'});
        const [visual,audio]=await Promise.all([
          fetch(SUPABASE_URL+'/storage/v1/object/public/stickersom-media/'+rows[0].media_path),
          fetch(SUPABASE_URL+'/storage/v1/object/public/stickersom-media/'+rows[0].audio_path)
        ]);
        if(!visual.ok||!audio.ok) throw new Error('Não consegui carregar a mídia salva.');
        const [stickerBytes,audioBytes]=await Promise.all([visual.arrayBuffer(),audio.arrayBuffer()]);
        media={sticker:Buffer.from(stickerBytes),audio:Buffer.from(audioBytes),category:rows[0].category||'outros'};
        cacheDelivery(code,media.sticker,media.audio,media.category);
      }
      console.log('[StickerSom] Envio direto solicitado pelo site:',code,'para',targetPhone);
      await sendSoundSticker(activeSocket,`${targetPhone}@s.whatsapp.net`,{sticker:media.sticker,audio:media.audio,durationMs:10000});
      console.log('[StickerSom] Envio direto concluído:',code);
      return json(res,200,{ok:true,code});
    }
    if (req.method === 'POST' && url.pathname === '/api/send-sticker') {
      if (!socket || !connectedPhone) return json(res,409,{error:'Conecte o WhatsApp antes de enviar.'});
      let body=''; for await(const chunk of req) body+=chunk.toString();
      let id=''; try{id=String(JSON.parse(body).id||'');}catch{}
      if(!/^[0-9a-f-]{36}$/i.test(id))return json(res,400,{error:'Figurinha inválida.'});
      const headers={apikey:SUPABASE_KEY,authorization:`Bearer ${SUPABASE_KEY}`};
      const lookup=await fetch(`${SUPABASE_URL}/rest/v1/stickers?select=media_path,audio_path&id=eq.${encodeURIComponent(id)}&status=eq.active&limit=1`,{headers});
      if(!lookup.ok)throw new Error('Não consegui localizar a figurinha.');
      const rows=await lookup.json() as Array<{media_path:string;audio_path:string}>;
      if(!rows.length)return json(res,404,{error:'Figurinha não encontrada.'});
      const row=rows[0];
      const [visual,audio]=await Promise.all([fetch(`${SUPABASE_URL}/storage/v1/object/public/stickersom-media/${row.media_path}`),fetch(`${SUPABASE_URL}/storage/v1/object/public/stickersom-media/${row.audio_path}`)]);
      if(!visual.ok||!audio.ok)throw new Error('Falha ao baixar a mídia da galeria.');
      await sendSoundSticker(socket,`${connectedPhone}@s.whatsapp.net`,{sticker:Buffer.from(await visual.arrayBuffer()),audio:Buffer.from(await audio.arrayBuffer()),durationMs:10000});
      return json(res,200,{ok:true});
    }
    if (req.method === 'POST' && url.pathname === '/api/send-package') {
      if (!socket || !connectedPhone) return json(res, 409, { error: 'Conecte o WhatsApp antes de enviar.' });
      let body=''; for await (const chunk of req) body += chunk.toString();
      let ids:string[]=[]; try { ids=JSON.parse(body).ids; } catch {}
      if (!Array.isArray(ids) || !ids.length || ids.length>50 || ids.some(x=>typeof x!=='string')) return json(res,400,{error:'Selecione de 1 a 50 figurinhas.'});
      const headers={apikey:SUPABASE_KEY,authorization:`Bearer ${SUPABASE_KEY}`};
      const query=new URLSearchParams({select:'id,media_path,audio_path',id:`in.(${ids.join(',')})`});
      const rowsResponse=await fetch(`${SUPABASE_URL}/rest/v1/stickers?${query}`,{headers});
      if(!rowsResponse.ok)throw new Error('Não consegui localizar as figurinhas selecionadas.');
      const rows=await rowsResponse.json() as Array<{id:string;media_path:string;audio_path:string}>;
      if(rows.length!==ids.length)return json(res,404,{error:'Uma ou mais figurinhas não foram encontradas.'});
      let sent=0;
      for(const row of rows){
        const [visual,audio]=await Promise.all([fetch(`${SUPABASE_URL}/storage/v1/object/${'public'}/stickersom-media/${row.media_path}`),fetch(`${SUPABASE_URL}/storage/v1/object/public/stickersom-media/${row.audio_path}`)]);
        if(!visual.ok||!audio.ok)throw new Error('Falha ao baixar uma mídia da galeria.');
        await sendSoundSticker(socket,`${connectedPhone}@s.whatsapp.net`,{sticker:Buffer.from(await visual.arrayBuffer()),audio:Buffer.from(await audio.arrayBuffer()),durationMs:10000});
        sent++;
      }
      return json(res,200,{ok:true,sent});
    }
    if (req.method === 'GET' && url.pathname === '/api/gallery') {
      const category = url.searchParams.get('category') || '';
      const section = url.searchParams.get('section') || 'all';
      let stickers:any[] = await listStickers(category);
      if (section === 'new') stickers = stickers.slice(0,12);
      else if (section === 'featured') stickers = stickers.filter((s:any) => s.is_featured).slice(0,1);
      else if (section === 'trending' || section === 'spotlight') {
        const ranked:any[] = await rpc('stickersom_trending',{p_days:section==='spotlight'?14:30,p_limit:30});
        const rank = new Map(ranked.map((x:any)=>[String(x.sticker_id),Number(x.score)]));
        stickers = stickers.filter((s:any)=>rank.has(String(s.id))).sort((a:any,b:any)=>(rank.get(String(b.id))||0)-(rank.get(String(a.id))||0));
        if(section==='spotlight') stickers=stickers.length ? stickers.slice(0,12) : (await listStickers()).slice(0,12);
      } else if (section === 'recommended') {
        const visitorId = url.searchParams.get('visitorId') || '';
        if (/^[a-zA-Z0-9_-]{12,80}$/.test(visitorId)) {
          const ranked:any[] = await rpc('stickersom_recommended',{p_visitor_id:visitorId,p_limit:30});
          const rank = new Map(ranked.map((x:any)=>[String(x.sticker_id),Number(x.score)]));
          stickers = stickers.filter((s:any)=>rank.has(String(s.id))).sort((a:any,b:any)=>(rank.get(String(b.id))||0)-(rank.get(String(a.id))||0));
        } else stickers=[];
      } else if (section === 'similar') {
        const sourceId = url.searchParams.get('stickerId') || '';
        const all = await listStickers();
        const source:any = all.find((s:any)=>String(s.id)===sourceId);
        if (!source) stickers=[];
        else if (source.embedding) {
          const ranked:any[] = await rpc('stickersom_similar',{p_embedding:source.embedding,p_exclude:source.id,p_limit:12});
          const ids=ranked.map((x:any)=>String(x.sticker_id));
          stickers=ids.map(id=>all.find((s:any)=>String(s.id)===id)).filter(Boolean);
        } else {
          const words=new Set(String(source.name+' '+(source.info||'')).toLowerCase().split(/[^a-z0-9áéíóúãõç]+/).filter((x:string)=>x.length>3));
          stickers=all.filter((s:any)=>s.id!==source.id).map((s:any)=>({s,score:(s.category===source.category?4:0)+String(s.name+' '+(s.info||'')).toLowerCase().split(/[^a-z0-9áéíóúãõç]+/).filter((x:string)=>words.has(x)&&x.length>3).length})).filter((x:any)=>x.score>0).sort((a:any,b:any)=>b.score-a.score).map((x:any)=>x.s).slice(0,12);
        }
      }
      return json(res, 200, { ok: true, stickers });
    }
    if (req.method === 'GET' && url.pathname === '/health') {
      return json(res, 200, { ok: true, service: 'stickersom', whatsappConnected: !!connectedPhone, whatsappState: connectionState, checkedAt: new Date().toISOString() });
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      return json(res, 200, { ok: true, connected: !!connectedPhone, phone: connectedPhone, connectionState });
    }
    if (req.method === 'GET' && url.pathname === '/api/qr') {
      if (!isAdmin(req)) return json(res,401,{error:'Acesso restrito ao administrador.'});
      return json(res, 200, { ok: true, qr: qrDataUrl, connected: !!connectedPhone, error: pairingError });
    }
    if (req.method === 'GET' && url.pathname === '/pair') {
      if (!isAdmin(req)) { res.writeHead(302,{location:'/gallery'}); return res.end(); }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html lang="pt-BR" data-theme="system"><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Conectar WhatsApp | StickerSom</title><link rel="stylesheet" href="/styles.css"></head><body class="pair-page"><header class="top"><div class="top-left"><button class="menu-trigger" id="menuOpen" aria-label="Abrir menu">☰</button><div class="drawer-backdrop" id="drawerBackdrop" hidden></div><aside class="side-drawer" id="sideDrawer" aria-label="Menu principal" aria-hidden="true"><div class="drawer-head"><b>StickerSom</b><a id="drawerFeatured" class="drawer-featured" href="/gallery" aria-label="ADM indica" title="ADM indica">♪</a></div><a href="/gallery">▦ Galeria</a><a href="/">✦ Criar figurinhas</a><a href="/gallery#selected">✓ Selecionados</a><a href="/pair" id="adminConnectLink" hidden>⌁ Conectar WhatsApp</a><details class="drawer-tools"><summary>🧰 Ferramentas</summary><div class="drawer-tool-links"><a href="https://noadsdl.com/" target="_blank" rel="noopener noreferrer">▶ Baixar vídeos do YouTube ↗</a><a href="https://www.myinstants.com/pt/index/br/" target="_blank" rel="noopener noreferrer">♫ Baixar efeitos sonoros ↗</a><a href="https://snapinsta.com.br/" target="_blank" rel="noopener noreferrer">◎ Baixar conteúdo do Instagram ↗</a><a href="https://snaptik.fi/pt" target="_blank" rel="noopener noreferrer">♪ Baixar vídeos do TikTok ↗</a><a href="https://giphy.com/explore/imagens" target="_blank" rel="noopener noreferrer">▧ Baixar GIFs ↗</a></div></details><div class="drawer-admin-area"><button id="adminLogin" class="drawer-admin">♙ Administrador</button><div id="adminLoginPanel" class="admin-login-panel" hidden><label for="adminPassword">Senha do administrador</label><input id="adminPassword" type="password" autocomplete="current-password" placeholder="••••••••" aria-label="Senha do administrador"><button id="adminLoginSubmit" type="button">Entrar</button><p id="adminLoginStatus" role="status"></p></div><a href="/gallery#adminRequests" id="adminRequestsLink" hidden>▤ Solicitações de exclusão</a><button id="adminLogout" class="drawer-admin" hidden>Sair da administração</button></div></aside></div><a class="brand" href="/"><span class="brand-mark">♪</span><span>sticker<strong>som</strong></span></a><button class="theme-toggle" id="themeToggle" type="button" aria-label="Alternar tema" title="Tema: sistema">◐</button><a class="online connect-button" id="connection" href="/pair" hidden>⌁ Conectar WhatsApp</a></header><main class="pair-content"><h2>Conectar WhatsApp StickerSom</h2><p id="state">${connectedPhone ? 'WhatsApp já conectado: +' + connectedPhone : 'Escolha uma forma de conexão'}</p><section class="pair-panel"><h3>Por código</h3><p>Digite o número que será conectado, com código do país. Ex.: 5511999999999</p><input id="phone" inputmode="numeric" autocomplete="tel" placeholder="5511999999999"><button id="request">Gerar código de pareamento</button><h1 id="paircode" style="letter-spacing:5px"></h1><p id="message" aria-live="polite">No WhatsApp: Aparelhos conectados → Conectar aparelho → Conectar com número de telefone</p></section><section class="pair-panel"><h3>Ou use QR Code</h3><img id="qrImage" width="280" style="max-width:100%;display:none" alt="QR Code para conectar WhatsApp"><p id="qrHint">Aguardando QR Code…</p><p>WhatsApp → Aparelhos conectados → Conectar aparelho</p></section><section class="pair-panel"><h3>Problemas de conexão?</h3><p>Desconecte o WhatsApp e apague a sessão salva somente quando quiser fazer um novo pareamento.</p><button id="resetSession" class="danger">Desconectar WhatsApp e apagar sessão</button><p id="resetMessage" aria-live="polite"></p></section><script>document.getElementById('phone').addEventListener('input',e=>{const el=e.target;const digits=el.value.replace(/[^0-9]/g,'');if(el.value!==digits)el.value=digits;});
document.getElementById('request').onclick=async()=>{const phone=document.getElementById('phone').value.replace(/[^0-9]/g,'');const msg=document.getElementById('message');const btn=document.getElementById('request');const codeEl=document.getElementById('paircode');codeEl.textContent='';msg.textContent='Preparando uma nova tentativa e solicitando código…';btn.disabled=true;try{const r=await fetch('/api/pairing-code',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({phone})});const d=await r.json();if(!r.ok)throw new Error(d.error||'Não foi possível gerar o código.');codeEl.textContent=d.code;msg.textContent='No celular, abra Aparelhos conectados → Conectar aparelho → Conectar com número de telefone e digite este código.'}catch(e){msg.textContent=e.message}finally{btn.disabled=false}};</script><script>
const state=document.getElementById('state');
const qrImage=document.getElementById('qrImage');
const qrHint=document.getElementById('qrHint');
async function refreshQr(){try{const r=await fetch('/api/qr',{cache:'no-store'});const d=await r.json();if(d.qr){qrImage.src=d.qr;qrImage.style.display='inline-block';qrHint.textContent='Leia este código com o WhatsApp.';}else{qrImage.removeAttribute('src');qrImage.style.display='none';if(d.error)qrHint.textContent='Falha ao preparar o pareamento: '+d.error;else if(d.connected)qrHint.textContent='WhatsApp conectado.';else qrHint.textContent='Aguardando o novo código de pareamento…';}}catch{}setTimeout(refreshQr,2000);}
refreshQr();
document.getElementById('resetSession').onclick=async()=>{
  if(!confirm('Isso vai desconectar o WhatsApp e apagar a sessão protegida. Depois será necessário conectar novamente pelo QR Code ou código. Continuar?'))return;
  const btn=document.getElementById('resetSession'),msg=document.getElementById('resetMessage');
  btn.disabled=true;msg.textContent='Cancelando o QR e qualquer código anterior, desconectando e limpando a sessão…';
  document.getElementById('paircode').textContent='';
  document.getElementById('message').textContent='Tentativa anterior cancelada. Aguardando reinício…';
  qrImage.removeAttribute('src');qrImage.style.display='none';qrHint.textContent='Cancelando QR Code anterior…';
  document.getElementById('request').disabled=true;
  try{
    const r=await fetch('/api/reset-session',{method:'POST'});
    const d=await r.json();
    if(!r.ok)throw new Error(d.error||'Não foi possível limpar a sessão.');
    document.getElementById('paircode').textContent='';
    document.getElementById('message').textContent='Sessão reiniciada. Digite o número e gere um novo código de pareamento.';
    document.getElementById('request').disabled=false;
    msg.textContent='Tudo limpo. A conexão foi reiniciada. Agora gere um novo código pelo número.';
  }catch(e){msg.textContent=e.message;btn.disabled=false;document.getElementById('request').disabled=false;}
};
async function waitForConnection(){
  try{
    const r=await fetch('/api/status',{cache:'no-store'});
    const s=await r.json();
    if(s.connected){
      state.textContent='✓ WhatsApp conectado! Voltando ao StickerSom…';
      setTimeout(()=>location.replace('/?connected=1'),900);
      return;
    }
  }catch{}
  setTimeout(waitForConnection,2000);
}
if(!false) waitForConnection();
</script><script src="/menu.js"></script></main></body></html>`);
    }
    if (req.method === 'POST' && url.pathname === '/api/reset-session') {
      if (!isAdmin(req)) return json(res,401,{error:'Acesso restrito ao administrador.'});
      if (resetInProgress) return json(res, 409, { error: 'A limpeza da sessão já está em andamento.' });
      resetInProgress = true;
      resettingSession = true;
      sessionResetGeneration++;
      socketGeneration++;
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      connectedPhone = '';
      pairingRegistered = false;
      pairingReady = false;
      pairingError = '';
      lastPairingRequest = 0;
      connectionState = 'connecting';
      qrDataUrl = '';
      try {
        const oldSocket = socket;
        socket = undefined;
        if (oldSocket) {
          let finishClose!: () => void;
          const closed = new Promise<void>(resolve => {
            let settled = false;
            const finish = () => {
              if (settled) return;
              settled = true;
              clearTimeout(closeTimeout);
              finishClose = finish;
              resolve();
            };
            const closeTimeout = setTimeout(finish, 8000);
            finishClose = finish;
            oldSocket.ev.on('connection.update', ({ connection }) => {
              if (connection === 'close') finish();
            });
          });
          try {
            await Promise.race([
              oldSocket.logout(),
              new Promise<void>(resolve => setTimeout(resolve, 5000))
            ]);
          } catch (error) {
            console.warn('[StickerSom] Logout durante reset não concluiu normalmente:', error);
          }
          try { oldSocket.end(new Error('WhatsApp desconectado manualmente pelo painel StickerSom')); } catch {}
          await closed;
        }
        await connectPromise?.catch(() => {});
        await authPersistenceQueue.catch(() => {});
        await deleteRemoteAuthSnapshot();
        await rm(AUTH_DIR, { recursive: true, force: true });
        await mkdir(AUTH_DIR, { recursive: true });
        authInitialized = true;
        console.log('[StickerSom] Sessão WhatsApp apagada manualmente pelo administrador.');
        resettingSession = false;
        await connect();
        return json(res, 200, { ok: true, message: 'Sessão apagada. Novo pareamento iniciado.' });
      } catch (error) {
        resettingSession = false;
        connectionState = 'close';
        pairingError = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        resetInProgress = false;
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/pairing-code') {
      if (!isAdmin(req)) return json(res,401,{error:'Acesso restrito ao administrador.'});
      if (connectedPhone || pairingRegistered) return json(res, 409, { error: 'O WhatsApp já está conectado. Limpe a sessão antes de gerar um novo pareamento.' });
      let body = '';
      for await (const chunk of req) body += chunk.toString();
      let phone = '';
      try { phone = String(JSON.parse(body).phone || '').replace(/\D/g, ''); } catch {}
      if (!/^\d{10,15}$/.test(phone)) return json(res, 400, { error: 'Informe o número com código do país, somente números.' });
      if (Date.now() - lastPairingRequest < 60_000) return json(res, 429, { error: 'Aguarde 1 minuto antes de solicitar outro código.' });

      // A tentativa pertence à sessão manual, não à geração do socket.
      // Reconexões automáticas podem trocar o socket sem invalidar o pedido do usuário.
      const attemptResetGeneration = sessionResetGeneration;
      const deadline = Date.now() + 45000;
      let lastSocketError = '';

      while (Date.now() < deadline) {
        if (attemptResetGeneration !== sessionResetGeneration || resettingSession) {
          return json(res, 409, { error: 'Esta tentativa foi cancelada porque a sessão foi reiniciada. Gere um novo código.' });
        }

        const activeSocket = socket;
        const activeSocketGeneration = socketGeneration;

        if (activeSocket && pairingReady && !pairingRegistered && !connectedPhone) {
          try {
            const code = await activeSocket.requestPairingCode(phone);

            if (attemptResetGeneration !== sessionResetGeneration || resettingSession) {
              return json(res, 409, { error: 'Esta tentativa foi cancelada porque a sessão foi reiniciada. Gere um novo código.' });
            }

            // Se o socket caiu durante a solicitação, não devolva um código ligado
            // a uma conexão morta. Aguarde o socket novo e gere outro.
            if (socket !== activeSocket || socketGeneration !== activeSocketGeneration || connectionState === 'close') {
              lastSocketError = 'A conexão do WhatsApp foi renovada durante a geração do código.';
              await new Promise(resolve => setTimeout(resolve, 300));
              continue;
            }

            lastPairingRequest = Date.now();
            console.log('[StickerSom] Código de pareamento gerado com sucesso para a sessão atual.');
            return json(res, 200, { ok: true, code });
          } catch (error) {
            if (attemptResetGeneration !== sessionResetGeneration || resettingSession) {
              return json(res, 409, { error: 'Esta tentativa foi cancelada porque a sessão foi reiniciada. Gere um novo código.' });
            }
            if (socket !== activeSocket || socketGeneration !== activeSocketGeneration || connectionState === 'close') {
              lastSocketError = error instanceof Error ? error.message : String(error);
              console.warn('[StickerSom] Socket mudou durante o pareamento; aguardando reconexão:', lastSocketError);
              await new Promise(resolve => setTimeout(resolve, 300));
              continue;
            }
            console.error('[StickerSom] Falha ao gerar código de pareamento:', error);
            return json(res, 500, { error: 'O WhatsApp recusou a geração do código. Atualize a página e tente novamente.' });
          }
        }

        await new Promise(resolve => setTimeout(resolve, 250));
      }

      if (attemptResetGeneration !== sessionResetGeneration || resettingSession) {
        return json(res, 409, { error: 'Esta tentativa foi cancelada porque a sessão foi reiniciada. Gere um novo código.' });
      }
      const detail = pairingError || lastSocketError;
      const stateDetail = `Estado: socket=${!!socket}, conexão=${connectionState}, QR pronto=${pairingReady}, sessão registrada=${pairingRegistered}.`;
      return json(res, 503, {
        error: 'O WhatsApp ainda está preparando a conexão para gerar o código. Aguarde alguns segundos e tente novamente.' + (detail ? ' Detalhe: ' + detail : ' ' + stateDetail)
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/create') {
      const ip = req.socket.remoteAddress || 'unknown';
      const now = Date.now(), bucket = rate.get(ip);
      if (bucket && bucket.reset > now && bucket.count >= 5) return json(res,429,{error:'Muitas criações. Aguarde um minuto.'});
      if (!bucket || bucket.reset < now) rate.set(ip,{count:1,reset:now+60_000}); else bucket.count++;
      const mode=url.searchParams.get('mode')||'video-original';
      const meta: StickerMeta = { name: (url.searchParams.get('name') || '').trim().slice(0,120), creatorName: (url.searchParams.get('creator') || '').trim().slice(0,80) || 'stickersom.onrender.com', info: (url.searchParams.get('info') || '').trim().slice(0,500) || 'Criado com carinho no StickerSom.', category: url.searchParams.get('category') || '', isAdult: url.searchParams.get('isAdult') === 'true', mediaType: mode === 'image-audio' ? (String(req.headers['content-type']||'').includes('gif') ? 'gif' : 'image') : 'video' };
      if (!meta.name) return json(res,400,{error:'Dê um nome para a figurinha.'});
      if (!CATEGORIES.includes(meta.category)) return json(res,400,{error:'Escolha uma categoria válida.'});
      if(!['image-audio','video-audio','video-original'].includes(mode))return json(res,400,{error:'Modo inválido.'});
      const duration=Math.min(10,Math.max(0.2,Number(url.searchParams.get('duration')||5)));
      const startSec=Math.max(0,Number(url.searchParams.get('start')||0));
      const chunks:Buffer[]=[];let total=0;
      for await(const chunk of req){const b=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);total+=b.length;if(total>MAX_INPUT_BYTES){json(res,413,{error:'O arquivo ultrapassa 16 MB.'});req.destroy();return;}chunks.push(b);}
      if(!total)return json(res,400,{error:'Selecione um arquivo.'});
      const input=Buffer.concat(chunks),type=String(req.headers['content-type']||'').toLowerCase();
      let visual;
      if(mode==='image-audio'){
        if(!type.startsWith('image/'))return json(res,415,{error:'Envie uma imagem ou GIF.'});
        visual=type.includes('gif')
          ? await createAnimatedSticker(input,{fit:'proporcional',withAudio:false,durationSec:10,meta:{packName:'StickerSom',publisher:meta.creatorName}})
          : await createImageSoundSticker(input,{packName:'StickerSom',publisher:meta.creatorName});
      }else{
        if(!type.startsWith('video/'))return json(res,415,{error:'Envie um vídeo.'});
        visual=await createAnimatedSticker(input,{fit:'proporcional',withAudio:mode==='video-original',startSec,durationSec:duration,meta:{packName:'StickerSom',publisher:meta.creatorName}});
      }
      if(mode==='video-original'){
        if(!visual.audio||visual.audioSilent)return json(res,422,{error:visual.audioSilent?'O trecho selecionado está sem áudio.':'Esse vídeo não tem áudio. Escolha outro modo ou outro vídeo.'});
        return json(res,200,await makePending(visual.sticker,visual.audio,visual.durationMs,meta));
      }
      cleanExpired();
      if(prepared.size>=100)return json(res,503,{error:'O serviço está cheio. Tente novamente em alguns minutos.'});
      const uploadId=randomBytes(18).toString('hex');
      prepared.set(uploadId,{sticker:visual.sticker,source:input,startSec,durationMs:visual.durationMs,videoDurationSec:visual.durationMs/1000,expires:Date.now()+MAX_AGE,meta});
      return json(res,200,{ok:true,uploadId});
    }
    if(req.method==='POST'&&url.pathname==='/api/attach-audio'){
      const id=url.searchParams.get('id')||'',item=prepared.get(id);
      if(!item||item.expires<Date.now()){prepared.delete(id);return json(res,404,{error:'Preparação expirada. Crie a figurinha novamente.'});}
      const chunks:Buffer[]=[];let total=0;
      for await(const chunk of req){const b=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);total+=b.length;if(total>MAX_INPUT_BYTES){json(res,413,{error:'O áudio ultrapassa 16 MB.'});req.destroy();return;}chunks.push(b);}
      if(!total)return json(res,400,{error:'Escolha um arquivo de áudio.'});
      const audioInput=Buffer.concat(chunks);
      const audioDuration=await getAudioDuration(audioInput);
      const finalDuration=Math.min(10,Math.max(item.videoDurationSec,audioDuration));
      let finalSticker=item.sticker;
      if(finalDuration>item.videoDurationSec+0.03){
        const extended=await createAnimatedSticker(item.source,{fit:'proporcional',startSec:item.startSec,durationSec:finalDuration,loopVideo:true,meta:{packName:'StickerSom',publisher:item.meta.creatorName}});
        finalSticker=extended.sticker;
      }
      const sound=await createAudioTrack(audioInput,finalDuration,audioDuration+0.02<finalDuration);
      if(sound.silent)return json(res,422,{error:'O áudio está em silêncio. Escolha outro arquivo.'});
      prepared.delete(id);
      return json(res,200,await makePending(finalSticker,sound.audio,Math.round(finalDuration*1000),(item as any).meta));
    }
    if (req.method === 'GET' && url.pathname === '/gallery') { const page=await readFile('gallery.html'); res.writeHead(200,{'content-type':'text/html; charset=utf-8'}); return res.end(page); }
    if (req.method === 'GET' && url.pathname === '/') {
      const html = await readFile('index.html');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(html);
    }
    if (req.method === 'GET' && ['/app.js','/styles.css','/menu.js','/gallery.js','/og-stickersom.svg','/og-stickersom.png'].includes(url.pathname)) {
      const file = await readFile('.' + url.pathname);
      res.writeHead(200, { 'content-type': url.pathname.endsWith('.js') ? 'text/javascript; charset=utf-8' : url.pathname.endsWith('.svg') ? 'image/svg+xml; charset=utf-8' : url.pathname.endsWith('.png') ? 'image/png' : 'text/css; charset=utf-8' });
      return res.end(file);
    }
    json(res, 404, { error: 'Não encontrado.' });
  } catch (error) {
    console.error('[StickerSom HTTP]', error);
    if (!res.headersSent) json(res, 500, { error: error instanceof Error ? error.message : 'Falha inesperada.' });
  }
});

server.listen(PORT, '0.0.0.0', () => console.log(`[StickerSom] Site/API em :${PORT}`));
connect().catch(error => { console.error('[StickerSom] Não foi possível iniciar WhatsApp:', error); process.exitCode = 1; });