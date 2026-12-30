import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { EVENT_BY_ID } from '../engine/data';
import type { Deck, Side } from '../engine/types';
import type { TabletopScanEvent } from './overrides';
import type { TabletopPrompt } from './prompts';

const HOST = '127.0.0.1';
const PORT = 8765;
const MAX_BODY_BYTES = 16 * 1024;
const scans: TabletopScanEvent[] = [];
const scannedCardIds = new Set<string>();
const recentReleases: Array<{ seq: number; cardId: string }> = [];
let activePrompt: TabletopPrompt | null = null;
let activeAiSide: Side | null = null;
let activeGameId: string | null = null;
let resetSeq = 0;
let releaseSeq = 0;

function releaseCardId(cardId: string): void {
  scannedCardIds.delete(cardId);
  recentReleases.push({ seq: ++releaseSeq, cardId });
  if (recentReleases.length > 128) recentReleases.shift();
}

class BodyTooLargeError extends Error {}

function readJson(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
      } else if (!tooLarge) {
        chunks.push(buffer);
      }
    });
    request.on('end', () => {
      if (tooLarge) {
        reject(new BodyTooLargeError());
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        reject(error);
      }
    });
    request.on('error', reject);
  });
}

function isScanEvent(value: unknown): value is TabletopScanEvent {
  if (!value || typeof value !== 'object') return false;
  const event = value as Record<string, unknown>;
  return (event.mode === 'ai_draw' || event.mode === 'public_play')
    && typeof event.scanner_id === 'string'
    && typeof event.engine_id === 'string'
    && typeof event.engine_kind === 'string'
    && typeof event.score === 'number' && Number.isFinite(event.score)
    && typeof event.timestamp === 'string';
}

function isTabletopPrompt(value: unknown): value is TabletopPrompt {
  if (!value || typeof value !== 'object') return false;
  const prompt = value as Record<string, unknown>;
  if (typeof prompt.id !== 'string' || typeof prompt.label !== 'string') return false;
  if (prompt.kind === 'roll_generic_dice') {
    return (prompt.event === 'eventDice' || prompt.event === 'combatCardDice')
      && typeof prompt.count === 'number' && Number.isInteger(prompt.count) && prompt.count >= 0;
  }
  if (prompt.kind === 'pick_random') {
    return (prompt.event === 'randomCompanion' || prompt.event === 'randomCard')
      && Array.isArray(prompt.options) && prompt.options.every((opt) => typeof opt === 'string');
  }
  if ((prompt.step !== undefined && typeof prompt.step !== 'string')
    || (prompt.side !== 'fp' && prompt.side !== 'shadow')) return false;
  if (prompt.kind === 'scan_card') {
    if ((prompt.deck !== 'character' && prompt.deck !== 'strategy') || typeof prompt.blind !== 'boolean') return false;
    if (prompt.mismatch === undefined) return true;
    if (!prompt.mismatch || typeof prompt.mismatch !== 'object') return false;
    const mismatch = prompt.mismatch as Record<string, unknown>;
    return typeof mismatch.playedId === 'string'
      && typeof mismatch.playedName === 'string'
      && (mismatch.deck === 'character' || mismatch.deck === 'strategy');
  }
  if (prompt.kind === 'ai_played_slot') {
    return typeof prompt.slotIndex === 'number' && Number.isInteger(prompt.slotIndex) && prompt.slotIndex >= 0
      && typeof prompt.cardId === 'string'
      && typeof prompt.cardName === 'string'
      && (prompt.deck === 'character' || prompt.deck === 'strategy');
  }
  if (prompt.kind === 'roll_action_dice') {
    return typeof prompt.count === 'number' && Number.isInteger(prompt.count) && prompt.count >= 0;
  }
  if (prompt.kind === 'roll_combat_dice') {
    return typeof prompt.count === 'number' && Number.isInteger(prompt.count) && prompt.count >= 0;
  }
  return false;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.end(JSON.stringify(body));
}

function setCors(request: IncomingMessage, response: ServerResponse): void {
  const origin = request.headers.origin;
  if (!origin) return;
  try {
    const hostname = new URL(origin).hostname;
    if (hostname === 'localhost' || hostname === '127.0.0.1') {
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Vary', 'Origin');
      response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    }
  } catch {
    // An invalid Origin receives no CORS permission.
  }
}

