'use strict';

/**
 * Robustly parses JSON from LLM outputs without fabricating or forcing corrupt data.
 */
function parseAiResponse(text) {
  if (!text || typeof text !== 'string') {
    return { success: false, error: 'Input must be a non-empty string' };
  }

  let raw = text.trim();

  // 1. Strip reasoning/thought blocks (DeepSeek, Claude, etc.)
  raw = raw.replace(/<(think|thought)>[\s\S]*?<\/\1>/gi, '').trim();
  if (raw.startsWith('<think>') || raw.startsWith('<thought>')) {
    const lastTag = raw.lastIndexOf('</think>') !== -1
      ? raw.lastIndexOf('</think>') + 8
      : (raw.lastIndexOf('</thought>') !== -1 ? raw.lastIndexOf('</thought>') + 10 : -1);
    if (lastTag !== -1) raw = raw.substring(lastTag).trim();
  }

  // Try 1: Direct parse
  try {
    return { success: true, data: JSON.parse(raw), method: 'direct' };
  } catch (e) {}

  // Try 2: Markdown code block extraction (```json ... ``` or ``` ... ```)
  try {
    const mdMatch = raw.match(/```(?:json)?([\s\S]*?)```/i);
    if (mdMatch && mdMatch[1]) {
      return { success: true, data: JSON.parse(mdMatch[1].trim()), method: 'markdown-block' };
    }
  } catch (e) {}

  // Try 3: Substring between first { and last } (for objects)
  try {
    const firstBrace = raw.indexOf('{');
    const lastBrace = raw.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return { success: true, data: JSON.parse(raw.substring(firstBrace, lastBrace + 1)), method: 'substring-object' };
    }
  } catch (e) {}

  // Try 4: Substring between first [ and last ] (for arrays)
  try {
    const firstBracket = raw.indexOf('[');
    const lastBracket = raw.lastIndexOf(']');
    if (firstBracket !== -1 && lastBracket > firstBracket) {
      return { success: true, data: JSON.parse(raw.substring(firstBracket, lastBracket + 1)), method: 'substring-array' };
    }
  } catch (e) {}

  // If it cannot be parsed cleanly, report failure so your downstream error handler can trigger a retry.
  return { success: false, error: 'Failed to extract valid JSON', originalText: text };
}

module.exports = { parseAiResponse };