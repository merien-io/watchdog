'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_MODEL = process.env.WATCHDOG_AI_MODEL || 'Mistral-Small-4';
const DEFAULT_TIMEOUT_MS = Number(process.env.WATCHDOG_AI_TIMEOUT_MS) || 60_000;

function getAskAIConfig() {
  const url =
    process.env.ASKAI_URL ||
    `http://${process.env.ASKAI_HOST || '127.0.0.1'}:${process.env.ASKAI_PORT || '5341'}`;

  return {
    baseUrl: url.replace(/\/+$/, ''),
    apiKey: (process.env.ASKAI_API_KEY || '').trim(),
  };
}

/**
 * Calls the local askAI daemon.
 * Structured as a single transport boundary so Phase 2 can add a direct
 * Mistral API fallback here if askAI itself is unreachable.
 */
async function askViaAskAI({ systemPrompt, userPrompt, model = DEFAULT_MODEL, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const { baseUrl, apiKey } = getAskAIConfig();
  const headers = {
    'Content-Type': 'application/json',
    'x-caller-app': 'watchdog',
  };
  if (apiKey) {
    headers['x-api-key'] = apiKey;
  }

  const start = Date.now();
  const res = await fetch(`${baseUrl}/ask`, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      prompt: userPrompt,
      systemrole: systemPrompt,
      model,
      caller: 'watchdog',
      params: {
        temperature: 0.25,
        max_tokens: 1800,
      },
    }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `askAI returned HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }

  return {
    text: String(data.answer || '').trim(),
    route: 'askAI',
    model: data.model || model,
    modelKey: data.modelKey || model,
    provider: data.provider || 'mistral',
    usedFallback: Boolean(data.usedFallback),
    totalTokens: data.totalTokens ?? null,
    durationMs: Date.now() - start,
  };
}

async function generateBriefingText({ systemPrompt, userPrompt, model = DEFAULT_MODEL, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  return askViaAskAI({ systemPrompt, userPrompt, model, timeoutMs });
}

module.exports = {
  generateBriefingText,
  DEFAULT_MODEL,
};