async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
  setCors(request, response);
  if (request.method === 'OPTIONS') {
    response.statusCode = 204;
    response.end();
    return;
  }

  const path = new URL(request.url ?? '/', `http://${HOST}:${PORT}`).pathname;
  if (request.method === 'GET' && path === '/api/health') {
    sendJson(response, 200, { ok: true });
    return;
  }
  if (request.method === 'GET' && path === '/api/scans') {
    sendJson(response, 200, scans.splice(0));
    return;
  }
  if (request.method === 'GET' && path === '/api/prompt') {
    sendJson(response, 200, {
      prompt: activePrompt,
      aiSide: activeAiSide,
      resetSeq,
      releaseSeq,
      releasedCards: recentReleases,
    });
    return;
  }
  if (request.method === 'POST' && path === '/api/prompt') {
    let body: unknown;
    try {
      body = await readJson(request);
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        sendJson(response, 413, { error: 'Request body too large' });
        return;
      }
      if (error instanceof SyntaxError) {
        sendJson(response, 400, { error: 'Invalid JSON body' });
        return;
      }
      console.error('Tabletop bridge failed to read a prompt request');
      sendJson(response, 400, { error: 'Unable to read request body' });
      return;
    }
    if (!body || typeof body !== 'object' || !('prompt' in body)) {
      sendJson(response, 400, { error: 'Invalid prompt request' });
      return;
    }
    const requestBody = body as {
      prompt: unknown;
      gameId?: unknown;
      aiSide?: unknown;
      releaseCardIds?: unknown;
    };
    if (requestBody.gameId !== undefined && requestBody.gameId !== null
      && (typeof requestBody.gameId !== 'string' || requestBody.gameId.length === 0)) {
      sendJson(response, 400, { error: 'Invalid game id' });
      return;
    }
    if (requestBody.aiSide !== undefined && requestBody.aiSide !== null
      && requestBody.aiSide !== 'fp' && requestBody.aiSide !== 'shadow') {
      sendJson(response, 400, { error: 'Invalid aiSide' });
      return;
    }
    if (requestBody.releaseCardIds !== undefined
      && (!Array.isArray(requestBody.releaseCardIds)
        || !requestBody.releaseCardIds.every((id) => typeof id === 'string'))) {
      sendJson(response, 400, { error: 'Invalid releaseCardIds' });
      return;
    }
    if (typeof requestBody.gameId === 'string' && requestBody.gameId !== activeGameId) {
      activeGameId = requestBody.gameId;
      scannedCardIds.clear();
      recentReleases.length = 0;
      releaseSeq = 0;
      scans.length = 0;
      resetSeq += 1;
    }
    if (requestBody.aiSide !== undefined) {
      activeAiSide = requestBody.aiSide;
    }
    if (Array.isArray(requestBody.releaseCardIds)) {
      for (const id of requestBody.releaseCardIds) releaseCardId(id);
    }
    const prompt = requestBody.prompt;
    if (prompt !== null && !isTabletopPrompt(prompt)) {
      sendJson(response, 400, { error: 'Invalid prompt' });
      return;
    }
    activePrompt = prompt;
    sendJson(response, 200, { ok: true });
    return;
  }
  if (request.method === 'POST' && path === '/api/scan') {
    let body: unknown;
    try {
      body = await readJson(request);
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        sendJson(response, 413, { error: 'Request body too large' });
        return;
      }
      if (error instanceof SyntaxError) {
        sendJson(response, 400, { error: 'Invalid JSON body' });
        return;
      }
      console.error('Tabletop bridge failed to read a scan request');
      sendJson(response, 400, { error: 'Unable to read request body' });
      return;
    }
    if (!isScanEvent(body)) {
      sendJson(response, 400, { error: 'Invalid scan event' });
      return;
    }
    if (body.mode === 'ai_draw' && body.engine_kind !== 'event') {
      sendJson(response, 202, { ok: true, ignored: true });
      return;
    }
    if (body.engine_kind === 'event') {
      const card = EVENT_BY_ID[body.engine_id];
      if (!card) {
        sendJson(response, 422, { ok: false, error: 'Unrecognized Event card.' });
        return;
      }
      const cardSide: Side = card.side === 'Shadow' ? 'shadow' : 'fp';
      const cardDeck: Deck = card.deck === 'Character' ? 'character' : 'strategy';

      if (scans.length === 0) {
        if (activePrompt !== null) {
          if (activePrompt.kind !== 'scan_card') {
            sendJson(response, 409, { ok: false, error: 'No card scan expected right now.' });
            return;
          }
          if (activePrompt.mismatch) {
            if (cardSide !== activePrompt.side) {
              scans.push(body);
              sendJson(response, 422, { ok: false, error: 'Wrong card type for this step.' });
              return;
            }
            releaseCardId(activePrompt.mismatch.playedId);
            scans.push(body);
            sendJson(response, 202, { ok: true });
            return;
          }
          if (cardSide !== activePrompt.side || cardDeck !== activePrompt.deck) {
            scans.push(body);
            sendJson(response, 422, { ok: false, error: 'Wrong card type for this step.' });
            return;
          }
        } else if (activeAiSide !== null) {
          const expectedSide: Side = body.mode === 'ai_draw'
            ? activeAiSide
            : (activeAiSide === 'fp' ? 'shadow' : 'fp');
          if (cardSide !== expectedSide) {
            scans.push(body);
            sendJson(response, 422, { ok: false, error: 'Wrong card type for this scan mode.' });
            return;
          }
        }
      }

      const isFixPrompt = activePrompt?.kind === 'scan_card' && Boolean(activePrompt.mismatch);
      if (!isFixPrompt && scannedCardIds.has(body.engine_id)) {
        scans.push(body);
        sendJson(response, 409, { ok: false, error: 'duplicate_card' });
        return;
      }
      if (!isFixPrompt) {
        scannedCardIds.add(body.engine_id);
      }
    }
    scans.push(body);
    sendJson(response, 202, { ok: true });
    return;
  }
  if (request.method === 'POST' && path === '/api/reset') {
    scannedCardIds.clear();
    recentReleases.length = 0;
    releaseSeq = 0;
    scans.length = 0;
    resetSeq += 1;
    sendJson(response, 200, { ok: true, resetSeq });
    return;
  }
  if (path === '/api/scan' || path === '/api/scans' || path === '/api/health' || path === '/api/prompt' || path === '/api/reset') {
    const allow =
      path === '/api/scan' || path === '/api/prompt'
        ? 'GET, POST, OPTIONS'
        : path === '/api/reset'
          ? 'POST, OPTIONS'
          : 'GET, OPTIONS';
    response.setHeader('Allow', allow);
    sendJson(response, 405, { error: 'Method not allowed' });
    return;
  }
  sendJson(response, 404, { error: 'Not found' });
}

export function startBridgeServer(): Server {
  const server = createServer((request, response) => {
    void handleRequest(request, response);
  });
  server.on('error', (error) => {
    console.error(`Tabletop bridge server error: ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(PORT, HOST, () => {
    console.log(`Tabletop bridge listening on http://${HOST}:${PORT}`);
  });
  return server;
}

startBridgeServer();
